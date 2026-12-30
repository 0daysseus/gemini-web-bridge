// bin/gemini-agent end to end against a stand-in Gemini page: real Chrome, the real extension and
// native host, and the command line on top. Takes about five minutes (the goal loop's own waits).
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gmbridge-agent-'));
const ID = 'oljmjcbgfjjdjcfdakkkpjhbbjnhdaba';
const PORT = 9381, API = 18491;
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
function call(method, params, sessionId) { return new Promise(res => { const id = ++seq; waits.set(id, res); ws.send(JSON.stringify({ id, method, params, sessionId })); }); }
const pages = [];
const MOCK = Buffer.from(fs.readFileSync(path.join(ROOT, 'tests/mock-gemini-agent.html'))).toString('base64');
function wire() {
  ws.onmessage = e => {
    const m = JSON.parse(e.data);
    if (m.id && waits.has(m.id)) { waits.get(m.id)(m); waits.delete(m.id); return; }
    if (m.method === 'Fetch.requestPaused') {
      call('Fetch.fulfillRequest', { requestId: m.params.requestId, responseCode: 200, responseHeaders: [{ name: 'Content-Type', value: 'text/html' }], body: MOCK }, m.sessionId);
    }
    if (m.method === 'Target.attachedToTarget') {
      const sid = m.params.sessionId;
      if (m.params.targetInfo.type === 'page') {
        pages.push({ sessionId: sid, targetId: m.params.targetInfo.targetId });
        // a page opened by the extension has usually started loading before it can be held, so it is
        // loaded again once interception is on
        call('Fetch.enable', { patterns: [{ urlPattern: '*gemini.google.com*' }] }, sid).then(() => {
          if (/gemini\.google\.com/.test(m.params.targetInfo.url)) call('Page.reload', {}, sid);
        });
      }
      call('Runtime.runIfWaitingForDebugger', {}, sid);
    }
    if (m.method === 'Target.detachedFromTarget') { const i = pages.findIndex(p => p.sessionId === m.params.sessionId); if (i >= 0) pages.splice(i, 1); }
  };
}
// Run the command line; resolves with its exit code and output.
function agent(...args) {
  return new Promise(resolve => {
    const p = spawn(path.join(ROOT, 'bin/gemini-agent'), args, { env: { ...process.env, GEMINI_BRIDGE_URL: 'http://127.0.0.1:' + API } });
    let out = '', err = '';
    p.stdout.on('data', d => { out += d; });
    p.stderr.on('data', d => { err += d; process.stderr.write(d); });
    p.on('close', code => resolve({ code, out, err }));
  });
}
try {
  let burl;
  for (let i = 0; i < 50; i++) {
    try { const r = await fetch('http://127.0.0.1:' + PORT + '/json/version'); if (r.ok) { burl = (await r.json()).webSocketDebuggerUrl; break; } } catch {}
    await sleep(100);
  }
  assert.ok(burl, 'no cdp');
  ws = new WebSocket(burl); await new Promise(r => { ws.onopen = r; }); wire();
  const key = JSON.parse(fs.readFileSync(path.join(ROOT, 'extension/manifest.json'), 'utf8')).key;
  const loaded = await call('Extensions.loadUnpacked', { path: path.join(ROOT, 'extension'), key });
  assert.equal(loaded.result.id, ID, 'wrong extension id: ' + JSON.stringify(loaded));
  await call('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
  await sleep(2500);
  assert.equal((await (await fetch('http://127.0.0.1:' + API + '/health')).json()).extensionHello, true, 'native port not connected');

  // run: the task becomes the goal; the first reply does not finish it, so the loop continues once
  const run = await agent('run', '--name', 'e2e', '--connectors', 'Workspace Tools, LocalMCP', '把两个文件改好并验证');
  assert.equal(run.code, 0, 'run: ' + run.out + run.err);
  const id = /session=([0-9a-f]+) status=complete turns=2 /.exec(run.out);
  assert.ok(id, 'run header: ' + run.out);
  assert.match(run.out, /全部做完并验证。\nGOAL_STATUS: COMPLETE/);
  assert.match(run.err, /model Carbon, connectors Workspace Tools \+ LocalMCP,/);
  const sid = id[1];
  // what the page was sent: task mode, both connectors as chips, the objective inside the goal prompt
  const page = pages[pages.length - 1];
  const sent = JSON.parse((await call('Runtime.evaluate', { expression: 'localStorage.getItem("conv:' + sid + '")', returnByValue: true }, page.sessionId)).result.result.value);
  assert.equal(sent.length, 2);
  assert.equal(sent[0].mode, 'Task');
  for (const m of sent) {
    assert.deepEqual(m.chips, ['Workspace Tools', 'LocalMCP']);
    assert.match(m.text, /<objective>\s*把两个文件改好并验证\s*<\/objective>/);
  }

  const list = await agent('list');
  assert.match(list.out, new RegExp(sid + '\\s+complete\\s+turn 2\\s+open\\s+e2e'));

  // send: a follow-up turn; the answer and the goal's closing turn both come back
  const send = await agent('send', sid, '改了哪些文件？');
  assert.equal(send.code, 0, 'send: ' + send.out + send.err);
  assert.match(send.out, /status=complete turns=4 /);
  assert.match(send.out, /--- turn 3 ---\n改了 a\.txt 和 b\.txt。\n\n--- turn 4 ---\n复核过/);

  const result = await agent('result', sid);
  assert.match(result.out, /复核过，仍然全部满足。\nGOAL_STATUS: COMPLETE\s*$/);

  // a second session, stopped during its first turn: the goal is paused and the page can be closed
  const bg = await agent('run', '-d', '--name', 'second', '--connectors', 'LocalMCP', '另一个任务');
  assert.equal(bg.code, 0, 'run -d: ' + bg.err);
  const sid2 = bg.out.trim();
  assert.match(sid2, /^[0-9a-f]{16}$/);
  assert.equal((await agent('stop', sid2)).code, 0);
  assert.match((await agent('status', sid2)).out, /status=paused turns=1 /);
  assert.equal((await agent('close', sid2)).code, 0);
  assert.match((await agent('list')).out, new RegExp(sid2 + '\\s+paused\\s+turn 1\\s+closed\\s+second'));
  // resume opens the conversation again and the goal runs on to the end
  const resume = await agent('resume', sid2);
  assert.equal(resume.code, 0, 'resume: ' + resume.out + resume.err);
  assert.match(resume.out, /status=complete turns=2 /);
  // the first session finished minutes ago, so its page has been closed for it; its result is still there
  let listed = '';
  for (let i = 0; i < 40 && !new RegExp(sid + '\\s+complete\\s+turn 4\\s+closed').test(listed); i++) { await sleep(5000); listed = (await agent('list')).out; }
  assert.match(listed, new RegExp(sid + '\\s+complete\\s+turn 4\\s+closed'), 'the finished session kept its page open');
  assert.match((await agent('result', sid)).out, /复核过，仍然全部满足。/);

  // close --forget drops the session
  assert.equal((await agent('close', sid2, '--forget')).code, 0);
  assert.equal((await agent('close', sid, '--forget')).code, 0);
  assert.equal((await agent('list')).out.trim(), '');
  assert.equal((await agent('status', sid)).code, 1);
  console.log('AGENT E2E OK: gemini-agent run / list / send / result / close / resume / stop / forget');
} catch (e) {
  console.error('AGENT E2E FAILED:', e.message);
  for (const p of pages) {
    try { const r = await Promise.race([call('Runtime.evaluate', { expression: 'JSON.stringify({ url: location.href, hidden: document.hidden, text: document.body ? document.body.innerText.slice(-300) : null })', returnByValue: true }, p.sessionId), sleep(3000)]); console.error('  page:', r ? r.result.result.value : 'no answer'); } catch (err) { }
  }
  console.error(logs.slice(-1200));
  process.exitCode = 1;
} finally {
  try { ws && ws.close(); } catch {}
  child.kill(); child.stderr.destroy();
  setTimeout(function () { process.exit(process.exitCode || 0); }, 400);
}
