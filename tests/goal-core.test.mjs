import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const Core = createRequire(import.meta.url)('../extension/goal-core.js');

const v = Core.parseVerdict;
assert.equal(v('done\nGOAL_STATUS: COMPLETE').status, 'complete');
assert.equal(v('x\n**GOAL_STATUS：complete**').status, 'complete');
// codex has no per-turn "continue" report: such a line is not a status and the goal stays active
assert.equal(v('x\nGOAL_STATUS: CONTINUE').status, 'none');
assert.deepEqual(v('x\nGOAL_STATUS: BLOCKED: 需要 sudo 密码\n'), { status: 'blocked', reason: '需要 sudo 密码' });
assert.equal(v('只要发一句继续我就接着做').status, 'none');
// A verdict quoted early in a long reply is not the reply's own verdict.
assert.equal(v('规则是写 GOAL_STATUS: COMPLETE\n1\n2\n3\n4\n还没做完').status, 'none');
// Nor is a last line that only mentions the report in prose.
assert.equal(v('下一轮收尾\n逐条对照 §4 与 §6 给出实测值与证据路径后输出 GOAL_STATUS: COMPLETE。').status, 'none');
assert.equal(v('按规范在自查前不写 GOAL_STATUS: COMPLETE.\n继续').status, 'none');
assert.equal(v('done\n- GOAL_STATUS: COMPLETE').status, 'complete');

const obs = (o) => Object.assign({ apiActive: false, hasEditor: true, busy: false, stableMs: 60000, responseCount: 1, lastText: 'half done', error: false, userDraft: false }, o, { lastHash: Core.hash((o && o.lastText) ?? 'half done') });
let t = 1e6;
let g = Core.newGoal('finish everything', {});
assert.match(Core.buildPrompt(g), /^Continue working toward the active thread goal\./);
assert.match(Core.buildPrompt(Core.newGoal('finish everything', { mention: 'LocalMCP' })), /^@LocalMCP Continue working toward the active thread goal\./);
assert.deepEqual(Core.mentionNames('@LocalMCP， Google Drive,,'), ['LocalMCP', 'Google Drive']);
assert.match(Core.buildPrompt(Core.newGoal('x', { mention: 'LocalMCP, Google Drive' })), /^@LocalMCP @Google Drive Continue working/);
assert.match(Core.buildPrompt(Core.newGoal('x', { mention: '' })), /^Continue working/);
assert.match(Core.buildPrompt(g), /<objective>\nfinish everything\n<\/objective>/);

assert.equal(Core.decide(g, obs({ busy: true }), t).action, 'wait');
assert.equal(Core.decide(g, obs({ stableMs: 1000 }), t).action, 'wait');
assert.equal(Core.decide(g, obs({ userDraft: true }), t).action, 'wait');
assert.equal(Core.decide(g, obs({ apiActive: true }), t).action, 'wait');

// stopped without a verdict -> continue
let o = obs({});
let d = Core.decide(g, o, t);
assert.equal(d.action, 'send');
Core.noteSent(g, d, o, t);
assert.equal(g.turns, 1);
// same old reply still on screen -> wait, then resend after answerWaitMs
assert.equal(Core.decide(g, o, t + 1000).action, 'wait');
d = Core.decide(g, o, t + g.answerWaitMs + 1);
assert.equal(d.retry, true);
Core.noteSent(g, d, o, t + g.answerWaitMs + 1);
assert.equal(g.turns, 1);
assert.equal(g.retries, 1);

// new reply without a status line -> send again; COMPLETE -> finish
t += 1e6;
o = obs({ responseCount: 2, lastText: 'more work done, more to do' });
d = Core.decide(g, o, t);
assert.equal(d.action, 'send');
assert.equal(g.retries, 0);
Core.noteSent(g, d, o, t);
t += 1e6;
d = Core.decide(g, obs({ responseCount: 3, lastText: 'ok\nGOAL_STATUS: COMPLETE' }), t);
assert.deepEqual([d.action, d.status], ['finish', 'complete']);

