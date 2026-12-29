#!/usr/bin/env node
// Local OpenAI-compatible relay for the WorkBuddy Kimi Code plugin.

import http from 'node:http';
import crypto from 'node:crypto';
import {
  APP_VERSION,
  KNOWN_MODELS,
  RELAY_NAME,
  contentToText,
  getCredential,
  getModelMeta,
  listAccounts,
  logLine,
  readConfig,
  refreshCredential,
  sha256Uuid,
  UPSTREAM_BASE,
  workbuddyRequest,
} from '../lib/workbuddy.mjs';

const config = readConfig();
const PORT = Number(process.env.WORKBUDDY_RELAY_PORT) || config.port || 37863;
const UPSTREAM = (config.upstream_base || UPSTREAM_BASE).replace(/\/+$/, '');
const log = (...args) => logLine('[relay]', ...args);

const EFFORT_ORDER = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

function resolveEffort(requested, meta) {
  if (!meta) return requested;
  if (Array.isArray(meta.supportedEfforts) && meta.supportedEfforts.length) {
    if (typeof requested === 'string' && meta.supportedEfforts.includes(requested)) return requested;
    const fallback = meta.defaultEffort && meta.supportedEfforts.includes(meta.defaultEffort)
      ? meta.defaultEffort
      : meta.supportedEfforts[0];
    if (typeof requested !== 'string') return fallback;
    const ri = EFFORT_ORDER.indexOf(requested);
    if (ri < 0) return fallback;
    const lower = meta.supportedEfforts
      .filter(e => EFFORT_ORDER.indexOf(e) >= 0 && EFFORT_ORDER.indexOf(e) <= ri)
      .sort((a, b) => EFFORT_ORDER.indexOf(b) - EFFORT_ORDER.indexOf(a));
    if (lower.length) return lower[0];
    return meta.supportedEfforts.slice().sort((a, b) => EFFORT_ORDER.indexOf(a) - EFFORT_ORDER.indexOf(b))[0] || fallback;
  }
  if (meta.defaultEffort) return meta.defaultEffort;
  return requested;
}

function normalizeToolChoice(body) {
  if (!('tool_choice' in body)) return;
  const tc = body.tool_choice;
  const removeTools = () => { delete body.tools; delete body.functions; };
  if (typeof tc === 'string') {
    const value = tc.trim().toLowerCase();
    if (value === 'none') { delete body.tool_choice; removeTools(); }
    else if (value === 'auto' || value === 'required') body.tool_choice = value;
  } else if (tc && typeof tc === 'object') {
    const type = String(tc.type || '').trim().toLowerCase();
    if (type === 'none') { delete body.tool_choice; removeTools(); }
    else if (type === 'auto' || type === 'required') body.tool_choice = type;
    else if (type === 'function') {
      const name = String(tc.function?.name || tc.name || '').trim();
      body.tool_choice = name || 'auto';
    } else {
      delete body.tool_choice;
    }
  } else {
    delete body.tool_choice;
  }
}

function normalizeMessages(body) {
  if (!Array.isArray(body.messages)) return;
  for (const msg of body.messages) {
    if (!msg || typeof msg !== 'object') continue;
    if (typeof msg.role === 'string' && msg.role.toLowerCase() === 'developer') msg.role = 'system';
    if (Array.isArray(msg.content)) {
      for (const part of msg.content) {
        if (part && typeof part === 'object' && part.type === 'image_url' && typeof part.image_url === 'string' && part.image_url) {
          part.image_url = { url: part.image_url };
        }
      }
    }
  }
}

