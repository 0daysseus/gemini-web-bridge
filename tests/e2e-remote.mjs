// Client mode end to end: two Chromes with the extension. The "server" has the native host; the
// "client" has a server address set, so a goal started in its panel runs in the server's browser.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const ID = 'oljmjcbgfjjdjcfdakkkpjhbbjnhdaba';
const API = 18492, KEY = 'test-key';
const MOCK = Buffer.from(fs.readFileSync(path.join(ROOT, 'tests/mock-gemini-agent.html'))).toString('base64');
const EXT_KEY = JSON.parse(fs.readFileSync(path.join(ROOT, 'extension/manifest.json'), 'utf8')).key;
const sleep = ms => new Promise(r => setTimeout(r, ms));

// One Chrome with the extension loaded and every gemini.google.com page served the stand-in page.
async function browser(port, withHost) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gmbridge-remote-'));
  if (withHost) {
    fs.mkdirSync(path.join(tmp, 'NativeMessagingHosts'));
    fs.writeFileSync(path.join(tmp, 'NativeMessagingHosts/com.gemini_bridge.json'), JSON.stringify({
      name: 'com.gemini_bridge', description: 'test', path: path.join(ROOT, 'host/native-host.js'), type: 'stdio', allowed_origins: ['chrome-extension://' + ID + '/']
    }));
  }
  const child = spawn('google-chrome', ['--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage', '--no-first-run', '--user-data-dir=' + tmp, '--remote-debugging-port=' + port, 'about:blank'],
    { env: { ...process.env, GEMINI_BRIDGE_PORT: String(API), GEMINI_BRIDGE_STATE: path.join(tmp, 'state'), GEMINI_BRIDGE_KEY: KEY }, stdio: 'ignore' });
  let burl;
  for (let i = 0; i < 50 && !burl; i++) {
    try { const r = await fetch('http://127.0.0.1:' + port + '/json/version'); if (r.ok) burl = (await r.json()).webSocketDebuggerUrl; } catch {}
    await sleep(100);
  }
  assert.ok(burl, 'no cdp on ' + port);
  const ws = new WebSocket(burl);
  await new Promise(r => { ws.onopen = r; });
  let seq = 0;
  const waits = new Map(), pages = [], workers = [];
  const call = (method, params, sessionId) => new Promise(res => { const id = ++seq; waits.set(id, res); ws.send(JSON.stringify({ id, method, params, sessionId })); });
  ws.onmessage = e => {
    const m = JSON.parse(e.data);
    if (m.id && waits.has(m.id)) { waits.get(m.id)(m); waits.delete(m.id); return; }
    if (m.method === 'Fetch.requestPaused') call('Fetch.fulfillRequest', { requestId: m.params.requestId, responseCode: 200, responseHeaders: [{ name: 'Content-Type', value: 'text/html' }], body: MOCK }, m.sessionId);
    if (m.method === 'Target.attachedToTarget') {
      const sid = m.params.sessionId, info = m.params.targetInfo;
      if (info.type === 'service_worker' && info.url.indexOf(ID) !== -1) workers.push(sid);
      if (info.type === 'page') {
        pages.push({ sessionId: sid, targetId: info.targetId });
        call('Fetch.enable', { patterns: [{ urlPattern: '*gemini.google.com*' }] }, sid).then(() => { if (/gemini\.google\.com/.test(info.url)) call('Page.reload', {}, sid); });
      }
      call('Runtime.runIfWaitingForDebugger', {}, sid);
    }
  };
  const loaded = await call('Extensions.loadUnpacked', { path: path.join(ROOT, 'extension'), key: EXT_KEY });
  assert.equal(loaded.result.id, ID);
  await call('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
  const evaluate = async (sessionId, expression) => (await call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, sessionId)).result.result.value;
  return { call, pages, workers, evaluate, stop() { try { ws.close(); } catch {} child.kill(); } };
}
function agent(...args) {
  return new Promise(resolve => {
    const p = spawn(path.join(ROOT, 'bin/gemini-agent'), args, { env: { ...process.env, GEMINI_BRIDGE_URL: 'http://127.0.0.1:' + API, GEMINI_BRIDGE_KEY: KEY } });
    let out = '';
    p.stdout.on('data', d => { out += d; });
    p.stderr.on('data', d => { out += d; });
    p.on('close', code => resolve({ code, out }));
  });
}

let server, client;
try {
  server = await browser(9383, true);
  client = await browser(9384, false);
  await sleep(2500);
  // the key is required
  assert.equal((await fetch('http://127.0.0.1:' + API + '/agent/list', { method: 'POST', body: '{}' })).status, 401);
  // the client is pointed at the server
  assert.ok(client.workers.length, 'client service worker not attached');
  await client.evaluate(client.workers[0], 'chrome.storage.local.set({ server: { url: "http://127.0.0.1:' + API + '", key: "' + KEY + '" } })');
  // a conversation that exists on the client; its goal is started from the client's panel
  const conv = 'abcdef0123456789';
  const mine = await client.call('Target.createTarget', { url: 'https://gemini.google.com/app/' + conv });
  await sleep(4000);
  const page = client.pages.find(p => p.targetId === mine.result.targetId);
  const panel = 'document.getElementById("gemini-goal-panel").shadowRoot';
  await client.evaluate(page.sessionId, '(() => { const r = ' + panel + '; r.querySelector(".objective").value = "从另一台机器发起的目标"; r.querySelector(".start").click(); })()');
  await sleep(3000);
  const said = await client.evaluate(page.sessionId, panel + '.querySelector(".note").textContent');
  assert.doesNotMatch(said, /服务器没有接受/, said);
  // the server runs it to the end
  const done = await agent('wait', conv, '--timeout', '6');
  assert.equal(done.code, 0, 'server did not finish the goal: ' + done.out);
  assert.match(done.out, /status=complete turns=2 /);
  // the client shows the server's state, and sent nothing itself
  let title = '';
  for (let i = 0; i < 12 && !/已完成/.test(title); i++) { await sleep(5000); title = await client.evaluate(page.sessionId, panel + '.querySelector(".title").textContent'); }
  assert.match(title, /已完成 · 2/, 'client panel: ' + title);
  assert.equal(await client.evaluate(page.sessionId, 'localStorage.getItem("conv:' + conv + '")'), null, 'the client sent messages itself');
  // clearing the goal on the client drops it on the server
  await client.evaluate(page.sessionId, panel + '.querySelector(".clear").click()');
  await sleep(2000);
  assert.equal((await agent('status', conv)).code, 1);
  console.log('REMOTE E2E OK: goal started in the client panel, run by the server browser, mirrored back');
} catch (e) {
  console.error('REMOTE E2E FAILED:', e.message);
  process.exitCode = 1;
} finally {
  if (server) server.stop();
  if (client) client.stop();
  setTimeout(function () { process.exit(process.exitCode || 0); }, 400);
}
