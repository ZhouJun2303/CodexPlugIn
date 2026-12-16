'use strict';

const { isPlainObject } = require('./util');
const { stringMap, normalizeWireApi, resolveProviderKey, analyzeConfig } = require('./provider-parse');

const PROVIDER_ID = 'codex_plugin';
const SECTION_HEADER = '[model_providers.codex_plugin]';
const START_MARK = '# >>> codex-plugin managed section >>>';
const END_MARK = '# <<< codex-plugin managed section <<<';
const TABLE_RE = /^\s*\[([^\[\]]+)\]\s*(?:#.*)?$/;

function splitLines(text) {
  return text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
}

function isOurSectionName(name) {
  const n = name.trim();
  return n === `model_providers.${PROVIDER_ID}` || n.startsWith(`model_providers.${PROVIDER_ID}.`);
}

// Removes our provider table (and any marker comments) while leaving every
// other line of the file untouched. When originalModelProvider is given the
// top-level model_provider key is restored to that provider id.
function removeManagedSection(text, originalModelProvider) {
  let result = removeManagedSectionRaw(text);
  if (typeof originalModelProvider === 'string' && originalModelProvider) {
    result = setTopLevelKey(result, 'model_provider', tomlString(originalModelProvider));
  }
  return result;
}

function removeManagedSectionRaw(text) {
  const lines = splitLines(text);
  const out = [];
  let removing = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed === START_MARK || trimmed === END_MARK) continue;
    const m = TABLE_RE.exec(line);
    if (m) removing = isOurSectionName(m[1]);
    if (!removing) out.push(line);
  }
  return out.join('\n');
}

function hasManagedSection(text) {
  return typeof text === 'string' && (
    text.includes(SECTION_HEADER) || text.includes(START_MARK) || /^\s*model_provider\s*=\s*["']codex_plugin["']/m.test(text)
  );
}

// Sets a top-level key. Top-level keys must stay before the first table header
// in TOML, so insertions happen there.
function setTopLevelKey(text, key, valueLiteral) {
  const lines = splitLines(text);
  let firstHeader = lines.findIndex((l) => TABLE_RE.test(l));
  if (firstHeader < 0) firstHeader = lines.length;
  const keyRe = new RegExp(`^(\\s*)${key}\\s*=`);
  for (let idx = 0; idx < firstHeader; idx++) {
    if (keyRe.test(lines[idx])) {
      lines[idx] = `${key} = ${valueLiteral}`;
      return lines.join('\n');
    }
  }
  // Insert right after leading comment/blank preamble but before any table.
  let insertAt = 0;
  while (insertAt < firstHeader && (lines[insertAt].trim() === '' || lines[insertAt].trim().startsWith('#'))) insertAt++;
  lines.splice(insertAt, 0, `${key} = ${valueLiteral}`);
  return lines.join('\n');
}

function tomlString(value) {
  return JSON.stringify(String(value));
}

function applyOverlay(text, opts) {
  const port = opts.port;
  const token = opts.token;
  const localToken = opts.localToken;
  const mode = opts.mode;
  let next = removeManagedSectionRaw(text);
  next = setTopLevelKey(next, 'model_provider', tomlString(PROVIDER_ID));
  const block = [
    START_MARK,
    SECTION_HEADER,
    'name = "codex_plugin"',
    `base_url = "http://127.0.0.1:${port}/${token}"`,
    'wire_api = "responses"',
    'supports_websockets = false',
  ];
  if (mode === 'openai_auth') {
    block.push('requires_openai_auth = true');
  } else {
    block.push('requires_openai_auth = false');
    block.push(`experimental_bearer_token = ${tomlString(localToken)}`);
  }
  block.push(END_MARK);
  let result = next.replace(/\n+$/, '');
  if (result.length > 0) result += '\n\n';
  result += block.join('\n') + '\n';
  return result;
}

// Export for cc-switch import: reads one provider's settings_config.
function parseCcSwitchProvider(settingsConfig, envMap) {
  let parsedJson;
  try { parsedJson = JSON.parse(settingsConfig); } catch (_) { return { importable: false, reason: '配置 JSON 无法解析' }; }
  if (!isPlainObject(parsedJson)) return { importable: false, reason: '配置格式不支持' };
  const configText = typeof parsedJson.config === 'string' ? parsedJson.config : '';
  const auth = isPlainObject(parsedJson.auth) ? parsedJson.auth : {};
  const { parseTomlSafe } = require('./toml');
  const parsed = configText.trim() ? parseTomlSafe(configText) : { ok: true, value: {} };
  if (!parsed.ok) return { importable: false, reason: 'config.toml 无法解析' };
  const config = isPlainObject(parsed.value) ? parsed.value : {};
  const modelProvider = typeof config.model_provider === 'string' && config.model_provider.trim() ? config.model_provider.trim() : 'openai';
  const table = isPlainObject(config.model_providers) ? config.model_providers : {};
  const def = isPlainObject(table[modelProvider]) ? table[modelProvider] : null;
  const baseUrl = def && typeof def.base_url === 'string' ? def.base_url.trim() : '';
  const wireApi = def ? (normalizeWireApi(def.wire_api) || 'responses') : '';
  const model = typeof config.model === 'string' ? config.model.trim() : '';
  const authKey = typeof auth.OPENAI_API_KEY === 'string' ? auth.OPENAI_API_KEY.trim() : '';
  const hasChatGptAuth = typeof auth.auth_mode === 'string' && auth.auth_mode.toLowerCase().includes('chatgpt');
  if (!baseUrl) {
    return { importable: false, reason: hasChatGptAuth || !authKey ? '官方登录账号，不支持按对话切换' : '缺少 base_url', baseUrl: '', model, wireApi };
  }
  if (wireApi !== 'responses') {
    return { importable: false, reason: `wire_api=${wireApi}，仅支持 responses`, baseUrl, model, wireApi };
  }
  const resolved = resolveProviderKey(def, null, envMap);
  const key = resolved.key || authKey;
  if (!key) return { importable: false, reason: '缺少 API Key', baseUrl, model, wireApi };
  if (!/^https?:\/\//i.test(baseUrl)) return { importable: false, reason: 'base_url 不是 http/https 地址', baseUrl, model, wireApi };
  return {
    importable: true,
    reason: '',
    baseUrl,
    wireApi,
    model,
    key,
    headers: stringMap(def.http_headers),
    query: stringMap(def.query_params),
  };
}

module.exports = {
  PROVIDER_ID,
  SECTION_HEADER,
  START_MARK,
  END_MARK,
  removeManagedSection,
  hasManagedSection,
  setTopLevelKey,
  applyOverlay,
  analyzeConfig,
  parseCcSwitchProvider,
};
