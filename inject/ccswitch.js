'use strict';

const fs = require('fs');
const path = require('path');
const { isDeepStrictEqual } = require('util');
const util = require('./util');
const { parseCcSwitchProvider } = require('./config-overlay');
const { ORIGINAL_ID } = require('./provider-store');

function defaultDbPath() {
  return path.join(util.HOME, '.cc-switch', 'cc-switch.db');
}

function normalizedUrl(baseUrl) {
  try {
    const url = new URL(baseUrl);
    url.pathname = url.pathname.replace(/\/+$/, '');
    return url.href;
  } catch (_) { return ''; }
}

function normalizedHeaders(headers) {
  return Object.fromEntries(Object.entries(headers || {}).map(([k, v]) => [k.toLowerCase(), v]));
}

function normalizedOverrides(provider) {
  return {
    model: typeof provider?.model === 'string' ? provider.model.trim() : '',
    reasoningEffort: typeof provider?.reasoningEffort === 'string' ? provider.reasoningEffort.trim() : '',
  };
}

function sameOverrides(provider, item) {
  const a = normalizedOverrides(provider);
  const b = normalizedOverrides(item);
  return a.model === b.model && a.reasoningEffort === b.reasoningEffort;
}

// Compare the actual request settings in the main process. Never match on
// the hostname, display name or masked key alone.
function sameProvider(provider, item) {
  if (!provider || provider.kind !== 'api_key' || !provider.key || provider.key !== item.key) return false;
  if (provider.wireApi && provider.wireApi !== 'responses') return false;
  const url = normalizedUrl(provider.baseUrl);
  return !!url && url === normalizedUrl(item.baseUrl) &&
    isDeepStrictEqual(normalizedHeaders(provider.headers), normalizedHeaders(item.headers)) &&
    isDeepStrictEqual(provider.query || {}, item.query || {});
}

function preview(store, dbPath) {
  const file = dbPath || defaultDbPath();
  if (!fs.existsSync(file)) return { available: false, error: '未找到 CC Switch 数据库', items: [] };
  let rows;
  try {
    // better-sqlite3 ships inside app.asar (node_modules/better-sqlite3).
    const Database = require('better-sqlite3');
    const db = new Database(file, { readonly: true, fileMustExist: true, timeout: 100 });
    try {
      rows = db.prepare("SELECT id, name, settings_config FROM providers WHERE app_type='codex' ORDER BY COALESCE(sort_index,999999), created_at").all();
    } finally {
      try { db.close(); } catch (_) { /* ignore */ }
    }
  } catch (e) {
    util.log('ccswitch read failed', e.message);
    return { available: false, error: `读取 CC Switch 数据库失败：${e.message}`, items: [] };
  }
  return previewRows(store, rows);
}

function previewRows(store, rows) {
  const providers = store.allProviders();
  const items = [];
  for (const row of rows) {
    let parsed;
    try { parsed = parseCcSwitchProvider(String(row.settings_config || ''), process.env); } catch (e) {
      parsed = { importable: false, reason: '解析失败：' + e.message };
    }
    const id = String(row.id);
    const persistentId = 'cc:' + id;
    const name = String(row.name || '').trim() || id;
    const existing = store.getProvider(persistentId);
    const match = parsed.importable && providers.find((p) => sameProvider(p, parsed));
    const matchesOriginal = !!match && match.id === ORIGINAL_ID;
    const followCodex = existing?.followCodex !== false;
    const changed = !!parsed.importable && !!existing &&
      (!sameProvider(existing, parsed) || (!followCodex && !sameOverrides(existing, parsed)) || existing.name !== name);
    items.push({
      id,
      persistentId,
      name,
      baseUrl: parsed.baseUrl || '',
      followCodex,
      model: parsed.model || '',
      reasoningEffort: parsed.reasoningEffort || '',
      wireApi: parsed.wireApi || '',
      importable: !!parsed.importable,
      reason: parsed.reason || '',
      alreadyImported: !!existing || !!match,
      matchesOriginal,
      selectable: !!parsed.importable && (changed || (!existing && !match)),
      changed,
      key: parsed.importable ? parsed.key : '',
      headers: parsed.headers || {},
      query: parsed.query || {},
    });
  }
  return { available: true, error: '', items };
}

