'use strict';

const http = require('http');
const https = require('https');
const crypto = require('crypto');
const { performance } = require('perf_hooks');
const { StringDecoder } = require('string_decoder');
const { log, isPlainObject } = require('./util');
const reasoningPolicy = require('./reasoning');

const HOP_BY_HOP = new Set([
  'host', 'connection', 'keep-alive', 'proxy-connection', 'proxy-authorization',
  'te', 'trailer', 'transfer-encoding', 'upgrade',
]);

const MAX_REQUEST_BODY_BYTES = 32 * 1024 * 1024;
const MAX_JSON_REPAIR_BYTES = 8 * 1024 * 1024;
const MAX_SSE_PENDING_CHARS = 4 * 1024 * 1024;
const MAX_MESSAGE_TEXT_CHARS = 4 * 1024 * 1024;
const MAX_TOTAL_TEXT_CHARS = 16 * 1024 * 1024;
const MAX_SSE_MESSAGES = 512;
const MAX_PRELUDE_EVENTS = 64;
const MAX_OUTPUT_INDEX = 2048;
const MAX_OBSERVER_LINE_CHARS = 1024 * 1024;
const MAX_OBSERVER_EVENT_CHARS = 1024 * 1024;

const DSML_BAR = '[｜|]{1,4}';
const DSML_CALLS_RE = new RegExp(`<${DSML_BAR}\\s*DSML\\s*${DSML_BAR}\\s*calls>([\\s\\S]*?)<\\/${DSML_BAR}\\s*DSML\\s*${DSML_BAR}\\s*calls>`, 'gi');
const DSML_OPEN_RE = new RegExp(`<${DSML_BAR}\\s*DSML\\s*${DSML_BAR}\\s*calls>`, 'i');
const DSML_INVOKE_RE = new RegExp(`<${DSML_BAR}\\s*DSML\\s*${DSML_BAR}\\s*invoke\\s+([^>]*)>([\\s\\S]*?)<\\/${DSML_BAR}\\s*DSML\\s*${DSML_BAR}\\s*invoke>`, 'gi');
const DSML_PARAM_RE = new RegExp(`<${DSML_BAR}\\s*DSML\\s*${DSML_BAR}\\s*parameter\\s+([^>]*)>([\\s\\S]*?)<\\/${DSML_BAR}\\s*DSML\\s*${DSML_BAR}\\s*parameter>`, 'gi');

