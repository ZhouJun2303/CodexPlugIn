'use strict';

const http = require('http');
const https = require('https');
const crypto = require('crypto');
const { StringDecoder } = require('string_decoder');
const { log, isPlainObject } = require('./util');

const HOP_BY_HOP = new Set([
  'host', 'connection', 'keep-alive', 'proxy-connection', 'proxy-authorization',
  'te', 'trailer', 'transfer-encoding', 'upgrade',
]);

const DSML_BAR = '[｜|]{1,4}';
const DSML_CALLS_RE = new RegExp(`<${DSML_BAR}\\s*DSML\\s*${DSML_BAR}\\s*calls>([\\s\\S]*?)<\\/${DSML_BAR}\\s*DSML\\s*${DSML_BAR}\\s*calls>`, 'gi');
const DSML_INVOKE_RE = new RegExp(`<${DSML_BAR}\\s*DSML\\s*${DSML_BAR}\\s*invoke\\s+([^>]*)>([\\s\\S]*?)<\\/${DSML_BAR}\\s*DSML\\s*${DSML_BAR}\\s*invoke>`, 'gi');
const DSML_PARAM_RE = new RegExp(`<${DSML_BAR}\\s*DSML\\s*${DSML_BAR}\\s*parameter\\s+([^>]*)>([\\s\\S]*?)<\\/${DSML_BAR}\\s*DSML\\s*${DSML_BAR}\\s*parameter>`, 'gi');
const DSML_TAG_RE = new RegExp(`<\\/?${DSML_BAR}\\s*DSML\\s*${DSML_BAR}[^>]*>`, 'gi');

