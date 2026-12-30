'use strict';
// File-backed local multi-agent swarm bus shared by bin/gemini-agent (CJS) and host/native-host.js (ESM).
// Pure Node.js, zero external dependencies.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const DEFAULT_STATE_DIR = path.join(os.homedir(), '.config/gemini-web-bridge');
const WORKER_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,23}$/;
const RESERVED_NAMES = new Set(['all', 'coordinator', 'system']);

const DEFAULT_SWARM_CONFIG = {
  default_model: 'neon',
  connectors: '',
  mode: 'task',
  max_turns: 0,
  max_active_tabs: 2,
  debounce_ms: 6000,
  min_send_gap_ms: 15000,
  auto_route: true
};

function stateDir(override) {
  return path.resolve(override || process.env.GEMINI_BRIDGE_STATE || DEFAULT_STATE_DIR);
}

function defaultSwarmsRoot(overrideState) {
  return path.join(stateDir(overrideState), 'swarms');
}

function resolveSwarmDir(dirOpt, overrideState) {
  const raw = dirOpt || process.env.GEMINI_SWARM_DIR;
  if (!raw) throw new Error('swarm directory required (--dir <path> or GEMINI_SWARM_DIR)');
  if (raw.includes('/') || raw.startsWith('.')) return path.resolve(raw);
  return path.join(defaultSwarmsRoot(overrideState), raw);
}

function nowIso() { return new Date().toISOString(); }

function hashText(s) {
  return crypto.createHash('sha1').update(String(s || ''), 'utf8').digest('hex').slice(0, 16);
}

// Busy-wait sleep without spawning a child process (only used for short lock contention: 5-25ms).
const SLEEP_ARR = new Int32Array(new SharedArrayBuffer(4));
function sleepSync(ms) {
  Atomics.wait(SLEEP_ARR, 0, 0, Math.max(1, ms));
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (e) { return e.code === 'EPERM'; }
}

// Cross-process atomic lockfile via O_CREAT | O_EXCL with stale-lock recovery.
function withLockSync(lockPath, fn, opts) {
  const timeoutMs = (opts && opts.timeoutMs) || 15000;
  const staleMs = (opts && opts.staleMs) || 30000;
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const deadline = Date.now() + timeoutMs;
  let fd = null;
  for (;;) {
    try {
      fd = fs.openSync(lockPath, 'wx', 0o600);
      fs.writeSync(fd, JSON.stringify({ pid: process.pid, ts: Date.now() }) + '\n');
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = null;
      break;
    } catch (e) {
      if (fd !== null) { try { fs.closeSync(fd); } catch {} fd = null; }
      if (e.code !== 'EEXIST') throw e;
      // Check if lock holder is dead or lock is stale.
      try {
        const st = fs.statSync(lockPath);
        const age = Date.now() - st.mtimeMs;
        let dead = false;
        if (age > 250) {
          try {
            const info = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
            if (info && info.pid && !pidAlive(info.pid)) dead = true;
          } catch {
            if (age > 2000) dead = true;
          }
        }
        if (dead || age > staleMs) {
          try { fs.unlinkSync(lockPath); } catch {}
          continue;
        }
      } catch (se) {
        if (se.code === 'ENOENT') continue;
      }
      if (Date.now() >= deadline) {
        throw new Error('timed out acquiring lock ' + lockPath);
      }
      sleepSync(5 + Math.floor(Math.random() * 20));
    }
  }
  try {
    return fn();
  } finally {
    try { fs.unlinkSync(lockPath); } catch {}
  }
}

function writeJsonAtomic(filePath, obj) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = filePath + '.tmp.' + process.pid + '.' + crypto.randomBytes(4).toString('hex');
  const fd = fs.openSync(tmp, 'w', 0o644);
  try {
    fs.writeSync(fd, JSON.stringify(obj, null, 2) + '\n');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, filePath);
}

