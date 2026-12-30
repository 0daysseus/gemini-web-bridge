// A Gemini page that failed to load (no network right after boot) is loaded again by the extension.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const ID = 'oljmjcbgfjjdjcfdakkkpjhbbjnhdaba';
const PORT = 9385;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gmbridge-offline-'));
const MOCK = Buffer.from(fs.readFileSync(path.join(ROOT, 'tests/mock-gemini-agent.html'))).toString('base64');
const child = spawn('google-chrome', ['--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage', '--no-first-run', '--user-data-dir=' + tmp, '--remote-debugging-port=' + PORT, 'about:blank'], { stdio: 'ignore' });
const sleep = ms => new Promise(r => setTimeout(r, ms));
let ws, seq = 0, offline = true, loads = 0;
const waits = new Map(), pages = [];
const call = (method, params, sessionId) => new Promise(res => { const id = ++seq; waits.set(id, res); ws.send(JSON.stringify({ id, method, params, sessionId })); });
try {
  let burl;
  for (let i = 0; i < 50 && !burl; i++) { try { const r = await fetch('http://127.0.0.1:' + PORT + '/json/version'); if (r.ok) burl = (await r.json()).webSocketDebuggerUrl; } catch {} await sleep(100); }
  ws = new WebSocket(burl);
  await new Promise(r => { ws.onopen = r; });
  ws.onmessage = e => {
    const m = JSON.parse(e.data);
    if (m.id && waits.has(m.id)) { waits.get(m.id)(m); waits.delete(m.id); return; }
    if (m.method === 'Fetch.requestPaused') {
      if (m.params.resourceType === 'Document') loads++;
      if (offline) call('Fetch.failRequest', { requestId: m.params.requestId, errorReason: 'InternetDisconnected' }, m.sessionId);
      else call('Fetch.fulfillRequest', { requestId: m.params.requestId, responseCode: 200, responseHeaders: [{ name: 'Content-Type', value: 'text/html' }], body: MOCK }, m.sessionId);
    }
    if (m.method === 'Target.attachedToTarget') {
      const sid = m.params.sessionId;
      if (m.params.targetInfo.type === 'page') pages.push(sid);
      call('Runtime.runIfWaitingForDebugger', {}, sid);
    }
  };
  const key = JSON.parse(fs.readFileSync(path.join(ROOT, 'extension/manifest.json'), 'utf8')).key;
  assert.equal((await call('Extensions.loadUnpacked', { path: path.join(ROOT, 'extension'), key })).result.id, ID);
  await call('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
  await call('Fetch.enable', { patterns: [{ urlPattern: '*gemini.google.com*' }] }); // browser-wide, so the first load is caught too
  // a background tab, like the goal tabs after a boot: Chrome's own retry of an error page only runs in a visible tab
  await call('Target.createTarget', { url: 'https://gemini.google.com/app/0123456789abcdef', background: true });
  for (let i = 0; i < 60 && !loads; i++) await sleep(500);
  await sleep(5000);
  const vis = (await call('Runtime.evaluate', { expression: 'document.visibilityState', returnByValue: true }, pages[pages.length - 1])).result.result.value;
  console.error('document loads while offline: ' + loads + ', page ' + vis);
  assert.ok(loads >= 1, 'the page never tried to load');
  // what the extension sees: injecting into such a tab fails with an "error page" message
  const { targetInfos } = (await call('Target.getTargets')).result;
  const sw = targetInfos.find(t => t.type === 'service_worker' && t.url.includes(ID));
  const s = (await call('Target.attachToTarget', { targetId: sw.targetId, flatten: true })).result.sessionId;
  const msg = (await call('Runtime.evaluate', { awaitPromise: true, returnByValue: true, expression: 'chrome.tabs.query({ url: "https://gemini.google.com/*" }).then(t => chrome.scripting.executeScript({ target: { tabId: t[0].id }, files: ["content.js"] }).then(() => "injected", e => e.message))' }, s)).result.result.value;
  console.error('inject into the failed page: ' + msg);
  assert.match(msg, /error page/i);
  offline = false; // the network is up now; Chrome does not load a hidden error page again by itself
  const panel = async () => (await call('Runtime.evaluate', { expression: '!!document.getElementById("gemini-goal-panel")', returnByValue: true }, pages[pages.length - 1])).result.result.value;
  let ok = false;
  for (let i = 0; i < 20 && !ok; i++) { await sleep(5000); ok = await panel(); }
  assert.ok(ok, 'the page was not loaded again');
  console.log('OFFLINE E2E OK: a page that failed to load was loaded again once the network was up');
} catch (e) {
  console.error('OFFLINE E2E FAILED:', e.message);
  process.exitCode = 1;
} finally {
  try { ws && ws.close(); } catch {}
  child.kill();
  setTimeout(function () { process.exit(process.exitCode || 0); }, 400);
}
