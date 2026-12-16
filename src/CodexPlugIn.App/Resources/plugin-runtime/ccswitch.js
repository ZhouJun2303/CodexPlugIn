'use strict';

const fs = require('fs');
const path = require('path');
const util = require('./util');
const { parseCcSwitchProvider } = require('./config-overlay');

function defaultDbPath() {
  return path.join(util.HOME, '.cc-switch', 'cc-switch.db');
}

function preview(store, dbPath) {
  const file = dbPath || defaultDbPath();
  if (!fs.existsSync(file)) return { available: false, error: '未找到 CC Switch 数据库', items: [] };
  let rows;
  try {
    // better-sqlite3 ships inside app.asar (node_modules/better-sqlite3).
    const Database = require('better-sqlite3');
    const db = new Database(file, { readonly: true, fileMustExist: true });
    try {
      rows = db.prepare("SELECT id, name, settings_config FROM providers WHERE app_type='codex' ORDER BY COALESCE(sort_index,999999), created_at").all();
    } finally {
      try { db.close(); } catch (_) { /* ignore */ }
    }
  } catch (e) {
    util.log('ccswitch read failed', e.message);
    return { available: false, error: `读取 CC Switch 数据库失败：${e.message}`, items: [] };
  }
  const items = [];
  for (const row of rows) {
    let parsed;
    try { parsed = parseCcSwitchProvider(String(row.settings_config || ''), process.env); } catch (e) {
      parsed = { importable: false, reason: '解析失败：' + e.message };
    }
    const id = String(row.id);
    const persistentId = 'cc:' + id;
    const existing = store.providers.find((p) => p.id === persistentId);
    let changed = false;
    if (existing && parsed.importable) {
      changed = existing.name !== String(row.name || '').trim() || existing.baseUrl !== (parsed.baseUrl || '').replace(/\/+$/, '') || existing.key !== parsed.key;
    }
    items.push({
      id,
      persistentId,
      name: String(row.name || '').trim() || id,
      baseUrl: parsed.baseUrl || '',
      model: parsed.model || '',
      wireApi: parsed.wireApi || '',
      importable: !!parsed.importable,
      reason: parsed.reason || '',
      alreadyImported: !!existing,
      changed,
      key: parsed.importable ? parsed.key : '',
      headers: parsed.headers || {},
      query: parsed.query || {},
    });
  }
  return { available: true, error: '', items };
}

function publicPreview(result) {
  return {
    available: result.available,
    error: result.error,
    items: result.items.map((it) => ({
      id: it.id,
      persistentId: it.persistentId,
      name: it.name,
      baseUrl: it.baseUrl,
      model: it.model,
      wireApi: it.wireApi,
      importable: it.importable,
      reason: it.reason,
      alreadyImported: it.alreadyImported,
      changed: it.changed,
    })),
  };
}

function importSelected(store, ids, dbPath) {
  const wanted = new Set((ids || []).map(String));
  if (wanted.size === 0) return { imported: 0, skipped: 0, result: preview(store, dbPath) };
  const result = preview(store, dbPath);
  let imported = 0;
  let skipped = 0;
  for (const item of result.items) {
    if (!wanted.has(item.id)) continue;
    if (!item.importable) { skipped++; continue; }
    store.upsertImported({
      id: item.persistentId,
      name: item.name,
      baseUrl: item.baseUrl,
      apiKey: item.key,
      headers: item.headers,
      query: item.query,
      source: 'ccswitch:' + item.id,
    });
    imported++;
  }
  return { imported, skipped, result: preview(store, dbPath) };
}

module.exports = { defaultDbPath, preview, publicPreview, importSelected };
