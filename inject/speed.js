'use strict';

const fs = require('fs');
const path = require('path');
const { log } = require('./util');
const { canonicalThreadId } = require('./thread-identity');

const ACTIVE_MS = 10 * 60 * 1000;
const RESCAN_MS = 30 * 1000;
const BLOCK_SIZE = 4 * 1024 * 1024;
const WINDOW_MS = 60000;
const MAX_REQUEST_POINTS = 31;

function readTokens(usage) {
  if (!usage || typeof usage !== 'object') return null;
  const v = usage.output_tokens;
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null;
}

function readTotalTokens(usage) {
  if (!usage || typeof usage !== 'object') return null;
  if (typeof usage.total_tokens === 'number' && Number.isFinite(usage.total_tokens) && usage.total_tokens >= 0)
    return usage.total_tokens;
  const input = usage.input_tokens;
  const output = usage.output_tokens;
  if (typeof input === 'number' && Number.isFinite(input) && input >= 0 &&
      typeof output === 'number' && Number.isFinite(output) && output >= 0) return input + output;
  return typeof output === 'number' && Number.isFinite(output) && output >= 0 ? output : null;
}

function usageStats(info) {
  // Context is the last request's footprint. Summing requests counts shared
  // prompts repeatedly, which is useful only for the cache hit ratio.
  const window = info.model_context_window;
  const used = info.last_token_usage?.total_tokens;
  const stats = {};
  if (Number.isFinite(window) && window > 0 && Number.isFinite(used) && used >= 0) {
    stats.contextWindow = window;
    stats.contextLeft = Math.max(0, window - used);
  }
  for (const usage of [info.total_token_usage, info.last_token_usage]) {
    const input = usage?.input_tokens;
    const cached = usage?.cached_input_tokens;
    if (Number.isFinite(input) && input > 0 && Number.isFinite(cached) && cached >= 0 && cached <= input) {
      stats.cacheHit = cached / input;
      stats.cacheLast = usage !== info.total_token_usage;
      break;
    }
  }
  return stats;
}

class TurnMeter {
  constructor(threadId) {
    this.threadId = threadId;
    this.intervals = [];
    this.started = 0;
    this.previous = 0;
    this.cumulative = null;
    this.turnId = null;
    this.running = false;
    this.output = 0;
    this.sampled = false;
    this.lastEvent = 0;
    this.completedTokens = 0;
    this.completedMs = 0;
    this.completedAt = 0;
    this.finalized = true;
    this.totalTokens = 0;
    this._usageTotal = null;
    this._fallbackUsageTotal = 0;
    this.model = '';
    this.reasoningEffort = '';
  }

  _finalize(at) {
    if (this.finalized) return;
    const end = Math.max(this.started, Number.isFinite(at) ? at : (this.lastEvent || this.started));
    this.completedTokens += this.output;
    this.completedMs += Math.max(0, end - this.started);
    this.ended = end;
    this.finalized = true;
  }

