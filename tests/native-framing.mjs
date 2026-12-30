import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const PORT = 18431;
const state = fs.mkdtempSync(path.join(os.tmpdir(), 'gmbridge-frame-'));
const child = spawn(process.execPath, [path.join(ROOT, 'host/native-host.js'), '--port', String(PORT)], {
  env: { ...process.env, GEMINI_BRIDGE_STATE: state }, stdio: ['pipe', 'pipe', 'pipe']
});
const sleep = ms => new Promise(r => setTimeout(r, ms));
function frame(obj) {
  const p = Buffer.from(JSON.stringify(obj), 'utf8');
  const h = Buffer.alloc(4); h.writeUInt32LE(p.length, 0);
  return Buffer.concat([h, p]);
}
let buf = Buffer.alloc(0);
const received = [];
child.stdout.on('data', d => {
  buf = Buffer.concat([buf, d]);
  while (buf.length >= 4) {
    const len = buf.readUInt32LE(0);
    if (buf.length < 4 + len) break;
    const msg = JSON.parse(buf.subarray(4, 4 + len).toString('utf8'));
    buf = buf.subarray(4 + len);
    received.push(msg);
    if (msg.type === 'request') {
      child.stdin.write(frame({ type: 'result', id: msg.id, ok: true, text: 'FRAMED ANSWER', meta: {} }));
    }
  }
});
let log = '';
child.stderr.on('data', d => { log += d.toString(); });
try {
  child.stdin.write(frame({ type: 'hello', version: 'test' }));
  let ready = false;
  for (let i = 0; i < 40; i++) {
    try { if ((await fetch('http://127.0.0.1:' + PORT + '/health')).ok) { ready = true; break; } } catch {}
    await sleep(100);
  }
  assert.ok(ready, 'server not up: ' + log);
  const r = await fetch('http://127.0.0.1:' + PORT + '/v1/chat/completions', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] })
  });
  assert.equal(r.status, 200);
  const j = await r.json();
  assert.equal(j.choices[0].message.content, 'FRAMED ANSWER');
  assert.equal(received.some(m => m.type === 'request'), true);
  console.log('NATIVE FRAMING OK: hello + request + framed result -> chat completion');
} catch (e) {
  console.error('NATIVE FRAMING FAILED:', e.message, log);
  process.exitCode = 1;
} finally {
  child.kill();
}
