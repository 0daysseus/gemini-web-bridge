import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const PORT = 18417;
const state = mkdtempSync(path.join(tmpdir(), 'gmbridge-test-'));
const child = spawn(process.execPath, [path.join(ROOT, 'host/native-host.js'), '--stub', '--port', String(PORT)], {
  env: { ...process.env, GEMINI_BRIDGE_STATE: state }, stdio: ['ignore', 'ignore', 'pipe']
});
let logs = '';
child.stderr.on('data', d => { logs += d.toString(); });
const base = 'http://127.0.0.1:' + PORT;
const post = (p, body) => fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
const sleep = ms => new Promise(r => setTimeout(r, ms));

try {
  let ready = false;
  for (let i = 0; i < 40; i++) {
    try { const r = await fetch(base + '/health'); if (r.ok) { ready = true; break; } } catch { /* not up */ }
    await sleep(100);
  }
  assert.ok(ready, 'server did not start: ' + logs);

  const health = await (await fetch(base + '/health')).json();
  assert.equal(health.ok, true);
  assert.equal(health.mode, 'stub');

  const models = await (await fetch(base + '/v1/models')).json();
  assert.equal(models.object, 'list');
  assert.ok(models.data.some(m => m.id === 'gemini-web'));

  const chatRes = await post('/v1/chat/completions', { model: 'gemini-web', messages: [{ role: 'system', content: 'be terse' }, { role: 'user', content: 'ping' }] });
  assert.equal(chatRes.status, 200);
  const chat = await chatRes.json();
  assert.equal(chat.object, 'chat.completion');
  assert.equal(chat.choices[0].message.role, 'assistant');
  assert.ok(chat.choices[0].message.content.includes('PONG (stub)'));
  assert.ok(chat.usage.total_tokens > 0);

  const stream = await (await post('/v1/chat/completions', { messages: [{ role: 'user', content: 'x' }], stream: true })).text();
  assert.match(stream, /chat\.completion\.chunk/);
  assert.match(stream, /data: \[DONE\]/);

  const comp = await (await post('/v1/completions', { prompt: 'hello' })).json();
  assert.equal(comp.object, 'text_completion');
  assert.match(comp.choices[0].text, /PONG/);

  const resp = await (await post('/v1/responses', { input: 'hello', instructions: 'short' })).json();
  assert.equal(resp.object, 'response');
  assert.equal(resp.status, 'completed');
  assert.equal(resp.output[0].content[0].type, 'output_text');
  assert.match(resp.output_text, /PONG/);

  console.log('SMOKE OK: health, models, chat, stream, completions, responses');
} catch (e) {
  console.error('SMOKE FAILED:', e.message);
  console.error(logs);
  process.exitCode = 1;
} finally {
  child.kill();
}
