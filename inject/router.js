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
  // Prefer the per-request turn metadata; session_id is a broader session scope and may
  // legitimately differ (e.g. forked/child threads that still belong to the parent chat).
  const explicit = [metadata.thread_id, metadata.threadId, h['x-codex-thread-id']]
    .filter(value => value != null && value !== '');
  const candidates = explicit.length ? explicit : [h.session_id ?? h['session-id']];
  let thread = '';
  for (const value of candidates) {
    // A draft may have been persisted since the last renderer tick.
    const id = canonicalThreadId(value) || (clientThreadId(value) && identities?.lookup(value, true));
    if (!id || (thread && id !== thread)) return { threadId: '' };
    thread = id;
  }
  return { threadId: thread, turnId: metadata.turn_id || metadata.turnId };
}

function extractThreadId(headers, identities) {
  return extractRequest(headers, identities).threadId;
}

function resolveRoute(store, headers, request, identities, resolveOwner) {
  const { threadId: sourceId, turnId } = extractRequest(headers, identities);
  const threadId = sourceId && resolveOwner ? resolveOwner(sourceId, turnId) : sourceId;
  if (!threadId && request?.requiresThread !== false) {
    throw Object.assign(new Error('无法确认请求所属对话，已停止转发，请重新打开对话后重试'), { status: 409 });
  }
  const binding = threadId && store.getBinding(threadId);
  const providerId = binding || store.defaultProviderId || ORIGINAL_ID;
  const provider = store.getProvider(providerId);
  if (!provider) throw Object.assign(new Error('绑定的供应商不可用，请重新选择'), { status: 502 });
  if (threadId && !binding) store.bindThread(threadId, providerId);
  return { sourceId, threadId, turnId, providerId, provider };
}

module.exports = { canonicalThreadId, decodeTurnMetadata, extractThreadId, resolveRoute };
