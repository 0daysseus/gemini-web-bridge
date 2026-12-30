'use strict';
// Daemon-side board-router and global serialized browser action queue.
// Watches registered swarm directories' board.jsonl files, batches @mention wakeups with debounce,
// respects max_active_tabs and min_send_gap_ms (to prevent Chrome focus clashes and Google CAPTCHA),
// holds non-urgent mentions while a worker is mid-turn, and mirrors unreported terminal completions.
const fs = require('fs');
const path = require('path');
const Store = require('./swarm-store.cjs');

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

// Global serialized queue for browser UI mutations (start / send / resume / adopt)
// so two Chrome tabs never fight over window focus or @mention menus simultaneously.
function createSendQueue(opts) {
  const defaultMinGapMs = Math.max(0, Number((opts && opts.defaultMinGapMs) || 0));
  let tail = Promise.resolve();
  let lastDoneAt = 0;
  let queued = 0;

  function enqueue(fn, callOpts) {
    const gap = callOpts && callOpts.minGapMs !== undefined ? Math.max(0, Number(callOpts.minGapMs)) : defaultMinGapMs;
    queued++;
    const run = tail.then(async () => {
      if (gap > 0 && lastDoneAt > 0) {
        const wait = gap - (Date.now() - lastDoneAt);
        if (wait > 0) await sleep(wait);
      }
      try { return await fn(); }
      finally { lastDoneAt = Date.now(); }
    });
    tail = run.catch(() => {});
    return run.finally(() => { queued--; });
  }

  return {
    enqueue,
    depth: () => queued
  };
}

