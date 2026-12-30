// Several conversations sent to at the same moment: every message ends up in its own conversation,
// one tab types at a time, a draft of ours that Gemini brings back is cleared, a draft of the
// user's is kept, and a tab that shows another conversation refuses the message.
// EXT=<folder> runs another copy of the extension.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const EXT = process.env.EXT || path.join(ROOT, 'extension');
const ID = 'oljmjcbgfjjdjcfdakkkpjhbbjnhdaba';
const PORT = 9387;
const KEYS = ['app/aaaaaaaaaaaa1111', 'app/bbbbbbbbbbbb2222', 'app/cccccccccccc3333'];
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gmbridge-parallel-'));
// Like the real page: takes 1.5 s over the press on send, and lists sent messages as user-query.
// typing: when this tab's input box went from empty to filled and back, kept for all tabs together.
const MOCK = Buffer.from(`<!doctype html><html><head><meta charset="utf-8"><style>model-response{display:block}[contenteditable]{min-height:40px;width:500px;border:1px solid}</style></head><body>
<div id="chat"><model-response><div class="markdown">earlier reply</div></model-response></div>
<div class="ql-editor" contenteditable="true" role="textbox"></div><button aria-label="Send message">Send</button>
<script>
var ed = document.querySelector('.ql-editor'), from = 0;
function log(o) { localStorage.setItem('ev' + Date.now() + Math.random(), JSON.stringify(o)); }
ed.addEventListener('input', function () { var full = !!ed.innerText.trim(); if (full && !from) from = Date.now(); if (!full && from) from = 0; });
document.querySelector('button').addEventListener('click', function () {
  var text = ed.innerText.trim(), page = location.pathname.slice(1);
  setTimeout(function () {
    var q = document.createElement('user-query'); q.textContent = text; document.getElementById('chat').appendChild(q);
    ed.innerHTML = ''; log({ page: page, text: text, from: from, to: Date.now() }); from = 0;
    var r = document.createElement('model-response'); r.innerHTML = '<div class="markdown">ok</div>'; document.getElementById('chat').appendChild(r);
  }, 1500);
});
</script></body></html>`).toString('base64');
const child = spawn('google-chrome', ['--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage', '--no-first-run', '--user-data-dir=' + tmp, '--remote-debugging-port=' + PORT, 'about:blank'], { stdio: 'ignore' });
const sleep = ms => new Promise(r => setTimeout(r, ms));
let ws, seq = 0;
const waits = new Map(), pages = [];
const call = (method, params, sessionId) => new Promise(res => { const id = ++seq; waits.set(id, res); ws.send(JSON.stringify({ id, method, params, sessionId })); });
const evaluate = async (expression, sid) => (await call('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sid)).result.result.value;
try {
  let burl;
  for (let i = 0; i < 50 && !burl; i++) { try { const r = await fetch('http://127.0.0.1:' + PORT + '/json/version'); if (r.ok) burl = (await r.json()).webSocketDebuggerUrl; } catch {} await sleep(100); }
  ws = new WebSocket(burl);
  await new Promise(r => { ws.onopen = r; });
  ws.onmessage = e => {
    const m = JSON.parse(e.data);
    if (m.id && waits.has(m.id)) { waits.get(m.id)(m); waits.delete(m.id); return; }
    if (m.method === 'Fetch.requestPaused') call('Fetch.fulfillRequest', { requestId: m.params.requestId, responseCode: 200, responseHeaders: [{ name: 'Content-Type', value: 'text/html' }], body: MOCK }, m.sessionId);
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
  // paused goals: only the messages of this test are sent, no automatic continuation
  await evaluate('chrome.storage.local.set(' + JSON.stringify(Object.fromEntries(KEYS.map(k => ['goal:' + k, { status: 'paused', objective: 'e2e parallel', turns: 0, maxTurns: 0, mention: '' }]))) + ').then(() => 1)', sw);
  await call('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
  await sleep(500);
  await call('Fetch.enable', { patterns: [{ urlPattern: '*gemini.google.com*' }] });

  const tabs = {};
  for (const k of KEYS) {
    const before = pages.length;
    await call('Target.createTarget', { url: 'https://gemini.google.com/' + k });
    for (let i = 0; i < 60 && pages.length === before; i++) await sleep(250);
    tabs[k] = pages[pages.length - 1];
  }
  await sleep(3000);
  const op = (name, args) => evaluate('AGENT_OPS.' + name + '(' + JSON.stringify(args) + ').then(r => ({ ok: r }), e => ({ error: String(e.message || e) }))', sw);

  // 1. all at once: right text in the right conversation, never two tabs typing together
  const text = k => 'message meant only for ' + k + '\nsecond line with enough words to compare the end of it ' + k;
  const res = await Promise.all(KEYS.map(k => op('send', { key: k, text: text(k) })));
  assert.ok(res.every(r => r && r.ok), 'a send failed: ' + JSON.stringify(res));
  const events = (await evaluate('Object.keys(localStorage).filter(k => k.startsWith("ev")).map(k => localStorage.getItem(k))', tabs[KEYS[0]])).map(s => JSON.parse(s)).sort((a, b) => a.from - b.from);
  assert.equal(events.length, KEYS.length, 'messages sent: ' + JSON.stringify(events));
  for (const e of events) assert.ok(e.text.includes(e.page) && KEYS.every(k => k === e.page || !e.text.includes(k)), 'wrong text in ' + e.page + ': ' + e.text);
  for (let i = 1; i < events.length; i++) assert.ok(events[i].from >= events[i - 1].to, 'two tabs typed at the same time: ' + JSON.stringify(events));
  console.log('1 OK: ' + events.length + ' messages, each in its own conversation, one tab at a time');

  // 2. Gemini brings back a draft that was already sent; the goal is running
  const setBox = (k, s) => evaluate('document.querySelector(".ql-editor").innerText = ' + JSON.stringify(s) + ', 1', tabs[k]);
  const box = k => evaluate('document.querySelector(".ql-editor").innerText.trim()', tabs[k]);
  await setBox(KEYS[0], text(KEYS[0]));
  await setBox(KEYS[1], 'something the user is still writing');
  await evaluate('Promise.all(' + JSON.stringify(KEYS.slice(0, 2)) + '.map(k => editGoal(k, g => { g.status = "active"; g.awaiting = false; }))).then(() => 1)', sw);
  let left = '?';
  for (let i = 0; i < 24 && left; i++) { await sleep(500); left = await box(KEYS[0]); if (left && !left.includes('meant only for')) left = ''; }
  assert.equal(left, '', 'our own old draft was not cleared');
  assert.equal(await box(KEYS[1]), 'something the user is still writing', 'the draft of the user was touched');
  console.log('2 OK: our old draft cleared, the draft of the user kept');

  // 3. the tab shows another conversation by the time the message arrives
  await evaluate('history.pushState({}, "", "/app/dddddddddddd4444"), 1', tabs[KEYS[2]]);
  const wrong = await evaluate('chrome.tabs.query({}).then(ts => tell(ts.find(t => /dddddddddddd4444/.test(t.url)).id, { type: "agent:say", key: ' + JSON.stringify(KEYS[2]) + ', text: "lost" })).then(r => "sent", e => String(e.message))', sw);
  assert.match(wrong, /没有发送/, 'a message went into another conversation: ' + wrong);
  console.log('3 OK: refused: ' + wrong);
  console.log('PARALLEL SEND E2E OK');
} catch (e) {
  console.error('PARALLEL SEND E2E FAILED:', e.message);
  process.exitCode = 1;
} finally {
  try { ws && ws.close(); } catch {}
  child.kill();
  setTimeout(function () { process.exit(process.exitCode || 0); }, 400);
}
