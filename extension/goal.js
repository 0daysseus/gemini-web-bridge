'use strict';
// Goal mode for the Gemini web page: watch the conversation, and when Gemini stops
// without finishing the goal, send "@<connector> ..." to make it continue.
// Loaded after content.js and goal-core.js, and uses their helpers.

(function () {
  var Core = globalThis.GoalCore;
  var MENTION_MENU = '[role="option"], [role="menuitem"], mat-option, [role="listbox"] *, [role="menu"] *, .cdk-overlay-container *';
  var CHIP = '[data-at-mention-chip], .inline-chip, .chip';
  // The statuses are codex's. limit / stalled / error only exist in goals saved by older versions.
  var STATUS_TEXT = { active: '运行中', paused: '已暂停', complete: '已完成', blocked: '被阻塞', budget_limited: '预算用完', limit: '预算用完', stalled: '被阻塞', error: '被阻塞' };

  var store = (function () {
    var area = globalThis.chrome && chrome.storage && chrome.storage.local;
    var mem = {};
    return {
      get: function (key) {
        if (!area) return Promise.resolve(mem[key]);
        return new Promise(function (resolve) {
          try { area.get(key, function (r) { resolve(r ? r[key] : undefined); }); } catch (e) { resolve(undefined); }
        });
      },
      set: function (key, value) {
        if (!area) { mem[key] = value; return; }
        var o = {}; o[key] = value;
        try { area.set(o); } catch (e) { }
      },
      remove: function (key) { if (!area) delete mem[key]; else try { area.remove(key); } catch (e) { } }
    };
  })();

  var config = Object.assign({}, Core.DEFAULTS);
  var goal = null;
  var convKey = null;
  var sending = false;
  var ticking = false;
  var kept = false;
  var OWN_MARK = /Continue working toward the active thread goal|goal 模式自动续跑/; // start of every prompt this script types (new and old wording)
  var ALLOW_DRAFT = /^(Allow|允许)$/;
  // Every text this script types is remembered (its beginning, across all tabs). Gemini keeps the
  // unsent drafts of all conversations in one localStorage entry that each open tab writes back as
  // a whole, so a tab holding an older copy brings back a draft that another tab has already sent.
  // Such a text showing up in an input box again is ours, not something the user wrote.
  var TYPED_KEY = 'goalTyped';
  var typedTexts = [];
  function norm(text) { return String(text || '').replace(/[@\s\u200b\ufeff\u00a0]/g, ''); }
  function bare(text) { // without the connector names in front
    var t = norm(text);
    var names = Core.mentionNames((goal && goal.mention) || config.mention).map(norm);
    for (var hit = true; hit;) {
      hit = false;
      names.forEach(function (n) { if (n && t.indexOf(n) === 0) { t = t.slice(n.length); hit = true; } });
    }
    return t;
  }
  function typedByUs(text) {
    var t = bare(text);
    return !!t && typedTexts.some(function (p) { return p.length < 12 ? t === p : t.indexOf(p.slice(0, 80)) === 0; });
  }
  async function rememberTyped(text) {
    var list = (await store.get(TYPED_KEY)) || [];
    var p = norm(text).slice(0, 160);
    if (p && list.indexOf(p) === -1) { list = list.concat([p]).slice(-80); store.set(TYPED_KEY, list); }
    typedTexts = list;
  }
  function own(text) {
    var t = String(text || '').trim();
    return OWN_MARK.test(t) || typedByUs(t) || (config.autoAllow !== false && ALLOW_DRAFT.test(t));
  }
  var waitReason = '';
  var watch = { hash: '', count: -1, since: Date.now() };
  // A Gemini tab in the background stops receiving the progress of its run: it keeps showing
  // "running" after the run ended on the server, or never shows the new reply at all. A freshly
  // loaded page shows the true state, so when the page says "running" but nothing in the last
  // reply has moved for this long, the page is loaded again.
  // Reloading often gets the account sent to Google's "unusual traffic" check, so this is a slow
  // safety net; the reload right after each send is what keeps a run's progress arriving. Every
  // reload is taken from an allowance all tabs share (see goal:reload in background.js).
  var STALE_RELOAD_HIDDEN_MS = 30 * 60000;
  var STALE_RELOAD_VISIBLE_MS = 30 * 60000;
  // A reload during a Gemini frontend hiccup can leave the composer fieldset disabled
  // (contenteditable="false"). Reload once after this wait (backing off up to STALE_RELOAD_HIDDEN_MS
  // across consecutive failed loads so an outage cannot cause a reload storm).
  var NO_EDITOR_RELOAD_MS = 2 * 60000;
  var NO_EDITOR_KEY = 'gemini-goal-no-editor-reloads';
  var noEditorSince = 0;
  var activity = { sig: '', since: Date.now() };
  var startedAt = Date.now();
  var FRESH_MS = 2 * 60000;        // a message is only sent from a page loaded within this time
  var VERIFY_AFTER_SEND_MS = 15000; // after sending, the page is loaded again to see whether the message arrived
  function loadedAt() { return Date.now() - performance.now(); }
  var SETTLE_MS = 20000; // a page that has just loaded draws the conversation and its stop button over several seconds
  var ui = null;
  var timer = 0;
  // Client mode: with a server set in the popup ({ url, key }), this browser does not run goals.
  // The panel's buttons are passed on to the server (another machine's browser with this
  // extension, which keeps running when this one sleeps) and the panel shows the goal's state there.
  var server = null;
  var mirroredAt = 0;
  function remote(op, args) { return ask({ type: 'remote', op: op, args: args }); }
  var hadId = !!(globalThis.chrome && chrome.runtime && chrome.runtime.id);
  // After the extension is reloaded or updated, this copy of the script is cut off from it.
  function orphaned() { return retired || (hadId && !(chrome.runtime && chrome.runtime.id)); }
  // One copy of this script runs in a page. A newer one (the extension was loaded again, or the
  // script got injected twice) announces itself, and an older one lets go of its locks at once, even
  // when it is stuck waiting for an answer that will never come. Only a live copy in the middle of
  // sending stays, or the message would go out twice.
  var retired = false;
  document.dispatchEvent(new Event('gemini-goal-takeover'));
  document.addEventListener('gemini-goal-takeover', function () {
    if (sending && !orphaned()) return;
    retired = true;
    clearInterval(timer);
    dropLock();
  });
  var found = { all: [], latest: [] }; // connectors seen in this conversation's user messages
  var picks = null;                    // boxes the user ticked before a goal exists; null = untouched
  var extras = [];                     // names typed in by hand
  var connSig = '';

  function conversationKey() {
    var m = /^\/(?:u\/\d+\/)?((?:app|gem\/[^/]+)\/[\w-]+)/.exec(location.pathname);
    return m ? m[1] : 'new';
  }
  function save() { if (goal) store.set('goal:' + convKey, goal); }

  function editorText(el) {
    if (!el) return '';
    return ((el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') ? el.value : (el.innerText || el.textContent || '')).trim();
  }
  function clearBox(box) {
    box.focus();
    document.execCommand('selectAll', false, null);
    document.execCommand('delete', false, null);
    if (editorText(box)) {
      if (box.tagName === 'TEXTAREA' || box.tagName === 'INPUT') {
        box.value = '';
        box.dispatchEvent(new Event('input', { bubbles: true }));
      } else {
        box.textContent = '';
        box.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'deleteContentBackward' }));
      }
    }
    watch.since = Date.now();
  }
  function getNoEditorReloads() {
    try { return Number(sessionStorage.getItem(NO_EDITOR_KEY)) || 0; } catch (e) { return 0; }
  }
  function setNoEditorReloads(n) {
    try { if (n) sessionStorage.setItem(NO_EDITOR_KEY, String(n)); else sessionStorage.removeItem(NO_EDITOR_KEY); } catch (e) { }
  }

  // setTimeout in a background tab is throttled by Chrome (down to once a minute), so while the
  // tab is hidden the extension's service worker keeps the time instead.
  function nap(ms) {
    if (!document.hidden) return sleep(ms);
    return new Promise(function (resolve) {
      setTimeout(resolve, ms);
      try { chrome.runtime.sendMessage({ type: 'goal:sleep', ms: ms }, function () { void chrome.runtime.lastError; resolve(); }); } catch (e) { }
    });
  }

  // While a goal runs, ask Chrome not to discard or freeze this tab when it sits in the background.
  function keepAwake() {
    if (kept) return;
    kept = true;
    try { chrome.runtime.sendMessage({ type: 'goal:keep' }, function () { void chrome.runtime.lastError; }); } catch (e) { }
    try {
      if (navigator.locks) navigator.locks.request('gemini-goal-' + Math.random().toString(36).slice(2), function () { return new Promise(function () { }); });
    } catch (e) { }
  }

  // The same conversation can be open in two tabs. Only one of them may drive its goal, or both would
  // send. The tab that holds the conversation's Web Lock drives; the other one just shows the state.
  var lockKey = null;      // conversation whose lock this tab holds or is asking for
  var lockHeld = false;
  var lockDenied = false;  // the lock manager answered: another tab has it
  var lockAskedAt = 0;
  var lockAsking = false;
  var lockRelease = null;
  function driver(key) {
    if (!navigator.locks) return true;
    if (lockKey !== key) {
      if (lockRelease) lockRelease();
      lockKey = key; lockHeld = false; lockDenied = false; lockRelease = null; lockAskedAt = Date.now();
    }
    if (lockHeld) return true;
    if (!lockAsking) {
      lockAsking = true;
      navigator.locks.request('gemini-goal-driver:' + key, { ifAvailable: true }, function (lock) {
        lockAsking = false;
        if (lockKey !== key) return undefined;
        if (!lock) { lockDenied = true; return undefined; }
        lockHeld = true; lockDenied = false;
        return new Promise(function (resolve) { lockRelease = resolve; });
      }).catch(function () { lockAsking = false; if (lockKey === key) lockHeld = true; });
    }
    // The answer normally comes within milliseconds. A page whose lock manager never answers has
    // nobody to coordinate with.
    return !lockDenied && Date.now() - lockAskedAt > 5000;
  }

  function dropLock() {
    if (lockRelease) lockRelease();
    lockKey = null; lockHeld = false; lockRelease = null;
  }

  function uniq(list) { return list.filter(function (n, i) { return n && list.indexOf(n) === i; }); }

  // Connectors the user attached to earlier messages here; `latest` is the most recent message that had any.
  function detectConnectors() {
    var all = [], latest = [];
    qsa('user-query').forEach(function (query) {
      var names = uniq(qsa('[data-at-mention-chip]', query).map(function (c) { return (c.textContent || '').trim(); }));
      if (names.length) latest = names;
      all = all.concat(names);
    });
    return { all: uniq(all), latest: latest };
  }

  function selectedNames() {
    if (goal) return Core.mentionNames(goal.mention);
    if (picks) return picks;
    return found.latest.length ? found.latest : Core.mentionNames(config.mention);
  }

  // Gemini pauses a run to ask "Let Gemini share info to complete your task?" (Allow / Don't allow).
  // While a goal is running the Allow button is pressed for the user, unless they turned that off in the panel.
  var askedNotified = false;
  var allowedAt = 0;
  var allowedBtn = null;
  function allowButton() {
    return qsa('spark-waiting-for-user-banner button, .v2-body-content button').filter(function (b) {
      return visible(b) && !b.disabled && b.getAttribute('aria-disabled') !== 'true' && /^(Allow|允许)$/.test((b.innerText || '').trim()); // an answered question stays on the page, disabled
    })[0] || null;
  }

  // "Time for a break?", Gemini's reminder after long use. It lies over the page and takes the
  // keyboard focus, so nothing can be typed into the input box until it is closed.
  function breakButton() {
    var box = qsa('[role="dialog"], [role="alertdialog"], dialog, mat-dialog-container').filter(function (d) {
      return /time for a break|休息一下/i.test(d.textContent || '');
    })[0];
    if (!box) return null;
    var buttons = Array.prototype.filter.call(box.querySelectorAll('button'), function (b) { return visible(b) && !b.disabled; });
    return buttons.filter(function (b) { return /^(got it|知道了|我知道了|好的?|确定)$/i.test((b.innerText || '').trim()); })[0] || (buttons.length === 1 ? buttons[0] : null);
  }
  async function closeBreakReminder() {
    for (var i = 0; i < 12; i++) {
      var b = breakButton();
      if (!b) return;
      if (i % 4 === 0) b.click();
      await nap(250);
    }
  }

  function observe() {
    var els = responseEls();
    var last = els.length ? els[els.length - 1] : null;
    // "Gemini said" is a screen-reader heading in front of every reply, not part of the answer.
    var text = last ? clean(responseText(last)).replace(/^Gemini said\s*/i, '') : '';
    var h = Core.hash(text);
    var now = Date.now();
    if (h !== watch.hash || els.length !== watch.count) { watch.hash = h; watch.count = els.length; watch.since = now; }
    var sig = els.length + ':' + (last ? (last.textContent || '').length : 0);
    if (sig !== activity.sig) { activity.sig = sig; activity.since = now; }
    var editor = first(SEL.editor);
    var draft = editorText(editor);
    var ownDraft = own(draft);
    // Connector chips alone are what a send that did not go through leaves behind, not something the user wrote.
    if (editor) qsa(CHIP, editor).forEach(function (c) { draft = draft.replace((c.textContent || '').trim(), ''); });
    draft = draft.replace(/[@\s\u200b\ufeff]/g, '');
    return {
      apiActive: active.size > 0,
      hasEditor: !!editor,
      busy: busy(last),
      stableMs: now - watch.since,
      responseCount: els.length,
      lastText: text,
      lastHash: h,
      error: (!text && !!first(SEL.error)) || /^(An error has occurred|Something went wrong|出了点问题|发生了错误)/i.test(text),
      // a prompt of ours that never went out is not the user's draft; it gets replaced and sent again
      userDraft: !!draft && !ownDraft
    };
  }

  function press(el) {
    ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click'].forEach(function (type) {
      el.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, view: window }));
    });
  }

  function findMentionOption(name, editor) {
    var want = name.toLowerCase();
    var hits = qsa(MENTION_MENU).filter(function (el) {
      if (!visible(el) || editor.contains(el) || (ui && ui.host.contains(el))) return false;
      var t = (el.innerText || el.textContent || '').trim().toLowerCase();
      return t.length < 200 && t.indexOf(want) !== -1;
    });
    if (!hits.length) return null;
    var roles = hits.filter(function (el) { return el.matches('[role="option"], [role="menuitem"], mat-option, button'); });
    var pool = innermost(roles.length ? roles : hits);
    var exact = pool.filter(function (el) { return (el.getAttribute('aria-label') || el.innerText || '').trim().toLowerCase() === want; });
    return exact[0] || pool[0];
  }

  // Type "@name" and pick the matching entry from the menu Gemini pops up, so the
  // connector is really attached. Returns false when no menu entry showed up.
  async function typeMention(editor, name) {
    var chips = qsa(CHIP, editor).length;
    caretToEnd(editor);
    document.execCommand('insertText', false, '@');
    await nap(250);
    document.execCommand('insertText', false, name);
    var started = Date.now();
    while (Date.now() - started < 3000) {
      var opt = findMentionOption(name, editor);
      if (opt) {
        press(opt);
        await nap(400);
        return qsa(CHIP, editor).length > chips || editorText(editor).indexOf('@' + name) === -1;
      }
      await nap(150);
    }
    return false;
  }

  function caretToEnd(el) {
    el.focus();
    var range = document.createRange();
    range.selectNodeContents(el);
    range.collapse(false);
    var sel = getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
  }

  // A reload of the extension while the question is out means no answer ever: whoever waits here may
  // hold the send lock or the conversation's lock, so the waiting ends when this copy is orphaned.
  function ask(message) {
    return new Promise(function (resolve) {
      var watch = setInterval(function () { if (orphaned()) done(null); }, 1000);
      function done(res) { clearInterval(watch); resolve(res || null); }
      try { chrome.runtime.sendMessage(message, function (res) { void chrome.runtime.lastError; done(res); }); } catch (e) { done(null); }
    });
  }

  // Send one message with its connectors attached. This tab is brought to the front for the moment
  // of sending (see background.js), then the front is given back. o.mode ("task" / "chat") is only
  // offered by a new chat; o.model is picked in the page's model picker.
  // Only one tab types and sends at a time. Two tabs doing it together take the front from each
  // other halfway through, and overwrite each other's drafts. o.key is the conversation the text is
  // meant for; o.still (optional) is asked again once it is this tab's turn.
  var SEND_LOCK = 'gemini-goal-send';
  var SEND_GAP_MS = 3000;            // between two tabs' messages, for Gemini to store the emptied draft
  var SEND_QUEUE_MS = 150000;        // the local service gives up on a command after 4 minutes
  // "Not sent, try again later", as opposed to an error that blocks the goal.
  function notSent(why) { var e = new Error(why); e.retry = true; return e; }
  async function withSendLock(fn) {
    var answers = !!navigator.locks && await Promise.race([
      navigator.locks.query().then(function () { return true; }, function () { return false; }),
      sleep(3000).then(function () { return false; })
    ]);
    if (!answers) return fn(); // no lock manager: nobody to coordinate with
    return new Promise(function (resolve, reject) {
      var entered = false;
      var ctl = new AbortController();
      var timeout = setTimeout(function () { if (!entered) ctl.abort(); }, SEND_QUEUE_MS);
      navigator.locks.request(SEND_LOCK, { signal: ctl.signal }, async function () {
        entered = true;
        clearTimeout(timeout);
        try { resolve(await fn()); } catch (e) { reject(e); }
        await sleep(SEND_GAP_MS);
      }).catch(function () {
        clearTimeout(timeout);
        if (!entered) reject(notSent('前面还有页面在发送，排队超时，这条消息没有发送'));
      });
    });
  }

  function sendText(names, text, o) {
    var key = (o && o.key) || conversationKey();
    return withSendLock(async function () {
      if (conversationKey() !== key) throw notSent('页面已经换到别的会话，这条消息没有发送');
      if (o && o.still && !o.still()) throw notSent('轮到发送时页面状态已经变了，这条消息没有发送');
      await rememberTyped(text);
      return showAndSend(names, text, o, key);
    });
  }

  async function showAndSend(names, text, o, key) {
    var shown = null;
    if (document.hidden) {
      shown = await ask({ type: 'goal:show' });
      if (shown && shown.wait) throw notSent(shown.wait);
      if (orphaned()) throw notSent('扩展刚重新加载，这条消息没有发送');
      for (var v = 0; v < 40 && document.hidden; v++) await sleep(250);
      await sleep(500);
    }
    try {
      await closeBreakReminder();
      if (o && o.mode && !(await pickMode(o.mode))) {
        var visBtns = qsa('button, [role="tab"], [role="radio"]').filter(visible).map(function (b) {
          var t = label(b) || b.getAttribute('aria-label') || '';
          return t.slice(0, 32);
        }).filter(Boolean).slice(0, 20);
        throw new Error('这个页面上没有 Chat/Task 开关 (url=' + location.href + ', model=' + pickedModel() + ', buttons=' + JSON.stringify(visBtns) + ')');
      }
      return await typeAndSend(names, text, o && o.model, key);
    } finally { if (shown) await ask({ type: 'goal:unshow', frontWindow: shown.frontWindow, activeTab: shown.activeTab }); }
  }

  // The box holds this text and nothing else: a draft Gemini put back meanwhile would sit in front
  // of it or behind it.
  function boxHolds(text) {
    var want = norm(text), have = bare(editorText(first(SEL.editor)));
    return have.indexOf(want.slice(0, 40)) === 0 && have.slice(-24) === want.slice(-24) && Math.abs(have.length - want.length) <= want.length * 0.1 + 8;
  }
  function plain(names, text) { return names.map(function (n) { return '@' + n + ' '; }).join('') + text; }

  // Resolves to { picked, emptied }: whether the connectors were attached, and whether Gemini took
  // the message out of the input box.
  async function typeAndSend(names, text, model, key) {
    var editor = first(SEL.editor);
    if (!editor) throw new Error('找不到输入框');
    var rich = editor.tagName !== 'TEXTAREA' && editor.tagName !== 'INPUT';
    var typed = false;
    var picked = false;
    if (rich && names.length) {
      editor.focus();
      document.execCommand('selectAll', false, null);
      document.execCommand('delete', false, null);
      picked = true;
      for (var i = 0; i < names.length && picked; i++) picked = await typeMention(editor, names[i]);
      if (picked) {
        caretToEnd(editor);
        document.execCommand('insertText', false, text);
        typed = editorText(editor).indexOf(text.trim().split('\n').pop().trim().slice(-24)) !== -1;
      }
    }
    if (!typed) { picked = false; setEditor(editor, plain(names, text)); }
    await nap(300);
    if (!boxHolds(text)) {
      picked = false;
      editor = first(SEL.editor) || editor;
      clearBox(editor);
      setEditor(editor, plain(names, text));
      await nap(500);
      if (!boxHolds(text)) { clearBox(first(SEL.editor) || editor); throw notSent('输入框里的内容和要发的对不上，这条消息没有发送'); }
    }
    // The send button only appears once Gemini has taken in the typed text, which is slow in a
    // background tab. Pressing before that falls through to a key press that does nothing.
    for (var w = 0; w < 120; w++) {
      if (all(SEL.send).some(function (b) { return !b.disabled && !/stop/i.test(b.getAttribute('aria-label') || ''); })) break;
      await nap(250);
    }
    if (model) await chooseModel(model);
    editor = first(SEL.editor) || editor;
    if (key && conversationKey() !== key) {
      if (own(editorText(editor))) clearBox(editor);
      throw notSent('打字的时候页面换到了别的会话，这条消息没有发送');
    }
    // One press only. Whether it went through is read from a freshly loaded page afterwards; pressing
    // again here is how duplicate and empty messages got sent.
    clickSend(editor);
    // In a background tab Gemini takes its time over the press (6 to 10 s measured), and emptying
    // the input box before it gets there cancels the message.
    for (var n = 0; n < 160; n++) {
      await nap(250);
      var ed = first(SEL.editor);
      if (!ed || !editorText(ed)) return { picked: picked, emptied: true };
    }
    // Nothing of ours stays behind in the input box.
    var left = first(SEL.editor);
    if (left) clearBox(left);
    return { picked: picked, emptied: false };
  }

  function notify(title, message) {
    try { chrome.runtime.sendMessage({ type: 'goal:notify', title: title, message: message }, function () { void chrome.runtime.lastError; }); } catch (e) { }
  }

  // Load the page again if the shared allowance has a reload to give; otherwise wait for a later tick.
  async function reload(beforeReload) {
    var res = await ask({ type: 'goal:reload' });
    if (res && !res.ok) {
      if (waitReason !== '排队等待刷新页面') { waitReason = '排队等待刷新页面'; render(); }
      return false;
    }
    if (beforeReload) beforeReload();
    location.reload();
    return true;
  }

  async function tick() {
    if (sending || (ticking && !orphaned())) return;
    ticking = true;
    try { await tickOnce(); } finally { ticking = false; }
  }

  async function tickOnce() {
    if (orphaned()) {
      // A fresh copy of this script is injected after a reload; this one steps aside.
      clearInterval(timer);
      dropLock(); // or the fresh copy could never become the driver
      if (ui) ui.host.remove();
      return;
    }
    // The Gemini app can rebuild <body> while it starts up and drop the panel with it.
    if (ui && !ui.host.isConnected) (document.body || document.documentElement).appendChild(ui.host);
    var key = conversationKey();
    if (key !== convKey) {
      if (convKey === 'new' && key !== 'new' && goal && goal.awaiting) {
        store.remove('goal:new');
        convKey = key;
        save();
      } else {
        var prevKey = convKey;
        convKey = key;
        goal = (await store.get('goal:' + key)) || null;
        mirroredAt = 0;
        watch.since = Date.now();
        noEditorSince = 0;
        if (prevKey !== null) setNoEditorReloads(0);
        picks = null;
        extras = [];
      }
      render();
    }
    found = detectConnectors();
    if (connSig !== found.all.join('|') + '>' + found.latest.join('|')) render();
    if (server && server.url) { if (convKey !== 'new') await mirror(); return; }
    var obs = observe();
    // A tab that is not driving a goal (it moved to another conversation, or the goal stopped) lets
    // go of the lock, or the tab that has the goal open waits on it for good.
    if (!goal || goal.status !== 'active') { dropLock(); return; }
    await closeBreakReminder();
    if (!driver(convKey)) {
      if (waitReason !== '这个会话在另一个标签页里运行') { waitReason = '这个会话在另一个标签页里运行'; render(); }
      return;
    }
    keepAwake();
    var now = Date.now();
    var allow = allowButton();
    if (allow) {
      activity.since = now; // not stale: the page is waiting for an answer, so it must not be reloaded
      noEditorSince = 0;
      if (config.autoAllow !== false) {
        if (now - allowedAt > (allow === allowedBtn ? 15000 : 3000)) {
          allowedAt = now; allowedBtn = allow;
          allow.click(); goal.allowed = (goal.allowed || 0) + 1; save(); render();
        }
        return;
      }
      if (waitReason !== '等你确认工具调用') { waitReason = '等你确认工具调用'; render(); }
      if (!askedNotified) { askedNotified = true; notify('Gemini goal: 等你确认', 'Gemini 在等你点 Allow / Don\'t allow\n' + goal.objective.slice(0, 120)); }
      return;
    }
    askedNotified = false;
    // A prompt of ours (or a stray "Allow" left behind after auto-allow) in the input box makes the
    // page show "send" instead of "stop" during a run and blocks the next turn as a user draft.
    var box = first(SEL.editor);
    var boxText = editorText(box);
    if (boxText) typedTexts = (await store.get(TYPED_KEY)) || typedTexts;
    if (box && own(boxText) && (!ALLOW_DRAFT.test(boxText) || now - allowedAt > 15000)) { clearBox(box); return; }
    if (now - startedAt < SETTLE_MS) { if (waitReason !== '页面刚加载') { waitReason = '页面刚加载'; render(); } return; }
    if (obs.hasEditor) {
      noEditorSince = 0;
      setNoEditorReloads(0);
    } else {
      if (!noEditorSince) noEditorSince = now;
      if (!obs.busy && !obs.apiActive && now - noEditorSince >= Math.min(NO_EDITOR_RELOAD_MS * Math.pow(2, getNoEditorReloads()), STALE_RELOAD_HIDDEN_MS)) {
        await reload(function () { setNoEditorReloads(getNoEditorReloads() + 1); });
        return;
      }
    }
    if (obs.busy && !obs.apiActive && !obs.userDraft && now - activity.since > (document.hidden ? STALE_RELOAD_HIDDEN_MS : STALE_RELOAD_VISIBLE_MS)) { await reload(); return; }
    if (goal.awaiting && loadedAt() < goal.lastSentAt && now - goal.lastSentAt > VERIFY_AFTER_SEND_MS) { await reload(); return; }
    var seenBefore = goal.seen;
    var d = Core.decide(goal, obs, now);
    // A reply to one of our messages has just settled: keep how long that turn ran and how it ended,
    // so it is visible whether Gemini works a full turn or wraps up early.
    if (goal.seen !== seenBefore && goal.lastSentAt) { // not by reply count: the page only shows the last ten messages
      var hist = goal.history || [];
      if (!hist.length || hist[hist.length - 1].turn !== goal.turns) {
        hist.push({ turn: goal.turns, minutes: Math.max(0, Math.round((activity.since - goal.lastSentAt) / 60000)), verdict: obs.error ? 'error' : Core.parseVerdict(obs.lastText).status, chars: obs.lastText.length });
        goal.history = hist.slice(-30);
        save();
      }
    }
    // An agent session (bin/gemini-agent) keeps the text of its last replies, for the caller to read.
    if (goal.agent && goal.seen !== seenBefore && goal.lastSentAt) {
      goal.replies = (goal.replies || []).filter(function (r) { return r.turn !== goal.turns; })
        .concat([{ turn: goal.turns, at: now, text: obs.lastText.slice(-30000) }]).slice(-6);
      save();
    }
    if (d.action === 'wait') {
      if (waitReason !== d.reason) { waitReason = d.reason; render(); }
      return;
    }
    waitReason = '';
    if (d.action === 'finish') {
      goal.status = d.status;
      goal.note = d.note;
      save();
      render();
      notify('Gemini goal: ' + STATUS_TEXT[d.status], (d.note ? d.note + '\n' : '') + goal.objective.slice(0, 120));
      return;
    }
    if (d.action === 'send') {
      // Only a page that was loaded a moment ago shows the true state of the conversation.
      if (now - loadedAt() > FRESH_MS) { await reload(); return; }
      sending = true;
      try {
        var turnKey = convKey;
        var res = await sendText(Core.mentionNames(goal.mention), Core.buildPrompt(Object.assign({}, goal, { mention: '' })), {
          model: goal.model, key: turnKey,
          // waiting for the other tabs can take a while: the goal may have been stopped, or Gemini started again
          still: function () { return convKey === turnKey && goal && goal.status === 'active' && !observe().busy; }
        });
        Core.noteSent(goal, d, obs, Date.now());
        goal.note = d.reason + (goal.mention && !res.picked ? '（没选中 ' + goal.mention + ' 的菜单项，按纯文本发送）' : '');
      } catch (e) {
        if (e && e.retry) { waitReason = e.message; render(); return; } // the next tick decides again
        goal.status = 'blocked';
        goal.note = String((e && e.message) || e);
      } finally {
        sending = false;
      }
      save();
      render();
    }
  }

  // Client mode: read the goal's state from the server every 15 s.
  async function mirror() {
    if (Date.now() - mirroredAt < 15000) return;
    mirroredAt = Date.now();
    var r = await remote('status', { key: convKey });
    if (r && r.ok) {
      goal = r.data.goal;
      waitReason = '在服务器上：' + (r.data.page ? (r.data.page.waiting || (r.data.page.busy ? 'Gemini 正在运行' : '空闲')) : '页面未打开');
    } else if (r && /no such session/.test(r.error)) goal = null;
    else waitReason = '连不上服务器：' + ((r && r.error) || '');
    render();
  }

  // Client mode: the server starts the goal. An existing conversation is taken over as it is; on a
  // new chat the server opens the conversation and this tab then goes to it.
  async function remoteStart(objective) {
    var fresh = conversationKey() === 'new';
    var r = await remote(fresh ? 'start' : 'adopt', { key: conversationKey(), objective: objective, mention: selectedNames().join(', '), maxTurns: config.maxTurns, mode: 'task' });
    if (!r || !r.ok) { ui.q('.note').textContent = '服务器没有接受：' + ((r && r.error) || '连不上'); return; }
    if (fresh) { location.href = location.pathname.replace(/app.*$/, '') + r.data.key; return; }
    mirroredAt = 0;
  }

  function start(objective, opts) {
    goal = null;
    found = detectConnectors();
    goal = Core.newGoal(objective, Object.assign({}, config, { mention: selectedNames().join(', ') }, opts || {}));
    convKey = conversationKey();
    watch.since = Date.now();
    save();
    render();
  }

  // ---- agent sessions ------------------------------------------------------
  // bin/gemini-agent drives a conversation as a subagent: the task is the goal's objective, so the
  // loop above keeps it working until it reports COMPLETE or BLOCKED. These are the page-side steps.

  // New chat page: send the objective as the first goal message, then keep the goal under the
  // conversation's own address (never under "new", which every new-chat tab shares).
  async function begin(o) {
    await waitForEditor(30000);
    if (conversationKey() !== 'new') throw new Error('不是新对话页面');
    var names = Core.mentionNames(o.mention !== undefined ? o.mention : config.mention);
    sending = true;
    try {
      var obs = observe();
      var picked = (await sendText(names, Core.buildPrompt({ objective: o.objective, mention: '' }), { mode: o.mode, model: o.model })).picked;
      for (var i = 0; i < 240 && conversationKey() === 'new'; i++) await nap(250);
      if (conversationKey() === 'new') throw new Error('消息没有发出去（Gemini 没有为它建立会话）');
      var cfg = Object.assign({}, config, { mention: names.join(', ') });
      if (o.maxTurns !== undefined) cfg.maxTurns = o.maxTurns;
      goal = Core.newGoal(o.objective, cfg);
      goal.agent = true;
      goal.name = o.name || '';
      goal.model = o.model || '';
      Core.noteSent(goal, {}, obs, Date.now());
      convKey = conversationKey();
      save();
      render();
      return { key: convKey, url: location.href, model: pickedModel(), connectors: names, picked: picked };
    } finally { sending = false; }
  }

  // A message from the caller into an existing session: a follow-up when Gemini is idle, a steer
  // when it is running. The goal is active again afterwards (with a new objective if one is given).
  async function say(o) {
    await waitForEditor(30000);
    if (o.key && conversationKey() !== o.key) throw new Error('页面上是另一个会话（' + conversationKey() + '），这条消息没有发送');
    goal = (await store.get('goal:' + conversationKey())) || null;
    if (!goal) throw new Error('这个会话没有目标');
    convKey = conversationKey();
    sending = true;
    try {
      var obs = observe();
      if (o.model) goal.model = o.model;
      var res = await sendText(Core.mentionNames(goal.mention), o.text, { model: goal.model, key: convKey });
      if (!res.emptied) throw new Error('按了发送，但 Gemini 没有收下这条消息，请重发');
      if (o.objective) goal.objective = o.objective;
      goal.status = 'active'; goal.note = ''; goal.retries = 0; goal.errorStreak = 0;
      Core.noteSent(goal, {}, obs, Date.now());
      save();
      render();
      return { turn: goal.turns, picked: res.picked, wasRunning: obs.busy };
    } finally { sending = false; }
  }

  // Which entries of the page's own storage hold a text this script typed (Gemini keeps unsent drafts).
  function storedDrafts() {
    var out = [];
    [['local', function () { return localStorage; }], ['session', function () { return sessionStorage; }]].forEach(function (p) {
      try {
        var s = p[1]();
        for (var i = 0; i < s.length; i++) {
          var k = s.key(i), v = String(s.getItem(k) || ''), at = v.search(/Continue working toward the active/);
          if (at !== -1) out.push({ area: p[0], key: k, size: v.length, around: v.slice(Math.max(0, at - 80), at + 60) });
        }
      } catch (e) { }
    });
    return out;
  }

  function peek() {
    var obs = observe();
    return { url: location.href, hidden: document.hidden, busy: obs.busy, responses: obs.responseCount, text: obs.lastText.slice(-4000), waiting: waitReason, asking: !!allowButton(), dialogs: qsa('[role="dialog"], [role="alertdialog"], dialog, mat-dialog-container').map(function (d) { return d.tagName.toLowerCase() + ': ' + (d.innerText || d.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 160); }).slice(0, 5), draft: editorText(first(SEL.editor)).slice(0, 4000), key: conversationKey(), stored: storedDrafts(), asked: qsa('user-query').slice(-3).map(function (q) { return (q.innerText || q.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 200); }) };
  }

  // Stop the running reply and pause the goal.
  function halt() {
    var b = stopButton();
    if (b) b.click();
    if (goal && goal.status === 'active') { goal.status = 'paused'; goal.note = ''; save(); render(); }
    return { stopped: !!b };
  }

  var AGENT = { 'agent:begin': begin, 'agent:say': say, 'agent:peek': peek, 'agent:halt': halt };
  try {
    chrome.runtime.onMessage.addListener(function (msg, sender, reply) {
      var fn = msg && AGENT[msg.type];
      if (!fn || orphaned()) return false;
      Promise.resolve().then(function () { return fn(msg); }).then(
        function (data) { reply({ ok: true, data: data }); },
        function (e) { reply({ ok: false, error: String((e && e.message) || e) }); });
      return true;
    });
  } catch (e) { }

  // ---- panel -------------------------------------------------------------

  var CSS = [
    ':host { all: initial; }',
    '.box { position: fixed; right: 16px; bottom: 96px; z-index: 2147483000; font: 12px/1.45 system-ui, sans-serif; color: #e8eaed; background: #202124; border: 1px solid #3c4043; border-radius: 10px; box-shadow: 0 4px 16px rgba(0,0,0,.35); width: 290px; }',
    '.box.min { width: auto; }',
    '.head { display: flex; align-items: center; gap: 6px; padding: 7px 10px; cursor: move; user-select: none; touch-action: none; }',
    '.dot { width: 8px; height: 8px; border-radius: 50%; background: #5f6368; flex: none; }',
    '.dot.active { background: #34a853; } .dot.paused, .dot.limit, .dot.budget_limited { background: #fbbc04; } .dot.complete { background: #4285f4; } .dot.blocked, .dot.error, .dot.stalled { background: #ea4335; }',
    '.title { flex: 1; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }',
    '.body { padding: 0 10px 10px; } .min .body { display: none; }',
    'textarea, input { box-sizing: border-box; width: 100%; font: inherit; color: inherit; background: #171717; border: 1px solid #3c4043; border-radius: 6px; padding: 5px 6px; }',
    'textarea { height: 96px; resize: vertical; }',
    '.row { display: flex; gap: 6px; margin-top: 6px; } .row label { flex: 1; color: #9aa0a6; }',
    'button { font: inherit; color: #e8eaed; background: #3c4043; border: 0; border-radius: 6px; padding: 5px 10px; cursor: pointer; } button.main { background: #1a73e8; } button[hidden] { display: none; }',
    '.conns { display: flex; flex-wrap: wrap; gap: 4px 12px; margin-top: 8px; } .conns label { display: flex; align-items: center; gap: 4px; cursor: pointer; }',
    '.conns input { width: auto; margin: 0; } .hint { margin-top: 8px; color: #9aa0a6; } .add { margin-top: 6px; }',
    '.note { margin-top: 6px; color: #9aa0a6; word-break: break-word; }',
    '.opt { display: flex; align-items: center; gap: 4px; margin-top: 8px; cursor: pointer; } .opt input { width: auto; margin: 0; }',
    '.hist { margin-top: 6px; color: #9aa0a6; white-space: pre-line; }'
  ].join('\n');

  function buildPanel() {
    var stale = document.getElementById('gemini-goal-panel');
    if (stale) stale.remove();
    var host = document.createElement('div');
    host.id = 'gemini-goal-panel';
    var rootNode = host.attachShadow({ mode: 'open' });
    // Built with DOM calls, not innerHTML: the Gemini page enforces Trusted Types.
    function el(tag, cls, text, attrs) {
      var n = document.createElement(tag);
      if (cls) n.className = cls;
      if (text) n.textContent = text;
      Object.keys(attrs || {}).forEach(function (k) { n.setAttribute(k, attrs[k]); });
      for (var i = 4; i < arguments.length; i++) n.appendChild(arguments[i]);
      return n;
    }
    function field(label, cls, attrs) { return el('label', '', label, null, el('input', cls, '', attrs)); }
    rootNode.appendChild(el('style', '', CSS));
    rootNode.appendChild(el('div', 'box min', '', null,
      el('div', 'head', '', null, el('span', 'dot'), el('span', 'title', 'Goal'), el('span', 'fold', '▴')),
      el('div', 'body', '', null,
        el('textarea', 'objective', '', { placeholder: '目标：写清楚最终要达到的状态和验收方式' }),
        el('div', 'hint', '每条续跑消息带上的 @ 连接器'),
        el('div', 'conns'),
        el('input', 'add', '', { placeholder: '添加其他连接器，回车确认' }),
        el('div', 'row', '', null, field('轮数预算（空=不限）', 'turns', { type: 'number', min: '0' }), field('静止秒数', 'idle', { type: 'number', min: '2' })),
        el('label', 'opt', '', null, el('input', 'auto', '', { type: 'checkbox' }), document.createTextNode('自动点 Allow（Gemini 的工具调用确认）')),
        el('div', 'row', '', null, el('button', 'main start', '开始'), el('button', 'pause', '暂停'), el('button', 'resume', '继续'), el('button', 'clear', '清除')),
        el('div', 'note'),
        el('div', 'hist'))));
    ['keydown', 'keyup', 'keypress', 'paste', 'input'].forEach(function (type) {
      host.addEventListener(type, function (e) { e.stopPropagation(); });
    });
    function q(sel) { return rootNode.querySelector(sel); }
    ui = { host: host, q: q, el: el };
    // Drag by the header; a press without movement folds or unfolds the panel.
    // The panel is pinned by its bottom-right corner, so folding and unfolding keep that corner in place.
    var drag = null;
    var anchor = null;
    function place(pos) {
      if (pos) anchor = pos;
      if (!anchor) return;
      var box = q('.box');
      var r = box.getBoundingClientRect();
      box.style.right = Math.max(0, Math.min(anchor.right, innerWidth - r.width)) + 'px';
      box.style.bottom = Math.max(0, Math.min(anchor.bottom, innerHeight - r.height)) + 'px';
    }
    ui.place = place;
    q('.head').addEventListener('pointerdown', function (e) {
      var r = q('.box').getBoundingClientRect();
      drag = { dx: r.right - e.clientX, dy: r.bottom - e.clientY, x: e.clientX, y: e.clientY, moved: false };
      try { q('.head').setPointerCapture(e.pointerId); } catch (err) { }
    });
    q('.head').addEventListener('pointermove', function (e) {
      if (!drag) return;
      if (!drag.moved && Math.abs(e.clientX - drag.x) + Math.abs(e.clientY - drag.y) < 4) return;
      drag.moved = true;
      place({ right: innerWidth - e.clientX - drag.dx, bottom: innerHeight - e.clientY - drag.dy });
    });
    q('.head').addEventListener('pointerup', function () {
      var moved = drag && drag.moved;
      drag = null;
      if (!moved) { q('.box').classList.toggle('min'); place(); return; }
      var r = q('.box').getBoundingClientRect();
      place({ right: innerWidth - r.right, bottom: innerHeight - r.bottom });
      store.set('goalPanelPos', anchor);
    });
    q('.start').addEventListener('click', function () {
      var objective = q('.objective').value.trim();
      if (!objective) { q('.note').textContent = '先填写目标'; return; }
      config.mention = selectedNames().join(', ');
      config.maxTurns = Math.max(0, Math.floor(Number(q('.turns').value) || 0));
      config.idleMs = Math.max(2, Number(q('.idle').value) || Core.DEFAULTS.idleMs / 1000) * 1000;
      saveConfig();
      if (server && server.url) remoteStart(objective); else start(objective);
    });
    // Changing a setting while a goal exists applies to that goal from the next message on.
    function choose(names) {
      if (goal) { goal.mention = names.join(', '); save(); } else picks = names;
      render();
    }
    q('.conns').addEventListener('change', function () {
      choose(Array.prototype.slice.call(q('.conns').querySelectorAll('input')).filter(function (b) { return b.checked; }).map(function (b) { return b.value; }));
    });
    q('.add').addEventListener('change', function () {
      var names = Core.mentionNames(q('.add').value);
      q('.add').value = '';
      extras = uniq(extras.concat(names));
      choose(uniq(selectedNames().concat(names)));
    });
    q('.objective').addEventListener('change', function () {
      var text = q('.objective').value.trim();
      if (goal && text) { goal.objective = text; save(); }
      render();
    });
    ['turns', 'idle'].forEach(function (name) {
      q('.' + name).addEventListener('change', function () {
        if (!goal) return;
        goal.maxTurns = Math.max(0, Math.floor(Number(q('.turns').value) || 0));
        goal.idleMs = Math.max(2, Number(q('.idle').value) || goal.idleMs / 1000) * 1000;
        save();
        render();
      });
    });
    function saveConfig() { store.set('goalConfig', { mention: config.mention, maxTurns: config.maxTurns, idleMs: config.idleMs, autoAllow: config.autoAllow !== false }); }
    q('.auto').addEventListener('change', function () { config.autoAllow = q('.auto').checked; saveConfig(); });
    function pass(op, args) { remote(op, Object.assign({ key: convKey }, args)).then(function () { mirroredAt = 0; }); }
    q('.pause').addEventListener('click', function () { if (server && server.url) return pass('stop'); if (goal) { goal.status = 'paused'; goal.note = ''; save(); render(); } });
    q('.resume').addEventListener('click', function () {
      if (!goal) return;
      if (server && server.url) return pass('resume');
      if (goal.status === 'limit' || goal.status === 'budget_limited') goal.maxTurns += (config.maxTurns || goal.maxTurns);
      goal.status = 'active'; goal.note = ''; goal.retries = 0; goal.errorStreak = 0; goal.hashes = []; goal.awaiting = false; goal.resumedAt = Date.now();
      watch.since = Date.now();
      save(); render();
    });
    q('.clear').addEventListener('click', function () { if (server && server.url) return pass('close', { forget: true }); goal = null; store.remove('goal:' + convKey); render(); });
    (document.body || document.documentElement).appendChild(host);
  }

  function render() {
    if (!ui) return;
    if (orphaned()) return;
    if (!ui.host.isConnected) (document.body || document.documentElement).appendChild(ui.host);
    var q = ui.q;
    var status = goal ? goal.status : '';
    q('.dot').className = 'dot ' + status;
    q('.title').textContent = goal ? 'Goal · ' + STATUS_TEXT[status] + ' · ' + goal.turns + (goal.maxTurns ? '/' + goal.maxTurns : '') + ' 轮' : 'Goal · 未设置';
    if (goal && ui.host.shadowRoot.activeElement !== q('.objective')) q('.objective').value = goal.objective;
    var chosen = selectedNames();
    var options = uniq(found.all.concat(chosen, extras, Core.mentionNames(config.mention)));
    connSig = found.all.join('|') + '>' + found.latest.join('|');
    var sig = options.join('|') + '>' + chosen.join('|');
    if (q('.conns').getAttribute('data-sig') !== sig) {
      q('.conns').setAttribute('data-sig', sig);
      q('.conns').textContent = '';
      options.forEach(function (name) {
        var box = ui.el('input', '', '', { type: 'checkbox', value: name });
        box.checked = chosen.indexOf(name) !== -1;
        var label = ui.el('label', '', '', null, box);
        label.appendChild(document.createTextNode(name));
        q('.conns').appendChild(label);
      });
      if (!options.length) q('.conns').textContent = '本会话里还没用过连接器，可在下面添加';
    }
    if (document.activeElement !== ui.host) {
      q('.turns').value = String((goal ? goal.maxTurns : config.maxTurns) || '');
      q('.idle').value = String(Math.round((goal ? goal.idleMs : config.idleMs) / 1000));
    }
    q('.auto').checked = config.autoAllow !== false;
    q('.start').hidden = !!goal;
    q('.pause').hidden = status !== 'active';
    q('.resume').hidden = !goal || status === 'active' || status === 'complete';
    q('.clear').hidden = !goal;
    var VERDICT_TEXT = { complete: '报告完成', 'continue': '目标仍在进行', blocked: '报告阻塞', none: '目标仍在进行', error: '报错' };
    q('.hist').textContent = goal && goal.history && goal.history.length ? goal.history.slice(-5).map(function (h) {
      return '第 ' + h.turn + ' 轮：跑了 ' + h.minutes + ' 分钟，' + VERDICT_TEXT[h.verdict] + '，回复 ' + h.chars + ' 字';
    }).join('\n') + (goal.allowed ? '\n已自动点 Allow ' + goal.allowed + ' 次' : '') : (goal && goal.allowed ? '已自动点 Allow ' + goal.allowed + ' 次' : '');
    q('.note').textContent = goal ? (status === 'active' && waitReason ? waitReason : goal.note) : '填好目标后点开始；当前对话停下且未完成时会自动发消息让它继续。';
  }

  async function init() {
    server = (await store.get('server')) || null;
    var saved = await store.get('goalConfig');
    if (saved) Object.assign(config, saved);
    buildPanel();
    var pos = await store.get('goalPanelPos');
    if (pos && typeof pos.right === 'number') ui.place(pos);
    await tick();
    if (retired) return;
    render();
    timer = setInterval(function () { tick().catch(function () { sending = false; }); }, 1000);
  }

  // The service worker's alarm calls in every 30 s, so the loop still runs when this tab's own timers are throttled.
  try {
    chrome.runtime.onMessage.addListener(function (msg) {
      if (msg && msg.type === 'goal:tick' && !orphaned()) tick().catch(function () { sending = false; });
      return false;
    });
  } catch (e) { }

  // A goal changed in another tab (started, paused, cleared, finished) shows up here too.
  try {
    chrome.storage.onChanged.addListener(function (changes, area) {
      if (area !== 'local' || orphaned() || sending) return;
      if (changes.server) { server = changes.server.newValue || null; mirroredAt = 0; }
      var c = changes['goal:' + convKey];
      if (!c) return;
      goal = c.newValue || null;
      render();
    });
  } catch (e) { }

  globalThis.__geminiGoal = { start: start, state: function () { return goal; }, typeMention: typeMention };
  init();
})();
