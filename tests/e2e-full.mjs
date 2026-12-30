import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gmbridge-full-'));
const ID = 'oljmjcbgfjjdjcfdakkkpjhbbjnhdaba';
const PORT = 9380, API = 18490;
fs.mkdirSync(path.join(tmp, 'NativeMessagingHosts'));
fs.writeFileSync(path.join(tmp, 'NativeMessagingHosts/com.gemini_bridge.json'), JSON.stringify({
  name: 'com.gemini_bridge', description: 'test', path: path.join(ROOT, 'host/native-host.js'),
  type: 'stdio', allowed_origins: ['chrome-extension://' + ID + '/']
}));
const child = spawn('google-chrome', ['--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage', '--no-first-run',
  '--user-data-dir=' + tmp, '--remote-debugging-port=' + PORT, 'about:blank'],
  { env: { ...process.env, GEMINI_BRIDGE_PORT: String(API), GEMINI_BRIDGE_STATE: path.join(tmp, 'state') }, stdio: ['ignore', 'ignore', 'pipe'] });
let logs = '';
child.stderr.on('data', d => { logs += d.toString(); });
const sleep = ms => new Promise(r => setTimeout(r, ms));
let ws, seq = 0;
const waits = new Map();
function call(c, method, params, sessionId) { return new Promise(res => { const id = ++seq; waits.set(id, res); c.send(JSON.stringify({ id, method, params, sessionId })); }); }
const pages = []; // every page the browser opens, with its debugging session
function wire(c) {
  c.onmessage = e => {
    const m = JSON.parse(e.data);
    if (m.id && waits.has(m.id)) { waits.get(m.id)(m); waits.delete(m.id); return; }
    if (m.method === 'Fetch.requestPaused') {
      const body = Buffer.from(fs.readFileSync(path.join(ROOT, 'tests/mock-gemini-remote.html'))).toString('base64');
      call(c, 'Fetch.fulfillRequest', { requestId: m.params.requestId, responseCode: 200,
        responseHeaders: [{ name: 'Content-Type', value: 'text/html' }], body }, m.sessionId);
    }
    // Every new page is held at start until the mock Gemini page is wired in, so the window the
    // extension opens for API requests is served the mock too.
    if (m.method === 'Target.attachedToTarget') {
      const sid = m.params.sessionId;
      if (m.params.targetInfo.type === 'page') {
        pages.push({ sessionId: sid, targetId: m.params.targetInfo.targetId });
        // A window opened by the extension has usually started loading before it can be held,
        // so once interception is on it is loaded again and gets the mock page.
        call(c, 'Fetch.enable', { patterns: [{ urlPattern: '*gemini.google.com*' }] }, sid).then(() => {
          if (/gemini\.google\.com/.test(m.params.targetInfo.url)) call(c, 'Page.reload', {}, sid);
        });
      }
      call(c, 'Runtime.runIfWaitingForDebugger', {}, sid);
    }
  };
}
try {
  let burl;
  for (let i = 0; i < 50; i++) {
    try { const r = await fetch('http://127.0.0.1:' + PORT + '/json/version'); if (r.ok) { burl = (await r.json()).webSocketDebuggerUrl; break; } } catch {}
    await sleep(100);
  }
  assert.ok(burl, 'no cdp');
  ws = new WebSocket(burl); await new Promise(r => { ws.onopen = r; }); wire(ws);
  const key = JSON.parse(fs.readFileSync(path.join(ROOT, 'extension/manifest.json'), 'utf8')).key;
  const loaded = await call(ws, 'Extensions.loadUnpacked', { path: path.join(ROOT, 'extension'), key });
  assert.equal(loaded.result.id, ID, 'wrong extension id: ' + JSON.stringify(loaded));
  await call(ws, 'Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
  // a conversation of the user's own, open before any API request arrives
  const mine = await call(ws, 'Target.createTarget', { url: 'https://gemini.google.com/app/userconversation' });
  await sleep(2500);
  const health = await (await fetch('http://127.0.0.1:' + API + '/health')).json();
  assert.equal(health.extensionHello, true, 'native port not connected');
  const r = await fetch('http://127.0.0.1:' + API + '/v1/chat/completions', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ messages: [{ role: 'user', content: '你好 bridge' }], gemini: { timeoutMs: 20000 } })
  });
  const j = await r.json();
  assert.equal(r.status, 200, JSON.stringify(j));
  assert.match(j.choices[0].message.content, /REMOTE ANSWER: 你好 bridge/);
  // the request went to a tab of its own, in another window, and the user's conversation was left alone
  const text = async p => (await call(ws, 'Runtime.evaluate', { expression: 'document.body.innerText', returnByValue: true }, p.sessionId)).result.result.value || '';
  const user = pages.find(p => p.targetId === mine.result.targetId);
  assert.ok(user, 'user page session missing');
  assert.doesNotMatch(await text(user), /你好 bridge/, 'the API request was typed into the user conversation');
  const others = pages.filter(p => p !== user);
  let hit = null;
  for (const p of others) if (/你好 bridge/.test(await text(p))) hit = p;
  assert.ok(hit, 'no separate API tab received the request');
  const wid = async p => (await call(ws, 'Browser.getWindowForTarget', { targetId: p.targetId })).result.windowId;
  assert.notEqual(await wid(hit), await wid(user), 'the API tab is not in a window of its own');
  // a second request reuses that tab
  const before = pages.length;
  const r2 = await fetch('http://127.0.0.1:' + API + '/v1/chat/completions', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ messages: [{ role: 'user', content: '第二条' }], gemini: { timeoutMs: 20000 } })
  });
  assert.match((await r2.json()).choices[0].message.content, /REMOTE ANSWER: 第二条/);
  assert.equal(pages.length, before, 'a second request opened another window');
  console.log('FULL E2E OK: OpenAI API -> native host -> Chrome SW -> content script -> Gemini page -> answer');
} catch (e) {
  console.error('FULL E2E FAILED:', e.message);
  for (const p of pages) {
    try { const r = await Promise.race([call(ws, 'Runtime.evaluate', { expression: 'JSON.stringify({ url: location.href, hidden: document.hidden, ready: document.readyState, text: document.body ? document.body.innerText.slice(0, 160) : null })', returnByValue: true }, p.sessionId), sleep(3000)]); console.error('  page:', r ? r.result.result.value : 'no answer (still held at start?)'); } catch (err) { }
  }
  console.error(logs.slice(-1200));
  process.exitCode = 1;
} finally {
  try { ws && ws.close(); } catch {}
  child.kill(); child.stderr.destroy();
  setTimeout(function () { process.exit(process.exitCode || 0); }, 400);
}
