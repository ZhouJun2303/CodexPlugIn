'use strict';

// Real logic injected into Codex's Electron main process. Runs inside app.asar
// (.codex-plugin/). Responsibilities:
//   - overlay ~/.codex/config.toml while Codex runs so model traffic goes to
//     the local gateway (restored on exit);
//   - route every request to the provider bound to its conversation;
//   - store providers / bindings (API keys encrypted with Electron safeStorage);
//   - track output token speed from rollout logs;
//   - inject the renderer UI (sidebar entry + panel + HUD).

const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

const util = require('./util');
const { parseTomlSafe } = require('./toml');
const { analyzeConfig } = require('./provider-parse');
const overlay = require('./config-overlay');
const { ProviderStore, ORIGINAL_ID } = require('./provider-store');
const ccswitch = require('./ccswitch');
const router = require('./router');
const { createGateway } = require('./gateway');
const { SpeedMeter } = require('./speed');
const { installUiHooks } = require('./ui-inject');

function profileDataDir(home) {
  const normal = (p) => path.resolve(p).toLowerCase();
  const primary = path.join(require('os').homedir(), '.codex');
  if (normal(primary) === normal(home)) return util.DATA_DIR;
  return path.join(util.DATA_DIR, 'profiles', util.sha256Hex(normal(home)).slice(0, 24));
}
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

let started = false;