function parseAttrs(text) {
  const out = {};
  const re = /([A-Za-z_][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let m;
  while ((m = re.exec(text))) out[m[1]] = m[2] !== undefined ? m[2] : m[3];
  return out;
}

// DeepSeek sometimes leaks its DSML tool-call markup as plain assistant text
// instead of letting the relay translate it into Responses tool-call items.
function parseDsmlMessage(text) {
  if (typeof text !== 'string' || !/DSML/i.test(text)) return { text, calls: [] };
  const calls = [];
  DSML_INVOKE_RE.lastIndex = 0;
  let m;
  while ((m = DSML_INVOKE_RE.exec(text))) {
    const attrs = parseAttrs(m[1]);
    if (!attrs.name) continue;
    const params = [];
    DSML_PARAM_RE.lastIndex = 0;
    let pm;
    while ((pm = DSML_PARAM_RE.exec(m[2]))) {
      const pa = parseAttrs(pm[1]);
      if (!pa.name) continue;
      const raw = pm[2];
      let value;
      if (pa.string === 'true') value = raw;
      else {
        try { value = JSON.parse(raw.trim()); } catch (_) { value = raw; }
      }
      params.push({ name: pa.name, value });
    }
    calls.push({ name: attrs.name, params });
  }
  let clean = text.replace(DSML_INVOKE_RE, '').replace(DSML_CALLS_RE, '').replace(DSML_TAG_RE, '');
  clean = clean.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  return { text: clean, calls };
}

function dsmlCallToTool(call, tools) {
  const def = tools instanceof Map ? tools.get(call.name) : null;
  const onlyInput = call.params.length === 1 && call.params[0].name === 'input' &&
    typeof call.params[0].value === 'string';
  if ((def && def.type === 'custom') || (!def && onlyInput)) {
    const inputParam = call.params.find((p) => p.name === 'input');
    let input = '';
    if (inputParam) input = typeof inputParam.value === 'string' ? inputParam.value : JSON.stringify(inputParam.value);
    else if (call.params.length) input = JSON.stringify(Object.fromEntries(call.params.map((p) => [p.name, p.value])));
    return { kind: 'custom', name: call.name, input };
  }
  const args = {};
  for (const p of call.params) args[p.name] = p.value;
  return { kind: 'function', name: call.name, arguments: JSON.stringify(args) };
}

function cleanMessageItem(item, text) {
  return {
    type: 'message', id: item.id, status: 'completed', role: item.role || 'assistant',
    phase: item.phase || 'final_answer',
    content: [{ type: 'output_text', annotations: [], logprobs: [], text }],
  };
}

function buildMessageEvents(id, outputIndex, text) {
  return [
    { type: 'response.output_item.added', data: { type: 'response.output_item.added', output_index: outputIndex,
      item: { type: 'message', id, status: 'in_progress', content: [], phase: 'final_answer', role: 'assistant' } } },
    { type: 'response.content_part.added', data: { type: 'response.content_part.added', content_index: 0, item_id: id,
      output_index: outputIndex, part: { type: 'output_text', annotations: [], logprobs: [], text: '' } } },
    { type: 'response.output_text.delta', data: { type: 'response.output_text.delta', content_index: 0, delta: text,
      item_id: id, logprobs: [], output_index: outputIndex } },
    { type: 'response.output_text.done', data: { type: 'response.output_text.done', content_index: 0, item_id: id,
      logprobs: [], output_index: outputIndex, text } },
    { type: 'response.content_part.done', data: { type: 'response.content_part.done', content_index: 0, item_id: id,
      output_index: outputIndex, part: { type: 'output_text', annotations: [], logprobs: [], text } } },
    { type: 'response.output_item.done', data: { type: 'response.output_item.done', output_index: outputIndex,
      item: cleanMessageItem({ id, role: 'assistant', phase: 'final_answer' }, text) } },
  ];
}

function buildToolEvents(call, outputIndex) {
  const callId = 'call_' + crypto.randomBytes(16).toString('hex');
  if (call.kind === 'custom') {
    const id = 'ctc_' + crypto.randomBytes(16).toString('hex');
    const added = { call_id: callId, id, input: '', name: call.name, status: 'in_progress', type: 'custom_tool_call' };
    const done = { call_id: callId, id, input: call.input, name: call.name, status: 'completed', type: 'custom_tool_call' };
    return {
      events: [
        { type: 'response.output_item.added', data: { type: 'response.output_item.added', item: added, output_index: outputIndex } },
        { type: 'response.custom_tool_call_input.delta', data: { type: 'response.custom_tool_call_input.delta', delta: call.input,
          item_id: id, output_index: outputIndex } },
        { type: 'response.custom_tool_call_input.done', data: { type: 'response.custom_tool_call_input.done', call_id: callId,
          input: call.input, item_id: id, name: call.name, output_index: outputIndex } },
        { type: 'response.output_item.done', data: { type: 'response.output_item.done', item: done, output_index: outputIndex } },
      ],
      finalItem: done,
    };
  }
  const id = 'fc_' + crypto.randomBytes(16).toString('hex');
  const added = { type: 'function_call', id, call_id: callId, name: call.name, arguments: '', status: 'in_progress' };
  const done = { type: 'function_call', id, call_id: callId, name: call.name, arguments: call.arguments, status: 'completed' };
  return {
    events: [
      { type: 'response.output_item.added', data: { type: 'response.output_item.added', item: added, output_index: outputIndex } },
      { type: 'response.function_call_arguments.delta', data: { type: 'response.function_call_arguments.delta',
        delta: call.arguments, item_id: id, output_index: outputIndex } },
      { type: 'response.function_call_arguments.done', data: { type: 'response.function_call_arguments.done',
        arguments: call.arguments, item_id: id, output_index: outputIndex } },
      { type: 'response.output_item.done', data: { type: 'response.output_item.done', item: done, output_index: outputIndex } },
    ],
    finalItem: done,
  };
}

function encodeSse(type, data) {
  return `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
}

class SseRepair {
  constructor(options) {
    this.tools = options.tools instanceof Map ? options.tools : new Map();
    this.write = options.write;
    this.log = options.log || (() => {});
    this.pending = '';
    this.buffer = [];
    this.lastSeq = 0;
    this.sawDone = false;
    this.repaired = 0;
  }

  feed(text) {
    if (!text) return;
    let data = this.pending + text;
    this.pending = '';
    if (data.endsWith('\r')) { this.pending = '\r'; data = data.slice(0, -1); }
    data = data.replace(/\r\n/g, '\n');
    let idx;
    while ((idx = data.indexOf('\n\n')) >= 0) {
      const block = data.slice(0, idx);
      data = data.slice(idx + 2);
      this.handleBlock(block);
    }
    this.pending += data;
  }

  handleBlock(block) {
    if (!block.trim()) return;
    const lines = block.split('\n');
    let eventName = '';
    const dataLines = [];
    for (const line of lines) {
      if (line.startsWith('event:')) eventName = line.slice(6).trim();
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).replace(/^ /, ''));
    }
    if (!dataLines.length) return;
    const rawData = dataLines.join('\n');
    if (rawData === '[DONE]') { this.sawDone = true; return; }
    let data;
    try { data = JSON.parse(rawData); } catch (_) {
      this.buffer.push({ raw: block });
      return;
    }
    if (!isPlainObject(data)) { this.buffer.push({ raw: block }); return; }
    const type = typeof data.type === 'string' && data.type ? data.type : eventName;
    if (!type) { this.buffer.push({ raw: block }); return; }
    if (this.isLive(type, data)) {
      if (typeof data.sequence_number === 'number' && data.sequence_number > this.lastSeq) {
        this.lastSeq = data.sequence_number;
      }
      this.write(encodeSse(data.type || type, data));
    } else {
      this.buffer.push({ type, data });
    }
  }

  isLive(type, data) {
    if (type === 'response.created' || type === 'response.in_progress' || type === 'response.queued') return true;
    if (type.startsWith('response.reasoning')) return true;
    if ((type === 'response.output_item.added' || type === 'response.output_item.done') &&
        data.item && data.item.type === 'reasoning') return true;
    if ((type === 'response.content_part.added' || type === 'response.content_part.done') &&
        data.part && data.part.type === 'reasoning_text') return true;
    return false;
  }

  finish() {
    if (this.pending.trim()) {
      const rest = this.pending;
      this.pending = '';
      this.handleBlock(rest);
    }
    this.pending = '';
    const events = this.buffer;
    this.buffer = [];
    if (!events.length) {
      if (this.sawDone) this.write('data: [DONE]\n\n');
      return;
    }
    try {
      const out = this.convert(events);
      for (const chunk of out) this.write(chunk);
    } catch (e) {
      this.log('deepseek stream repair failed', e.message);
      for (const ev of events) this.write(ev.raw !== undefined ? ev.raw + '\n\n' :
        encodeSse(ev.type, ev.data));
    }
    if (this.sawDone) this.write('data: [DONE]\n\n');
  }

  convert(events) {
    const messages = new Map();
    for (const ev of events) {
      if (ev.raw !== undefined) continue;
      const d = ev.data;
      if (ev.type === 'response.output_item.added' && d.item && d.item.type === 'message' && d.item.id) {
        messages.set(d.item.id, { id: d.item.id, outputIndex: d.output_index, text: '' });
      } else if (ev.type === 'response.output_text.delta' && d.item_id) {
        if (!messages.has(d.item_id)) messages.set(d.item_id, { id: d.item_id, outputIndex: d.output_index, text: '' });
        messages.get(d.item_id).text += d.delta || '';
      } else if (ev.type === 'response.output_text.done' && d.item_id && typeof d.text === 'string') {
        if (!messages.has(d.item_id)) messages.set(d.item_id, { id: d.item_id, outputIndex: d.output_index, text: '' });
        messages.get(d.item_id).text = d.text;
      }
    }
    const converted = new Map();
    for (const [id, m] of messages) {
      const parsed = parseDsmlMessage(m.text);
      if (parsed.calls.length || parsed.text !== m.text) {
        converted.set(id, { id, outputIndex: m.outputIndex, text: parsed.text,
          calls: parsed.calls.map((c) => dsmlCallToTool(c, this.tools)) });
      }
    }

    const out = [];
    let seq = this.lastSeq;
    const emit = (type, data) => {
      const copy = { ...data, type };
      copy.sequence_number = ++seq;
      out.push(encodeSse(type, copy));
    };
    const replay = (ev) => {
      if (ev.raw !== undefined) { out.push(ev.raw + '\n\n'); return; }
      emit(ev.type, ev.data);
    };

    if (!converted.size) {
      for (const ev of events) replay(ev);
      this.lastSeq = seq;
      return out;
    }

    let nextIndex = 1;
    for (const ev of events) {
      if (ev.raw !== undefined) continue;
      if (typeof ev.data.output_index === 'number') nextIndex = Math.max(nextIndex, ev.data.output_index + 1);
      const output = ev.data.response && Array.isArray(ev.data.response.output) ? ev.data.response.output : null;
      if (output) nextIndex = Math.max(nextIndex, output.length);
    }
    const rebuilt = new Map();
    for (const [id, m] of converted) {
      const list = [];
      if (m.text) list.push(...buildMessageEvents(id, m.outputIndex, m.text));
      let toolIndex = m.text ? nextIndex : m.outputIndex;
      if (!m.text) nextIndex = Math.max(nextIndex, toolIndex);
      m.toolItems = [];
      for (const call of m.calls) {
        const built = buildToolEvents(call, toolIndex);
        m.toolItems.push(built.finalItem);
        list.push(...built.events);
        toolIndex++;
        nextIndex = Math.max(nextIndex, toolIndex);
        this.repaired++;
      }
      rebuilt.set(id, list);
    }

    const inserted = new Set();
    for (const ev of events) {
      if (ev.raw !== undefined) { replay(ev); continue; }
      const d = ev.data;
      const itemId = d.item_id || (d.item && d.item.id);
      if (itemId && converted.has(itemId)) {
        if (!inserted.has(itemId)) {
          inserted.add(itemId);
          for (const item of rebuilt.get(itemId)) emit(item.type, item.data);
        }
        continue;
      }
      if ((ev.type === 'response.completed' || ev.type === 'response.incomplete' || ev.type === 'response.failed') &&
          d.response && Array.isArray(d.response.output)) {
        const response = { ...d.response };
        const output = [];
        for (const item of response.output) {
          if (item && item.type === 'message' && converted.has(item.id)) {
            const m = converted.get(item.id);
            if (m.text) output.push(cleanMessageItem(item, m.text));
            for (const toolItem of m.toolItems || []) output.push(toolItem);
          } else {
            output.push(item);
          }
        }
        response.output = output;
        emit(ev.type, { ...d, response });
        continue;
      }
      emit(ev.type, d);
    }
    this.lastSeq = seq;
    return out;
  }
}

function parseRequestMeta(body) {
  let parsed;
  try { parsed = JSON.parse(body.toString('utf8')); } catch (_) { return null; }
  if (!isPlainObject(parsed)) return null;
  const tools = new Map();
  if (Array.isArray(parsed.tools)) {
    for (const t of parsed.tools) {
      if (isPlainObject(t) && typeof t.name === 'string' && t.name) {
        tools.set(t.name, { type: t.type === 'custom' ? 'custom' : 'function' });
      }
    }
  }
  return { model: typeof parsed.model === 'string' ? parsed.model : '', stream: parsed.stream !== false, tools };
}

function repairJsonResponse(body, tools) {
  let parsed;
  try { parsed = JSON.parse(body.toString('utf8')); } catch (_) { return null; }
  if (!isPlainObject(parsed) || !Array.isArray(parsed.output)) return null;
  const out = [];
  let changed = false;
  let nextIndex = parsed.output.length;
  for (const item of parsed.output) {
    if (isPlainObject(item) && item.type === 'message' && Array.isArray(item.content)) {
      const text = item.content.map((p) => (p && typeof p.text === 'string') ? p.text : '').join('');
      const result = parseDsmlMessage(text);
      if (result.calls.length || result.text !== text) {
        changed = true;
        if (result.text) out.push(cleanMessageItem(item, result.text));
        for (const call of result.calls) {
          const built = buildToolEvents(dsmlCallToTool(call, tools), nextIndex++);
          out.push(built.finalItem);
        }
        continue;
      }
    }
    out.push(item);
  }
  if (!changed) return null;
  parsed.output = out;
  return Buffer.from(JSON.stringify(parsed), 'utf8');
}

// DeepSeek's native Responses endpoint rejects requests carrying tools unless
// every historical assistant step carries non-empty reasoning_text back.
// A step that returned a tool call without reasoning (or came from another
// provider with summary-only reasoning) breaks the next request with 400.
const DS_REASONING_PLACEHOLDER_ID_PREFIX = 'rs_ph_';
const ASSISTANT_CALL_TYPES = new Set([
  'function_call', 'custom_tool_call', 'local_shell_call', 'tool_search_call',
  'web_search_call', 'computer_call', 'image_generation_call',
]);

function inputItemType(item) {
  if (!isPlainObject(item)) return '';
  const type = typeof item.type === 'string' ? item.type.trim() : '';
  if (type) return type;
  if (typeof item.role === 'string' && item.role.trim()) return 'message';
  return '';
}

function reasoningPlaintext(item) {
  if (!Array.isArray(item.content)) return '';
  for (const part of item.content) {
    if (isPlainObject(part) && part.type === 'reasoning_text' &&
        typeof part.text === 'string' && part.text !== '') return part.text;
  }
  return '';
}

function reasoningSummaryText(item) {
  if (!Array.isArray(item.summary)) return '';
  const parts = [];
  for (const part of item.summary) {
    if (isPlainObject(part) && part.type === 'summary_text' &&
        typeof part.text === 'string' && part.text.trim() !== '') parts.push(part.text);
  }
  return parts.join('\n');
}

function ensureReasoningPlaintext(item) {
  if (reasoningPlaintext(item) !== '') return false;
  const summary = reasoningSummaryText(item);
  item.content = [{ type: 'reasoning_text', text: summary || ' ' }];
  if (summary) item.summary = [];
  return true;
}

function buildReasoningPlaceholder(index, item) {
  let key = '';
  if (isPlainObject(item)) {
    if (typeof item.id === 'string' && item.id.trim()) key = item.id.trim();
    else if (typeof item.call_id === 'string' && item.call_id.trim()) key = item.call_id.trim();
  }
  return {
    type: 'reasoning',
    id: DS_REASONING_PLACEHOLDER_ID_PREFIX + (key || String(index)),
    summary: [],
    content: [{ type: 'reasoning_text', text: ' ' }],
  };
}

function normalizeDeepSeekReasoningInput(input) {
  let changed = false;
  const out = [];
  let step = [];
  let stepStart = 0;

  const flushStep = () => {
    if (!step.length) return;
    let hasContent = false;
    let leadingReasoning = false;
    for (let i = 0; i < step.length; i++) {
      const type = inputItemType(step[i]);
      if (type === 'reasoning') {
        if (ensureReasoningPlaintext(step[i])) changed = true;
        if (i === 0 && reasoningPlaintext(step[i]) !== '') leadingReasoning = true;
      } else {
        hasContent = true;
      }
    }
    if (hasContent && !leadingReasoning) {
      out.push(buildReasoningPlaceholder(stepStart, step[0]));
      changed = true;
    }
    for (const item of step) out.push(item);
    step = [];
  };

  for (let index = 0; index < input.length; index++) {
    const item = input[index];
    const type = inputItemType(item);
    let assistantSide = false;
    if (type === 'reasoning') assistantSide = true;
    else if (type === 'message') assistantSide = isPlainObject(item) && String(item.role || '').trim() === 'assistant';
    else assistantSide = ASSISTANT_CALL_TYPES.has(type);
    if (assistantSide) {
      if (!step.length) stepStart = index;
      step.push(item);
    } else {
      flushStep();
      out.push(item);
    }
  }
  flushStep();
  return { input: out, changed };
}

function normalizeDeepSeekReasoningHistory(parsed) {
  if (!Array.isArray(parsed.tools) || !parsed.tools.length) return false;
  if (!Array.isArray(parsed.input)) return false;
  const result = normalizeDeepSeekReasoningInput(parsed.input);
  if (!result.changed) return false;
  parsed.input = result.input;
  return true;
}

function rewriteRequestBody(body, provider, deepseek) {
  let parsed;
  try { parsed = JSON.parse(body.toString('utf8')); } catch (_) { return null; }
  if (!isPlainObject(parsed)) return null;
  let changed = false;
  if (provider.model && parsed.model !== provider.model) {
    parsed.model = provider.model;
    changed = true;
  }
  if (provider.reasoningEffort) {
    const reasoning = isPlainObject(parsed.reasoning) ? { ...parsed.reasoning } : {};
    if (reasoning.effort !== provider.reasoningEffort) {
      reasoning.effort = provider.reasoningEffort;
      parsed.reasoning = reasoning;
      changed = true;
    }
  }
  if (deepseek && normalizeDeepSeekReasoningHistory(parsed)) changed = true;
  return changed ? Buffer.from(JSON.stringify(parsed), 'utf8') : null;
}

function sendJson(res, status, payload) {
  if (res.headersSent) { try { res.end(); } catch (_) { /* ignore */ } return; }
  const body = Buffer.from(JSON.stringify(payload));
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': body.length,
  });
  res.end(body);
}

function createGateway(options) {
  const port = options.port;
  const token = options.token;
  const resolveRoute = options.resolveRoute;
  const prefix = '/' + token;
  let server = null;
  let listening = false;
  const inFlight = new Map();

  function handle(req, res) {
    const started = Date.now();
    let parsed;
    try { parsed = new URL(req.url, 'http://127.0.0.1'); } catch (_) {
      sendJson(res, 400, { error: { message: 'bad request url', type: 'codex_plugin_error' } });
      return;
    }
    if (parsed.pathname !== prefix && !parsed.pathname.startsWith(prefix + '/')) {
      sendJson(res, 404, { error: { message: 'not found', type: 'codex_plugin_error' } });
      return;
    }
    const suffix = parsed.pathname.slice(prefix.length) || '/';
    // WebSocket preflights have no conversation and must not hit the default
    // upstream. Codex retries over the HTTP/SSE transport configured here.
    if (req.method === 'GET' && /^\/(?:v1\/)?responses\/?$/.test(suffix)) {
      sendJson(res, 426, { error: { message: 'Use HTTP POST for Responses', type: 'codex_plugin_error' } });
      return;
    }
    const requiresThread = !['GET', 'HEAD', 'OPTIONS'].includes(req.method);
    let route;
    try { route = resolveRoute(req.headers, { requiresThread }); } catch (e) {
      log('gateway route rejected', req.method, e.status || 400);
      sendJson(res, e.status || 400, { error: { message: e.message, type: 'codex_plugin_error' } });
      return;
    }
    const { provider, threadId, providerId } = route;
    let upstream;
    try { upstream = new URL(provider.baseUrl); } catch (_) {
      sendJson(res, 502, { error: { message: `供应商 ${provider.name} 的服务地址无效`, type: 'codex_plugin_error' } });
      return;
    }
    if (upstream.protocol !== 'http:' && upstream.protocol !== 'https:') {
      sendJson(res, 502, { error: { message: `供应商 ${provider.name} 的服务地址必须是 http/https`, type: 'codex_plugin_error' } });
      return;
    }
    if (provider.kind === 'api_key' && !provider.key) {
      sendJson(res, 502, { error: { message: `供应商 ${provider.name} 缺少 API Key`, type: 'codex_plugin_error' } });
      return;
    }
    const basePath = upstream.pathname.replace(/\/+$/, '');
    const fullPath = basePath + (suffix.startsWith('/') ? suffix : '/' + suffix);

    const queryParts = [];
    if (provider.query) {
      for (const [k, v] of Object.entries(provider.query)) queryParts.push([k, v]);
    }
    for (const [k, v] of parsed.searchParams.entries()) queryParts.push([k, v]);
    const query = queryParts.length
      ? '?' + queryParts.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&')
      : '';

    const headers = {};
    for (const [k, v] of Object.entries(req.headers)) {
      if (HOP_BY_HOP.has(k.toLowerCase()) || v === undefined) continue;
      headers[k.toLowerCase()] = v;
    }
    if (provider.kind === 'api_key') {
      headers['authorization'] = `Bearer ${provider.key}`;
      delete headers['chatgpt-account-id'];
      delete headers.cookie;
      delete headers['x-api-key'];
    }
    if (provider.headers) {
      for (const [k, v] of Object.entries(provider.headers)) {
        const name = k.toLowerCase();
        if (HOP_BY_HOP.has(name) || ['authorization', 'cookie', 'chatgpt-account-id', 'content-length'].includes(name)) continue;
        headers[name] = v;
      }
    }
    headers['host'] = upstream.host;

    const lib = upstream.protocol === 'http:' ? http : https;
    let upstreamReq = null;
    let requestMeta = null;
    let repairMode = /deepseek/i.test([provider.name, provider.model].filter(Boolean).join(' '));
    const attachStreamError = () => {
      upstreamReq.on('error', (err) => {
        log(`gateway upstream error thread=${threadId || '-'} provider=${providerId} host=${upstream.host}: ${err.message}`);
        if (!res.headersSent) {
          sendJson(res, 502, { error: { message: `上游请求失败（${provider.name}）：${err.message}`, type: 'codex_plugin_error' } });
        } else {
          try { res.destroy(); } catch (_) { /* ignore */ }
        }
      });
    };
    const openUpstream = () => {
      try {
        upstreamReq = lib.request({
          protocol: upstream.protocol,
          hostname: upstream.hostname.replace(/^\[|\]$/g, ''),
          port: upstream.port || (upstream.protocol === 'http:' ? 80 : 443),
          path: fullPath + query,
          method: req.method,
          headers,
        });
      } catch (err) {
        // Node validates headers synchronously, before an error listener exists.
        log('gateway invalid upstream options', providerId, err.code || '');
        sendJson(res, 502, { error: { message: `供应商 ${provider.name} 的地址或请求头无效`, type: 'codex_plugin_error' } });
        return false;
      }
      upstreamReq.on('response', (upstreamRes) => {
        const outHeaders = {};
        for (const [k, v] of Object.entries(upstreamRes.headers)) {
          if (HOP_BY_HOP.has(k.toLowerCase()) || v === undefined) continue;
          outHeaders[k] = v;
        }
        const statusCode = upstreamRes.statusCode || 502;
        const contentType = String(outHeaders['content-type'] || '').toLowerCase();
        const isSse = contentType.includes('text/event-stream');
        const isJson = contentType.includes('application/json');
        const canRepair = repairMode && statusCode === 200 && !outHeaders['content-encoding'];
        const startHeaders = () => {
          try {
            res.writeHead(statusCode, outHeaders);
          } catch (_) {
            upstreamRes.destroy();
            sendJson(res, 502, { error: { message: '上游响应头无效', type: 'codex_plugin_error' } });
            return false;
          }
          res.flushHeaders();
          if (res.socket) {
            try { res.socket.setNoDelay(true); } catch (_) { /* ignore */ }
          }
          return true;
        };
        if (canRepair && isSse) {
          delete outHeaders['content-length'];
          if (!startHeaders()) return;
          const repair = new SseRepair({
            tools: requestMeta && requestMeta.tools ? requestMeta.tools : new Map(),
            write: (chunk) => {
              if (res.destroyed) return;
              try { res.write(chunk); } catch (_) { /* ignore */ }
            },
            log: (...args) => log('gateway deepseek repair', ...args),
          });
          const decoder = new StringDecoder('utf8');
          upstreamRes.on('data', (chunk) => repair.feed(decoder.write(chunk)));
          upstreamRes.on('end', () => {
            try { repair.feed(decoder.end()); } catch (_) { /* ignore */ }
            repair.finish();
            if (repair.repaired) {
              log(`gateway deepseek tool-call repair thread=${threadId || '-'} provider=${providerId} calls=${repair.repaired}`);
            }
            try { res.end(); } catch (_) { /* ignore */ }
            log(`gateway ${req.method} ${suffix} thread=${threadId || '-'} provider=${providerId} status=${statusCode} ${Date.now() - started}ms`);
          });
          upstreamRes.on('error', (err) => {
            log(`gateway response error thread=${threadId || '-'} provider=${providerId}: ${err.message}`);
            try { res.destroy(err); } catch (_) { /* ignore */ }
          });
          return;
        }
        if (canRepair && isJson && !isSse) {
          const chunks = [];
          upstreamRes.on('data', (chunk) => chunks.push(chunk));
          upstreamRes.on('end', () => {
            let body = Buffer.concat(chunks);
            try {
              const fixed = repairJsonResponse(body,
                requestMeta && requestMeta.tools ? requestMeta.tools : new Map());
              if (fixed) {
                body = fixed;
                log(`gateway deepseek tool-call repair thread=${threadId || '-'} provider=${providerId} json`);
              }
            } catch (e) {
              log('gateway deepseek json repair failed', e.message);
            }
            outHeaders['content-length'] = String(body.length);
            if (!startHeaders()) return;
            try { res.end(body); } catch (_) { /* ignore */ }
            log(`gateway ${req.method} ${suffix} thread=${threadId || '-'} provider=${providerId} status=${statusCode} ${Date.now() - started}ms`);
          });
          upstreamRes.on('error', (err) => {
            log(`gateway response error thread=${threadId || '-'} provider=${providerId}: ${err.message}`);
            try { res.destroy(err); } catch (_) { /* ignore */ }
          });
          return;
        }
        if (!startHeaders()) return;
        upstreamRes.on('data', (chunk) => {
          // Write explicitly so every SSE frame goes out immediately.
          if (!res.write(chunk)) upstreamRes.pause();
        });
        res.on('drain', () => upstreamRes.resume());
        upstreamRes.on('end', () => {
          try { res.end(); } catch (_) { /* ignore */ }
          log(`gateway ${req.method} ${suffix} thread=${threadId || '-'} provider=${providerId} status=${statusCode} ${Date.now() - started}ms`);
        });
        upstreamRes.on('error', (err) => {
          log(`gateway response error thread=${threadId || '-'} provider=${providerId}: ${err.message}`);
          try { res.destroy(err); } catch (_) { /* ignore */ }
        });
      });
      attachStreamError();
      return true;
    };
    const hasOverrides = !!(provider.model || provider.reasoningEffort);
    const rewriteBody = (hasOverrides || repairMode) && !headers['content-encoding'] &&
      !['GET', 'HEAD', 'OPTIONS'].includes(req.method);
    if (threadId) {
      inFlight.set(threadId, (inFlight.get(threadId) || 0) + 1);
      res.once('close', () => {
        const remaining = inFlight.get(threadId) - 1;
        if (remaining > 0) inFlight.set(threadId, remaining);
        else inFlight.delete(threadId);
      });
    }
    req.on('aborted', () => { if (upstreamReq) { try { upstreamReq.destroy(); } catch (_) { /* ignore */ } } });
    res.on('close', () => {
      if (!res.writableEnded && upstreamReq) { try { upstreamReq.destroy(); } catch (_) { /* ignore */ } }
    });
    log(`gateway >> ${req.method} ${suffix} thread=${threadId || '-'} provider=${providerId} upstream=${upstream.protocol}//${upstream.host}${fullPath}`);
    if (rewriteBody) {
      const chunks = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => {
        if (res.destroyed) return;
        const original = Buffer.concat(chunks);
        requestMeta = parseRequestMeta(original);
        if (requestMeta && /deepseek/i.test([provider.name, provider.model, requestMeta.model].filter(Boolean).join(' '))) {
          repairMode = true;
        }
        const rewritten = rewriteRequestBody(original, provider, repairMode);
        const body = rewritten || original;
        if (rewritten) headers['content-length'] = String(rewritten.length);
        if (!openUpstream()) return;
        upstreamReq.end(body);
      });
      req.on('error', () => { if (upstreamReq) { try { upstreamReq.destroy(); } catch (_) { /* ignore */ } } });
      return;
    }
    if (!openUpstream()) return;
    req.pipe(upstreamReq);
  }

  function start() {
    return new Promise((resolve) => {
      if (server && listening) { resolve({ ok: true, port: server.address().port }); return; }
      server = http.createServer(handle);
      server.on('clientError', (err, socket) => { try { socket.end('HTTP/1.1 400 Bad Request\r\n\r\n'); } catch (_) { /* ignore */ } });
      let settled = false;
      const done = (value) => { if (!settled) { settled = true; resolve(value); } };
      server.once('error', (err) => {
        log('gateway listen error', err.code || '', err.message);
        done({ ok: false, port, error: err.code === 'EADDRINUSE' ? `端口 ${port} 已被本机其他程序占用` : err.message });
      });
      server.listen(port, '127.0.0.1', () => {
        listening = true;
        log(`gateway listening 127.0.0.1:${server.address().port}`);
        done({ ok: true, port: server.address().port });
      });
    });
  }

  function stop() {
    return new Promise((resolve) => {
      if (!server || !listening) { resolve(); return; }
      listening = false;
      try {
        server.close(() => resolve());
        if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      } catch (_) { resolve(); }
    });
  }

  return { start, stop, activeThreads: () => [...inFlight.keys()], get listening() { return listening; } };
}

module.exports = { createGateway };
