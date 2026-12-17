'use strict';

const fs = require('fs');
const path = require('path');
const { log } = require('./util');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const CLIENT = 'client-new-thread:';
const FORWARD = 'client-thread-bindings-v1';
const REVERSE = 'thread-client-id-v1:local%3A';
const DRAFTS = 'draft-thread-identities-v1';

// A local sidebar key can contain a *client* UUID. Only Codex knows which
// rollout it became. Never strip an arbitrary host/prefix to get a UUID.
function localKey(value) {
  return typeof value === 'string' ? value.trim().toLowerCase()
    .replace(/^(?:codex:thread:)?local:(?:local:)?/, '') : '';
}

function canonicalThreadId(value) {
  const key = localKey(value);
  return UUID.test(key) ? key : '';
}

function clientThreadId(value) {
  const key = localKey(value);
  return key.startsWith(CLIENT) && UUID.test(key.slice(CLIENT.length)) ? key : '';
}

function openReadOnly(file) {
  // The desktop app bundles better-sqlite3. Standalone Node can use its built-in driver.
  let Database;
  try { Database = require('better-sqlite3'); } catch {
    return new (require('node:sqlite').DatabaseSync)(file, { readOnly: true, timeout: 50 });
  }
  return new Database(file, { readonly: true, fileMustExist: true, timeout: 50 });
}

class ThreadIdentities {
  constructor(home) {
    this.file = path.join(home, '.codex-global-state.sqlite');
    this.aliases = new Map();
    this.drafts = new Set();
    this.lastRead = -Infinity;
    this.lastCheck = -Infinity;
  }

  // Codex may commit to the WAL without touching the main database file.
  // An idle draft should not reopen SQLite and parse every binding twice a second.
  fingerprint() {
    return [this.file, this.file + '-wal'].map(file => {
      const stat = fs.statSync(file, { throwIfNoEntry: false });
      return stat ? [stat.ino, stat.size, stat.mtimeMs].join(':') : '-';
    }).join('/');
  }

  // Mirror Codex's client-thread-bindings-v1 lookup and its reverse-key
  // fallback. Query only identity records, and never retain an open DB handle.
  refresh() {
    if (!fs.existsSync(this.file)) {
      this.aliases.clear();
      this.drafts.clear();
      return;
    }
    const db = openReadOnly(this.file);
    const next = new Map();
    const drafts = new Set();
    function add(client, thread) {
      const key = clientThreadId(client);
      const id = canonicalThreadId(thread);
      if (!key || !id) return;
      next.set(key, next.has(key) && next.get(key) !== id ? null : id);
    }
    try {
      const rows = db.prepare('SELECT key, value FROM settings WHERE key IN (?, ?) OR key GLOB ?')
        .all(FORWARD, DRAFTS, REVERSE + '*');
      for (const { key, value } of rows) {
        let data;
        try { data = JSON.parse(value); } catch { continue; }
        if (key === DRAFTS) {
          for (const name of ['new-conversation', 'panel-new-conversation']) {
            const draft = clientThreadId(data?.[name]);
            if (draft) drafts.add(draft);
          }
        } else if (key === FORWARD) {
          for (const [client, thread] of Object.entries(data || {})) add(client, thread);
        } else add(data, key.slice(REVERSE.length));
      }
    } finally { db.close(); }
    this.aliases = next;
    this.drafts = drafts;
  }

  lookup(client, force = false) {
    const key = clientThreadId(client);
    if (!key) return '';
    const now = Date.now();
    if (force || (now - this.lastCheck >= 400 && (!this.aliases.get(key) || this.failed || now - this.lastRead >= 30000))) {
      this.lastCheck = now;
      try {
        const stamp = this.fingerprint();
        if (force || this.failed || stamp !== this.stamp || now - this.lastRead >= 30000) {
          this.refresh();
          this.stamp = stamp;
          this.lastRead = now;
          this.failed = false;
        }
      } catch (err) {
        if (!this.failed) log('thread identity lookup failed', err.code || err.message);
        this.failed = true;
      }
    }
    return this.failed ? null : this.aliases.has(key) ? this.aliases.get(key) : '';
  }
}

module.exports = { canonicalThreadId, clientThreadId, ThreadIdentities };
