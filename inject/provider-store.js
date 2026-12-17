'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const util = require('./util');

const ORIGINAL_ID = '__original__';
const THREAD_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function cleanOptional(value, label) {
  const text = String(value == null ? '' : value).trim();
  if (text.length > 200) throw new Error(label + '过长');
  if (/[\x00-\x1f\x7f]/.test(text)) throw new Error(label + '包含无效字符');
  return text;
}

function validateOverrides(input) {
  const patch = input && typeof input === 'object' ? input : {};
  return {
    model: cleanOptional(patch.model, '模型名称'),
    reasoningEffort: cleanOptional(patch.reasoningEffort, '思考强度'),
  };
}

function validateProviderInput(input, options) {
  const requireKey = !options || options.requireKey !== false;
  const name = String((input && input.name) || '').trim();
  if (!name) throw new Error('请填写供应商名称');
  if (name.length > 80) throw new Error('供应商名称过长');
  const baseUrl = String((input && input.baseUrl) || '').trim().replace(/\/+$/, '');
  let url;
  try { url = new URL(baseUrl); } catch (_) { throw new Error('请填写有效的 http/https 服务地址'); }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('服务地址必须以 http:// 或 https:// 开头');
  if (url.username || url.password) throw new Error('服务地址不能包含用户名或密码');
  if (url.search) throw new Error('请将查询参数单独配置，避免在服务地址中保存凭据');
  if (url.hash) throw new Error('服务地址不能包含 # 片段');
  const apiKey = String((input && input.apiKey) || '').trim();
  if (requireKey && !apiKey) throw new Error('请填写 API Key');
  if (/[\x00-\x1f\x7f]/.test(apiKey)) throw new Error('API Key 包含无效字符');
  const cleanMap = (obj) => {
    const out = {};
    if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
      for (const [k, v] of Object.entries(obj)) {
        const key = String(k).trim();
        if (!key) continue;
        if (typeof v !== 'string' && typeof v !== 'number' && typeof v !== 'boolean') continue;
        out[key] = String(v);
      }
    }
    return out;
  };
  return { name, baseUrl, apiKey, ...validateOverrides(input),
    headers: cleanMap(input && input.headers), query: cleanMap(input && input.query) };
}

function maskKey(key) {
  if (!key) return '';
  if (key.length <= 8) return '••••';
  return `${key.slice(0, 4)}…${key.slice(-4)}`;
}

class ProviderStore {
  constructor(options = {}) {
    this.dataDir = options.dataDir || util.DATA_DIR;
    this.safeStorage = options.safeStorage || null;
    this.isBusy = options.isBusy || (() => false);
    this.providersFile = path.join(this.dataDir, 'providers.json');
    this.bindingsFile = path.join(this.dataDir, 'bindings.json');
    this.settingsFile = path.join(this.dataDir, 'settings.json');
    this.providers = [];
    this.bindings = {};
    this.pendingSwitches = {};
    this.settings = { hudVisible: true, entrySpeedVisible: true };
    this.defaultProviderId = ORIGINAL_ID;
    this.runtimeProviders = [];
    this.originalOverrides = { model: '', reasoningEffort: '' };
    this.load();
  }

