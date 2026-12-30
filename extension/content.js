'use strict';

var SEL = {
  editor: ['div.ql-editor[contenteditable="true"][role="textbox"]', 'textarea[aria-label*="prompt" i]', 'textarea[placeholder*="prompt" i]', '[contenteditable="true"][aria-label*="Gemini" i]', '[contenteditable="true"][data-placeholder*="Gemini" i]', 'rich-textarea div[contenteditable="true"]', '[contenteditable="true"][role="textbox"]', '.ql-editor[contenteditable="true"]', 'div[contenteditable="true"][aria-label*="prompt" i]', 'textarea[data-testid*="prompt" i]', 'textarea'],
  send: ['gem-icon-button.send-button button', '.send-button-container button.send-button', 'button[aria-label="发送"]', 'button[data-testid="send-button"]', 'button[aria-label*="Send message" i]', 'button[aria-label*="send" i]', 'button[mattooltip*="Send" i]', 'button[data-testid*="send" i]', 'button[aria-label*="submit" i]'],
  stop: ['gem-icon-button.stop button', 'button[aria-label*="Stop response" i]', 'button[aria-label*="Stop generating" i]', 'button[aria-label*="停止" i]', '[class*="stop-generating" i]', 'button[aria-label*="Stop" i]', 'button[mattooltip*="Stop" i]', 'button[data-testid*="stop" i]', 'button[aria-label*="cancel" i]', '.stop-button'],
  response: ['model-response', '[data-content-type="model"]', '[data-testid*="response" i]', '.response-content', '.message-content'],
  responseText: ['.model-response-text .markdown', '.response-container .markdown', '.markdown', '[data-testid="response-content"]', '.response-text', '.message-text', '.md'],
  newChat: ['[data-test-id="new-chat-button"] a', '[data-test-id="new-chat-button"]', 'button[aria-label*="New chat" i]', 'a[aria-label*="New chat" i]', 'a[aria-label*="发起新对话"]', 'button[mattooltip*="New chat" i]', 'a[href*="/app"][data-testid*="new" i]'],
  error: ['[aria-label*="Retry" i]', '.error-message', '[data-testid*="error" i]', '[class*="rate-limit" i]']
};

var active = new Map();

// A tab that has been in the background for five minutes gets its timers cut to about one per
// minute by Chrome ("intensive throttling"), and the Gemini page then takes minutes to send a
// message or show progress. Chrome exempts pages that hold an open WebRTC data channel, so two
// peer connections are joined to each other inside the page (nothing leaves the machine).
function holdTimers() {
  if (globalThis.__geminiBridgeRtc) return;
  try {
    var a = new RTCPeerConnection(), b = new RTCPeerConnection();
    a.onicecandidate = function (e) { if (e.candidate) b.addIceCandidate(e.candidate).catch(function () {}); };
    b.onicecandidate = function (e) { if (e.candidate) a.addIceCandidate(e.candidate).catch(function () {}); };
    var channel = a.createDataChannel('keep');
    globalThis.__geminiBridgeRtc = { a: a, b: b, channel: channel };
    a.createOffer()
      .then(function (offer) { return a.setLocalDescription(offer); })
      .then(function () { return b.setRemoteDescription(a.localDescription); })
      .then(function () { return b.createAnswer(); })
      .then(function (answer) { return b.setLocalDescription(answer); })
      .then(function () { return a.setRemoteDescription(b.localDescription); })
      .catch(function () {});
  } catch (e) { }
}
holdTimers();

function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
function qsa(sel, root) { try { return Array.prototype.slice.call((root || document).querySelectorAll(sel)); } catch (e) { return []; } }
function visible(el) {
  if (!el) return false;
  var r = el.getBoundingClientRect();
  var s = getComputedStyle(el);
  return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none' && !el.closest('[aria-hidden="true"]');
}
function first(selectors, root) {
  for (var i = 0; i < selectors.length; i++) {
    var els = qsa(selectors[i], root);
    for (var j = 0; j < els.length; j++) if (visible(els[j])) return els[j];
  }
  return null;
}
function all(selectors, root) {
  var out = [];
  for (var i = 0; i < selectors.length; i++) {
    var els = qsa(selectors[i], root);
    for (var j = 0; j < els.length; j++) if (visible(els[j]) && out.indexOf(els[j]) === -1) out.push(els[j]);
  }
  return out;
}
// The stop button of a running reply. A message of the user's own is also a button whose label is the
// message text, so a message that merely contains the word "stop" must not count.
function stopButton() {
  for (var i = 0; i < SEL.stop.length; i++) {
    var els = qsa(SEL.stop[i]);
    for (var j = 0; j < els.length; j++) {
      var el = els[j];
      if (visible(el) && !el.closest('user-query') && (el.getAttribute('aria-label') || '').length < 60) return el;
    }
  }
  return null;
}
function innermost(els) { return els.filter(function (el) { return !els.some(function (o) { return o !== el && o.contains(el); }); }); }

