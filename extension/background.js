'use strict';
importScripts('goal-core.js');
var HOST = 'com.gemini_bridge';
var ICON = chrome.runtime.getURL('icon.png');
var port = null;
var pendingCount = 0;
var cancelled = new Set();
var settings = { timeoutMs: 120000, newChat: false };
var reconnectTimer = null;
var chain = Promise.resolve();
var RELOAD_GAP_MS = 30000;
var RELOADS_PER_HOUR = 60; // 120 an hour brought up the check after about an hour; stay at half of that
var reloads = []; // times of the page loads granted in the last hour
var checking = false; // some tab is on Google's "unusual traffic" page
// Loading Gemini pages in quick succession is what gets the account sent to Google's "unusual
// traffic" check, and tabs that each keep their own clock end up loading at the same moment. So
// every page load this extension causes (a reload, or opening a goal's conversation again) is
// taken from one allowance: any two are at least RELOAD_GAP_MS apart, at most RELOADS_PER_HOUR in
// an hour, and none at all while a tab is on the check page. A refused tab asks again on its next tick.
function takePageLoad() {
  if (checking) return false;
  var now = Date.now();
  reloads = reloads.filter(function (t) { return now - t < 3600000; });
  var ok = reloads.length < RELOADS_PER_HOUR && (!reloads.length || now - reloads[reloads.length - 1] >= RELOAD_GAP_MS);
  if (ok) reloads.push(now);
  return ok;
}

// Only a person can pass that check, so its page is put in front of them as soon as it appears: the
// tab is selected and its window raised. That happens once per check page (remembered across
// restarts of this service worker), so somebody who looks at another page meanwhile is not pulled
// back. Until the check is passed no other tab takes the front and no page is opened.
var CHECK_KEY = 'checkTab';
var CHECK_WAIT = 'Google 正在要求人机验证，验证页已切到最前面，通过之前先不发送、不开新页面';
var checkChain = Promise.resolve();
function isCheckPage(url) { return /^https:\/\/(?:[\w-]+\.)*google\.[a-z.]+\/sorry(?:[\/?]|$)/.test(url || ''); }
function lookForCheck() {
  checkChain = checkChain.then(async function () {
    var found = (await chrome.tabs.query({})).filter(function (t) { return isCheckPage(t.url); });
    checking = found.length > 0;
    var shown = (await chrome.storage.session.get(CHECK_KEY))[CHECK_KEY];
    if (!checking) { if (shown) await chrome.storage.session.remove(CHECK_KEY); return; }
    if (found.some(function (t) { return t.id === shown; })) return;
    var tab = found[0], o = {};
    o[CHECK_KEY] = tab.id;
    await chrome.storage.session.set(o);
    var win = await chrome.windows.get(tab.windowId);
    await chrome.tabs.update(tab.id, { active: true });
    await chrome.windows.update(tab.windowId, win.state === 'minimized' ? { state: 'normal', focused: true } : { focused: true });
    await chrome.notifications.create({ type: 'basic', iconUrl: ICON, title: 'Gemini goal: 需要人机验证', message: '验证页已切到最前面。通过之前不会再发送消息、刷新或打开 Gemini 页面。' });
  }).catch(function () {});
  return checkChain;
}
chrome.tabs.onUpdated.addListener(function (id, info) { if (info.url) lookForCheck(); });
chrome.tabs.onRemoved.addListener(function () { if (checking) lookForCheck(); });
lookForCheck();

function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

chrome.storage.local.get(settings).then(function (s) { settings = Object.assign(settings, s); });

function post(obj) {
  if (!port) return false;
  try { port.postMessage(obj); return true; } catch (e) { return false; }
}

function connect() {
  if (port) return;
  try {
    port = chrome.runtime.connectNative(HOST);
  } catch (e) {
    scheduleReconnect();
    return;
  }
  port.onMessage.addListener(onHostMessage);
  port.onDisconnect.addListener(function () {
    var err = chrome.runtime.lastError;
    port = null;
    // A browser without the local service installed (a client of another machine's goal server)
    // has no host to connect to; trying again every two seconds would only fill the error list.
    if (err && /host not found/i.test(err.message || '')) return;
    scheduleReconnect();
  });
  post({ type: 'hello', version: '0.1.0' });
}
function scheduleReconnect() {
  if (reconnectTimer) return;
  reconnectTimer = setTimeout(function () { reconnectTimer = null; connect(); }, 2000);
}

