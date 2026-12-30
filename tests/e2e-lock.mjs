// A tab that drove a goal and then moved to another conversation lets go of that goal's driver
// lock, so the tab that has the goal open can drive it. EXT=<folder> runs another copy of the extension.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const EXT = process.env.EXT || path.join(ROOT, 'extension');
const ID = 'oljmjcbgfjjdjcfdakkkpjhbbjnhdaba';
const PORT = 9386;
const KEY = 'app/aaaaaaaaaaaa1111';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gmbridge-lock-'));
const MOCK = Buffer.from(fs.readFileSync(path.join(ROOT, 'tests/mock-gemini-agent.html'))).toString('base64');
const child = spawn('google-chrome', ['--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage', '--no-first-run', '--user-data-dir=' + tmp, '--remote-debugging-port=' + PORT, 'about:blank'], { stdio: 'ignore' });
const sleep = ms => new Promise(r => setTimeout(r, ms));
let ws, seq = 0;
const waits = new Map(), pages = [];
const call = (method, params, sessionId) => new Promise(res => { const id = ++seq; waits.set(id, res); ws.send(JSON.stringify({ id, method, params, sessionId })); });
const evaluate = async (expression, sid) => (await call('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sid)).result.result.value;
const held = sid => evaluate('navigator.locks.query().then(q => q.held.map(l => l.name))', sid);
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
  await evaluate('chrome.storage.local.set({ "goal:' + KEY + '": { status: "active", objective: "e2e lock", turns: 0, maxTurns: 0, mention: "" } }).then(() => 1)', sw);
  await call('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
  await sleep(500);
  await call('Fetch.enable', { patterns: [{ urlPattern: '*gemini.google.com*' }] });

  // tab A opens the goal's conversation and becomes its driver
  await call('Target.createTarget', { url: 'https://gemini.google.com/' + KEY });
  const before = pages.length; // the about:blank page is attached too
  for (let i = 0; i < 60 && pages.length === before; i++) await sleep(250);
  const a = pages[pages.length - 1];
  let names = [];
  for (let i = 0; i < 40 && !names.includes('gemini-goal-driver:' + KEY); i++) { await sleep(500); names = await held(a); }
  assert.ok(names.includes('gemini-goal-driver:' + KEY), 'tab A never took the lock: ' + JSON.stringify(names));

  // tab A moves to a conversation without a goal (the app changes the address without loading a page)
  await evaluate('history.pushState({}, "", "/app/bbbbbbbbbbbb2222"), 1', a);
  for (let i = 0; i < 20 && names.includes('gemini-goal-driver:' + KEY); i++) { await sleep(500); names = await held(a); }
  console.error('locks held 10 s after tab A moved on: ' + JSON.stringify(names));
  assert.ok(!names.includes('gemini-goal-driver:' + KEY), 'tab A kept the lock of a goal it no longer shows');
  console.log('LOCK E2E OK: a tab that moved to another conversation let go of the goal');
} catch (e) {
  console.error('LOCK E2E FAILED:', e.message);
  process.exitCode = 1;
} finally {
  try { ws && ws.close(); } catch {}
  child.kill();
  setTimeout(function () { process.exit(process.exitCode || 0); }, 400);
}
