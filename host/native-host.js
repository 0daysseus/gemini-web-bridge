#!/usr/bin/env node
'use strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createSendQueue, createBoardRouter } = require('../lib/board-router.cjs');

const argv = process.argv.slice(2);
function arg(name, fallback) { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : fallback; }
const STATE_DIR = process.env.GEMINI_BRIDGE_STATE || path.join(os.homedir(), '.config/gemini-web-bridge');
// { "key": "..." } in config.json sets the API key for a host that Chrome starts (no environment to set it in).
let fileConfig = {};
try { fileConfig = JSON.parse(fs.readFileSync(path.join(STATE_DIR, 'config.json'), 'utf8')); } catch (e) { void e; }
const API_KEY = process.env.GEMINI_BRIDGE_KEY || fileConfig.key || '';
const LISTEN_HOST = process.env.GEMINI_BRIDGE_HOST || '127.0.0.1';
const BASE_PORT = Number(arg('--port', process.env.GEMINI_BRIDGE_PORT || 8317));
const FRESH = process.env.GEMINI_BRIDGE_FRESH_CHAT === '1';
const STUB = argv.indexOf('--stub') >= 0;

fs.mkdirSync(STATE_DIR, { recursive: true });
const logFile = path.join(STATE_DIR, 'host.log');
function log(msg) {
  const line = new Date().toISOString() + ' ' + msg;
  console.error(line);
  try { fs.appendFileSync(logFile, line + '\n'); } catch (e) { void e; }
}

const pending = new Map();
let extHello = false;
let buffer = Buffer.alloc(0);

function sendExt(obj) {
  if (STUB) { setTimeout(function () { stubReply(obj); }, 120); return true; }
  try {
    const payload = Buffer.from(JSON.stringify(obj), 'utf8');
    const head = Buffer.alloc(4);
    head.writeUInt32LE(payload.length, 0);
    process.stdout.write(Buffer.concat([head, payload]));
    return true;
  } catch (e) { log('stdout write failed: ' + e.message); return false; }
}

function stubReply(obj) {
  if (obj.type === 'request') {
    onExtMessage({ type: 'result', id: obj.id, ok: true, text: 'PONG (stub) - received ' + obj.text.length + ' chars', partial: false, meta: { stub: true } });
  }
}

function onExtMessage(msg) {
  if (!msg || !msg.type) return;
  if (msg.type === 'hello') { extHello = true; log('extension connected: ' + (msg.version || '?')); boardRouter.start(); return; }
  if (msg.type === 'pong') return;
  if (msg.type !== 'result') return;
  const p = pending.get(msg.id);
  if (!p) return;
  clearTimeout(p.timer);
  pending.delete(msg.id);
  if (msg.ok) p.resolve(msg); else p.reject(new Error(msg.error || 'Gemini bridge error'));
}

if (!STUB) {
  process.stdin.on('data', function (chunk) {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length >= 4) {
      const len = buffer.readUInt32LE(0);
      if (buffer.length < 4 + len) break;
      const raw = buffer.subarray(4, 4 + len).toString('utf8');
      buffer = buffer.subarray(4 + len);
      try { onExtMessage(JSON.parse(raw)); } catch (e) { log('bad extension message: ' + e.message); }
    }
  });
  process.stdin.on('end', function () { boardRouter.stop(); process.exit(0); });
}

function ask(id, text, options) {
  return new Promise(function (resolve, reject) {
    const timeoutMs = Math.min(Math.max(options.timeoutMs || 150000, 5000), 310000);
    const timer = setTimeout(function () {
      pending.delete(id);
      reject(new Error('Gemini did not answer within ' + timeoutMs + 'ms'));
    }, timeoutMs + 3000);
    pending.set(id, { resolve: resolve, reject: reject, timer: timer });
    if (!sendExt({ type: 'request', id: id, text: text, options: options })) {
      clearTimeout(timer); pending.delete(id); reject(new Error('native port unavailable'));
    }
  });
}
function cancel(id) {
  const p = pending.get(id);
  if (!p) return;
  clearTimeout(p.timer); pending.delete(id);
  p.reject(new Error('client closed request'));
  sendExt({ type: 'cancel', id: id });
}

// Agent sessions (bin/gemini-agent): POST /agent/<op> carries the op's arguments to the extension.
function agentCall(op, args) {
  return new Promise(function (resolve, reject) {
    const id = uid();
    const timer = setTimeout(function () {
      pending.delete(id);
      reject(new Error('the extension did not answer "' + op + '" within 4 minutes'));
    }, 240000);
    pending.set(id, { resolve: resolve, reject: reject, timer: timer });
    if (!sendExt({ type: 'agent', id: id, op: op, args: args })) {
      clearTimeout(timer); pending.delete(id); reject(new Error('native port unavailable'));
    }
  });
}