function readJsonOrNull(filePath) {
  try { return JSON.parse(fs.readFileSync(filePath, 'utf8')); }
  catch (e) { if (e.code === 'ENOENT') return null; throw e; }
}

function validateWorkerName(name) {
  const n = String(name || '').trim().toLowerCase();
  if (!WORKER_NAME_RE.test(n) || RESERVED_NAMES.has(n) || n.startsWith('coordinator-')) {
    throw new Error('invalid worker name "' + name + '" (use 1-24 chars [a-z0-9_-], starting with a-z0-9, not all/coordinator)');
  }
  return n;
}

// Parse @name mentions from message text and merge optional explicit --to list.
// Avoids matching email addresses like foo@bar.com by requiring non-word char (or start) before @.
function extractMentions(text, explicitTo) {
  const found = new Set();
  const add = raw => {
    const clean = String(raw || '').trim().replace(/^@+/, '').toLowerCase();
    if (!clean) return;
    if (clean === 'all' || clean === 'coordinator' || WORKER_NAME_RE.test(clean)) found.add(clean);
  };
  if (Array.isArray(explicitTo)) explicitTo.forEach(add);
  else if (typeof explicitTo === 'string' && explicitTo.trim()) {
    explicitTo.split(/[,，;；\s]+/).forEach(add);
  }
  const s = String(text || '');
  const re = /(?:^|[^a-zA-Z0-9._-])@([a-zA-Z0-9][a-zA-Z0-9_-]{0,23})(?![a-zA-Z0-9._-])/g;
  let m;
  while ((m = re.exec(s)) !== null) add(m[1]);
  return Array.from(found);
}

function normalizePattern(p) {
  let s = String(p || '').trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
  const globIdx = s.search(/[*?[{]/);
  if (globIdx >= 0) s = s.slice(0, globIdx).replace(/\/+$/, '');
  return s;
}

function patternsOverlap(a, b) {
  const na = normalizePattern(a);
  const nb = normalizePattern(b);
  if (!na || !nb) return true;
  if (na === nb) return true;
  if (na.startsWith(nb + '/') || nb.startsWith(na + '/')) return true;
  return false;
}

function findFileOverlaps(roster, worktree, files, ignoreMember) {
  if (!files || !files.length) return [];
  const wt = worktree ? path.resolve(worktree) : '';
  const conflicts = [];
  const members = (roster && roster.members) || {};
  for (const [name, m] of Object.entries(members)) {
    if (name === ignoreMember) continue;
    if (!m || m.status === 'killed') continue;
    if (!m.files || !m.files.length) continue;
    const mwt = m.worktree ? path.resolve(m.worktree) : '';
    if (wt && mwt && wt !== mwt) continue;
    for (const f of files) {
      for (const mf of m.files) {
        if (patternsOverlap(f, mf)) {
          conflicts.push({ member: name, existing: mf, requested: f, worktree: mwt || wt });
        }
      }
    }
  }
  return conflicts;
}

// ---- Swarm files paths -----------------------------------------------------
function paths(dir) {
  const root = path.resolve(dir);
  return {
    root,
    board: path.join(root, 'board.jsonl'),
    boardLock: path.join(root, '.board.lock'),
    roster: path.join(root, 'roster.json'),
    rosterLock: path.join(root, '.roster.lock'),
    plan: path.join(root, 'plan.json'),
    planLock: path.join(root, '.plan.lock'),
    artifacts: path.join(root, 'artifacts')
  };
}

// ---- Global Swarm Registry ($STATE/swarms.json) ----------------------------
function registryPaths(overrideState) {
  const s = stateDir(overrideState);
  return {
    file: path.join(s, 'swarms.json'),
    lock: path.join(s, '.swarms.lock')
  };
}

function listRegisteredSwarms(overrideState) {
  const rp = registryPaths(overrideState);
  const data = readJsonOrNull(rp.file);
  if (!data || !Array.isArray(data.swarms)) return [];
  return data.swarms;
}

function registerSwarm(dir, overrideState) {
  const abs = path.resolve(dir);
  const rp = registryPaths(overrideState);
  return withLockSync(rp.lock, () => {
    const data = readJsonOrNull(rp.file) || { swarms: [] };
    const list = Array.isArray(data.swarms) ? data.swarms : [];
    const idx = list.findIndex(x => path.resolve(x.dir) === abs);
    const rec = { dir: abs, updated_at: nowIso() };
    if (idx >= 0) list[idx] = Object.assign({}, list[idx], rec);
    else list.push(Object.assign({ registered_at: nowIso() }, rec));
    writeJsonAtomic(rp.file, { swarms: list });
    return list;
  });
}

function unregisterSwarm(dir, overrideState) {
  const abs = path.resolve(dir);
  const rp = registryPaths(overrideState);
  return withLockSync(rp.lock, () => {
    const data = readJsonOrNull(rp.file) || { swarms: [] };
    const list = (Array.isArray(data.swarms) ? data.swarms : []).filter(x => path.resolve(x.dir) !== abs);
    writeJsonAtomic(rp.file, { swarms: list });
    return list;
  });
}

// ---- Board operations ------------------------------------------------------
function parseBoardRaw(raw) {
  const entries = [];
  if (!raw) return entries;
  const lines = raw.split('\n');
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const obj = JSON.parse(trimmed);
      if (obj && typeof obj.seq === 'number') entries.push(obj);
    } catch { /* ignore incomplete trailing line if any */ }
  }
  return entries;
}

