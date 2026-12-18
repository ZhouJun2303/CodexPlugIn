'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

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

async function writeTextAtomicAsync(file, text) {
  const fsPromises = fs.promises;
  await fsPromises.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  try {
    await fsPromises.writeFile(tmp, text, 'utf8');
    await fsPromises.rename(tmp, file);
  } catch (e) {
    try { await fsPromises.unlink(tmp); } catch (_) { /* ignore */ }
    throw e;
  }
}

async function writeJsonAtomicAsync(file, value) {
  await writeTextAtomicAsync(file, JSON.stringify(value, null, 2) + '\n');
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

// DPAPI fallback for when Electron's safeStorage binding is unavailable. The
// secret travels over stdin, never on the PowerShell command line.
const DPAPI_PREFIX = "Add-Type -AssemblyName System.Security; $ErrorActionPreference='Stop'; $b=[Convert]::FromBase64String([Console]::In.ReadToEnd().Trim()); $o=[System.Security.Cryptography.ProtectedData]::";
const DPAPI_PROTECT_CMD = DPAPI_PREFIX + "Protect($b,$null,[System.Security.Cryptography.DataProtectionScope]::CurrentUser); [Console]::Out.Write([Convert]::ToBase64String($o))";
const DPAPI_UNPROTECT_CMD = DPAPI_PREFIX + "Unprotect($b,$null,[System.Security.Cryptography.DataProtectionScope]::CurrentUser); [Console]::Out.Write([Convert]::ToBase64String($o))";

function runDpapi(command, input) {
  if (process.platform !== 'win32') return null;
  try {
    const res = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', command], {
      input,
      encoding: 'utf8',
      timeout: 15000,
      windowsHide: true,
    });
    if (res.status !== 0 || !res.stdout) return null;
    return res.stdout.trim() || null;
  } catch (_) {
    return null;
  }
}

function dpapiProtect(plain) {
  if (typeof plain !== 'string' || !plain) return null;
  return runDpapi(DPAPI_PROTECT_CMD, Buffer.from(plain, 'utf8').toString('base64'));
}

function dpapiUnprotect(cipherBase64) {
  if (!cipherBase64) return null;
  const out = runDpapi(DPAPI_UNPROTECT_CMD, cipherBase64);
  if (!out) return null;
  try { return Buffer.from(out, 'base64').toString('utf8'); } catch (_) { return null; }
}

// Repairs config paths left pointing at deleted temporary test copies
// (...\AppData\Local\Temp\cp-launch-*\app\resources) so they use the running app's resources.
function sanitizeStaleResourcePaths(text, resourcesPath) {
  if (!text || !resourcesPath) return text;
  try {
    const escapedRes = resourcesPath.replace(/\\/g, '\\\\');
    const doublePat = /[A-Za-z]:\\\\Users\\\\[^\\"\r\n]+\\\\AppData\\\\Local\\\\Temp\\\\cp-launch-[^\\"\r\n]+\\\\app\\\\resources/gi;
    const singlePat = /[A-Za-z]:\\Users\\[^\\'\r\n]+\\AppData\\Local\\Temp\\cp-launch-[^\\'\r\n]+\\app\\resources/gi;
    return text.replace(doublePat, () => escapedRes).replace(singlePat, () => resourcesPath);
  } catch (_) {
    return text;
  }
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
  writeTextAtomicAsync,
  writeJsonAtomicAsync,
  sha256Hex,
  randomToken,
  isPlainObject,
  codexHome,
  dpapiProtect,
  dpapiUnprotect,
  sanitizeStaleResourcePaths,
};
