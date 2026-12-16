'use strict';

const { isPlainObject } = require('./util');
const { ORIGINAL_ID } = require('./provider-store');

function canonicalThreadId(value) {
  if (typeof value !== 'string') return '';
  const s = value.trim().toLowerCase().replace(/^(?:codex:thread:)?local:(?:[^:\s]+:)?/, '');
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(s)) return '';
  return s;
}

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

function extractThreadId(headers) {
  const h = {};
  for (const [k, v] of Object.entries(headers || {})) h[String(k).toLowerCase()] = v;
  const metadata = decodeTurnMetadata(h['x-codex-turn-metadata']);
  // Prefer the per-request turn metadata; session_id is a broader session scope and may
  // legitimately differ (e.g. forked/child threads that still belong to the parent chat).
  const candidates = [
    metadata.thread_id,
    metadata.threadId,
    h['x-codex-thread-id'],
    h['session_id'],
  ];
  for (const c of candidates) {
    const id = canonicalThreadId(typeof c === 'string' ? c : '');
    if (id) return id;
  }
  return '';
}

function resolveRoute(store, headers) {
  const threadId = extractThreadId(headers);
  const binding = threadId && store.getBinding(threadId);
  const providerId = binding || store.defaultProviderId || ORIGINAL_ID;
  const provider = store.getProvider(providerId);
  if (!provider) throw Object.assign(new Error('绑定的供应商不可用，请重新选择'), { status: 502 });
  if (threadId && !binding) store.bindThread(threadId, providerId);
  return { threadId, providerId, provider };
}

module.exports = { canonicalThreadId, decodeTurnMetadata, extractThreadId, resolveRoute };