  accept(entry) {
    if (!entry || !entry.payload || typeof entry.payload !== 'object') return;
    if (entry.type === 'turn_context') {
      const p = entry.payload;
      if (typeof p.model === 'string' && p.model.trim()) this.model = p.model.trim().slice(0, 200);
      const effort = [p.effort, p.reasoning_effort, p.reasoningEffort, p.model_reasoning_effort]
        .find(v => typeof v === 'string' && v.trim());
      if (effort) this.reasoningEffort = effort.trim().slice(0, 200);
      return;
    }
    if (entry.type === 'token_usage_record') {
      if (!this.model && typeof entry.payload.model === 'string' && entry.payload.model.trim()) {
        this.model = entry.payload.model.trim().slice(0, 200);
      }
      return;
    }
    if (entry.type !== 'event_msg' || typeof entry.payload.type !== 'string') return;
    const at = Date.parse(entry.timestamp);
    if (!Number.isFinite(at)) return;
    const p = entry.payload;
    const id = typeof p.turn_id === 'string' ? p.turn_id : null;
    switch (p.type) {
      case 'task_started':
      case 'turn_started':
        if (this.running && id != null && this.turnId === id) break;
        if (!this.finalized) this._finalize(this.lastEvent || at);
        this.intervals = [];
        this.started = at;
        this.ended = 0;
        this.completedAt = 0;
        this.previous = at;
        this.running = true;
        this.sampled = false;
        this.output = 0;
        this.turnId = id;
        this.finalized = false;
        break;
      case 'task_complete':
      case 'turn_complete':
        if (this.running && (id == null || this.turnId == null || id === this.turnId)) {
          this.running = false;
          this._finalize(at);
          this.completedAt = this.ended;
        }
        break;
      case 'turn_aborted':
      case 'task_aborted':
      case 'turn_failed':
        if (id == null || this.turnId == null || id === this.turnId) {
          this.running = false;
          this._finalize(at);
        }
        break;
      case 'token_count': {
        if (id && this.turnId && id !== this.turnId) return;
        const info = p.info;
        if (!info || typeof info !== 'object') break;
        this.usage = usageStats(info);
        // total_token_usage is cumulative for the thread in Codex rollouts.
        // Older/test records may reset it each turn, so a smaller value starts
        // a new segment instead of subtracting from the previous turn.
        const usageTotal = readTotalTokens(info.total_token_usage);
        const usageLast = readTotalTokens(info.last_token_usage);
        let totalDelta = null;
        if (usageTotal != null) {
          // Reconcile fallback samples already counted with the authoritative
          // cumulative value. A smaller value means a new cumulative segment.
          const base = this._usageTotal != null && usageTotal >= this._usageTotal ? this._usageTotal : 0;
          totalDelta = usageTotal - base - this._fallbackUsageTotal;
          this._usageTotal = usageTotal;
          this._fallbackUsageTotal = 0;
        } else if (usageLast != null) {
          totalDelta = usageLast;
          this._fallbackUsageTotal += usageLast;
        }
        if (totalDelta != null) this.totalTokens = Math.max(0, this.totalTokens + totalDelta);
        const total = readTokens(info.total_token_usage);
        const last = readTokens(info.last_token_usage);
        let delta;
        if (this.cumulative != null && total != null && total >= this.cumulative) delta = total - this.cumulative;
        else if (last != null) delta = last;
        else if (this.cumulative == null && total != null) delta = total;
        if (total != null) this.cumulative = total;
        if (!this.running || delta == null || !(delta > 0) || at < this.previous) break;
        if (!this.sampled) this.firstSample = at;
        this._trim(at);
        this.intervals.push({ from: this.previous, to: at, tokens: delta });
        this.output += delta;
        this.previous = at;
        this.sampled = true;
        break;
      }
      default:
        break;
    }
    this.lastEvent = at;
  }

  rate(now) {
    if (!this.running || !this.sampled) return 0;
    return this._rateAt(now);
  }

  _trim(now) {
    // The leftmost point of a one-minute sparkline needs one earlier minute.
    const cutoff = now - 2 * WINDOW_MS;
    while (this.intervals.length && this.intervals[0].to <= cutoff) this.intervals.shift();
  }

  _rateAt(now) {
    const cutoff = now - WINDOW_MS;
    let tokens = 0;
    for (const iv of this.intervals) {
      if (iv.to > now) break;
      if (iv.to <= cutoff) continue;
      const fraction = iv.from >= cutoff ? 1 : (iv.to - cutoff) / (iv.to - iv.from);
      tokens += fraction * iv.tokens;
    }
    const span = Math.min(WINDOW_MS / 1000, Math.max(1, (now - this.started) / 1000));
    return tokens / span;
  }

  // Replay only batches already reported at each point. This also works when
  // opening a finished conversation for the first time, without a UI timer.
  trend(now) {
    if (!this.sampled) return [];
    const end = this.finalized ? this.ended : now;
    const start = Math.max(this.firstSample, end - WINDOW_MS);
    if (end < start) return [];
    const count = Math.ceil((end - start) / 2000);
    return Array.from({ length: count + 1 }, (_, i) =>
      +this._rateAt(count ? start + (end - start) * i / count : end).toFixed(3));
  }

