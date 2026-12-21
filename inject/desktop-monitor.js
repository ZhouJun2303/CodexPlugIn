'use strict';

const path = require('path');

function resolveExe({ env, dataDir, exists } = {}) {
  const configured = env && env.CODEXPLUGIN_MONITOR_EXE;
  if (configured && exists(configured)) return configured;
  if (!dataDir) return '';
  const bundled = path.join(dataDir, 'CodexMonitor.exe');
  if (exists(bundled)) return bundled;
  return '';
}

function args(parentPid, dataDir) {
  return ['--parent', String(parentPid), '--data', dataDir];
}

function start({ exe, parentPid, dataDir, spawn } = {}) {
  let child;
  try {
    child = spawn(exe, args(parentPid, dataDir), {
      windowsHide: true,
      stdio: 'ignore',
      detached: false,
    });
  } catch (_) {
    return null;
  }
  try {
    if (child && typeof child.unref === 'function') child.unref();
    if (child && typeof child.on === 'function') child.on('error', () => { /* handled by alive/restart loop */ });
  } catch (_) { /* a live child still counts if unref fails */ }
  return child;
}

function alive(child) {
  return !!child && child.exitCode === null && child.signalCode == null && child.killed !== true;
}

const THREAD_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function navigationScript(threadId) {
  const id = String(threadId || '').toLowerCase();
  if (!THREAD_ID.test(id)) return '';
  return "(function(){try{window.dispatchEvent(new MessageEvent('message',{origin:window.location.origin,source:window,data:{type:'navigate-to-route',path:'/local/" +
    id + "?hostId=local',threadSelection:{kind:'local',hostId:'local',conversationId:'" + id + "'}}}));}catch(e){}})()";
}

function parseCommand(value) {
  if (!value || value.version !== 1) return null;
  const seq = Number(value.seq);
  if (!Number.isSafeInteger(seq) || seq <= 0) return null;
  const id = String(value.threadId || '').toLowerCase();
  if (value.type === 'open-thread' && THREAD_ID.test(id)) return { threadId: id, seq };
  if (value.type === 'browse') return { type: 'browse', seq };
  if (typeof value.threadId !== 'string' || (id && !THREAD_ID.test(id))) return null;
  if (value.type === 'provider') return { type: 'provider', threadId: id, seq };
  if (value.type === 'effort' && ['auto', 'none', 'low', 'high', 'max'].includes(value.effort))
    return { type: 'effort', threadId: id, effort: value.effort, seq };
  return null;
}

function commandScript(command) {
  if (!command.type) return navigationScript(command.threadId);
  return 'window.__codexPluginMonitor?.(' + JSON.stringify(command) + ')';
}

function windowVisible(wc) {
  try {
    if (!wc || wc.isDestroyed?.() || !/^app:\/\/-\//.test(wc.getURL())) return false;
    const owner = wc.getOwnerBrowserWindow?.();
    if (!owner) {
      // BrowserView-backed Codex windows may not expose an owner BrowserWindow.
      // Their web contents are attached only while the app surface is alive.
      return typeof wc.isVisible === 'function' ? wc.isVisible() : true;
    }
    return !owner.isDestroyed?.() && owner.isVisible() && !owner.isMinimized();
  } catch (_) { return false; }
}

function anyWindowVisible(attached) {
  if (!attached) return false;
  for (const entry of attached.values()) {
    if (windowVisible(entry.wc)) return true;
  }
  return false;
}

function stop(child, controlFile) {
  try {
    require('./util').writeJsonAtomic(controlFile, {
      version: 1,
      display: 'codex',
      pid: child && child.pid || 0,
      updatedAt: Date.now(),
    });
  } catch (_) { /* missing directory or unwritable control file */ }
  try {
    if (child && typeof child.kill === 'function') child.kill();
  } catch (_) { /* already exited */ }
}

module.exports = { windowVisible, anyWindowVisible, resolveExe, args, start, alive, stop, navigationScript, commandScript, parseCommand };