function readAllBoard(dir) {
  const p = paths(dir);
  try { return parseBoardRaw(fs.readFileSync(p.board, 'utf8')); }
  catch (e) { if (e.code === 'ENOENT') return []; throw e; }
}

function boardHead(dir) {
  const all = readAllBoard(dir);
  return all.length ? all[all.length - 1].seq : 0;
}

function readBoard(dir, opts) {
  const o = opts || {};
  const all = readAllBoard(dir);
  const head = all.length ? all[all.length - 1].seq : 0;
  let list = all;
  if (Array.isArray(o.seqs) && o.seqs.length) {
    const want = new Set(o.seqs.map(Number));
    list = all.filter(m => want.has(m.seq));
  } else {
    if (o.since !== undefined && o.since !== null) {
      const s = Number(o.since) || 0;
      list = list.filter(m => m.seq > s);
    }
    if (o.from) {
      const f = String(o.from).toLowerCase();
      list = list.filter(m => String(m.from || '').toLowerCase() === f);
    }
    if (o.mention) {
      const target = String(o.mention).replace(/^@+/, '').toLowerCase();
      list = list.filter(m => Array.isArray(m.mentions) && (m.mentions.includes(target) || m.mentions.includes('all')));
    }
    const limit = o.limit !== undefined ? Number(o.limit) : 20;
    if (limit > 0 && list.length > limit) {
      list = o.since !== undefined && o.since !== null ? list.slice(0, limit) : list.slice(-limit);
    }
  }
  return { messages: list, head };
}

