'use strict';

const { isPlainObject } = require('./util');
const { ORIGINAL_ID } = require('./provider-store');

function canonicalThreadId(value) {
  if (typeof value !== 'string') return '';
  const s = value.trim().toLowerCase();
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
    h['session_id'],
    h['x-codex-thread-id'],
  ];
  for (const c of candidates) {
    const id = canonicalThreadId(typeof c === 'string' ? c : '');
    if (id) return id;
  }
  return '';
}

function resolveRoute(store, headers) {
  const threadId = extractThreadId(headers);
  let providerId = threadId ? store.getBinding(threadId) : '';
  let provider = providerId ? store.getProvider(providerId) : null;
  if (!provider) {
    providerId = store.defaultProviderId || ORIGINAL_ID;
    provider = store.getProvider(providerId) || store.getProvider(ORIGINAL_ID);
  }
  if (!provider) throw Object.assign(new Error('没有可用的上游供应商'), { status: 502 });
  return { threadId, providerId, provider };
}

module.exports = { canonicalThreadId, decodeTurnMetadata, extractThreadId, resolveRoute };