// Serialize mutating browser ops (start/send/resume/adopt) so tabs never race window focus or @ menus.
const SERIALIZED_AGENT_OPS = new Set(['start', 'send', 'resume', 'adopt']);
const sendQueue = createSendQueue({ defaultMinGapMs: Number(process.env.GEMINI_BRIDGE_SEND_GAP_MS || 0) });
const boardRouter = createBoardRouter({
  stateDir: STATE_DIR,
  agentCall: async function (op, args) { return (await agentCall(op, args)).data || {}; },
  sendQueue: sendQueue,
  log: log,
  pollIntervalMs: Number(process.env.GEMINI_SWARM_POLL_MS || 5000),
  isReady: function () { return !STUB && extHello; }
});

function contentToString(c) {
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) {
    return c.map(function (p) {
      if (typeof p === 'string') return p;
      if (!p) return '';
      return String(p.text || p.content || p.data || '');
    }).filter(Boolean).join('\n');
  }
  return c == null ? '' : String(c);
}
function buildPrompt(messages, instructions) {
  const sys = [], turns = [];
  (messages || []).forEach(function (m) {
    const role = String(m.role || 'user');
    const text = contentToString(m.content).trim();
    if (!text) return;
    if (role === 'system' || role === 'developer') sys.push(text);
    else turns.push((role === 'assistant' ? 'Assistant' : role === 'tool' ? 'Tool' : 'User') + ': ' + text);
  });
  if (!instructions && !sys.length && turns.length === 1 && turns[0].indexOf('User: ') === 0) return turns[0].slice(6);
  let out = '';
  if (instructions) out += 'Instructions:\n' + instructions + '\n\n';
  if (sys.length) out += 'Instructions:\n' + sys.join('\n') + '\n\n';
  out += turns.join('\n\n');
  if (turns.length > 1) out += '\n\nAnswer the last User message above.';
  return out.trim();
}

