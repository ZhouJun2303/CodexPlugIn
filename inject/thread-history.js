'use strict';

const fs = require('fs');
const path = require('path');
const { pipeline } = require('stream/promises');
const { createZstdDecompress } = require('zlib');
const { canonicalThreadId } = require('./thread-identity');
const { BLOCK_SIZE } = require('./speed');

const PAGE_SIZE = 8;

// A history page must not start live watches, or read every old rollout on
// the Electron main thread. Stream only the requested files, including .zst.
async function readSummary(speed, id, file) {
  const session = {};
  const decoder = file.endsWith('.zst') ? [createZstdDecompress()] : [];
  await pipeline(fs.createReadStream(file), ...decoder, async function consume(source) {
    let parts = [], length = 0;
    for await (const chunk of source) {
      for (let start = 0; start < chunk.length;) {
        const pos = chunk.indexOf(10, start);
        const piece = chunk.subarray(start, pos < 0 ? chunk.length : pos);
        length += piece.length;
        if (length <= BLOCK_SIZE) parts.push(piece);
        if (pos < 0) break;
        if (length <= BLOCK_SIZE) {
          speed.acceptLine(session, parts.length === 1 ? piece : Buffer.concat(parts));
        }
        parts = [];
        length = 0;
        start = pos + 1;
      }
    }
  });
  if (session.id !== id) return {};
  // A historical record without a closing event isn't evidence of live work.
  const m = session.meter;
  const counters = m.counters(m.lastEvent);
  return { ownerId: session.owner, avg: m.average(m.lastEvent), trend: m.trend(m.lastEvent), output: m.output,
    totalMs: counters.totalMs, totalTokens: counters.totalTokens,
    ...(m.model ? { model: m.model } : {}),
    ...(m.reasoningEffort ? { reasoningEffort: m.reasoningEffort } : {}), ...m.usage };
}

class ThreadHistory {
  constructor(speed) {
    this.speed = speed;
    this.names = new Map();
    this.summaries = new Map();
    this.loading = 0;
    this.lastCheck = -Infinity;
    this.stamp = '';
    this.ino = null;
    this.mtimeMs = 0;
    this.offset = 0;
    this.pending = Buffer.alloc(0);
    this.refreshing = null;
  }

  _acceptNameLine(names, rawLine) {
    if (!rawLine.length) return;
    try {
      const row = JSON.parse(rawLine.toString('utf8'));
      const id = canonicalThreadId(row.id);
      if (id && typeof row.thread_name === 'string') {
        names.set(id, row.thread_name.trim().slice(0, 160));
      }
    } catch { /* Skip partial records. */ }
  }

  refreshNames(now = Date.now()) {
    if (now - this.lastCheck < 3000) return this.refreshing || Promise.resolve(false);
    if (this.refreshing) return this.refreshing;
    this.lastCheck = now;
    this.refreshing = this._refreshNames().finally(() => { this.refreshing = null; });
    return this.refreshing;
  }