  load() {
    const data = util.readJson(this.providersFile, null);
    if (fs.existsSync(this.providersFile) && !Array.isArray(data?.providers)) {
      throw new Error('供应商文件损坏，已保留原文件');
    }
    let migrateSecrets = false;
    if (data && typeof data === 'object') {
      this.defaultProviderId = typeof data.defaultProviderId === 'string' ? data.defaultProviderId : ORIGINAL_ID;
      if (data.originalOverrides && typeof data.originalOverrides === 'object') {
        this.originalOverrides = {
          model: typeof data.originalOverrides.model === 'string' ? data.originalOverrides.model.trim() : '',
          reasoningEffort: typeof data.originalOverrides.reasoningEffort === 'string' ? data.originalOverrides.reasoningEffort.trim() : '',
        };
      }
      if (Array.isArray(data.providers)) {
        for (const item of data.providers) {
          if (!item || typeof item !== 'object' || typeof item.id !== 'string') continue;
          const key = this._decryptKey(typeof item.key === 'string' ? item.key : '');
          if (!key) throw new Error('供应商密钥无法解密，保留原文件');
          if (!/^(enc:|dpapi:)/.test(item.key) || !item.encryptedOptions) migrateSecrets = true;
          const options = item.encryptedOptions ? JSON.parse(this._decryptKey(item.encryptedOptions)) : item;
          this.providers.push({
            id: item.id,
            name: typeof item.name === 'string' && item.name ? item.name : item.id,
            kind: 'api_key',
            source: typeof item.source === 'string' ? item.source : 'manual',
            baseUrl: typeof item.baseUrl === 'string' ? item.baseUrl : '',
            key,
            model: typeof item.model === 'string' ? item.model : '',
            reasoningEffort: typeof item.reasoningEffort === 'string' ? item.reasoningEffort : '',
            headers: util.isPlainObject(options.headers) ? options.headers : {},
            query: util.isPlainObject(options.query) ? options.query : {},
          });
        }
      }
    }
    const bindings = util.readJson(this.bindingsFile, null);
    if (fs.existsSync(this.bindingsFile) && !util.isPlainObject(bindings?.threads)) {
      throw new Error('对话绑定文件损坏，已保留原文件');
    }
    if (migrateSecrets) this.saveProviders();
    if (bindings && util.isPlainObject(bindings.threads)) {
      for (const [thread, providerId] of Object.entries(bindings.threads)) {
        if (typeof thread === 'string' && typeof providerId === 'string') this.bindings[thread.toLowerCase()] = providerId;
      }
      for (const [thread, change] of Object.entries(bindings.pendingSwitches || {})) {
        if (THREAD_ID.test(thread) && this.bindings[thread] && typeof change?.providerId === 'string' &&
            change.providerId && typeof change.turnId === 'string' && change.turnId) {
          this.pendingSwitches[thread] = { providerId: change.providerId, turnId: change.turnId };
        }
      }
    }
    const settings = util.readJson(this.settingsFile, null);
    if (settings && util.isPlainObject(settings)) {
      if (typeof settings.hudVisible === 'boolean') this.settings.hudVisible = settings.hudVisible;
      if (typeof settings.entrySpeedVisible === 'boolean') this.settings.entrySpeedVisible = settings.entrySpeedVisible;
    }
  }

  _encryptKey(key) {
    if (!key) return '';
    try {
      if (this.safeStorage && typeof this.safeStorage.isEncryptionAvailable === 'function' &&
          this.safeStorage.isEncryptionAvailable()) {
        return 'enc:' + this.safeStorage.encryptString(key).toString('base64');
      }
    } catch (_) { /* fall through */ }
    const dpapi = util.dpapiProtect(key);
    if (dpapi) return 'dpapi:' + dpapi;
    throw new Error('系统加密不可用，未保存 API Key');
  }

  _decryptKey(stored) {
    if (!stored) return '';
    try {
      if (stored.startsWith('enc:')) {
        if (!this.safeStorage) return '';
        return this.safeStorage.decryptString(Buffer.from(stored.slice(4), 'base64'));
      }
      if (stored.startsWith('dpapi:')) {
        const plain = util.dpapiUnprotect(stored.slice(6));
        return plain === null ? '' : plain;
      }
      if (stored.startsWith('b64:')) return Buffer.from(stored.slice(4), 'base64').toString('utf8');
    } catch (_) { return ''; }
    return stored;
  }

  saveProviders(providers = this.providers, defaultProviderId = this.defaultProviderId,
      originalOverrides = this.originalOverrides) {
    const out = providers.map((p) => ({
      id: p.id,
      name: p.name,
      source: p.source,
      baseUrl: p.baseUrl,
      key: this._encryptKey(p.key),
      model: p.model || '',
      reasoningEffort: p.reasoningEffort || '',
      encryptedOptions: this._encryptKey(JSON.stringify({ headers: p.headers || {}, query: p.query || {} })),
    }));
    const payload = { version: 2, defaultProviderId, providers: out };
    if (originalOverrides.model || originalOverrides.reasoningEffort) {
      payload.originalOverrides = originalOverrides;
    }
    util.writeJsonAtomic(this.providersFile, payload);
    this.providers = providers;
    this.defaultProviderId = defaultProviderId;
  }