// blocked
g = Core.newGoal('x', {});
d = Core.decide(g, obs({ lastText: 'a\nGOAL_STATUS: BLOCKED: no access' }), t);
assert.deepEqual([d.action, d.status, d.note], ['finish', 'blocked', 'no access']);

// no budget by default: many turns in, still continuing
g = Core.newGoal('x', {});
g.turns = 500;
assert.equal(Core.decide(g, obs({ responseCount: 2, lastText: 'still going' }), t + 1e6).action, 'send');

// turn budget
g = Core.newGoal('x', { maxTurns: 1 });
o = obs({});
Core.noteSent(g, Core.decide(g, o, t), o, t);
d = Core.decide(g, obs({ responseCount: 2, lastText: 'still going' }), t + 1e6);
assert.deepEqual([d.action, d.status], ['finish', 'budget_limited']);

// identical replies are not a stop condition (codex leaves no-progress handling to the prompt)
g = Core.newGoal('x', {});
for (let i = 1; i <= 4; i++) {
  o = obs({ responseCount: i, lastText: 'same text' });
  d = Core.decide(g, o, t + i * 1e6);
  assert.equal(d.action, 'send');
  Core.noteSent(g, d, o, t + i * 1e6);
}

// empty reply -> back off, retry, give up after maxErrorStreak
g = Core.newGoal('x', { maxErrorStreak: 2 });
g.lastSentAt = t;
o = obs({ lastText: '', error: true });
assert.equal(Core.decide(g, o, t + 1000).action, 'wait');
d = Core.decide(g, o, t + g.errorBackoffMs + 1);
assert.equal(d.errored, true);
Core.noteSent(g, d, o, t + g.errorBackoffMs + 1);
assert.equal(g.turns, 0);
assert.equal(g.errorStreak, 1);
// a turn that keeps failing blocks the goal, as a turn error does in codex
g.errorStreak = 2;
d = Core.decide(g, obs({ responseCount: 2, lastText: '', error: true }), t + 1e9);
assert.deepEqual([d.action, d.status], ['finish', 'blocked']);

// paused goals never act
g.status = 'paused';
assert.equal(Core.decide(g, obs({}), t).action, 'none');
// resuming a blocked goal: the reply that reported "blocked" is still on the page and does not block it again
const r = Core.newGoal('x', {});
const blockedReply = obs({ lastText: 'Connector 502\nGOAL_STATUS: BLOCKED: gateway down' });
assert.equal(Core.decide(r, blockedReply, t).action, 'finish');
r.status = 'active'; r.resumedAt = t + 30000;
const again = Core.decide(r, blockedReply, t + 60000);
assert.equal(again.action, 'send');
Core.noteSent(r, again, blockedReply, t + 60000);
// a new reply after the resume can end it again
assert.equal(Core.decide(r, obs({ responseCount: 2, lastText: 'still down\nGOAL_STATUS: BLOCKED: gateway down' }), t + 120000).action, 'finish');
// a conversation opened again shows its history late: the reply that ended the previous turn is not an answer to the new message
{
  const long = '全部完成条件均已达成，数字如下：' + '六面体二十个全部一致，扫掠二十个全部一致。'.repeat(20) + '\nGOAL_STATUS: COMPLETE';
  const o = Core.newGoal('next stage', {});
  o.turns = 1; o.replies = [{ turn: 1, at: t, text: long }];
  Core.noteSent(o, {}, obs({ responseCount: 0, lastText: '' }), t);
  assert.equal(Core.decide(o, obs({ responseCount: 1, lastText: long.replace(/，/g, ', ') }), t + 20000).action, 'wait');
  const re = Core.decide(o, obs({ responseCount: 1, lastText: long }), t + 200000);
  assert.equal(re.action, 'send'); assert.equal(re.retry, true);
  assert.equal(Core.decide(o, obs({ responseCount: 2, lastText: '第二段也做完了：' + '映射网格三十个里二十八个一致。'.repeat(20) + '\nGOAL_STATUS: COMPLETE' }), t + 300000).action, 'finish');
}
console.log('GOAL CORE OK');