function waitForEditor(timeoutMs) {
  return new Promise(function (resolve, reject) {
    var started = Date.now();
    (function tick() {
      var el = first(SEL.editor);
      if (el) return resolve(el);
      if (!/not logged in|sign in/i.test(document.body ? document.body.innerText.slice(0, 400) : '')) { }
      if (Date.now() - started > timeoutMs) return reject(new Error('Gemini editor not found; is the tab logged in at gemini.google.com?'));
      setTimeout(tick, 200);
    })();
  });
}

function waitIdle(timeoutMs) {
  return new Promise(function (resolve) {
    var started = Date.now();
    (function tick() {
      if (!stopButton()) return resolve(true);
      if (Date.now() - started > timeoutMs) return resolve(false);
      setTimeout(tick, 200);
    })();
  });
}

function setEditor(el, text) {
  var tag = el.tagName;
  if (tag === 'TEXTAREA' || tag === 'INPUT') {
    var proto = tag === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    var setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
    setter.call(el, text);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return;
  }
  el.focus();
  document.execCommand('selectAll', false, null);
  document.execCommand('insertText', false, text);
  var now = (el.innerText || el.textContent || '').trim();
  if (now !== text.trim()) {
    el.textContent = text;
    el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
  }
}

function pressEnter(el) {
  el.focus();
  var init = { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true };
  el.dispatchEvent(new KeyboardEvent('keydown', init));
  el.dispatchEvent(new KeyboardEvent('keypress', init));
  el.dispatchEvent(new KeyboardEvent('keyup', init));
}

function clickSend(editor) {
  var btns = all(SEL.send).filter(function (b) {
    return !b.hasAttribute('disabled') && !b.closest('[class*="stop" i], gem-icon-button.stop') && !/stop/i.test(b.getAttribute('aria-label') || '');
  });
  if (btns.length) { btns[0].click(); return 'button'; }
  pressEnter(editor);
  return 'enter';
}

function responseEls() {
  return innermost(all(SEL.response));
}
function responseText(el) {
  var t = first(SEL.responseText, el) || el;
  var noise = Array.prototype.slice.call(t.querySelectorAll('.thinking-indicator, .loading-indicator, [class*="thinking"], thinking-tag, mat-spinner'));
  noise.forEach(function (n) { n.style.visibility = 'hidden'; });
  var text = (t.innerText || t.textContent || '').trim();
  noise.forEach(function (n) { n.style.visibility = ''; });
  return text;
}
function clean(s) {
  return s.replace(/\u00a0/g, ' ').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n')
    .replace(/(?:^|\n)\s*Gemini can make mistakes[^\n]*/i, '')
    .replace(/^\s*Gemini said\s*/i, '').trim(); // screen-reader heading in front of every reply
}
function busy(el) {
  if (stopButton()) return true;
  if (!el) return false;
  if (el.getAttribute('aria-busy') === 'true') return true;
  // The stop button is replaced by the send button as soon as the input box has text in it, so the
  // animated dots in the reply are what shows a run in progress then.
  if (el.querySelector('thinking-dots-animation')) return true; // has no size of its own, so no visibility test
  return !!first(['.thinking', '.thinking-indicator', '.loading', '.loading-indicator', 'mat-spinner', '[class*="ProgressContainer" i]', '[data-state="generating"]', '[data-state="thinking"]'], el);
}