  async _refreshNames() {
    const file = path.join(this.speed.codexHome, 'session_index.jsonl');
    let stat;
    try { stat = await fs.promises.stat(file); }
    catch (error) {
      if (error?.code === 'ENOENT') {
        this.names.clear();
        this.pending = Buffer.alloc(0);
        this.offset = 0;
        this.ino = null;
        this.mtimeMs = 0;
        this.stamp = '';
      }
      return false;
    }
    const stamp = [stat.ino, stat.mtimeMs, stat.size].join(':');
    if (stamp === this.stamp) return false;
    const reset = this.ino === null || stat.ino !== this.ino || stat.size < this.offset ||
      (stat.size === this.offset && this.mtimeMs !== stat.mtimeMs);
    let parsed = new Map();
    let pending = reset ? Buffer.alloc(0) : this.pending;
    let offset = reset ? 0 : this.offset;
    let skipLine = false;
    let handle = null;
    try {
      handle = await fs.promises.open(file, 'r');
      const chunk = Buffer.allocUnsafe(128 * 1024);
      while (offset < stat.size) {
        const length = Math.min(chunk.length, stat.size - offset);
        const { bytesRead } = await handle.read(chunk, 0, length, offset);
        if (bytesRead <= 0) break;
        offset += bytesRead;
        let data = chunk.subarray(0, bytesRead);
        if (skipLine) {
          const nl = data.indexOf(10);
          if (nl < 0) continue;
          skipLine = false;
          data = data.subarray(nl + 1);
        }
        const combined = pending.length ? Buffer.concat([pending, data]) : data;
        let start = 0;
        let newline;
        while ((newline = combined.indexOf(10, start)) >= 0) {
          this._acceptNameLine(parsed, combined.subarray(start, newline));
          start = newline + 1;
        }
        pending = start < combined.length ? Buffer.from(combined.subarray(start)) : Buffer.alloc(0);
        if (pending.length > 1024 * 1024) {
          pending = Buffer.alloc(0);
          skipLine = true;
        }
      }
      if (reset) this.names = parsed;
      else for (const [id, name] of parsed) this.names.set(id, name);
      this.pending = pending;
      this.offset = offset;
      this.ino = stat.ino;
      this.mtimeMs = stat.mtimeMs;
      this.stamp = stamp;
      return true;
    } catch {
      return false;
    } finally {
      if (handle) { try { await handle.close(); } catch (_) { /* ignore */ } }
    }
  }

  summary(id, file) {
    if (!file) return {};
    let stamp;
    try {
      const stat = fs.statSync(file);
      stamp = [file, stat.size, stat.mtimeMs].join(':');
    } catch (error) {
      if (error?.code === 'ENOENT') this.summaries.delete(id);
      return {};
    }
    const cached = this.summaries.get(id);
    if (cached?.stamp === stamp) return cached.value;
    if (this.loading >= 2) return { loading: true };
    const record = { stamp, value: { loading: true } };
    this.loading++;
    readSummary(this.speed, id, file)
      .then(value => { record.value = value; }, () => { record.value = {}; })
      .finally(() => { this.loading--; });
    if (this.summaries.size >= 64) this.summaries.delete(this.summaries.keys().next().value);
    this.summaries.set(id, record);
    return record.value;
  }

  page(request, selected, speeds, now) {
    const speed = this.speed;
    if (now - speed.lastIndex >= 30000) speed.indexThreads(now);
    const query = String(request.query || '').slice(0, 160);
    const filter = query.trim().toLowerCase();
    const ids = new Set([selected, ...Object.keys(speeds), ...[...speed.historyFiles.keys()].sort().reverse()]);
    const matches = [...ids].filter(id => {
      const file = speed.historyFiles.get(id);
      // A rollout may be deleted between the periodic index pass and this
      // page request. Keep the current/request-backed row, while removing
      // stale historical rows instead of showing entries that cannot open.
      if (file && !fs.existsSync(file) && id !== selected && !speeds[id]) {
        speed.historyFiles.delete(id);
        if (speed.index.get(id) === file) speed.index.delete(id);
        return false;
      }
      return id && !speed.guardianThreads.has(id) && (id.includes(filter) ||
        (this.names.get(id) || '').toLowerCase().includes(filter));
    });
    const pages = Math.max(1, Math.ceil(matches.length / PAGE_SIZE));
    const page = Math.min(pages - 1, Math.max(0, Math.trunc(request.page) || 0));
    const items = matches.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE).map(id => {
      const file = speed.historyFiles.get(id);
      const stats = speeds[id] || { ...this.summary(id, file), ...speed.requestMeters.get(id)?.snapshot() };
      return { id, title: this.names.get(id), archived: file && path.basename(path.dirname(file)) === 'archived_sessions', ...stats };
    });
    return { query, page, pages, total: matches.length, items };
  }
}

module.exports = { ThreadHistory };
