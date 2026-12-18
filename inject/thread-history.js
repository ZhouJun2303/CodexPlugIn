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
  }

  refreshNames(now) {
    if (now - this.lastCheck < 3000) return;
    this.lastCheck = now;
    const file = path.join(this.speed.codexHome, 'session_index.jsonl');
    try {
      const stat = fs.statSync(file);
      const stamp = [stat.ino, stat.mtimeMs, stat.size].join(':');
      if (stamp === this.stamp) return;
      const names = new Map();
      for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
        if (!line) continue;
        try {
          const row = JSON.parse(line);
          const id = canonicalThreadId(row.id);
          if (id && typeof row.thread_name === 'string') {
            names.set(id, row.thread_name.trim().slice(0, 160));
          }
        } catch { /* Skip partial records. */ }
      }
      this.names = names;
      this.stamp = stamp;
    } catch { /* The title index is optional. */ }
  }

  summary(id, file) {
    if (!file) return {};
    let stamp;
    try {
      const stat = fs.statSync(file);
      stamp = [file, stat.size, stat.mtimeMs].join(':');
    } catch { return {}; }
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
    const matches = [...ids].filter(id => id && !speed.guardianThreads.has(id) && (id.includes(filter) ||
      (this.names.get(id) || '').toLowerCase().includes(filter)));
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