function parseAttrs(text) {
  const out = {};
  const re = /([A-Za-z_][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let m;
  while ((m = re.exec(text))) out[m[1]] = m[2] !== undefined ? m[2] : m[3];
  return out;
}

function isInsideMarkdownFence(text, index) {
  let marker = '';
  let width = 0;
  for (const line of text.slice(0, index).split(/\r?\n/)) {
    const match = /^\s{0,3}(`{3,}|~{3,})/.exec(line);
    if (!match) continue;
    const current = match[1][0];
    if (!marker) {
      marker = current;
      width = match[1].length;
    } else if (current === marker && match[1].length >= width) {
      marker = '';
      width = 0;
    }
  }
  return !!marker;
}

// Codex exposes the shell only as tools.exec_command() inside the custom tool
// exec. DeepSeek often emits that shell as its own DSML invoke. Rewrite it
// when this request declares exactly one custom exec tool. An explicit
// exec_command declaration still wins, and an ambiguous exec is left as text.
function resolveDsmlCall(name, tools) {
  if (!(tools instanceof Map) || !name) return null;
  const direct = tools.get(name);
  if (direct) return { def: direct };
  if (direct === null || name !== 'exec_command') return null;
  const exec = tools.get('exec');
  if (!exec || exec.type !== 'custom') return null;
  return { def: exec, wrapExecCommand: true };
}

function execCommandScript(params) {
  const args = {};
  let cmd = '';
  for (const p of params) {
    args[p.name] = p.value;
    if (p.name === 'cmd' && typeof p.value === 'string') cmd = p.value;
  }
  if (!cmd.trim()) return null;
  return `const r = await tools.exec_command(${JSON.stringify(args)});\ntext(r.output);`;
}

function parseDsmlCalls(inner, tools) {
  if (!(tools instanceof Map) || !tools.size) return null;
  const calls = [];
  DSML_INVOKE_RE.lastIndex = 0;
  let m;
  let invokeEnd = 0;
  while ((m = DSML_INVOKE_RE.exec(inner))) {
    if (inner.slice(invokeEnd, m.index).trim()) return null;
    const attrs = parseAttrs(m[1]);
    const resolved = resolveDsmlCall(attrs.name, tools);
    if (!resolved) return null;
    const params = [];
    DSML_PARAM_RE.lastIndex = 0;
    let pm;
    let paramEnd = 0;
    while ((pm = DSML_PARAM_RE.exec(m[2]))) {
      if (m[2].slice(paramEnd, pm.index).trim()) return null;
      const pa = parseAttrs(pm[1]);
      if (!pa.name) return null;
      const raw = pm[2];
      let value;
      if (pa.string === 'true') value = raw;
      else {
        try { value = JSON.parse(raw.trim()); } catch (_) { value = raw; }
      }
      params.push({ name: pa.name, value });
      paramEnd = DSML_PARAM_RE.lastIndex;
    }
    if (m[2].slice(paramEnd).trim()) return null;
    if (resolved.wrapExecCommand && !execCommandScript(params)) return null;
    calls.push({ name: attrs.name, params, resolved });
    invokeEnd = DSML_INVOKE_RE.lastIndex;
  }
  if (!calls.length || inner.slice(invokeEnd).trim()) return null;
  return calls;
}

// DeepSeek sometimes leaks a final DSML protocol block as assistant text.
// Convert only a complete terminal block outside Markdown fences, and only
// when every invoked tool was declared in this request. exec_command is the
// one nested shell call rewritten onto the declared exec tool.
function parseTerminalDsmlMessage(text, tools) {
  if (typeof text !== 'string' || !/DSML/i.test(text)) return null;
  DSML_CALLS_RE.lastIndex = 0;
  let match;
  let current;
  while ((current = DSML_CALLS_RE.exec(text))) {
    if (!text.slice(DSML_CALLS_RE.lastIndex).trim()) match = current;
  }
  if (!match || isInsideMarkdownFence(text, match.index)) return null;
  const calls = parseDsmlCalls(match[1], tools);
  if (!calls) return null;
  const rawText = text.slice(0, match.index);
  return { text: rawText.trimEnd(), rawText, calls };
}

function dsmlCallToTool(call, tools) {
  const resolved = call.resolved || resolveDsmlCall(call.name, tools);
  const def = resolved && resolved.def;
  if (!def) return null;
  if (resolved.wrapExecCommand) {
    const input = execCommandScript(call.params);
    if (!input) return null;
    return { kind: 'custom', name: def.name, namespace: def.namespace, input };
  }
  if (def.type === 'custom') {
    const inputParam = call.params.find((p) => p.name === 'input');
    let input = '';
    if (inputParam) input = typeof inputParam.value === 'string' ? inputParam.value : JSON.stringify(inputParam.value);
    else if (call.params.length) input = JSON.stringify(Object.fromEntries(call.params.map((p) => [p.name, p.value])));
    return { kind: 'custom', name: def.name, namespace: def.namespace, input };
  }
  const args = {};
  for (const p of call.params) args[p.name] = p.value;
  return { kind: 'function', name: def.name, namespace: def.namespace, arguments: JSON.stringify(args) };
}

function rewriteMessageItem(item, text) {
  const content = [];
  let replaced = false;
  for (const part of Array.isArray(item && item.content) ? item.content : []) {
    if (part && part.type === 'output_text') {
      if (!replaced) content.push({ ...part, text });
      replaced = true;
    } else {
      content.push(part);
    }
  }
  if (!replaced) content.unshift({ type: 'output_text', annotations: [], logprobs: [], text });
  return { ...item, type: 'message', status: 'completed', role: item.role || 'assistant',
    phase: 'commentary', content };
}

function buildToolEvents(call, outputIndex) {
  const callId = 'call_' + crypto.randomBytes(16).toString('hex');
  const target = { name: call.name, namespace: call.namespace };
  if (call.kind === 'custom') {
    const id = 'ctc_' + crypto.randomBytes(16).toString('hex');
    const added = { call_id: callId, id, input: '', ...target, status: 'in_progress', type: 'custom_tool_call' };
    const done = { ...added, input: call.input, status: 'completed' };
    return {
      events: [
        { type: 'response.output_item.added', data: { type: 'response.output_item.added', item: added, output_index: outputIndex } },
        { type: 'response.custom_tool_call_input.delta', data: { type: 'response.custom_tool_call_input.delta', delta: call.input,
          item_id: id, output_index: outputIndex } },
        { type: 'response.custom_tool_call_input.done', data: { type: 'response.custom_tool_call_input.done', call_id: callId,
          input: call.input, item_id: id, ...target, output_index: outputIndex } },
        { type: 'response.output_item.done', data: { type: 'response.output_item.done', item: done, output_index: outputIndex } },
      ],
      finalItem: done,
    };
  }
  const id = 'fc_' + crypto.randomBytes(16).toString('hex');
  const added = { type: 'function_call', id, call_id: callId, ...target, arguments: '', status: 'in_progress' };
  const done = { ...added, arguments: call.arguments, status: 'completed' };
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
    this.messages = new Map();
    this.sequence = -1;
    this.maxOutputIndex = -1;
    this.sawDone = false;
    this.repaired = 0;
    this.totalText = 0;
    this.disabled = false;
  }

  _degrade(text) {
    this._flushAbandoned();
    const buffered = this.pending + (text || '');
    this.pending = '';
    this.disabled = true;
    this.messages.clear();
    if (buffered) this.write(buffered);
  }

  _flushAbandoned() {
    for (const state of this.messages.values()) {
      if (state.finalized || state.truncated) continue;
      const remaining = state.fullText.slice(state.emittedLength);
      if (remaining) this.emitText(state, state.lastDelta || {}, remaining);
      this.flushPrelude(state);
      state.pendingText = '';
      state.fullText = '';
      state.prelude = [];
      state.truncated = true;
    }
    this.totalText = 0;
  }

  feed(text) {
    if (!text) return;
    if (this.disabled) { this.write(text); return; }
    if (this.pending.length + text.length > MAX_SSE_PENDING_CHARS) {
      this._degrade(text);
      return;
    }
    let data = this.pending + text;
    this.pending = '';
    const trailingCR = data.endsWith('\r');
    if (trailingCR) data = data.slice(0, -1);
    data = data.replace(/\r\n/g, '\n');
    let idx;
    while ((idx = data.indexOf('\n\n')) >= 0) {
      const block = data.slice(0, idx);
      data = data.slice(idx + 2);
      this.handleBlock(block);
    }
    if (this.disabled) { if (data) this.write(data); return; }
    this.pending = data + (trailingCR ? '\r' : '');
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
    if (!dataLines.length) { this.write(block + '\n\n'); return; }
    const rawData = dataLines.join('\n');
    if (rawData === '[DONE]') { this.sawDone = true; return; }
    let data;
    try { data = JSON.parse(rawData); } catch (_) {
      this.write(block + '\n\n');
      return;
    }
    if (!isPlainObject(data)) { this.write(block + '\n\n'); return; }
    const type = typeof data.type === 'string' && data.type ? data.type : eventName;
    if (!type) { this.write(block + '\n\n'); return; }
    this.handleEvent(type, data);
  }

  emit(type, data) {
    this.write(encodeSse(type, { ...data, type, sequence_number: ++this.sequence }));
  }

  stateFor(id, data) {
    if (!id) return null;
    let state = this.messages.get(id);
    if (!state) {
      if (this.messages.size >= MAX_SSE_MESSAGES) return null;
      state = { id, outputIndex: data && data.output_index, fullText: '', pendingText: '',
        emittedLength: 0, prelude: [], preludeEmitted: false, suspicious: false,
        finalized: false, conversion: null, toolsEmitted: false, lastDelta: null, truncated: false };
      this.messages.set(id, state);
    }
    if (typeof data?.output_index === 'number' && Number.isFinite(data.output_index)) {
      state.outputIndex = Math.max(0, Math.min(MAX_OUTPUT_INDEX, Math.floor(data.output_index)));
    }
    return state;
  }

  flushPrelude(state) {
    if (!state || state.preludeEmitted) return;
    state.preludeEmitted = true;
    for (const event of state.prelude) this.emit(event.type, event.data);
    state.prelude = [];
  }

  emitText(state, template, text) {
    if (!text) return;
    this.flushPrelude(state);
    const event = { ...template, item_id: state.id, output_index: state.outputIndex, delta: text };
    delete event.text;
    delete event.part;
    delete event.item;
    this.emit('response.output_text.delta', event);
    state.emittedLength += text.length;
  }

  handleTextDelta(data) {
    const state = this.stateFor(data.item_id, data);
    if (!state) { this.emit('response.output_text.delta', data); return; }
    const delta = typeof data.delta === 'string' ? data.delta : '';
    state.lastDelta = data;
    if (state.truncated || this.totalText > MAX_TOTAL_TEXT_CHARS) {
      if (this.totalText > MAX_TOTAL_TEXT_CHARS) this._abandonAllText();
      this.emitText(state, data, delta);
      return;
    }
    state.fullText += delta;
    state.pendingText += delta;
    this.totalText += delta.length;
    if (state.fullText.length > MAX_MESSAGE_TEXT_CHARS || this.totalText > MAX_TOTAL_TEXT_CHARS) {
      this._abandonAllText();
      return;
    }
    if (state.suspicious) return;

    while (state.pendingText) {
      const match = DSML_OPEN_RE.exec(state.pendingText);
      if (match) {
        const absolute = state.fullText.length - state.pendingText.length + match.index;
        if (isInsideMarkdownFence(state.fullText, absolute)) {
          const end = match.index + match[0].length;
          this.emitText(state, data, state.pendingText.slice(0, end));
          state.pendingText = state.pendingText.slice(end);
          continue;
        }
        let start = match.index;
        while (start > 0 && /\s/.test(state.pendingText[start - 1])) start--;
        this.emitText(state, data, state.pendingText.slice(0, start));
        state.pendingText = state.pendingText.slice(start);
        state.suspicious = true;
        return;
      }

      const lastOpen = state.pendingText.lastIndexOf('<');
      if (lastOpen < 0) {
        this.emitText(state, data, state.pendingText);
        state.pendingText = '';
        return;
      }
      const suffix = state.pendingText.slice(lastOpen);
      if (suffix.length > 128 || !couldBeginDsml(suffix)) {
        this.emitText(state, data, state.pendingText);
        state.pendingText = '';
        return;
      }
      this.emitText(state, data, state.pendingText.slice(0, lastOpen));
      state.pendingText = suffix;
      return;
    }
  }

  _abandonAllText() {
    for (const state of this.messages.values()) {
      if (state.finalized || state.truncated) continue;
      if (state.pendingText) {
        this.emitText(state, state.lastDelta || {}, state.pendingText);
        state.pendingText = '';
      }
      state.fullText = '';
      state.truncated = true;
      state.prelude = [];
      state.preludeEmitted = true;
    }
    this.totalText = 0;
  }

  finalizeState(state, text, template) {
    if (!state || state.finalized) return state && state.conversion;
    if (state.truncated) {
      state.pendingText = '';
      state.finalized = true;
      return null;
    }
    if (typeof text === 'string' && text) state.fullText = text;
    const parsed = parseTerminalDsmlMessage(state.fullText, this.tools);
    if (parsed) {
      const parsedText = parsed.text.length >= state.emittedLength ? parsed.text : parsed.rawText;
      const calls = parsed.calls.map((call) => dsmlCallToTool(call, this.tools));
      if (parsedText.length >= state.emittedLength && calls.every(Boolean)) {
        state.conversion = { text: parsedText, calls };
      }
    }
    const finalText = state.conversion ? state.conversion.text : state.fullText;
    const remaining = finalText.slice(state.emittedLength);
    this.emitText(state, template || state.lastDelta || {}, remaining);
    if (!state.conversion) this.flushPrelude(state);
    state.pendingText = '';
    state.finalized = true;
    return state.conversion;
  }

  emitConvertedTools(output) {
    for (const state of this.messages.values()) {
      if (!state.conversion || state.toolsEmitted) continue;
      state.toolsEmitted = true;
      for (const call of state.conversion.calls) {
        const built = buildToolEvents(call, output.length);
        for (const event of built.events) this.emit(event.type, event.data);
        output.push(built.finalItem);
        this.repaired++;
      }
    }
  }

  handleTerminal(type, data) {
    const response = isPlainObject(data.response) ? { ...data.response } : null;
    if (type !== 'response.completed') {
      // Never synthesize a tool call from a failed or incomplete turn.
      this.messages.clear();
      this.emit(type, data);
      return;
    }
    const output = [];
    const hasOutput = Array.isArray(response?.output);
    for (const item of hasOutput ? response.output : []) {
      if (!item || item.type !== 'message' || !item.id) { output.push(item); continue; }
      const state = this.stateFor(item.id, {});
      const text = Array.isArray(item.content)
        ? item.content.map((part) => part && typeof part.text === 'string' ? part.text : '').join('')
        : '';
      const conversion = this.finalizeState(state, text, {});
      if (!conversion) output.push(item);
      else if (conversion.text) output.push(rewriteMessageItem(item, conversion.text));
    }
    // Codex stops reading at response.completed. Some relays omit the list
    // or send an empty list, leaving only the previously streamed deltas.
    for (const state of this.messages.values()) this.finalizeState(state, undefined, {});
    this.emitConvertedTools(hasOutput ? output : Array(this.maxOutputIndex + 1));
    this.emit(type, hasOutput ? { ...data, response: { ...response, output } } : data);
  }

  handleEvent(type, data) {
    if (typeof data.output_index === 'number' && Number.isFinite(data.output_index)) {
      this.maxOutputIndex = Math.max(this.maxOutputIndex,
        Math.max(0, Math.min(MAX_OUTPUT_INDEX, Math.floor(data.output_index))));
    }
    if (type === 'response.output_item.added' && data.item?.type === 'message' && data.item.id) {
      const state = this.stateFor(data.item.id, data);
      if (!state) { this.emit(type, data); return; }
      if (state.prelude.length >= MAX_PRELUDE_EVENTS) this.flushPrelude(state);
      state.prelude.push({ type, data });
      return;
    }
    if (type === 'response.content_part.added' && data.part?.type === 'output_text' && data.item_id) {
      const state = this.stateFor(data.item_id, data);
      if (!state) { this.emit(type, data); return; }
      if (state.preludeEmitted || state.prelude.length >= MAX_PRELUDE_EVENTS) this.emit(type, data);
      else state.prelude.push({ type, data });
      return;
    }
    if (type === 'response.output_text.delta') { this.handleTextDelta(data); return; }
    if (type === 'response.output_text.done' && data.item_id) {
      const state = this.stateFor(data.item_id, data);
      const conversion = this.finalizeState(state, typeof data.text === 'string' ? data.text : undefined, data);
      if (!conversion || conversion.text) this.emit(type, conversion ? { ...data, text: conversion.text } : data);
      return;
    }
    if (type === 'response.content_part.done' && data.part?.type === 'output_text' && data.item_id) {
      const state = this.stateFor(data.item_id, data);
      const conversion = this.finalizeState(state, typeof data.part.text === 'string' ? data.part.text : undefined, data);
      if (!conversion || conversion.text) this.emit(type, conversion
        ? { ...data, part: { ...data.part, text: conversion.text } } : data);
      return;
    }
    if (type === 'response.output_item.done' && data.item?.type === 'message' && data.item.id) {
      const state = this.stateFor(data.item.id, data);
      const text = Array.isArray(data.item.content)
        ? data.item.content.map((part) => part && typeof part.text === 'string' ? part.text : '').join('')
        : undefined;
      const conversion = this.finalizeState(state, text, data);
      if (!conversion || conversion.text) this.emit(type, conversion
        ? { ...data, item: rewriteMessageItem(data.item, conversion.text) } : data);
      return;
    }
    if (type === 'response.completed' || type === 'response.incomplete' || type === 'response.failed') {
      this.handleTerminal(type, data);
      return;
    }
    this.emit(type, data);
  }

  finish() {
    if (this.disabled) {
      this.pending = '';
      this.messages.clear();
      return;
    }
    if (this.pending.trim()) {
      const rest = this.pending;
      this.pending = '';
      this.handleBlock(rest);
    }
    this.pending = '';
    try {
      for (const state of this.messages.values()) this.finalizeState(state, undefined, {});
      const fallback = Array(this.maxOutputIndex + 1);
      this.emitConvertedTools(fallback);
    } catch (e) {
      this.log('deepseek stream repair failed', e.message);
    }
    this.messages.clear();
    this.totalText = 0;
    if (this.sawDone) this.write('data: [DONE]\n\n');
  }

  dispose() {
    this.pending = '';
    this.disabled = true;
    this.messages.clear();
    this.totalText = 0;
  }
}

function couldBeginDsml(text) {
  if (!text || text[0] !== '<') return false;
  let index = 1;
  let bars = 0;
  while (index < text.length && bars < 4 && (text[index] === '｜' || text[index] === '|')) { index++; bars++; }
  if (index === text.length) return true;
  if (!bars) return false;
  while (index < text.length && /\s/.test(text[index])) index++;
  if (index === text.length) return true;
  for (const word of ['DSML', '', 'calls']) {
    if (word) {
      for (let i = 0; i < word.length; i++, index++) {
        if (index === text.length) return true;
        if (text[index].toLowerCase() !== word[i].toLowerCase()) return false;
      }
      while (index < text.length && /\s/.test(text[index])) index++;
      if (index === text.length) return true;
    } else {
      bars = 0;
      while (index < text.length && bars < 4 && (text[index] === '｜' || text[index] === '|')) { index++; bars++; }
      if (index === text.length) return true;
      if (!bars) return false;
      while (index < text.length && /\s/.test(text[index])) index++;
      if (index === text.length) return true;
    }
  }
  return text[index] === '>' && index + 1 === text.length;
}

function additionalToolLists(parsed) {
  return Array.isArray(parsed.input) ? parsed.input
    .filter(item => item?.type === 'additional_tools' && item.role === 'developer' && Array.isArray(item.tools))
    .map(item => item.tools) : [];
}

function declaredTools(parsed) {
  const tools = new Map();
  if (parsed.tool_choice === 'none') return tools;
  // Codex declares functions.exec as a custom tool inside a namespace.
  // DeepSeek may emit only "exec". Never guess between two namespaces.
  function register(key, def) {
    const prior = tools.get(key);
    if (!tools.has(key)) tools.set(key, def);
    else if (prior && (prior.namespace !== def.namespace || prior.type !== def.type || prior.name !== def.name)) {
      tools.set(key, null);
    }
  }
  function collect(list, namespace) {
    if (!Array.isArray(list)) return;
    for (const t of list) {
      if (!isPlainObject(t) || typeof t.name !== 'string' || !t.name) continue;
      if (t.type === 'namespace' && !namespace) {
        collect(t.tools, t.name);
      } else if (t.type === 'custom' || t.type === 'function') {
        const def = { type: t.type, name: t.name, namespace };
        register(t.name, def);
        if (namespace) register(namespace + '.' + t.name, def);
      }
    }
  }
  collect(parsed.tools);
  for (const list of additionalToolLists(parsed)) collect(list);
  return tools;
}

function requestProfile(parsed) {
  const reasoningEffort = isPlainObject(parsed.reasoning) && typeof parsed.reasoning.effort === 'string'
    ? parsed.reasoning.effort : '';
  return { model: typeof parsed.model === 'string' ? parsed.model : '', reasoningEffort };
}

function repairJsonResponse(body, tools) {
  let parsed;
  try { parsed = JSON.parse(body.toString('utf8')); } catch (_) { return null; }
  if (!isPlainObject(parsed) || !Array.isArray(parsed.output) ||
      (parsed.status && parsed.status !== 'completed')) return null;
  const out = [];
  let changed = false;
  let nextIndex = parsed.output.length;
  for (const item of parsed.output) {
    if (isPlainObject(item) && item.type === 'message' && Array.isArray(item.content)) {
      const text = item.content.map((p) => (p && typeof p.text === 'string') ? p.text : '').join('');
      const result = parseTerminalDsmlMessage(text, tools);
      if (result) {
        changed = true;
        if (result.text) out.push(rewriteMessageItem(item, result.text));
        for (const call of result.calls) {
          const converted = dsmlCallToTool(call, tools);
          if (!converted) continue;
          const built = buildToolEvents(converted, nextIndex++);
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
  if (!(Array.isArray(parsed.tools) && parsed.tools.length) && !additionalToolLists(parsed).some(list => list.length)) return false;
  if (!Array.isArray(parsed.input)) return false;
  const result = normalizeDeepSeekReasoningInput(parsed.input);
  if (!result.changed) return false;
  parsed.input = result.input;
  return true;
}

function rewriteRequestBody(parsed, provider, deepseek, effectiveEffort) {
  let changed = false;
  if (provider.model && parsed.model !== provider.model) {
    parsed.model = provider.model;
    changed = true;
  }
  const effort = effectiveEffort !== undefined ? effectiveEffort : provider.reasoningEffort;
  if (effort) {
    const reasoning = isPlainObject(parsed.reasoning) ? { ...parsed.reasoning } : {};
    if (reasoning.effort !== effort) {
      reasoning.effort = effort;
      parsed.reasoning = reasoning;
      changed = true;
    }
  }
  if (deepseek && normalizeDeepSeekReasoningHistory(parsed)) changed = true;
  return changed ? Buffer.from(JSON.stringify(parsed), 'utf8') : null;
}

function outputTokensFrom(value) {
  if (!isPlainObject(value)) return null;
  const usage = value.response?.usage ?? value.usage;
  const tokens = usage?.output_tokens ?? usage?.completion_tokens;
  return Number.isFinite(tokens) && tokens >= 0 ? tokens : null;
}

// Streaming responses normally report usage only in response.completed. Count
// streamed text with a small, dependency-free estimate so the HUD can sample
// immediately; the authoritative usage replaces it when the request ends.
function estimatedOutputTokens(text) {
  if (typeof text !== 'string' || !text) return 0;
  let tokens = 0, ascii = 0;
  const flush = () => {
    if (ascii > 0) { tokens += Math.ceil(ascii / 4); ascii = 0; }
  };
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c >= 0xD800 && c <= 0xDBFF) {
      if (++i < text.length) {
        const low = text.charCodeAt(i);
        if (low < 0xDC00 || low > 0xDFFF) i--;
      }
      flush();
      tokens += 1;
    } else if (c >= 0x2E80) {
      flush();
      tokens += 1;
    } else if (c === 32 || c === 9 || c === 10 || c === 13) {
      flush();
    } else if ((c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95) {
      ascii++;
    } else {
      flush();
      tokens += 1;
    }
  }
  flush();
  return tokens;
}

const CONTENT_DELTAS = new Set([
  'response.output_text.delta', 'response.refusal.delta',
  'response.reasoning_text.delta', 'response.reasoning_summary_text.delta',
  'response.function_call_arguments.delta', 'response.custom_tool_call_input.delta',
]);

class ResponseUsageObserver {
  constructor(isSse, onFirstToken, onProgress) {
    this.isSse = isSse;
    this.onFirstToken = onFirstToken;
    this.onProgress = onProgress;
    this.estimated = 0;
    this.tokens = null;
    this.size = 0;
    this.chunks = [];
    this.pending = '';
    this.data = [];
    this.dataChars = 0;
    this.droppingEvent = false;
    this.skippingLine = false;
    this.eventName = '';
    this.terminal = false;
    this.failed = false;
    this.decoder = isSse ? new StringDecoder('utf8') : null;
  }

  _event() {
    const eventName = this.eventName;
    this.eventName = '';
    this.droppingEvent = false;
    this.dataChars = 0;
    if (!this.data.length || this.terminal) { this.data = []; return; }
    const text = this.data.join('\n');
    this.data = [];
    if (!text || text === '[DONE]') return;
    // Usage normally arrives only at completion. Parse content deltas for
    // first-token timing and provisional samples; keep the fast path for other
    // events so metadata/progress events are not JSON-parsed needlessly.
    const isDelta = eventName.endsWith('.delta') || text.includes('.delta"');
    if (!text.includes('"usage"') && !(isDelta && (this.onFirstToken || this.onProgress))) return;
    let data;
    try { data = JSON.parse(text); } catch (_) { return; }
    const type = data?.type || eventName;
    if (CONTENT_DELTAS.has(type) && typeof data?.delta === 'string' && data.delta.length) {
      if (this.onFirstToken) {
        this.onFirstToken();
        this.onFirstToken = null;
      }
      this.estimated += estimatedOutputTokens(data.delta);
      if (this.onProgress && this.estimated > 0) this.onProgress(this.estimated);
    }
    const terminal = type === 'response.completed' || type === 'response.incomplete' ||
      type === 'response.failed';
    // response.created may contain a placeholder usage object. It is not a
    // completed sample and must not replace an authoritative terminal usage.
    if (terminal) {
      this.failed = type === 'response.failed';
      this.tokens = outputTokensFrom(data);
      this.terminal = this.tokens !== null && !this.failed;
    }
  }

  _text(text, final) {
    if (this.skippingLine) {
      const nl = text.indexOf('\n');
      if (nl < 0) return;
      text = text.slice(nl + 1);
      this.skippingLine = false;
    }
    this.pending += text;
    let newline;
    while ((newline = this.pending.indexOf('\n')) >= 0) {
      let line = this.pending.slice(0, newline);
      this.pending = this.pending.slice(newline + 1);
      if (line.endsWith('\r')) line = line.slice(0, -1);
      if (!line) this._event();
      else if (this.droppingEvent) { /* ignore oversized event payload */ }
      else if (line.startsWith('event:')) this.eventName = line.slice(6).trim().slice(0, 256);
      else if (line.startsWith('data:')) {
        const value = line.slice(5).replace(/^ /, '');
        if (this.dataChars + value.length > MAX_OBSERVER_EVENT_CHARS) {
          this.data = [];
          this.dataChars = 0;
          this.droppingEvent = true;
        } else {
          this.data.push(value);
          this.dataChars += value.length;
        }
      }
    }
    if (this.pending.length > MAX_OBSERVER_LINE_CHARS) {
      this.pending = '';
      this.skippingLine = true;
    }
    if (final) {
      if (this.pending.startsWith('data:') && !this.droppingEvent) {
        const value = this.pending.slice(5).replace(/^ /, '');
        if (this.dataChars + value.length <= MAX_OBSERVER_EVENT_CHARS) this.data.push(value);
      }
      this.pending = '';
      this.skippingLine = false;
      this._event();
    }
  }

  feed(chunk) {
    if (this.isSse) {
      this._text(this.decoder.write(chunk), false);
      return;
    }
    if (this.size <= MAX_JSON_REPAIR_BYTES) {
      this.size += chunk.length;
      if (this.size <= MAX_JSON_REPAIR_BYTES) this.chunks.push(chunk);
      else { this.chunks = []; this.size = MAX_JSON_REPAIR_BYTES + 1; }
    }
  }

  finish() {
    if (this.isSse) this._text(this.decoder.end(), true);
    else if (this.chunks.length) {
      try { this.tokens = outputTokensFrom(JSON.parse(Buffer.concat(this.chunks).toString('utf8'))); } catch (_) { /* ignore */ }
    }
    this.chunks = [];
    this.pending = '';
    this.data = [];
    this.decoder = null;
    return this.tokens;
  }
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
  const resolveEffort = typeof options.resolveEffort === 'function' ? options.resolveEffort : null;
  const onRequestStart = typeof options.onRequestStart === 'function' ? options.onRequestStart : null;
  const onFirstToken = typeof options.onFirstToken === 'function' ? options.onFirstToken : null;
  const onRequestMetric = typeof options.onRequestMetric === 'function' ? options.onRequestMetric : null;
  const onRequestProgress = typeof options.onRequestProgress === 'function' ? options.onRequestProgress : null;
  let requestSequence = 0;
  const prefix = '/' + token;
  let server = null;
  let listening = false;
  const inFlight = new Set();

  // Background reviews still hold the provider busy during a pending switch.
  function activeThreads({ visibleOnly = false } = {}) {
    const ids = new Set();
    for (const request of inFlight) {
      if (!visibleOnly || !request.background) ids.add(request.threadId);
    }
    return [...ids];
  }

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
    const { threadId, providerId, turnId } = route;
    // Never use dormant overrides for request rewriting, metrics or repair detection.
    const provider = route.provider.followCodex === false ? route.provider :
      { ...route.provider, model: '', reasoningEffort: '' };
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
    let requestTools = new Map();
    let routedModel = provider.model || '';
    let routedEffort = provider.reasoningEffort || '';
    let repairMode = reasoningPolicy.isDeepSeekProvider(provider);
    let reviewRequest = !!route.review;
    let inFlightEntry = null;
    const notify = (callback, value) => {
      if (!callback) return;
      try { callback(value); } catch (e) { log('gateway observer error', e.message); }
    };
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
      const requestId = ++requestSequence;
      const upstreamStarted = Date.now();
      const startClock = performance.now();
      try {
        if (repairMode) headers['accept-encoding'] = 'identity';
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
      const measure = isModelRequest && threadId && !route.background && !reviewRequest;
      if (measure) {
        notify(onRequestStart, { threadId, turnId, providerId, requestId, started: upstreamStarted,
          codexModel: requestMeta?.model.slice(0, 200) || '',
          codexEffort: requestMeta?.reasoningEffort.slice(0, 200) || '',
          model: routedModel || requestMeta?.model || '',
          reasoningEffort: routedEffort || requestMeta?.reasoningEffort || '',
          deepseek: repairMode });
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
        let firstTokenReported = false;
        const firstToken = isSse && onFirstToken ? () => {
          firstTokenReported = true;
          notify(onFirstToken, {
            threadId, requestId, firstTokenMs: Math.round(performance.now() - startClock),
          });
        } : null;
        const trackProgress = !!(isSse && measure && statusCode === 200 && onRequestProgress && onRequestMetric);
        let lastProgressAt = 0;
        let reportedProgress = false;
        let metricSettled = false;
        const progress = trackProgress ? (tokens) => {
          const nowClock = performance.now();
          if (reportedProgress && nowClock - lastProgressAt < 250) return;
          lastProgressAt = nowClock;
          reportedProgress = true;
          const elapsedMs = Math.max(1, nowClock - startClock);
          notify(onRequestProgress, { threadId, turnId, providerId, requestId, started: upstreamStarted,
            ended: Math.max(Date.now(), upstreamStarted), elapsedMs, tokens, provisional: true });
        } : null;
        const clearProgress = () => {
          if (metricSettled) return;
          metricSettled = true;
          if (!reportedProgress && !firstTokenReported) return;
          reportedProgress = false;
          firstTokenReported = false;
          notify(onRequestProgress, { threadId, turnId, providerId, requestId, cancelled: true });
        };
        let usage = measure && statusCode === 200 && (isSse || isJson) && (onRequestMetric || firstToken || progress)
          ? new ResponseUsageObserver(isSse, firstToken, progress) : null;
        const reportMetric = () => {
          if (!usage) return;
          const failed = usage.failed;
          const outputTokens = usage.finish();
          usage = null;
          if (failed || outputTokens === null) { clearProgress(); return; }
          metricSettled = true;
          reportedProgress = false;
          notify(onRequestMetric, { threadId, turnId, providerId, requestId, started: upstreamStarted,
            ended: Math.max(Date.now(), upstreamStarted), elapsedMs: Math.max(1, performance.now() - startClock), outputTokens });
        };
        const dropMetric = () => {
          usage = null;
          clearProgress();
        };
        res.once('close', () => { if (!res.writableEnded) dropMetric(); });
        const observe = (chunk) => {
          if (!usage) return;
          usage.feed(chunk);
          // Codex can close the connection as soon as we forward response.completed,
          // so the upstream HTTP 'end' event is not guaranteed to arrive.
          if (usage.terminal) reportMetric();
        };
        const canRepair = repairMode && statusCode === 200 && (!outHeaders['content-encoding'] ||
          outHeaders['content-encoding'] === 'identity');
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
            tools: requestTools,
            write: (chunk) => {
              if (res.destroyed) return;
              try { if (!res.write(chunk)) upstreamRes.pause(); } catch (_) { /* ignore */ }
            },
            log: (...args) => log('gateway deepseek repair', ...args),
          });
          const decoder = new StringDecoder('utf8');
          res.on('drain', () => upstreamRes.resume());
          res.once('close', () => repair.dispose());
          upstreamRes.on('data', (chunk) => { observe(chunk); repair.feed(decoder.write(chunk)); });
          upstreamRes.on('end', () => {
            reportMetric();
            try { repair.feed(decoder.end()); } catch (_) { /* ignore */ }
            repair.finish();
            if (repair.repaired) {
              log(`gateway deepseek tool-call repair thread=${threadId || '-'} provider=${providerId} calls=${repair.repaired}`);
            }
            try { res.end(); } catch (_) { /* ignore */ }
            log(`gateway ${req.method} ${suffix} thread=${threadId || '-'} provider=${providerId} status=${statusCode} ${Date.now() - started}ms`);
          });
          upstreamRes.on('error', (err) => {
            dropMetric();
            log(`gateway response error thread=${threadId || '-'} provider=${providerId}: ${err.message}`);
            try { res.destroy(err); } catch (_) { /* ignore */ }
          });
          return;
        }
        if (canRepair && isJson && !isSse) {
          const chunks = [];
          let size = 0;
          let streaming = false;
          res.on('drain', () => { if (streaming) upstreamRes.resume(); });
          res.once('close', () => { chunks.length = 0; });
          upstreamRes.on('data', (chunk) => {
            observe(chunk);
            if (streaming) {
              if (!res.write(chunk)) upstreamRes.pause();
              return;
            }
            if (size + chunk.length > MAX_JSON_REPAIR_BYTES) {
              streaming = true;
              const buffered = chunks.concat([chunk]);
              chunks.length = 0;
              if (!startHeaders()) return;
              for (const item of buffered) {
                if (res.destroyed) break;
                if (!res.write(item)) upstreamRes.pause();
              }
              return;
            }
            size += chunk.length;
            chunks.push(chunk);
          });
          upstreamRes.on('end', () => {
            reportMetric();
            if (!streaming) {
              let body = Buffer.concat(chunks);
              chunks.length = 0;
              try {
                const fixed = repairJsonResponse(body, requestTools);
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
            } else {
              try { res.end(); } catch (_) { /* ignore */ }
            }
            log(`gateway ${req.method} ${suffix} thread=${threadId || '-'} provider=${providerId} status=${statusCode} ${Date.now() - started}ms`);
          });
          upstreamRes.on('error', (err) => {
            chunks.length = 0;
            dropMetric();
            log(`gateway response error thread=${threadId || '-'} provider=${providerId}: ${err.message}`);
            try { res.destroy(err); } catch (_) { /* ignore */ }
          });
          return;
        }
        if (!startHeaders()) return;
        upstreamRes.on('data', (chunk) => {
          observe(chunk);
          // Write explicitly so every SSE frame goes out immediately.
          if (!res.write(chunk)) upstreamRes.pause();
        });
        res.on('drain', () => upstreamRes.resume());
        upstreamRes.on('end', () => {
          reportMetric();
          try { res.end(); } catch (_) { /* ignore */ }
          log(`gateway ${req.method} ${suffix} thread=${threadId || '-'} provider=${providerId} status=${statusCode} ${Date.now() - started}ms`);
        });
        upstreamRes.on('error', (err) => {
          dropMetric();
          log(`gateway response error thread=${threadId || '-'} provider=${providerId}: ${err.message}`);
          try { res.destroy(err); } catch (_) { /* ignore */ }
        });
      });
      attachStreamError();
      return true;
    };
    const hasOverrides = !!(provider.model || provider.reasoningEffort);
    const isModelRequest = req.method === 'POST' && /^\/(?:v1\/)?responses\/?$/.test(suffix);
    const mayContainModel = isModelRequest &&
      String(headers['content-type'] || '').toLowerCase().includes('application/json');
    const rewriteBody = (hasOverrides || repairMode || mayContainModel) && !headers['content-encoding'] &&
      !['GET', 'HEAD', 'OPTIONS'].includes(req.method);
    if (threadId) {
      const entry = { threadId, background: route.background || reviewRequest || !isModelRequest };
      inFlightEntry = entry;
      inFlight.add(entry);
      res.once('close', () => inFlight.delete(entry));
    }
    req.on('aborted', () => { if (upstreamReq) { try { upstreamReq.destroy(); } catch (_) { /* ignore */ } } });
    res.on('close', () => {
      if (!res.writableEnded && upstreamReq) { try { upstreamReq.destroy(); } catch (_) { /* ignore */ } }
    });
    log(`gateway >> ${req.method} ${suffix} thread=${threadId || '-'} provider=${providerId} upstream=${upstream.protocol}//${upstream.host}${fullPath}`);
    if (rewriteBody) {
      const chunks = [];
      let size = 0;
      let tooLarge = false;
      let ended = false;
      const clearBody = () => { chunks.length = 0; size = 0; };
      res.once('close', () => { if (!ended) clearBody(); });
      req.on('data', (chunk) => {
        if (tooLarge) return;
        if (size + chunk.length > MAX_REQUEST_BODY_BYTES) {
          tooLarge = true;
          clearBody();
          return;
        }
        size += chunk.length;
        chunks.push(chunk);
      });
      req.on('end', () => {
        ended = true;
        if (res.destroyed) { clearBody(); return; }
        if (tooLarge) {
          sendJson(res, 413, { error: { message: '请求体超过网关处理上限', type: 'codex_plugin_error' } });
          return;
        }
        const original = Buffer.concat(chunks);
        clearBody();
        let parsed, rewritten;
        try { parsed = JSON.parse(original.toString('utf8')); } catch (_) { /* forward unmodified */ }
        if (isPlainObject(parsed)) {
          requestMeta = requestProfile(parsed);
          if (!requestMeta.model && route.metadata?.model) requestMeta.model = route.metadata.model;
          if (!requestMeta.reasoningEffort && route.metadata?.reasoningEffort) {
            requestMeta.reasoningEffort = route.metadata.reasoningEffort;
          }
          const effectiveModel = provider.model || requestMeta.model;
          repairMode = reasoningPolicy.isDeepSeekProvider(provider, effectiveModel);
          const review = reasoningPolicy.isReviewRequest(route, headers, parsed);
          reviewRequest = review;
          if (review && inFlightEntry) inFlightEntry.background = true;
          let effectiveEffort = provider.reasoningEffort || requestMeta.reasoningEffort || '';
          if (repairMode) {
            let manual = '';
            if (resolveEffort) {
              try {
                manual = resolveEffort({ threadId, isNewThread: !!route.newBinding, providerId,
                  requestMeta, review, route });
              } catch (e) {
                log('gateway reasoning resolver failed', e.message);
              }
            }
            effectiveEffort = reasoningPolicy.chooseDeepSeekEffort({
              requested: requestMeta.reasoningEffort,
              model: effectiveModel,
              manual,
              review,
              fallback: provider.reasoningEffort,
            });
          }
          if (repairMode) requestTools = declaredTools(parsed);
          routedModel = effectiveModel;
          routedEffort = effectiveEffort;
          rewritten = rewriteRequestBody(parsed, provider, repairMode, effectiveEffort);
        }
        const body = rewritten || original;
        if (rewritten) headers['content-length'] = String(rewritten.length);
        if (!openUpstream()) return;
        upstreamReq.end(body);
      });
      req.on('error', () => { clearBody(); if (upstreamReq) { try { upstreamReq.destroy(); } catch (_) { /* ignore */ } } });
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

  return { start, stop, activeThreads, get listening() { return listening; } };
}

module.exports = { createGateway, estimatedOutputTokens };