function onHostMessage(msg) {
  if (!msg || !msg.type) return;
  if (msg.type === 'request') enqueue(msg);
  else if (msg.type === 'agent') agentOp(msg);
  else if (msg.type === 'cancel') {
    cancelled.add(msg.id);
    chrome.tabs.query({ url: 'https://gemini.google.com/*' }).then(function (tabs) {
      tabs.forEach(function (t) {
        chrome.tabs.sendMessage(t.id, { type: 'gemini:cancel', requestId: msg.id }, function () { void chrome.runtime.lastError; });
      });
    });
  } else if (msg.type === 'ping') post({ type: 'pong', id: msg.id, ok: true });
}

// API requests get a tab of their own, in a window of its own, and never touch the user's
// conversations (which may be running goals). The tab is remembered for as long as it stays open.
var API_TAB_KEY = 'apiTabId';
var apiUsedAt = 0;
async function openWindow(url) {
  var front = null;
  try { front = await chrome.windows.getLastFocused(); } catch (e) { }
  var win = await chrome.windows.create({ url: url, focused: false, type: 'normal' });
  // Some window managers raise a new window anyway; give the front back to the window the user was in.
  if (front && front.id !== win.id) chrome.windows.update(front.id, { focused: true }).catch(function () {});
  return win;
}
async function ensureTab() {
  var saved = (await chrome.storage.local.get(API_TAB_KEY))[API_TAB_KEY];
  if (saved) {
    try {
      var tab = await chrome.tabs.get(saved);
      if (/^https:\/\/gemini\.google\.com\//.test(tab.url || tab.pendingUrl || '')) return tab.id;
    } catch (e) { }
  }
  var win = await openWindow('https://gemini.google.com/app');
  var id = win.tabs[0].id;
  var o = {}; o[API_TAB_KEY] = id;
  await chrome.storage.local.set(o);
  return id;
}

function sendToTab(tabId, message, timeoutMs) {
  return new Promise(function (resolve, reject) {
    var deadline = Date.now() + timeoutMs;
    var lastErr = null;
    (function attempt() {
      chrome.tabs.sendMessage(tabId, message, function (res) {
        var err = chrome.runtime.lastError;
        if (!err) return resolve(res || { ok: false, error: 'empty reply' });
        lastErr = new Error(err.message);
        if (!/could not establish connection|receiving end does not exist/i.test(err.message) || Date.now() > deadline) return reject(lastErr);
        setTimeout(attempt, 400);
      });
    })();
  });
}

async function handleRequest(msg) {
  apiUsedAt = Date.now();
  var tabId = await ensureTab();
  var timeoutMs = Math.min((msg.options && msg.options.timeoutMs) || settings.timeoutMs || 120000, 300000);
  var options = Object.assign({}, msg.options || {}, { timeoutMs: timeoutMs, newChat: !!(msg.options && msg.options.newChat) || !!settings.newChat });
  var res = await sendToTab(tabId, { type: 'gemini:prompt', requestId: msg.id, text: msg.text, options: options }, timeoutMs + 10000);
  return { type: 'result', id: msg.id, ok: !!res.ok, text: String(res.text || ''), error: String(res.error || ''), partial: !!res.partial, meta: Object.assign({ tabId: tabId }, res.meta || {}) };
}

function enqueue(msg) {
  pendingCount++;
  var p = chain.then(function () {
    if (cancelled.has(msg.id)) throw new Error('cancelled before send');
    return handleRequest(msg);
  });
  chain = p.catch(function () {});
  p.then(
    function (res) { pendingCount--; cancelled.delete(msg.id); post(res); },
    function (err) { pendingCount--; cancelled.delete(msg.id); post({ type: 'result', id: msg.id, ok: false, text: '', error: String((err && err.message) || err), meta: {} }); }
  );
}

chrome.runtime.onMessage.addListener(function (msg, sender, reply) {
  if (!msg) return false;
  if (msg.type === 'status') {
    reply({ ok: true, connected: !!port, pending: pendingCount, settings: settings, extensionId: chrome.runtime.id });
    return true;
  }
  if (msg.type === 'settings') {
    settings = Object.assign(settings, msg.settings || {});
    chrome.storage.local.set(settings);
    reply({ ok: true, settings: settings });
    return true;
  }
  if (msg.type === 'openGemini') {
    chrome.tabs.create({ url: 'https://gemini.google.com/app' });
    reply({ ok: true });
    return true;
  }
  if (msg.type === 'goal:notify') {
    chrome.notifications.create({ type: 'basic', iconUrl: ICON, title: String(msg.title || 'Gemini goal'), message: String(msg.message || '') }).catch(function () {});
    reply({ ok: true });
    return true;
  }
  if (msg.type === 'goal:sleep') {
    setTimeout(function () { reply({ ok: true }); }, Math.min(Number(msg.ms) || 0, 20000));
    return true;
  }
  // A hidden Gemini page does not take a message reliably (the @ menu does not open, the send press
  // is dropped or held back until the page is looked at). So for the few seconds of sending, the
  // goal's tab is brought to the front, and afterwards the window that was in front gets it back.
  if (msg.type === 'goal:show') {
    if (checking) { reply({ ok: false, wait: CHECK_WAIT }); return true; }
    (async function () {
      var tab = sender.tab;
      var front = null, wasActive = null;
      try { front = await chrome.windows.getLastFocused(); } catch (e) { }
      try { wasActive = (await chrome.tabs.query({ windowId: tab.windowId, active: true }))[0] || null; } catch (e) { }
      await chrome.tabs.update(tab.id, { active: true }).catch(function () {});
      await chrome.windows.update(tab.windowId, { focused: true }).catch(function () {});
      reply({ ok: true, frontWindow: front ? front.id : null, activeTab: wasActive && wasActive.id !== tab.id ? wasActive.id : null });
    })();
    return true;
  }
  if (msg.type === 'goal:unshow') {
    if (checking) { reply({ ok: true }); return true; } // the check page came up meanwhile and keeps the front
    (async function () {
      if (msg.activeTab) await chrome.tabs.update(msg.activeTab, { active: true }).catch(function () {});
      if (msg.frontWindow && sender.tab && msg.frontWindow !== sender.tab.windowId) await chrome.windows.update(msg.frontWindow, { focused: true }).catch(function () {});
      reply({ ok: true });
    })();
    return true;
  }
  if (msg.type === 'goal:reload') {
    reply({ ok: takePageLoad() });
    return true;
  }
  // Client mode (see goal.js): pass a panel action on to the server's /agent API.
  if (msg.type === 'remote') {
    chrome.storage.local.get('server').then(function (o) {
      var s = o.server || {};
      return fetch(String(s.url).replace(/\/+$/, '') + '/agent/' + msg.op, {
        method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + (s.key || '') }, body: JSON.stringify(msg.args || {})
      }).then(function (r) {
        return r.json().then(function (j) { return r.ok ? { ok: true, data: j } : { ok: false, error: j.error ? j.error.message : 'HTTP ' + r.status }; });
      });
    }).then(reply, function (e) { reply({ ok: false, error: String((e && e.message) || e) }); });
    return true;
  }
  if (msg.type === 'goal:keep') {
    if (sender.tab) chrome.tabs.update(sender.tab.id, { autoDiscardable: false }).catch(function () {});
    reply({ ok: true });
    return true;
  }
  if (msg.type === 'pingTab') {
    ensureTab().then(function (id) { return sendToTab(id, { type: 'gemini:ping' }, 8000); }).then(reply).catch(function (e) { reply({ ok: false, error: String(e) }); });
    return true;
  }
  return false;
});