function start() {
  if (started) return;
  started = true;

  let electron;
  try { electron = require('electron'); } catch (e) { util.log('electron unavailable', e.message); return; }
  const app = electron.app;
  if (!app) return;

  const codexHome = util.codexHome();
  const dataDir = profileDataDir(codexHome);
  let port = 0;
  const configFile = path.join(codexHome, 'config.toml');
  const authFile = path.join(codexHome, 'auth.json');
  const originalBackupFile = path.join(dataDir, 'original-config.toml');
  const overlayStateFile = path.join(dataDir, 'overlay-state.json');

  const token = util.randomToken(16);
  const localToken = util.randomToken(16);

  const state = {
    gateway: { ok: false, port, error: '' },
    overlayOk: false,
    overlayError: '',
    notice: null,
    ccPreview: null,
  };
  const pending = { analysis: null };

  let store = null;
  let storeReadyError = '';
  let originalConfigText = null;
  let originalConfigExisted = false;
  let lastAppliedText = null;
  let restored = false;
  let configTimer = null;
  let watcher = null;
  let speed = null;
  let gateway = null;
  let uiHooks = null;

  function setNotice(msg) {
    state.notice = { msg: String(msg || ''), at: Date.now() };
    util.log('notice:', msg);
  }

  function ensureStore() {
    if (store) return store;
    throw new Error(storeReadyError || '插件尚未初始化完成');
  }

  // Read once on startup and when provider settings change, never on the UI timer.
  function refreshCcSwitch(explicit = false) {
    const preview = ccswitch.publicPreview(ccswitch.preview(store));
    state.ccPreview = preview.available || explicit || state.ccPreview ? preview : null;
    if (explicit && !preview.available) setNotice(preview.error);
  }

  // ---------- config.toml overlay ----------

  function readConfigRaw() {
    try { return fs.readFileSync(configFile, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
  }

  function writeConfigAtomically(text) {
    util.ensureDir(path.dirname(configFile));
    util.writeTextAtomic(configFile, text);
  }

  function restoreConfigSync() {
    if (restored) return;
    restored = true;
    try {
      if (originalConfigText === null) return;
      const current = readConfigRaw();
      if (current !== lastAppliedText) {
        util.log('config changed on disk, will not overwrite');
        return;
      }
      if (originalConfigExisted) {
        writeConfigAtomically(originalConfigText);
        util.log('config.toml restored on exit');
      } else {
        try { fs.unlinkSync(configFile); util.log('config.toml removed on exit (did not exist before)'); } catch (_) { /* ignore */ }
      }
    } catch (e) {
      util.log('restore config failed', e.message);
    }
  }

  function applyConfigOverlay(reason) {
    const raw = readConfigRaw();
    let baseText;
    let existed;
    if (raw !== null && overlay.hasManagedSection(raw)) {
      const previous = util.readJson(overlayStateFile, {});
      if (!previous.appliedHash || previous.appliedHash !== util.sha256Hex(raw))
        throw new Error('配置已变化或存在旧版接管记录，请先恢复');
      if (previous.pid && previous.pid !== process.pid) {
        try { process.kill(previous.pid, 0); }
        catch (err) { if (err.code === 'ESRCH') previous.pid = null; }
        if (previous.pid) throw new Error('该配置目录正由另一个实例使用');
      }
      existed = previous.existed;
      baseText = existed ? util.readText(originalBackupFile) : '';
      if (baseText === null || util.sha256Hex(baseText) !== previous.originalHash)
        throw new Error('原始配置备份损坏，未接管');
    } else if (raw === null) {
      baseText = '';
      existed = false;
    } else {
      baseText = raw;
      existed = true;
    }

    const parsed = parseTomlSafe(baseText);
    if (!parsed.ok) throw new Error('config.toml 解析失败：' + (parsed.error && parsed.error.message));
    let authJson = null;
    try {
      const authRaw = util.readText(authFile);
      authJson = authRaw ? JSON.parse(authRaw) : null;
    } catch (_) { authJson = null; }
    const analysis = analyzeConfig(parsed.value, authJson, process.env);
    pending.analysis = analysis;
    if (store) {
      store.setRuntimeProviders(analysis.original, analysis.candidates);
      refreshCcSwitch();
    }

    const next = overlay.applyOverlay(baseText, { port, token, localToken, mode: analysis.overlayMode });
    const check = parseTomlSafe(next);
    if (!check.ok) throw new Error('注入后的 config.toml 校验失败：' + (check.error && check.error.message));
    if (analysis.original.kind === 'api_key' && !analysis.original.key) {
      util.log('warning: original api_key provider has no resolvable key');
    }
    if (existed) util.writeTextAtomic(originalBackupFile, baseText);
    util.writeJsonAtomic(overlayStateFile, { existed, modelProvider: analysis.modelProvider, at: Date.now(),
      pid: process.pid, originalHash: util.sha256Hex(baseText), appliedHash: util.sha256Hex(next) });
    writeConfigAtomically(next);
    originalConfigText = baseText;
    originalConfigExisted = existed;
    lastAppliedText = next;

    state.overlayOk = true;
    state.overlayError = '';
    util.log(`config overlay applied (${reason || 'startup'}) mode=${analysis.overlayMode} provider=${analysis.modelProvider} upstream=${analysis.original.baseUrl}`);
  }

  function onConfigChanged() {
    if (restored) return;
    clearTimeout(configTimer);
    configTimer = setTimeout(() => {
      try {
        const cur = readConfigRaw();
        if (cur === null || restored) return;
        if (cur === lastAppliedText) return;
        if (overlay.hasManagedSection(cur)) throw new Error('配置已被外部编辑，请检查后再恢复');
        util.log('config.toml changed externally; re-applying overlay');
        applyConfigOverlay('external-change');
        setNotice('检测到 config.toml 被外部修改，已重新接管；切换供应商请使用 Codex 插件面板。');
      } catch (e) {
        util.log('config watch re-apply failed', e.message);
        state.overlayError = e.message;
      }
    }, 250);
    if (configTimer.unref) configTimer.unref();
  }

  function activateOverlay() {
    try {
      applyConfigOverlay('startup');
      try {
        watcher = fs.watch(codexHome, (eventType, filename) => {
          if (!filename || String(filename).toLowerCase() === 'config.toml') onConfigChanged();
        }).on('error', (e) => util.log('config watch error', e.message));
      } catch (e) {
        util.log('config watch unavailable', e.message);
      }
    } catch (e) {
      state.overlayOk = false;
      state.overlayError = e.message;
      util.log('overlay failed:', e.stack || e.message);
    }
  }

  app.on('will-quit', restoreConfigSync);
  process.on('exit', restoreConfigSync);

  // ---------- gateway ----------

  function resolveRoute(headers) {
    const s = ensureStore();
    const route = router.resolveRoute(s, headers);
    if (speed && route.threadId) speed.watch(route.threadId);
    return route;
  }

  gateway = createGateway({ port, token, resolveRoute });
  const listening = gateway.start();

  // ---------- speed meter ----------

  speed = new SpeedMeter(codexHome);

  // ---------- UI / state ----------

  function snapshot() {
    const all = speed ? speed.snapshot() : {};
    for (const id of gateway.activeThreads()) {
      all[id] = { ...all[id], running: true };
    }
    return all;
  }

  function buildState(entry) {
    const threadId = entry && entry.threadId ? entry.threadId : '';
    if (threadId) speed.watch(threadId);
    const speeds = snapshot();
    let binding = '';
    let defaultProviderId = ORIGINAL_ID;
    let providers = [];
    if (store) {
      const view = ccswitch.providerView(store, state.ccPreview, threadId);
      binding = view.bindingProviderId;
      defaultProviderId = view.defaultProviderId;
      providers = view.providers;
    } else if (pending.analysis) {
      providers = [pending.analysis.original, ...(pending.analysis.candidates || [])].map((p) => ({
        id: p.id, name: p.name, kind: p.kind, source: p.source || 'original', baseUrl: p.baseUrl, host: '',
        maskedKey: p.kind === 'api_key' && p.key ? `${p.key.slice(0, 4)}…${p.key.slice(-4)}` : '',
        isOriginal: p.id === ORIGINAL_ID, isDefault: p.id === ORIGINAL_ID,
      }));
    }
    const speedFor = threadId && speeds[threadId] ? speeds[threadId] : null;
    const activeThreads = Object.entries(speeds)
      .filter(([, v]) => v.running)
      .map(([id, v]) => ({ id, rate: v.rate, sampled: v.sampled }));
    return {
      v: 2,
      pending: !!entry.pending,
      ts: Date.now(),
      threadId,
      bindingProviderId: binding || '',
      defaultProviderId,
      providers,
      speed: speedFor,
      activeThreads,
      prefs: store ? store.settings : { hudVisible: true, entrySpeedVisible: true },
      ccSwitch: state.ccPreview,
      status: {
        gatewayOk: state.gateway.ok,
        gatewayPort: port,
        gatewayError: state.gateway.error,
        overlayOk: state.overlayOk,
        overlayError: state.overlayError,
        notice: state.notice,
        ready: !!store,
        storeError: storeReadyError,
        appVersion: typeof app.getVersion === 'function' ? app.getVersion() : '',
      },
    };
  }

  function handleDrain(drained, entry) {
    const actions = Array.isArray(drained.actions) ? drained.actions : [];
    for (const action of actions) {
      if (!action || typeof action !== 'object' || typeof action.type !== 'string') continue;
      try {
        handleAction(action, entry);
      } catch (e) {
        util.log('action failed', action.type, e.message);
        setNotice(e.message || String(e));
      }
    }
  }

  function providerName(id) {
    const s = store;
    if (!s) return id;
    if (id === ORIGINAL_ID) {
      const original = ccswitch.providerView(s, state.ccPreview).providers.find((p) => p.isOriginal);
      if (original) return original.name;
    }
    const p = s.getProvider(id);
    return p ? p.name : id;
  }

  function handleAction(action, entry) {
    const s = ensureStore();
    switch (action.type) {
      case 'bindThread': {
        const thread = String(action.threadId || entry.threadId || '').toLowerCase();
        if (!UUID_RE.test(thread)) throw new Error('当前没有可绑定的对话');
        const providerId = String(action.providerId || '');
        if (entry.pending || thread !== entry.threadId) throw new Error('当前对话已变化，请重新选择');
        speed.watch(thread);
        const snap = snapshot();
        if (snap[thread] && snap[thread].running) {
          throw new Error('当前对话正在生成中，请等待对话停止后再切换供应商');
        }
        if (!providerId) {
          s.bindThread(thread, '');
          setNotice(`已恢复为默认供应商「${providerName(s.defaultProviderId)}」`);
        } else {
          if (!s.getProvider(providerId)) throw new Error('目标供应商不存在');
          s.bindThread(thread, providerId);
          // New conversations default to the most recently selected URL + API key.
          s.setDefaultProvider(providerId);
          setNotice(`当前对话已切换到「${providerName(providerId)}」，新对话将默认使用该供应商`);
        }
        break;
      }
      case 'setDefaultProvider': {
        if (entry.pending) throw new Error('正在识别对话，请稍后重试');
        const id = String(action.providerId || '');
        s.setDefaultProvider(id);
        setNotice(`新对话默认供应商已设为「${providerName(id)}」`);
        break;
      }
      case 'addProvider': {
        const p = s.addProvider({ name: action.name, baseUrl: action.baseUrl, apiKey: action.apiKey, headers: action.headers, query: action.query });
        refreshCcSwitch();
        setNotice(`已添加供应商「${p.name}」`);
        break;
      }
      case 'updateProvider': {
        const p = s.updateProvider(String(action.id || ''), action.patch || action);
        refreshCcSwitch();
        setNotice(`已更新供应商「${p.name}」`);
        break;
      }
      case 'deleteProvider': {
        const id = String(action.id || '');
        const name = providerName(id);
        s.deleteProvider(id);
        refreshCcSwitch();
        setNotice(`已删除供应商「${name}」`);
        break;
      }
      case 'ccSwitchPreview': {
        refreshCcSwitch(true);
        break;
      }
      case 'importCcSwitch': {
        const ids = Array.isArray(action.ids) ? action.ids.map(String) : [];
        const res = ccswitch.importSelected(s, ids);
        state.ccPreview = ccswitch.publicPreview(res.result);
        setNotice(`已从 CC Switch 导入 ${res.imported} 个供应商${res.skipped ? `，跳过 ${res.skipped} 个` : ''}`);
        break;
      }
      case 'setPrefs': {
        s.setPrefs(action.prefs || {});
        break;
      }
      default:
        util.log('unknown action', action.type);
    }
  }

  function getUiScript() {
    const base = __dirname;
    const css = fs.readFileSync(path.join(base, 'ui.css'), 'utf8');
    const js = fs.readFileSync(path.join(base, 'ui.js'), 'utf8');
    return `(function(){try{var __CODEX_PLUGIN_CSS=${JSON.stringify(css)};\n${js}\n}catch(e){console.error('[codex-plugin] ui error',e)}})();`;
  }

  uiHooks = installUiHooks({ app, log: util.log, getUiScript, onDrain: handleDrain, buildState });
  uiHooks.install();

  // ---------- ready ----------

  app.whenReady().then(async () => {
    try {
      let safeStorage = null;
      try {
        safeStorage = electron.safeStorage || null;
        if (safeStorage && typeof safeStorage.isEncryptionAvailable !== 'function') safeStorage = null;
        if (safeStorage && !safeStorage.isEncryptionAvailable()) safeStorage = null;
      } catch (e) {
        util.log('safeStorage unavailable, using DPAPI fallback:', e.message);
        safeStorage = null;
      }
      store = new ProviderStore({ dataDir, safeStorage, isBusy: (id) =>
        Object.entries(snapshot()).some(([thread, info]) => info.running &&
          (store.getBinding(thread) || store.defaultProviderId) === id) });
      const res = await listening;
      if (restored) { await gateway.stop(); return; }
      state.gateway.ok = res.ok;
      if (res.ok) {
        port = res.port;
        state.gateway.port = port;
        activateOverlay();
      } else {
        state.gateway.error = res.error;
        setNotice('本地网关启动失败：' + res.error);
      }
      if (pending.analysis) store.setRuntimeProviders(pending.analysis.original, pending.analysis.candidates);
      refreshCcSwitch();
      util.log('store ready: providers=', store.providers.length, 'default=', store.defaultProviderId, 'settings=', JSON.stringify(store.settings));
    } catch (e) {
      await gateway.stop();
      restoreConfigSync();
      storeReadyError = e.message;
      util.log('store init failed', e.stack || e.message);
    }
    try { speed.start(1000); } catch (e) { util.log('speed start failed', e.message); }
    util.log('plugin ready: electron=', process.versions.electron, 'chrome=', process.versions.chrome, 'userData=', (function () { try { return app.getPath('userData'); } catch (_) { return '?'; } })());
  }).catch((e) => util.log('whenReady failed', e.message));

  app.on('will-quit', () => {
    clearTimeout(configTimer);
    if (watcher) watcher.close();
    if (uiHooks) uiHooks.stop();
    try { if (speed) speed.stop(); } catch (_) { /* ignore */ }
    try { if (gateway) gateway.stop(); } catch (_) { /* ignore */ }
    try { restoreConfigSync(); } catch (_) { /* ignore */ }
    util.log('plugin exiting; config restored');
  });
}

module.exports = { start, profileDataDir };