  counters(now) {
    const liveMs = this.finalized ? 0 : Math.max(0, now - this.started);
    return { totalMs: this.completedMs + liveMs, totalTokens: this.totalTokens };
  }

  snapshot(now, request) {
    const running = this.running && now - this.lastEvent <= ACTIVE_MS;
    const at = running ? now : this.lastEvent;
    // Building the fallback trend replays up to 31 windows of token counts.
    // Gateway samples already provide the whole speed series.
    const speed = request ? request.snapshot() : {
      rate: running ? this.rate(at) : 0, avg: this.average(at),
      sampled: this.sampled, trend: this.trend(at),
    };
    return {
      ...(this.model ? { model: this.model } : {}),
      ...(this.reasoningEffort ? { reasoningEffort: this.reasoningEffort } : {}),
      ...speed,
      running,
      output: this.output,
      ...this.counters(at),
      lastEvent: Math.max(this.lastEvent, request?.lastEvent || 0),
      ...this.usage,
    };
  }

  // Overall average across every turn seen in this session so far:
  // total output tokens / total elapsed task time (completed turns + current live turn).
  average(now) {
    const liveTokens = this.finalized ? 0 : this.output;
    const liveMs = this.finalized ? 0 : Math.max(0, now - this.started);
    const tokens = this.completedTokens + liveTokens;
    if (!(tokens > 0)) return 0;
    let ms = this.completedMs + liveMs;
    if (!this.finalized && ms <= 0) ms = Math.max(1000, now - this.started);
    if (ms <= 0) return 0;
    return tokens / Math.max(1, ms / 1000);
  }
}

// Model requests are timed at the local gateway. Each completed request adds
// one output-token sample, so tool execution between requests never enters the
// speed denominator.
class RequestMeter {
  constructor(threadId) {
    this.threadId = threadId;
    this.turnId = '';
    this.points = [];
    this.totalTokens = 0;
    this.totalMs = 0;
    this.lastEvent = 0;
    this.firstTokenMs = null;
    this.firstTokenTrend = [];
    this.live = new Map();
    this.model = '';
    this.reasoningEffort = '';
  }

  note(turnId, at, requestId, profile) {
    if (profile && typeof profile === 'object') {
      const model = String(profile.model || profile.codexModel || '').trim().slice(0, 200);
      const effort = String(profile.reasoningEffort || profile.codexEffort || '').trim().slice(0, 200);
      this.model = model;
      this.reasoningEffort = effort;
    }
    if (this.requestId != null && this.requestId !== requestId) this.live.clear();
    this.requestId = requestId;
    // Keep the last measurement visible until this request produces content.
    this.awaitingFirstToken = true;
    const nextTurn = typeof turnId === 'string' ? turnId : '';
    if (nextTurn && nextTurn !== this.turnId) {
      this.turnId = nextTurn;
      this.points = [];
      this.live.clear();
    }
    if (Number.isFinite(at)) this.lastEvent = Math.max(this.lastEvent, at);
  }

  // Provisional samples arrive while an SSE response is still streaming. They
  // are shown immediately with a tilde and replaced by exact usage when done.
  progress(sample) {
    const started = Number(sample && sample.started);
    const ended = Number(sample && sample.ended);
    const tokens = Number(sample && sample.tokens);
    if (sample?.requestId == null || !Number.isFinite(started) || !Number.isFinite(ended) ||
        ended <= started || !Number.isFinite(tokens) || tokens <= 0) return false;
    if (sample.turnId && this.turnId && sample.turnId !== this.turnId) return true;
    if (this.requestId != null && sample.requestId !== this.requestId) return true;
    this.live.set(String(sample.requestId), { turnId: sample.turnId || '', started, ended, tokens });
    this.lastEvent = Math.max(this.lastEvent, ended);
    return true;
  }

