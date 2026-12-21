'use strict';

// A small, credential-free bridge from the in-Codex plugin to the standalone
// desktop monitor. Codex owns the snapshot file; the monitor only reads it.

const fs = require('fs');
const { performance } = require('node:perf_hooks');
const path = require('path');
const util = require('./util');

const VERSION = 1;
const MAX_PREFS_FILE_BYTES = 64 * 1024;
const MAX_SNAPSHOT_FILE_BYTES = 1024 * 1024;
const LOCK_STALE_MS = 10000;
const LOCK_TIMEOUT_MS = 1000;
const MONITOR_LAYOUTS = Object.freeze({ CARD: 'card', TOPBAR: 'topbar' });
const DEFAULT_UI_PREFS = Object.freeze({
  showProgressBars: false,
  progressOpacity: 0.36,
  progressHeight: 4,
  expanded: true,
  layout: 'card',
});

function finite(value, fallback = 0) {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

function optionalFinite(value) {
  const number = Number(value);
  return value != null && Number.isFinite(number) ? number : undefined;
}

function numberSeries(value, limit = 48) {
  if (!Array.isArray(value)) return [];
  return value.slice(-limit).map((item) => optionalFinite(item)).filter((item) => item !== undefined);
}

function firstValue(source, keys) {
  if (!source || typeof source !== 'object') return undefined;
  for (const key of keys) {
    if (source[key] !== undefined) return source[key];
  }
  return undefined;
}

function clamp(value, min, max, fallback) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.min(max, Math.max(min, number)) : fallback;
}

function normalizePreferences(value) {
  const source = value && typeof value === 'object' ? value : {};
  const show = firstValue(source, ['showProgressBars', 'ShowProgressBars']);
  const opacity = firstValue(source, ['progressOpacity', 'ProgressOpacity']);
  const height = firstValue(source, ['progressHeight', 'ProgressHeight']);
  const expanded = firstValue(source, ['expanded', 'Expanded']);
  const layoutValue = String(firstValue(source, ['layout', 'Layout']) || '').trim().toLowerCase();
  const result = {
    showProgressBars: show === true || show === 'true' || show === 1,
    progressOpacity: clamp(opacity, 0.1, 1, DEFAULT_UI_PREFS.progressOpacity),
    progressHeight: Math.round(clamp(height, 2, 14, DEFAULT_UI_PREFS.progressHeight)),
    expanded: expanded === undefined ? true : !(expanded === false || expanded === 'false' || expanded === 0),
  };
  if (layoutValue) result.layout = layoutValue === MONITOR_LAYOUTS.TOPBAR ? MONITOR_LAYOUTS.TOPBAR : MONITOR_LAYOUTS.CARD;
  return result;
}

function readUiPrefs(file) {
  return normalizePreferences(util.readJson(file, null));
}

async function acquireLock(file, signal) {
  const lockFile = file + '.lock';
  await fs.promises.mkdir(path.dirname(file), { recursive: true });
  const deadline = performance.now() + LOCK_TIMEOUT_MS;
  for (;;) {
    signal?.throwIfAborted();
    try {
      const fd = await fs.promises.open(lockFile, 'wx');
      await fd.close();
      return lockFile;
    } catch (e) {
      if (!['EEXIST', 'EPERM', 'EACCES', 'EBUSY'].includes(e.code)) throw e;
      try {
        const stat = await fs.promises.stat(lockFile);
        if (Date.now() - stat.mtimeMs > LOCK_STALE_MS) {
          try { await fs.promises.unlink(lockFile); } catch (_) { /* another process may own it */ }
        }
      } catch (_) { /* lock disappeared, retry */ }
      if (performance.now() >= deadline) throw new Error('监控偏好文件正被其他程序修改');
      await require('node:timers/promises').setTimeout(100, undefined, { signal });
    }
  }
}