function cors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'authorization, content-type, x-api-key');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
}
function json(res, status, obj) {
  cors(res);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
}
function fail(res, status, message, type) {
  json(res, status, { error: { message: String(message), type: type || 'server_error', param: null, code: null } });
}
function readBody(req) {
  return new Promise(function (resolve, reject) {
    const chunks = []; let size = 0;
    req.on('data', function (c) { size += c.length; if (size > 8 * 1024 * 1024) { reject(new Error('body too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', function () {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); }
      catch (e) { reject(new Error('invalid JSON body')); }
    });
    req.on('error', reject);
  });
}
function estimate(s) { return Math.max(1, Math.ceil(String(s || '').length / 4)); }
function uid() { return crypto.randomUUID().replace(/-/g, ''); }
function now() { return Math.floor(Date.now() / 1000); }

// The models offered by the Gemini page's own picker. "gemini-web" leaves the picker as it is.
const PICKER_MODELS = ['auto', 'hydrogen', 'neon', 'carbon'];

// Per-request settings: body.model "gemini-web-<name>" picks <name> in the page's model picker;
// body.gemini = { model, mode: "chat" | "task", connectors: ["LocalMCP", ...], newChat, timeoutMs }.
function requestOptions(body) {
  const g = body.gemini || {};
  const m = /^gemini-web-(.+)$/i.exec(String(body.model || ''));
  const pick = String(g.model || (m && m[1].toLowerCase() !== 'fast' ? m[1] : '') || '').trim();
  const mode = String(g.mode || '').trim().toLowerCase();
  const connectors = (Array.isArray(g.connectors) ? g.connectors : String(g.connectors || '').split(/[,，;；\n]/))
    .map(function (c) { return String(c).trim().replace(/^@/, ''); }).filter(Boolean);
  return {
    timeoutMs: Number(g.timeoutMs) || 150000,
    newChat: !!g.newChat || FRESH,
    editorWaitMs: Number(g.editorWaitMs) || 15000,
    model: pick,
    mode: mode === 'chat' || mode === 'task' ? mode : '',
    connectors: connectors
  };
}

async function handleChat(req, res, body) {
  const prompt = buildPrompt(body.messages, body.instructions || body.system);
  if (!prompt) return fail(res, 400, 'messages must contain at least one non-empty content part', 'invalid_request_error');
  const model = String(body.model || 'gemini-web');
  const options = requestOptions(body);
  const id = uid();
  const started = Date.now();
  res.on('close', function () { if (!res.writableEnded && pending.has(id)) cancel(id); });
  let result;
  try { result = await ask(id, prompt, options); }
  catch (e) { if (!res.writableEnded) fail(res, 502, e.message); return; }
  const text = String(result.text || '');
  if (!text) { if (!res.writableEnded) fail(res, 502, String(result.error || 'empty Gemini answer')); return; }
  log('chat ' + id + ' ' + prompt.length + '->' + text.length + ' chars in ' + (Date.now() - started) + 'ms' + (result.partial ? ' (partial)' : '') + (result.meta && result.meta.model ? ' model=' + result.meta.model : ''));
  if (body.stream) return streamChat(res, id, model, text);
  json(res, 200, {
    id: 'chatcmpl-' + id,
    object: 'chat.completion',
    created: now(),
    model: model,
    choices: [{ index: 0, message: { role: 'assistant', content: text }, logprobs: null, finish_reason: 'stop' }],
    usage: { prompt_tokens: estimate(prompt), completion_tokens: estimate(text), total_tokens: estimate(prompt) + estimate(text) },
    system_fingerprint: 'gemini-web-bridge-0.1.0'
  });
}

function streamChat(res, id, model, text) {
  cors(res);
  res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', connection: 'keep-alive', 'x-accel-buffering': 'no' });
  function emit(delta, finish) {
    res.write('data: ' + JSON.stringify({
      id: 'chatcmpl-' + id, object: 'chat.completion.chunk', created: now(), model: model,
      choices: [{ index: 0, delta: delta, finish_reason: finish }]
    }) + '\n\n');
  }
  emit({ role: 'assistant', content: '' }, null);
  emit({ content: text }, null);
  emit({}, 'stop');
  res.write('data: [DONE]\n\n');
  res.end();
}

async function handleCompletion(req, res, body) {
  let prompt = contentToString(body.prompt);
  if (Array.isArray(body.prompt)) prompt = body.prompt.map(contentToString).join('\n');
  if (!String(prompt).trim()) return fail(res, 400, 'prompt is required', 'invalid_request_error');
  const model = String(body.model || 'gemini-web');
  const id = uid();
  const started = Date.now();
  res.on('close', function () { if (!res.writableEnded && pending.has(id)) cancel(id); });
  let result;
  try { result = await ask(id, String(prompt), requestOptions(body)); }
  catch (e) { if (!res.writableEnded) fail(res, 502, e.message); return; }
  const text = String(result.text || '');
  if (!text) return fail(res, 502, String(result.error || 'empty Gemini answer'));
  log('completion ' + id + ' in ' + (Date.now() - started) + 'ms');
  json(res, 200, {
    id: 'cmpl-' + id, object: 'text_completion', created: now(), model: model,
    choices: [{ text: text, index: 0, logprobs: null, finish_reason: 'stop' }],
    usage: { prompt_tokens: estimate(prompt), completion_tokens: estimate(text), total_tokens: estimate(prompt) + estimate(text) }
  });
}

function responseInputToMessages(input) {
  if (typeof input === 'string') return [{ role: 'user', content: input }];
  if (!Array.isArray(input)) return [];
  return input.map(function (item) {
    if (typeof item === 'string') return { role: 'user', content: item };
    const role = String(item.role || 'user');
    const content = item.content;
    if (typeof content === 'string') return { role: role, content: content };
    if (Array.isArray(content)) {
      return { role: role, content: content.map(function (p) { return String((p && (p.text || p.content)) || ''); }).filter(Boolean).join('\n') };
    }
    if (item.type === 'function_call_output') return { role: 'tool', content: String(item.output || '') };
    return { role: role, content: String(content || '') };
  });
}

async function handleResponses(req, res, body) {
  const messages = responseInputToMessages(body.input !== undefined ? body.input : body.messages);
  const prompt = buildPrompt(messages, body.instructions);
  if (!prompt) return fail(res, 400, 'input must contain at least one non-empty message', 'invalid_request_error');
  const model = String(body.model || 'gemini-web');
  const id = uid();
  res.on('close', function () { if (!res.writableEnded && pending.has(id)) cancel(id); });
  let result;
  try { result = await ask(id, prompt, requestOptions(body)); }
  catch (e) { if (!res.writableEnded) fail(res, 502, e.message); return; }
  const text = String(result.text || '');
  if (!text) return fail(res, 502, String(result.error || 'empty Gemini answer'));
  const obj = {
    id: 'resp_' + id, object: 'response', created_at: now(), status: 'completed', model: model,
    output: [{
      id: 'msg_' + id, type: 'message', status: 'completed', role: 'assistant',
      content: [{ type: 'output_text', text: text, annotations: [], logprobs: [] }]
    }],
    output_text: text,
    parallel_tool_calls: true, previous_response_id: null, store: false,
    reasoning: { effort: null, summary: null },
    temperature: body.temperature === undefined ? 1 : body.temperature,
    text: { format: { type: 'text' } },
    tool_choice: 'auto', tools: body.tools || [], top_p: body.top_p === undefined ? 1 : body.top_p,
    usage: {
      input_tokens: estimate(prompt), input_tokens_details: { cached_tokens: 0 },
      output_tokens: estimate(text), output_tokens_details: { reasoning_tokens: 0 },
      total_tokens: estimate(prompt) + estimate(text)
    }
  };
  log('responses ' + id + ' completed');
  if (body.stream) {
    cors(res);
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache' });
    res.write('event: response.completed\ndata: ' + JSON.stringify(Object.assign({}, obj, { type: 'response.completed' })) + '\n\n');
    return res.end();
  }
  json(res, 200, obj);
}

function authorized(req) {
  if (!API_KEY) return true;
  const a = String(req.headers.authorization || '');
  const k = String(req.headers['x-api-key'] || '');
  return a === 'Bearer ' + API_KEY || k === API_KEY;
}

const server = http.createServer(async function (req, res) {
  cors(res);
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
  const url = new URL(req.url, 'http://127.0.0.1');
  const p = url.pathname;
  try {
    if (p === '/health' && req.method === 'GET') {
      const addr = server.address();
      return json(res, 200, { ok: true, version: '0.1.0', port: addr ? addr.port : null, mode: STUB ? 'stub' : 'native', extensionHello: extHello, pending: pending.size, keyRequired: !!API_KEY });
    }
    if (p === '/' && req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return res.end('<!doctype html><title>Gemini API Bridge</title><h1>Gemini API Bridge</h1><p>OpenAI-compatible endpoints on top of the logged-in Gemini web UI.</p><ul><li>POST /v1/chat/completions</li><li>POST /v1/completions</li><li>POST /v1/responses</li><li>GET /v1/models</li><li>GET /health</li></ul>');
    }
    if (!authorized(req)) return fail(res, 401, 'invalid api key', 'invalid_request_error');
    if (p === '/health') return json(res, 200, { ok: true, pending: pending.size });
    if (p === '/v1/models' && req.method === 'GET') {
      return json(res, 200, { object: 'list', data: [
        { id: 'gemini-web', object: 'model', created: now(), owned_by: 'google-web' }
      ].concat(PICKER_MODELS.map(function (n) { return { id: 'gemini-web-' + n, object: 'model', created: now(), owned_by: 'google-web' }; })) });
    }
    if (p === '/swarm/router' && req.method === 'GET') {
      return json(res, 200, boardRouter.getStatus());
    }
    if (req.method !== 'POST') return fail(res, 404, 'not found', 'invalid_request_error');
    const body = await readBody(req);
    if (p === '/swarm/register') {
      if (!body.dir) return fail(res, 400, 'dir is required', 'invalid_request_error');
      return json(res, 200, boardRouter.register(body.dir));
    }
    if (p === '/swarm/unregister') {
      if (!body.dir) return fail(res, 400, 'dir is required', 'invalid_request_error');
      return json(res, 200, boardRouter.unregister(body.dir));
    }
    if (p === '/swarm/flush') {
      return json(res, 200, await boardRouter.flush(body.dir));
    }
    const op = /^\/agent\/(\w+)$/.exec(p);
    if (op) {
      try {
        const exec = function () { return agentCall(op[1], body); };
        const r = SERIALIZED_AGENT_OPS.has(op[1]) ? await sendQueue.enqueue(exec) : await exec();
        return json(res, 200, r.data || {});
      } catch (e) { return fail(res, 502, e.message); }
    }
    if (p === '/v1/chat/completions') return await handleChat(req, res, body);
    if (p === '/v1/completions') return await handleCompletion(req, res, body);
    if (p === '/v1/responses' || p === '/v1/response') return await handleResponses(req, res, body);
    fail(res, 404, 'unknown endpoint ' + p, 'invalid_request_error');
  } catch (e) {
    if (!res.writableEnded) fail(res, 400, e.message, 'invalid_request_error');
  }
});

function listen(port, attempt) {
  server.removeAllListeners('error');
  server.once('error', function (e) {
    if (e.code === 'EADDRINUSE' && attempt < 10) return listen(port + 1, attempt + 1);
    log('listen failed: ' + e.message);
    process.exit(1);
  });
  server.listen(port, LISTEN_HOST, function () {
    const actual = server.address().port;
    try { fs.writeFileSync(path.join(STATE_DIR, 'port'), String(actual)); } catch (e) { void e; }
    log('API listening on http://' + LISTEN_HOST + ':' + actual + (STUB ? ' [stub mode]' : ' [native messaging mode]'));
  });
}
listen(BASE_PORT, 0);