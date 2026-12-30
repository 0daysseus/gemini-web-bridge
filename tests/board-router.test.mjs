import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const Store = require('../lib/swarm-store.cjs');
const { createSendQueue, createBoardRouter } = require('../lib/board-router.cjs');

const ROOT = path.resolve(import.meta.dirname, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gmbridge-router-'));
const stateDir = path.join(tmp, 'state');
const swarmDir = path.join(tmp, 'swarm1');

const sleep = ms => new Promise(r => setTimeout(r, ms));

try {
  // 1. Send queue strict serialization (no overlap!)
  const queue = createSendQueue({ defaultMinGapMs: 0 });
  const trace = [];
  await Promise.all([
    queue.enqueue(async () => { trace.push('start-1'); await sleep(40); trace.push('end-1'); }),
    queue.enqueue(async () => { trace.push('start-2'); await sleep(20); trace.push('end-2'); })
  ]);
  assert.deepEqual(trace, ['start-1', 'end-1', 'start-2', 'end-2']);

  // 2. Setup mock Gemini sessions & fake clock for deterministic board-router testing
  let fakeNow = 1_000_000;
  const sessions = new Map([
    ['app/aaaa1111aaaa1111', { key: 'app/aaaa1111aaaa1111', status: 'complete', turns: 2, open: false, model: 'neon', replies: [{ turn: 2, text: 'Initial done\nGOAL_STATUS: COMPLETE' }] }],
    ['app/bbbb2222bbbb2222', { key: 'app/bbbb2222bbbb2222', status: 'active', turns: 1, open: true, model: 'neon', replies: [] }],
    ['app/cccc3333cccc3333', { key: 'app/cccc3333cccc3333', status: 'complete', turns: 1, open: false, model: 'neon', replies: [{ turn: 1, text: 'Idle C\nGOAL_STATUS: COMPLETE' }] }]
  ]);
  const sentCalls = [];
  let failNextSend = false;

  const mockAgentCall = async (op, args) => {
    if (op === 'list') {
      return { sessions: Array.from(sessions.values()).map(s => ({ key: s.key, status: s.status, turns: s.turns, open: s.open, model: s.model })) };
    }
    if (op === 'status') {
      const s = sessions.get(args.key);
      return { goal: { status: s.status, turns: s.turns, note: s.note || '', replies: s.replies }, open: s.open };
    }
    if (op === 'send') {
      if (failNextSend) { failNextSend = false; throw new Error('temporary 502'); }
      sentCalls.push(args);
      const s = sessions.get(args.key);
      s.status = 'active';
      s.turns += 1;
      return { turn: s.turns, picked: true, wasRunning: false };
    }
    throw new Error('unexpected op: ' + op);
  };

  Store.initSwarm(swarmDir, {
    goal: 'Router test',
    model: 'neon',
    maxTabs: 2,
    debounceMs: 5000,
    minSendGapMs: 0,
    stateDir
  });
  Store.updateRoster(swarmDir, r => {
    r.members['w-a'] = { name: 'w-a', role: 'worker', key: 'app/aaaa1111aaaa1111', session_id: 'aaaa1111aaaa1111', model: 'neon', status: 'complete', last_seen_session_status: 'complete', last_delivered_seq: 0, last_post_seq: 0, last_reply_hash: Store.hashText('complete:2:Initial done\nGOAL_STATUS: COMPLETE') };
    r.members['w-b'] = { name: 'w-b', role: 'worker', key: 'app/bbbb2222bbbb2222', session_id: 'bbbb2222bbbb2222', model: 'neon', status: 'active', last_seen_session_status: 'active', last_delivered_seq: 0, last_post_seq: 0, last_reply_hash: '' };
    r.members['w-c'] = { name: 'w-c', role: 'worker', key: 'app/cccc3333cccc3333', session_id: 'cccc3333cccc3333', model: 'neon', status: 'complete', last_seen_session_status: 'complete', last_delivered_seq: 0, last_post_seq: 0, last_reply_hash: Store.hashText('complete:1:Idle C\nGOAL_STATUS: COMPLETE') };
  });

  const router = createBoardRouter({
    stateDir,
    agentCall: mockAgentCall,
    sendQueue: createSendQueue({ defaultMinGapMs: 0 }),
    now: () => fakeNow
  });

  // 3. Debounce batching: 3 burst posts to @w-a coalesce into ONE single send!
  Store.appendBoard(swarmDir, { from: 'coordinator', text: '@w-a first part' });
  Store.appendBoard(swarmDir, { from: 'coordinator', text: '@w-a second part' });
  await router.tick(false);
  assert.equal(sentCalls.length, 0, 'should wait for debounce window');

  fakeNow += 3000;
  Store.appendBoard(swarmDir, { from: 'coordinator', text: '@w-a third part' });
  await router.tick(false);
  assert.equal(sentCalls.length, 0, 'still inside debounce window');

  fakeNow += 2500; // 5500ms >= 5000ms debounce
  await router.tick(false);
  assert.equal(sentCalls.length, 1, '3 messages must batch into 1 prompt');
  assert.equal(sentCalls[0].key, 'app/aaaa1111aaaa1111');
  assert.equal(sentCalls[0].model, 'neon');
  assert.match(sentCalls[0].text, /first part[\s\S]*second part[\s\S]*third part/);
  assert.equal(Store.readRoster(swarmDir).members['w-a'].last_delivered_seq, 3);

  // 4. max_active_tabs=2 cap: now w-a (active) + w-b (active) = 2 active tabs, so @w-c MUST wait!
  Store.appendBoard(swarmDir, { from: 'coordinator', text: '@w-c wait for slot' });
  fakeNow += 10000;
  await router.tick(false);
  assert.equal(sentCalls.length, 1, 'w-c must be held at max_active_tabs=2');

  // 5. Active-worker hold: normal mention to active @w-b MUST wait until w-b finishes!
  Store.appendBoard(swarmDir, { from: 'coordinator', text: '@w-b non-urgent followup' });
  fakeNow += 10000;
  await router.tick(false);
  assert.equal(sentCalls.length, 1, 'active worker w-b must not be interrupted by non-urgent post');

  // 6. Auto-completion mirror + release of slot:
  //    w-b completes WITHOUT calling board post -> router mirrors ONCE to @coordinator, frees a tab slot, AND wakes w-c (after debounce) + delivers w-b's held mention!
  sessions.get('app/bbbb2222bbbb2222').status = 'complete';
  sessions.get('app/bbbb2222bbbb2222').replies = [{ turn: 1, text: 'Built binary OK.\nGOAL_STATUS: COMPLETE' }];
  await router.tick(false); // mirrors w-b auto_complete, notes pending debounce for w-b & w-c
  const boardAfterMirror = Store.readAllBoard(swarmDir);
  const autoMsgs = boardAfterMirror.filter(m => m.kind === 'auto_complete' && m.from === 'w-b');
  assert.equal(autoMsgs.length, 1, 'must auto-mirror unreported completion exactly once');
  assert.deepEqual(autoMsgs[0].mentions, ['coordinator']);
  assert.match(autoMsgs[0].text, /Built binary OK/);

  // Another tick must NOT duplicate the auto-mirror
  fakeNow += 6000;
  await router.tick(false);
  assert.equal(Store.readAllBoard(swarmDir).filter(m => m.kind === 'auto_complete').length, 1);
  // One of w-b or w-c got the free slot (bringing active back to 2/2); the other stays queued at cap!
  assert.equal(sentCalls.length, 2, 'exactly one idle worker should take the single freed tab slot');

  // 7. Urgent steer bypasses active-worker hold AND debounce immediately!
  Store.appendBoard(swarmDir, { from: 'coordinator', text: '@w-a stop and pivot', urgent: true });
  await router.tick(false);
  assert.equal(sentCalls.length, 3, 'urgent message must steer active w-a immediately');
  assert.equal(sentCalls[2].key, 'app/aaaa1111aaaa1111');
  assert.match(sentCalls[2].text, /stop and pivot/);

  // 8. Worker that ALREADY posted via board post must NOT get duplicate auto_complete mirror
  Store.appendBoard(swarmDir, { from: 'w-a', kind: 'done', text: '@coordinator I posted myself!' });
  sessions.get('app/aaaa1111aaaa1111').status = 'complete';
  sessions.get('app/aaaa1111aaaa1111').replies = [{ turn: 4, text: 'All done\nGOAL_STATUS: COMPLETE' }];
  await router.tick(false);
  assert.equal(Store.readAllBoard(swarmDir).filter(m => m.from === 'w-a' && m.kind === 'auto_complete').length, 0);

  // 9. Restart idempotency: new router instance on same disk never double-delivers delivered seqs
  const router2 = createBoardRouter({ stateDir, agentCall: mockAgentCall, now: () => fakeNow });
  fakeNow += 60000;
  // Let remaining idle worker take w-a's freed slot (now w-b or w-c)
  await router2.tick(false);
  const countBeforeRepeat = sentCalls.length;
  await router2.tick(false);
  assert.equal(sentCalls.length, countBeforeRepeat, 'restarted router must not re-deliver already delivered seqs');

  // 10. Error backoff on failed send
  sessions.get('app/aaaa1111aaaa1111').status = 'complete';
  sessions.get('app/bbbb2222bbbb2222').status = 'complete';
  sessions.get('app/cccc3333cccc3333').status = 'complete';
  failNextSend = true;
  Store.appendBoard(swarmDir, { from: 'coordinator', text: '@w-a test error backoff', urgent: true });
  await router2.tick(false);
  const errMember = Store.readRoster(swarmDir).members['w-a'];
  assert.equal(errMember.error_count, 1);
  assert.match(errMember.last_error, /temporary 502/);
  assert.ok(errMember.backoff_until > fakeNow);
  // Immediate retry suppressed by backoff
  const callsAfterFail = sentCalls.length;
  await router2.tick(false);
  assert.equal(sentCalls.length, callsAfterFail);
  // After backoff expires, succeeds and clears error
  fakeNow = errMember.backoff_until + 1000;
  await router2.tick(false);
  assert.equal(sentCalls.length, callsAfterFail + 1);
  assert.equal(Store.readRoster(swarmDir).members['w-a'].error_count, 0);

  // 11. HTTP /swarm/* endpoints on native-host.js --stub
  const PORT = 18427;
  const hostProc = spawn(process.execPath, [path.join(ROOT, 'host/native-host.js'), '--stub', '--port', String(PORT)], {
    env: { ...process.env, GEMINI_BRIDGE_STATE: stateDir }, stdio: ['ignore', 'ignore', 'pipe']
  });
  try {
    const base = 'http://127.0.0.1:' + PORT;
    let up = false;
    for (let i = 0; i < 40; i++) {
      try { if ((await fetch(base + '/health')).ok) { up = true; break; } } catch {}
      await sleep(100);
    }
    assert.ok(up, 'native-host stub did not start');
    const rstat = await (await fetch(base + '/swarm/router')).json();
    assert.equal(typeof rstat.queueDepth, 'number');
    const reg = await (await fetch(base + '/swarm/register', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ dir: swarmDir }) })).json();
    assert.equal(reg.dir, path.resolve(swarmDir));
    const unreg = await (await fetch(base + '/swarm/unregister', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ dir: swarmDir }) })).json();
    assert.equal(unreg.watched, false);
  } finally {
    hostProc.kill();
  }

  console.log('BOARD ROUTER TEST OK: serialization, debounce batch, tab cap, active hold, urgent steer, auto-mirror, restart idempotency, backoff, HTTP routes');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