function createBoardRouter(opts) {
  const stateDir = Store.stateDir(opts.stateDir);
  const agentCall = opts.agentCall;
  const sendQueue = opts.sendQueue || createSendQueue();
  const log = opts.log || (() => {});
  const pollIntervalMs = Math.max(250, Number(opts.pollIntervalMs || 5000));
  const nowFn = opts.now || (() => Date.now());
  const isReady = opts.isReady || (() => true);

  const watchers = new Map();       // absDir -> fs.FSWatcher
  const pendingSince = new Map();   // absDir::member -> { firstSeq, seenAt }
  const inFlight = new Set();       // absDir::member
  const dirtyDirs = new Set();      // absDir flagged by fs.watch
  let pollTimer = null;
  let started = false;
  let ticking = false;
  let lastTickAt = 0;
  let lastError = '';

  function memberKey(dir, name) { return path.resolve(dir) + '::' + name; }

  function watchDir(dir) {
    const abs = path.resolve(dir);
    if (watchers.has(abs)) return;
    if (!fs.existsSync(abs)) return;
    try {
      const w = fs.watch(abs, { persistent: false }, (eventType, filename) => {
        if (!filename || filename === 'board.jsonl' || filename === 'roster.json') {
          dirtyDirs.add(abs);
          scheduleSoon();
        }
      });
      w.on('error', e => {
        log('swarm watch error (' + abs + '): ' + e.message);
        unwatchDir(abs);
      });
      watchers.set(abs, w);
    } catch (e) {
      log('swarm watch failed (' + abs + '): ' + e.message);
    }
  }

  function unwatchDir(dir) {
    const abs = path.resolve(dir);
    const w = watchers.get(abs);
    if (w) {
      try { w.close(); } catch {}
      watchers.delete(abs);
    }
    dirtyDirs.delete(abs);
    for (const k of Array.from(pendingSince.keys())) {
      if (k.startsWith(abs + '::')) pendingSince.delete(k);
    }
  }

  let soonTimer = null;
  function scheduleSoon() {
    if (!started || soonTimer) return;
    soonTimer = setTimeout(() => {
      soonTimer = null;
      tick(false).catch(e => log('swarm router tick error: ' + e.message));
    }, 300);
  }

  function syncWatchers() {
    const reg = Store.listRegisteredSwarms(stateDir);
    const activeSet = new Set(reg.map(x => path.resolve(x.dir)));
    for (const abs of activeSet) watchDir(abs);
    for (const abs of Array.from(watchers.keys())) {
      if (!activeSet.has(abs)) unwatchDir(abs);
    }
    return Array.from(activeSet);
  }

  async function maybeMirrorCompletion(dir, name, member, liveSession) {
    if (!liveSession || liveSession.status === 'active' || liveSession.status === 'paused') return;
    const prev = member.last_seen_session_status || '';
    const terminal = liveSession.status === 'complete' || liveSession.status === 'blocked' || liveSession.status === 'budget_limited';
    if (!terminal) return;
    // Only mirror if worker has not already posted after its last delivered dispatch,
    // AND either it just transitioned from active or we have never mirrored this reply hash.
    const postedAfterDispatch = (member.last_post_seq || 0) > (member.last_delivered_seq || 0);
    if (postedAfterDispatch && prev === liveSession.status) return;
    if (postedAfterDispatch) {
      Store.updateRoster(dir, r => {
        if (r.members[name]) {
          r.members[name].status = liveSession.status;
          r.members[name].last_seen_session_status = liveSession.status;
          r.members[name].turns = liveSession.turns;
        }
      });
      return;
    }

    let detail;
    try { detail = await agentCall('status', { key: member.key }); }
    catch { return; }
    const goal = (detail && detail.goal) || {};
    const replies = Array.isArray(goal.replies) ? goal.replies : [];
    const lastReply = replies.length ? String(replies[replies.length - 1].text || '').trim() : '';
    const replySig = Store.hashText(liveSession.status + ':' + (goal.turns || 0) + ':' + lastReply);

    if (member.last_reply_hash === replySig) {
      Store.updateRoster(dir, r => {
        if (r.members[name]) {
          r.members[name].status = liveSession.status;
          r.members[name].last_seen_session_status = liveSession.status;
          r.members[name].turns = liveSession.turns;
        }
      });
      return;
    }

    const snippet = lastReply ? lastReply.slice(-1800) : '(no reply text captured)';
    const notePart = goal.note ? ' note=' + goal.note : '';
    const kind = liveSession.status === 'complete' ? 'auto_complete' : 'auto_blocked';
    const text = `@coordinator [auto-report: Gemini session ${liveSession.status}, turns=${goal.turns || liveSession.turns}${notePart}]\n${snippet}`;
    const entry = Store.appendBoard(dir, { from: name, to: ['coordinator'], kind, text });
    Store.updateRoster(dir, r => {
      if (r.members[name]) {
        r.members[name].status = liveSession.status;
        r.members[name].last_seen_session_status = liveSession.status;
        r.members[name].turns = liveSession.turns;
        r.members[name].last_reply_hash = replySig;
        r.members[name].last_post_seq = Math.max(r.members[name].last_post_seq || 0, entry.seq);
      }
    });
    log(`swarm ${path.basename(dir)}: auto-mirrored ${name} (${liveSession.status}) as #${entry.seq}`);
  }

  async function routeSwarm(dir, sessionsByKey, force) {
    const abs = path.resolve(dir);
    let roster;
    try { roster = Store.readRoster(abs); }
    catch { return { dir: abs, skipped: 'missing roster' }; }
    const cfg = Object.assign({}, Store.DEFAULT_SWARM_CONFIG, roster.config || {});
    if (!cfg.auto_route && !force) return { dir: abs, skipped: 'auto_route=false' };

    const entries = Store.readAllBoard(abs);
    const members = roster.members || {};

    // Pass 1: sync live session statuses & mirror unreported completions.
    let activeCount = 0;
    for (const [name, m] of Object.entries(members)) {
      if (!m || m.role === 'coordinator' || m.status === 'killed' || !m.key) continue;
      const live = sessionsByKey.get(m.key);
      if (!live) continue;
      if (live.status === 'active') activeCount++;
      if (live.status !== m.status || live.turns !== m.turns || live.status !== m.last_seen_session_status) {
        if (live.status === 'active' || live.status === 'paused') {
          Store.updateRoster(abs, r => {
            if (r.members[name]) {
              // Preserve manually paused state if session is paused.
              r.members[name].status = live.status;
              r.members[name].last_seen_session_status = live.status;
              r.members[name].turns = live.turns;
              r.members[name].open = !!live.open;
            }
          });
        } else {
          await maybeMirrorCompletion(abs, name, m, live);
        }
      }
    }

    // Re-read roster & board after pass 1 in case auto-mirror updated them.
    roster = Store.readRoster(abs);
    const freshBoard = Store.readAllBoard(abs);
    const now = nowFn();
    const dispatched = [];

    // Pass 2: deliver unread @mentions to eligible workers.
    for (const [name, m] of Object.entries(roster.members || {})) {
      if (!m || m.role === 'coordinator' || !m.key) continue;
      if (m.status === 'killed') continue;
      const mk = memberKey(abs, name);
      if (inFlight.has(mk)) continue;

      const delivered = Number(m.last_delivered_seq || 0);
      const unread = freshBoard.filter(e =>
        e.seq > delivered &&
        String(e.from || '').toLowerCase() !== name &&
        Array.isArray(e.mentions) &&
        (e.mentions.includes(name) || e.mentions.includes('all'))
      );

      if (!unread.length) {
        pendingSince.delete(mk);
        continue;
      }

      const hasUrgent = unread.some(e => !!e.urgent);
      // Manually paused workers stay paused unless explicitly urgent.
      if (m.status === 'paused' && !hasUrgent) continue;

      if (!force && m.backoff_until && now < m.backoff_until) continue;

      const live = sessionsByKey.get(m.key);
      const isWorkerActive = live ? live.status === 'active' : m.status === 'active';

      // Hold non-urgent mentions while worker is actively working (zero wasted prompts / no mid-turn interrupt).
      if (isWorkerActive && !hasUrgent) continue;

      // Enforce max_active_tabs cap for idle -> active transitions (prevent tab storm & CAPTCHA).
      if (!isWorkerActive && activeCount >= cfg.max_active_tabs && !hasUrgent) continue;

      // Debounce burst posts into one prompt unless urgent or forced.
      let p = pendingSince.get(mk);
      if (!p || p.firstSeq !== unread[0].seq) {
        p = { firstSeq: unread[0].seq, seenAt: now };
        pendingSince.set(mk, p);
      }
      if (!force && !hasUrgent && cfg.debounce_ms > 0 && now - p.seenAt < cfg.debounce_ms) {
        continue;
      }

      // Ready to dispatch!
      inFlight.add(mk);
      const maxSeq = unread[unread.length - 1].seq;
      const text = Store.buildWakeupPrompt({ dir: abs, name, messages: unread, worktree: m.worktree, files: m.files });
      const objective = Store.buildWakeupObjective({ dir: abs, name, messages: unread });
      const minGapMs = force ? 0 : cfg.min_send_gap_ms;

      try {
        await sendQueue.enqueue(
          () => agentCall('send', { key: m.key, text, objective, model: m.model || cfg.default_model }),
          { minGapMs }
        );
        pendingSince.delete(mk);
        if (!isWorkerActive) activeCount++;
        Store.updateRoster(abs, r => {
          if (r.members[name]) {
            r.members[name].last_delivered_seq = maxSeq;
            r.members[name].last_read_seq = Math.max(r.members[name].last_read_seq || 0, maxSeq);
            r.members[name].last_routed_at = nowFn();
            r.members[name].status = 'active';
            r.members[name].last_seen_session_status = 'active';
            r.members[name].last_error = '';
            r.members[name].error_count = 0;
            r.members[name].backoff_until = 0;
          }
        });
        dispatched.push({ member: name, fromSeq: unread[0].seq, toSeq: maxSeq, urgent: hasUrgent });
        log(`swarm ${path.basename(abs)}: routed #${unread[0].seq}..#${maxSeq} -> @${name}${hasUrgent ? ' [URGENT]' : ''}`);
      } catch (e) {
        const msg = String((e && e.message) || e);
        lastError = msg;
        log(`swarm ${path.basename(abs)}: failed routing -> @${name}: ${msg}`);
        Store.updateRoster(abs, r => {
          if (r.members[name]) {
            const ec = (r.members[name].error_count || 0) + 1;
            const backoff = Math.min(30000 * Math.pow(2, ec - 1), 5 * 60000);
            r.members[name].last_error = msg;
            r.members[name].error_count = ec;
            r.members[name].backoff_until = nowFn() + backoff;
          }
        });
      } finally {
        inFlight.delete(mk);
      }
    }

    return { dir: abs, activeCount, dispatched };
  }

  async function tick(force, onlyDir) {
    if (!isReady()) return { ok: true, skipped: 'extension not ready', results: [] };
    if (ticking && !force) return { ok: true, skipped: 'busy', results: [] };
    ticking = true;
    lastTickAt = nowFn();
    try {
      const dirs = onlyDir ? [path.resolve(onlyDir)] : syncWatchers();
      if (!dirs.length) return { ok: true, results: [] };
      const listRes = await agentCall('list', {});
      const sessions = (listRes && Array.isArray(listRes.sessions)) ? listRes.sessions : [];
      const sessionsByKey = new Map(sessions.map(s => [s.key, s]));
      const results = [];
      for (const d of dirs) {
        dirtyDirs.delete(d);
        results.push(await routeSwarm(d, sessionsByKey, !!force));
      }
      return { ok: true, results };
    } catch (e) {
      lastError = String((e && e.message) || e);
      log('swarm router error: ' + lastError);
      return { ok: false, error: lastError, results: [] };
    } finally {
      ticking = false;
    }
  }

  function start() {
    if (started) return;
    started = true;
    syncWatchers();
    pollTimer = setInterval(() => {
      tick(false).catch(e => log('swarm poll error: ' + e.message));
    }, pollIntervalMs);
    if (pollTimer.unref) pollTimer.unref();
  }

  function stop() {
    started = false;
    if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
    if (soonTimer) { clearTimeout(soonTimer); soonTimer = null; }
    for (const abs of Array.from(watchers.keys())) unwatchDir(abs);
  }

  function register(dir) {
    const abs = path.resolve(dir);
    Store.registerSwarm(abs, stateDir);
    if (started) watchDir(abs);
    dirtyDirs.add(abs);
    scheduleSoon();
    return { dir: abs, watched: watchers.has(abs) };
  }

  function unregister(dir) {
    const abs = path.resolve(dir);
    Store.unregisterSwarm(abs, stateDir);
    unwatchDir(abs);
    return { dir: abs, watched: false };
  }

  function getStatus() {
    return {
      started,
      ready: !!isReady(),
      watched: Array.from(watchers.keys()),
      queueDepth: sendQueue.depth(),
      inFlight: Array.from(inFlight),
      pendingDebounce: pendingSince.size,
      lastTickAt,
      lastError
    };
  }

  return {
    start,
    stop,
    register,
    unregister,
    tick,
    flush: dir => tick(true, dir),
    getStatus
  };
}

module.exports = {
  createSendQueue,
  createBoardRouter
};
