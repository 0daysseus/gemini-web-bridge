// Regression tests for the two stuck-page fixes in extension/goal.js:
// 1. Missing/disabled editor (contenteditable="false" inside <fieldset disabled>) triggers
//    goal:reload after NO_EDITOR_RELOAD_MS (2 min) with exponential backoff in sessionStorage,
//    and resets the backoff once the editor returns.
// 2. Stray "Allow" / "允许" left in the editor by auto-allow is cleared instead of wedging on
//    "输入框里有未发送的内容", while real user drafts and autoAllow=false are preserved; and
//    auto-allow waits 15 s before re-clicking the same still-enabled Allow button.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const CHROME = process.env.CHROME_BIN || 'google-chrome';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gmbridge-stuck-'));

function runFixture(name, html, budgetMs = 200000) {
  const file = path.join(tmp, name + '.html');
  fs.writeFileSync(file, html);
  const out = execFileSync(CHROME, [
    '--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
    '--virtual-time-budget=' + budgetMs, '--dump-dom', 'file://' + file
  ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 30000 });
  const m = /<pre id="result">([\s\S]*?)<\/pre>/.exec(out);
  assert.ok(m, name + ': missing <pre id="result"> in output');
  return JSON.parse(m[1].replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>'));
}

const EXT_SCRIPTS = [
  `<script src="file://${path.join(ROOT, 'extension/content.js')}"></script>`,
  `<script src="file://${path.join(ROOT, 'extension/goal-core.js')}"></script>`,
  `<script src="file://${path.join(ROOT, 'extension/goal.js')}"></script>`
].join('\n');

try {
  // 1. Disabled editor (<fieldset disabled> DOM): stays on 找不到输入框 until 2 min, then requests goal:reload.
  //    Returning { ok: false } verifies queued state and lets us inspect exact timing; then enabling
  //    the editor clears the backoff key.
  {
    const res = runFixture('disabled-editor', `<!doctype html><html><head><meta charset="utf-8"></head><body>
      <model-response><div class="markdown">已完成本轮工作。</div></model-response>
      <fieldset class="input-area-fieldset" disabled="">
        <rich-textarea class="disabled enterprise ql-disabled">
          <div class="ql-editor ql-blank" contenteditable="false" role="textbox" data-placeholder="Ask a follow-up"><p><br></p></div>
        </rich-textarea>
      </fieldset>
      <script>
        var t0 = Date.now(), reloadAt = [], noteBefore = '', noteQueued = '', backoffAfterRestore = 'unset';
        var data = { goalConfig: { idleMs: 300, cooldownMs: 100, mention: '' } };
        window.chrome = {
          runtime: {
            onMessage: { addListener: function () {} },
            sendMessage: function (m, cb) {
              if (m && m.type === 'goal:reload') {
                reloadAt.push(Date.now() - t0);
                if (cb) cb({ ok: false });
                return;
              }
              if (cb) cb({ ok: true });
            }
          },
          storage: { local: {
            get: function (k, cb) { var r = {}; r[k] = data[k]; cb(r); },
            set: function (o) { Object.assign(data, o); },
            remove: function (k) { delete data[k]; }
          } }
        };
      </script>
      ${EXT_SCRIPTS}
      <script>
        setTimeout(function () { __geminiGoal.start('finish task'); }, 100);
        setTimeout(function () {
          var sr = document.getElementById('gemini-goal-panel').shadowRoot;
          noteBefore = sr.querySelector('.note').textContent;
        }, 60000);
        setTimeout(function () {
          var sr = document.getElementById('gemini-goal-panel').shadowRoot;
          noteQueued = sr.querySelector('.note').textContent;
          sessionStorage.setItem('gemini-goal-no-editor-reloads', '2');
          document.querySelector('fieldset').removeAttribute('disabled');
          document.querySelector('.ql-editor').setAttribute('contenteditable', 'true');
        }, 150000);
        setTimeout(function () {
          backoffAfterRestore = sessionStorage.getItem('gemini-goal-no-editor-reloads');
          var pre = document.createElement('pre'); pre.id = 'result';
          pre.textContent = JSON.stringify({ noteBefore, noteQueued, firstReloadMs: reloadAt[0] || null, reloadCount: reloadAt.length, backoffAfterRestore });
          document.body.appendChild(pre);
        }, 156000);
      </script></body></html>`, 170000);

    assert.equal(res.noteBefore, '找不到输入框', 'before 2 min should show 找不到输入框: ' + JSON.stringify(res));
    assert.ok(res.firstReloadMs >= 140000 && res.firstReloadMs <= 146000, 'should trigger reload after 20s settle + 120s wait, got: ' + JSON.stringify(res));
    assert.equal(res.noteQueued, '排队等待刷新页面', 'refused reload should show queued status: ' + JSON.stringify(res));
    assert.equal(res.backoffAfterRestore, null, 'restoring editor should clear sessionStorage backoff: ' + JSON.stringify(res));
    console.log('TEST 1 OK: disabled editor triggers reload at ~140s and clears backoff on recovery', res);
  }

  // 2. Backoff check: with sessionStorage backoff=1, reload waits 4 min (240s) instead of 2 min.
  {
    const res = runFixture('disabled-editor-backoff', `<!doctype html><html><head><meta charset="utf-8"></head><body>
      <model-response><div class="markdown">done</div></model-response>
      <div class="ql-editor" contenteditable="false" role="textbox"></div>
      <script>
        sessionStorage.setItem('gemini-goal-no-editor-reloads', '1');
        var t0 = Date.now(), reloadAt = [];
        var data = { goalConfig: { idleMs: 300, cooldownMs: 100, mention: '' } };
        window.chrome = {
          runtime: {
            onMessage: { addListener: function () {} },
            sendMessage: function (m, cb) {
              if (m && m.type === 'goal:reload') { reloadAt.push(Date.now() - t0); if (cb) cb({ ok: false }); return; }
              if (cb) cb({ ok: true });
            }
          },
          storage: { local: {
            get: function (k, cb) { var r = {}; r[k] = data[k]; cb(r); },
            set: function (o) { Object.assign(data, o); },
            remove: function (k) { delete data[k]; }
          } }
        };
      </script>
      ${EXT_SCRIPTS}
      <script>
        setTimeout(function () { __geminiGoal.start('finish task'); }, 100);
        setTimeout(function () {
          var pre = document.createElement('pre'); pre.id = 'result';
          pre.textContent = JSON.stringify({ firstReloadMs: reloadAt[0] || null });
          document.body.appendChild(pre);
        }, 270000);
      </script></body></html>`, 280000);

    assert.ok(res.firstReloadMs >= 260000 && res.firstReloadMs <= 266000, 'backoff=1 should wait 20s settle + 240s, got: ' + JSON.stringify(res));
    console.log('TEST 2 OK: backoff=1 waits ~260s before retrying reload', res);
  }

  // 3. Stray "Allow" draft in editor with autoAllow=true is cleared and continuation sends;
  //    same-button Allow click is throttled to 15 s so a slow 8 s button is only clicked once.
  {
    const res = runFixture('allow-draft-and-throttle', `<!doctype html><html><head><meta charset="utf-8"></head><body>
      <model-response><div class="markdown">已完成第 113 轮，等待下一轮。</div></model-response>
      <spark-waiting-for-user-banner><button id="allowBtn">Allow</button></spark-waiting-for-user-banner>
      <div class="ql-editor" contenteditable="true" role="textbox"><p>Allow</p></div>
      <button aria-label="Send message" id="sendBtn">Send</button>
      <script>
        var allowClicks = 0, sent = [];
        var data = { goalConfig: { idleMs: 300, cooldownMs: 100, mention: '', autoAllow: true } };
        window.chrome = {
          runtime: {
            onMessage: { addListener: function () {} },
            sendMessage: function (m, cb) { if (cb) cb({ ok: true }); }
          },
          storage: { local: {
            get: function (k, cb) { var r = {}; r[k] = data[k]; cb(r); },
            set: function (o) { Object.assign(data, o); },
            remove: function (k) { delete data[k]; }
          } }
        };
        document.getElementById('allowBtn').addEventListener('click', function () {
          allowClicks++;
          // Simulate slow hidden tab: button stays enabled for 8 seconds before disabling
          var b = this;
          setTimeout(function () { b.disabled = true; b.setAttribute('aria-disabled', 'true'); }, 8000);
        });
        document.getElementById('sendBtn').addEventListener('click', function () {
          var ed = document.querySelector('.ql-editor');
          sent.push(ed.innerText.trim());
          ed.innerHTML = '';
          var wrap = document.createElement('model-response');
          wrap.innerHTML = '<div class="markdown">resumed ok<br>GOAL_STATUS: COMPLETE</div>';
          document.body.appendChild(wrap);
        });
      </script>
      ${EXT_SCRIPTS}
      <script>
        setTimeout(function () { __geminiGoal.start('finish task'); }, 100);
        setTimeout(function () {
          var ed = document.querySelector('.ql-editor');
          var sr = document.getElementById('gemini-goal-panel').shadowRoot;
          var pre = document.createElement('pre'); pre.id = 'result';
          pre.textContent = JSON.stringify({
            allowClicks,
            sentCount: sent.length,
            sentHasObjective: sent.some(function (s) { return s.indexOf('finish task') !== -1; }),
            editorAfter: ed.innerText.trim(),
            status: __geminiGoal.state() && __geminiGoal.state().status,
            note: sr.querySelector('.note').textContent
          });
          document.body.appendChild(pre);
        }, 42000);
      </script></body></html>`, 50000);

    assert.equal(res.allowClicks, 1, 'slow 8s Allow button should be clicked only once, got: ' + JSON.stringify(res));
    assert.equal(res.sentCount, 1, 'after Allow clears, continuation prompt should be sent once, got: ' + JSON.stringify(res));
    assert.equal(res.sentHasObjective, true, 'sent prompt should contain objective: ' + JSON.stringify(res));
    console.log('TEST 3 OK: Allow clicked once during 8s delay, stray Allow draft cleared and goal resumed', res);
  }

  // 4. Real user draft is NOT cleared; autoAllow=false also preserves "Allow" draft.
  for (const tc of [
    { name: 'real-user-draft', text: '等一下我先改个参数', autoAllow: true },
    { name: 'auto-allow-off', text: 'Allow', autoAllow: false }
  ]) {
    const res = runFixture(tc.name, `<!doctype html><html><head><meta charset="utf-8"></head><body>
      <model-response><div class="markdown">done</div></model-response>
      <div class="ql-editor" contenteditable="true" role="textbox"><p>${tc.text}</p></div>
      <button aria-label="Send message" id="sendBtn">Send</button>
      <script>
        var sent = 0;
        var data = { goalConfig: { idleMs: 300, cooldownMs: 100, mention: '', autoAllow: ${tc.autoAllow} } };
        window.chrome = {
          runtime: { onMessage: { addListener: function () {} }, sendMessage: function (m, cb) { if (cb) cb({ ok: true }); } },
          storage: { local: {
            get: function (k, cb) { var r = {}; r[k] = data[k]; cb(r); },
            set: function (o) { Object.assign(data, o); },
            remove: function (k) { delete data[k]; }
          } }
        };
        document.getElementById('sendBtn').addEventListener('click', function () { sent++; });
      </script>
      ${EXT_SCRIPTS}
      <script>
        setTimeout(function () { __geminiGoal.start('keep going'); }, 100);
        setTimeout(function () {
          var sr = document.getElementById('gemini-goal-panel').shadowRoot;
          var pre = document.createElement('pre'); pre.id = 'result';
          pre.textContent = JSON.stringify({
            sent,
            editorText: document.querySelector('.ql-editor').innerText.trim(),
            note: sr.querySelector('.note').textContent
          });
          document.body.appendChild(pre);
        }, 30000);
      </script></body></html>`, 40000);

    assert.equal(res.sent, 0, tc.name + ': must not send: ' + JSON.stringify(res));
    assert.equal(res.editorText, tc.text, tc.name + ': must preserve editor text: ' + JSON.stringify(res));
    assert.equal(res.note, '输入框里有未发送的内容', tc.name + ': must wait on user draft: ' + JSON.stringify(res));
    console.log('TEST 4 OK (' + tc.name + '): preserved draft and waited', res);
  }

  console.log('STUCK RECOVERY TESTS OK');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