function pressEl(el) {
  ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click'].forEach(function (type) {
    el.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, view: window }));
  });
}
function label(el) { return (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim(); }

// Chat / Task switch next to the input box.
var MODE_LABELS = { chat: /^(chat|聊天)$/i, task: /^(task|任务)$/i };
function modeButtons() {
  var re = /^(chat|task|聊天|任务)$/i;
  var primary = qsa('button[aria-pressed]').filter(function (b) { return visible(b) && re.test(label(b)); });
  if (primary.length) return primary;
  return qsa('[role="tab"], [role="radio"], button[aria-selected], button[aria-checked]').filter(function (b) { return visible(b) && re.test(label(b)); });
}
function modeActive(el) {
  return el.getAttribute('aria-pressed') === 'true' || el.getAttribute('aria-selected') === 'true' || el.getAttribute('aria-checked') === 'true';
}
async function pickMode(mode) {
  var re = MODE_LABELS[String(mode || '').toLowerCase()];
  if (!re) return false;
  var btn = null;
  for (var w = 0; w < 80; w++) {
    btn = modeButtons().filter(function (b) { return re.test(label(b)); })[0] || null;
    if (btn) break;
    await sleep(250);
  }
  if (!btn) return false;
  if (modeActive(btn)) return true;
  pressEl(btn);
  for (var i = 0; i < 20; i++) {
    await sleep(150);
    var now = modeButtons().filter(function (b) { return re.test(label(b)); })[0];
    if (now && modeActive(now)) return true;
  }
  throw new Error('could not switch to ' + mode + ' mode');
}

// The model picker ("Open mode picker, currently Carbon"): entries are Auto and the model names.
async function pickModel(name) {
  var want = String(name).toLowerCase();
  // A page opened while the machine is short of memory shows the picker late: wait for it, and if it still
  // is not there say "not sent, try again" (e.retry) instead of blocking the goal.
  var btn = null;
  for (var w = 0; w < 180 && !btn; w++) {
    btn = qsa('button[data-test-id="bard-mode-menu-button"]').filter(visible)[0];
    if (!btn) await sleep(250);
  }
  if (!btn) { var late = new Error('model picker not found on the Gemini page'); late.retry = true; throw late; }
  if (label(btn).toLowerCase() === want) return;
  pressEl(btn);
  var items = [];
  for (var i = 0; i < 20 && !items.length; i++) {
    await sleep(150);
    items = qsa('[data-test-id^="bard-mode-option-"]').filter(visible);
  }
  var hit = items.filter(function (it) { return (' ' + label(it).toLowerCase() + ' ').indexOf(' ' + want + ' ') !== -1; })[0];
  if (!hit) {
    var names = items.map(function (it) { return label(it); });
    pressEl(btn);
    qsa('.cdk-overlay-backdrop').forEach(function (b) { b.click(); });
    throw new Error('model "' + name + '" is not in the Gemini model picker; it offers: ' + names.join(' | '));
  }
  if (hit.getAttribute('aria-checked') === 'true') { pressEl(btn); qsa('.cdk-overlay-backdrop').forEach(function (b) { b.click(); }); return; }
  pressEl(hit);
  for (var j = 0; j < 30; j++) {
    await sleep(150);
    var shown = qsa('button[data-test-id="bard-mode-menu-button"]').filter(visible)[0];
    if (shown && label(shown).toLowerCase() === want && !qsa('[data-test-id^="bard-mode-option-"]').filter(visible).length) return;
  }
  // Say what the page shows instead: when the model's limit is used up the entry stays in the menu but cannot be chosen.
  var note = qsa('[role="dialog"], [role="alertdialog"], [role="alert"], [role="status"], .mat-mdc-snack-bar-container, .mdc-tooltip__surface').filter(visible)
    .map(function (e) { return (e.innerText || '').replace(/\s+/g, ' ').trim(); }).filter(Boolean).join(' / ').slice(0, 200);
  throw new Error('the Gemini model picker did not switch to "' + name + '" (button shows "' + pickedModel() + '", entry reads "' +
    (hit.innerText || label(hit)).replace(/\s+/g, ' ').trim().slice(0, 160) + '", disabled=' + (hit.getAttribute('aria-disabled') || hit.disabled || false) + (note ? ', page says: ' + note : '') + ')');
}
function pickedModel() {
  var btn = qsa('button[data-test-id="bard-mode-menu-button"]').filter(visible)[0];
  return btn ? label(btn) : '';
}

// The model is chosen last and checked just before sending: another extension on the page (Gemini
// Voyager's "default model") puts its own choice back a moment after a chat opens.
async function chooseModel(name) {
  var wanted = String(name).toLowerCase();
  for (var attempt = 0; attempt < 4; attempt++) {
    await pickModel(name);
    await sleep(200);
    if (pickedModel().toLowerCase() === wanted) return;
  }
  throw new Error('the Gemini model picker keeps going back to "' + pickedModel() + '" instead of "' + name + '"');
}

// Mode, model and @connectors asked for by an API request, then the prompt text itself.
async function prepare(editor, msg) {
  var o = msg.options || {};
  if (o.mode && !(await pickMode(o.mode))) {
    // The switch is only on a new chat.
    var fresh = first(SEL.newChat);
    if (fresh) { fresh.click(); await sleep(1500); }
    editor = await waitForEditor(15000);
    if (!(await pickMode(o.mode))) throw new Error('no Chat/Task switch on the Gemini page');
  }
  var names = o.connectors || [];
  if (!names.length) { setEditor(editor, msg.text); return editor; }
  var attach = globalThis.__geminiGoal && globalThis.__geminiGoal.typeMention;
  if (!attach) throw new Error('connector support is not loaded');
  editor.focus();
  document.execCommand('selectAll', false, null);
  document.execCommand('delete', false, null);
  for (var i = 0; i < names.length; i++) {
    if (!(await attach(editor, names[i]))) {
      document.execCommand('selectAll', false, null);
      document.execCommand('delete', false, null);
      throw new Error('connector "' + names[i] + '" was not offered by the Gemini @ menu');
    }
  }
  var range = document.createRange();
  range.selectNodeContents(editor);
  range.collapse(false);
  var sel = getSelection();
  sel.removeAllRanges();
  sel.addRange(range);
  document.execCommand('insertText', false, msg.text);
  return editor;
}

async function waitForAnswer(beforeCount, baseline, state, timeoutMs) {
  var started = Date.now();
  var candidate = null;
  var lastLen = -1;
  var stableSince = Date.now();
  var partial = '';
  while (Date.now() - started < timeoutMs) {
    if (state.cancelled) return { text: clean(partial), partial: true };
    var els = responseEls();
    var last = els.length ? els[els.length - 1] : null;
    if (els.length > beforeCount) candidate = last;
    else if (last && responseText(last) && responseText(last) !== baseline) candidate = last;
    if (candidate) {
      partial = clean(responseText(candidate)); // without the heading, which shows up before the answer does
      var len = partial.length;
      var working = busy(candidate);
      var err = first(SEL.error);
      if (len > 0 && len === lastLen && !working && !err && Date.now() - stableSince > 1200) {
        return { text: clean(partial), partial: false };
      }
      if (err && len === 0 && !working) return { text: '', partial: false, error: 'Gemini showed an error state (retry button)' };
      if (len !== lastLen) stableSince = Date.now();
      lastLen = len;
    } else {
      stableSince = Date.now();
    }
    await sleep(250);
  }
  return { text: clean(partial), partial: true, error: 'timeout waiting for Gemini answer' };
}

async function handlePrompt(msg) {
  var id = msg.requestId;
  var state = { cancelled: false };
  active.set(id, state);
  var options = msg.options || {};
  try {
    if (options.newChat) {
      var btn = first(SEL.newChat);
      if (btn) { btn.click(); await sleep(1500); }
    }
    var editor = await waitForEditor(options.editorWaitMs || 15000);
    await waitIdle(12000);
    editor = await prepare(editor, msg); // may start a new chat, so the replies are counted after it
    var before = responseEls();
    var baseline = before.length ? responseText(before[before.length - 1]) : '';
    await sleep(150);
    if (options.model) await chooseModel(options.model);
    var used = pickedModel();
    var via = clickSend(editor);
    var timeoutMs = Math.min(options.timeoutMs || 120000, 300000);
    var res = await waitForAnswer(before.length, baseline, state, timeoutMs);
    if (state.cancelled) res.partial = true;
    return { ok: !res.error || !!res.text, text: res.text || '', error: res.error || '', partial: !!res.partial, meta: { via: via, url: location.href, responses: before.length, model: used } };
  } catch (e) {
    return { ok: false, text: '', error: String((e && e.message) || e), partial: false, meta: {} };
  } finally {
    active.delete(id);
  }
}

chrome.runtime.onMessage.addListener(function (msg, sender, reply) {
  if (!msg || !msg.type) return false;
  if (msg.type === 'gemini:prompt') {
    handlePrompt(msg).then(reply).catch(function (e) { reply({ ok: false, text: '', error: String(e), meta: {} }); });
    return true;
  }
  if (msg.type === 'gemini:cancel') {
    var s = active.get(msg.requestId);
    if (s) s.cancelled = true;
    reply({ ok: true });
    return true;
  }
  if (msg.type === 'gemini:ping') {
    reply({ ok: true, url: location.href, title: document.title });
    return true;
  }
  return false;
});