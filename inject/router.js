'use strict';

const { isPlainObject } = require('./util');
const { ORIGINAL_ID } = require('./provider-store');
const { canonicalThreadId, clientThreadId } = require('./thread-identity');

function decodeTurnMetadata(raw) {
  if (raw === undefined || raw === null || raw === '') return {};
  const text = Array.isArray(raw) ? raw[0] : String(raw);
  const trimmed = text.trim();
  try {
    const v = JSON.parse(trimmed);
    if (isPlainObject(v)) return v;
  } catch (_) { /* not plain JSON */ }
  try {
    const v = JSON.parse(Buffer.from(trimmed, 'base64').toString('utf8'));
    if (isPlainObject(v)) return v;
  } catch (_) { /* not base64 JSON */ }
  return {};
}

function extractRequest(headers, identities) {
  const h = {};
  for (const [k, v] of Object.entries(headers || {})) h[String(k).toLowerCase()] = v;
  const metadata = decodeTurnMetadata(h['x-codex-turn-metadata']);
  const subagentKind = String(metadata.subagent_kind || metadata.subagentKind || '').trim().toLowerCase();
  const threadSource = String(metadata.thread_source || metadata.threadSource || '').trim().toLowerCase();
  const requestKind = String(metadata.request_kind || metadata.requestKind || '').trim().toLowerCase();
  const subagentHeader = String(h['x-openai-subagent'] || '').trim().toLowerCase();
  const review = requestKind === 'review' || subagentKind === 'review' ||
    ['review', 'guardian', 'guardian_review'].includes(subagentKind) ||
    ['review', 'code_review', 'guardian_review'].includes(threadSource) ||
    ['review', 'guardian', 'guardian_review'].includes(subagentHeader);
  const info = {
    metadata: {
      subagentKind, threadSource, requestKind,
      model: String(metadata.model || '').trim().slice(0, 200),
      reasoningEffort: String(metadata.reasoning_effort || metadata.reasoningEffort || '').trim().slice(0, 40),
    },
    review,
  };
  // Prefer the per-request turn metadata; session_id is a broader session scope and may
  // legitimately differ (e.g. forked/child threads that still belong to the parent chat).
  const explicit = [metadata.thread_id, metadata.threadId, h['x-codex-thread-id']]
    .filter(value => value != null && value !== '');
  const candidates = explicit.length ? explicit : [h.session_id ?? h['session-id']];
  let thread = '';
  for (const value of candidates) {
    // A draft may have been persisted since the last renderer tick.
    const id = canonicalThreadId(value) || (clientThreadId(value) && identities?.lookup(value, true));
    if (!id || (thread && id !== thread)) return { threadId: '', ...info };
    thread = id;
  }
  return { threadId: thread, turnId: metadata.turn_id || metadata.turnId, ...info };
}

function extractThreadId(headers, identities) {
  return extractRequest(headers, identities).threadId;
}

function resolveRoute(store, headers, request, identities, resolveOwner) {
  const { threadId: sourceId, turnId, metadata, review } = extractRequest(headers, identities);
  const threadId = sourceId && resolveOwner ? resolveOwner(sourceId, turnId) : sourceId;
  if (!threadId && request?.requiresThread !== false) {
    throw Object.assign(new Error('无法确认请求所属对话，已停止转发，请重新打开对话后重试'), { status: 409 });
  }
  const binding = threadId && store.getBinding(threadId);
  const providerId = binding || store.defaultProviderId || ORIGINAL_ID;
  const provider = store.getProvider(providerId);
  if (!provider) throw Object.assign(new Error('绑定的供应商不可用，请重新选择'), { status: 502 });
  const newBinding = !!threadId && !binding;
  if (threadId && !binding) {
    const defaultEffort = store.settings && store.settings.deepseekEffort;
    store.bindThread(threadId, providerId, '', defaultEffort && defaultEffort !== 'auto' ? defaultEffort : '');
  }
  return { sourceId, threadId, turnId, providerId, provider, metadata, review, newBinding };
}

module.exports = { canonicalThreadId, decodeTurnMetadata, extractThreadId, resolveRoute };