  saveBindings(threads = this.bindings, pendingSwitches = this.pendingSwitches) {
    util.writeJsonAtomic(this.bindingsFile, { version: 1, threads, pendingSwitches });
    this.bindings = threads;
    this.pendingSwitches = pendingSwitches;
  }

  saveSettings() {
    util.writeJsonAtomic(this.settingsFile, this.settings);
  }

  _withOriginalOverrides(provider) {
    if (!provider || provider.id !== ORIGINAL_ID) return provider;
    return { ...provider, model: this.originalOverrides.model || '',
      reasoningEffort: this.originalOverrides.reasoningEffort || '' };
  }

  setRuntimeProviders(original, candidates) {
    const list = [];
    if (original) list.push(this._withOriginalOverrides(original));
    for (const c of candidates || []) list.push(c);
    this.runtimeProviders = list;
  }

  setOriginalOverrides(patch) {
    const merged = {
      model: patch && patch.model !== undefined ? patch.model : this.originalOverrides.model,
      reasoningEffort: patch && patch.reasoningEffort !== undefined ? patch.reasoningEffort : this.originalOverrides.reasoningEffort,
    };
    const v = validateOverrides(merged);
    this.saveProviders(this.providers, this.defaultProviderId, v);
    this.originalOverrides = v;
    this.runtimeProviders = this.runtimeProviders.map((p) => p.id === ORIGINAL_ID ? { ...p, ...v } : p);
    return this.getProvider(ORIGINAL_ID) || { id: ORIGINAL_ID, ...v };
  }

  allProviders() {
    return [...this.runtimeProviders, ...this.providers];
  }

  getProvider(id) {
    if (!id) return null;
    if (id === ORIGINAL_ID) return this.runtimeProviders.find((p) => p.id === ORIGINAL_ID) || null;
    return this.providers.find((p) => p.id === id) || this.runtimeProviders.find((p) => p.id === id) || null;
  }

  addProvider(input) {
    const v = validateProviderInput(input, { requireKey: true });
    const provider = {
      id: 'p-' + crypto.randomBytes(5).toString('hex'),
      name: v.name,
      kind: 'api_key',
      source: 'manual',
      baseUrl: v.baseUrl,
      key: v.apiKey,
      model: v.model,
      reasoningEffort: v.reasoningEffort,
      headers: v.headers,
      query: v.query,
    };
    this.saveProviders([...this.providers, provider]);
    return provider;
  }

  updateProvider(id, patch) {
    if (id === ORIGINAL_ID) {
      return this.setOriginalOverrides({
        model: patch && patch.model !== undefined ? patch.model : undefined,
        reasoningEffort: patch && patch.reasoningEffort !== undefined ? patch.reasoningEffort : undefined,
      });
    }
    const provider = this.providers.find((p) => p.id === id);
    if (!provider) throw new Error('供应商不存在');
    const merged = {
      name: patch && patch.name !== undefined ? patch.name : provider.name,
      baseUrl: patch && patch.baseUrl !== undefined ? patch.baseUrl : provider.baseUrl,
      apiKey: patch && typeof patch.apiKey === 'string' && patch.apiKey.trim() ? patch.apiKey : provider.key,
      model: patch && patch.model !== undefined ? patch.model : provider.model,
      reasoningEffort: patch && patch.reasoningEffort !== undefined ? patch.reasoningEffort : provider.reasoningEffort,
      headers: patch && patch.headers !== undefined ? patch.headers : provider.headers,
      query: patch && patch.query !== undefined ? patch.query : provider.query,
    };
    const v = validateProviderInput(merged, { requireKey: true });
    const next = this.providers.slice();
    const updated = this._stageProvider(next, provider, v);
    this.saveProviders(next);
    return updated;
  }