async function readPreferencesStrict(file) {
  let raw;
  try {
    const stat = await fs.promises.stat(file);
    if (stat.size > MAX_PREFS_FILE_BYTES) throw new Error('监控偏好文件过大');
    raw = await fs.promises.readFile(file, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return {};
    throw e;
  }
  if (raw.charCodeAt(0) === 0xFEFF) raw = raw.slice(1);
  const parsed = JSON.parse(raw);
  if (!util.isPlainObject(parsed)) throw new Error('监控偏好文件格式无效');
  return parsed;
}

// Codex settings and the external monitor share one preferences file. Preserve
// window placement written by the WPF monitor and accept legacy PascalCase.
// Both programs serialize read-modify-write with the same sidecar lock file.
async function writeUiPrefsAsync(file, patch = {}, signal) {
  const lock = await acquireLock(file, signal);
  try {
    const base = await readPreferencesStrict(file);
    const current = normalizePreferences(base);
    const source = patch && typeof patch === 'object' ? patch : {};
    const show = firstValue(source, ['showProgressBars', 'ShowProgressBars']);
    const opacity = firstValue(source, ['progressOpacity', 'ProgressOpacity']);
    const height = firstValue(source, ['progressHeight', 'ProgressHeight']);
    const expanded = firstValue(source, ['expanded', 'Expanded']);
    const layout = firstValue(source, ['layout', 'Layout']);
    const merged = normalizePreferences({
      ...current,
      ...(show !== undefined ? { showProgressBars: show } : {}),
      ...(opacity !== undefined ? { progressOpacity: opacity } : {}),
      ...(height !== undefined ? { progressHeight: height } : {}),
      ...(expanded !== undefined ? { expanded } : {}),
      ...(layout !== undefined ? { layout } : {}),
    });
    const output = { ...base };
    for (const key of ['showProgressBars', 'ShowProgressBars', 'progressOpacity', 'ProgressOpacity',
      'progressHeight', 'ProgressHeight', 'expanded', 'Expanded', 'layout', 'Layout']) delete output[key];
    Object.assign(output, merged);
    for (const key of ['left', 'Left', 'top', 'Top']) {
      if (base[key] !== undefined) output[key] = base[key];
    }
    signal?.throwIfAborted();
    await util.writeJsonAtomicAsync(file, output);
    return merged;
  } finally {
    await fs.promises.unlink(lock).catch(() => {});
  }
}

function writeUiPrefs(file, patch = {}) {
  util.ensureDir(path.dirname(file));
  const lockFile = file + '.lock';
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  for (;;) {
    try {
      const fd = fs.openSync(lockFile, 'wx');
      fs.closeSync(fd);
      break;
    } catch (e) {
      if (!['EEXIST', 'EPERM', 'EACCES', 'EBUSY'].includes(e.code)) throw e;
      try {
        const stat = fs.statSync(lockFile);
        if (Date.now() - stat.mtimeMs > LOCK_STALE_MS) {
          try { fs.unlinkSync(lockFile); } catch (_) {}
          continue;
        }
      } catch (_) {}
      if (Date.now() >= deadline) throw new Error('监控偏好文件正被其他程序修改');
      const end = Date.now() + 10;
      while (Date.now() < end) {}
    }
  }
  try {
    const base = readPreferencesStrictSync(file);
    const current = normalizePreferences(base);
    const source = patch && typeof patch === 'object' ? patch : {};
    const merged = normalizePreferences({
      ...current,
      ...(firstValue(source, ['showProgressBars', 'ShowProgressBars']) !== undefined ? { showProgressBars: firstValue(source, ['showProgressBars', 'ShowProgressBars']) } : {}),
      ...(firstValue(source, ['progressOpacity', 'ProgressOpacity']) !== undefined ? { progressOpacity: firstValue(source, ['progressOpacity', 'ProgressOpacity']) } : {}),
      ...(firstValue(source, ['progressHeight', 'ProgressHeight']) !== undefined ? { progressHeight: firstValue(source, ['progressHeight', 'ProgressHeight']) } : {}),
      ...(firstValue(source, ['expanded', 'Expanded']) !== undefined ? { expanded: firstValue(source, ['expanded', 'Expanded']) } : {}),
      ...(firstValue(source, ['layout', 'Layout']) !== undefined ? { layout: firstValue(source, ['layout', 'Layout']) } : {}),
    });
    const output = { ...base };
    for (const key of ['showProgressBars','ShowProgressBars','progressOpacity','ProgressOpacity','progressHeight','ProgressHeight','expanded','Expanded','layout','Layout']) delete output[key];
    Object.assign(output, merged);
    for (const key of ['left','Left','top','Top']) if (base[key] !== undefined) output[key] = base[key];
    util.writeJsonAtomic(file, output);
    return merged;
  } finally { try { fs.unlinkSync(lockFile); } catch (_) {} }
}
function readPreferencesStrictSync(file) {
  let raw;
  try {
    const stat = fs.statSync(file);
    if (stat.size > MAX_PREFS_FILE_BYTES) throw new Error('监控偏好文件过大');
    raw = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return {};
    throw e;
  }
  if (raw.charCodeAt(0) === 0xFEFF) raw = raw.slice(1);
  const parsed = JSON.parse(raw);
  if (!util.isPlainObject(parsed)) throw new Error('监控偏好文件格式无效');
  return parsed;
}

function publicThread(id, stats, name, provider, requestStats) {
  const source = stats && typeof stats === 'object' ? stats : {};
  const request = requestStats && typeof requestStats === 'object' ? requestStats : {};
  const row = {
    id: String(id || ''),
    title: String(name || '').slice(0, 160),
    providerId: String(source.bindingProviderId || ''),
    bindingProviderId: String(source.bindingProviderId || ''),
    provider: String(provider || '').slice(0, 80),
    model: String(source.model || request.model || '').slice(0, 200),
    reasoningEffort: String(source.reasoningEffort || request.reasoningEffort || '').slice(0, 200),
    running: !!source.running,
    sampled: source.sampled !== false,
    provisional: !!source.provisional,
    rate: Math.max(0, finite(source.rate)),
    avg: Math.max(0, finite(source.avg)),
    trend: numberSeries(source.trend),
    output: Math.max(0, finite(source.output)),
    totalTokens: Math.max(0, finite(source.totalTokens)),
    totalMs: Math.max(0, finite(source.totalMs)),
  };
  for (const key of ['contextWindow', 'contextLeft', 'cacheHit', 'completedAt', 'lastEvent']) {
    const value = optionalFinite(source[key]);
    if (value !== undefined) row[key] = value;
  }
  if (typeof source.cacheLast === 'boolean') row.cacheLast = source.cacheLast;
  const firstTokenMs = optionalFinite(source.firstTokenMs ?? request.firstTokenMs);
  if (firstTokenMs !== undefined && firstTokenMs >= 0) row.firstTokenMs = firstTokenMs;
  const firstTokenTrend = numberSeries(source.firstTokenTrend || request.firstTokenTrend, 32)
    .filter((item) => item >= 0);
  if (firstTokenTrend.length) row.firstTokenTrend = firstTokenTrend;
  return row;
}

function snapshot({ now = Date.now(), rows = [], codexHome = '', currentThreadId = '', hud = null,
  summary = null } = {}) {
  const cleanRows = rows.filter((row) => row && row.id).map((row) => ({ ...row }));
  const running = cleanRows.filter((row) => row.running);
  const summarySource = summary && typeof summary === 'object' ? summary : null;
  const runningCount = summarySource && Number.isFinite(Number(summarySource.runningCount))
    ? Math.max(0, Math.floor(Number(summarySource.runningCount))) : running.length;
  const totalRate = summarySource && Number.isFinite(Number(summarySource.totalRate))
    ? Math.max(0, Number(summarySource.totalRate))
    : running.reduce((sum, row) => row.sampled === false
      ? sum : sum + Math.max(0, finite(row.rate)), 0);
  const value = {
    version: VERSION,
    updatedAt: Math.max(0, finite(now)),
    codexHome: String(codexHome || ''),
    currentThreadId: String(currentThreadId || ''),
    runningCount,
    totalRate,
    ...(typeof summarySource?.totalSampled === 'boolean' ? { totalSampled: summarySource.totalSampled } : {}),
    ...(typeof summarySource?.totalProvisional === 'boolean' ? { totalProvisional: summarySource.totalProvisional } : {}),
    rows: cleanRows,
  };
  if (hud && typeof hud === 'object' && !Array.isArray(hud)) value.hud = hud;
  return value;
}

function externalActive(file, now = Date.now()) {
  const control = util.readJson(file, null);
  if (!control || control.version !== 1 || control.display !== 'external') return false;
  if (!Number.isFinite(control.updatedAt) || now - control.updatedAt > 8000) return false;
  const pid = Number(control.pid);
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (_) { return false; }
}

function writeControl(file, control, now = Date.now()) {
  util.writeJsonAtomic(file, { version: 1, ...control, updatedAt: now });
}

function createPublisher(options = {}) {
  const file = options.file;
  if (!file) throw new Error('monitor snapshot file is required');
  const intervalMs = Math.max(100, finite(options.intervalMs, 500));
  const capture = options.capture;
  if (typeof capture !== 'function') throw new Error('monitor snapshot capture is required');
  const log = typeof options.log === 'function' ? options.log : () => {};
  let timer = null;
  let stopped = false;
  let lastGood = null;
  let writing = false;
  let pendingWrite = false;

  function savedRowsSync() {
    const saved = util.readJson(file, null);
    return saved && saved.version === VERSION && Array.isArray(saved.rows) ? saved.rows : [];
  }

  async function savedRowsAsync() {
    let handle = null;
    try {
      handle = await fs.promises.open(file, 'r');
      const stat = await handle.stat();
      if (stat.size > MAX_SNAPSHOT_FILE_BYTES) return [];
      const buffer = Buffer.allocUnsafe(stat.size);
      const { bytesRead } = await handle.read(buffer, 0, stat.size, 0);
      const saved = JSON.parse(buffer.subarray(0, bytesRead).toString('utf8'));
      return saved && saved.version === VERSION && Array.isArray(saved.rows) ? saved.rows : [];
    } catch (_) {
      return [];
    } finally {
      if (handle) { try { await handle.close(); } catch (_) { /* ignore */ } }
    }
  }

  function preserveLastRows(value, saved) {
    if (value.rows.length) return value;
    let rows = lastGood?.rows || saved;
    if (!rows.length) return value;
    rows = rows.slice(0, 6).map((row) => ({ ...row, running: false, rate: 0, provisional: false }));
    return { ...value, rows, runningCount: 0, totalRate: 0 };
  }

  function publish() {
    if (stopped) return null;
    try {
      const captured = capture();
      const value = captured && typeof captured === 'object' && Array.isArray(captured.rows)
        ? preserveLastRows(captured, captured.rows.length ? [] : savedRowsSync()) : null;
      if (!value) return null;
      util.writeJsonAtomic(file, value);
      lastGood = value;
      return value;
    } catch (error) {
      // Keep the last complete snapshot in place. Atomic writes also make a
      // reader see either the previous file or this complete one.
      log('monitor snapshot failed:', error.message || String(error));
      return null;
    }
  }

  async function publishAsync() {
    if (stopped) return null;
    if (writing) { pendingWrite = true; return null; }
    writing = true;
    let last = null;
    try {
      do {
        pendingWrite = false;
        try {
          const captured = capture();
          if (!captured || typeof captured !== 'object' || !Array.isArray(captured.rows)) continue;
          const saved = captured.rows.length ? [] : await savedRowsAsync();
          if (stopped) break;
          const value = preserveLastRows(captured, saved);
          await util.writeJsonAtomicAsync(file, value);
          lastGood = value;
          last = value;
        } catch (error) {
          log('monitor snapshot failed:', error.message || String(error));
        }
      } while (pendingWrite && !stopped);
    } finally {
      writing = false;
    }
    return last;
  }

  function start() {
    if (timer) return;
    stopped = false;
    publishAsync();
    timer = setInterval(() => { publishAsync(); }, intervalMs);
    if (timer.unref) timer.unref();
  }

  function stop() {
    stopped = true;
    pendingWrite = false;
    if (timer) clearInterval(timer);
    timer = null;
  }

  return { start, stop, publish, publishAsync, last: () => lastGood };
}

module.exports = {
  VERSION,
  DEFAULT_UI_PREFS,
  MONITOR_LAYOUTS,
  normalizePreferences,
  readUiPrefs,
  writeUiPrefs,
  writeUiPrefsAsync,
  publicThread,
  snapshot,
  createPublisher,
  externalActive,
  writeControl,
};
