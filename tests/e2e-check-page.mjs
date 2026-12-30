// Google's "unusual traffic" check: its page comes to the front by itself, once, and keeps the front
// until it is passed; no message is sent and no page opened meanwhile. Also: Gemini's "Time for a
// break?" reminder is closed in a tab that runs a goal, and before a message is typed.
// EXT=<folder> runs another copy of the extension. HEADED=1 uses real windows on $DISPLAY (with a
// window manager), which is the only way to see that the window itself is raised.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const EXT = process.env.EXT || path.join(ROOT, 'extension');
const ID = 'oljmjcbgfjjdjcfdakkkpjhbbjnhdaba';
const PORT = 9391;
const HEADED = !!process.env.HEADED;
const KEYS = ['app/aaaaaaaaaaaa1111', 'app/bbbbbbbbbbbb2222', 'app/cccccccccccc3333'];
const SORRY = 'https://www.google.com/sorry/index?continue=https://gemini.google.com/' + KEYS[1];
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gmbridge-check-'));
const b64 = s => Buffer.from(s).toString('base64');
// The reminder takes the focus back whenever something else gets it, like the real one.
const GEMINI = b64(`<!doctype html><html><head><meta charset="utf-8"><style>model-response{display:block}[contenteditable]{min-height:40px;width:500px;border:1px solid}</style></head><body>
<div id="chat"><model-response><div class="markdown">earlier reply</div></model-response></div>
<div class="ql-editor" contenteditable="true" role="textbox"></div><button aria-label="Send message">Send</button>
<script>
var ed = document.querySelector('.ql-editor'), sent = [];
document.querySelector('button').addEventListener('click', function () {
  var text = ed.innerText.trim();
  setTimeout(function () {
    var q = document.createElement('user-query'); q.textContent = text; document.getElementById('chat').appendChild(q);
    ed.innerHTML = ''; sent.push(text);
  }, 300);
});
function remind() {
  var d = document.createElement('div'); d.setAttribute('role', 'dialog'); d.id = 'rest';
  d.innerHTML = '<h1 tabindex="-1">Time for a break?</h1><p>You have been chatting for a while now.</p><button id="ok">Got it</button>';
  document.body.appendChild(d);
  var back = function (e) { if (!d.contains(e.target)) d.querySelector('h1').focus(); };
  document.addEventListener('focusin', back, true); d.querySelector('h1').focus();
  d.querySelector('#ok').addEventListener('click', function () { document.removeEventListener('focusin', back, true); d.remove(); });
}
</script></body></html>`);
const CHECK = b64('<!doctype html><title>sorry</title><h1>Our systems have detected unusual traffic</h1>');
const child = spawn('google-chrome', [...(HEADED ? [] : ['--headless=new']), '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage', '--no-first-run', '--user-data-dir=' + tmp, '--remote-debugging-port=' + PORT, 'about:blank'], { stdio: 'ignore' });
const sleep = ms => new Promise(r => setTimeout(r, ms));
let ws, seq = 0, onEvent = () => {};
const waits = new Map(), pages = [];
const call = (method, params, sessionId) => new Promise(res => { const id = ++seq; waits.set(id, res); ws.send(JSON.stringify({ id, method, params, sessionId })); });
const evaluate = async (expression, sid) => {
  const r = (await call('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sid)).result;
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
  return r.result.value;
};
const until = async (what, fn, ms = 6000) => {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(200)) if (await fn()) return;
  assert.fail(what);
};
try {
  let burl;
  for (let i = 0; i < 50 && !burl; i++) { try { const r = await fetch('http://127.0.0.1:' + PORT + '/json/version'); if (r.ok) burl = (await r.json()).webSocketDebuggerUrl; } catch {} await sleep(100); }
  ws = new WebSocket(burl);
  await new Promise(r => { ws.onopen = r; });
  ws.onmessage = e => {
    const m = JSON.parse(e.data);
    if (m.id && waits.has(m.id)) { waits.get(m.id)(m); waits.delete(m.id); return; }
    onEvent(m);
    if (m.method === 'Fetch.requestPaused') call('Fetch.fulfillRequest', { requestId: m.params.requestId, responseCode: 200, responseHeaders: [{ name: 'Content-Type', value: 'text/html' }], body: /\/sorry\//.test(m.params.request.url) ? CHECK : GEMINI }, m.sessionId);
    if (m.method === 'Target.attachedToTarget') {
      if (m.params.targetInfo.type === 'page') pages.push(m.params.sessionId);
      call('Runtime.runIfWaitingForDebugger', {}, m.params.sessionId);
    }
  };
  const key = JSON.parse(fs.readFileSync(path.join(ROOT, 'extension/manifest.json'), 'utf8')).key;
  assert.equal((await call('Extensions.loadUnpacked', { path: EXT, key })).result.id, ID);
  await sleep(1500);
  const { targetInfos } = (await call('Target.getTargets')).result;
  const sw = (await call('Target.attachToTarget', { targetId: targetInfos.find(t => t.type === 'service_worker' && t.url.includes(ID)).targetId, flatten: true })).result.sessionId;
  await evaluate('chrome.storage.local.set(' + JSON.stringify(Object.fromEntries(KEYS.map(k => ['goal:' + k, { status: 'paused', objective: 'e2e check', turns: 0, maxTurns: 0, mention: '' }]))) + ').then(() => 1)', sw);
  await call('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
  await sleep(500);
  await call('Fetch.enable', { patterns: [{ urlPattern: '*gemini.google.com*' }, { urlPattern: '*google.com/sorry*' }] });
  const open = async (url, extra) => {
    const before = pages.length;
    await call('Target.createTarget', { url, ...extra });
    for (let i = 0; i < 60 && pages.length === before; i++) await sleep(250);
    return pages[pages.length - 1];
  };
  const tabs = {};
  for (const k of KEYS) tabs[k] = await open('https://gemini.google.com/' + k, k === KEYS[1] ? { newWindow: true } : {});
  await sleep(3000);
  const op = (name, args) => evaluate('AGENT_OPS.' + name + '(' + JSON.stringify(args) + ').then(r => ({ ok: r }), e => ({ error: String(e.message || e) }))', sw);
  const byKey = k => evaluate('chrome.tabs.query({}).then(ts => ts.find(t => t.url.includes(' + JSON.stringify(k.slice(4)) + ')))', sw);
  // Headless Chrome calls every window focused, so there the window last asked to the front counts.
  if (!HEADED) await evaluate('self.frontId = 0, (function (real) { chrome.windows.update = function (id, o) { if (o.focused) self.frontId = id; return real.call(chrome.windows, id, o); }; })(chrome.windows.update), 1', sw);
  const front = () => evaluate((HEADED ? 'chrome.windows.getLastFocused().then(w => w.id)' : 'Promise.resolve(self.frontId)') + '.then(id => chrome.tabs.query({ windowId: id, active: true })).then(ts => ts[0].url)', sw);
  const pick = t => evaluate('chrome.tabs.update(' + t.id + ', { active: true }).then(() => chrome.windows.update(' + t.windowId + ', { focused: true })).then(() => 1)', sw);

  // 1. the check comes up in a background tab of another window
  const ids = {};
  for (const k of KEYS) ids[k] = await byKey(k);
  await open('https://gemini.google.com/app/eeeeeeeeeeee5555', { newWindow: false });
  await evaluate('chrome.tabs.create({ windowId: ' + ids[KEYS[1]].windowId + ', url: "about:blank", active: true }).then(() => 1)', sw);
  await pick(ids[KEYS[0]]);
  await until('setup', async () => (await front()).includes(KEYS[0]));
  await call('Page.navigate', { url: SORRY }, tabs[KEYS[1]]);
  await until('the check page did not come to the front', async () => (await front()).includes('/sorry/'));
  console.log('1 OK: check page selected and its window in front');

  // 2. nothing takes the front from it, nothing is sent or opened
  const count = () => evaluate('chrome.tabs.query({}).then(ts => ts.length)', sw);
  const had = await count();
  const res = await op('send', { key: KEYS[2], text: 'not while the check is open' });
  assert.match(res.error || '', /人机验证/, 'send during the check: ' + JSON.stringify(res));
  assert.match((await op('start', { objective: 'x', mention: '' })).error || '', /人机验证/);
  assert.equal(await count(), had, 'a page was opened during the check');
  assert.equal(await evaluate('sent.length', tabs[KEYS[2]]), 0, 'a message was sent during the check');
  await evaluate('goalHeartbeat(), 1', sw);
  await sleep(1000);
  assert.ok((await front()).includes('/sorry/'), 'front lost to ' + await front());
  console.log('2 OK: sends and new pages refused, the check page keeps the front');

  // 3. somebody who looks at another page is not pulled back
  await pick(ids[KEYS[0]]);
  await evaluate('goalHeartbeat(), 1', sw);
  await sleep(1500);
  assert.ok((await front()).includes(KEYS[0]), 'pulled back to the check page');
  console.log('3 OK: shown once only');

  // 4. passed: messages go out again; the next check is shown again
  await call('Page.navigate', { url: 'https://gemini.google.com/' + KEYS[1] + '?google_abuse=x' }, tabs[KEYS[1]]);
  await until('still held after the check was passed', async () => !(await evaluate('checking', sw)));
  const after = await op('send', { key: KEYS[2], text: 'after the check' });
  assert.ok(after.ok, 'send after the check: ' + JSON.stringify(after));
  assert.deepEqual(await evaluate('sent', tabs[KEYS[2]]), ['after the check']);
  await pick(ids[KEYS[0]]);
  await call('Page.navigate', { url: SORRY }, tabs[KEYS[2]]);
  await until('the second check page did not come to the front', async () => (await front()).includes('/sorry/'));
  await call('Page.navigate', { url: 'https://gemini.google.com/' + KEYS[2] }, tabs[KEYS[2]]);
  await until('still held after the second check', async () => !(await evaluate('checking', sw)));
  console.log('4 OK: sending works again, a second check is shown too');

  // 5. "Time for a break?" is closed before typing, and in a tab that runs a goal
  await sleep(2500);
  await evaluate('remind(), 1', tabs[KEYS[0]]);
  const rest = await op('send', { key: KEYS[0], text: 'typed after the reminder was closed' });
  assert.ok(rest.ok, 'send with the reminder open: ' + JSON.stringify(rest));
  assert.deepEqual(await evaluate('sent', tabs[KEYS[0]]), ['typed after the reminder was closed']);
  assert.equal(await evaluate('!!document.getElementById("rest")', tabs[KEYS[0]]), false);
  await evaluate('remind(), 1', tabs[KEYS[0]]);
  await until('the reminder stayed open in a running tab', async () => !(await evaluate('!!document.getElementById("rest")', tabs[KEYS[0]])), 40000);
  console.log('5 OK: break reminder closed before typing and while running');

  // 6. the extension is loaded again while the script in a running tab is stuck in the middle of a
  // check of the page: the new copy takes the conversation over
  const worlds = [];
  onEvent = m => { if (m.method === 'Runtime.executionContextCreated' && m.sessionId === tabs[KEYS[0]]) worlds.push(m.params.context); };
  await call('Runtime.enable', {}, tabs[KEYS[0]]);
  await sleep(500);
  const world = worlds.find(c => c.origin.includes(ID) || c.auxData?.type === 'isolated');
  const inWorld = async e => (await call('Runtime.evaluate', { expression: e, contextId: world.id, returnByValue: true }, tabs[KEYS[0]])).result.result.value;
  assert.equal(await inWorld('chrome.storage.local.get = function () {}, typeof __geminiGoal'), 'object');
  await evaluate('document.querySelector(".ql-editor").innerText = "a draft", 1', tabs[KEYS[0]]); // makes the script read the storage, for good
  await sleep(3000);
  await call('Extensions.loadUnpacked', { path: EXT, key }); // loads it anew, like the reload command
  await sleep(3000);
  let sw2;
  await until('no service worker after the reload', async () => {
    const t = (await call('Target.getTargets')).result.targetInfos.find(t => t.type === 'service_worker' && t.url.includes(ID));
    if (t) sw2 = (await call('Target.attachToTarget', { targetId: t.targetId, flatten: true })).result.sessionId;
    return !!t;
  }, 15000);
  let state;
  for (let i = 0; i < 45; i++) {
    state = await evaluate('AGENT_OPS.status({ key: ' + JSON.stringify(KEYS[0]) + ' }).then(r => r.page && r.page.waiting, e => String(e.message || e))', sw2);
    if (typeof state === 'string' && !/另一个标签页|页面刚加载/.test(state)) break;
    await sleep(1000);
  }
  assert.ok(typeof state === 'string' && !/另一个标签页|页面刚加载/.test(state), 'the new copy does not run the conversation: ' + state);
  console.log('6 OK: after a reload the new copy takes over from a stuck one');
  console.log('CHECK PAGE E2E OK');
} catch (e) {
  console.error('CHECK PAGE E2E FAILED:', e.message);
  process.exitCode = 1;
} finally {
  try { ws && ws.close(); } catch {}
  child.kill();
  setTimeout(function () { process.exit(process.exitCode || 0); }, 400);
}
