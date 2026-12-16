'use strict';

const fs = require('fs');
const path = require('path');
const { log } = require('./util');
const { canonicalThreadId } = require('./thread-identity');

function readTokens(usage) {
  if (!usage || typeof usage !== 'object') return null;
  const v = usage.output_tokens;
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null;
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
    this.finalized = true;
  }

  _finalize(at) {
    if (this.finalized) return;
    const end = Math.max(this.started, Number.isFinite(at) ? at : (this.lastEvent || this.started));
    this.completedTokens += this.output;
    this.completedMs += Math.max(0, end - this.started);
    this.finalized = true;
  }

  accept(entry) {
    if (!entry || entry.type !== 'event_msg' || !entry.payload || typeof entry.payload.type !== 'string') return;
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
        this.previous = at;
        this.running = true;
        this.sampled = false;
        this.output = 0;
        this.turnId = id;
        this.finalized = false;
        break;
      case 'task_complete':
      case 'turn_complete':
        if (id == null || this.turnId == null || id === this.turnId) {
          this.running = false;
          this._finalize(at);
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
        const info = p.info;
        if (!info || typeof info !== 'object') break;
        const total = readTokens(info.total_token_usage);
        const last = readTokens(info.last_token_usage);
        let delta;
        if (this.cumulative != null && total != null && total >= this.cumulative) delta = total - this.cumulative;
        else if (last != null) delta = last;
        else if (this.cumulative == null && total != null) delta = total;
        if (total != null) this.cumulative = total;
        if (!this.running || delta == null || !(delta > 0) || at < this.previous) break;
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
    const cutoff = now - 60000;
    while (this.intervals.length && this.intervals[0].to <= cutoff) this.intervals.shift();
    let tokens = 0;
    for (const iv of this.intervals) {
      const fraction = iv.from >= cutoff ? 1 : (iv.to - cutoff) / (iv.to - iv.from);
      tokens += fraction * iv.tokens;
    }
    const span = Math.min(60, Math.max(1, (now - this.started) / 1000));
    return tokens / span;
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

function pad2(v) { return String(v).padStart(2, '0'); }

class SpeedMeter {
  constructor(codexHome) {
    this.codexHome = codexHome;
    this.sessions = new Map();
    this.watched = new Map();
    this.index = new Map();
    this.lastIndex = -Infinity;
    this.timer = null;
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
          const m = /^rollout-.*-([0-9a-f-]{36})\.jsonl$/i.exec(e.name);
          if (m) this.index.set(m[1].toLowerCase(), path.join(dir, e.name));
        }
      }
    };
    this.index.clear();
    visit(path.join(this.codexHome, 'archived_sessions'), 3);
    visit(path.join(this.codexHome, 'sessions'), 0);
    this.lastIndex = now;
    return this.index.keys();
  }

  // Rollouts stay in the creation date folder when an old thread is resumed.
  watch(id, now = Date.now()) {
    if (!id || this.watched.has(id)) return;
    for (const [file, session] of this.sessions) {
      if (session.id === id) { this.watched.set(id, file); return; }
    }
    if (now - this.lastIndex >= 30000) this.indexThreads(now);
    let file = this.index.get(id);
    // The first request can precede the next poll and the 30s history index.
    if (!file) {
      for (const dir of this._folders(now)) {
        let names;
        try { names = fs.readdirSync(dir); } catch { continue; }
        const name = names.find(n => n.startsWith('rollout-') && n.endsWith('-' + id + '.jsonl'));
        if (name) { file = path.join(dir, name); break; }
      }
    }
    if (!file) return;
    this._readFile(file, now);
    if (this.sessions.get(file)?.id === id) this.watched.set(id, file);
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

  poll(now = Date.now()) {
    const seen = new Set();
    for (const folder of this._folders(now)) {
      let names;
      try { names = fs.readdirSync(folder); } catch (_) { continue; }
      for (const name of names) {
        if (!name.startsWith('rollout-') || !name.endsWith('.jsonl')) continue;
        const full = path.join(folder, name);
        seen.add(full);
        try { this._readFile(full, now); } catch (e) { log('speed read error', name, e.message); }
      }
    }
    for (const [id, full] of this.watched) {
      if (seen.has(full)) continue;
      if (!fs.existsSync(full)) { this.watched.delete(id); continue; }
      seen.add(full);
      try { this._readFile(full, now); } catch (e) { log('history read error', e.message); }
    }
    for (const [full, session] of this.sessions) {
      if (!seen.has(full) && now - session.lastSeen > 3600000) this.sessions.delete(full);
    }
  }

  _readFile(full, now) {
    let stat;
    try { stat = fs.statSync(full); } catch (_) { return; }
    let session = this.sessions.get(full);
    if (!session) {
      session = { offset: 0, id: '', meter: null, lastSeen: now };
      this.sessions.set(full, session);
    }
    session.lastSeen = now;
    if (stat.size < session.offset) {
      session.offset = 0;
      session.skipLine = false;
      session.id = '';
      session.owner = '';
      session.meter = null;
    }
    if (stat.size === session.offset) return;
    const fd = fs.openSync(full, 'r');
    try {
      let offset = session.offset;
      while (offset < stat.size) {
        const length = Math.min(stat.size - offset, 4 * 1024 * 1024);
        const buf = Buffer.alloc(length);
        const read = fs.readSync(fd, buf, 0, length, offset);
        if (read <= 0) break;
        const chunk = buf.subarray(0, read);
        const lastNewline = chunk.lastIndexOf(0x0a);
        if (lastNewline < 0) {
          // A huge attachment must not block all later token_count records.
          if (read < 4 * 1024 * 1024) break;
          offset += read;
          session.skipLine = true;
          continue;
        }
        const text = chunk.subarray(0, lastNewline + 1).toString('utf8');
        offset += lastNewline + 1;
        let start = session.skipLine ? text.indexOf('\n') + 1 : 0;
        session.skipLine = false;
        for (;;) {
          const pos = text.indexOf('\n', start);
          if (pos < 0) break;
          const line = text.slice(start, pos).replace(/\r$/, '');
          start = pos + 1;
          this._acceptLine(session, line);
        }
      }
      session.offset = offset;
    } finally {
      fs.closeSync(fd);
    }
  }

  _acceptLine(session, line) {
    if (!line) return;
    if (!session.meter) {
      if (!line.includes('"session_meta"')) return;
      try {
        const entry = JSON.parse(line);
        if (entry.type !== 'session_meta') return;
        const id = entry && entry.payload && typeof entry.payload.id === 'string' ? entry.payload.id.toLowerCase() : '';
        if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id)) return;
        session.id = id;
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
    if (!line.includes('"event_msg"')) return;
    try { session.meter.accept(JSON.parse(line)); } catch (_) { /* ignore malformed line */ }
  }

  snapshot(now = Date.now()) {
    const out = {};
    for (const session of this.sessions.values()) {
      if (!session.meter || !session.id) continue;
      const m = session.meter;
      const active = m.running && now - m.lastEvent <= 600000;
      out[session.id] = {
        rate: active ? m.rate(now) : 0,
        avg: m.average(now),
        running: active,
        sampled: m.sampled,
        output: m.output,
        lastEvent: m.lastEvent,
      };
    }
    return out;
  }

  start(intervalMs = 1000) {
    if (this.timer) return;
    this.poll();
    this.timer = setInterval(() => { try { this.poll(); } catch (e) { log('speed poll error', e.message); } }, intervalMs);
    if (this.timer.unref) this.timer.unref();
  }

  stop() {
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
  }
}

module.exports = { TurnMeter, SpeedMeter };