function appendBoard(dir, input) {
  const p = paths(dir);
  const from = String((input && input.from) || 'coordinator').trim().toLowerCase();
  const text = String((input && input.text) || '').trim();
  if (!text) throw new Error('board message text is empty');
  const mentions = extractMentions(text, input && input.to);
  const artifacts = (Array.isArray(input && input.artifacts) ? input.artifacts : [])
    .map(a => String(a || '').trim()).filter(Boolean);
  const kind = String((input && input.kind) || 'note').trim().toLowerCase();
  const urgent = !!(input && input.urgent);

  const entry = withLockSync(p.boardLock, () => {
    fs.mkdirSync(p.root, { recursive: true });
    let lastSeq = 0;
    try {
      const all = parseBoardRaw(fs.readFileSync(p.board, 'utf8'));
      if (all.length) lastSeq = all[all.length - 1].seq;
    } catch (e) { if (e.code !== 'ENOENT') throw e; }
    const rec = {
      seq: lastSeq + 1,
      ts: nowIso(),
      from,
      mentions,
      kind,
      urgent,
      text
    };
    if (artifacts.length) rec.artifacts = artifacts;
    const fd = fs.openSync(p.board, 'a', 0o644);
    try {
      fs.writeSync(fd, JSON.stringify(rec) + '\n');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    return rec;
  });

  // Best-effort update sender's last_post_seq & last_read_seq in roster.json if it exists.
  if (fs.existsSync(p.roster)) {
    try {
      updateRoster(dir, r => {
        if (r.members && r.members[from]) {
          r.members[from].last_post_seq = Math.max(r.members[from].last_post_seq || 0, entry.seq);
          r.members[from].last_read_seq = Math.max(r.members[from].last_read_seq || 0, entry.seq);
          r.members[from].updated_at = nowIso();
        }
      });
    } catch { /* non-fatal */ }
  }
  return entry;
}

// ---- Roster & Plan operations ----------------------------------------------
function readRoster(dir) {
  const r = readJsonOrNull(paths(dir).roster);
  if (!r) throw new Error('swarm not initialized in ' + path.resolve(dir) + ' (missing roster.json)');
  return r;
}

function updateRoster(dir, mutator) {
  const p = paths(dir);
  return withLockSync(p.rosterLock, () => {
    const r = readJsonOrNull(p.roster);
    if (!r) throw new Error('swarm not initialized in ' + p.root);
    mutator(r);
    r.updated_at = nowIso();
    writeJsonAtomic(p.roster, r);
    return r;
  });
}

function readPlan(dir) {
  return readJsonOrNull(paths(dir).plan) || { goal: '', updated_at: nowIso(), threads: [] };
}

function writePlan(dir, plan) {
  const p = paths(dir);
  return withLockSync(p.planLock, () => {
    const clean = {
      goal: String(plan.goal || ''),
      updated_at: nowIso(),
      threads: Array.isArray(plan.threads) ? plan.threads.map(t => ({
        name: String(t.name || ''),
        owner: String(t.owner || ''),
        status: String(t.status || 'pending'),
        summary: String(t.summary || '')
      })) : []
    };
    writeJsonAtomic(p.plan, clean);
    return clean;
  });
}

function upsertPlanThread(dir, thread) {
  const p = paths(dir);
  return withLockSync(p.planLock, () => {
    const cur = readJsonOrNull(p.plan) || { goal: '', updated_at: nowIso(), threads: [] };
    if (!cur.goal && fs.existsSync(p.roster)) {
      try { cur.goal = readJsonOrNull(p.roster).goal || ''; } catch {}
    }
    const list = Array.isArray(cur.threads) ? cur.threads.slice() : [];
    const idx = list.findIndex(t => t.name === thread.name);
    const rec = {
      name: String(thread.name),
      owner: thread.owner !== undefined ? String(thread.owner) : (idx >= 0 ? list[idx].owner : ''),
      status: thread.status !== undefined ? String(thread.status) : (idx >= 0 ? list[idx].status : 'pending'),
      summary: thread.summary !== undefined ? String(thread.summary) : (idx >= 0 ? list[idx].summary : '')
    };
    if (idx >= 0) list[idx] = rec; else list.push(rec);
    const clean = { goal: cur.goal || '', updated_at: nowIso(), threads: list };
    writeJsonAtomic(p.plan, clean);
    return clean;
  });
}

function initSwarm(dir, opts) {
  const p = paths(dir);
  const o = opts || {};
  fs.mkdirSync(p.root, { recursive: true });
  fs.mkdirSync(p.artifacts, { recursive: true });
  const id = String(o.id || path.basename(p.root)).trim();
  const goal = String(o.goal || '').trim();
  const cfg = Object.assign({}, DEFAULT_SWARM_CONFIG, {
    default_model: String(o.model || DEFAULT_SWARM_CONFIG.default_model).trim().toLowerCase(),
    connectors: o.connectors !== undefined ? String(o.connectors) : DEFAULT_SWARM_CONFIG.connectors,
    mode: String(o.mode || DEFAULT_SWARM_CONFIG.mode),
    max_turns: o.maxTurns !== undefined ? Math.max(0, Math.floor(Number(o.maxTurns) || 0)) : DEFAULT_SWARM_CONFIG.max_turns,
    max_active_tabs: o.maxTabs !== undefined ? Math.max(1, Math.floor(Number(o.maxTabs) || 2)) : DEFAULT_SWARM_CONFIG.max_active_tabs,
    debounce_ms: o.debounceMs !== undefined ? Math.max(0, Math.floor(Number(o.debounceMs))) : DEFAULT_SWARM_CONFIG.debounce_ms,
    min_send_gap_ms: o.minSendGapMs !== undefined ? Math.max(0, Math.floor(Number(o.minSendGapMs))) : DEFAULT_SWARM_CONFIG.min_send_gap_ms,
    auto_route: o.autoRoute !== undefined ? !!o.autoRoute : true
  });

  const roster = withLockSync(p.rosterLock, () => {
    const existing = readJsonOrNull(p.roster);
    if (existing && !o.force) {
      if (goal) existing.goal = goal;
      existing.config = Object.assign({}, DEFAULT_SWARM_CONFIG, existing.config || {}, cfg);
      existing.updated_at = nowIso();
      writeJsonAtomic(p.roster, existing);
      return existing;
    }
    const fresh = {
      version: 1,
      id,
      dir: p.root,
      goal,
      created_at: nowIso(),
      updated_at: nowIso(),
      config: cfg,
      members: {
        coordinator: {
          name: 'coordinator',
          role: 'coordinator',
          status: 'active',
          last_read_seq: 0,
          last_post_seq: 0,
          created_at: nowIso(),
          updated_at: nowIso()
        }
      }
    };
    writeJsonAtomic(p.roster, fresh);
    return fresh;
  });

  if (!fs.existsSync(p.board)) fs.writeFileSync(p.board, '', { mode: 0o644 });
  if (!fs.existsSync(p.plan) || o.force) {
    writePlan(dir, { goal: roster.goal, threads: [] });
  }
  registerSwarm(p.root, o.stateDir);
  return roster;
}

// ---- Worker Prompt Formatting ----------------------------------------------
function buildWorkerBrief({ dir, swarmId, name, worktree, files, brief, briefSeq }) {
  const absDir = path.resolve(dir);
  const artDir = path.join(absDir, 'artifacts');
  const lines = [
    `You are swarm worker "${name}" in local swarm "${swarmId}".`,
    '',
    '## Shared Swarm Workspace (on this machine via your local shell MCP connector)',
    `- Swarm directory: ${absDir}`,
    `- Shared board: ${path.join(absDir, 'board.jsonl')} (your brief is #${briefSeq})`,
    `- Artifacts directory: ${artDir} (save bulky logs/diffs/reports here and cite their path)`,
    worktree ? `- Owned worktree / working directory: ${path.resolve(worktree)}` : null,
    files && files.length ? `- Owned files fence (ONLY edit within these paths): ${files.join(', ')}` : null,
    '',
    '## Board Commands (run via your local shell MCP connector)',
    `- Read updates: gemini-agent board read --dir ${JSON.stringify(absDir)} --since ${briefSeq} --mark ${name}`,
    `- Post completion / handoff / blocker (always @mention @coordinator or peer @<name>):`,
    `  gemini-agent board post --dir ${JSON.stringify(absDir)} --from ${name} --kind done "@coordinator <concise verified summary + artifact paths>"`,
    `  (use --kind blocked if genuinely blocked; --artifact <path> to attach artifact paths)`,
    '',
    '## Operating Rules',
    '- Execute end-to-end in as few turns as possible. Use your own tools and inner parallelism; do NOT end a turn on a status-only or unverified progress reply.',
    '- Respect your file fence strictly. Never touch files owned by other workers.',
    '- Verify every claim with real commands, diffs, or test outputs on this machine.',
    '- Before ending your final reply, ALWAYS post your concise structured report to the board with `gemini-agent board post` (mentioning `@coordinator` or the next `@worker`), then end your Gemini reply with `GOAL_STATUS: COMPLETE` (or `GOAL_STATUS: BLOCKED: <reason>` after genuine impasse).',
    '',
    '## Assignment',
    String(brief || '').trim()
  ].filter(x => x !== null);
  return lines.join('\n');
}

function formatBoardLine(m) {
  const ts = String(m.ts || '').replace('T', ' ').replace(/\.\d+Z$/, 'Z');
  const to = Array.isArray(m.mentions) && m.mentions.length ? ' -> ' + m.mentions.map(x => '@' + x).join(' ') : '';
  const tag = m.kind && m.kind !== 'note' ? ' [' + m.kind + ']' : '';
  const urg = m.urgent ? ' [URGENT]' : '';
  const arts = Array.isArray(m.artifacts) && m.artifacts.length ? '\n  artifacts: ' + m.artifacts.join(', ') : '';
  return `#${m.seq} (${ts}) ${m.from}${to}${tag}${urg}:\n${m.text}${arts}`;
}

function buildWakeupPrompt({ dir, name, messages, worktree, files }) {
  const absDir = path.resolve(dir);
  const maxSeq = messages[messages.length - 1].seq;
  const body = messages.map(formatBoardLine).join('\n\n');
  const lines = [
    `[Swarm board update for @${name} | #${messages[0].seq}..#${maxSeq}]`,
    '',
    body,
    '',
    '---',
    worktree ? `Worktree: ${path.resolve(worktree)}` : null,
    files && files.length ? `Owned files fence: ${files.join(', ')}` : null,
    `Handle the board update(s) above end-to-end, verify your results locally, then post your reply to the board:`,
    `  gemini-agent board post --dir ${JSON.stringify(absDir)} --from ${name} --kind done "@coordinator <summary + artifact paths>"`,
    `Read earlier board context if needed via: gemini-agent board read --dir ${JSON.stringify(absDir)} --since 0`,
    `Only when all requested work is verified and posted to the board, end with: GOAL_STATUS: COMPLETE`
  ].filter(x => x !== null);
  return lines.join('\n');
}

function buildWakeupObjective({ dir, name, messages }) {
  const first = messages[0].seq;
  const last = messages[messages.length - 1].seq;
  const preview = messages.map(m => `#${m.seq} (${m.from}): ${m.text.replace(/\s+/g, ' ').slice(0, 180)}`).join(' | ');
  return `As swarm worker "${name}" in ${path.resolve(dir)}, complete board messages #${first}..#${last} (${preview}), verify locally, post your verified report via "gemini-agent board post --dir ${path.resolve(dir)} --from ${name}", and end with GOAL_STATUS: COMPLETE.`;
}

module.exports = {
  DEFAULT_STATE_DIR,
  DEFAULT_SWARM_CONFIG,
  stateDir,
  defaultSwarmsRoot,
  resolveSwarmDir,
  nowIso,
  hashText,
  withLockSync,
  writeJsonAtomic,
  readJsonOrNull,
  validateWorkerName,
  extractMentions,
  patternsOverlap,
  findFileOverlaps,
  paths,
  listRegisteredSwarms,
  registerSwarm,
  unregisterSwarm,
  readAllBoard,
  boardHead,
  readBoard,
  appendBoard,
  readRoster,
  updateRoster,
  readPlan,
  writePlan,
  upsertPlanThread,
  initSwarm,
  buildWorkerBrief,
  formatBoardLine,
  buildWakeupPrompt,
  buildWakeupObjective
};