  cancel(requestId) {
    if (requestId == null) return false;
    return this.live.delete(String(requestId));
  }

  _liveRate() {
    let best = null;
    for (const item of this.live.values()) {
      if (this.turnId && item.turnId && item.turnId !== this.turnId) continue;
      if (!best || item.started >= best.started) best = item;
    }
    return best ? +(best.tokens / (Math.max(1, best.ended - best.started) / 1000)).toFixed(3) : null;
  }

  accept(sample) {
    const started = Number(sample && sample.started);
    const ended = Number(sample && sample.ended);
    const tokens = Number(sample && sample.outputTokens);
    if (!Number.isFinite(started) || !Number.isFinite(ended) || ended <= started ||
        !Number.isFinite(tokens) || tokens < 0) return false;
    // A retry or another turn can start before this response finishes.
    // Only the active request may clear a newer request's live sample.
    if (sample.requestId == null || this.requestId == null || sample.requestId === this.requestId) this.live.clear();
    if (sample.requestId == null || this.requestId == null) this.note(sample.turnId, started, sample.requestId);
    this.lastEvent = Math.max(this.lastEvent, ended);
    const elapsed = ended - started;
    if (!sample.turnId || sample.turnId === this.turnId) {
      this.points.push(+(tokens / (elapsed / 1000)).toFixed(3));
      if (this.points.length > MAX_REQUEST_POINTS) this.points.shift();
    }
    this.totalTokens += tokens;
    this.totalMs += elapsed;
    return true;
  }

  snapshot() {
    const rates = this.points.slice();
    const liveRate = this._liveRate();
    if (liveRate != null) rates.push(liveRate);
    return {
      ...(this.model ? { model: this.model } : {}),
      ...(this.reasoningEffort ? { reasoningEffort: this.reasoningEffort } : {}),
      rate: rates.length ? rates[rates.length - 1] : 0,
      avg: this.totalMs > 0 ? this.totalTokens / (this.totalMs / 1000) : 0,
      sampled: rates.length > 0,
      provisional: liveRate != null,
      trend: rates,
      lastEvent: this.lastEvent,
      firstTokenMs: this.firstTokenMs,
      firstTokenTrend: this.firstTokenTrend.slice(),
      speedSource: 'requests',
    };
  }
}

function pad2(v) { return String(v).padStart(2, '0'); }

class SpeedMeter {
  constructor(codexHome) {
    this.codexHome = codexHome;
    this.sessions = new Map();
    this.watched = new Map();
    this.index = new Map();
    this.historyFiles = new Map();
    this.guardianThreads = new Set();
    this.lastIndex = -Infinity;
    this.lastScan = -Infinity;
    this.folderWatchers = new Map();
    this.changed = new Set();
    this.requestMeters = new Map();
    this.completed = [];
    this.timer = null;
  }

  _requestMeter(id) {
    const threadId = canonicalThreadId(id);
    if (!threadId) return null;
    let meter = this.requestMeters.get(threadId);
    if (!meter) {
      meter = new RequestMeter(threadId);
      this.requestMeters.set(threadId, meter);
    }
    return meter;
  }

  noteRequest(sample) {
    const meter = this._requestMeter(sample && sample.threadId);
    if (!meter) return;
    this._removeCompleted(meter.threadId);
    meter.note(sample.turnId, Number(sample.started) || Date.now(), sample.requestId, sample);
  }

  noteFirstToken({ threadId, requestId, firstTokenMs }) {
    const meter = this.requestMeters.get(threadId);
    if (!meter?.awaitingFirstToken || requestId !== meter.requestId ||
        !Number.isFinite(firstTokenMs) || firstTokenMs < 0) return;
    meter.firstTokenMs = firstTokenMs;
    meter.firstTokenTrend.push(firstTokenMs);
    if (meter.firstTokenTrend.length > MAX_REQUEST_POINTS) meter.firstTokenTrend.shift();
    meter.awaitingFirstToken = false;
  }