  _stageProvider(next, previous, v) {
    if (this.isBusy(previous.id)) throw new Error('供应商正在使用中');
    const p = { ...previous, name: v.name, baseUrl: v.baseUrl, key: v.apiKey,
      model: v.model, reasoningEffort: v.reasoningEffort, headers: v.headers, query: v.query };
    const index = next.findIndex((item) => item.id === p.id);
    if (index < 0) next.push(p); else next[index] = p;
    return p;
  }

  upsertImportedBatch(inputs) {
    const list = inputs || [];
    const validated = list.map((input) => validateProviderInput(input, { requireKey: true }));
    if (!validated.length) return;
    const next = this.providers.slice();
    for (let i = 0; i < list.length; i++) {
      const input = list[i];
      this._stageProvider(next, { id: input.id, kind: 'api_key', source: input.source || 'ccswitch' }, validated[i]);
    }
    this.saveProviders(next);
  }

  deleteProvider(id) {
    if (this.isBusy(id)) throw new Error('供应商正在使用中');
    const next = this.providers.filter((p) => p.id !== id);
    if (next.length === this.providers.length) throw new Error('供应商不存在');
    this.saveProviders(next, this.defaultProviderId === id ? ORIGINAL_ID : this.defaultProviderId);
    for (const [thread, providerId] of Object.entries(this.bindings)) {
      if (providerId === id) delete this.bindings[thread];
    }
    this.saveBindings();
  }

  setDefaultProvider(id, existingThreads = []) {
    if (id !== ORIGINAL_ID && !this.getProvider(id)) throw new Error('供应商不存在');
    if (id === this.defaultProviderId) return;
    // Pin legacy chats in a single write before publishing the new default.
    let next;
    for (const thread of existingThreads) {
      if (!THREAD_ID.test(thread) || this.getBinding(thread)) continue;
      if (!next) next = { ...this.bindings };
      next[thread] = this.defaultProviderId;
    }
    if (next) this.saveBindings(next);
    this.saveProviders(this.providers, id);
  }

  getBinding(threadId) {
    if (!threadId) return '';
    return this.bindings[String(threadId).toLowerCase()] || '';
  }

  bindThread(threadId, providerId, afterTurn = '') {
    const thread = String(threadId || '').trim().toLowerCase();
    if (!THREAD_ID.test(thread)) throw new Error('当前对话 ID 无效');
    if (!providerId) providerId = this.defaultProviderId;
    if (!this.getProvider(providerId)) throw new Error('供应商不存在');
    const current = this.getBinding(thread);
    if (current === providerId && !this.pendingSwitches[thread]) return;
    const pending = { ...this.pendingSwitches };
    const threads = { ...this.bindings };
    if (afterTurn && providerId !== (current || this.defaultProviderId)) {
      threads[thread] = current || this.defaultProviderId;
      pending[thread] = { providerId, turnId: afterTurn };
    } else {
      threads[thread] = providerId;
      delete pending[thread];
    }
    this.saveBindings(threads, pending);
  }

  setPrefs(patch) {
    if (patch && typeof patch.hudVisible === 'boolean') this.settings.hudVisible = patch.hudVisible;
    if (patch && typeof patch.entrySpeedVisible === 'boolean') this.settings.entrySpeedVisible = patch.entrySpeedVisible;
    this.saveSettings();
  }

  sanitizeForUi() {
    return this.allProviders().map((p) => {
      let masked = '';
      if (p.kind === 'api_key') masked = maskKey(p.key || '');
      let host = '';
      try { host = new URL(p.baseUrl).host; } catch (_) { host = p.baseUrl; }
      return {
        id: p.id,
        name: p.name,
        kind: p.kind,
        source: p.source || 'manual',
        baseUrl: p.baseUrl,
        host,
        wireApi: p.wireApi || '',
        model: p.model || '',
        reasoningEffort: p.reasoningEffort || '',
        maskedKey: masked,
        isOriginal: p.id === ORIGINAL_ID,
        isDefault: p.id === this.defaultProviderId,
      };
    });
  }
}

module.exports = { ProviderStore, validateProviderInput, validateOverrides, maskKey, ORIGINAL_ID };
