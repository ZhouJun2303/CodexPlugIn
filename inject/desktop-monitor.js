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
  if (!value || value.version !== 1 || value.type !== 'open-thread') return null;
  const id = String(value.threadId || '').toLowerCase();
  const seq = Number(value.seq);
  if (!THREAD_ID.test(id) || !Number.isInteger(seq) || seq <= 0) return null;
  return { threadId: id, seq: seq };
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

module.exports = { resolveExe, args, start, alive, stop, navigationScript, parseCommand };