  noteRequestProgress(sample) {
    const meter = sample?.cancelled ? this.requestMeters.get(sample.threadId) : this._requestMeter(sample && sample.threadId);
    if (!meter) return false;
    if (sample.cancelled) return meter.cancel(sample.requestId);
    return meter.progress(sample);
  }

  acceptRequest(sample) {
    const meter = this._requestMeter(sample && sample.threadId);
    return !!(meter && meter.accept(sample));
  }

  _removeCompleted(id) {
    const index = this.completed.findIndex(row => row.id === id);
    if (index >= 0) this.completed.splice(index, 1);
  }

  // Keep small snapshots after idle file watches expire. Historical browsing
  // never enters this path, and opening an old chat must not promote it.
  _updateCompleted({ id, meter, owner }, now) {
    if (!meter || owner || this.guardianThreads.has(id)) return;
    if (!meter.completedAt) { this._removeCompleted(id); return; }
    if (now - meter.completedAt > ACTIVE_MS) return;
    this._removeCompleted(id);
    this.completed.push({ id, completedAt: meter.completedAt, ...meter.snapshot(now, this.requestMeters.get(id)) });
    this.completed.sort((a, b) => b.completedAt - a.completedAt);
    // Allow the five display slots plus the separately pinned selection.
    if (this.completed.length > 6) this.completed.pop();
  }

  recentCompleted(selected, speeds, count) {
    return this.completed.filter(row => row.id !== selected && !speeds[row.id]?.running &&
      !this.guardianThreads.has(row.id)).slice(0, count);
  }

  _folders(now) {
    const out = [];
    for (const offset of [0, -86400000]) {
      const d = new Date(now + offset);
      out.push(path.join(this.codexHome, 'sessions', String(d.getFullYear()), pad2(d.getMonth() + 1), pad2(d.getDate())));
    }
    return out;
  }

  // Index filenames only. Default changes also need IDs of unopened chats.
  indexThreads(now = Date.now()) {
    const visit = (dir, depth) => {
      let entries;
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
      for (const e of entries) {
        if (depth < 3 && e.isDirectory() && /^\d{2,4}$/.test(e.name)) {
          visit(path.join(dir, e.name), depth + 1);
        } else if (depth === 3 && e.isFile()) {
          const m = /^rollout-.*-([0-9a-f-]{36})\.jsonl(\.zst)?$/i.exec(e.name);
          const id = m && canonicalThreadId(m[1]);
          if (!id) continue;
          const file = path.join(dir, e.name);
          if (!m[2]) this.index.set(id, file);
          if (!m[2] || !this.index.has(id)) this.historyFiles.set(id, file);
        }
      }
    };
    this.index.clear();
    this.historyFiles.clear();
    visit(path.join(this.codexHome, 'archived_sessions'), 3);
    visit(path.join(this.codexHome, 'sessions'), 0);
    this.lastIndex = now;
    return this.index.keys();
  }

  // Rollouts stay in the creation date folder when an old thread is resumed.
  watch(id, now = Date.now()) {
    if (!id) return;
    let file = this.watched.get(id);
    if (file) {
      this.sessions.get(file).lastWatch = now;
      return;
    }
    file = this.index.get(id);
    // The first request can precede the next poll and the 30s history index.
    if (!file) {
      for (const dir of this._folders(now)) {
        let names;
        try { names = fs.readdirSync(dir); } catch { continue; }
        const name = names.find(n => n.startsWith('rollout-') && n.endsWith('-' + id + '.jsonl'));
        if (name) { file = path.join(dir, name); break; }
      }
    }
    if (!file && now - this.lastIndex >= RESCAN_MS) {
      this.indexThreads(now);
      file = this.index.get(id);
    }
    if (!file) return;
    this._readFile(file, now);
    const session = this.sessions.get(file);
    if (session?.id === id) {
      session.lastWatch = now;
      this.watched.set(id, file);
    }
  }

  // A stop or a new turn can land between the periodic poll and confirmation.
  refresh(id, now = Date.now()) {
    this.watch(id, now);
    const file = this.watched.get(id);
    if (file) this._readFile(file, now);
    return this.sessions.get(file)?.meter;
  }