// Pages opened before an install or reload keep a dead copy of the content scripts; give them a live one.
function inject(tabId) {
  return chrome.scripting.executeScript({ target: { tabId: tabId }, files: ['content.js', 'goal-core.js', 'goal.js'] }).catch(function () {});
}
function reinject() {
  chrome.tabs.query({ url: 'https://gemini.google.com/*' }).then(function (tabs) {
    tabs.forEach(function (t) { if (!t.discarded) inject(t.id); });
  });
}
chrome.runtime.onInstalled.addListener(reinject);

// Goal mode heartbeat. A background tab's own timers are throttled or stopped by Chrome, so every
// 30 s each Gemini tab is told to check its goal; a tab without a live script gets one, and a tab
// Chrome discarded while its goal was still running is loaded again.
function goalKey(url) {
  try {
    var m = /^\/(?:u\/\d+\/)?((?:app|gem\/[^/]+)\/[\w-]+)/.exec(new URL(url).pathname);
    return 'goal:' + (m ? m[1] : 'new');
  } catch (e) { return ''; }
}
// A goal that is still active keeps running even if its tab got closed, or Chrome or the machine
// was restarted: the conversation is opened again, one conversation per granted page load. Pausing or clearing the goal is how it is stopped.
var reopenedAt = {};
function reopenClosedGoals(tabs) {
  var open = {};
  tabs.forEach(function (t) { open[goalKey(t.url || t.pendingUrl || '')] = true; });
  chrome.storage.local.get(null).then(function (all) {
    Object.keys(all).forEach(function (key) {
      var m = /^goal:((?:app|gem\/[^/]+)\/[\w-]+)$/.exec(key);
      if (!m || !all[key] || all[key].status !== 'active' || open[key]) return;
      if (Date.now() - (reopenedAt[key] || 0) < 5 * 60000 || !takePageLoad()) return;
      reopenedAt[key] = Date.now();
      // into the sessions' own window: "the current window" may not exist (right after Chrome
      // starts it can be the profile picker)
      openAgentTab('https://gemini.google.com/' + m[1]).catch(function () {});
    });
  });
}

