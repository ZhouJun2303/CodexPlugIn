'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const HOME = os.homedir();
const LOCAL_APP_DATA = process.env.LOCALAPPDATA || path.join(HOME, 'AppData', 'Local');
const DATA_DIR = path.join(LOCAL_APP_DATA, 'CodexPlugIn');
const LOG_DIR = path.join(DATA_DIR, 'logs');
const LOG_FILE = path.join(LOG_DIR, 'runtime.log');
const MAX_LOG_BYTES = 2 * 1024 * 1024;

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function log(...args) {
  try {
    ensureDir(LOG_DIR);
    try {
      if (fs.statSync(LOG_FILE).size > MAX_LOG_BYTES) {
        fs.renameSync(LOG_FILE, LOG_FILE + '.1');
      }
    } catch (_) { /* first write */ }
    const text = args.map((a) => {
      if (a instanceof Error) return a.stack || String(a);
      if (typeof a === 'string') return a;
      try { return JSON.stringify(a); } catch (_) { return String(a); }
    }).join(' ');
    fs.appendFileSync(LOG_FILE, `${new Date().toISOString()} [pid ${process.pid}] ${text}\n`);
  } catch (_) { /* logging must never break the host */ }
}

function readText(file, fallback = null) {
  try { return fs.readFileSync(file, 'utf8'); } catch (_) { return fallback; }
}

function writeTextAtomic(file, text) {
  ensureDir(path.dirname(file));
  const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  fs.writeFileSync(tmp, text, 'utf8');
  try {
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch (_) { /* ignore */ }
    throw e;
  }
}

function readJson(file, fallback) {
  try {
    const raw = fs.readFileSync(file, 'utf8');
    return JSON.parse(raw);
  } catch (_) {
    return fallback;
  }
}

function writeJsonAtomic(file, value) {
  writeTextAtomic(file, JSON.stringify(value, null, 2) + '\n');
}

function sha256Hex(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function randomToken(bytes = 16) {
  return crypto.randomBytes(bytes).toString('hex');
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function codexHome() {
  const env = process.env.CODEX_HOME;
  return env && env.trim() ? path.resolve(env.trim()) : path.join(HOME, '.codex');
}

module.exports = {
  HOME,
  LOCAL_APP_DATA,
  DATA_DIR,
  LOG_DIR,
  LOG_FILE,
  ensureDir,
  log,
  readText,
  writeTextAtomic,
  readJson,
  writeJsonAtomic,
  sha256Hex,
  randomToken,
  isPlainObject,
  codexHome,
};