  ownerOf(id) {
    this.watch(id);
    return this.sessions.get(this.watched.get(id))?.owner || id;
  }

  _watchFolder(folder) {
    if (!this.timer || this.folderWatchers.has(folder)) return;
    try {
      const watcher = fs.watch(folder, { persistent: false }, (_, name) => {
        if (!name) this.lastScan = -Infinity;
        else if (/^rollout-[^/\\]+\.jsonl$/i.test(name)) this.changed.add(path.join(folder, name));
      });
      watcher.on('error', () => {
        watcher.close();
        this.folderWatchers.delete(folder);
        this.lastScan = -Infinity;
      });
      this.folderWatchers.set(folder, watcher);
    } catch { /* Periodic scans cover unavailable watchers. */ }
  }

  poll(now = Date.now()) {
    const folders = this._folders(now);
    for (const [folder, watcher] of this.folderWatchers) {
      if (!folders.includes(folder)) {
        watcher.close();
        this.folderWatchers.delete(folder);
      }
    }
    const files = this.changed;
    this.changed = new Set();
    const rescan = now - this.lastScan >= RESCAN_MS;
    if (rescan) this.lastScan = now;
    for (const folder of folders) {
      if (!rescan && this.folderWatchers.has(folder)) continue;
      let names;
      try { names = fs.readdirSync(folder); } catch (_) { continue; }
      this._watchFolder(folder);
      for (const name of names) {
        const match = /^rollout-.*-([0-9a-f-]{36})\.jsonl$/i.exec(name);
        if (!match) continue;
        const full = path.join(folder, name);
        const id = match[1].toLowerCase();
        if (rescan || this.index.get(id) !== full) files.add(full);
        this.index.set(id, full);
      }
    }
    for (const [full, session] of this.sessions) {
      const active = session.meter?.running && now - session.meter.lastEvent <= ACTIVE_MS;
      if (active || now - session.lastWatch < ACTIVE_MS || now - session.lastChange < RESCAN_MS) {
        files.add(full);
      } else if (now - session.lastChange >= ACTIVE_MS) {
        this._forget(full);
      }
    }
    for (const full of files) {
      try { this._readFile(full, now, true); } catch (e) { log('speed read error', path.basename(full), e.message); }
    }
  }

  _forget(full) {
    const id = this.sessions.get(full)?.id;
    if (this.watched.get(id) === full) this.watched.delete(id);
    this.sessions.delete(full);
  }

  _readFile(full, now, background = false) {
    let stat;
    try { stat = fs.statSync(full); } catch (e) {
      if (e.code === 'ENOENT') {
        this._forget(full);
        const id = path.basename(full, '.jsonl').slice(-36).toLowerCase();
        this._removeCompleted(id);
        if (this.index.get(id) === full) this.index.delete(id);
      }
      return;
    }
    let session = this.sessions.get(full);
    const watchedId = session && this.watched.get(session.id) === full ? session.id : '';
    const lastWatch = session?.lastWatch ?? -Infinity;
    if (session && (stat.size < session.size || stat.ino !== session.ino ||
        (stat.size === session.size && stat.mtimeMs !== session.mtime))) {
      this._removeCompleted(session.id);
      this._forget(full);
      session = null;
    }
    if (!session) {
      // Only an explicit selection or request needs a stale rollout's history.
      if (background && !watchedId && now - stat.mtimeMs > ACTIVE_MS) return;
      session = { offset: 0, id: '', meter: null, ino: stat.ino, lastWatch: -Infinity };
      this.sessions.set(full, session);
    }
    if (stat.size === session.size && stat.mtimeMs === session.mtime) return;
    session.lastChange = now;
    const fd = fs.openSync(full, 'r');
    try {
      let offset = session.offset;
      while (offset < stat.size) {
        const length = Math.min(stat.size - offset, BLOCK_SIZE);
        const buf = Buffer.allocUnsafe(length);
        const read = fs.readSync(fd, buf, 0, length, offset);
        if (read <= 0) break;
        const chunk = buf.subarray(0, read);
        const lastNewline = chunk.lastIndexOf(0x0a);
        if (lastNewline < 0) {
          // A huge attachment must not block all later token_count records.
          if (read < BLOCK_SIZE) break;
          offset += read;
          session.skipLine = true;
          continue;
        }
        offset += lastNewline + 1;
        let start = session.skipLine ? chunk.indexOf(0x0a) + 1 : 0;
        session.skipLine = false;
        while (start <= lastNewline) {
          const pos = chunk.indexOf(0x0a, start);
          const line = chunk.subarray(start, pos);
          start = pos + 1;
          this.acceptLine(session, line);
        }
      }
      session.offset = offset;
      session.size = stat.size;
      session.mtime = stat.mtimeMs;
      this._updateCompleted(session, now);
      if (watchedId && session.id === watchedId) {
        session.lastWatch = lastWatch;
        this.watched.set(watchedId, full);
      }
    } finally {
      fs.closeSync(fd);
    }
  }