function deriveConversationId(body) {
  const meta = body.metadata && typeof body.metadata === 'object' ? body.metadata : {};
  const explicit = body.conversation_id || body.conversationId || meta.conversation_id || meta.conversationId
    || (typeof body.prompt_cache_key === 'string' && body.prompt_cache_key) || '';
  if (explicit) return sha256Uuid(`explicit:${explicit}`);
  const msgs = Array.isArray(body.messages) ? body.messages : [];
  const firstSystem = msgs.find(m => m && (m.role === 'system' || m.role === 'developer'));
  const firstUser = msgs.find(m => m && m.role === 'user');
  if (firstUser) {
    const seed = `sys:${contentToText(firstSystem?.content).slice(0, 4000)}\nuser:${contentToText(firstUser.content).slice(0, 8000)}`;
    return sha256Uuid(seed);
  }
  return crypto.randomUUID();
}

function prepareUpstreamBody(clientBody) {
  const body = { ...clientBody };
  const rawModel = typeof body.model === 'string' ? body.model.trim() : '';
  const modelId = rawModel.startsWith('workbuddy/') ? rawModel.slice('workbuddy/'.length) : rawModel;
  if (!modelId) throw Object.assign(new Error('缺少 model 参数'), { status: 400 });
  body.model = modelId;
  body.stream = true;
  body.stream_options = { include_usage: true };

  if (body.max_completion_tokens !== undefined) {
    const alias = body.max_completion_tokens;
    delete body.max_completion_tokens;
    if (body.max_tokens === undefined && typeof alias === 'number' && Number.isFinite(alias) && alias > 0 && Number.isInteger(alias)) {
      body.max_tokens = alias;
    }
  }
  normalizeToolChoice(body);
  normalizeMessages(body);

  let meta = null;
  try { meta = getModelMeta(modelId); } catch {}
  if (!meta && KNOWN_MODELS[modelId]) {
    meta = { supportedEfforts: KNOWN_MODELS[modelId].supportedEfforts, defaultEffort: KNOWN_MODELS[modelId].defaultEffort };
  }
  const effort = resolveEffort(body.reasoning_effort, meta);
  if (effort) body.reasoning_effort = effort;
  else delete body.reasoning_effort;
  return { body, modelId };
}

async function callUpstream(body, convId, signal) {
  const cred = getCredential();
  return workbuddyRequest(cred, '/v2/chat/completions', {
    method: 'POST',
    body: JSON.stringify(body),
    kind: 'chat',
    convId,
    signal,
  });
}

function aggregateSse(text, modelId) {
  let id = '';
  let model = modelId;
  let created = Math.floor(Date.now() / 1000);
  let role = 'assistant';
  let content = '';
  let reasoning = '';
  let finishReason = '';
  let usage = null;
  const toolCalls = new Map();
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith('data:')) continue;
    const data = line.slice(5).trim();
    if (!data || data === '[DONE]') continue;
    let chunk;
    try { chunk = JSON.parse(data); } catch { continue; }
    if (chunk.error) throw Object.assign(new Error(chunk.error.message || '上游返回错误'), { status: 502 });
    if (chunk.id) id = chunk.id;
    if (chunk.model) model = chunk.model;
    if (chunk.created) created = chunk.created;
    if (chunk.usage) usage = chunk.usage;
    const choice = Array.isArray(chunk.choices) ? chunk.choices[0] : null;
    if (!choice) continue;
    const delta = choice.delta || {};
    if (delta.role) role = delta.role;
    if (typeof delta.content === 'string') content += delta.content;
    if (typeof delta.reasoning_content === 'string') reasoning += delta.reasoning_content;
    if (Array.isArray(delta.tool_calls)) {
      for (const tc of delta.tool_calls) {
        if (!tc || typeof tc !== 'object') continue;
        const idx = Number.isInteger(tc.index) ? tc.index : 0;
        let acc = toolCalls.get(idx);
        if (!acc) {
          acc = { id: '', type: 'function', function: { name: '', arguments: '' } };
          toolCalls.set(idx, acc);
        }
        if (tc.id) acc.id = tc.id;
        if (tc.type) acc.type = tc.type;
        if (tc.function) {
          if (typeof tc.function.name === 'string') acc.function.name += tc.function.name;
          if (typeof tc.function.arguments === 'string') acc.function.arguments += tc.function.arguments;
        }
      }
    }
    if (choice.finish_reason) finishReason = choice.finish_reason;
  }
  const message = { role: 'assistant', content };
  if (reasoning) message.reasoning_content = reasoning;
  if (toolCalls.size > 0) {
    message.tool_calls = [...toolCalls.entries()].sort((a, b) => a[0] - b[0]).map(([, tc]) => tc);
    if (!finishReason) finishReason = 'tool_calls';
  }
  if (!finishReason) finishReason = 'stop';
  const response = {
    id: id || crypto.randomUUID(),
    object: 'chat.completion',
    created,
    model,
    choices: [{ index: 0, message, finish_reason: finishReason }],
  };
  if (usage) response.usage = usage;
  return response;
}

