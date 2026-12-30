import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const Store = require('../lib/swarm-store.cjs');
const ROOT = path.resolve(import.meta.dirname, '..');
const CLI = path.join(ROOT, 'bin/gemini-agent');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gmbridge-swarm-store-'));
const stateDir = path.join(tmp, 'state');
const swarmDir = path.join(tmp, 'swarm-a');

function runCli(args, envExtra) {
  return new Promise(resolve => {
    const p = spawn(process.execPath, [CLI, ...args], {
      env: { ...process.env, GEMINI_BRIDGE_STATE: stateDir, ...(envExtra || {}) }
    });
    let out = '', err = '';
    p.stdout.on('data', d => { out += d; });
    p.stderr.on('data', d => { err += d; });
    p.on('close', code => resolve({ code, out, err }));
  });
}

try {
  // 1. Mention extraction: handles @worker, @all, --to, ignores emails
  assert.deepEqual(
    Store.extractMentions('Hi @impl-a, cc foo@example.com and @verifier-1; ping @ALL!', 'coordinator, @impl-a'),
    ['coordinator', 'impl-a', 'verifier-1', 'all']
  );
  assert.deepEqual(Store.extractMentions('email user.name@corp.cn only'), []);

  // 2. Worker name validation
  assert.equal(Store.validateWorkerName('Impl_1'), 'impl_1');
  assert.throws(() => Store.validateWorkerName('all'));
  assert.throws(() => Store.validateWorkerName('coordinator'));
  assert.throws(() => Store.validateWorkerName('coordinator-1'));
  assert.throws(() => Store.validateWorkerName('bad name'));

  // 3. Init swarm (defaults to model=neon) + plan + registry
  const initRes = await runCli(['swarm', 'init', '--dir', swarmDir, '--goal', 'Parallel regression fix swarm', '--json']);
  assert.equal(initRes.code, 0, initRes.err);
  const initJson = JSON.parse(initRes.out);
  assert.equal(initJson.roster.config.default_model, 'neon');
  assert.equal(initJson.roster.config.max_active_tabs, 2);
  assert.equal(Store.listRegisteredSwarms(stateDir).length, 1);

  // 4. File-fence overlap detection
  const addA = await runCli([
    'swarm', 'add', '--dir', swarmDir, '--name', 'impl-a', '--no-start',
    '--worktree', '/repo/main', '--files', 'src/parser/*,src/util.c', 'Fix parser edge case'
  ]);
  assert.equal(addA.code, 0, addA.err);

  // Overlapping path in same worktree MUST fail
  const addOverlap = await runCli([
    'swarm', 'add', '--dir', swarmDir, '--name', 'impl-b', '--no-start',
    '--worktree', '/repo/main', '--files', 'src/parser/lexer.c', 'Overlap test'
  ]);
  assert.equal(addOverlap.code, 1);
  assert.match(addOverlap.err, /file fence conflict/i);

  // Same relative path in DIFFERENT worktree MUST succeed
  const addOtherWt = await runCli([
    'swarm', 'add', '--dir', swarmDir, '--name', 'impl-b', '--no-start',
    '--worktree', '/repo/wt2', '--files', 'src/parser/lexer.c', 'Separate wt'
  ]);
  assert.equal(addOtherWt.code, 0, addOtherWt.err);

  // Non-overlapping path in same worktree MUST succeed
  const addDisjoint = await runCli([
    'swarm', 'add', '--dir', swarmDir, '--name', 'impl-c', '--no-start',
    '--worktree', '/repo/main', '--files', 'src/other.c', 'Disjoint file'
  ]);
  assert.equal(addDisjoint.code, 0, addDisjoint.err);

  // 5. Concurrent multi-process board post hammer (20 parallel processes -> exact sequential seqs!)
  const startHead = Store.boardHead(swarmDir);
  assert.equal(startHead, 3); // 3 briefs posted above
  const posts = await Promise.all(
    Array.from({ length: 20 }, (_, i) =>
      runCli(['board', 'post', '--dir', swarmDir, '--from', 'impl-a', '--kind', 'note', `--artifact`, `/tmp/art-${i}.log`, `@coordinator parallel message ${i}`])
    )
  );
  for (const p of posts) assert.equal(p.code, 0, p.err);
  const all = Store.readAllBoard(swarmDir);
  assert.equal(all.length, startHead + 20);
  for (let i = 0; i < all.length; i++) {
    assert.equal(all[i].seq, i + 1, 'non-monotonic seq at index ' + i);
  }

  // 6. board read (--since, --seqs, --mark)
  const readRes = await runCli(['board', 'read', '--dir', swarmDir, '--since', String(startHead + 17), '--mark', 'coordinator', '--json']);
  assert.equal(readRes.code, 0, readRes.err);
  const readJson = JSON.parse(readRes.out);
  assert.equal(readJson.messages.length, 3);
  assert.equal(readJson.head, startHead + 20);
  assert.equal(Store.readRoster(swarmDir).members.coordinator.last_read_seq, startHead + 20);

  const seqsRes = await runCli(['board', 'read', '--dir', swarmDir, '--seqs', '1,3', '--json']);
  assert.deepEqual(JSON.parse(seqsRes.out).messages.map(m => m.seq), [1, 3]);

  // 7. board wait wakes up immediately via fs.watch when a matching @mention arrives
  const waitProc = runCli(['board', 'wait', '--dir', swarmDir, '--for', 'coordinator', '--since', String(startHead + 20), '--timeout', '0.2', '--json']);
  setTimeout(async () => {
    await runCli(['board', 'post', '--dir', swarmDir, '--from', 'impl-b', '@impl-c unrelated']);
    await runCli(['board', 'post', '--dir', swarmDir, '--from', 'impl-c', '--kind', 'done', '@coordinator all verified!']);
  }, 150);
  const waitRes = await waitProc;
  assert.equal(waitRes.code, 0, waitRes.err);
  const waited = JSON.parse(waitRes.out);
  assert.equal(waited.messages.length, 1);
  assert.equal(waited.messages[0].from, 'impl-c');
  assert.match(waited.messages[0].text, /all verified/);

  // 8. plan thread upsert & model switch
  const planRes = await runCli(['swarm', 'plan', '--dir', swarmDir, 'thread', 'Parser fix', '--owner', 'impl-a', '--status', 'in_progress', '--summary', 'bisecting', '--json']);
  assert.equal(planRes.code, 0, planRes.err);
  assert.equal(JSON.parse(planRes.out).threads[0].owner, 'impl-a');

  const modRes = await runCli(['swarm', 'model', '--dir', swarmDir, 'impl-a', 'carbon', '--json']);
  assert.equal(modRes.code, 0, modRes.err);
  assert.equal(Store.readRoster(swarmDir).members['impl-a'].model, 'carbon');

  // 9. swarm close unregisters and preserves files
  const closeRes = await runCli(['swarm', 'close', '--dir', swarmDir]);
  assert.equal(closeRes.code, 0, closeRes.err);
  assert.equal(Store.listRegisteredSwarms(stateDir).length, 0);
  assert.ok(fs.existsSync(path.join(swarmDir, 'board.jsonl')));

  console.log('SWARM STORE TEST OK: mentions, fences, 20-proc atomic lock, read/wait, plan, model, close');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
