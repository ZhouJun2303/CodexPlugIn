'use strict';

const { isPlainObject } = require('./util');

const OFFICIAL_BASE_URL = 'https://chatgpt.com/backend-api/codex';

function stringMap(obj) {
  const out = {};
  if (!isPlainObject(obj)) return out;
  for (const [k, v] of Object.entries(obj)) {
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') out[String(k)] = String(v);
  }
  return out;
}

function normalizeWireApi(v) {
  return typeof v === 'string' ? v.trim().toLowerCase() : '';
}

function resolveProviderKey(def, auth, envMap) {
  if (def && typeof def.experimental_bearer_token === 'string' && def.experimental_bearer_token.trim()) {
    return { key: def.experimental_bearer_token.trim(), source: 'experimental_bearer_token' };
  }
  if (def && typeof def.env_key === 'string' && def.env_key.trim()) {
    const name = def.env_key.trim();
    const value = envMap[name];
    if (typeof value === 'string' && value.trim()) return { key: value.trim(), source: `env:${name}` };
  }
  const authKey = auth && typeof auth.OPENAI_API_KEY === 'string' ? auth.OPENAI_API_KEY.trim() : '';
  if (authKey) return { key: authKey, source: 'auth.json' };
  return { key: '', source: '' };
}

// Extracts the active provider of a Codex config.toml (plus auth.json) and
// decides how it can be reached through the local gateway:
//   - kind "api_key": gateway sends Authorization: Bearer <key> to baseUrl
//   - kind "forward": gateway forwards the credential Codex attached (OAuth or
//     auth.json key) unchanged to baseUrl
function analyzeConfig(parsed, authJson, envMap) {
  const env = envMap || process.env;
  const config = isPlainObject(parsed) ? parsed : {};
  const auth = isPlainObject(authJson) ? authJson : {};
  const modelProvider = typeof config.model_provider === 'string' && config.model_provider.trim()
    ? config.model_provider.trim()
    : 'openai';
  const table = isPlainObject(config.model_providers) ? config.model_providers : {};
  const def = isPlainObject(table[modelProvider]) ? table[modelProvider] : null;
  const authKey = typeof auth.OPENAI_API_KEY === 'string' ? auth.OPENAI_API_KEY.trim() : '';
  const hasChatGptTokens = isPlainObject(auth.tokens) && (
    (typeof auth.tokens.access_token === 'string' && auth.tokens.access_token.length > 0) ||
    (typeof auth.tokens.refresh_token === 'string' && auth.tokens.refresh_token.length > 0)
  );
  const fromDef = (d) => ({
    baseUrl: typeof d.base_url === 'string' ? d.base_url.trim() : '',
    wireApi: normalizeWireApi(d.wire_api),
    headers: stringMap(d.http_headers),
    query: stringMap(d.query_params),
    requiresOpenAiAuth: typeof d.requires_openai_auth === 'boolean' ? d.requires_openai_auth : null,
  });

  let original;
  if (def) {
    const d = fromDef(def);
    const resolved = resolveProviderKey(def, null, env);
    if (resolved.key) {
      original = {
        kind: 'api_key',
        baseUrl: d.baseUrl || OFFICIAL_BASE_URL,
        key: resolved.key,
        keySource: resolved.source,
        headers: d.headers,
        query: d.query,
        requiresOpenAiAuth: d.requiresOpenAiAuth,
        wireApi: d.wireApi,
      };
    } else if (authKey && d.requiresOpenAiAuth !== false) {
      original = {
        kind: 'api_key',
        baseUrl: d.baseUrl || OFFICIAL_BASE_URL,
        key: authKey,
        keySource: 'auth.json',
        headers: d.headers,
        query: d.query,
        requiresOpenAiAuth: d.requiresOpenAiAuth,
        wireApi: d.wireApi,
      };
    } else {
      original = {
        kind: 'forward',
        baseUrl: d.baseUrl || OFFICIAL_BASE_URL,
        key: '',
        keySource: '',
        headers: d.headers,
        query: d.query,
        requiresOpenAiAuth: d.requiresOpenAiAuth,
        wireApi: d.wireApi,
      };
    }
  } else if (authKey && !hasChatGptTokens) {
    original = {
      kind: 'api_key',
      baseUrl: OFFICIAL_BASE_URL,
      key: authKey,
      keySource: 'auth.json',
      headers: {},
      query: {},
      requiresOpenAiAuth: null,
      wireApi: '',
    };
  } else {
    original = {
      kind: 'forward',
      baseUrl: OFFICIAL_BASE_URL,
      key: '',
      keySource: '',
      headers: {},
      query: {},
      requiresOpenAiAuth: null,
      wireApi: '',
    };
  }

  const overlayMode = original.kind === 'api_key' ? 'local_token' : 'openai_auth';
  const label = modelProvider === 'openai'
    ? '原配置（官方登录）'
    : `原配置（${modelProvider}）`;

  original.id = '__original__';
  original.name = label;
  original.source = 'original';
  original.modelProvider = modelProvider;

  const candidates = [];
  for (const [id, value] of Object.entries(table)) {
    if (id === modelProvider || id === 'codex_plugin' || !isPlainObject(value)) continue;
    const d = fromDef(value);
    if (!d.baseUrl) continue;
    if (d.wireApi && d.wireApi !== 'responses') continue;
    const resolved = resolveProviderKey(value, null, env);
    if (!resolved.key) continue;
    candidates.push({
      id: `cfg:${id}`,
      name: `${id}（config.toml）`,
      kind: 'api_key',
      source: 'config',
      baseUrl: d.baseUrl,
      key: resolved.key,
      headers: d.headers,
      query: d.query,
    });
  }

  return { modelProvider, original, overlayMode, candidates };
}

module.exports = {
  OFFICIAL_BASE_URL,
  stringMap,
  normalizeWireApi,
  resolveProviderKey,
  analyzeConfig,
};