function goalHeartbeat() {
  lookForCheck().then(function () { return chrome.tabs.query({}); }).then(function (everything) {
    var tabs = everything.filter(function (t) { return /^https:\/\/gemini\.google\.com\//.test(t.url || t.pendingUrl || ''); });
    reopenClosedGoals(tabs);
    closeIdlePages(tabs);
    tabs.forEach(function (t) {
      if (t.discarded) {
        if (checking) return;
        var key = goalKey(t.url || '');
        if (key) chrome.storage.local.get(key).then(function (o) { if (o[key] && o[key].status === 'active') chrome.tabs.reload(t.id).catch(function () {}); });
        return;
      }
      chrome.tabs.sendMessage(t.id, { type: 'goal:tick' }, function () {
        var err = chrome.runtime.lastError;
        if (!(err && /receiving end does not exist|could not establish connection/i.test(err.message) && t.status === 'complete')) return;
        // A page that failed to load (no network yet right after boot) shows Chrome's error page,
        // where no script can run, and Chrome does not try again by itself. It is loaded again,
        // within the shared allowance.
        chrome.scripting.executeScript({ target: { tabId: t.id }, files: ['content.js', 'goal-core.js', 'goal.js'] }).catch(function (e) {
          if (/error page/i.test(String(e && e.message)) && takePageLoad()) chrome.tabs.reload(t.id).catch(function () {});
        });
      });
    });
  });
}
// ---- agent sessions (bin/gemini-agent) ------------------------------------
// A session is a Gemini conversation with a goal, used as a subagent from the command line. Its id
// is the conversation id in the page address, so it survives closing the tab and restarting Chrome.
// All sessions share one window of their own.
var AGENT_WINDOW_KEY = 'agentWindowId';
async function openAgentTab(url) {
  if (checking) throw new Error(CHECK_WAIT);
  var saved = (await chrome.storage.local.get(AGENT_WINDOW_KEY))[AGENT_WINDOW_KEY];
  if (saved) {
    try { await chrome.windows.get(saved); return await chrome.tabs.create({ windowId: saved, url: url, active: true }); } catch (e) { }
  }
  var win = await openWindow(url);
  var o = {}; o[AGENT_WINDOW_KEY] = win.id;
  await chrome.storage.local.set(o);
  return win.tabs[0];
}
async function tabFor(key, open) {
  var tabs = await chrome.tabs.query({ url: 'https://gemini.google.com/*' });
  var tab = tabs.filter(function (t) { return goalKey(t.url || t.pendingUrl || '') === 'goal:' + key; })[0];
  if (tab || !open) return tab || null;
  return openAgentTab('https://gemini.google.com/' + key);
}
function tell(tabId, message) {
  return sendToTab(tabId, message, 60000).then(function (r) {
    if (!r.ok) throw new Error(r.error || 'no answer from the Gemini page');
    return r.data;
  });
}
async function readGoal(key) {
  var goal = (await chrome.storage.local.get('goal:' + key))['goal:' + key];
  if (!goal) throw new Error('no such session: ' + key);
  return goal;
}
// The pages follow a goal changed here through chrome.storage.onChanged.
async function editGoal(key, change) {
  var goal = await readGoal(key);
  change(goal);
  var o = {}; o['goal:' + key] = goal;
  await chrome.storage.local.set(o);
  return goal;
}
var AGENT_OPS = {
  // Load the extension again from its folder. Restarting Chrome does not do that: it keeps running
  // the copy of this service worker it cached when the extension was last loaded or reloaded.
  reload: async function () {
    setTimeout(function () { chrome.runtime.reload(); }, 300);
    return { version: chrome.runtime.getManifest().version };
  },
  start: async function (a) {
    var tab = await openAgentTab('https://gemini.google.com/app');
    try {
      var r = await tell(tab.id, Object.assign({ type: 'agent:begin' }, a));
      agentUsedAt[r.key] = Date.now();
      return r;
    } catch (e) { chrome.tabs.remove(tab.id).catch(function () {}); throw e; }
  },
  // A goal for a conversation that already exists, started from another browser's panel. The
  // conversation is opened here and the goal loop takes it from there.
  adopt: async function (a) {
    if (!/^app\/[\w-]+$/.test(String(a.key))) throw new Error('not a conversation: ' + a.key);
    var cfg = (await chrome.storage.local.get('goalConfig')).goalConfig || {};
    var goal = GoalCore.newGoal(a.objective, Object.assign({}, cfg, a.mention === undefined ? {} : { mention: a.mention }, a.maxTurns === undefined ? {} : { maxTurns: a.maxTurns }));
    goal.agent = true;
    goal.name = a.name || '';
    var o = {}; o['goal:' + a.key] = goal;
    await chrome.storage.local.set(o);
    agentUsedAt[a.key] = Date.now();
    await tabFor(a.key, true);
    return { key: a.key };
  },
  send: async function (a) {
    await readGoal(a.key);
    agentUsedAt[a.key] = Date.now();
    var tab = await tabFor(a.key, true);
    return tell(tab.id, { type: 'agent:say', key: a.key, text: a.text, objective: a.objective, model: a.model });
  },
  // Texts typed before the pages kept a record of them (see TYPED_KEY in goal.js): a, texts: [...].
  remember: async function (a) {
    var list = (await chrome.storage.local.get('goalTyped')).goalTyped || [];
    (a.texts || []).forEach(function (t) {
      var p = String(t).replace(/[@\s\u200b\ufeff\u00a0]/g, '').slice(0, 160);
      if (p && list.indexOf(p) === -1) list.push(p);
    });
    list = list.slice(-80);
    await chrome.storage.local.set({ goalTyped: list });
    return { kept: list.length };
  },
  status: async function (a) {
    var goal = await readGoal(a.key);
    var tab = await tabFor(a.key, false);
    var page = tab && !tab.discarded ? await tell(tab.id, { type: 'agent:peek' }).catch(function () { return null; }) : null;
    return { goal: goal, open: !!tab, page: page };
  },
  list: async function () {
    var all = await chrome.storage.local.get(null);
    var tabs = await chrome.tabs.query({ url: 'https://gemini.google.com/*' });
    var open = {};
    tabs.forEach(function (t) { open[goalKey(t.url || t.pendingUrl || '')] = true; });
    return { sessions: Object.keys(all).filter(function (k) { return /^goal:app\/[\w-]+$/.test(k); }).map(function (k) {
      var g = all[k];
      return { key: k.slice(5), agent: !!g.agent, name: g.name || '', model: g.model || '', status: g.status, turns: g.turns, open: !!open[k], lastSentAt: g.lastSentAt, objective: String(g.objective).slice(0, 200) };
    }) };
  },
  stop: async function (a) {
    var tab = await tabFor(a.key, false);
    var r = tab ? await tell(tab.id, { type: 'agent:halt' }) : { stopped: false };
    await editGoal(a.key, function (g) { if (g.status === 'active') { g.status = 'paused'; g.note = ''; } });
    return r;
  },
  // Same as the panel's 继续 button; the conversation is opened again if its tab was closed.
  resume: async function (a) {
    var cfg = (await chrome.storage.local.get('goalConfig')).goalConfig || {};
    await editGoal(a.key, function (g) {
      if (g.status === 'limit' || g.status === 'budget_limited') g.maxTurns += (cfg.maxTurns || g.maxTurns);
      g.status = 'active'; g.note = ''; g.retries = 0; g.errorStreak = 0; g.hashes = []; g.awaiting = false; g.resumedAt = Date.now();
    });
    agentUsedAt[a.key] = Date.now();
    await tabFor(a.key, true);
    return {};
  },
  // A goal left active would get its tab opened again by the heartbeat, so it is paused first.
  close: async function (a) {
    await editGoal(a.key, function (g) { if (g.status === 'active') { g.status = 'paused'; g.note = ''; } });
    var tab = await tabFor(a.key, false);
    if (tab) await chrome.tabs.remove(tab.id);
    if (a.forget) await chrome.storage.local.remove('goal:' + a.key);
    return { closed: !!tab };
  }
};
// Pages are only kept while they are needed. An agent session that is no longer running has its
// page closed (send and resume open it again; its replies are kept in storage), and the API tab is
// closed after ten minutes without a request.
var agentUsedAt = {}; // session key -> when a command last started, sent to or resumed it
function closeIdlePages(tabs) {
  var now = Date.now();
  chrome.storage.local.get(null).then(function (all) {
    var kept = {};
    tabs.forEach(function (t) {
      var key = goalKey(t.url || '');
      var g = all[key];
      if (g && g.agent && g.status !== 'active' && now - (agentUsedAt[key.slice(5)] || 0) > 2 * 60000) { chrome.tabs.remove(t.id).catch(function () {}); return; }
      // A goal's conversation open more than once (a restored tab plus a reopened one): one copy
      // stays. A copy that is the tab shown in its window is never closed.
      if (!g || key === 'goal:new') return;
      if (!kept[key]) kept[key] = t;
      else if (!t.active) chrome.tabs.remove(t.id).catch(function () {});
      else if (!kept[key].active) { chrome.tabs.remove(kept[key].id).catch(function () {}); kept[key] = t; }
    });
  });
  if (!pendingCount && now - apiUsedAt > 10 * 60000) {
    chrome.storage.local.get(API_TAB_KEY).then(function (o) {
      if (!o[API_TAB_KEY]) return;
      chrome.tabs.remove(o[API_TAB_KEY]).catch(function () {});
      chrome.storage.local.remove(API_TAB_KEY);
    });
  }
}

function agentOp(msg) {
  var fn = AGENT_OPS[msg.op];
  Promise.resolve().then(function () {
    if (!fn) throw new Error('unknown agent op: ' + msg.op);
    return fn(msg.args || {});
  }).then(
    function (data) { post({ type: 'result', id: msg.id, ok: true, data: data }); },
    function (e) { post({ type: 'result', id: msg.id, ok: false, error: String((e && e.message) || e) }); });
}

chrome.alarms.create('goal-tick', { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener(function (a) { if (a.name === 'goal-tick') goalHeartbeat(); });

chrome.runtime.onStartup.addListener(connect);
chrome.runtime.onInstalled.addListener(connect);
connect();