function publicPreview(result) {
  const original = result.items.find(item => item.matchesOriginal);
  return {
    available: result.available,
    error: result.error,
    originalName: original && original.name,
    items: result.items.map((it) => ({
      id: it.id,
      persistentId: it.persistentId,
      name: it.name,
      baseUrl: it.baseUrl,
      followCodex: it.followCodex,
      model: it.model,
      reasoningEffort: it.reasoningEffort,
      wireApi: it.wireApi,
      importable: it.importable,
      reason: it.reason,
      alreadyImported: it.alreadyImported,
      matchesOriginal: it.matchesOriginal,
      selectable: it.selectable,
      changed: it.changed,
    })),
  };
}

// Collapse saved copies only for display. Existing bindings and the gateway
// must keep using their real IDs, even if the original config later changes.
function providerView(store, ccPreview, threadId) {
  const original = store.getProvider(ORIGINAL_ID);
  const copies = store.providers.filter((p) => p.id.startsWith('cc:') && sameProvider(original, p) &&
    p.followCodex === original.followCodex && (p.followCodex || sameOverrides(original, p)));
  const alias = ccPreview?.originalName || copies[0]?.name;
  const hidden = new Set(copies.map((p) => p.id));
  const displayId = (id) => hidden.has(id) ? ORIGINAL_ID : id;
  const defaultProviderId = displayId(store.defaultProviderId);
  const providers = store.sanitizeForUi().filter((p) => !hidden.has(p.id));
  for (const p of providers) {
    p.isDefault = p.id === defaultProviderId;
    if (p.isOriginal && alias) {
      p.name = alias;
      p.mergedCcSwitch = true;
    }
  }
  return { providers, defaultProviderId, displayId, bindingProviderId: displayId(store.getBinding(threadId)),
    pendingProviderId: displayId(store.pendingSwitches[threadId]?.providerId || '') };
}

function importItems(store, ids, items) {
  const wanted = new Set((ids || []).map(String));
  const batch = [];
  const staged = new Map(store.providers.map(p => [p.id, p]));
  let skipped = 0;
  for (const item of items) {
    if (!wanted.has(item.id)) continue;
    // A previous selection in the same batch may already have added this provider.
    if (!item.selectable || (!item.changed && [...staged.values()].some((p) => sameProvider(p, item)))) {
      skipped++;
      continue;
    }
    const existing = store.getProvider(item.persistentId);
    // Providers that already follow Codex's model picker keep doing so; CC Switch
    // updates only refresh their endpoint, key or name.
    const keepFollow = existing?.followCodex === true;
    batch.push({
      id: item.persistentId,
      name: item.name,
      baseUrl: item.baseUrl,
      apiKey: item.key,
      followCodex: existing?.followCodex !== false,
      model: keepFollow ? existing.model : item.model,
      reasoningEffort: keepFollow ? existing.reasoningEffort : item.reasoningEffort,
      headers: item.headers,
      query: item.query,
      source: 'ccswitch:' + item.id,
    });
    staged.set(item.persistentId, { ...item, kind: 'api_key' });
  }
  // Validate the entire selection before encrypting and replacing the file once.
  store.upsertImportedBatch(batch);
  return { imported: batch.length, skipped };
}

function importSelected(store, ids, dbPath) {
  const result = preview(store, dbPath);
  const counts = importItems(store, ids, result.items);
  return { ...counts, result: counts.imported ? preview(store, dbPath) : result };
}

module.exports = { defaultDbPath, preview, previewRows, publicPreview, providerView, importItems, importSelected };
