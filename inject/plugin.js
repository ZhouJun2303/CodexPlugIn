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
const { spawn } = require('child_process');
const { isDeepStrictEqual } = require('util');

const util = require('./util');
const { parseTomlSafe } = require('./toml');
const { analyzeConfig } = require('./provider-parse');
const overlay = require('./config-overlay');
const { ProviderStore, ORIGINAL_ID } = require('./provider-store');
const ccswitch = require('./ccswitch');
const router = require('./router');
const { ThreadIdentities, canonicalThreadId, clientThreadId } = require('./thread-identity');
const { createGateway } = require('./gateway');
const { SpeedMeter } = require('./speed');
const { ThreadHistory } = require('./thread-history');
const { installUiHooks } = require('./ui-inject');
const monitorBridge = require('./monitor');
const desktopMonitor = require('./desktop-monitor');
const hudView = require('./hud');
const reasoningPolicy = require('./reasoning');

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
  const identities = new ThreadIdentities(codexHome);
  const dataDir = profileDataDir(codexHome);
  let port = 0;
  const configFile = path.join(codexHome, 'config.toml');
  const authFile = path.join(codexHome, 'auth.json');
  const originalBackupFile = path.join(dataDir, 'original-config.toml');
  const pendingConfigBackupFile = path.join(dataDir, 'original-config.next.toml');
  const overlayStateFile = path.join(dataDir, 'overlay-state.json');
  const monitorControlFile = path.join(util.DATA_DIR, 'monitor-control.json');
  const monitorUiFile = path.join(util.DATA_DIR, 'monitor-ui.json');

  const token = util.randomToken(16);
  const localToken = util.randomToken(16);

  const state = {
    gateway: { ok: false, port, error: '' },
    overlayOk: false,
    overlayError: '',
    notice: null,
    ccPreview: null,
    ccRevision: 0,
    codexDefaults: {},
  };
  const seenThreads = new Set();
  const retiredTurns = new Map();
  const MAX_RETIRED_TURNS = 32;
  const MAX_RETIRED_THREADS = 512;
  const requestProfiles = new Map();

  let store = null;
  let storeReadyError = '';
  let originalConfigText = null;
  let originalConfigExisted = false;
  let lastAppliedText = null;
  let restored = false;
  // Older Electron/vm hosts may not expose a global AbortController. The
  // preference writer already treats an absent signal as uncancellable, so
  // keep startup compatible while using real cancellation when available.
  const preferenceAbort = typeof AbortController === 'function'
    ? new AbortController()
    : { signal: undefined, abort() {} };
  let configTimer = null;
  let watcher = null;
  let speed = null;
  let gateway = null;
  let uiHooks = null;
  let monitorPublisher = null;
  let desktopChild = null;
  let desktopControlActive = false;
  let desktopTimer = null;
  let desktopMissingNoted = false;
  let commandWatcher = null;
  let lastCommandSeq = 0;
  let currentMonitorThreadId = '';
  let currentPicker = {};
  let currentTheme = 'light';
  let monitorWindowId;

  function setNotice(msg) {
    state.notice = { msg: String(msg || ''), at: Date.now() };
    util.log('notice:', msg);
  }

  function ensureStore() {
    if (store) return store;
    throw new Error(storeReadyError || '插件尚未初始化完成');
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
      if (current === null || !overlay.hasManagedSection(current)) return;
      // A final settings save can land during the watcher's debounce interval.
      const base = overlay.recoverOverlay(current, originalConfigText, util.sha256Hex(lastAppliedText));
      if (readConfigRaw() !== current) throw new Error('恢复时配置已变化');
      if (originalConfigExisted || base.length) {
        writeConfigAtomically(base);
        util.log('config.toml restored on exit');
      } else {
        try { fs.unlinkSync(configFile); util.log('config.toml removed on exit (did not exist before)'); } catch (_) { /* ignore */ }
      }
    } catch (e) {
      util.log('restore config failed', e.message);
    }
  }

  function applyConfigOverlay(reason, raw = readConfigRaw()) {
    let baseText;
    let existed;
    let priorDescriptor = null;
    if (raw !== null && overlay.hasManagedSection(raw)) {
      const previous = util.readJson(overlayStateFile, {});
      if (!previous.appliedHash || typeof previous.existed !== 'boolean')
        throw new Error('配置已变化或存在旧版接管记录，请先恢复');
      if (previous.pid && previous.pid !== process.pid) {
        try { process.kill(previous.pid, 0); }
        catch (err) { if (err.code === 'ESRCH') previous.pid = null; }
        if (previous.pid) throw new Error('该配置目录正由另一个实例使用');
      }
      const candidates = [];
      if (previous.pending && typeof previous.pending === 'object' &&
          previous.pending.appliedHash && typeof previous.pending.existed === 'boolean') {
        candidates.push({
          existed: previous.pending.existed,
          originalHash: previous.pending.originalHash,
          appliedHash: previous.pending.appliedHash,
          backupFile: pendingConfigBackupFile,
          pending: true,
        });
      }
      candidates.push({
        existed: previous.existed,
        originalHash: previous.originalHash,
        appliedHash: previous.appliedHash,
        backupFile: originalBackupFile,
        pending: false,
      });
      let chosen = null;
      let lastError = null;
      for (const candidate of candidates) {
        try {
          if (!candidate.originalHash || typeof candidate.originalHash !== 'string')
            throw new Error('配置恢复记录无效，未接管');
          const backupText = candidate.existed ? util.readText(candidate.backupFile) : '';
          if (backupText === null || util.sha256Hex(backupText) !== candidate.originalHash)
            throw new Error('原始配置备份损坏，未接管');
          if (lastAppliedText !== null && (candidate.appliedHash !== util.sha256Hex(lastAppliedText) ||
              backupText !== originalConfigText)) throw new Error('配置恢复记录已变化，未接管');
          const recovered = overlay.recoverOverlay(raw, backupText, candidate.appliedHash);
          chosen = { candidate, baseText: recovered, backupText };
          break;
        } catch (e) { lastError = e; }
      }
      if (!chosen) throw lastError || new Error('配置已变化或存在旧版接管记录，请先恢复');
      baseText = chosen.baseText;
      existed = chosen.candidate.existed || baseText.length > 0;
      if (chosen.candidate.pending) {
        // Finish an interrupted apply before staging the next transaction.
        if (chosen.candidate.existed) util.writeTextAtomic(originalBackupFile, chosen.backupText);
        util.writeJsonAtomic(overlayStateFile, {
          existed: chosen.candidate.existed, modelProvider: previous.modelProvider, at: Date.now(), pid: process.pid,
          originalHash: chosen.candidate.originalHash, appliedHash: chosen.candidate.appliedHash,
        });
        try { fs.unlinkSync(pendingConfigBackupFile); } catch (_) { /* ignore */ }
      }
      priorDescriptor = {
        existed: chosen.candidate.existed,
        originalHash: chosen.candidate.originalHash,
        appliedHash: chosen.candidate.appliedHash,
      };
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
    const next = overlay.applyOverlay(baseText, { port, token, localToken, mode: analysis.overlayMode });
    const check = parseTomlSafe(next);
    if (!check.ok) throw new Error('注入后的 config.toml 校验失败：' + (check.error && check.error.message));
    if (check.value.model_provider !== overlay.PROVIDER_ID || !check.value.model_providers?.[overlay.PROVIDER_ID])
      throw new Error('无法安全设置顶层供应商，未覆盖配置');
    if (analysis.original.kind === 'api_key' && !analysis.original.key) {
      util.log('warning: original api_key provider has no resolvable key');
    }
    if (readConfigRaw() !== raw) throw new Error('接管时配置已变化');
    const nextDescriptor = {
      existed,
      originalHash: util.sha256Hex(baseText),
      appliedHash: util.sha256Hex(next),
    };
    const modelProvider = analysis.modelProvider;
    if (priorDescriptor) {
      // Keep the old committed record valid while staging the new one, so a
      // crash before or after config.toml is written can recover either side.
      if (nextDescriptor.existed) util.writeTextAtomic(pendingConfigBackupFile, baseText);
      else { try { fs.unlinkSync(pendingConfigBackupFile); } catch (_) { /* ignore */ } }
      util.writeJsonAtomic(overlayStateFile, {
        existed: priorDescriptor.existed, modelProvider, at: Date.now(), pid: process.pid,
        originalHash: priorDescriptor.originalHash, appliedHash: priorDescriptor.appliedHash,
        pending: nextDescriptor,
      });
      if (next !== raw) writeConfigAtomically(next);
      originalConfigText = baseText;
      originalConfigExisted = existed;
      lastAppliedText = next;
      if (nextDescriptor.existed) util.writeTextAtomic(originalBackupFile, baseText);
      util.writeJsonAtomic(overlayStateFile, {
        existed, modelProvider, at: Date.now(), pid: process.pid,
        originalHash: nextDescriptor.originalHash, appliedHash: nextDescriptor.appliedHash,
      });
      try { fs.unlinkSync(pendingConfigBackupFile); } catch (_) { /* ignore */ }
    } else {
      try { fs.unlinkSync(pendingConfigBackupFile); } catch (_) { /* ignore */ }
      if (nextDescriptor.existed) util.writeTextAtomic(originalBackupFile, baseText);
      util.writeJsonAtomic(overlayStateFile, {
        existed, modelProvider, at: Date.now(), pid: process.pid,
        originalHash: nextDescriptor.originalHash, appliedHash: nextDescriptor.appliedHash,
      });
      if (next !== raw) writeConfigAtomically(next);
      originalConfigText = baseText;
      originalConfigExisted = existed;
      lastAppliedText = next;
    }
    const config = parsed.value;
    const profile = config.profiles?.[config.profile];
    state.codexDefaults = {
      model: profile?.model || config.model || '',
      reasoningEffort: profile?.model_reasoning_effort || config.model_reasoning_effort || '',
    };

    const previousProviders = store.runtimeProviders;
    store.setRuntimeProviders(analysis.original, analysis.candidates);
    if (state.ccPreview && !isDeepStrictEqual(previousProviders, store.runtimeProviders)) state.ccPreview = null;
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
        if (cur === lastAppliedText) {
          state.overlayOk = true;
          state.overlayError = '';
          return;
        }
        applyConfigOverlay('external-change', cur);
        if (!overlay.hasManagedSection(cur)) setNotice('检测到 config.toml 已替换，已重新接管。');
      } catch (e) {
        util.log('config watch re-apply failed', e.message);
        state.overlayOk = false;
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

  function retireTurn(thread, turnId) {
    if (!thread || !turnId) return;
    let turns = retiredTurns.get(thread);
    if (turns) {
      retiredTurns.delete(thread);
    } else {
      if (retiredTurns.size >= MAX_RETIRED_THREADS) retiredTurns.delete(retiredTurns.keys().next().value);
      turns = new Set();
    }
    retiredTurns.set(thread, turns);
    turns.add(String(turnId));
    if (turns.size > MAX_RETIRED_TURNS) turns.delete(turns.values().next().value);
  }

  function isRetiredTurn(thread, turnId) {
    return !!(turnId && retiredTurns.get(thread)?.has(String(turnId)));
  }

  function resolveRoute(headers, request) {
    const s = ensureStore();
    const route = router.resolveRoute(s, headers, request, identities, (source, turnId) => {
      const thread = speed.ownerOf(source);
      if (thread !== source) {
        speed.watch(thread);
        util.log('subtask route', 'thread=' + source, 'owner=' + thread);
      }
      applyPendingSwitch(thread, true);
      if (isRetiredTurn(thread, turnId)) {
        throw Object.assign(new Error('已停止的旧轮次不能重试到新供应商'), { status: 409 });
      }
      return thread;
    });
    route.background = speed.guardianThreads.has(route.sourceId) || route.review;
    return route;
  }

  gateway = createGateway({
    port,
    token,
    resolveRoute,
    resolveEffort({ threadId, isNewThread }) {
      return store ? store.resolveThreadEffort(threadId, isNewThread) : 'auto';
    },
    onRequestStart(info) {
      if (!info || !UUID_RE.test(info.threadId)) return;
      if (speed) speed.noteRequest(info);
      requestProfiles.delete(info.threadId);
      requestProfiles.set(info.threadId, {
        providerId: info.providerId,
        codex: { model: info.codexModel, reasoningEffort: info.codexEffort },
        model: String(info.model || '').slice(0, 200),
        reasoningEffort: String(info.reasoningEffort || '').slice(0, 200),
        deepseek: !!info.deepseek,
      });
      if (requestProfiles.size > 512) requestProfiles.delete(requestProfiles.keys().next().value);
    },
    onFirstToken(info) {
      speed.noteFirstToken(info);
    },
    onRequestMetric(info) {
      if (speed) speed.acceptRequest(info);
    },
    onRequestProgress(info) {
      if (speed) speed.noteRequestProgress(info);
    },
  });
  const listening = gateway.start();

  // ---------- speed meter ----------

  speed = new SpeedMeter(codexHome);
  const history = new ThreadHistory(speed);

  function applyPendingSwitch(thread, routing = false) {
    const change = store?.pendingSwitches[thread];
    const effortChange = store?.pendingEfforts?.[thread];
    if (!change && !effortChange) return;
    const meter = speed.refresh(thread);
    // A gap between tool calls (or a speed timeout) is not a turn boundary.
    if (!meter?.turnId) return;
    const providerReady = !!change && !(meter.running && meter.turnId === change.turnId);
    const effortReady = !!effortChange && !(meter.running && meter.turnId === effortChange.turnId);
    if (!providerReady && !effortReady) return;
    if (effortReady) {
      const effort = store.applyPendingEffort(thread);
      util.log('DeepSeek effort activated', 'thread=' + thread, 'effort=' + effort);
      setNotice('对话 ' + thread.slice(0, 8) + ' 的 DeepSeek 思考强度已设为 ' + effort);
    }
    if (!providerReady) return;
    if (gateway.activeThreads().includes(thread)) {
      if (routing) throw Object.assign(new Error('上一轮请求尚未关闭，请稍后重试'), { status: 503 });
      return;
    }
    store.bindThread(thread, change.providerId);
    retireTurn(thread, change.turnId);
    util.log('binding activated', 'thread=' + thread, 'provider=' + change.providerId);
    setNotice('对话 ' + thread.slice(0, 8) + ' 已切换到「' + providerName(change.providerId) + '」');
  }

  // ---------- UI / state ----------

  function cachePreview(result) {
    state.ccPreview = ccswitch.publicPreview(result);
    state.ccRevision++;
  }

  function snapshot(selected = '', options) {
    const inFlight = new Set(gateway.activeThreads(options));
    const all = speed.snapshot(Date.now(), selected, inFlight);
    for (const id of inFlight) {
      // A new chat may also issue a transient request with its own UUID.
      // Require a rollout or a renderer selection for display only. Provider
      // switches must still wait for every open connection.
      if (options?.visibleOnly && (speed.guardianThreads.has(id) || (!all[id] && !seenThreads.has(id)))) continue;
      all[id] ??= { sampled: false, rate: 0, output: 0, trend: [], ...speed.requestMeters.get(id)?.snapshot() };
      all[id].running = true;
    }
    return all;
  }

  function conversationStats(id, stats, view) {
    const profile = requestProfiles.get(id);
    const binding = store?.getBinding(stats?.ownerId || id);
    const row = { ...stats, bindingProviderId: view?.displayId(binding) || '' };
    if (profile) {
      const model = String(profile.model || profile.codex?.model || '').trim();
      const effort = String(profile.reasoningEffort || profile.codex?.reasoningEffort || '').trim();
      if (model) { row.model = model; row.lastRequest = true; }
      if (effort) row.reasoningEffort = effort;
      if (profile.deepseek || reasoningPolicy.isDeepSeekModel(model)) row.deepseek = true;
    } else {
      const providerId = row.bindingProviderId || view?.bindingProviderId || view?.defaultProviderId || '';
      const provider = (view?.providers || []).find((entry) => entry.id === providerId);
      if (provider && (reasoningPolicy.isDeepSeekProvider(provider, row.model) ||
          reasoningPolicy.isDeepSeekModel(row.model))) {
        if (provider.followCodex === false && provider.model) row.model = provider.model;
        if (row.reasoningEffort) row.reasoningEffort = reasoningPolicy.mapEffortForDeepSeek(row.reasoningEffort);
        row.deepseek = true;
      }
    }
    return row;
  }

  function actualDeepSeekProfile(threadId, effectiveProviderId, view, fallbackRow) {
    const profile = threadId ? requestProfiles.get(threadId) : null;
    if (!profile) {
      if (!fallbackRow) return null;
      const provider = (view?.providers || []).find((entry) => entry.id === effectiveProviderId);
      const deep = !!(fallbackRow.deepseek || reasoningPolicy.isDeepSeekModel(fallbackRow.model) ||
        reasoningPolicy.isDeepSeekProvider(provider, fallbackRow.model));
      if (!deep) return null;
      let model = String(fallbackRow.model || '').trim();
      if (provider && provider.followCodex === false && provider.model) model = provider.model;
      const effort = fallbackRow.reasoningEffort
        ? reasoningPolicy.mapEffortForDeepSeek(fallbackRow.reasoningEffort)
        : (provider && provider.reasoningEffort ? reasoningPolicy.mapEffortForDeepSeek(provider.reasoningEffort) : 'high');
      return { model: model || 'DeepSeek', reasoningEffort: effort, deepseek: true, lastRequest: true };
    }
    const shownProvider = view && typeof view.displayId === 'function'
      ? view.displayId(profile.providerId) : profile.providerId;
    if (shownProvider && effectiveProviderId && shownProvider !== effectiveProviderId) return null;
    const model = String(profile.model || profile.codex?.model || '').trim();
    if (!profile.deepseek && !reasoningPolicy.isDeepSeekModel(model)) return null;
    return { model: model || 'DeepSeek', reasoningEffort: String(profile.reasoningEffort || 'high').trim(),
      deepseek: true, lastRequest: true };
  }

  function isDeepSeekActive(provider, pickerModel, lastProfile, codexDefaults, speedRow) {
    return reasoningPolicy.isDeepSeekProvider(provider, pickerModel) ||
      reasoningPolicy.isDeepSeekModel(pickerModel) || !!(lastProfile && lastProfile.deepseek) ||
      reasoningPolicy.isDeepSeekModel(speedRow && speedRow.model) ||
      reasoningPolicy.isDeepSeekModel(codexDefaults && codexDefaults.model);
  }

  function publicProviders(view) {
    return ((view && view.providers) || [])
      .filter((p) => p && p.id)
      .map((p) => ({
        id: String(p.id),
        name: String(p.name || ''),
        followCodex: p.followCodex !== false,
        model: String(p.model || ''),
        reasoningEffort: String(p.reasoningEffort || ''),
      }));
  }

  function monitorSnapshot() {
    const now = Date.now();
    history.refreshNames(now);
    const currentId = currentMonitorThreadId || '';
    const speeds = snapshot(currentId, { visibleOnly: true });
    if (currentId && !speeds[currentId] && speed.historyFiles.has(currentId)) {
      speeds[currentId] = history.summary(currentId, speed.historyFiles.get(currentId));
    }
    const active = Object.entries(speeds)
      .filter(([, stats]) => stats && stats.running);
    const summary = {
      runningCount: active.length,
      totalSampled: active.some(([, s]) => s.sampled !== false && Number.isFinite(s.rate) && s.rate >= 0),
      totalProvisional: active.some(([, s]) => s.sampled !== false && s.provisional && Number.isFinite(s.rate) && s.rate >= 0),
      totalRate: active.reduce((sum, [, stats]) => {
        if (stats.sampled === false) return sum;
        const rate = Number(stats.rate);
        return sum + (Number.isFinite(rate) ? Math.max(0, rate) : 0);
      }, 0),
    };
    const activeRows = active.slice(0, 12)
      .map(([id, stats]) => ({ id, stats }));
    const settings = store?.settings || { hudVisible: true, entrySpeedVisible: true, recentVisible: true, recentCount: 2 };
    const recentVisible = settings.recentVisible !== false;
    const recentCount = Math.max(1, Math.min(5, Number(settings.recentCount) || 2));
    const recent = recentVisible ? speed.recentCompleted(currentId, speeds, recentCount).map((stats) => ({ id: stats.id, stats })) : [];
    if (currentId || activeRows.length || recent.length) history.refreshNames(now);
    const view = store ? ccswitch.providerView(store, state.ccPreview, currentId) : null;
    const defaultProviderId = view?.defaultProviderId || ORIGINAL_ID;
    const providers = publicProviders(view);

    const activeThreads = activeRows.map(({ id, stats }) => ({
      id, title: history.names.get(id) || '', ...conversationStats(id, stats, view),
    }));
    const recentThreads = recent.map(({ id, stats }) => ({
      id, title: history.names.get(id) || '', ...conversationStats(id, stats, view),
    }));
    const currentSpeed = currentId && speeds[currentId]
      ? conversationStats(currentId, speeds[currentId], view) : null;
    const codexDefaults = currentPicker.model || currentPicker.reasoningEffort
      ? { model: currentPicker.rawModel || currentPicker.model || state.codexDefaults.model || '',
          reasoningEffort: currentPicker.rawEffort || currentPicker.reasoningEffort || state.codexDefaults.reasoningEffort || '' }
      : (requestProfiles.get(currentId)?.codex || state.codexDefaults);
    const profileProvider = providers.find((entry) =>
      entry.id === (view?.bindingProviderId || defaultProviderId)) || null;
    const overrides = profileProvider && profileProvider.followCodex === false ? profileProvider : {};
    const lastDeepSeek = actualDeepSeekProfile(currentId,
      view?.bindingProviderId || defaultProviderId, view, currentSpeed);
    const currentProfile = lastDeepSeek || {
      model: overrides.model || codexDefaults?.model || currentSpeed?.model || '跟随 Codex',
      reasoningEffort: overrides.reasoningEffort || codexDefaults?.reasoningEffort ||
        currentSpeed?.reasoningEffort || '默认',
    };
    const deepseekEffort = store ? store.resolveThreadEffort(currentId, !currentId, true) : 'auto';
    const deepseekDefaultEffort = store?.settings?.deepseekEffort || 'auto';

    const pendingDeepseekEffort = currentId && store?.pendingEfforts?.[currentId]
      ? store.pendingEfforts[currentId].effort : '';
    const hud = {
      v: 2,
      pending: false,
      threadId: currentId,
      threadTitle: history.names.get(currentId) || '',
      clientThreadId: '',
      clientDraft: !currentId,
      selectionError: '',
      bindingProviderId: view?.bindingProviderId || '',
      pendingProviderId: view?.pendingProviderId || '',
      defaultProviderId,
      providers,
      codexDefaults,
      currentProfile,
      lastRequestProfile: lastDeepSeek,
      deepseekActive: isDeepSeekActive(profileProvider, currentPicker.rawModel || currentPicker.model, lastDeepSeek,
        codexDefaults, currentSpeed),
      deepseekEffort,
      deepseekDefaultEffort,
      pendingDeepseekEffort,
      speed: currentSpeed,
      activeThreads,
      recentThreads,
      prefs: { recentVisible, recentCount },
    };

    hud.hideDesktop = settings.hideDesktopWhenOpen === true && desktopMonitor.anyWindowVisible(uiHooks?.attached);
    hud.theme = currentTheme;
    hud.displayProfile = lastDeepSeek || hudView.currentProfile({ ...hud, currentProfile: null }, currentPicker);
    if (hud.deepseekActive) {
      const effort = hudView.deepseekEffortContext(hud, currentPicker);
      hud.effortNote = effort.note;
    }

    const seen = new Set();
    const rows = [];
    const addRow = (id, stats) => {
      if (!id || !stats || seen.has(id)) return;
      seen.add(id);
      const rowStats = conversationStats(id, stats, view);
      const providerId = rowStats.bindingProviderId || (id === currentId && view?.bindingProviderId) || defaultProviderId;
      const provider = providers.find((entry) => entry.id === providerId);
      const requestStats = speed.requestMeters.get(id)?.snapshot();
      rows.push(monitorBridge.publicThread(id, rowStats, history.names.get(id),
        provider?.name || '', requestStats));
    };
    if (currentId) addRow(currentId, speeds[currentId] || { sampled: false });
    for (const { id, stats } of activeRows) addRow(id, stats);
    for (const { id, stats } of recent) addRow(id, stats);
    return monitorBridge.snapshot({ now, rows, codexHome, currentThreadId: currentId, hud, summary });
  }

  function buildState(entry) {
    const threadId = entry && entry.threadId ? entry.threadId : '';
    if (entry && !entry.pending && (monitorWindowId === undefined || monitorWindowId === entry.id ||
        !uiHooks?.attached?.has(monitorWindowId) || entry.wc?.isFocused?.())) {
      monitorWindowId = entry.id;
      currentMonitorThreadId = threadId;
      currentPicker = entry.picker || {};
      currentTheme = entry.theme || 'light';
    }
    if (threadId && !entry.pending) {
      seenThreads.add(threadId);
      speed.watch(threadId);
      try { applyPendingSwitch(threadId); } catch (err) {
        if (entry.switchError !== err.message) setNotice('待切换供应商未生效：' + err.message);
        entry.switchError = err.message;
      }
    }
    const speeds = snapshot(threadId, { visibleOnly: true });
    const prefs = store?.settings || { hudVisible: true, entrySpeedVisible: true, recentVisible: true,
      recentCount: 2, deepseekEffort: 'auto' };
    const autoShowHud = prefs.showHudWhenOpen === true && desktopMonitor.windowVisible(entry.wc);
    const recent = (prefs.hudVisible || autoShowHud) && prefs.recentVisible
      ? speed.recentCompleted(threadId, speeds, prefs.recentCount) : [];
    const now = Date.now();
    if (threadId || entry.browse || recent.length || Object.keys(speeds).length) history.refreshNames(now);
    if (threadId && !speeds[threadId] && speed.historyFiles.has(threadId)) {
      speeds[threadId] = history.summary(threadId, speed.historyFiles.get(threadId));
    }
    if (store && entry.ccOpen && !state.ccPreview) cachePreview(ccswitch.preview(store));
    const view = store && ccswitch.providerView(store, state.ccPreview, threadId);
    const speedFor = threadId ? conversationStats(threadId, speeds[threadId], view) : null;
    const codexDefaults = requestProfiles.get(threadId)?.codex || state.codexDefaults;
    const effectiveProviderId = view?.bindingProviderId || view?.defaultProviderId || ORIGINAL_ID;
    const profileProvider = (view?.providers || []).find((p) => p.id === effectiveProviderId) || null;
    const lastDeepSeek = actualDeepSeekProfile(threadId, effectiveProviderId, view, speedFor);
    const picker = entry.picker || {};
    const pickerModel = picker.rawModel || picker.model || '';
    const activeThreads = Object.entries(speeds)
      .filter(([, v]) => v.running)
      .map(([id, v]) => ({ id, title: history.names.get(id), ...conversationStats(id, v, view) }));
    const threadPage = entry.browse ? history.page(entry.browse, threadId, speeds, now) : undefined;
    if (threadPage) threadPage.items = threadPage.items.map(row => conversationStats(row.id, row, view));
    return {
      v: 2,
      pending: !!entry.pending,
      threadId,
      threadTitle: history.names.get(threadId),
      codexDefaults,
      ...(lastDeepSeek ? { lastRequestProfile: lastDeepSeek } : {}),
      deepseekActive: isDeepSeekActive(profileProvider, pickerModel, lastDeepSeek,
        codexDefaults, speedFor),
      deepseekEffort: store ? store.resolveThreadEffort(threadId, !threadId, true) : 'auto',
      deepseekDefaultEffort: store?.settings?.deepseekEffort || 'auto',
      pendingDeepseekEffort: threadId && store?.pendingEfforts?.[threadId]
        ? store.pendingEfforts[threadId].effort : '',
      threadPage,
      clientThreadId: entry.clientThreadId || '',
      clientDraft: !!entry.clientDraft,
      selectionError: entry.selectionError || '',
      bindingProviderId: view?.bindingProviderId || '',
      pendingProviderId: view?.pendingProviderId || '',
      defaultProviderId: view?.defaultProviderId || ORIGINAL_ID,
      providers: view?.providers || [],
      speed: speedFor,
      activeThreads,
      recentThreads: recent.map(row => ({ title: history.names.get(row.id), ...conversationStats(row.id, row, view) })),
      monitor: {
        autoShowHud,
        external: monitorBridge.externalActive(monitorControlFile, Date.now()),
        prefs: monitorBridge.readUiPrefs(monitorUiFile),
      },
      prefs,
      ccRevision: state.ccRevision,
      ccSwitch: entry.ccOpen && entry.ccRevision !== state.ccRevision ? state.ccPreview : undefined,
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
    entry.theme = drained.theme === 'dark' ? 'dark' : 'light';
    entry.browse = drained.browse;
    entry.ccOpen = !!drained.ccOpen;
    entry.ccRevision = drained.ccRevision;
    const actions = Array.isArray(drained.actions) ? drained.actions : [];
    const client = clientThreadId(drained.clientThreadId);
    const direct = canonicalThreadId(entry.threadId);
    entry.clientThreadId = client;
    entry.clientDraft = false;
    entry.picker = drained.picker && typeof drained.picker === 'object'
      ? { model: String(drained.picker.model || '').slice(0, 200),
          reasoningEffort: String(drained.picker.reasoningEffort || '').slice(0, 40),
          rawModel: String(drained.picker.rawModel || '').slice(0, 200),
          rawEffort: String(drained.picker.rawEffort || '').slice(0, 40) } : {};
    entry.selectionError = drained.remote ? '仅支持切换本机对话的供应商' : '';
    if ((drained.clientThreadId && !client) || (entry.threadId && !direct)) entry.pending = true;
    entry.threadId = direct;
    if (client && !entry.pending) {
      const mapped = identities.lookup(client, actions.some(a => a?.type === 'bindThread' || a?.type === 'setDefaultProvider'));
      if (mapped === null || (mapped && direct && mapped !== direct)) {
        entry.selectionError = '对话标识无法核实，请重新打开此对话';
        entry.pending = true;
      } else {
        entry.threadId = mapped || direct;
        entry.clientDraft = !entry.threadId && !drained.hasMessages && identities.drafts.has(client);
        entry.pending = !entry.threadId && !entry.clientDraft;
      }
    }
    if (entry.pending) entry.threadId = '';
    let writingPrefs;
    for (const action of actions) {
      if (!action || typeof action !== 'object' || typeof action.type !== 'string') continue;
      try {
        if (action.type === 'setMonitorPrefs') {
          const save = () => handleAction(action, entry);
          writingPrefs = (writingPrefs || Promise.resolve()).then(save).catch(e => {
            if (!restored) setNotice('布局保存失败：' + e.message);
          });
        } else handleAction(action, entry);
      } catch (e) {
        util.log('action failed', action.type, e.message);
        setNotice(e.message || String(e));
      }
    }
    return writingPrefs;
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
        const thread = String(action.threadId || '').toLowerCase();
        if (!UUID_RE.test(thread)) throw new Error('当前没有可绑定的对话');
        const providerId = String(action.providerId || '');
        if (entry.pending || thread !== entry.threadId) throw new Error('当前对话已变化，请重新选择');
        if (!state.gateway.ok || !state.overlayOk) throw new Error('本地网关未接管，无法切换供应商');
        const meter = speed.refresh(thread);
        const busy = meter?.running || gateway.activeThreads().includes(thread);
        if (busy && !meter?.turnId) {
          throw new Error('正在等待本轮标识，请稍后再切换供应商');
        }
        const previous = s.pendingSwitches[thread];
        const priorProvider = s.getBinding(thread) || s.defaultProviderId;
        // A merged CC Switch copy is displayed as the original. Cancelling
        // a pending switch must retain the actual provider stored for this chat.
        const cancel = previous && providerId === ccswitch.providerView(s, state.ccPreview, thread).bindingProviderId;
        s.bindThread(thread, cancel ? priorProvider : providerId, busy ? meter.turnId : '');
        if (s.pendingSwitches[thread]) {
          setNotice('已保存，本轮结束或停止后切换到「' + providerName(s.pendingSwitches[thread].providerId) + '」');
          break;
        }
        if (previous && priorProvider === s.getBinding(thread)) {
          setNotice('已取消待切换，当前使用「' + providerName(s.getBinding(thread)) + '」');
          break;
        }
        if (meter?.turnId && priorProvider !== s.getBinding(thread)) retireTurn(thread, meter.turnId);
        util.log('binding saved', 'thread=' + thread, 'provider=' + s.getBinding(thread));
        setNotice(`当前对话已切换到「${providerName(s.getBinding(thread))}」`);
        break;
      }
      case 'setDefaultProvider': {
        if (entry.pending) throw new Error('正在识别对话，请稍后重试');
        if (action.draftClient && (!entry.clientDraft || action.draftClient !== entry.clientThreadId))
          throw new Error('新对话已变化，请在当前对话中重新选择');
        if (!state.gateway.ok || !state.overlayOk) throw new Error('本地网关未接管，无法切换供应商');
        const id = String(action.providerId || '');
        if (entry.threadId) seenThreads.add(entry.threadId);
        s.setDefaultProvider(id, [...seenThreads, ...speed.indexThreads()]);
        setNotice(`新对话默认供应商已设为「${providerName(id)}」`);
        break;
      }
      case 'setDeepseekEffort': {
        if (entry.pending) throw new Error('正在识别对话，请稍后重试');
        if (action.threadId) {
          const thread = canonicalThreadId(action.threadId);
          if (!thread || thread !== entry.threadId) throw new Error('当前对话已变化，请重新选择');
          const meter = speed.refresh(thread);
          const busy = meter?.running || gateway.activeThreads().includes(thread);
          if (busy && !meter?.turnId) throw new Error('正在等待本轮标识，请稍后再设置思考强度');
          const effort = s.setThreadEffort(thread, action.effort, busy ? meter.turnId : '');
          setNotice(busy ? 'DeepSeek 思考强度已设为 ' + effort + '，本轮结束后生效'
            : 'DeepSeek 思考强度已设为 ' + effort + '，下一轮立即生效');
        } else {
          if (action.draftClient && (!entry.clientDraft || action.draftClient !== entry.clientThreadId))
            throw new Error('新对话已变化，请在当前对话中重新选择');
          s.setDefaultEffort(action.effort);
          setNotice('新对话 DeepSeek 思考强度已设为 ' + String(action.effort || 'auto'));
        }
        break;
      }
      case 'addProvider': {
        const p = s.addProvider({ name: action.name, baseUrl: action.baseUrl, apiKey: action.apiKey,
          followCodex: action.followCodex,
          model: action.model, reasoningEffort: action.reasoningEffort, headers: action.headers, query: action.query });
        state.ccPreview = null;
        setNotice(`已添加供应商「${p.name}」`);
        break;
      }
      case 'updateProvider': {
        const id = String(action.id || '');
        const p = s.updateProvider(id, action.patch || action);
        state.ccPreview = null;
        setNotice(id === ORIGINAL_ID ? `已更新「${providerName(id)}」的模型覆盖` : `已更新供应商「${p.name}」`);
        break;
      }
      case 'deleteProvider': {
        const id = String(action.id || '');
        const name = providerName(id);
        s.deleteProvider(id);
        state.ccPreview = null;
        setNotice(`已删除供应商「${name}」`);
        break;
      }
      case 'ccSwitchPreview': {
        if (entry.ccOpen) cachePreview(ccswitch.preview(s));
        break;
      }
      case 'importCcSwitch': {
        const ids = Array.isArray(action.ids) ? action.ids.map(String) : [];
        const res = ccswitch.importSelected(s, ids);
        cachePreview(res.result);
        setNotice(`已从 CC Switch 导入 ${res.imported} 个供应商${res.skipped ? `，跳过 ${res.skipped} 个` : ''}`);
        break;
      }
      case 'setPrefs': {
        s.setPrefs(action.prefs || {});
        syncDesktopMonitor();
        break;
      }
      case 'setMonitorPrefs': {
        return monitorBridge.writeUiPrefsAsync(monitorUiFile, action.prefs || {}, preferenceAbort.signal).then(prefs => {
          if (!restored) setNotice(prefs.layout === 'topbar' ? '桌面悬浮已切换为顶部横条' : '桌面悬浮已切换为卡片');
        });
      }
      default:
        util.log('unknown action', action.type);
    }
  }

  function getUiScript() {
    const base = __dirname;
    const css = fs.readFileSync(path.join(base, 'ui.css'), 'utf8');
    const hud = fs.readFileSync(path.join(base, 'hud.js'), 'utf8');
    const js = fs.readFileSync(path.join(base, 'ui.js'), 'utf8');
    return `(function(){try{var __CODEX_PLUGIN_CSS=${JSON.stringify(css)};\n${hud}\n${js}\n}catch(e){console.error('[codex-plugin] ui error',e)}})();`;
  }

  uiHooks = installUiHooks({ app, log: util.log, getUiScript, onDrain: handleDrain, buildState });
  uiHooks.install();
  const monitorCommandFile = path.join(util.DATA_DIR, 'monitor-command.json');
  watchMonitorCommands();

  function runMonitorCommand(command) {
    const parsed = desktopMonitor.parseCommand(command);
    if (!parsed || parsed.seq === lastCommandSeq) return;
    lastCommandSeq = parsed.seq;
    const script = desktopMonitor.commandScript(parsed);
    if (!script || !uiHooks || !uiHooks.attached) return;
    let chosen = null;
    for (const entry of uiHooks.attached.values()) {
      const wc = entry && entry.wc;
      if (!wc || (typeof wc.isDestroyed === 'function' && wc.isDestroyed())) continue;
      if (!/^app:\/\/-\//.test(wc.getURL())) continue;
      if (parsed.type && parsed.type !== 'browse' &&
          (entry.id !== monitorWindowId || entry.pending || entry.threadId !== parsed.threadId)) continue;
      if (!chosen) chosen = wc;
      try {
        const owner = typeof wc.getOwnerBrowserWindow === 'function' ? wc.getOwnerBrowserWindow() : null;
        if (owner && typeof owner.isFocused === 'function' && owner.isFocused()) { chosen = wc; break; }
      } catch (_) { /* keep the first live window */ }
    }
    if (!chosen) return;
    try {
      const owner = typeof chosen.getOwnerBrowserWindow === 'function' ? chosen.getOwnerBrowserWindow() : null;
      if (owner && parsed.type !== 'effort') {
        if (typeof owner.isMinimized === 'function' && owner.isMinimized() && typeof owner.restore === 'function') owner.restore();
        if (typeof owner.show === 'function') owner.show();
        if (typeof owner.focus === 'function') owner.focus();
      }
    } catch (_) { /* navigation still runs when the window handle is unavailable */ }
    const run = chosen.executeJavaScript(script, false);
    if (run && typeof run.catch === 'function') run.catch(() => {});
  }

  function watchMonitorCommands() {
    try { fs.mkdirSync(path.dirname(monitorCommandFile), { recursive: true }); } catch (_) { return; }
    try {
      commandWatcher = fs.watch(path.dirname(monitorCommandFile), { persistent: false }, (_event, name) => {
        if (name !== 'monitor-command.json') return;
        try { runMonitorCommand(util.readJson(monitorCommandFile, null)); } catch (_) { /* window closed */ }
      });
      if (commandWatcher.unref) commandWatcher.unref();
    } catch (e) { util.log('monitor command watch failed', e.message); }
  }

  function syncDesktopMonitor() {
    if (!store) return;
    if (store.settings.desktopMonitor !== true) {
      desktopMissingNoted = false;
      if (desktopChild || desktopControlActive || monitorBridge.externalActive(monitorControlFile, Date.now())) {
        desktopMonitor.stop(desktopChild, monitorControlFile);
        desktopChild = null;
        desktopControlActive = false;
      }
      return;
    }
    if (!desktopMonitor.alive(desktopChild)) desktopChild = null;
    if (desktopChild) { desktopControlActive = true; return; }
    if (monitorBridge.externalActive(monitorControlFile, Date.now())) {
      desktopControlActive = true;
      return;
    }
    const exe = desktopMonitor.resolveExe({
      env: process.env,
      dataDir: util.DATA_DIR,
      exists: fs.existsSync,
    });
    if (!exe) {
      // The 5s restart loop must not toast the same missing-exe notice on every tick.
      if (!desktopMissingNoted) {
        desktopMissingNoted = true;
        util.log('desktop monitor exe missing');
        setNotice('未找到桌面监控程序，请重新注入后再打开。');
      }
      return;
    }
    desktopMissingNoted = false;
    desktopChild = desktopMonitor.start({
      exe,
      parentPid: process.pid,
      dataDir: util.DATA_DIR,
      spawn,
    });
    desktopControlActive = !!desktopChild;
  }

  if (typeof setInterval === 'function') {
    desktopTimer = setInterval(syncDesktopMonitor, 5000);
    if (desktopTimer && typeof desktopTimer.unref === 'function') desktopTimer.unref();
  }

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
        Object.entries(store.pendingSwitches).some(([thread, change]) =>
          change.providerId === id || store.getBinding(thread) === id) ||
        Object.entries(snapshot()).some(([thread, info]) => info.running &&
          (store.getBinding(thread) || store.defaultProviderId) === id) });
      const res = await listening;
      if (restored) { await gateway.stop(); return; }
      state.gateway.ok = res.ok;
      if (res.ok) {
        port = res.port;
        state.gateway.port = port;
        activateOverlay();
        try {
          monitorPublisher = monitorBridge.createPublisher({
            file: path.join(util.DATA_DIR, 'monitor-snapshot.json'),
            capture: monitorSnapshot,
            log: util.log,
          });
          monitorPublisher.start();
        } catch (e) { util.log('monitor publisher failed', e.message); }
      } else {
        state.gateway.error = res.error;
        setNotice('本地网关启动失败：' + res.error);
      }
      util.log('store ready: providers=', store.providers.length, 'default=', store.defaultProviderId, 'settings=', JSON.stringify(store.settings));
      syncDesktopMonitor();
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
    preferenceAbort.abort();
    if (desktopTimer) {
      if (typeof clearInterval === 'function') clearInterval(desktopTimer);
      desktopTimer = null;
    }
    if (commandWatcher) {
      try { commandWatcher.close(); } catch (_) { /* already closed */ }
      commandWatcher = null;
    }
    if (desktopChild || desktopControlActive || store?.settings?.desktopMonitor === true) {
      desktopMonitor.stop(desktopChild, monitorControlFile);
      desktopChild = null;
      desktopControlActive = false;
    }
    clearTimeout(configTimer);
    if (watcher) watcher.close();
    if (uiHooks) uiHooks.stop();
    try { if (monitorPublisher) monitorPublisher.stop(); } catch (_) { /* ignore */ }
    try { if (speed) speed.stop(); } catch (_) { /* ignore */ }
    try { if (gateway) gateway.stop(); } catch (_) { /* ignore */ }
    try { restoreConfigSync(); } catch (_) { /* ignore */ }
    util.log('plugin exiting');
  });
}

module.exports = { start, profileDataDir };