function sendJson(res, status, obj) {
  if (res.writableEnded) return;
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function sendError(res, status, message, type = 'api_error', code = null) {
  sendJson(res, status, { error: { message, type, param: null, code } });
}

function readBody(req, limit = 128 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', chunk => {
      size += chunk.length;
      if (size > limit) {
        reject(Object.assign(new Error('请求体过大'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function checkAuth(req) {
  const auth = req.headers['authorization'] || '';
  const bearer = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  const key = bearer || (typeof req.headers['x-api-key'] === 'string' ? req.headers['x-api-key'] : '');
  const expected = config.api_key;
  if (!key || key.length !== expected.length) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(key), Buffer.from(expected));
  } catch {
    return false;
  }
}

function modelCatalog() {
  const created = Math.floor(Date.now() / 1000);
  return {
    object: 'list',
    data: Object.entries(KNOWN_MODELS).map(([id, info]) => ({
      id,
      object: 'model',
      created,
      owned_by: 'workbuddy',
      context_length: info.context,
      max_output_tokens: info.output,
    })),
  };
}

async function handleChat(req, res) {
  const started = Date.now();
  let clientBody;
  try {
    const raw = await readBody(req);
    clientBody = JSON.parse(raw);
  } catch (err) {
    return sendError(res, err.status || 400, err.message || '请求体不是有效 JSON', 'invalid_request_error', 'invalid_json');
  }
  const wantsStream = clientBody.stream !== false;
  const requestedModel = typeof clientBody.model === 'string' ? clientBody.model : '';
  const ac = new AbortController();
  res.on('close', () => { if (!res.writableEnded) ac.abort(); });
  try {
    const { body, modelId } = prepareUpstreamBody(clientBody);
    const convId = deriveConversationId(clientBody);
    const upstream = await callUpstream(body, convId, ac.signal);
    const contentType = upstream.headers.get('content-type') || '';
    if (!upstream.ok) {
      const text = await upstream.text();
      let msg = text.slice(0, 2000);
      let code = null;
      try {
        const j = JSON.parse(text);
        msg = j.msg || j.message || j.error?.message || msg;
        code = j.code ?? j.extError?.code ?? null;
      } catch {}
      log(`chat ${modelId} -> HTTP ${upstream.status}: ${String(msg).slice(0, 200)} (${Date.now() - started}ms)`);
      return sendError(res, upstream.status, String(msg), upstream.status === 429 ? 'rate_limit_error' : 'upstream_error', code);
    }

    if (!wantsStream) {
      const text = await upstream.text();
      if (contentType.includes('event-stream') || text.includes('data:')) {
        let result;
        try { result = aggregateSse(text, modelId); }
        catch (err) { return sendError(res, err.status || 502, err.message || '聚合响应失败'); }
        log(`chat ${modelId} (non-stream) -> 200 (${Date.now() - started}ms)`);
        return sendJson(res, 200, result);
      }
      try {
        const json = JSON.parse(text);
        log(`chat ${modelId} (non-stream) -> 200 (${Date.now() - started}ms)`);
        return sendJson(res, 200, json);
      } catch {
        return sendError(res, 502, '上游返回了无法解析的响应');
      }
    }

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    if (!upstream.body) { res.end(); return; }
    const reader = upstream.body.getReader();
    const onClose = () => { if (!res.writableEnded) reader.cancel().catch(() => {}); };
    res.on('close', onClose);
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (res.writableEnded) break;
        if (!res.write(Buffer.from(value))) {
          await new Promise(resolve => res.once('drain', resolve));
        }
      }
    } catch (err) {
      if (!ac.signal.aborted) log(`chat ${modelId} stream interrupted: ${String(err)}`);
    } finally {
      res.off('close', onClose);
      if (!res.writableEnded) res.end();
    }
    log(`chat ${modelId} (stream) -> 200 (${Date.now() - started}ms)`);
  } catch (err) {
    if (ac.signal.aborted) return;
    const status = err.status || (err.name === 'TimeoutError' ? 504 : 502);
    log(`chat ${requestedModel || '?'} failed: ${err.message}`);
    if (!res.headersSent) {
      sendError(res, status, err.message || '转发请求失败', status >= 500 ? 'upstream_error' : 'invalid_request_error');
    } else if (!res.writableEnded) {
      res.end();
    }
  }
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    if (req.method === 'GET' && url.pathname === '/health') {
      let selected = null;
      let authError = null;
      try {
        const info = listAccounts();
        selected = info.accounts.find(a => a.selected) || info.accounts[0] || null;
        if (!selected?.hasCredential) authError = 'no WorkBuddy credential';
      } catch (err) { authError = String(err.message || err); }
      return sendJson(res, 200, {
        ok: true,
        name: RELAY_NAME,
        version: '1.0.0',
        auth: selected?.hasCredential ? 'ready' : 'unavailable',
        error: authError || undefined,
        account: selected ? { uid: selected.uid, label: selected.label } : undefined,
        port: PORT,
        models: Object.keys(KNOWN_MODELS),
      });
    }
    if (req.method === 'POST' && url.pathname === '/shutdown') {
      if (!checkAuth(req)) return sendError(res, 401, 'Invalid API key');
      sendJson(res, 200, { ok: true });
      setTimeout(() => process.exit(0), 100).unref();
      return;
    }
    if (!url.pathname.startsWith('/v1/')) {
      return sendError(res, 404, 'Not Found', 'invalid_request_error', 'not_found');
    }
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Headers': 'Authorization, Content-Type, X-API-Key',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      });
      return res.end();
    }
    if (!checkAuth(req)) {
      return sendError(res, 401, 'Invalid API key', 'invalid_request_error', 'invalid_api_key');
    }
    if (req.method === 'GET' && (url.pathname === '/v1/models' || url.pathname === '/v1/models/')) {
      return sendJson(res, 200, modelCatalog());
    }
    if (req.method === 'POST' && (url.pathname === '/v1/chat/completions' || url.pathname === '/v1/chat/completions/')) {
      return await handleChat(req, res);
    }
    return sendError(res, 404, 'Not Found', 'invalid_request_error', 'not_found');
  } catch (err) {
    log('unhandled error:', String(err));
    if (!res.headersSent) sendError(res, 500, 'Internal Server Error');
    else if (!res.writableEnded) res.end();
  }
});

server.on('clientError', (err, socket) => {
  try { socket.end('HTTP/1.1 400 Bad Request\r\n\r\n'); } catch {}
});

server.listen(PORT, '127.0.0.1', () => {
  log(`listening on http://127.0.0.1:${PORT} -> ${UPSTREAM}`);
  try {
    const cred = getCredential();
    log(`account ${cred.uid} (${cred.label}), token expires ${new Date(cred.expiresAtMs).toISOString()}`);
  } catch (err) {
    log('WARNING credential not ready:', String(err.message || err));
  }
});

server.on('error', (err) => {
  log('server error:', String(err));
  process.exitCode = 1;
});