  acceptLine(session, line) {
    if (!line) return;
    if (!session.meter) {
      if (!line.includes('"session_meta"')) return;
      try {
        const entry = JSON.parse(line);
        if (entry.type !== 'session_meta') return;
        const id = entry && entry.payload && typeof entry.payload.id === 'string' ? entry.payload.id.toLowerCase() : '';
        if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id)) return;
        session.id = id;
        // A Guardian review has its own rollout and turn IDs, even though it
        // uses the parent conversation's provider. Titles can be user-edited.
        if (entry.payload.thread_source === 'guardian_review' || entry.payload.source?.subagent?.other === 'guardian') {
          this.guardianThreads.add(id);
        }
        // Only an explicit subagent relationship joins a parent conversation.
        // A fork, or an unrelated chat sharing a session header, stays isolated.
        const parent = canonicalThreadId(entry.payload.parent_thread_id);
        const root = canonicalThreadId(entry.payload.session_id);
        if (entry.payload.source?.subagent && parent && parent !== id && root && root !== id) {
          session.owner = root;
        }
        session.meter = new TurnMeter(id);
      } catch (_) { /* ignore malformed line */ }
      return;
    }
    if (!line.includes('"event_msg"') && !line.includes('"turn_context"') && !line.includes('"token_usage_record"')) return;
    try { session.meter.accept(JSON.parse(line)); } catch (_) { /* ignore malformed line */ }
  }

  snapshot(now = Date.now(), selected, inFlight) {
    const out = {};
    for (const session of this.sessions.values()) {
      if (!session.meter || !session.id || this.guardianThreads.has(session.id)) continue;
      const m = session.meter;
      const active = m.running && now - m.lastEvent <= ACTIVE_MS;
      if (selected !== undefined && !active && session.id !== selected && !inFlight?.has(session.id)) continue;
      out[session.id] = m.snapshot(now, this.requestMeters.get(session.id));
      if (session.owner) out[session.id].ownerId = session.owner;
    }
    // A request ID alone is not evidence of a user conversation. The selected
    // thread can legitimately start streaming before its rollout is created.
    for (const id of selected === undefined ? this.requestMeters.keys() : [selected]) {
      if (out[id] || this.guardianThreads.has(id)) continue;
      const meter = this.requestMeters.get(id);
      if (meter) out[id] = { running: false, output: 0, ...meter.snapshot() };
    }
    return out;
  }

  start(intervalMs = 1000) {
    if (this.timer) return;
    this.timer = setInterval(() => { try { this.poll(); } catch (e) { log('speed poll error', e.message); } }, intervalMs);
    if (this.timer.unref) this.timer.unref();
    this.lastScan = -Infinity;
    this.poll();
  }

  stop() {
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
    for (const watcher of this.folderWatchers.values()) watcher.close();
    this.folderWatchers.clear();
    this.changed.clear();
  }
}

module.exports = { TurnMeter, RequestMeter, SpeedMeter, BLOCK_SIZE };
