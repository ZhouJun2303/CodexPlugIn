'use strict';

// Plain Node test suite for the pure-JS plugin runtime modules.
// Run: node tests/runtime.test.js

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const ROOT = path.join(__dirname, '..');
const RT = path.join(ROOT, 'inject');

const { parseToml, parseTomlSafe } = require(path.join(RT, 'toml'));
const { analyzeConfig } = require(path.join(RT, 'provider-parse'));
const overlay = require(path.join(RT, 'config-overlay'));
const { sha256Hex } = require(path.join(RT, 'util'));
const ccswitch = require(path.join(RT, 'ccswitch'));
const { ProviderStore } = require(path.join(RT, 'provider-store'));
const router = require(path.join(RT, 'router'));
const { createGateway } = require(path.join(RT, 'gateway'));
const reasoningPolicy = require(path.join(RT, 'reasoning'));
const { TurnMeter, RequestMeter, SpeedMeter } = require(path.join(RT, 'speed'));
const monitor = require(path.join(RT, 'monitor'));

let passed = 0;
const failures = [];
async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log('ok   ' + name);
  } catch (e) {
    failures.push({ name, error: e });
    console.log('FAIL ' + name + '\n     ' + (e && e.stack || e));
  }
}

function tmpDir(name) {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'codex-plugin-test-' + name + '-'));
}

function ccRow(id, url, key, extra = '') {
  return {
    id, name: 'Relay ' + id,
    settings_config: JSON.stringify({
      config: 'model_provider = "custom"\n[model_providers.custom]\nbase_url = "' + url + '"\n' + extra,
      auth: { OPENAI_API_KEY: key },
    }),
  };
}

(async () => {
  await test('toml: basic config structure', () => {
    const t = parseToml(`
model_provider = "custom"
model = "gpt-6.3"
[model_providers.custom]
name = "custom"
base_url = "https://example.com/v1"
wire_api = "responses"
requires_openai_auth = false
experimental_bearer_token = "sk-abc"
[model_providers.custom.http_headers]
X-Test = "1"
[projects."d:\\\\mygit"]
trust_level = "trusted"
`);
    assert.strictEqual(t.model_provider, 'custom');
    assert.strictEqual(t.model_providers.custom.base_url, 'https://example.com/v1');
    assert.strictEqual(t.model_providers.custom.http_headers['X-Test'], '1');
    assert.strictEqual(t.projects['d:\\mygit'].trust_level, 'trusted');
  });

  await test('toml: multiline strings, arrays, inline tables', () => {
    const t = parseToml(`
notify = [ "a.exe", "turn-ended" ]
instructions = """
line1
"line2" \\n
"""
literal = '''
raw \\ text
'''
query_params = { api-version = "2025-04-01", x = "y" }
[model_providers.x]
http_headers = { Authorization = "Bearer abc" }
`);
    assert.deepStrictEqual(t.notify, ['a.exe', 'turn-ended']);
    assert.strictEqual(t.instructions, 'line1\n"line2" \n\n');
    assert.strictEqual(t.literal, 'raw \\ text\n');
    assert.strictEqual(t.query_params['api-version'], '2025-04-01');
    assert.strictEqual(t.model_providers.x.http_headers.Authorization, 'Bearer abc');
  });

  await test('toml: parses the real ~/.codex/config.toml when present', () => {
    const real = path.join(os.homedir(), '.codex', 'config.toml');
    if (!fs.existsSync(real)) return;
    const res = parseTomlSafe(fs.readFileSync(real, 'utf8'));
    assert.strictEqual(res.ok, true, res.error && res.error.message);
    assert.ok(typeof res.value === 'object');
  });

  await test('toml: rejects malformed config', () => {
    const res = parseTomlSafe('model_provider = "x"\n[unterminated\n');
    assert.strictEqual(res.ok, false);
  });

  await test('provider-parse: explicit bearer token config', () => {
    const parsed = parseToml(`
model_provider = "custom"
[model_providers.custom]
base_url = "https://relay.example"
experimental_bearer_token = "sk-test-123456"
`);
    const a = analyzeConfig(parsed, null, {});
    assert.strictEqual(a.modelProvider, 'custom');
    assert.strictEqual(a.original.kind, 'api_key');
    assert.strictEqual(a.original.baseUrl, 'https://relay.example');
    assert.strictEqual(a.original.key, 'sk-test-123456');
    assert.strictEqual(a.overlayMode, 'local_token');
  });

  await test('provider-parse: official chatgpt auth', () => {
    const parsed = parseToml('model = "gpt-5"\n');
    const a = analyzeConfig(parsed, { tokens: { access_token: 'oauth', refresh_token: 'r' } }, {});
    assert.strictEqual(a.original.kind, 'forward');
    assert.strictEqual(a.original.baseUrl, 'https://chatgpt.com/backend-api/codex');
    assert.strictEqual(a.overlayMode, 'openai_auth');
  });

  await test('provider-parse: api key in auth.json with requires_openai_auth', () => {
    const parsed = parseToml(`
model_provider = "custom"
[model_providers.custom]
base_url = "https://relay.example"
requires_openai_auth = true
`);
    const a = analyzeConfig(parsed, { OPENAI_API_KEY: 'sk-auth' }, {});
    assert.strictEqual(a.original.kind, 'api_key');
    assert.strictEqual(a.original.key, 'sk-auth');
    assert.strictEqual(a.overlayMode, 'local_token');
  });

  await test('provider-parse: env_key resolved and config candidates listed', () => {
    const parsed = parseToml(`
model_provider = "custom"
[model_providers.custom]
base_url = "https://relay.example"
env_key = "RELAY_KEY"
[model_providers.second]
base_url = "https://second.example/v1"
experimental_bearer_token = "sk-second"
`);
    const a = analyzeConfig(parsed, null, { RELAY_KEY: 'sk-env' });
    assert.strictEqual(a.original.kind, 'api_key');
    assert.strictEqual(a.original.key, 'sk-env');
    assert.strictEqual(a.candidates.length, 1);
    assert.strictEqual(a.candidates[0].id, 'cfg:second');
    assert.strictEqual(a.candidates[0].baseUrl, 'https://second.example/v1');
  });

  await test('overlay: apply, detect and remove', () => {
    const original = `model_provider = "custom" # active\nmodel = "gpt-6.3"\n\n[model_providers.custom]\nbase_url = "https://relay.example"\nwire_api = "responses"\n`;
    const patched = overlay.applyOverlay(original, { port: 57325, token: 'abc123', localToken: 'local', mode: 'local_token' });
    assert.ok(overlay.hasManagedSection(patched));
    assert.ok(/^model_provider = "codex_plugin"$/m.test(patched));
    assert.ok(patched.includes('base_url = "http://127.0.0.1:57325/abc123"'));
    assert.ok(patched.includes('requires_openai_auth = false'));
    assert.ok(patched.includes('experimental_bearer_token = "local"'));
    const parsed = parseToml(patched);
    assert.strictEqual(parsed.model_provider, 'codex_plugin');
    assert.strictEqual(parsed.model_providers.codex_plugin.wire_api, 'responses');
    assert.strictEqual(parsed.model_providers.custom.base_url, 'https://relay.example');
    const again = overlay.applyOverlay(patched, { port: 57325, token: 'abc123', localToken: 'local', mode: 'local_token' });
    assert.strictEqual((again.match(/model_provider = /g) || []).length, 1);
    assert.strictEqual((again.match(/\[model_providers\.codex_plugin\]/g) || []).length, 1);
    const stripped = overlay.removeManagedSection(patched, 'custom');
    assert.ok(!stripped.includes('codex_plugin'));
    assert.ok(/^model_provider = "custom"$/m.test(stripped));
    assert.ok(stripped.includes('[model_providers.custom]'));
    assert.ok(stripped.includes('model = "gpt-6.3"'));
  });

  await test('overlay: openai_auth mode and insertion when model_provider missing', () => {
    const text = `[model_providers.custom]\nbase_url = "https://x"\n`;
    const patched = overlay.applyOverlay(text, { port: 57325, token: 't', localToken: '', mode: 'openai_auth' });
    const parsed = parseToml(patched);
    assert.strictEqual(parsed.model_provider, 'codex_plugin');
    assert.strictEqual(parsed.model_providers.codex_plugin.requires_openai_auth, true);
    assert.strictEqual(parsed.model_providers.codex_plugin.experimental_bearer_token, undefined);
    assert.strictEqual(parsed.model_providers.custom.base_url, 'https://x');
  });

  await test('overlay: verify the gateway independently of project, MCP and notify edits', () => {
    const original = '# settings\nmodel_provider = "demo" # active\nnotify = ["old"]\n[profiles.work]\nmodel_provider = "other"\n';
    const opts = { port: 49552, token: 'test', localToken: 'temp', mode: 'local_token' };
    const applied = overlay.applyOverlay(original, opts);
    const hash = sha256Hex(applied);
    const edit = text => text.replace('old', 'new').replace('[profiles.work]',
      '[projects.test]\ntrust_level = "trusted"\n[mcp_servers.test]\ncommand = "test"\n[profiles.work]');
    assert.strictEqual(overlay.recoverOverlay(edit(applied), original, hash), edit(original));
    const extra = '[projects.second]\ntrust_level = "trusted"\n';
    assert.strictEqual(overlay.recoverOverlay(applied + extra, original, hash), original + extra);
    // CC Switch changes the top-level provider while the managed block remains.
    // Recovery keeps that external choice instead of restoring the old selector.
    const switched = edit(applied).replace('model_provider = "codex_plugin"', 'model_provider = "openai"') +
      '[model_providers.openai]\nname = "OpenAI"\n';
    const switchedExpected = edit(original).replace('model_provider = "demo" # active', 'model_provider = "openai"') +
      '[model_providers.openai]\nname = "OpenAI"\n';
    assert.strictEqual(overlay.recoverOverlay(switched, original, hash), switchedExpected);
    for (const bad of [
      applied.replace('49552', '9999'), applied.replace('temp', 'new'), applied.replace(overlay.START_MARK, ''),
      applied.replace(overlay.END_MARK, ''), applied + overlay.START_MARK, applied + 'extra = true\n',
      'model_provider = "other"\n' + applied, applied + '[model_providers.codex_plugin.http_headers]\nfoo = "bad"',
      applied + '[unterminated',
    ]) assert.throws(() => overlay.recoverOverlay(bad, original, hash), /已保留/);
    const empty = overlay.applyOverlay('', opts);
    assert.strictEqual(overlay.recoverOverlay(empty + extra, '', sha256Hex(empty)), extra);
  });

  await test('overlay: parseCcSwitchProvider variants', () => {
    const ok = overlay.parseCcSwitchProvider(JSON.stringify({
      config: 'model_provider = "custom"\nmodel = "gpt-6.3"\n[model_providers.custom]\nbase_url = "https://code.example"\nwire_api = "responses"\n',
      auth: { OPENAI_API_KEY: 'sk-cc' },
    }), {});
    assert.strictEqual(ok.importable, true);
    assert.strictEqual(ok.baseUrl, 'https://code.example');
    assert.strictEqual(ok.key, 'sk-cc');
    assert.strictEqual(ok.model, 'gpt-6.3');
    assert.strictEqual(ok.reasoningEffort, '');

    const effort = overlay.parseCcSwitchProvider(JSON.stringify({
      config: 'model_provider = "custom"\nmodel = "deepseek-flash"\nmodel_reasoning_effort = "xhigh"\n' +
        '[model_providers.custom]\nbase_url = "https://code.example"\nwire_api = "responses"\n',
      auth: { OPENAI_API_KEY: 'sk-cc' },
    }), {});
    assert.strictEqual(effort.importable, true);
    assert.strictEqual(effort.model, 'deepseek-flash');
    assert.strictEqual(effort.reasoningEffort, 'xhigh');

    const official = overlay.parseCcSwitchProvider(JSON.stringify({ config: '', auth: { auth_mode: 'chatgpt', tokens: {} } }), {});
    assert.strictEqual(official.importable, false);

    const chat = overlay.parseCcSwitchProvider(JSON.stringify({
      config: 'model_provider = "x"\n[model_providers.x]\nbase_url = "https://a"\nwire_api = "chat"\n',
      auth: { OPENAI_API_KEY: 'k' },
    }), {});
    assert.strictEqual(chat.importable, false);
    assert.ok(/responses/.test(chat.reason));
  });

  await test('ccswitch: auto-merge the original by full request settings without importing its key', () => {
    const dir = tmpDir('cc-original');
    const store = new ProviderStore({ dataDir: dir });
    const key = 'sk-test-original-secret';
    const url = 'https://code.example/v1';
    const { original } = analyzeConfig(parseToml(
      'model_provider = "custom"\n[model_providers.custom]\nbase_url = "https://CODE.example:443/v1/"\n'
    ), { OPENAI_API_KEY: key }, {});
    store.setRuntimeProviders(original, []);
    const rows = [
      ccRow('remote', url, key),
      ccRow('other-key', url, 'sk-test-different-secret'),
      ccRow('other-path', 'https://code.example', key),
      ccRow('header', url, key, 'http_headers = { "X-Tenant" = "different" }'),
      ccRow('query', url, key, 'query_params = { tenant = "different" }'),
    ];
    const result = ccswitch.previewRows(store, rows);
    const preview = ccswitch.publicPreview(result);
    assert.deepStrictEqual(preview.items.map((p) => p.selectable), [false, true, true, true, true]);
    assert.strictEqual(preview.items[0].matchesOriginal, true);
    assert.strictEqual(preview.items[0].alreadyImported, true);
    assert.ok(!JSON.stringify(preview).includes('sk-test-'));
    const view = ccswitch.providerView(store, preview, '');
    assert.strictEqual(view.providers.length, 1);
    assert.strictEqual(view.providers[0].name, 'Relay remote');
    assert.strictEqual(view.providers[0].mergedCcSwitch, true);
    assert.strictEqual(view.providers[0].id, '__original__');
    assert.strictEqual(original.name, '原配置（custom）');
    assert.deepStrictEqual(ccswitch.importItems(store, ['remote'], result.items), { imported: 0, skipped: 1 });
    assert.ok(!fs.existsSync(store.providersFile));
    store.setRuntimeProviders({ ...original, kind: 'forward', key: '' }, []);
    assert.strictEqual(ccswitch.previewRows(store, rows).items[0].selectable, true);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  await test('ccswitch: saved duplicates collapse in the UI while old bindings and updates still work', () => {
    const dir = tmpDir('cc-saved');
    const store = new ProviderStore({ dataDir: dir });
    const url = 'https://relay.example';
    const rows = [ccRow('one', url, 'key-a'), ccRow('two', url + '/', 'key-a')];
    const result = ccswitch.previewRows(store, rows);
    assert.deepStrictEqual(ccswitch.importItems(store, ['one', 'two'], result.items), { imported: 1, skipped: 1 });
    assert.strictEqual(store.providers.length, 1);
    const thread = '11111111-2222-3333-4444-555555555555';
    store.bindThread(thread, 'cc:one');
    store.setDefaultProvider('cc:one');
    const original = { id: '__original__', name: 'original', kind: 'api_key', baseUrl: url, key: 'key-a' };
    store.setRuntimeProviders(original, []);
    const view = ccswitch.providerView(store, null, thread);
    assert.strictEqual(view.providers.length, 1);
    assert.strictEqual(view.providers[0].name, 'Relay one');
    assert.strictEqual(view.providers[0].isDefault, true);
    assert.strictEqual(view.bindingProviderId, '__original__');
    assert.strictEqual(view.displayId('cc:one'), '__original__', 'other conversation rows use the same merged provider name');
    assert.strictEqual(view.defaultProviderId, '__original__');
    assert.strictEqual(store.defaultProviderId, 'cc:one');
    assert.strictEqual(router.resolveRoute(store, { session_id: thread }).providerId, 'cc:one');
    store.bindThread(thread, '__original__');
    store.bindThread(thread, 'cc:one', 'turn-1');
    assert.strictEqual(ccswitch.providerView(store, null, thread).pendingProviderId, '__original__');
    store.bindThread(thread, 'cc:one');

    // A changed CC Switch key must be offered as an update, never silently applied.
    const update = ccswitch.previewRows(store, [ccRow('one', url, 'key-b')]);
    assert.ok(update.items[0].selectable && update.items[0].changed);
    assert.strictEqual(store.getProvider('cc:one').key, 'key-a');
    assert.strictEqual(ccswitch.importItems(store, ['one'], update.items).imported, 1);
    assert.strictEqual(ccswitch.providerView(store, null, thread).providers.length, 2);
    assert.strictEqual(store.getBinding(thread), 'cc:one');
    assert.strictEqual(store.getProvider('cc:one').key, 'key-b');
    assert.strictEqual(original.key, 'key-a');
    fs.rmSync(dir, { recursive: true, force: true });
  });

  await test('ccswitch: imports model and reasoning effort overrides and offers updates when they change', () => {
    const dir = tmpDir('cc-overrides');
    const store = new ProviderStore({ dataDir: dir });
    const url = 'https://deepseek.example/v1';
    const rowWith = (model, effort) => ({
      id: 'ds', name: 'DeepSeek',
      settings_config: JSON.stringify({
        config: 'model_provider = "sub2api"\nmodel = "' + model + '"\nmodel_reasoning_effort = "' + effort + '"\n' +
          '[model_providers.sub2api]\nbase_url = "' + url + '"\nwire_api = "responses"\n',
        auth: { OPENAI_API_KEY: 'sk-ds' },
      }),
    });
    const first = ccswitch.previewRows(store, [rowWith('deepseek-flash', 'xhigh')]);
    assert.strictEqual(first.items[0].model, 'deepseek-flash');
    assert.strictEqual(first.items[0].reasoningEffort, 'xhigh');
    assert.strictEqual(ccswitch.publicPreview(first).items[0].reasoningEffort, 'xhigh');
    assert.strictEqual(ccswitch.importItems(store, ['ds'], first.items).imported, 1);
    const imported = store.getProvider('cc:ds');
    assert.strictEqual(imported.model, 'deepseek-flash');
    assert.strictEqual(imported.reasoningEffort, 'xhigh');
    assert.strictEqual(imported.followCodex, true, 'new CC Switch imports follow Codex until explicitly changed');
    store.updateProvider(imported.id, { followCodex: false });

    const same = ccswitch.previewRows(store, [rowWith('deepseek-flash', 'xhigh')]);
    assert.strictEqual(same.items[0].changed, false);
    assert.strictEqual(same.items[0].selectable, false);

    const updated = ccswitch.previewRows(store, [rowWith('deepseek-pro', 'high')]);
    assert.strictEqual(updated.items[0].changed, true);
    assert.strictEqual(updated.items[0].selectable, true);
    assert.strictEqual(store.getProvider('cc:ds').model, 'deepseek-flash', 'updates wait for confirmation');
    assert.strictEqual(ccswitch.importItems(store, ['ds'], updated.items).imported, 1);
    assert.strictEqual(store.getProvider('cc:ds').model, 'deepseek-pro');
    assert.strictEqual(store.getProvider('cc:ds').followCodex, false);
    assert.strictEqual(store.getProvider('cc:ds').reasoningEffort, 'high');
    fs.rmSync(dir, { recursive: true, force: true });
  });

  await test('store/ccswitch: original overrides stay opt-in and CC Switch never auto-pins models', () => {
    const dir = tmpDir('cc-original-overrides');
    try {
      const url = 'https://relay.example/v1';
      const key = 'sk-orig';
      const row = (id, name, model, effort, apiKey) => ({
        id, name,
        settings_config: JSON.stringify({
          config: 'model_provider = "custom"\nmodel = "' + model + '"\nmodel_reasoning_effort = "' + effort + '"\n' +
            '[model_providers.custom]\nbase_url = "' + url + '"\nwire_api = "responses"\n',
          auth: { OPENAI_API_KEY: apiKey || key },
        }),
      });
      const store = new ProviderStore({ dataDir: dir });
      const original = { id: '__original__', name: 'orig', kind: 'api_key', baseUrl: url, key };
      store.setRuntimeProviders(original, []);
      store.upsertImportedBatch([{ id: 'cc:local', name: 'Local', baseUrl: url, apiKey: 'sk-local', source: 'ccswitch:local' }]);
      const file = JSON.parse(fs.readFileSync(store.providersFile, 'utf8'));
      delete file.providers[0].model;
      delete file.providers[0].reasoningEffort;
      delete file.originalOverrides;
      fs.writeFileSync(store.providersFile, JSON.stringify(file));

      const reloaded = new ProviderStore({ dataDir: dir });
      reloaded.setRuntimeProviders(original, []);
      assert.strictEqual(reloaded.getProvider('__original__').model, '');
      assert.strictEqual(reloaded.getProvider('__original__').reasoningEffort, '');
      assert.strictEqual(reloaded.getProvider('cc:local').model, '');
      assert.strictEqual(reloaded.getProvider('cc:local').reasoningEffort, '');

      const rows = [row('remote', 'Official', 'gpt-5.6-sol', 'xhigh'), row('local', 'Local', 'gpt-5.6-sol', 'xhigh', 'sk-local')];
      const preview = ccswitch.previewRows(reloaded, rows);
      assert.strictEqual(preview.items[0].matchesOriginal, true);
      assert.strictEqual(preview.items[0].selectable, false, 'the merged original is never updated from CC Switch');
      assert.strictEqual(preview.items[1].changed, false, 'a follow-Codex provider is not pinned by CC Switch model fields');
      assert.strictEqual(reloaded.getProvider('__original__').model, '', 'previewing keeps Codex model selection untouched');
      assert.strictEqual(reloaded.getProvider('cc:local').model, '', 'previewing never backfills overrides');

      const renamed = ccswitch.previewRows(reloaded, [row('local', 'Local Renamed', 'gpt-5.6-sol', 'xhigh', 'sk-local')]);
      assert.strictEqual(renamed.items[0].changed, true);
      assert.deepStrictEqual(ccswitch.importItems(reloaded, ['local'], renamed.items), { imported: 1, skipped: 0 });
      assert.strictEqual(reloaded.getProvider('cc:local').name, 'Local Renamed');
      assert.strictEqual(reloaded.getProvider('cc:local').model, '', 'CC Switch updates keep following Codex');
      assert.strictEqual(reloaded.getProvider('cc:local').reasoningEffort, '');

      const originalOnly = ccswitch.previewRows(reloaded, [rows[0]]);
      assert.deepStrictEqual(ccswitch.importItems(reloaded, ['remote'], originalOnly.items), { imported: 0, skipped: 1 });
      assert.strictEqual(reloaded.providers.length, 1);
      assert.strictEqual(reloaded.getProvider('__original__').model, '');

      reloaded.updateProvider('__original__', { model: 'gpt-6.3', reasoningEffort: 'high' });
      assert.strictEqual(reloaded.getProvider('__original__').model, 'gpt-6.3');
      assert.strictEqual(reloaded.getProvider('__original__').reasoningEffort, 'high');
      const again = new ProviderStore({ dataDir: dir });
      again.setRuntimeProviders(original, []);
      assert.strictEqual(again.getProvider('__original__').model, 'gpt-6.3');
      assert.strictEqual(again.getProvider('__original__').reasoningEffort, 'high');
      again.updateProvider('__original__', { model: '', reasoningEffort: '' });
      assert.strictEqual(again.getProvider('__original__').model, '');
      assert.strictEqual(JSON.parse(fs.readFileSync(again.providersFile, 'utf8')).originalOverrides, undefined);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  await test('store: legacy GPT pins follow Codex, custom models and explicit switches survive reloads', () => {
    const dir = tmpDir('follow-codex');
    try {
      const url = 'https://relay.example';
      const original = { id: '__original__', name: 'Original', kind: 'api_key', baseUrl: url, key: 'key' };
      const candidate = { ...original, id: 'cfg:local', name: 'local', source: 'config' };
      const store = new ProviderStore({ dataDir: dir });
      const gpt = { model: 'gpt-5.6-sol', reasoningEffort: 'xhigh' };
      const ds = { model: 'deepseek-flash', reasoningEffort: 'max' };
      store.upsertImportedBatch([
        { id: 'cc:gpt', name: 'GPT', baseUrl: url, apiKey: 'key', ...gpt },
        { id: 'cc:ds', name: 'DeepSeek', baseUrl: url, apiKey: 'ds', ...ds },
      ]);
      const legacy = JSON.parse(fs.readFileSync(store.providersFile));
      legacy.version = 2;
      legacy.originalOverrides = gpt;
      for (const p of legacy.providers) delete p.followCodex;
      fs.writeFileSync(store.providersFile, JSON.stringify(legacy));
      const reload = () => {
        const s = new ProviderStore({ dataDir: dir });
        s.setRuntimeProviders(original, [candidate]);
        return s;
      };
      const migrated = reload();
      assert.deepStrictEqual(migrated.sanitizeForUi().map(p => p.followCodex), [true, true, true, false]);
      migrated.updateProvider(original.id, { followCodex: false });
      migrated.updateProvider(candidate.id, { followCodex: false, ...ds });
      migrated.updateProvider('cc:ds', { followCodex: true });
      const next = reload();
      assert.deepStrictEqual(next.sanitizeForUi().map(p => p.followCodex), [false, false, true, true]);
      assert.strictEqual(next.getProvider(candidate.id).model, ds.model);
      assert.strictEqual(next.getProvider('cc:ds').reasoningEffort, 'max', 'inactive overrides remain editable');
      assert.strictEqual(next.getProvider(original.id).model, gpt.model);
      assert.ok(ccswitch.providerView(next, null, '').providers.some(p => p.id === 'cc:gpt'),
        'the original and a CC copy with different switches must stay distinguishable');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  await test('store: original overrides publish only after persistence succeeds', () => {
    const dir = tmpDir('original-override-atomic');
    const util = require('../inject/util');
    const previous = util.dpapiProtect;
    const safeStorage = {
      isEncryptionAvailable: () => true,
      encryptString: (text) => Buffer.from(text),
      decryptString: (bytes) => bytes.toString(),
    };
    try {
      const store = new ProviderStore({ dataDir: dir, safeStorage });
      store.setRuntimeProviders({ id: '__original__', name: 'orig', kind: 'api_key',
        baseUrl: 'https://original.example', key: 'original-key' }, []);
      store.addProvider({ name: 'Relay', baseUrl: 'https://relay.example', apiKey: 'secret' });
      store.safeStorage = null;
      util.dpapiProtect = () => null;
      assert.throws(() => store.updateProvider('__original__', { model: 'deepseek-flash' }), /系统加密不可用/);
      assert.strictEqual(store.getProvider('__original__').model, '', 'failed persistence must not change live routing');
      const saved = JSON.parse(fs.readFileSync(store.providersFile, 'utf8'));
      assert.strictEqual(saved.originalOverrides, undefined);
    } finally {
      util.dpapiProtect = previous;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  await test('ccswitch: a batch encrypts once per field and a bad selection cannot partially commit', () => {
    const dir = tmpDir('cc-batch');
    try {
      let encryptions = 0;
      const safeStorage = {
        isEncryptionAvailable: () => true,
        encryptString: text => { encryptions++; return Buffer.from(text); },
        decryptString: bytes => bytes.toString(),
      };
      const store = new ProviderStore({ dataDir: dir, safeStorage });
      const rows = Array.from({ length: 20 }, (_, i) => ccRow(String(i), 'https://p' + i + '.example', 'key-' + i));
      const { items } = ccswitch.previewRows(store, rows);
      const ids = rows.map(row => row.id);
      const invalid = [...items.slice(0, -1), { ...items.at(-1), baseUrl: 'not a url' }];
      assert.throws(() => ccswitch.importItems(store, ids, invalid), /http/);
      assert.strictEqual(store.providers.length, 0);
      assert.strictEqual(fs.existsSync(store.providersFile), false);
      assert.deepStrictEqual(ccswitch.importItems(store, ids, items), { imported: 20, skipped: 0 });
      assert.strictEqual(encryptions, 40);
      assert.deepStrictEqual(new ProviderStore({ dataDir: dir, safeStorage }).providers, store.providers);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  await test('util: stale temp resource paths in config are repaired', () => {
    const util = require(path.join(RT, 'util'));
    const res = 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1212.4238.0_x64__2p2nqsd0c76g0\\app\\resources';
    const basic = 'notify = [ "C:\\\\Users\\\\x\\\\AppData\\\\Local\\\\Temp\\\\cp-launch-test2\\\\app\\\\resources\\\\cua_node\\\\x.exe", "turn-ended" ]';
    const literal = "command = 'C:\\Users\\x\\AppData\\Local\\Temp\\cp-launch-test9\\app\\resources\\cua_node\\bin\\node_repl.exe'";
    const out = util.sanitizeStaleResourcePaths(basic + '\n' + literal, res);
    assert.ok(out.includes('"C:\\\\Program Files\\\\WindowsApps\\\\OpenAI.Codex_26.1212.4238.0_x64__2p2nqsd0c76g0\\\\app\\\\resources\\\\cua_node\\\\x.exe"'), out);
    assert.ok(out.includes("'C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1212.4238.0_x64__2p2nqsd0c76g0\\app\\resources\\cua_node\\bin\\node_repl.exe'"), out);
    assert.ok(!out.includes('cp-launch-test'), out);
    const untouched = 'notify = ["C:\\\\Users\\\\x\\\\normal\\\\path.exe"]';
    assert.strictEqual(util.sanitizeStaleResourcePaths(untouched, res), untouched);
  });

  await test('store: recent conversations default to two and persist visibility and count independently', () => {
    const dataDir = tmpDir('recent-settings');
    try {
      fs.writeFileSync(path.join(dataDir, 'settings.json'), '{"entrySpeedVisible":false}');
      const store = new ProviderStore({ dataDir });
      assert.strictEqual(store.settings.recentVisible, true);
      assert.strictEqual(store.settings.recentCount, 2);
      assert.strictEqual(store.settings.desktopMonitor, false);
      store.setPrefs({ recentCount: 4 });
      store.setPrefs({ recentVisible: false });
      store.setPrefs({ recentCount: 999, recentVisible: 'true' });
      assert.strictEqual(store.settings.hideDesktopWhenOpen, false);
      assert.strictEqual(store.settings.showHudWhenOpen, false);
      store.setPrefs({ hideDesktopWhenOpen: true, showHudWhenOpen: true });
      store.setPrefs({ hideDesktopWhenOpen: false, showHudWhenOpen: 'no' });
      store.setPrefs({ desktopMonitor: true });
      store.setPrefs({ desktopMonitor: 'yes' });
      assert.deepStrictEqual(new ProviderStore({ dataDir }).settings,
        { hudVisible: true, entrySpeedVisible: false, recentVisible: false, recentCount: 4, desktopMonitor: true,
          hideDesktopWhenOpen: false, showHudWhenOpen: true });
    } finally { fs.rmSync(dataDir, { recursive: true, force: true }); }
  });

  await test('store: CRUD, DPAPI fallback, bindings and sanitization', () => {
    const dir = tmpDir('store');
    const store = new ProviderStore({ dataDir: dir });
    store.addProvider({ name: 'Relay A', baseUrl: 'https://a.example/', apiKey: 'sk-secret-a' });
    const id = store.providers[0].id;
    assert.strictEqual(store.providers[0].baseUrl, 'https://a.example');
    assert.throws(() => store.addProvider({ name: '', baseUrl: 'https://a', apiKey: 'k' }));
    assert.throws(() => store.addProvider({ name: 'x', baseUrl: 'ftp://a', apiKey: 'k' }));
    const thread = '11111111-2222-3333-4444-555555555555';
    store.bindThread(thread, id);
    store.setDefaultProvider(id);
    const reloaded = new ProviderStore({ dataDir: dir });
    assert.strictEqual(reloaded.getProvider(id).key, 'sk-secret-a');
    assert.strictEqual(reloaded.getBinding(thread), id);
    assert.strictEqual(reloaded.defaultProviderId, id);
    const raw = fs.readFileSync(path.join(dir, 'providers.json'), 'utf8');
    assert.ok(!raw.includes('sk-secret-a'), 'key must be encrypted at rest');
    assert.ok(raw.includes('"key": "dpapi:'), 'DPAPI fallback should be used when safeStorage is absent');
    const ui = reloaded.sanitizeForUi();
    assert.ok(!JSON.stringify(ui).includes('sk-secret-a'));
    assert.strictEqual(ui[0].maskedKey, 'sk-s…et-a');
    reloaded.deleteProvider(id);
    assert.strictEqual(reloaded.getBinding(thread), '');
    assert.strictEqual(reloaded.defaultProviderId, '__original__');
    // A safeStorage object whose getter/binding throws must not fail store initialization.
    const dir2 = tmpDir('store-throw');
    const throwing = { isEncryptionAvailable() { throw new Error('No such binding was linked: electron_browser_safe_storage'); } };
    const s2 = new ProviderStore({ dataDir: dir2, safeStorage: throwing });
    s2.addProvider({ name: 'Relay B', baseUrl: 'https://b.example', apiKey: 'sk-secret-b' });
    const r2 = new ProviderStore({ dataDir: dir2 });
    assert.strictEqual(r2.providers[0].key, 'sk-secret-b');
    assert.ok(fs.readFileSync(path.join(dir2, 'providers.json'), 'utf8').includes('"key": "dpapi:'));
    fs.rmSync(dir2, { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  });

  await test('store: model and reasoning effort overrides persist, update and clear', () => {
    const dir = tmpDir('store-overrides');
    try {
      const store = new ProviderStore({ dataDir: dir });
      const p = store.addProvider({ name: 'DeepSeek', baseUrl: 'https://ds.example', apiKey: 'sk-ds',
        model: ' deepseek-flash ', reasoningEffort: ' xhigh ' });
      assert.strictEqual(p.model, 'deepseek-flash');
      assert.strictEqual(p.reasoningEffort, 'xhigh');
      assert.strictEqual(store.sanitizeForUi()[0].model, 'deepseek-flash');
      assert.strictEqual(store.sanitizeForUi()[0].reasoningEffort, 'xhigh');
      assert.throws(() => store.addProvider({ name: 'bad', baseUrl: 'https://bad.example', apiKey: 'k', model: 'a\u0000b' }), /模型名称/);

      const reloaded = new ProviderStore({ dataDir: dir });
      assert.strictEqual(reloaded.getProvider(p.id).model, 'deepseek-flash');
      assert.strictEqual(reloaded.getProvider(p.id).reasoningEffort, 'xhigh');
      reloaded.updateProvider(p.id, { model: 'deepseek-pro' });
      assert.strictEqual(reloaded.getProvider(p.id).model, 'deepseek-pro');
      assert.strictEqual(reloaded.getProvider(p.id).reasoningEffort, 'xhigh', 'omitted fields stay unchanged');
      reloaded.updateProvider(p.id, { model: '', reasoningEffort: '' });
      assert.strictEqual(reloaded.getProvider(p.id).model, '');
      assert.strictEqual(reloaded.getProvider(p.id).reasoningEffort, '');
      assert.strictEqual(new ProviderStore({ dataDir: dir }).getProvider(p.id).model, '');
      // Records saved before overrides existed load with empty values.
      const legacy = JSON.parse(fs.readFileSync(path.join(dir, 'providers.json'), 'utf8'));
      delete legacy.providers[0].model;
      delete legacy.providers[0].reasoningEffort;
      fs.writeFileSync(path.join(dir, 'providers.json'), JSON.stringify(legacy));
      const restored = new ProviderStore({ dataDir: dir }).getProvider(p.id);
      assert.strictEqual(restored.model, '');
      assert.strictEqual(restored.reasoningEffort, '');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  await test('router: thread id extraction and route resolution', () => {
    assert.strictEqual(router.extractThreadId({ 'x-codex-turn-metadata': JSON.stringify({ thread_id: 'AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE' }) }), 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee');
    assert.strictEqual(router.extractThreadId({ 'x-codex-turn-metadata': Buffer.from(JSON.stringify({ thread_id: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee' })).toString('base64') }), 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee');
    assert.strictEqual(router.extractThreadId({ session_id: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee' }), 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee');
    assert.strictEqual(router.extractThreadId({
      'x-codex-turn-metadata': JSON.stringify({ thread_id: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee' }),
      session_id: '11111111-2222-3333-4444-555555555555',
    }), 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee');
    assert.strictEqual(router.extractThreadId({ 'x-codex-thread-id': 'AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE' }), 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee');
    assert.strictEqual(router.extractThreadId({}), '');
    const client = 'client-new-thread:aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    assert.strictEqual(router.canonicalThreadId('codex:thread:local:' + client), '');
    assert.strictEqual(router.extractThreadId({ 'x-codex-thread-id': 'local:' + client,
      session_id: '11111111-2222-3333-4444-555555555555' }), '', 'never fall back from an unresolved explicit id');
    const dir = tmpDir('router');
    const store = new ProviderStore({ dataDir: dir });
    const orig = { id: '__original__', name: 'orig', kind: 'api_key', baseUrl: 'https://orig', key: 'k0' };
    const other = store.addProvider({ name: 'Other', baseUrl: 'https://other', apiKey: 'k1' });
    store.setRuntimeProviders(orig, []);
    const thread = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    let r = router.resolveRoute(store, { 'x-codex-turn-metadata': JSON.stringify({ thread_id: thread, turn_id: 'turn-a' }) });
    assert.strictEqual(r.providerId, '__original__');
    assert.strictEqual(r.turnId, 'turn-a');
    store.bindThread(thread, other.id);
    r = router.resolveRoute(store, { session_id: thread });
    assert.strictEqual(r.providerId, other.id);
    assert.strictEqual(r.provider.baseUrl, 'https://other');
    r = router.resolveRoute(store, { session_id: '99999999-2222-3333-4444-555555555555' });
    assert.strictEqual(r.providerId, '__original__');
    fs.rmSync(dir, { recursive: true, force: true });
  });

  await test('gateway: per-conversation routing, key rewrite, query, SSE streaming', async () => {
    const seen = [];
    const upstreamA = http.createServer((req, res) => {
      seen.push({ server: 'A', url: req.url, auth: req.headers.authorization, account: req.headers['chatgpt-account-id'], extra: req.headers['x-extra'] });
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      res.write('data: one\n\n');
      setTimeout(() => { res.write('data: two\n\n'); res.end('data: [DONE]\n\n'); }, 50);
    });
    const upstreamB = http.createServer((req, res) => {
      seen.push({ server: 'B', url: req.url, auth: req.headers.authorization, account: req.headers['chatgpt-account-id'] });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":"B"}');
    });
    await new Promise((r) => upstreamA.listen(0, '127.0.0.1', r));
    await new Promise((r) => upstreamB.listen(0, '127.0.0.1', r));
    const portA = upstreamA.address().port;
    const portB = upstreamB.address().port;
    const dir = tmpDir('gw');
    const store = new ProviderStore({ dataDir: dir });
    const orig = { id: '__original__', name: 'orig', kind: 'api_key', baseUrl: `http://127.0.0.1:${portA}/base`, key: 'k-orig', query: { apiVersion: 'v1' }, headers: { 'x-extra': 'orig' } };
    const b = store.addProvider({ name: 'B', baseUrl: `http://127.0.0.1:${portB}`, apiKey: 'k-b' });
    store.setRuntimeProviders(orig, []);
    const threadA = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    const threadB = '11111111-2222-3333-4444-555555555555';
    store.bindThread(threadB, b.id);
    const gateway = createGateway({
      port: 0,
      token: 'tok',
      resolveRoute: (headers) => router.resolveRoute(store, headers),
    });
    // gateway uses fixed port; find a free one first.
    const free = http.createServer(); await new Promise((r) => free.listen(0, '127.0.0.1', r)); const gwPort = free.address().port; await new Promise((r) => free.close(r));
    const gw = createGateway({ port: gwPort, token: 'tok', resolveRoute: (headers) => router.resolveRoute(store, headers) });
    const startRes = await gw.start();
    assert.strictEqual(startRes.ok, true, startRes.error);

    const call = (thread, extraHeaders) => new Promise((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1', port: gwPort, path: '/tok/responses?stream=true', method: 'POST',
        headers: Object.assign({ 'content-type': 'application/json', 'x-codex-turn-metadata': JSON.stringify({ thread_id: thread }), authorization: 'Bearer incoming' }, extraHeaders || {}),
      }, (res) => { let body = ''; res.on('data', (c) => body += c); res.on('end', () => resolve({ status: res.statusCode, body })); });
      req.on('error', reject);
      req.end('{"input":"hi"}');
    });

    const ra = await call(threadA);
    assert.strictEqual(ra.status, 200);
    assert.ok(ra.body.includes('data: one') && ra.body.includes('data: two'));
    assert.strictEqual(seen[0].server, 'A');
    assert.strictEqual(seen[0].url, '/base/responses?apiVersion=v1&stream=true');
    assert.strictEqual(seen[0].auth, 'Bearer k-orig');
    assert.strictEqual(seen[0].extra, 'orig');

    const rb = await call(threadB, { 'chatgpt-account-id': 'acc-1' });
    assert.strictEqual(rb.status, 200);
    assert.strictEqual(rb.body, '{"ok":"B"}');
    assert.strictEqual(seen[1].server, 'B');
    assert.strictEqual(seen[1].auth, 'Bearer k-b');
    assert.strictEqual(seen[1].account, undefined);

    const url = 'http://127.0.0.1:' + gwPort + '/tok/responses';
    assert.strictEqual((await fetch(url)).status, 426);
    assert.strictEqual((await fetch(url, { method: 'POST', body: '{}' })).status, 409);
    assert.strictEqual((await call(threadA, { 'x-codex-thread-id': threadB })).status, 409);
    assert.strictEqual(seen.length, 2, 'unattributed and conflicting requests never reach either provider');
    orig.headers['x-extra'] = 'bad\nprivate-value';
    const invalid = await call(threadA);
    assert.strictEqual(invalid.status, 502);
    assert.doesNotMatch(invalid.body, /private-value/);
    assert.strictEqual(seen.length, 2);
    assert.strictEqual((await call(threadB)).status, 200, 'invalid upstream headers must not take down other conversations');

    const bad = await new Promise((resolve) => {
      const req = http.request({ host: '127.0.0.1', port: gwPort, path: '/wrong/responses', method: 'POST' }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
      req.end('x');
    });
    assert.strictEqual(bad, 404);

    await gw.stop();
    await new Promise((r) => upstreamA.close(r));
    await new Promise((r) => upstreamB.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  await test('gateway: provider model and reasoning effort overrides rewrite request bodies', async () => {
    const received = [];
    const starts = [];
    const metrics = [];
    const upstream = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => body += c);
      req.on('end', () => {
        received.push({ url: req.url, auth: req.headers.authorization, length: req.headers['content-length'], body });
        let parsed;
        try { parsed = JSON.parse(body); } catch (_) { parsed = null; }
        if (parsed && parsed.stream === true) {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.end('event: response.completed\ndata: ' + JSON.stringify({ type: 'response.completed',
            response: { usage: { output_tokens: 84 } } }) + '\n\ndata: [DONE]\n\n');
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"ok":true,"usage":{"output_tokens":42}}');
      });
    });
    await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
    const port = upstream.address().port;
    const dir = tmpDir('gw-overrides');
    const store = new ProviderStore({ dataDir: dir });
    const deepseek = store.addProvider({ name: 'DeepSeek', baseUrl: `http://127.0.0.1:${port}`, apiKey: 'key-ds',
      followCodex: false, model: 'deepseek-flash', reasoningEffort: 'xhigh' });
    const plain = store.addProvider({ name: 'Plain', baseUrl: `http://127.0.0.1:${port}`, apiKey: 'key-plain',
      model: 'gpt-5.6-sol', reasoningEffort: 'xhigh' });
    assert.strictEqual(plain.followCodex, true);
    store.setRuntimeProviders({ id: '__original__', name: 'orig', kind: 'api_key', baseUrl: 'http://127.0.0.1:1', key: 'k' }, []);
    const tDeep = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    const tPlain = '11111111-2222-3333-4444-555555555555';
    store.bindThread(tDeep, deepseek.id);
    store.bindThread(tPlain, plain.id);
    const free = http.createServer(); await new Promise((r) => free.listen(0, '127.0.0.1', r)); const gwPort = free.address().port; await new Promise((r) => free.close(r));
    const gw = createGateway({ port: gwPort, token: 'tok', resolveRoute: (h) => router.resolveRoute(store, h),
      onRequestStart: (info) => starts.push(info), onRequestMetric: (info) => metrics.push(info) });
    assert.strictEqual((await gw.start()).ok, true);
    const call = (thread, body) => new Promise((resolve, reject) => {
      const payload = typeof body === 'string' ? body : JSON.stringify(body);
      const req = http.request({
        host: '127.0.0.1', port: gwPort, path: '/tok/responses', method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload),
          'x-codex-turn-metadata': JSON.stringify({ thread_id: thread }) },
      }, (res) => { let out = ''; res.on('data', (c) => out += c); res.on('end', () => resolve({ status: res.statusCode, body: out })); });
      req.on('error', reject);
      req.end(payload);
    });
    const reqBody = { model: 'gpt-6.3-astra', input: 'hi', reasoning: { effort: 'medium', summary: 'auto' } };
    assert.strictEqual((await call(tDeep, reqBody)).status, 200);
    const first = JSON.parse(received[0].body);
    assert.strictEqual(received[0].auth, 'Bearer key-ds');
    assert.strictEqual(Number(received[0].length), Buffer.byteLength(received[0].body));
    assert.strictEqual(first.model, 'deepseek-flash');
    assert.deepStrictEqual(first.reasoning, { effort: 'high', summary: 'auto' });
    assert.strictEqual(first.input, 'hi');
    assert.strictEqual(starts[0].model, 'deepseek-flash');
    assert.strictEqual(starts[0].codexModel, reqBody.model);
    assert.strictEqual(starts[0].codexEffort, reqBody.reasoning.effort);
    assert.strictEqual(starts[0].reasoningEffort, 'high');
    assert.strictEqual(metrics[0].outputTokens, 42);
    assert.ok(metrics[0].ended >= metrics[0].started);

    assert.strictEqual((await call(tPlain, reqBody)).status, 200);
    assert.strictEqual(received[1].body, JSON.stringify(reqBody), 'follow mode ignores both saved fields');
    assert.strictEqual(received[1].auth, 'Bearer key-plain');
    assert.strictEqual(starts[1].model, 'gpt-6.3-astra');
    assert.strictEqual(starts[1].reasoningEffort, 'medium');

    const nonJson = 'not json';
    assert.strictEqual((await call(tDeep, nonJson)).status, 200);
    assert.strictEqual(received[2].body, nonJson, 'non-JSON bodies forward unchanged');

    await call(tDeep, { model: 'gpt-6.3-astra', input: 'hi' });
    assert.deepStrictEqual(JSON.parse(received[3].body).reasoning, { effort: 'high' });
    await call(tPlain, { ...reqBody, stream: true });
    assert.strictEqual(metrics.at(-1).outputTokens, 84, 'streamed response.completed usage is measured');
    store.updateProvider(plain.id, { followCodex: false });
    await call(tPlain, reqBody);
    assert.strictEqual(JSON.parse(received.at(-1).body).model, 'gpt-5.6-sol');
    store.updateProvider(plain.id, { followCodex: true });
    await call(tPlain, reqBody);
    assert.strictEqual(received.at(-1).body, JSON.stringify(reqBody));
    await gw.stop();
    await new Promise((r) => upstream.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  await test('reasoning: DeepSeek maps every Codex effort and forces review to low', () => {
    const map = reasoningPolicy.mapEffortForDeepSeek;
    assert.strictEqual(map('none'), 'none');
    assert.strictEqual(map('minimal'), 'low');
    assert.strictEqual(map('low'), 'low');
    assert.strictEqual(map('medium'), 'high');
    assert.strictEqual(map('high'), 'high');
    assert.strictEqual(map('xhigh'), 'high');
    assert.strictEqual(map('max'), 'max');
    assert.strictEqual(map('ultra'), 'max');
    assert.strictEqual(map('persistent'), 'high');
    assert.strictEqual(reasoningPolicy.chooseDeepSeekEffort({ requested: 'xhigh', review: true }), 'low');
    assert.strictEqual(reasoningPolicy.chooseDeepSeekEffort({ requested: 'max', manual: 'low' }), 'low');
    assert.strictEqual(reasoningPolicy.chooseDeepSeekEffort({ requested: 'max', manual: 'auto' }), 'max');
    assert.strictEqual(reasoningPolicy.codexDefaultEffort('gpt-6.3-astra'), 'medium');
    assert.strictEqual(reasoningPolicy.codexDefaultEffort('gpt-6.3-astra').length > 0, true);
  });

  await test('store: per-thread and new-chat DeepSeek effort persist independently', () => {
    const dir = tmpDir('deepseek-effort');
    const a = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    const b = '11111111-2222-3333-4444-555555555555';
    try {
      const store = new ProviderStore({ dataDir: dir });
      const deepseek = store.addProvider({ name: 'DeepSeek', baseUrl: 'https://api.deepseek.com', apiKey: 'key',
        followCodex: true });
      store.bindThread(a, deepseek.id);
      store.setThreadEffort(a, 'low');
      store.setDefaultEffort('max');
      assert.strictEqual(store.resolveThreadEffort(a), 'low');
      assert.strictEqual(store.resolveThreadEffort(b, true), 'max');
      store.setThreadEffort(b, 'auto');
      assert.strictEqual(store.resolveThreadEffort(b, true), 'max', 'clearing explicit override falls back to new-chat default');
      store.setThreadEffort(b, 'max', 'turn-1');
      assert.strictEqual(store.pendingEfforts[b].effort, 'max');
      assert.strictEqual(store.applyPendingEffort(b), 'max');
      const reloaded = new ProviderStore({ dataDir: dir });
      assert.strictEqual(reloaded.resolveThreadEffort(a), 'low');
      assert.strictEqual(reloaded.resolveThreadEffort(b), 'max');
      assert.strictEqual(reloaded.resolveThreadEffort('ffffffff-2222-3333-4444-555555555555', true), 'max');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  await test('gateway: DeepSeek request profile mapping, review low and per-thread overrides apply', async () => {
    const received = [];
    const starts = [];
    const upstream = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => body += c);
      req.on('end', () => {
        let parsed = {};
        try { parsed = JSON.parse(body); } catch (_) { /* ignore */ }
        received.push({ body: parsed, raw: body });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"output":[{"type":"message","content":[{"type":"output_text","text":"ok"}]}]}');
      });
    });
    await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
    const port = upstream.address().port;
    const dir = tmpDir('gw-deepseek-effort');
    const store = new ProviderStore({ dataDir: dir });
    const ds = store.addProvider({ name: 'DeepSeek', baseUrl: `http://127.0.0.1:${port}`, apiKey: 'key',
      followCodex: true });
    const thread = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    const other = 'bbbbbbbb-bbbb-cccc-dddd-eeeeeeeeeeee';
    const reviewThread = 'cccccccc-bbbb-cccc-dddd-eeeeeeeeeeee';
    store.bindThread(thread, ds.id);
    store.bindThread(other, ds.id);
    store.bindThread(reviewThread, ds.id);
    store.setThreadEffort(thread, 'low');
    const free = http.createServer(); await new Promise((r) => free.listen(0, '127.0.0.1', r));
    const gwPort = free.address().port; await new Promise((r) => free.close(r));
    const gw = createGateway({ port: gwPort, token: 'tok', resolveRoute: (h) => router.resolveRoute(store, h),
      resolveEffort: ({ threadId, isNewThread }) => store.resolveThreadEffort(threadId, isNewThread),
      onRequestStart: (info) => starts.push(info) });
    assert.strictEqual((await gw.start()).ok, true);
    const call = (id, body, headers = {}) => new Promise((resolve, reject) => {
      const payload = JSON.stringify(body);
      const req = http.request({ host: '127.0.0.1', port: gwPort, path: '/tok/responses', method: 'POST', headers: {
        'content-type': 'application/json', 'content-length': Buffer.byteLength(payload),
        'x-codex-turn-metadata': JSON.stringify({ thread_id: id }), ...headers,
      } }, (res) => { let out = ''; res.on('data', (c) => out += c); res.on('end', () => resolve(res.statusCode)); });
      req.on('error', reject); req.end(payload);
    });
    try {
      assert.strictEqual(await call(thread, { model: 'gpt-6.3-astra', input: 'x', reasoning: { effort: 'xhigh' } }), 200);
      assert.strictEqual(received[0].body.reasoning.effort, 'low', 'explicit conversation selection wins');
      assert.strictEqual(await call(other, { model: 'gpt-6.3-astra', input: 'x', reasoning: { effort: 'xhigh' } }), 200);
      assert.strictEqual(received[1].body.reasoning.effort, 'high', 'automatic mapping follows Codex effort');
      assert.strictEqual(await call(other, { model: 'gpt-6.3-astra', input: 'x', reasoning: { effort: 'low' } }), 200);
      assert.strictEqual(received[2].body.reasoning.effort, 'low');
      assert.strictEqual(await call(other, { model: 'gpt-6.3-astra', input: 'x', reasoning: { effort: 'max' } }, {
        'x-openai-subagent': 'review',
      }), 200);
      assert.strictEqual(received[3].body.reasoning.effort, 'low', 'review always uses the lowest thinking level');
      assert.strictEqual(starts.length, 3, 'review requests do not contribute request samples');
    } finally {
      await gw.stop();
      await new Promise((r) => upstream.close(r));
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  await test('gateway: first content is timed before usage, once per request across split SSE frames', async () => {
    const threadId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    const speed = new SpeedMeter('');
    const first = [], metrics = [];
    let origin;
    const upstream = http.createServer((req, res) => {
      req.resume();
      origin = res;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(': ping\n\ndata: {"type":"response.created"}\n\ndata: {"type":"response.in_progress"}\n\n');
      res.write('data: {"type":"response.output_text.delta","delta":""}\n\n');
    });
    await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
    const provider = { name: 'Relay', baseUrl: 'http://127.0.0.1:' + upstream.address().port };
    const gateway = createGateway({ port: 0, token: 'tok',
      resolveRoute: () => ({ threadId, turnId: 'turn', providerId: 'relay', provider }),
      onRequestStart: info => speed.noteRequest(info),
      onFirstToken(info) { first.push(info); speed.noteFirstToken(info); },
      onRequestMetric(info) { metrics.push(info); speed.acceptRequest(info); },
    });
    try {
      const { port } = await gateway.start();
      const snapshot = () => speed.snapshot(Date.now(), threadId)[threadId];
      for (const type of ['output_text', 'reasoning_summary_text', 'function_call_arguments', 'custom_tool_call_input']) {
        const count = first.length;
        const response = await fetch('http://127.0.0.1:' + port + '/tok/v1/responses', {
          method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"stream":true}',
          signal: AbortSignal.timeout(5000),
        });
        const reader = response.body.getReader();
        let received = '';
        const until = async marker => {
          while (!received.includes(marker)) {
            const { value, done } = await reader.read();
            assert.ok(!done);
            received += Buffer.from(value).toString();
          }
        };
        origin.write('event: response.' + type + '.delta\r\ndata: {"delta":"par');
        await until('par');
        assert.strictEqual(first.length, count);
        assert.strictEqual(snapshot().firstTokenMs, first.at(-1)?.firstTokenMs ?? null,
          'keep the previous latency until a complete content delta arrives');
        origin.write('tial"}\r\n\r\n');
        await until('partial');
        assert.strictEqual(metrics.length, count, 'still streaming');
        assert.strictEqual(first.length, count + 1);
        const latency = snapshot().firstTokenMs;
        assert.ok(Number.isFinite(latency) && latency >= 0);
        assert.strictEqual(latency, first[count].firstTokenMs);
        origin.end('data: {"type":"response.output_text.delta","delta":"more"}\n\n' +
          'data: {"type":"response.completed","response":{"usage":{"output_tokens":10}}}\n\n');
        while (!(await reader.read()).done) { /* drain */ }
        assert.strictEqual(first.length, count + 1);
        assert.strictEqual(metrics[count].requestId, first[count].requestId);
        assert.strictEqual(snapshot().firstTokenMs, latency);
      }
    } finally {
      await gateway.stop();
      upstream.closeAllConnections();
      await new Promise(resolve => upstream.close(resolve));
    }
  });

  await test('gateway: streams provisional speed before usage and replaces it with exact usage', async () => {
    const threadId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    const speed = new SpeedMeter('');
    const metrics = [];
    let origin, progress = 0;
    const upstream = http.createServer((req, res) => {
      req.resume();
      origin = res;
      // Model upstream metadata can precede the first token; latency sampling
      // must not JSON.parse every event while waiting for content.
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      for (let i = 0; i < 120; i++) res.write('event: response.in_progress\ndata: {"type":"response.in_progress","sequence_number":' + i + '}\n\n');
    });
    await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
    const provider = { name: 'Relay', baseUrl: 'http://127.0.0.1:' + upstream.address().port };
    const gateway = createGateway({ port: 0, token: 'tok',
      resolveRoute: () => ({ threadId, turnId: 'turn', providerId: 'relay', provider }),
      onRequestStart: info => speed.noteRequest(info),
      onFirstToken: info => speed.noteFirstToken(info),
      onRequestProgress(info) { progress++; speed.noteRequestProgress(info); },
      onRequestMetric(info) { metrics.push(info); speed.acceptRequest(info); },
    });
    try {
      const { port } = await gateway.start();
      const response = await fetch('http://127.0.0.1:' + port + '/tok/responses', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"stream":true}',
        signal: AbortSignal.timeout(5000),
      });
      const reader = response.body.getReader();
      let received = '';
      origin.write('data: {"type":"response.output_text.delta","delta":"Hello world from the relay test."}\n\n');
      while (!received.includes('relay test')) {
        const { value, done } = await reader.read();
        assert.ok(!done);
        received += Buffer.from(value).toString();
      }
      const live = speed.snapshot(Date.now(), threadId)[threadId];
      assert.ok(progress > 0);
      assert.strictEqual(metrics.length, 0, 'exact usage has not arrived yet');
      assert.ok(live.sampled && live.provisional);
      assert.ok(live.rate > 0);
      origin.end('data: {"type":"response.completed","response":{"usage":{"output_tokens":42}}}\n\n');
      while (!(await reader.read()).done) { /* drain */ }
      const done = speed.snapshot(Date.now(), threadId)[threadId];
      assert.strictEqual(metrics.length, 1);
      assert.strictEqual(metrics[0].outputTokens, 42);
      assert.strictEqual(done.provisional, false);
      assert.ok(Math.abs(done.rate - 42 / ((metrics[0].ended - metrics[0].started) / 1000)) < 0.002);
      assert.deepStrictEqual(done.trend, [metrics[0].outputTokens / ((metrics[0].ended - metrics[0].started) / 1000)].map(v => +v.toFixed(3)));
    } finally {
      await gateway.stop();
      upstream.closeAllConnections();
      await new Promise(resolve => upstream.close(resolve));
    }
  });

  await test('gateway: DeepSeek speed is sampled once at response.completed even if Codex closes early', async () => {
    const threadId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    const speed = new SpeedMeter('');
    const metrics = [];
    const upstream = http.createServer((req, res) => {
      req.resume();
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: {"type":"response.created","response":{"usage":{"output_tokens":0}}}\r\n\r\n');
      res.write('event: response.completed\r\ndata: {"response":{"usage":{"output_');
      res.write('tokens":120}}}\r\n\r\n');
      // Leave the first response open until the client disconnects.
      if (req.url === '/responses?finish=1') res.end('data: [DONE]\n\n');
    });
    await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
    const provider = { name: 'Relay', baseUrl: 'http://127.0.0.1:' + upstream.address().port };
    const gateway = createGateway({ port: 0, token: 'tok',
      resolveRoute: () => ({ threadId, turnId: 'turn-1', providerId: 'ds', provider }),
      onRequestStart: info => speed.noteRequest(info),
      onRequestMetric(info) { metrics.push(info); speed.acceptRequest(info); },
    });
    try {
      const { port } = await gateway.start();
      const call = finish => fetch('http://127.0.0.1:' + port + '/tok/responses?finish=' + finish, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'deepseek-flash', input: 'hi', stream: true }),
        signal: AbortSignal.timeout(5000),
      });
      const response = await call(0);
      let text = '';
      for await (const chunk of response.body) {
        text += Buffer.from(chunk).toString();
        if (text.includes('response.completed')) break;
      }
      assert.match(text, /response\.completed/);
      assert.deepStrictEqual(metrics.map(m => m.outputTokens), [120], 'usage must arrive before HTTP end');
      const snapshot = speed.snapshot()[threadId];
      assert.ok(snapshot.sampled && snapshot.rate > 0);
      assert.deepStrictEqual(snapshot.trend, [snapshot.rate]);
      await (await call(1)).text();
      assert.deepStrictEqual(metrics.map(m => m.outputTokens), [120, 120], 'HTTP end must not count usage twice');
    } finally {
      await gateway.stop();
      upstream.closeAllConnections();
      await new Promise(resolve => upstream.close(resolve));
    }
  });

  await test('gateway: repairs leaked DeepSeek DSML tool calls and preserves normal replies', async () => {
    const received = [];
    const dsml = '<｜｜DSML｜｜ calls>\n' +
      '<｜｜DSML｜｜ invoke name="exec">\n' +
      '<｜｜DSML｜｜ parameter name="input" string="true">const r = await tools.exec_command({cmd:"Get-ChildItem",workdir:"D:\\\\proj"});\ntext(r.output);</｜｜DSML｜｜ parameter>\n' +
      '</｜｜DSML｜｜ invoke>\n' +
      '<｜｜DSML｜｜ invoke name="wait">\n' +
      '<｜｜DSML｜｜ parameter name="cell_id" string="true">g1:2</｜｜DSML｜｜ parameter>\n' +
      '<｜｜DSML｜｜ parameter name="yield_time_ms">1000</｜｜DSML｜｜ parameter>\n' +
      '</｜｜DSML｜｜ invoke>\n' +
      '</｜｜DSML｜｜ calls>';
    const preamble = '我会先检查项目。';
    const fullText = preamble + '\n\n' + dsml;
    const upstream = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => body += c);
      req.on('end', () => {
        const parsed = JSON.parse(body);
        received.push(parsed);
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        const marker = JSON.stringify(parsed.input);
        const isPlain = marker.includes('plain-reply');
        const isNativeTool = marker.includes('tool-reply');
        const payloadText = isPlain ? '普通回答，没有工具调用。' : fullText;
        const parts = [];
        const ev = (type, data) => parts.push(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
        ev('response.created', { sequence_number: 0, response: { id: 'r', object: 'response', status: 'in_progress', output: [] } });
        if (isNativeTool) {
          ev('response.output_item.added', { sequence_number: 1, output_index: 0,
            item: { type: 'custom_tool_call', id: 'ctc_native', call_id: 'call_native', name: 'exec', input: '', status: 'in_progress' } });
          ev('response.custom_tool_call_input.delta', { sequence_number: 2, item_id: 'ctc_native', output_index: 0, delta: 'echo native' });
          ev('response.custom_tool_call_input.done', { sequence_number: 3, item_id: 'ctc_native', output_index: 0,
            call_id: 'call_native', name: 'exec', input: 'echo native' });
          ev('response.output_item.done', { sequence_number: 4, output_index: 0,
            item: { type: 'custom_tool_call', id: 'ctc_native', call_id: 'call_native', name: 'exec', input: 'echo native', status: 'completed' } });
          ev('response.completed', { sequence_number: 5, response: { id: 'r', object: 'response', status: 'completed', output: [
            { type: 'custom_tool_call', id: 'ctc_native', call_id: 'call_native', name: 'exec', input: 'echo native', status: 'completed' },
          ] } });
        } else {
          ev('response.output_item.added', { sequence_number: 1, output_index: 0,
            item: { type: 'message', id: 'm', status: 'in_progress', content: [], phase: 'final_answer', role: 'assistant' } });
          ev('response.content_part.added', { sequence_number: 2, content_index: 0, item_id: 'm', output_index: 0,
            part: { type: 'output_text', annotations: [], logprobs: [], text: '' } });
          ev('response.output_text.delta', { sequence_number: 3, content_index: 0, item_id: 'm', output_index: 0, delta: payloadText });
          ev('response.output_text.done', { sequence_number: 4, content_index: 0, item_id: 'm', output_index: 0, text: payloadText });
          ev('response.content_part.done', { sequence_number: 5, content_index: 0, item_id: 'm', output_index: 0,
            part: { type: 'output_text', annotations: [], logprobs: [], text: payloadText } });
          ev('response.output_item.done', { sequence_number: 6, output_index: 0,
            item: { type: 'message', id: 'm', status: 'completed', content: [{ type: 'output_text', annotations: [], logprobs: [], text: payloadText }], phase: 'final_answer', role: 'assistant' } });
          ev('response.completed', { sequence_number: 7, response: { id: 'r', object: 'response', status: 'completed', output: [
            { type: 'message', id: 'm', status: 'completed', content: [{ type: 'output_text', annotations: [], logprobs: [], text: payloadText }], phase: 'final_answer', role: 'assistant' },
          ] } });
        }
        const bytes = Buffer.from(parts.join(''), 'utf8');
        let offset = 0;
        const pump = () => {
          if (offset >= bytes.length) { res.end(); return; }
          res.write(bytes.subarray(offset, offset + 137));
          offset += 137;
          setTimeout(pump, 1);
        };
        pump();
      });
    });
    await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
    const port = upstream.address().port;
    const dir = tmpDir('gw-dsml');
    const store = new ProviderStore({ dataDir: dir });
    const ds = store.addProvider({ name: 'Sub2API DeepSeek', baseUrl: `http://127.0.0.1:${port}`, apiKey: 'key-ds',
      followCodex: false, model: 'deepseek-flash', reasoningEffort: 'max' });
    store.setRuntimeProviders({ id: '__original__', name: 'orig', kind: 'api_key', baseUrl: 'http://127.0.0.1:1', key: 'k' }, []);
    const thread = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    store.bindThread(thread, ds.id);
    const free = http.createServer(); await new Promise((r) => free.listen(0, '127.0.0.1', r));
    const gwPort = free.address().port; await new Promise((r) => free.close(r));
    const gw = createGateway({ port: gwPort, token: 'tok', resolveRoute: (h) => router.resolveRoute(store, h) });
    assert.strictEqual((await gw.start()).ok, true);
    const call = (input) => new Promise((resolve, reject) => {
      const payload = JSON.stringify({
        model: 'gpt-6.3-astra', input, stream: true,
        tools: [
          { type: 'custom', name: 'exec', description: 'Run JS', format: { type: 'text' } },
          { type: 'function', name: 'wait', parameters: { type: 'object', properties: {
            cell_id: { type: 'string' }, yield_time_ms: { type: 'number' } } } },
        ],
      });
      const req = http.request({ host: '127.0.0.1', port: gwPort, path: '/tok/responses', method: 'POST', headers: {
        'content-type': 'application/json', 'content-length': Buffer.byteLength(payload),
        'x-codex-turn-metadata': JSON.stringify({ thread_id: thread }),
      } }, (res) => {
        let out = ''; res.on('data', (c) => out += c);
        res.on('end', () => resolve({ status: res.statusCode, body: out }));
      });
      req.on('error', reject);
      req.end(payload);
    });
    const parseSse = (body) => body.split('\n\n').filter(Boolean).map((block) => {
      const lines = block.split('\n');
      const dataLine = lines.find((l) => l.startsWith('data: '));
      return { event: (lines.find((l) => l.startsWith('event: ')) || '').slice(7), data: dataLine && JSON.parse(dataLine.slice(6)) };
    });
    try {
      const result = await call('hi');
      assert.strictEqual(result.status, 200);
      assert.strictEqual(received[0].model, 'deepseek-flash');
      assert.deepStrictEqual(received[0].reasoning, { effort: 'max' });
      const events = parseSse(result.body);
      assert.ok(!result.body.includes('DSML'), 'raw DSML markup must not reach Codex');
      const custom = events.find((e) => e.data && e.data.type === 'response.output_item.done' &&
        e.data.item && e.data.item.type === 'custom_tool_call').data.item;
      assert.strictEqual(custom.name, 'exec');
      assert.ok(custom.input.includes('tools.exec_command'));
      const fn = events.find((e) => e.data && e.data.type === 'response.output_item.done' &&
        e.data.item && e.data.item.type === 'function_call').data.item;
      assert.strictEqual(fn.name, 'wait');
      assert.deepStrictEqual(JSON.parse(fn.arguments), { cell_id: 'g1:2', yield_time_ms: 1000 });
      const deltaText = events.filter((e) => e.data && e.data.type === 'response.output_text.delta')
        .map((e) => e.data.delta).join('');
      assert.strictEqual(deltaText, preamble);
      const done = events.find((e) => e.data && e.data.type === 'response.completed');
      assert.ok(done.data.response.output.some((i) => i.type === 'custom_tool_call' && i.name === 'exec' && i.input === custom.input));
      assert.ok(done.data.response.output.some((i) => i.type === 'function_call' && i.name === 'wait'));
      const msg = done.data.response.output.find((i) => i.type === 'message');
      assert.strictEqual(msg.content[0].text, preamble);
      const seqs = events.map((e) => e.data && e.data.sequence_number).filter((n) => typeof n === 'number');
      for (let i = 1; i < seqs.length; i++) assert.ok(seqs[i] > seqs[i - 1], 'sequence numbers must increase');

      const plain = await call('plain-reply');
      assert.strictEqual(plain.status, 200);
      const plainEvents = parseSse(plain.body);
      assert.strictEqual(plainEvents.filter((e) => e.data && e.data.type === 'response.output_text.delta')
        .map((e) => e.data.delta).join(''), '普通回答，没有工具调用。');
      assert.ok(!plainEvents.some((e) => e.data && e.data.item &&
        ['custom_tool_call', 'function_call'].includes(e.data.item.type)));

      const native = await call('tool-reply');
      assert.strictEqual(native.status, 200);
      const nativeEvents = parseSse(native.body);
      const nativeDone = nativeEvents.find((e) => e.data && e.data.type === 'response.custom_tool_call_input.done');
      assert.strictEqual(nativeDone.data.input, 'echo native');
      const nativeCompleted = nativeEvents.find((e) => e.data && e.data.type === 'response.completed');
      assert.strictEqual(nativeCompleted.data.response.output[0].input, 'echo native');
    } finally {
      await gw.stop(); await new Promise((r) => upstream.close(r));
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  await test('gateway: repairs DeepSeek reasoning_text history for thinking mode with tools', async () => {
    const received = [];
    const upstream = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => body += c);
      req.on('end', () => {
        received.push(JSON.parse(body));
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"ok":true}');
      });
    });
    await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
    const port = upstream.address().port;
    const dir = tmpDir('gw-ds-reasoning');
    const store = new ProviderStore({ dataDir: dir });
    const ds = store.addProvider({ name: 'Sub2API DeepSeek', baseUrl: `http://127.0.0.1:${port}`, apiKey: 'key-ds',
      followCodex: false, model: 'deepseek-flash', reasoningEffort: 'max' });
    store.setRuntimeProviders({ id: '__original__', name: 'orig', kind: 'api_key', baseUrl: 'http://127.0.0.1:1', key: 'k' }, []);
    const thread = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    store.bindThread(thread, ds.id);
    const free = http.createServer(); await new Promise((r) => free.listen(0, '127.0.0.1', r));
    const gwPort = free.address().port; await new Promise((r) => free.close(r));
    const gw = createGateway({ port: gwPort, token: 'tok', resolveRoute: (h) => router.resolveRoute(store, h) });
    assert.strictEqual((await gw.start()).ok, true);
    const call = (body) => new Promise((resolve, reject) => {
      const payload = JSON.stringify(body);
      const req = http.request({
        host: '127.0.0.1', port: gwPort, path: '/tok/responses', method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload),
          'x-codex-turn-metadata': JSON.stringify({ thread_id: thread }) },
      }, (res) => { let out = ''; res.on('data', (c) => out += c); res.on('end', () => resolve(res.statusCode)); });
      req.on('error', reject);
      req.end(payload);
    });
    const tools = [{ type: 'custom', name: 'exec', format: { type: 'text' } }];
    try {
      const missingStep = [
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'review' }] },
        { type: 'reasoning', id: 'r1', summary: [], content: [{ type: 'reasoning_text', text: 'first thought' }],
          encrypted_content: 'opaque-1' },
        { type: 'custom_tool_call', id: 'ctc_1', call_id: 'call_1', name: 'exec', input: 'a' },
        { type: 'custom_tool_call_output', call_id: 'call_1', output: 'ok' },
        { type: 'custom_tool_call', id: 'ctc_2', call_id: 'call_2', name: 'exec', input: 'b' },
        { type: 'custom_tool_call_output', call_id: 'call_2', output: 'ok' },
      ];
      assert.strictEqual(await call({ model: 'gpt-6.3-astra', input: missingStep, tools, reasoning: { effort: 'medium' } }), 200);
      const first = received[0];
      assert.strictEqual(first.model, 'deepseek-flash');
      assert.deepStrictEqual(first.reasoning, { effort: 'high' });
      assert.strictEqual(first.input.length, 7, 'missing reasoning is inserted before the tool call step');
      assert.strictEqual(first.input[1].id, 'r1');
      assert.strictEqual(first.input[1].content[0].text, 'first thought');
      assert.strictEqual(first.input[4].type, 'reasoning');
      assert.strictEqual(first.input[4].id, 'rs_ph_ctc_2');
      assert.deepStrictEqual(first.input[4].summary, []);
      assert.deepStrictEqual(first.input[4].content, [{ type: 'reasoning_text', text: ' ' }]);
      assert.strictEqual(first.input[5].call_id, 'call_2');

      // Resending the repaired history must not add another placeholder.
      assert.strictEqual(await call({ model: 'gpt-6.3-astra', input: first.input, tools }), 200);
      assert.deepStrictEqual(received[1].input, first.input);

      const summaryOnly = [
        { type: 'reasoning', id: 'r0', summary: [{ type: 'summary_text', text: 'prior thought' }], encrypted_content: 'opaque' },
        { type: 'message', id: 'm0', role: 'assistant', phase: 'final_answer',
          content: [{ type: 'output_text', text: 'done' }] },
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'next' }] },
      ];
      assert.strictEqual(await call({ model: 'gpt-6.3-astra', input: summaryOnly, tools }), 200);
      assert.strictEqual(received[2].input.length, 3);
      assert.deepStrictEqual(received[2].input[0].content, [{ type: 'reasoning_text', text: 'prior thought' }]);
      assert.deepStrictEqual(received[2].input[0].summary, []);

      const messageStep = [
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'go' }] },
        { type: 'function_call_output', call_id: 'c1', output: 'ok' },
        { type: 'message', id: 'm1', role: 'assistant', phase: 'final_answer',
          content: [{ type: 'output_text', text: 'answer' }] },
      ];
      assert.strictEqual(await call({ model: 'gpt-6.3-astra', input: messageStep, tools }), 200);
      assert.strictEqual(received[3].input.length, 4);
      assert.strictEqual(received[3].input[2].type, 'reasoning');
      assert.strictEqual(received[3].input[2].id, 'rs_ph_m1');
      assert.strictEqual(received[3].input[3].id, 'm1');

      const noTools = [
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'go' }] },
        { type: 'custom_tool_call', id: 'ctc_9', call_id: 'call_9', name: 'exec', input: 'x' },
        { type: 'custom_tool_call_output', call_id: 'call_9', output: 'ok' },
      ];
      assert.strictEqual(await call({ model: 'gpt-6.3-astra', input: noTools }), 200);
      assert.strictEqual(received[4].input.length, 3, 'history is left untouched when tools are absent');
    } finally {
      await gw.stop(); await new Promise((r) => upstream.close(r));
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  await test('gateway: streams DeepSeek text, detects request models and leaves literal DSML untouched', async () => {
    const received = [];
    let releaseNormal = null;
    let forcedRelease = false;
    const dsml = '<｜｜DSML｜｜ calls><｜｜DSML｜｜ invoke name="exec">' +
      '<｜｜DSML｜｜ parameter name="input" string="true">echo restored</｜｜DSML｜｜ parameter>' +
      '</｜｜DSML｜｜ invoke></｜｜DSML｜｜ calls>';
    const shellDsml = '<｜｜DSML｜｜ calls>' +
      '<｜｜DSML｜｜ invoke name="exec_command">' +
      '<｜｜DSML｜｜ parameter name="cmd" string="true">Get-Content -LiteralPath \'.cursor/rules/modules/ui-patterns.mdc\'</｜｜DSML｜｜ parameter>' +
      '<｜｜DSML｜｜ parameter name="workdir" string="true">D:\\HlwdGit\\Drill_Baby_Drill</｜｜DSML｜｜ parameter>' +
      '</｜｜DSML｜｜ invoke>' +
      '</｜｜DSML｜｜ calls>';
    const shellText = '继续处理。\n\n' + shellDsml;
    const fenced = '格式示例：\n```xml\n' + dsml + '\n```';
    const unknown = dsml.replace(/name="exec"/, 'name="missing"');
    const event = (type, data) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
    const message = (text) => ({ type: 'message', id: 'm', status: 'completed', role: 'assistant',
      phase: 'final_answer', content: [{ type: 'output_text', annotations: [], logprobs: [], text }] });
    const writeStream = (res, text, split = false) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(event('response.created', { sequence_number: 0,
        response: { id: 'r', object: 'response', status: 'in_progress', output: [] } }));
      res.write(event('response.output_item.added', { sequence_number: 1, output_index: 0,
        item: { type: 'message', id: 'm', status: 'in_progress', role: 'assistant', content: [] } }));
      res.write(event('response.content_part.added', { sequence_number: 2, output_index: 0, item_id: 'm',
        content_index: 0, part: { type: 'output_text', annotations: [], logprobs: [], text: '' } }));
      const pieces = split ? [text.slice(0, text.indexOf('DSML') - 2), text.slice(text.indexOf('DSML') - 2)] : [text];
      let sequence = 3;
      for (const piece of pieces) res.write(event('response.output_text.delta', { sequence_number: sequence++,
        output_index: 0, item_id: 'm', content_index: 0, delta: piece }));
      const finish = () => {
        res.write(event('response.output_text.done', { sequence_number: sequence++, output_index: 0,
          item_id: 'm', content_index: 0, text }));
        res.write(event('response.content_part.done', { sequence_number: sequence++, output_index: 0,
          item_id: 'm', content_index: 0, part: { type: 'output_text', annotations: [], logprobs: [], text } }));
        res.write(event('response.output_item.done', { sequence_number: sequence++, output_index: 0, item: message(text) }));
        res.end(event('response.completed', { sequence_number: sequence,
          response: { id: 'r', object: 'response', status: 'completed', output: [message(text)] } }) +
          'data: [DONE]\n\n');
      };
      return finish;
    };
    const upstream = http.createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => body += chunk);
      req.on('end', () => {
        const parsed = JSON.parse(body);
        received.push(parsed);
        if (parsed.input === 'normal') {
          releaseNormal = writeStream(res, 'first token');
          setTimeout(() => {
            if (!releaseNormal) return;
            forcedRelease = true;
            const finish = releaseNormal;
            releaseNormal = null;
            finish();
          }, 200);
          return;
        }
        if (parsed.input === 'sparse' || parsed.input === 'incomplete') {
          res.writeHead(200, { 'content-type': 'text/event-stream', 'content-encoding': 'identity' });
          const status = parsed.input === 'sparse' ? 'completed' : 'incomplete';
          const lines = event('response.output_text.delta', { output_index: 0, item_id: 'm', delta: dsml }) +
            event('response.' + status, { response: { id: 'r', status } });
          res.end(lines.replace(/\n/g, '\r\n'));
          return;
        }
        if (parsed.input === 'repair' || (parsed.stream && Array.isArray(parsed.input))) {
          writeStream(res, 'preamble\n\n' + dsml, true)();
          return;
        }
        if (parsed.input === 'literal-stream') {
          writeStream(res, fenced)();
          return;
        }
        if (parsed.input === 'shell' || parsed.input === 'shell-ambiguous') {
          if (parsed.stream) { writeStream(res, shellText)(); return; }
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ id: 'r', output: [message(shellText)] }));
          return;
        }
        const text = parsed.input === 'unknown' ? unknown : parsed.input === 'qualified'
          ? dsml.replace('name="exec"', 'name="functions.exec"') : parsed.input === 'literal' ? fenced : dsml;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id: 'r', output: [message(text)] }));
      });
    });
    await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    const upstreamPort = upstream.address().port;
    const provider = { id: 'p', name: '通用中转', kind: 'api_key',
      baseUrl: `http://127.0.0.1:${upstreamPort}`, key: 'key', model: '', reasoningEffort: '' };
    const thread = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    const free = http.createServer(); await new Promise((resolve) => free.listen(0, '127.0.0.1', resolve));
    const port = free.address().port; await new Promise((resolve) => free.close(resolve));
    const gateway = createGateway({ port, token: 'tok',
      resolveRoute: () => ({ provider, threadId: thread, providerId: provider.id }) });
    assert.strictEqual((await gateway.start()).ok, true);
    const call = (input, stream = true, onChunk, options = {}) => new Promise((resolve, reject) => {
      const payload = JSON.stringify({ model: 'deepseek-flash', input, stream,
        tools: [{ type: 'custom', name: 'exec', format: { type: 'text' } }], ...options });
      const request = http.request({ host: '127.0.0.1', port, path: '/tok/responses', method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } }, (response) => {
        let output = '';
        response.on('data', (chunk) => {
          output += chunk;
          if (onChunk) onChunk(output);
        });
        response.on('end', () => resolve({ status: response.statusCode, body: output }));
      });
      request.on('error', reject);
      request.end(payload);
    });
    try {
      const normal = await call('normal', true, (output) => {
        if (!releaseNormal || !output.includes('first token')) return;
        const finish = releaseNormal;
        releaseNormal = null;
        finish();
      });
      assert.strictEqual(normal.status, 200);
      assert.strictEqual(forcedRelease, false, 'normal text must arrive before the upstream response completes');
      assert.ok(normal.body.includes('first token'));
      const normalDelta = normal.body.split('\n\n').map((block) => block.split('\n')
        .find((line) => line.startsWith('data: '))).filter(Boolean).map((line) => line.slice(6))
        .filter((data) => data !== '[DONE]').map(JSON.parse)
        .find((data) => data.type === 'response.output_text.delta');
      assert.strictEqual(Object.hasOwn(normalDelta, 'text'), false, 'synthetic deltas must keep the Responses schema');

      const repaired = await call('repair');
      assert.strictEqual(repaired.status, 200);
      assert.ok(!repaired.body.includes('DSML'),
        'request model detection must enable DSML repair for generic relays\n' + repaired.body);
      assert.ok(repaired.body.includes('custom_tool_call'));
      assert.ok(repaired.body.includes('echo restored'));
      assert.ok(repaired.body.includes('preamble'));
      assert.ok(repaired.body.indexOf('custom_tool_call') < repaired.body.indexOf('data: [DONE]'));

      const namespace = { type: 'namespace', name: 'functions',
        tools: [{ type: 'custom', name: 'exec', format: { type: 'grammar' } }] };
      const additional = { type: 'additional_tools', role: 'developer', tools: [namespace] };
      const nested = await call([additional, { role: 'user', content: 'run' }], true, null, { tools: [] });
      assert.doesNotMatch(nested.body, /DSML/);
      const frames = nested.body.split('\n').filter(line => line.startsWith('data: {')).map(line => JSON.parse(line.slice(6)));
      const done = frames.filter(e => e.type === 'response.output_item.done').map(e => e.item);
      assert.deepStrictEqual(done.map(item => item.type), ['message', 'custom_tool_call']);
      assert.strictEqual(done[0].phase, 'commentary');
      assert.strictEqual(done[1].name, 'exec');
      assert.strictEqual(done[1].namespace, 'functions');
      assert.strictEqual(done[1].input, 'echo restored');
      assert.strictEqual(frames.at(-1).type, 'response.completed');
      assert.deepStrictEqual(frames.at(-1).response.output, done);
      const sparse = await call('sparse', true, null, { tools: [namespace] });
      assert.match(sparse.body, /custom_tool_call[\s\S]*response\.completed/);
      assert.doesNotMatch(sparse.body, /DSML/);
      const incomplete = await call('incomplete', true, null, { tools: [namespace] });
      assert.match(incomplete.body, /response\.incomplete/);
      assert.doesNotMatch(incomplete.body, /custom_tool_call/);
      const ambiguous = [namespace, { ...namespace, name: 'other' }];
      for (const [prompt, tools] of [['json', [namespace]], ['qualified', ambiguous]]) {
        const response = await call(prompt, false, null, { tools });
        const restored = JSON.parse(response.body).output[0];
        assert.strictEqual(restored.type, 'custom_tool_call');
        assert.strictEqual(restored.name, 'exec');
        assert.strictEqual(restored.namespace, 'functions');
      }
      for (const [input, options] of [['ambiguous', { tools: ambiguous }], ['none', { tool_choice: 'none' }],
        [[{ ...additional, role: 'user' }], { tools: [] }]]) {
        const literal = await call(input, false, null, options);
        assert.match(literal.body, /DSML/);
        assert.doesNotMatch(literal.body, /custom_tool_call/);
      }

      for (const input of ['literal', 'unknown']) {
        const result = await call(input, false);
        const parsed = JSON.parse(result.body);
        assert.strictEqual(parsed.output.length, 1);
        assert.strictEqual(parsed.output[0].type, 'message');
        assert.ok(parsed.output[0].content[0].text.includes('DSML'),
          'literal or undeclared DSML must remain assistant text');
      }
      const literalStream = await call('literal-stream');
      assert.ok(literalStream.body.includes('DSML'));
      assert.ok(!literalStream.body.includes('custom_tool_call'));

      const shellStream = await call('shell', true, null, { tools: [namespace] });
      assert.strictEqual(shellStream.status, 200);
      assert.doesNotMatch(shellStream.body, /DSML/);
      const shellFrames = shellStream.body.split('\n').filter(line => line.startsWith('data: {')).map(line => JSON.parse(line.slice(6)));
      const shellDone = shellFrames.filter(e => e.type === 'response.output_item.done').map(e => e.item);
      assert.deepStrictEqual(shellDone.map(item => item.type), ['message', 'custom_tool_call']);
      assert.ok(shellDone[0].content[0].text.startsWith('继续处理。'));
      assert.strictEqual(shellDone[1].name, 'exec');
      assert.strictEqual(shellDone[1].namespace, 'functions');
      assert.ok(shellDone[1].input.startsWith('const r = await tools.exec_command('));
      assert.ok(shellDone[1].input.endsWith(');\ntext(r.output);'));
      assert.deepStrictEqual(JSON.parse(shellDone[1].input.slice(
        'const r = await tools.exec_command('.length,
        shellDone[1].input.length - ');\ntext(r.output);'.length)), {
        cmd: "Get-Content -LiteralPath '.cursor/rules/modules/ui-patterns.mdc'",
        workdir: 'D:\\HlwdGit\\Drill_Baby_Drill',
      });

      const shellFlat = JSON.parse((await call('shell', false)).body).output
        .find(item => item.type === 'custom_tool_call');
      assert.strictEqual(shellFlat.name, 'exec');
      assert.strictEqual(shellFlat.namespace, undefined);
      assert.match(shellFlat.input, /tools\.exec_command/);

      const shellDirect = JSON.parse((await call('shell', false, null, { tools: [
        { type: 'custom', name: 'exec', format: { type: 'text' } },
        { type: 'function', name: 'exec_command', parameters: { type: 'object', properties: {
          cmd: { type: 'string' }, workdir: { type: 'string' } } } },
      ] })).body).output;
      assert.ok(shellDirect.some(item => item.type === 'function_call' && item.name === 'exec_command'));
      assert.ok(!shellDirect.some(item => item.type === 'custom_tool_call'));

      const shellMissing = await call('shell', false, null, { tools: [
        { type: 'function', name: 'wait', parameters: { type: 'object', properties: {} } },
      ] });
      assert.match(shellMissing.body, /exec_command/);
      assert.doesNotMatch(shellMissing.body, /custom_tool_call/);
      const shellAmbiguous = await call('shell-ambiguous', false, null, { tools: ambiguous });
      assert.match(shellAmbiguous.body, /DSML/);
      assert.doesNotMatch(shellAmbiguous.body, /custom_tool_call/);
      assert.strictEqual(received.every((request) => request.model === 'deepseek-flash'), true);
    } finally {
      if (releaseNormal) releaseNormal();
      await gateway.stop();
      await new Promise((resolve) => upstream.close(resolve));
    }
  });

  await test('router: switching an existing chat, resetting it and changing the new-chat default are independent', () => {
    const dir = tmpDir('router-default');
    const store = new ProviderStore({ dataDir: dir });
    const orig = { id: '__original__', name: 'orig', kind: 'api_key', baseUrl: 'https://orig', key: 'k0' };
    const extra = { id: 'cfg:extra', name: 'extra', kind: 'api_key', baseUrl: 'https://extra', key: 'kx', source: 'config' };
    const a = store.addProvider({ name: 'A', baseUrl: 'https://a', apiKey: 'k-a' });
    const b = store.addProvider({ name: 'B', baseUrl: 'https://b', apiKey: 'k-b' });
    store.setRuntimeProviders(orig, [extra]);
    const t1 = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    const t2 = '11111111-2222-3333-4444-555555555555';
    const t3 = '99999999-2222-3333-4444-555555555555';

    store.bindThread(t1, a.id);
    assert.strictEqual(store.defaultProviderId, orig.id);
    store.setDefaultProvider(a.id);
    assert.strictEqual(router.resolveRoute(store, { session_id: t2 }).providerId, a.id);

    store.bindThread(t2, b.id);
    assert.strictEqual(store.defaultProviderId, a.id);
    store.setDefaultProvider(b.id);
    assert.strictEqual(router.resolveRoute(store, { session_id: t1 }).providerId, a.id, 'bound conversation keeps its own provider');
    assert.strictEqual(router.resolveRoute(store, { session_id: t2 }).providerId, b.id);
    assert.strictEqual(router.resolveRoute(store, { session_id: t3 }).providerId, b.id, 'new conversation uses explicit default');

    // Runtime config.toml candidates can also be selected as the default.
    store.bindThread(t2, 'cfg:extra');
    store.setDefaultProvider('cfg:extra');
    assert.strictEqual(router.resolveRoute(store, { session_id: t3 }).providerId, b.id, 'first request pins binding');
    assert.strictEqual(router.resolveRoute(store, { session_id: t1 }).providerId, a.id);

    // Reset takes a snapshot of today's default, including across a restart.
    store.bindThread(t1, '');
    store.setDefaultProvider(a.id);
    assert.strictEqual(router.resolveRoute(store, { session_id: t1 }).providerId, 'cfg:extra');

    const reloaded = new ProviderStore({ dataDir: dir });
    assert.strictEqual(reloaded.defaultProviderId, a.id);
    assert.strictEqual(reloaded.getBinding(t1), 'cfg:extra');
    fs.rmSync(dir, { recursive: true, force: true });
  });

  await test('ui/runtime: switch confirmation, deferred binding and default tracking', () => {
    const ui = fs.readFileSync(path.join(RT, 'ui.js'), 'utf8');
    const hudSource = fs.readFileSync(path.join(RT, 'hud.js'), 'utf8');
    const plugin = fs.readFileSync(path.join(RT, 'plugin.js'), 'utf8');
    const css = fs.readFileSync(path.join(RT, 'ui.css'), 'utf8');
    assert.ok(ui.includes('cp-modal') && css.includes('#cp-modal'), 'confirm modal must exist');
    assert.ok(ui.includes('openBindConfirm') && ui.includes('data-cp-confirm="ok"'), 'modal confirm wiring');
    assert.ok(ui.includes('确认下一轮切换供应商'), 'explain deferred switch');
    assert.ok(ui.includes('新对话默认') && ui.includes('已与原配置合并'), 'default and merge labels');
    assert.ok(css.includes(':where(#cp-layer) button') && css.includes('color: var(--cp-primary-fg)'), 'button reset must not override primary text color');
    assert.ok(plugin.includes('applyPendingSwitch'), 'backend defers a running turn');
    // Provider switching remains separate from conversation navigation.
    assert.ok(ui.includes('id: \'cp-quick\'') && css.includes('#cp-quick'), 'quick switch popover must exist');
    assert.ok(ui.includes('toggleQuick()') && ui.includes('open-panel') && ui.includes('详细面板'), 'HUD click -> quick popover -> detailed panel jump');
    assert.ok(ui.includes('data-cp-quick-provider') && ui.includes('openBindConfirm(st.threadId, pid, provider, false)'), 'quick switch uses confirm modal');
    assert.ok((ui + hudSource).includes('首字耗时') && (ui + hudSource).includes('hud-avg') &&
      (ui + hudSource).includes('sp.avg'), 'HUD/panel show current and request average speed');
    assert.ok((ui + hudSource).includes('已用上下文') && (ui + hudSource).includes('requestProfileHtml'),
      'HUD shows used context and actual request profile');
    assert.ok(css.includes('.cp-rates.cp-high .hud-avg'), 'current and average request speeds share the speed band color');
    assert.ok(plugin.includes('onRequestMetric') && plugin.includes('requestProfiles'), 'runtime forwards measured requests and actual models to the UI');
    assert.ok(ui.includes('data-cp-field="pref-desktop-monitor"') && ui.includes('显示桌面悬浮监控') &&
      ui.includes('Codex 最小化或隐藏时仍显示，关闭 Codex 后退出。'), 'desktop floating monitor switch');
    assert.ok(ui.includes('prefs: { desktopMonitor: !!t.checked }'), 'desktop monitor preference is saved from the checkbox');
  });

  await test('ui: confirm a new-chat default before a thread exists, bind only existing threads', () => {
    // Exercise the real renderer event listeners and its outbound action queue.
    const nodes = {};
    function element() {
      return {
        style: {}, classList: { add() {}, remove() {}, contains() { return false; } },
        setAttribute(name, value) { if (name === 'id') nodes[value] = this; this[name] = value; },
        getAttribute(name) { return this[name]; },
        addEventListener(name, fn) { this[name] = fn; },
        appendChild() {}, focus() {}, querySelector() { return null; }, querySelectorAll() { return []; },
        getBoundingClientRect() { return { right: 400, top: 400, bottom: 440 }; },
      };
    }
    const window = { addEventListener() {}, innerWidth: 1000, innerHeight: 800 };
    const document = Object.assign(element(), { createElement: element, documentElement: element() });
    const location = { pathname: '/local/new' };
    require('vm').runInNewContext(
      fs.readFileSync(path.join(RT, 'hud.js'), 'utf8') + '\n;' + fs.readFileSync(path.join(RT, 'ui.js'), 'utf8'), {
        window, document, setInterval() {}, location, console,
      });
    const quick = nodes['cp-quick'], hud = nodes['cp-hud'], modal = nodes['cp-modal'], panel = nodes['cp-panel'];
    modal.querySelector = element;
    const click = (node, attrs) => node.click({ target: { closest: () => Object.assign(element(), attrs) } });
    const drain = () => JSON.parse(JSON.stringify(window.__codexPluginDrain().actions));
    const state = { threadId: '', providers: [{ id: '__original__', name: 'Original', isOriginal: true,
      followCodex: true, model: 'gpt-5.6-sol', reasoningEffort: 'low' },
      { id: 'cc:local', name: 'Local', followCodex: true, model: 'gpt-5.6-sol', reasoningEffort: 'low' },
      { id: 'cc:ds', name: 'DeepSeek', followCodex: false, model: 'deepseek-flash', reasoningEffort: 'max' }] };
    const label = Object.assign(element(), { 'data-model-selection-label': 'gpt-6.3-astra', textContent: '6.3 Astra' });
    const trigger = Object.assign(element(), { 'data-selected-reasoning-effort': 'xhigh',
      querySelectorAll: () => [{ getAttribute: () => 'low', textContent: 'Low' },
        { getAttribute: () => 'xhigh', textContent: 'Extra High' }],
      querySelector: q => q === '[data-model-selection-label]' ? label : null });
    document.querySelectorAll = q => q.includes('data-composer-navigation-target="reasoning"') ?
      [{ getClientRects: () => [] }, trigger] : [];
    function selectLocal() {
      hud.pointerdown({ button: 0, preventDefault() {} });
      hud.pointerup({});
      assert.ok(quick.innerHTML.includes('aria-checked="true"'));
      assert.ok(!quick.innerHTML.includes(' disabled'));
      click(quick, { 'data-cp-quick-provider': 'cc:local' });
    }
    assert.strictEqual(window.__codexPluginDrain().pending, false);
    window.__codexPluginApply(state);
    assert.match(hud.innerHTML, /cp-draft-profile.*模型 6\.3 Astra · 思考 Extra High/);
    assert.doesNotMatch(hud.innerHTML, /5\.6/);
    assert.strictEqual(window.__codexPluginDrain().needsApply, false);
    trigger['data-selected-reasoning-effort'] = 'medium';
    label.textContent = '6.3';
    assert.strictEqual(window.__codexPluginDrain().needsApply, true, 'picker changes refresh the HUD even while idle');
    window.__codexPluginApply(state);
    assert.match(hud.innerHTML, /模型 6\.3 · 思考 medium/);
    window.__codexPluginApply({ ...state, defaultProviderId: 'cc:ds' });
    assert.match(hud.innerHTML, /模型 deepseek-flash · 思考 high/);
    assert.match(hud.innerHTML, /medium → high/);
    assert.match(hud.innerHTML, /data-cp-hud-field="deepseek-effort"/);
    assert.match(hud.innerHTML, /<option value="low">轻度<\/option>/);
    assert.doesNotMatch(hud.innerHTML, /cp-ds-mapping|cp-ds-review|cp-hud-deepseek-note">[^<]*审查固定/);
    trigger['data-selected-reasoning-effort'] = 'max';
    label.textContent = '6.3';
    assert.strictEqual(window.__codexPluginDrain().needsApply, true,
      'DeepSeek mapping refreshes immediately when Codex changes reasoning effort');
    window.__codexPluginApply({ ...state, defaultProviderId: 'cc:ds' });
    assert.match(hud.innerHTML, /模型 deepseek-flash · 思考 max/);
    assert.match(hud.innerHTML, /max → max/);
    const live = element();
    const fixed = hud.innerHTML;
    hud.querySelector = q => q === '.cp-hud-live' ? live : null;
    const next = { ...state, defaultProviderId: 'cc:ds', activeThreads: [{ id: 'aa', rate: 12, avg: 8 }] };
    window.__codexPluginApply(next);
    assert.match(live.innerHTML, /12\.0/);
    window.__codexPluginApply({ ...next, activeThreads: [{ id: 'aa', rate: 13, avg: 8 }] });
    assert.match(live.innerHTML, /13\.0/);
    assert.strictEqual(hud.innerHTML, fixed, 'refresh leaves the parent of the open select attached');
    hud.querySelector = () => null;
    hud.change({ target: { getAttribute: () => 'deepseek-effort', value: 'low' } });
    assert.deepStrictEqual(drain(), [{ type: 'setDeepseekEffort', effort: 'low' }]);
    assert.match(hud.innerHTML, /value="low" selected/);
    assert.match(hud.innerHTML, /固定 low/);
    hud.pointerdown({ button: 0, preventDefault() {} });
    hud.pointerup({});
    assert.doesNotMatch(quick.innerHTML, /data-cp-quick-field="deepseek-effort"|DeepSeek 思考强度/);
    hud.change({ target: { getAttribute: () => 'deepseek-effort', value: 'high' } });
    assert.deepStrictEqual(drain(), [{ type: 'setDeepseekEffort', effort: 'high' }]);
    assert.match(hud.innerHTML, /固定 high/);
    click(quick, { 'data-cp-action': 'open-panel' });
    assert.match(panel.innerHTML, /data-cp-field="deepseek-effort"/);
    assert.match(panel.innerHTML, /固定 high/);
    click(panel, { 'data-cp-action': 'close-panel' });
    window.__codexPluginMonitor({ type: 'effort', threadId: 'wrong', effort: 'max' });
    assert.deepStrictEqual(drain(), []);
    window.__codexPluginMonitor({ type: 'effort', threadId: '', effort: 'max' });
    assert.deepStrictEqual(drain(), [{ type: 'setDeepseekEffort', effort: 'max' }]);
    window.__codexPluginMonitor({ type: 'browse' });
    assert.strictEqual(window.__codexPluginDrain().browse.page, 0);
    click(panel, { 'data-cp-action': 'close-panel' });
    trigger['data-selected-reasoning-effort'] = 'xhigh';
    document.click({});
    assert.match(hud.innerHTML, /模型 deepseek-flash · 思考 high/,
      'Codex picker interaction refreshes the DeepSeek mapping without waiting for the bridge tick');
    assert.match(hud.innerHTML, /xhigh → high/);
    assert.match(hud.innerHTML, /固定 high/);
    trigger['data-selected-reasoning-effort'] = 'medium';
    document.click({});
    window.__codexPluginApply(state);
    selectLocal();
    assert.ok(modal.innerHTML.includes('设置新对话默认供应商'));
    assert.doesNotMatch(quick.innerHTML + modal.innerHTML, /5\.6/);
    assert.match(modal.innerHTML, /模型 6\.3 · 思考强度 medium/);
    click(modal, { 'data-cp-confirm': 'cancel' });
    assert.deepStrictEqual(drain(), []);
    selectLocal();
    click(modal, { 'data-cp-confirm': 'ok' });
    assert.deepStrictEqual(drain(), [{ type: 'setDefaultProvider', providerId: 'cc:local' }]);
    const threadId = '11111111-2222-3333-4444-555555555555';
    location.pathname = '/local/' + threadId;
    window.__codexPluginApply({ ...state, threadId, speed: { model: 'gpt-5.6-sol', reasoningEffort: 'low' } });
    assert.match(hud.innerHTML, /模型 6\.3 · 思考 medium/);
    assert.doesNotMatch(hud.innerHTML, /5\.6/);
    selectLocal();
    click(modal, { 'data-cp-confirm': 'ok' });
    assert.deepStrictEqual(drain(), [{ type: 'bindThread', threadId, providerId: 'cc:local' }]);

    const client = 'client-new-thread:0b0a648c-2222-4333-8444-555555555555';
    location.pathname = '/local/' + encodeURIComponent(client);
    const running = { ...state, clientThreadId: client, threadId, speed: { running: true } };
    window.__codexPluginApply(running);
    selectLocal();
    assert.match(modal.innerHTML, /确认下一轮切换供应商/);
    assert.deepStrictEqual(drain(), []);
    click(modal, { 'data-cp-confirm': 'cancel' });
    assert.deepStrictEqual(drain(), []);
    selectLocal();
    click(modal, { 'data-cp-confirm': 'ok' });
    assert.match(modal.innerHTML, /正在保存/);
    assert.deepStrictEqual(drain(), [{ type: 'bindThread', threadId, providerId: 'cc:local' }]);
    window.__codexPluginApply({ ...running, pendingProviderId: 'cc:local' });
    assert.match(hud.innerHTML, /待切换 Local/);
    hud.pointerdown({ button: 0, preventDefault() {} });
    hud.pointerup({});
    click(quick, { 'data-cp-quick-provider': '__original__' });
    assert.match(modal.innerHTML, /确认取消待切换/);
    click(modal, { 'data-cp-confirm': 'ok' });
    assert.deepStrictEqual(drain(), [{ type: 'bindThread', threadId, providerId: '__original__' }]);
    window.__codexPluginApply(running);
    selectLocal();
    location.pathname = '/local/00000000-2222-3333-4444-555555555555';
    click(modal, { 'data-cp-confirm': 'ok' });
    assert.deepStrictEqual(drain(), [], 'navigation invalidates the dialog');
    location.pathname = '/local/' + threadId;
    window.__codexPluginApply({ ...state, threadId });

    click(quick, { 'data-cp-action': 'open-panel' });
    assert.doesNotMatch(panel.innerHTML, /5\.6/);
    assert.match(panel.innerHTML, /跟随 Codex.*模型 6\.3.*思考强度 medium/);
    assert.match(panel.innerHTML, /自定义.*模型 deepseek-flash.*思考强度 max/);
    click(panel, { 'data-cp-action': 'new-provider' });
    assert.match(panel.innerHTML, /data-cp-field="followCodex" checked/);
    click(panel, { 'data-cp-action': 'cancel-edit' });
    click(panel, { 'data-cp-action': 'edit-provider', 'data-id': '__original__' });
    assert.doesNotMatch(panel.innerHTML, /data-cp-field="model"/);
    panel.change({ target: { getAttribute: () => 'followCodex', checked: false } });
    assert.match(panel.innerHTML, /data-cp-field="model"/);
    panel.input({ target: { getAttribute: () => 'model', value: 'deepseek-flash' } });
    panel.change({ target: { getAttribute: () => 'reasoningEffort', value: 'max' } });
    click(panel, { 'data-cp-action': 'save-provider' });
    assert.deepStrictEqual(drain(), [{ type: 'updateProvider', id: '__original__',
      patch: { followCodex: false, model: 'deepseek-flash', reasoningEffort: 'max' } }]);
    assert.match(panel.innerHTML, /cc-toggle" aria-expanded="false"/);
    assert.doesNotMatch(panel.innerHTML, /cp-check-list|刷新列表/);
    assert.strictEqual(window.__codexPluginDrain().ccOpen, false);
    click(panel, { 'data-cp-action': 'cc-toggle' });
    assert.strictEqual(window.__codexPluginDrain().ccOpen, true);
    const opened = { ...state, threadId, ccRevision: 1, speed: { running: true, sampled: true, rate: 10 } };
    window.__codexPluginApply({ ...opened, ccSwitch: { available: true, items: [
      { id: 'a', name: 'Importable', selectable: true, importable: true },
    ] } });
    assert.match(panel.innerHTML, /Importable/);
    assert.strictEqual(window.__codexPluginDrain().ccRevision, 1);
    const rendered = panel.innerHTML;
    window.__codexPluginApply({ ...opened, speed: { ...opened.speed, rate: 22 } });
    assert.strictEqual(panel.innerHTML, rendered, 'speed changes must not recreate the import list');
    assert.doesNotMatch(panel.innerHTML, /cp-stats|cp-speed-row|cp-legend|cp-total/);
    click(panel, { 'data-cp-action': 'cc-toggle' });
    assert.doesNotMatch(panel.innerHTML, /Importable/);
    assert.strictEqual(window.__codexPluginDrain().ccOpen, false);
  });

  await test('gateway: concurrent conversations stream independently to different providers', async () => {
    let active = 0;
    let maxActive = 0;
    const hits = [];
    const makeServer = (tag, firstDelay, secondDelay) => http.createServer((req, res) => {
      active++; maxActive = Math.max(maxActive, active);
      hits.push({ tag, auth: req.headers.authorization });
      res.on('close', () => { active--; });
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(`data: ${tag}:first\n\n`);
      setTimeout(() => res.write(`data: ${tag}:second\n\n`), firstDelay);
      setTimeout(() => res.end('data: [DONE]\n\n'), secondDelay);
    });
    const upA = makeServer('A', 120, 220);
    const upB = makeServer('B', 60, 140);
    await new Promise((r) => upA.listen(0, '127.0.0.1', r));
    await new Promise((r) => upB.listen(0, '127.0.0.1', r));
    const dir = tmpDir('gw-concurrent');
    const store = new ProviderStore({ dataDir: dir });
    const a = store.addProvider({ name: 'A', baseUrl: `http://127.0.0.1:${upA.address().port}`, apiKey: 'key-a' });
    const b = store.addProvider({ name: 'B', baseUrl: `http://127.0.0.1:${upB.address().port}`, apiKey: 'key-b' });
    store.setRuntimeProviders({ id: '__original__', name: 'orig', kind: 'api_key', baseUrl: 'http://127.0.0.1:1', key: 'k' }, []);
    const tA = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    const tB = '11111111-2222-3333-4444-555555555555';
    const tC = '99999999-2222-3333-4444-555555555555';
    store.bindThread(tA, a.id);
    store.bindThread(tB, b.id);
    const freeSrv = http.createServer(); await new Promise((r) => freeSrv.listen(0, '127.0.0.1', r)); const port = freeSrv.address().port; await new Promise((r) => freeSrv.close(r));
    const gw = createGateway({ port, token: 'tok', resolveRoute: (h) => router.resolveRoute(store, h) });
    assert.strictEqual((await gw.start()).ok, true);

    const call = (thread) => new Promise((resolve, reject) => {
      const chunks = [];
      const started = Date.now();
      const req = http.request({
        host: '127.0.0.1', port, path: '/tok/responses', method: 'POST',
        headers: { 'content-type': 'application/json', 'x-codex-turn-metadata': JSON.stringify({ thread_id: thread }) },
      }, (res) => res.on('data', (c) => chunks.push({ at: Date.now() - started, text: c.toString() })).on('end', () => resolve({ status: res.statusCode, chunks })));
      req.on('error', reject);
      req.end('{}');
    });
    const [ra, rb] = await Promise.all([call(tA), call(tB)]);
    assert.strictEqual(ra.status, 200);
    assert.strictEqual(rb.status, 200);
    const bodyA = ra.chunks.map((c) => c.text).join('');
    const bodyB = rb.chunks.map((c) => c.text).join('');
    assert.ok(bodyA.includes('data: A:first') && bodyA.includes('data: A:second') && bodyA.includes('[DONE]'));
    assert.ok(bodyB.includes('data: B:first') && bodyB.includes('data: B:second') && bodyB.includes('[DONE]'));
    assert.ok(maxActive >= 2, 'both upstream streams must be in flight at the same time');
    assert.strictEqual(hits.find((h) => h.tag === 'A').auth, 'Bearer key-a');
    assert.strictEqual(hits.find((h) => h.tag === 'B').auth, 'Bearer key-b');
    // Streaming must not buffer the whole upstream response.
    assert.ok(ra.chunks.length >= 2 && ra.chunks[0].at < ra.chunks[ra.chunks.length - 1].at, 'SSE chunks arrive incrementally');
    // An unbound conversation uses the last switched default (B).
    store.setDefaultProvider(b.id);
    const rc = await call(tC);
    assert.ok(rc.chunks.map((c) => c.text).join('').includes('data: B:first'));

    await gw.stop();
    await new Promise((r) => upA.close(r));
    await new Promise((r) => upB.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  await test('speed: conversation totals count cumulative tokens and completed/live time', () => {
    const m = new TurnMeter('t1');
    const t0 = Date.parse('2026-12-16T10:00:00Z');
    const ev = (type, extra, ms) => Object.assign({ timestamp: new Date(t0 + ms).toISOString(), type: 'event_msg', payload: Object.assign({ type }, extra || {}) }, {});
    m.accept(ev('task_started', { turn_id: 'a' }, 0));
    m.accept(ev('token_count', { turn_id: 'a', info: {
      total_token_usage: { input_tokens: 100, output_tokens: 20, total_tokens: 120 },
      last_token_usage: { input_tokens: 100, output_tokens: 20, total_tokens: 120 },
    } }, 5000));
    m.accept(ev('task_complete', { turn_id: 'a' }, 8000));
    let totals = m.counters(t0 + 9000);
    assert.strictEqual(totals.totalTokens, 120);
    assert.strictEqual(totals.totalMs, 8000);
    m.accept(ev('task_started', { turn_id: 'b' }, 10000));
    m.accept(ev('token_count', { turn_id: 'b', info: {
      total_token_usage: { input_tokens: 250, output_tokens: 50, total_tokens: 300 },
      last_token_usage: { input_tokens: 150, output_tokens: 30, total_tokens: 180 },
    } }, 15000));
    m.accept(ev('token_count', { turn_id: 'b', info: {
      total_token_usage: { input_tokens: 250, output_tokens: 50, total_tokens: 300 },
    } }, 16000));
    totals = m.counters(t0 + 20000);
    assert.strictEqual(totals.totalTokens, 300, 'duplicate cumulative usage is not counted twice');
    assert.strictEqual(totals.totalMs, 18000, 'completed turn plus live turn');
    m.accept(ev('task_complete', { turn_id: 'b' }, 22000));
    totals = m.counters(t0 + 50000);
    assert.strictEqual(totals.totalTokens, 300);
    assert.strictEqual(totals.totalMs, 20000);
    // A cumulative counter that restarts at a new segment is still counted once.
    m.accept(ev('task_started', { turn_id: 'c' }, 60000));
    m.accept(ev('token_count', { turn_id: 'c', info: {
      total_token_usage: { input_tokens: 100, output_tokens: 20, total_tokens: 120 },
    } }, 62000));
    m.accept(ev('token_count', { turn_id: 'c', info: {
      total_token_usage: { input_tokens: 180, output_tokens: 40, total_tokens: 220 },
    } }, 64000));
    assert.strictEqual(m.counters(t0 + 64000).totalTokens, 520);
    // A last-only sample is provisional until the cumulative counter returns.
    m.accept(ev('token_count', { turn_id: 'c', info: {
      last_token_usage: { input_tokens: 20, output_tokens: 10, total_tokens: 30 },
    } }, 65000));
    assert.strictEqual(m.counters(t0 + 65000).totalTokens, 550);
    m.accept(ev('token_count', { turn_id: 'c', info: {
      total_token_usage: { input_tokens: 210, output_tokens: 60, total_tokens: 270 },
    } }, 66000));
    assert.strictEqual(m.counters(t0 + 66000).totalTokens, 570,
      'cumulative return replaces the provisional delta instead of double-counting');
    // The same reconciliation applies when a smaller cumulative value starts a new segment.
    m.accept(ev('token_count', { turn_id: 'c', info: {
      last_token_usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
    } }, 67000));
    assert.strictEqual(m.counters(t0 + 67000).totalTokens, 585);
    m.accept(ev('token_count', { turn_id: 'c', info: {
      total_token_usage: { input_tokens: 80, output_tokens: 20, total_tokens: 100 },
    } }, 68000));
    assert.strictEqual(m.counters(t0 + 68000).totalTokens, 670);
  });

  await test('speed: TurnMeter rolling rate and batch proration', () => {
    const m = new TurnMeter('t1');
    const t0 = Date.parse('2026-12-16T10:00:00Z');
    const ev = (type, extra, ms) => Object.assign({ timestamp: new Date(t0 + ms).toISOString(), type: 'event_msg', payload: Object.assign({ type }, extra || {}) }, {});
    m.accept(ev('task_started', { turn_id: 'turn1' }, 0));
    assert.strictEqual(m.running, true);
    assert.strictEqual(m.sampled, false);
    assert.deepStrictEqual(m.trend(t0), []);
    m.accept(ev('token_count', { info: { total_token_usage: { output_tokens: 100 }, last_token_usage: { output_tokens: 100 } } }, 10000));
    assert.strictEqual(m.output, 100);
    assert.strictEqual(m.sampled, true);
    // 100 tokens over 10 seconds -> 10 tok/s within the first 60s window.
    assert.ok(Math.abs(m.rate(t0 + 10000) - 10) < 0.001);
    m.accept(ev('token_count', { info: { total_token_usage: { output_tokens: 250 }, last_token_usage: { output_tokens: 150 } } }, 20000));
    assert.strictEqual(m.output, 250);
    assert.ok(Math.abs(m.rate(t0 + 20000) - 12.5) < 0.001);
    assert.ok(Math.abs(m.average(t0 + 20000) - 12.5) < 0.001, 'overall average while running');
    assert.deepStrictEqual(m.trend(t0 + 20000), [10, 8.333, 7.143, 6.25, 5.556, 12.5],
      'historical points reflect only the batches received by then');
    m.accept(ev('task_complete', { turn_id: 'turn1' }, 25000));
    assert.strictEqual(m.running, false);
    assert.strictEqual(m.rate(t0 + 30000), 0);
    assert.strictEqual(m.trend(t0 + 90000).at(-1), 10, 'preserve the last trend when idle');
    // Completed turn: 250 tokens over 25s -> overall average 10 tok/s.
    assert.ok(Math.abs(m.average(t0 + 30000) - 10) < 0.001);
    // Second turn adds 100 tokens over 10s -> overall 350 tokens / 35s = 10 tok/s.
    m.accept(ev('task_started', { turn_id: 'turn2' }, 40000));
    m.accept(ev('token_count', { turn_id: 'turn1', info: { last_token_usage: { output_tokens: 500 } } }, 42000));
    assert.strictEqual(m.sampled, false, 'delayed samples from another turn are ignored');
    assert.deepStrictEqual(m.trend(t0 + 42000), []);
    m.accept(ev('token_count', { info: { total_token_usage: { output_tokens: 100 }, last_token_usage: { output_tokens: 100 } } }, 50000));
    assert.ok(Math.abs(m.average(t0 + 50000) - 10) < 0.001, 'average across turns');
    m.accept(ev('task_complete', { turn_id: 'turn2' }, 50000));
    assert.ok(Math.abs(m.average(t0 + 60000) - 10) < 0.001, 'average stable after completion');
  });

  await test('speed: request samples exclude tool waits and reset the per-turn trend', () => {
    const m = new RequestMeter('aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee');
    m.note('turn-1', 1000);
    assert.strictEqual(m.accept({ turnId: 'turn-1', started: 1000, ended: 3000, outputTokens: 40 }), true);
    // A 30 second tool call happens here. It is outside both request intervals.
    assert.strictEqual(m.accept({ turnId: 'turn-1', started: 33000, ended: 37000, outputTokens: 120 }), true);
    let snap = m.snapshot();
    assert.strictEqual(snap.rate, 30);
    assert.strictEqual(snap.avg, 160 / 6);
    assert.deepStrictEqual(snap.trend, [20, 30]);
    m.note('turn-2', 40000);
    snap = m.snapshot();
    assert.strictEqual(snap.sampled, false);
    assert.deepStrictEqual(snap.trend, []);
    assert.strictEqual(snap.avg, 160 / 6, 'conversation request average survives a new turn');
    m.note('turn-2', 40000, 7);
    assert.strictEqual(m.progress({ requestId: 7, turnId: 'turn-2', started: 40000, ended: 42000, tokens: 40 }), true);
    snap = m.snapshot();
    assert.strictEqual(snap.provisional, true);
    assert.strictEqual(snap.rate, 20);
    assert.deepStrictEqual(snap.trend, [20]);
    m.accept({ requestId: 7, turnId: 'turn-2', started: 40000, ended: 42000, outputTokens: 40 });
    snap = m.snapshot();
    assert.strictEqual(snap.provisional, false);
    assert.deepStrictEqual(snap.trend, [20]);
    assert.strictEqual(snap.rate, 20);
  });

  await test('speed: late first tokens and completions cannot replace the newest request or replay rollout trends', () => {
    const threadId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    const speed = new SpeedMeter('');
    const meter = new TurnMeter(threadId);
    meter.trend = () => assert.fail('the request meter already supplies the trend');
    meter.output = 25;
    speed.sessions.set('rollout', { id: threadId, meter });
    const older = { threadId, requestId: 1, turnId: 'first', started: 1000 };
    const latest = { threadId, requestId: 2, turnId: 'next', started: 1000 };
    speed.noteRequest(older);
    speed.noteRequest(latest);
    speed.noteFirstToken({ ...older, firstTokenMs: 123 });
    assert.strictEqual(speed.snapshot(1200, threadId)[threadId].firstTokenMs, null);
    speed.noteFirstToken({ ...latest, firstTokenMs: 250 });
    assert.strictEqual(speed.noteRequestProgress({ ...latest, ended: 1600, tokens: 12 }), true);
    assert.strictEqual(speed.acceptRequest({ ...older, ended: 3000, outputTokens: 10 }), true);
    assert.strictEqual(speed.snapshot(1600, threadId)[threadId].provisional, true,
      'a late older completion must not clear the active request estimate');
    speed.acceptRequest({ ...latest, ended: 2000, outputTokens: 15 });
    const row = speed.snapshot(4000, threadId)[threadId];
    assert.strictEqual(row.firstTokenMs, 250);
    assert.deepStrictEqual(row.firstTokenTrend, [250]);
    assert.deepStrictEqual(row.trend, [15]);
    assert.strictEqual(row.output, 25);
  });

  await test('speed: retain first-token latency across turns until the next valid sample', () => {
    const threadId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    const speed = new SpeedMeter('');
    const latency = () => speed.snapshot(4000, threadId)[threadId].firstTokenMs;
    const first = { threadId, requestId: 1, turnId: 'first', started: 1000 };
    const empty = { threadId, requestId: 2, turnId: 'next', started: 2000 };
    const retry = { ...empty, requestId: 3, started: 3000 };
    speed.noteRequest(first);
    speed.noteFirstToken({ ...first, firstTokenMs: 450 });
    speed.noteRequest(empty);
    assert.strictEqual(latency(), 450);
    speed.acceptRequest({ ...empty, ended: 2200, outputTokens: 0 });
    assert.strictEqual(latency(), 450);
    speed.noteRequest(retry);
    speed.noteFirstToken({ ...empty, firstTokenMs: 100 });
    speed.noteFirstToken({ ...retry, firstTokenMs: -1 });
    assert.strictEqual(latency(), 450);
    speed.noteFirstToken({ ...retry, firstTokenMs: 0 });
    speed.noteFirstToken({ ...retry, firstTokenMs: 200 });
    assert.strictEqual(latency(), 0, 'only the first valid sample replaces the previous value');
    assert.deepStrictEqual(speed.snapshot(4000, threadId)[threadId].firstTokenTrend, [450, 0],
      'each measured request contributes one latency point');
  });

  await test('speed: separate context remaining, cache hits and rolling speed across usage events', () => {
    const m = new TurnMeter('test');
    const start = Date.now();
    const accept = (s, info) => m.accept({
      timestamp: new Date(start + s * 1000).toISOString(), type: 'event_msg',
      payload: { type: info ? 'token_count' : 'task_started', info },
    });
    accept(0);
    for (let i = 1; i <= 180; i++) {
      accept(i, {
        model_context_window: 10000,
        last_token_usage: { total_tokens: 3000, input_tokens: 2990, cached_input_tokens: 0, output_tokens: 10 },
        total_token_usage: { total_tokens: 200000, input_tokens: 180000, cached_input_tokens: 153000, output_tokens: i * 10 },
      });
    }
    const sp = m.snapshot(start + 180000);
    assert.strictEqual(sp.contextLeft, 7000);
    assert.strictEqual(sp.cacheHit, 0.85);
    assert.strictEqual(sp.cacheLast, false);
    assert.deepStrictEqual(sp.trend, Array(31).fill(10));
    assert.ok(m.intervals.length <= 120);
    accept(181, { model_context_window: 100, last_token_usage: { total_tokens: 101, input_tokens: 99, cached_input_tokens: 0 } });
    const full = m.snapshot(start + 181000);
    assert.strictEqual(full.contextLeft, 0);
    assert.strictEqual(full.cacheHit, 0);
    assert.strictEqual(full.cacheLast, true);
    accept(182, { model_context_window: 0, last_token_usage: { total_tokens: 0, input_tokens: 0, cached_input_tokens: 0 } });
    const missing = m.snapshot(start + 182000);
    assert.strictEqual(missing.contextLeft, undefined);
    assert.strictEqual(missing.cacheHit, undefined);
    const paused = m.snapshot(start + 240000);
    assert.strictEqual(paused.rate, 0);
    assert.strictEqual(paused.trend[0], 10);
    assert.strictEqual(paused.trend.at(-1), 0);
  });

  await test('speed: searchable history pages, archived and compressed summaries without live watches', async () => {
    const { ThreadHistory } = require('../inject/thread-history');
    const { zstdCompressSync } = require('node:zlib');
    const dir = tmpDir('thread-history');
    const meter = new SpeedMeter(dir);
    const history = new ThreadHistory(meter);
    const now = Date.now();
    const folder = meter._folders(now)[0];
    const archive = path.join(dir, 'archived_sessions');
    const ids = Array.from({ length: 12 }, (_, i) => '11111111-2222-3333-4444-' + String(i).padStart(12, '0'));
    const events = (type, t, info) => JSON.stringify({
      timestamp: new Date(now + t * 1000).toISOString(), type: 'event_msg', payload: { type, info },
    }) + '\n';
    try {
      fs.mkdirSync(folder, { recursive: true });
      fs.mkdirSync(archive);
      fs.writeFileSync(path.join(dir, 'session_index.jsonl'), '{"id":"bad"}\n' +
        JSON.stringify({ id: ids[0], thread_name: 'Original' }) + '\n' +
        JSON.stringify({ id: ids[1], thread_name: 'Guardian review' }) + '\n' +
        JSON.stringify({ id: ids[0], thread_name: 'Renamed' }) + '\n{');
      ids.forEach((id, i) => {
        const text = JSON.stringify({ type: 'session_meta', payload: { id } }) + '\n' +
          (i === 0 ? JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-6.3-astra', effort: 'xhigh' } }) + '\n' : '') +
          events('task_started', -500) + events('token_count', -490, { model_context_window: 500,
            last_token_usage: { output_tokens: 100, total_tokens: 300, input_tokens: 200, cached_input_tokens: 120 },
          }) + events('task_complete', -480);
        const file = path.join(i ? folder : archive, 'rollout-test-' + id + '.jsonl');
        if (!i) fs.writeFileSync(file + '.zst', zstdCompressSync(text));
        else fs.writeFileSync(file, text);
      });
      await history.refreshNames(now);
      const guardian = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
      meter.acceptLine({}, JSON.stringify({ type: 'session_meta', payload: { id: guardian, thread_source: 'guardian_review' } }));
      assert.ok(meter.guardianThreads.has(guardian));
      fs.writeFileSync(path.join(folder, 'rollout-test-' + guardian + '.jsonl'), '');
      const live = { [ids[3]]: { running: true, rate: 20 } };
      const request = (query, page = 0) => history.page({ query, page }, ids[3], live, now);
      assert.strictEqual(request(guardian).total, 0);
      const filtered = request('RENAMED');
      assert.strictEqual(filtered.total, 1);
      assert.strictEqual(filtered.items[0].archived, true);
      assert.strictEqual(filtered.items[0].loading, true);
      assert.strictEqual(history.summaries.size, 1);
      const wait = async () => {
        for (let i = 0; history.loading && i < 200; i++) await new Promise(resolve => setTimeout(resolve, 5));
        assert.strictEqual(history.loading, 0);
      };
      await wait();
      const summary = request(ids[0]).items[0];
      assert.strictEqual(summary.avg, 5);
      assert.strictEqual(summary.trend.at(-1), 5);
      assert.strictEqual(summary.contextLeft, 200);
      assert.strictEqual(summary.cacheHit, 0.6);
      assert.strictEqual(summary.totalTokens, 100, 'last-only fallback adds output tokens without repeating shared input');
      assert.strictEqual(summary.totalMs, 20000);
      assert.strictEqual(summary.model, 'gpt-6.3-astra');
      assert.strictEqual(summary.reasoningEffort, 'xhigh');
      const first = request('');
      assert.strictEqual(first.total, ids.length);
      assert.strictEqual(first.items[0].id, ids[3]);
      assert.strictEqual(first.items[0].running, true);
      assert.strictEqual(first.pages, 2);
      assert.ok(history.loading <= 2);
      await wait();
      assert.strictEqual(request('Guardian review').total, 1, 'a user conversation with the same title stays visible');
      const next = request('', 1);
      assert.strictEqual(new Set([...first.items, ...next.items].map(x => x.id)).size, ids.length);
      await wait();
      assert.strictEqual(meter.watched.size, 0);
      assert.strictEqual(meter.sessions.size, 0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  await test('speed: SpeedMeter reads rollout increments from disk', () => {
    const dir = tmpDir('speed');
    const now = Date.now();
    const d = new Date(now);
    const folder = path.join(dir, 'sessions', String(d.getFullYear()), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0'));
    fs.mkdirSync(folder, { recursive: true });
    const thread = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    const file = path.join(folder, `rollout-2026-12-16T10-00-00-${thread}.jsonl`);
    const ts = (ms) => new Date(ms).toISOString();
    const lines = [
      JSON.stringify({ timestamp: ts(now - 12000), type: 'session_meta', payload: { id: thread } }),
      JSON.stringify({ timestamp: ts(now - 11000), type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn1' } }),
      JSON.stringify({ timestamp: ts(now - 8000), type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { output_tokens: 120 }, last_token_usage: { output_tokens: 120 } } } }),
    ];
    fs.writeFileSync(file, lines.slice(0, 2).join('\n') + '\n');
    const meter = new SpeedMeter(dir);
    meter.poll(now);
    // No token_count yet -> running but not sampled.
    let snap = meter.snapshot(now);
    assert.strictEqual(snap[thread].running, true);
    assert.strictEqual(snap[thread].sampled, false);
    // Append a partial line: must not be consumed until newline arrives.
    fs.appendFileSync(file, lines[2].slice(0, 40));
    meter.poll(now);
    snap = meter.snapshot(now);
    assert.strictEqual(snap[thread].sampled, false);
    fs.appendFileSync(file, lines[2].slice(40) + '\n');
    meter.poll(now);
    snap = meter.snapshot(now);
    assert.strictEqual(snap[thread].sampled, true);
    assert.strictEqual(snap[thread].output, 120);
    // 120 tokens reported 3s into an 11s-old turn, rolling average over the turn span.
    assert.ok(Math.abs(snap[thread].rate - 120 / 11) < 0.01, 'rate=' + snap[thread].rate);
    assert.ok(Math.abs(snap[thread].avg - 120 / 11) < 0.01, 'avg=' + snap[thread].avg);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  await test('speed: skip cold rollouts, handle resume and release idle watches', () => {
    const dir = tmpDir('speed-idle');
    const meter = new SpeedMeter(dir);
    const now = Date.now();
    const folder = meter._folders(now)[0];
    const thread = '11111111-2222-3333-4444-555555555555';
    const file = path.join(folder, 'rollout-test-' + thread + '.jsonl');
    const event = (type, t, extra = {}) => JSON.stringify({
      timestamp: new Date(t).toISOString(), type: 'event_msg', payload: { type, ...extra },
    }) + '\n';
    const originalRead = fs.readSync, originalStat = fs.statSync;
    let bytes = 0, stats = 0;
    try {
      fs.mkdirSync(folder, { recursive: true });
      const old = now - 3600000;
      fs.writeFileSync(file, JSON.stringify({ type: 'session_meta', payload: { id: thread } }) + '\n' +
        event('task_started', old - 5000) + event('token_count', old, { info: { last_token_usage: { output_tokens: 120 } } }) +
        event('task_complete', old));
      fs.utimesSync(file, old / 1000, old / 1000);
      fs.readSync = (...args) => { const n = originalRead(...args); bytes += n; return n; };
      fs.statSync = (name, ...args) => { if (name === file) stats++; return originalStat(name, ...args); };
      meter.start(60000);
      for (let i = 1; i <= 10; i++) meter.poll(now + i * 1000);
      assert.strictEqual(bytes, 0);
      assert.strictEqual(stats, 1);
      meter.watch(thread, now + 10000);
      assert.strictEqual(meter.snapshot(now + 10000)[thread].avg, 24);
      assert.strictEqual(meter.lastIndex, -Infinity, 'recent thread lookup does not walk the entire history');
      const started = event('task_started', now + 11000, { turn_id: 'resume' });
      const partial = event('token_count', now + 12000, { info: { last_token_usage: { output_tokens: 40 } } });
      fs.appendFileSync(file, started + partial.slice(0, -1));
      meter.poll(now + 12000);
      assert.strictEqual(meter.snapshot(now + 12000)[thread].running, true);
      bytes = 0;
      meter.poll(now + 13000);
      assert.strictEqual(bytes, 0, 'unchanged partial lines are not reread');
      fs.appendFileSync(file, '\n' + event('task_complete', now + 14000));
      assert.strictEqual(meter.refresh(thread, now + 14000).output, 40);
      meter.poll(now + 700000);
      assert.strictEqual(meter.watched.size, 0);
      assert.strictEqual(meter.sessions.size, 0);
      meter.stop();
      assert.strictEqual(meter.folderWatchers.size, 0);
    } finally {
      fs.readSync = originalRead;
      fs.statSync = originalStat;
      meter.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  await test('speed: recent conversations use successful completion time, exclude active and selected threads', () => {
    const dir = tmpDir('recent-threads'), meter = new SpeedMeter(dir);
    const now = Date.now(), folder = meter._folders(now)[0];
    const ids = Array.from({ length: 8 }, (_, i) => '11111111-2222-3333-4444-' + String(i).padStart(12, '0'));
    const file = i => path.join(folder, 'rollout-test-' + ids[i] + '.jsonl');
    const event = (type, offset, turn_id = 'turn') => JSON.stringify({
      timestamp: new Date(now + offset).toISOString(), type: 'event_msg', payload: { type, turn_id },
    }) + '\n';
    const finish = (i, type, offset, extras = {}) => fs.writeFileSync(file(i),
      JSON.stringify({ type: 'session_meta', payload: { id: ids[i], ...extras } }) + '\n' +
      (i === 0 || i === 2 ? JSON.stringify({ type: 'turn_context', payload: {
        model: 'gpt-6.3-astra', effort: i === 2 ? 'xhigh' : 'low',
      } }) + '\n' : '') +
      event('task_started', offset - 1000) + event(type, offset));
    const recent = (selected = '', speeds = {}, count = 2) =>
      meter.recentCompleted(selected, speeds, count).map(row => row.id);
    try {
      fs.mkdirSync(folder, { recursive: true });
      finish(0, 'turn_complete', -1000);
      finish(1, 'task_complete', -3000);
      finish(2, 'task_complete', -2000);
      finish(3, 'turn_aborted', -500);
      finish(4, 'turn_failed', -400);
      finish(5, 'task_complete', -300, { thread_source: 'guardian_review' });
      finish(6, 'turn_complete', -200, { source: { subagent: { other: 'worker' } },
        parent_thread_id: ids[0], session_id: ids[0] });
      finish(7, 'task_complete', -3600000);
      fs.appendFileSync(file(1), event('token_count', -50));
      meter.noteRequest({ threadId: ids[0], started: now - 2000, requestId: 1,
        model: 'deepseek-flash', reasoningEffort: 'max' });
      meter.noteFirstToken({ threadId: ids[0], requestId: 1, firstTokenMs: 345 });
      meter.poll(now);
      assert.deepStrictEqual(recent(), [ids[0], ids[2]]);
      const firstRecent = meter.recentCompleted('', {}, 1)[0];
      assert.strictEqual(firstRecent.firstTokenMs, 345);
      assert.strictEqual(firstRecent.model, 'deepseek-flash', 'actual request model overrides rollout fallback');
      assert.strictEqual(firstRecent.reasoningEffort, 'max');
      const completedFromLog = meter.recentCompleted('', {}, 2)[1];
      assert.strictEqual(completedFromLog.model, 'gpt-6.3-astra');
      assert.strictEqual(completedFromLog.reasoningEffort, 'xhigh');
      assert.deepStrictEqual(recent(ids[0]), [ids[2], ids[1]]);
      assert.deepStrictEqual(recent('', { [ids[0]]: { running: true } }, 1), [ids[2]]);
      assert.deepStrictEqual(recent('', {}, 5), [ids[0], ids[2], ids[1]]);
      fs.appendFileSync(file(0), event('turn_started', 500, 'next'));
      meter.poll(now + 1000);
      assert.deepStrictEqual(recent(), [ids[2], ids[1]]);
      fs.appendFileSync(file(0), event('task_complete', 1500, 'next'));
      meter.poll(now + 2000);
      assert.deepStrictEqual(recent(), [ids[0], ids[2]]);
      meter.poll(now + 700000);
      assert.strictEqual(meter.sessions.size, 0);
      assert.deepStrictEqual(recent(), [ids[0], ids[2]], 'recent display needs no active file watches');
      meter.noteRequest({ threadId: ids[0], requestId: 2, started: now + 700000 });
      assert.deepStrictEqual(recent(), [ids[2], ids[1]]);
    } finally { meter.stop(); fs.rmSync(dir, { recursive: true, force: true }); }
  });

  await test('ui: total sidebar speed, per-window HUD speed, drafts and ambiguous selection', () => {
    function renderer() {
      const nodes = {};
      const state = { rows: [], composer: [], existing: false };
      const location = { pathname: '/' };
      function element() {
        return {
          style: {}, attributes: [], tagName: 'DIV', cloneNode: element,
          classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
          setAttribute(k, v) {
            if (k === 'id' || k === 'class') nodes[v] = this;
            this[k] = v;
          },
          getAttribute(k) { return this[k]; },
          addEventListener(k, fn) { this[k] = fn; },
          appendChild() {}, getClientRects: () => [{}], closest() { return this; },
          insertAdjacentElement(p, el) { this.nextElementSibling = el; el.isConnected = true; },
          querySelector() { return null; },
          getBoundingClientRect: () => ({ right: 400, top: 400, bottom: 440 }),
        };
      }
      const plugins = element();
      const document = Object.assign(element(), {
        createElement: element, documentElement: element(), createTextNode() {}, createTreeWalker: () => ({ nextNode: () => null }),
        querySelector(q) {
          if (q.includes('data-thread-opening-pending') && state.loading) return { hidden: true };
          if (q.includes('data-composer-placement="home"') && state.home) return element();
          return q.includes('data-local-conversation-user-anchor') && state.existing ? {} : null;
        },
        querySelectorAll(q) {
          if (q.includes('a[href')) return [plugins];
          if (q.includes('data-above-composer')) return state.composer;
          if (q.includes('sidebar-thread-id')) return state.rows;
          return [];
        },
      });
      const window = { addEventListener() {}, innerWidth: 1000, innerHeight: 800, location,
        dispatchEvent(ev) { this.navigation = ev.data; } };
      require('vm').runInNewContext(
        fs.readFileSync(path.join(RT, 'hud.js'), 'utf8') + '\n;' + fs.readFileSync(path.join(RT, 'ui.js'), 'utf8'), {
          window, document, location, NodeFilter: { SHOW_TEXT: 4 }, setInterval() {},
          MessageEvent: class { constructor(type, init) { Object.assign(this, init); } },
          console: { error(...args) { throw new Error(args.join(' ')); } },
        });
      return { nodes, state, location, window, element };
    }
    const a = '12345678-1234-1234-1234-123456789abc';
    const b = '12345678-1234-1234-1234-123456789def';
    const activeThreads = [
      { id: a, firstTokenMs: 1250, firstTokenTrend: [1180, 1250], totalTokens: 1826, totalMs: 370000,
        rate: 32.6, avg: 28.4, trend: [20, 27, 32.6], contextWindow: 1000, contextLeft: 555, cacheHit: 0.765,
        model: 'gpt-6.3-astra', reasoningEffort: 'high', bindingProviderId: '__original__' },
      { id: b, firstTokenMs: 430, firstTokenTrend: [410, 430], totalTokens: 600, totalMs: 5000,
        rate: 17.5, avg: 22, title: 'Other <script>', trend: [25, 24, 17.5], bindingProviderId: 'other',
        model: 'deepseek-flash', reasoningEffort: 'max' },
    ];
    function render(view, extra = {}) {
      const result = view.window.__codexPluginDrain();
      const speed = activeThreads.find(x => x.id === result.threadId);
      view.window.__codexPluginApply({
        ...result, activeThreads, bindingProviderId: speed?.bindingProviderId,
        providers: [{ id: '__original__', name: 'Local' }, { id: 'other', name: 'Remote <DS>' }],
        speed: speed && { ...speed, running: true, sampled: true, avg: 28.4, output: 1826 },
        ...extra,
      });
      return result;
    }
    const left = renderer(), right = renderer();
    let ringTime = 100, delays = {};
    left.window.performance = { now: () => ringTime };
    left.nodes['cp-hud'].querySelectorAll = function (selector) {
      if (selector !== '[data-cp-ring]') return [];
      delays = {};
      return [...this.innerHTML.matchAll(/data-cp-ring="([^"]+)"/g)].map(([, id]) => ({
        getAttribute: () => id,
        style: { setProperty(key, value) { if (key === '--cp-ring-delay') delays[id] = value; } },
      }));
    };
    for (const prefix of ['', 'local:', 'local:local:', 'codex:thread:local:']) {
      left.state.rows = [Object.assign(left.element(), {
        'data-app-action-sidebar-thread-id': prefix + a.toUpperCase(),
        'data-app-action-sidebar-thread-kind': 'local',
        'data-app-action-sidebar-thread-active': 'true',
      })];
      assert.strictEqual(render(left).threadId, a);
      assert.strictEqual(left.nodes['cp-entry-badge'].textContent, '50.1 tok/s');
      const hud = left.nodes['cp-hud'];
      assert.match(hud.innerHTML, /合计.*50\.1.*2 个生成中/);
      assert.match(hud.innerHTML, /最近测得的首字耗时 1250 ms.*首字 1\.25 s.*首字 430 ms/s);
      assert.match(hud.innerHTML, /累计 1\.8K tokens.*总耗时 6分10秒/);
      assert.match(hud.innerHTML, /累计 600 tokens.*总耗时 5秒/);
      assert.strictEqual(hud.innerHTML.match(/class="cp-speed-row"/g).length, 2);
      assert.deepStrictEqual([...hud.innerHTML.matchAll(/class="cp-thread-provider" title="([^"]+)"/g)].map(m => m[1]),
        ['供应商 Local', '供应商 Remote &lt;DS&gt;']);
      assert.strictEqual(hud.innerHTML.match(/class="cp-mean"/g).length, 4);
      assert.strictEqual(hud.innerHTML.match(/cp-latency-trend/g).length, 2);
      assert.strictEqual(hud.innerHTML.match(/<polyline /g).length, 4);
      assert.strictEqual(hud.innerHTML.match(/aria-current="true"/g).length, 1);
      assert.match(hud.innerHTML, /cp-speed-chart.*cp-rates cp-.*cp-latency-chart.*cp-latency-label/);
      assert.match(hud.innerHTML, /当前.*已用上下文 44\.5%（445 \/ 1,000 tokens）.*缓存 76\.5%.*输出 1,826.*cp-rates cp-high.*cp-high">↑ 32\.6.*均 28\.4.*模型 gpt-6\.3-astra · 思考 high/);
      assert.match(hud.innerHTML, /class="cp-context cp-context-accent"[^>]*>.*<text class="cp-context-value" x="16" y="16" text-anchor="middle"[^>]*>44<\/text>/);
      assert.match(hud.innerHTML, /class="cp-context cp-context-unknown"[^>]*>.*<text class="cp-context-value" x="16" y="16" text-anchor="middle"[^>]*>—<\/text>/);
      assert.match(hud.innerHTML, /Other &lt;script&gt;.*cp-low">↓ 17\.5.*均 22\.0.*Local.*全部对话/);
      assert.match(hud.innerHTML, /data-cp-action="settings"[^>]*aria-label="插件设置"><svg/);
      assert.doesNotMatch(hud.innerHTML, /最近完成/);
    }
    for (const [totalTokens, expected] of [
      [1_234_567, '1.2M tokens'],
      [2_345_678_901, '2.3B tokens'],
      [3_456_789_012_345, '3.5T tokens'],
      [999_600, '1M tokens'],
    ]) {
      render(left, { speed: { ...activeThreads[0], totalTokens } });
      assert.match(left.nodes['cp-hud'].innerHTML, new RegExp('\u7d2f\u8ba1 ' + expected.replace('.', '\\.') + '.*\u603b\u8017\u65f6'));
      assert.match(left.nodes['cp-hud'].innerHTML, new RegExp('\u672c\u5bf9\u8bdd\u7d2f\u8ba1\u4f7f\u7528 ' + expected.replace('.', '\\.') + '\uff0c\u603b\u8017\u65f6'));
    }
    render(left);
    activeThreads[0].provisional = true;
    render(left);
    assert.match(left.nodes['cp-hud'].innerHTML, /合计.*~50\.1/);
    assert.match(left.nodes['cp-hud'].innerHTML, /~32\.6/);
    assert.match(left.nodes['cp-hud'].innerHTML, /生成中 · 估算/);
    delete activeThreads[0].provisional;
    render(left);
    const ringHud = left.nodes['cp-hud'];
    assert.deepStrictEqual(delays, { [a]: '0ms', [b]: '0ms' });
    assert.match(ringHud.innerHTML, /stroke-dasharray="44\.5 100" class="cp-ring-fill" style="--cp-used:44\.5"/);
    assert.match(ringHud.innerHTML, /暂无上下文用量.*class="cp-ring-wait"/);
    ringTime += 450;
    render(left, { speed: { ...activeThreads[0], running: true, sampled: false, contextLeft: 100 } });
    assert.deepStrictEqual(delays, { [a]: '-450ms', [b]: '-450ms' });
    assert.match(ringHud.innerHTML, /stroke-dasharray="90 100" class="cp-ring-fill" style="--cp-used:90"/);
    ringTime += 500;
    render(left, { speed: { ...activeThreads[0], running: false, completedAt: 1 }, activeThreads: [activeThreads[1]] });
    assert.deepStrictEqual(delays, { [b]: '-950ms' });
    assert.doesNotMatch(ringHud.innerHTML, /cp-ring-fill/);
    ringTime += 1700;
    render(left, { speed: { ...activeThreads[0], running: true, contextLeft: 1000 } });
    assert.deepStrictEqual(delays, { [a]: '0ms', [b]: '-2650ms' });
    assert.strictEqual(ringHud.innerHTML.match(/class="cp-ring-wait"/g).length, 2);
    for (const [used, color, tone] of [
      [0, 'accent', 'accent'], [499, 'accent', 'accent'], [500, 'ok', 'ok'], [799, 'ok', 'ok'],
      [800, 'context-warn', 'warn'], [899, 'context-warn', 'warn'], [900, 'danger', 'danger'], [1000, 'danger', 'danger'],
    ]) {
      render(left, { activeThreads: [], speed: { contextWindow: 1000, contextLeft: 1000 - used } });
      assert.doesNotMatch(ringHud.innerHTML, /data-cp-ring|cp-ring-fill|cp-ring-wait/);
      assert.ok(left.nodes['cp-hud'].innerHTML.includes(
        'stroke="var(--cp-' + color + ')" stroke-dasharray="' + used / 10 + ' 100"'), 'context usage ' + used / 10 + '%');
      assert.ok(left.nodes['cp-hud'].innerHTML.includes('class="cp-context cp-context-' + tone + '"'), 'context tone ' + tone);
      assert.ok(left.nodes['cp-hud'].innerHTML.includes(
        '>' + Math.floor(used / 10) + '</text>'), 'context number ' + Math.floor(used / 10));
    }
    render(left, { activeThreads: [], speed: { contextWindow: 1000, contextLeft: -25 } });
    assert.match(left.nodes['cp-hud'].innerHTML, /stroke="var\(--cp-danger\)" stroke-dasharray="100 100"/);
    assert.match(left.nodes['cp-hud'].innerHTML, /class="cp-context cp-context-danger".*<text class="cp-context-value" x="16" y="16" text-anchor="middle"[^>]*>100<\/text>/);
    render(left, { speed: { contextWindow: 258400, contextLeft: 258400 - 211404 } });
    assert.match(left.nodes['cp-hud'].innerHTML, /已用上下文 81\.8%.*stroke="var\(--cp-context-warn\)" stroke-dasharray="81\.8 100"/);
    assert.match(left.nodes['cp-hud'].innerHTML, /class="cp-context cp-context-warn".*<text class="cp-context-value" x="16" y="16" text-anchor="middle"[^>]*>81<\/text>/);
    assert.match(left.nodes['cp-hud'].innerHTML, /暂无上下文用量.*stroke-dasharray="10 10"/);
    render(left);
    const click = (id, action = 'open-thread') => left.nodes['cp-hud'].click({ target: { closest: () =>
      Object.assign(left.element(), { 'data-cp-action': action, 'data-id': id }) } });
    click('invalid');
    assert.strictEqual(left.window.navigation, undefined);
    click(b);
    assert.strictEqual(left.window.navigation.path, '/local/' + b + '?hostId=local');
    assert.strictEqual(left.window.navigation.threadSelection.conversationId, b);
    assert.strictEqual(left.window.__codexPluginDrain().actions.length, 0);
    for (const avg of [17.5, 17.5 / 1.1, 17.5 / 0.9]) {
      activeThreads[1].avg = avg;
      render(left);
      assert.match(left.nodes['cp-hud'].innerHTML, /cp-near">≈ 17\.5/);
    }
    const recentThreads = ['abc123', 'def456'].map((suffix, i) => ({
      id: '12345678-1234-1234-1234-123456' + suffix, title: 'Finished ' + i,
      firstTokenMs: 600, rate: 150, avg: 80, running: false, completedAt: Date.now() - i,
      contextWindow: 1000, contextLeft: 350, model: i ? 'deepseek-flash' : 'gpt-6.3-astra',
      reasoningEffort: i ? 'max' : 'high',
    }));
    const hud = left.nodes['cp-hud'];
    render(left, { recentThreads });
    assert.match(hud.innerHTML, /50\.1.*2 个生成中.*最近完成 · 2.*Finished 0.*首字 600 ms.*已完成.*Finished 1/s);
    const finished = hud.innerHTML.split('最近完成 · 2')[1];
    assert.match(finished, /Finished 0.*模型 gpt-6\.3-astra · 思考 high/);
    assert.match(finished, /Finished 1.*模型 deepseek-flash · 上次思考 max/);
    assert.strictEqual(finished.match(/stroke-dasharray="65 100"/g).length, 2);
    assert.doesNotMatch(finished, /data-cp-ring|cp-ring-fill|cp-ring-wait/);
    assert.strictEqual(left.nodes['cp-entry-badge'].textContent, '50.1 tok/s');
    click('', 'fold-recent');
    assert.doesNotMatch(hud.innerHTML, /Finished/);
    click('', 'fold-recent');
    assert.match(hud.innerHTML, /Finished 1/);
    click(recentThreads[1].id);
    assert.strictEqual(left.window.navigation.threadSelection.conversationId, recentThreads[1].id);
    render(left, { recentThreads, prefs: { recentVisible: false } });
    assert.doesNotMatch(hud.innerHTML, /最近完成|Finished/);
    render(left);
    click('', 'browse');
    const panel = left.nodes['cp-panel'];
    assert.strictEqual(panel.hidden, false);
    assert.strictEqual(left.window.__codexPluginDrain().browse.page, 0);
    assert.match(panel.innerHTML, /<span class="cp-title">全部对话<\/span>/);
    panel.click({ target: { closest: () => Object.assign(left.element(), { 'data-cp-action': 'settings' }) } });
    assert.match(panel.innerHTML, /<span class="cp-title">插件设置<\/span>/);
    assert.match(panel.innerHTML, /pref-recent" checked.*role="radiogroup" aria-labelledby="cp-recent-label"/);
    const recentOptions = () => [...panel.innerHTML.matchAll(/type="radio" name="cp-recent-count" data-cp-field="pref-recent-count" value="(\d)"( checked)?>/g)];
    assert.deepStrictEqual(recentOptions().map(m => m[1]), ['1', '2', '3', '4', '5']);
    assert.deepStrictEqual(recentOptions().filter(m => m[2]).map(m => m[1]), ['2']);
    panel.change({ target: { getAttribute: () => 'pref-recent-count', value: '3' } });
    panel.change({ target: { getAttribute: () => 'pref-recent', checked: false } });
    const actions = left.window.__codexPluginDrain().actions;
    assert.strictEqual(actions[0].prefs.recentCount, 3);
    assert.strictEqual(actions[1].prefs.recentVisible, false);
    render(left, { prefs: { recentCount: 3, recentVisible: false } });
    assert.deepStrictEqual(recentOptions().filter(m => m[2]).map(m => m[1]), ['3']);
    assert.match(panel.innerHTML, /data-cp-action="browse">全部对话/);
    assert.doesNotMatch(panel.innerHTML, /cp-speed-row|cp-legend|cp-total|cp-stats/);
    const results = left.element();
    panel.querySelector = q => q === '#cp-results' ? results : null;
    panel.click({ target: { closest: () => Object.assign(left.element(), { 'data-cp-action': 'browse' }) } });
    assert.strictEqual(left.window.__codexPluginDrain().browse.page, 0);
    assert.match(panel.innerHTML, /data-cp-action="settings"[^>]*aria-label="插件设置"><svg/);
    render(left, { threadPage: { query: '', page: 0, pages: 1, total: 2, items: activeThreads } });
    assert.match(results.innerHTML, /cp-total.*cp-legend.*cp-thread-provider" title="供应商 Remote &lt;DS&gt;"/s);
    assert.match(results.innerHTML, /首字 1\.25 s.*首字 430 ms/s);
    panel.input({ target: { getAttribute: () => 'search', value: 'Other' } });
    assert.strictEqual(left.window.__codexPluginDrain().browse.query, 'Other');
    panel.click({ target: { closest: () => Object.assign(left.element(), { 'data-cp-action': 'close-panel' }) } });
    assert.strictEqual(left.window.__codexPluginDrain().browse, null);
    left.nodes['cp-hud'].pointerdown({ button: 0, preventDefault() {} });
    left.nodes['cp-hud'].pointerup({});
    assert.match(left.nodes['cp-quick'].innerHTML, /切换当前对话供应商/);
    assert.match(left.nodes['cp-quick'].innerHTML, /确认后下一轮生效/);
    assert.doesNotMatch(left.nodes['cp-quick'].innerHTML, /disabled/);
    assert.doesNotMatch(left.nodes['cp-quick'].innerHTML, /选择新对话供应商/);
    right.location.pathname = '/local/' + b;
    assert.strictEqual(render(right).threadId, b);
    assert.strictEqual(right.nodes['cp-entry-badge'].textContent, '50.1 tok/s');
    assert.match(right.nodes['cp-hud'].innerHTML, /17\.5/);
    assert.deepStrictEqual([...right.nodes['cp-hud'].innerHTML.matchAll(/class="cp-thread-provider" title="([^"]+)"/g)].map(m => m[1]),
      ['供应商 Remote &lt;DS&gt;', '供应商 Local']);
    left.state.home = true;
    left.state.composer = [Object.assign(left.element(), { 'data-above-composer-conversation-id': 'draft' })];
    assert.strictEqual(render(left).threadId, '');
    assert.strictEqual(render(left).pending, false);
    assert.strictEqual(left.nodes['cp-entry-badge'].textContent, '50.1 tok/s');
    left.state.loading = true;
    assert.strictEqual(render(left).pending, true, 'silent loading takes precedence over the old home composer');
    left.state.loading = false;
    left.state.composer[0]['data-above-composer-conversation-id'] = 'client-new-thread:' + b;
    assert.strictEqual(render(left).clientThreadId, 'client-new-thread:' + b, 'home drafts must retain their identity');
    left.state.home = false;
    for (const key of ['new-conversation', 'panel-new-conversation']) {
      left.state.composer = [Object.assign(left.element(), { 'data-above-composer-conversation-id': key })];
      assert.strictEqual(render(left).pending, false);
      assert.strictEqual(render(left).threadId, '', 'draft beats the previous active sidebar row');
    }
    const client = 'client-new-thread:0b0a648c-2222-4333-8444-555555555555';
    left.state.composer = [];
    left.state.rows[0]['data-app-action-sidebar-thread-id'] = 'codex:thread:local:' + client;
    const alias = render(left);
    assert.strictEqual(alias.threadId, '');
    assert.strictEqual(alias.clientThreadId, client);
    left.state.rows[0]['data-sidebar-archive-thread-id'] = a;
    assert.strictEqual(render(left).threadId, a);
    left.state.rows[0]['data-app-action-sidebar-thread-host-id'] = 'ssh:remote';
    assert.strictEqual(render(left).pending, true, 'nonlocal hosts can also have kind=local');
    left.state.rows[0]['data-app-action-sidebar-thread-host-id'] = 'local';
    right.location.search = '?hostId=remote';
    assert.strictEqual(render(right).pending, true);
    right.location.search = '?hostId=local';
    assert.strictEqual(render(right).threadId, b);
    left.state.composer = [Object.assign(left.element(), {
      'data-above-composer-conversation-id': a, getClientRects: () => [], closest: () => left.element(),
    })];
    assert.strictEqual(render(left).threadId, a, 'empty:hidden portal in visible composer');
    left.state.rows = [];
    left.state.composer = [Object.assign(left.element(), { 'data-above-composer-conversation-id': b })];
    assert.strictEqual(render(left).threadId, b);
    assert.strictEqual(left.nodes['cp-quick'].hidden, true);
    assert.strictEqual(left.nodes['cp-entry-badge'].textContent, '50.1 tok/s');
    left.location.pathname = '/local/' + a;
    assert.strictEqual(render(left).pending, true);
    assert.match(left.nodes['cp-hud'].innerHTML, /正在识别对话/);
    assert.strictEqual(left.nodes['cp-entry-badge'].textContent, '50.1 tok/s');
    left.location.pathname = '/';
    left.state.composer = [];
    left.state.existing = true;
    assert.strictEqual(render(left).pending, true);
    left.state.existing = false;
    left.state.rows = [Object.assign(left.element(), {
      'data-app-action-sidebar-thread-active': 'true', 'data-app-action-sidebar-thread-id': 'unknown:format',
    })];
    assert.strictEqual(render(left).pending, true);
    left.nodes['cp-hud'].pointerdown({ button: 0, preventDefault() {} });
    left.nodes['cp-hud'].pointerup({});
    assert.strictEqual(left.nodes['cp-quick'].hidden, true);
    left.state.rows = [];
    assert.strictEqual(render(left).pending, false);
    assert.strictEqual(render(left).threadId, '');
    activeThreads[1].sampled = false;
    render(left);
    assert.strictEqual(left.nodes['cp-entry-badge'].textContent, '32.6 tok/s');
    activeThreads.shift();
    render(left);
    assert.strictEqual(left.nodes['cp-entry-badge'].textContent, '… tok/s');
    activeThreads.length = 0;
    render(left);
    assert.strictEqual(left.nodes['cp-entry-badge'].textContent, '— tok/s');
    left.window.__codexPluginApply({ prefs: { entrySpeedVisible: false } });
    assert.strictEqual(left.nodes['cp-entry-badge'].textContent, '');
    activeThreads.push({ id: a, title: 'Progress thread', running: true, sampled: true, rate: 10, avg: 10,
      trend: [10], contextWindow: 1000, contextLeft: 500, cacheHit: 0.8, model: 'gpt-6.3-astra', reasoningEffort: 'high' });
    left.state.rows = [Object.assign(left.element(), {
      'data-app-action-sidebar-thread-id': a, 'data-app-action-sidebar-thread-kind': 'local',
      'data-app-action-sidebar-thread-active': 'true',
    })];
    left.state.composer = [];
    left.location.pathname = '/local/' + a;
    render(left, {
      prefs: { entrySpeedVisible: true },
      monitor: { external: false, prefs: { showProgressBars: true, progressOpacity: 0.5, progressHeight: 8 } },
    });
    assert.strictEqual(left.nodes['cp-hud'].hidden, false);
    assert.match(left.nodes['cp-hud'].innerHTML, /class="cp-context-progress" style="height:8px;opacity:0\.5;color:/);
    click('', 'browse');
    panel.click({ target: { closest: () => Object.assign(left.element(), { 'data-cp-action': 'settings' }) } });
    assert.match(panel.innerHTML, /显示桌面悬浮监控/);
    assert.match(panel.innerHTML, /显示悬浮速度条/);
    assert.match(panel.innerHTML, /pref-auto-hide-desktop.*pref-auto-show-hud/);
    for (const field of ['pref-auto-hide-desktop', 'pref-auto-show-hud'])
      panel.change({ target: { getAttribute: () => field, checked: true } });
    assert.deepStrictEqual(JSON.parse(JSON.stringify(left.window.__codexPluginDrain().actions)), [
      { type: 'setPrefs', prefs: { hideDesktopWhenOpen: true } },
      { type: 'setPrefs', prefs: { showHudWhenOpen: true } },
    ]);
    for (const autoShowHud of [false, true, false]) {
      render(left, { prefs: { hudVisible: false, showHudWhenOpen: true }, monitor: { autoShowHud } });
      assert.strictEqual(hud.hidden, !autoShowHud);
    }
    assert.doesNotMatch(panel.innerHTML, /pref-progress|半透明上下文进度条|进度条不透明度|进度条高度/);
    render(left, {
      monitor: { external: false, prefs: { showProgressBars: true, progressOpacity: 0.75, progressHeight: 10 } },
    });
    assert.match(left.nodes['cp-hud'].innerHTML, /class="cp-context-progress" style="height:10px;opacity:0\.75;color:/);
    render(left, {
      monitor: { external: false, prefs: { showProgressBars: false, progressOpacity: 0.75, progressHeight: 10 } },
    });
    assert.doesNotMatch(left.nodes['cp-hud'].innerHTML, /cp-context-progress/);
    left.nodes['cp-hud'].pointerdown({ button: 0, preventDefault() {} });
    left.nodes['cp-hud'].pointerup({});
    assert.strictEqual(left.nodes['cp-quick'].hidden, false);
    render(left, {
      prefs: { hudVisible: true },
      monitor: { external: true, prefs: { showProgressBars: true, progressOpacity: 0.75, progressHeight: 10 } },
    });
    assert.strictEqual(left.nodes['cp-hud'].hidden, true, 'desktop monitor hides the in-Codex card');
    assert.strictEqual(left.nodes['cp-quick'].hidden, true);
    assert.match(left.nodes['cp-hud'].innerHTML, /class="cp-context-progress" style="height:10px;opacity:0\.75;color:/);
  });

  await test('speed: retained history and oversized rollout lines do not hide later samples', () => {
    const dir = tmpDir('history');
    try {
      const thread = 'abcdefab-bbbb-cccc-dddd-eeeeeeeeeeee';
      const folder = path.join(dir, 'sessions', '2021', '10', '04');
      fs.mkdirSync(folder, { recursive: true });
      const file = path.join(folder, 'rollout-2021-10-04T10-00-00-' + thread + '.jsonl');
      const now = Date.now();
      const event = (type, t, extra) => JSON.stringify({
        type: 'event_msg', timestamp: new Date(t).toISOString(), payload: { type, ...extra },
      });
      fs.writeFileSync(file, [
        JSON.stringify({ type: 'session_meta', payload: { id: thread } }),
        'a'.repeat(5 * 1024 * 1024), event('task_started', now - 10000),
        event('token_count', now, { info: { last_token_usage: { output_tokens: 230 } } }), '',
      ].join('\n'));
      const meter = new SpeedMeter(dir);
      meter.watch(thread, now);
      assert.strictEqual(meter.snapshot(now)[thread].rate, 23);
      fs.appendFileSync(file, event('task_complete', now) + '\n');
      meter.poll(now + 1000);
      assert.strictEqual(meter.snapshot(now + 1000)[thread].running, false);
      assert.strictEqual(meter.snapshot(now + 1000)[thread].avg, 23);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  await test('gateway: ten simultaneous streams keep separate routes and never share credentials', async () => {
    const dir = tmpDir('ten');
    const store = new ProviderStore({ dataDir: dir });
    const servers = [], hits = [], open = [];
    const listen = (s) => new Promise((resolve) => s.listen(0, '127.0.0.1', resolve));
    const gw = createGateway({ port: 0, token: 'demo', resolveRoute: h => router.resolveRoute(store, h) });
    try {
      const { port } = await gw.start();
      const threads = [];
      for (let i = 0; i < 10; i++) {
        const server = http.createServer((req, res) => {
          hits[i] = [req.headers.authorization, req.headers.cookie, req.headers['chatgpt-account-id']];
          res.setHeader('content-type', 'text/event-stream');
          res.write('data: ' + i + '\n\n');
          open.push(res);
          if (open.length === 10) for (const stream of open) stream.end('data: [DONE]\n\n');
        });
        servers.push(server);
        await listen(server);
        const id = 'aa00000' + i + '-bbbb-cccc-dddd-eeeeeeeeeeee';
        threads.push(id);
        store.setRuntimeProviders(null, [...store.runtimeProviders, {
          id: 'p' + i, name: 'Server ' + i, kind: 'api_key', key: 'key-' + i,
          baseUrl: 'http://127.0.0.1:' + server.address().port,
        }]);
        store.bindThread(id, 'p' + i);
      }
      await Promise.all(threads.map(async (id, i) => {
        const response = await fetch('http://127.0.0.1:' + port + '/demo/responses', {
          method: 'POST', body: '{}', signal: AbortSignal.timeout(5000),
          headers: { 'x-codex-thread-id': 'local:local:' + id, session_id: threads[0],
            authorization: 'Bearer hidden', cookie: 'hidden', 'chatgpt-account-id': 'hidden' },
        });
        assert.strictEqual(await response.text(), 'data: ' + i + '\n\ndata: [DONE]\n\n');
        assert.deepStrictEqual(hits[i], ['Bearer key-' + i, undefined, undefined]);
      }));
      assert.strictEqual(open.length, 10);
      assert.deepStrictEqual(gw.activeThreads(), []);
    } finally {
      await gw.stop();
      for (const s of servers) { s.closeAllConnections(); s.close(); }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  await test('store: encryption failure never persists data or mutates memory, homes isolated', () => {
    const dir = tmpDir('crypto');
    const util = require('../inject/util');
    const previous = util.dpapiProtect;
    try {
      util.dpapiProtect = () => null;
      const store = new ProviderStore({ dataDir: dir });
      assert.throws(() => store.addProvider({ name: 'a', baseUrl: 'https://a', apiKey: 'private' }), /系统加密不可用/);
      assert.strictEqual(store.providers.length, 0);
      assert.strictEqual(fs.existsSync(store.providersFile), false);
      const { profileDataDir } = require('../inject/plugin');
      assert.notStrictEqual(profileDataDir(path.join(dir, 'A')), profileDataDir(path.join(dir, 'B')));
    } finally {
      util.dpapiProtect = previous;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  await test('runtime: gateway failure or a different profile cannot take over config', async () => {
    const home = tmpDir('runtime');
    const config = path.join(home, 'config.toml');
    const bytes = Buffer.from('# saved\r\nmodel_provider = "openai"\r\n');
    fs.writeFileSync(config, bytes);
    const vm = require('node:vm');
    const EventEmitter = require('node:events');
    const realRequire = require('module').createRequire(path.join(RT, 'plugin.js'));
    const source = fs.readFileSync(path.join(RT, 'plugin.js'), 'utf8');
    let release;
    const listening = new Promise(resolve => { release = resolve; });
    const app = new EventEmitter();
    const context = {
      __dirname: RT, module: { exports: {} }, process: new EventEmitter(),
      clearTimeout, setTimeout, console,
      require(name) {
        if (name === 'electron') return { app, safeStorage: null };
        if (name === './gateway') return { createGateway: () => ({
          start: () => listening, stop: async () => {}, activeThreads: () => [],
        }) };
        if (name === './util') return { ...realRequire(name), DATA_DIR: home, codexHome: () => home, log() {} };
        if (name === './ccswitch') return { preview: () => ({}), publicPreview: () => ({ available: false }) };
        return realRequire(name);
      },
    };
    context.process.env = {};
    app.whenReady = () => Promise.resolve();
    try {
      vm.runInNewContext(source, context);
      context.module.exports.start();
      await new Promise(resolve => setImmediate(resolve));
      assert.ok(fs.readFileSync(config).equals(bytes));
      release({ ok: false, error: 'unavailable' });
      await new Promise(resolve => setImmediate(resolve));
      assert.ok(fs.readFileSync(config).equals(bytes));
      assert.deepStrictEqual(fs.readdirSync(home).sort(), ['config.toml']);
    } finally {
      app.emit('will-quit');
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  await test('runtime: real SQLite aliases, speed, stop, queued switch, restart and concurrent HTTP routes', async () => {
    const { DatabaseSync } = require('node:sqlite');
    const { ThreadIdentities } = require('../inject/thread-identity');
    const home = tmpDir('thread-alias');
    const config = path.join(home, 'config.toml');
    const client = 'client-new-thread:0b0a648c-1234-4123-8123-123456789abc';
    const thread = '01a27ed2-2345-7123-8123-123456789abc';
    const other = '01a27ede-2345-7123-8123-123456789abc';
    const child = '01a27ed9-2345-7123-8123-123456789abc';
    const draft = 'client-new-thread:19a4345d-2345-4123-8123-123456789abc';
    const folder = path.join(home, 'sessions', '2025', '01', '10');
    const rollout = path.join(folder, 'rollout-test-' + thread + '.jsonl');
    const events = (type, turn_id, info, offset = 0) => fs.appendFileSync(rollout, JSON.stringify({
      timestamp: new Date(Date.now() + offset).toISOString(), type: 'event_msg', payload: { type, turn_id, info },
    }) + '\n');
    const seen = [];
    let app, hooks, endpoint, data, hold;
    const servers = ['A', 'B'].map(tag => http.createServer((req, res) => {
      seen.push([tag, req.headers.authorization]);
      if (req.headers['x-usage']) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write('data: {"type":"response.output_text.delta","delta":"hi"}\n\n');
        res.write('data: {"type":"response.completed","response":{"usage":{"output_tokens":50}}}\n\n');
        if (req.headers['x-hold']) hold = res;
        else res.end();
        return;
      }
      if (req.headers['x-hold']) { hold = res; res.write(tag); }
      else res.end(tag);
    }));
    async function launch() {
      const EventEmitter = require('node:events').EventEmitter;
      app = Object.assign(new EventEmitter(), { whenReady: async () => {} });
      const realRequire = require('module').createRequire(path.join(RT, 'plugin.js'));
      const context = {
        __dirname: RT, module: { exports: {} }, setTimeout, clearTimeout,
        process: Object.assign(new EventEmitter(), { env: {}, pid: process.pid, versions: {} }),
        require(name) {
          if (name === 'electron') return { app };
          if (name === './util') return { ...realRequire(name), DATA_DIR: home, codexHome: () => home, log() {} };
          if (name === './ui-inject') return { installUiHooks(opts) {
            hooks = opts;
            return { install() {}, stop() {} };
          } };
          return realRequire(name);
        },
      };
      require('vm').runInNewContext(fs.readFileSync(path.join(RT, 'plugin.js'), 'utf8'), context);
      data = context.module.exports.profileDataDir(home);
      context.module.exports.start();
      await new Promise(resolve => setImmediate(resolve));
      endpoint = parseToml(fs.readFileSync(config, 'utf8')).model_providers.codex_plugin.base_url + '/responses';
    }
    function tick(providerId, id = '') {
      const entry = { threadId: id };
      const actions = providerId ? [{ type: 'bindThread', threadId: thread, providerId }] : [];
      hooks.onDrain({ clientThreadId: client, actions }, entry);
      return hooks.buildState(entry);
    }
    const request = (session_id, extra) => fetch(endpoint, {
      method: 'POST', body: '{}', headers: { session_id, ...extra }, signal: AbortSignal.timeout(4000),
    });
    const send = async id => (await request(id)).text();
    try {
      for (const server of servers) await new Promise(r => server.listen(0, '127.0.0.1', r));
      fs.writeFileSync(config, 'model_provider = "a"\n' + servers.map((server, i) =>
        '[model_providers.' + (i ? 'b' : 'a') + ']\nbase_url = "http://127.0.0.1:' + server.address().port +
        '"\nexperimental_bearer_token = "key-' + (i ? 'B' : 'A') + '"\n').join(''));
      const db = new DatabaseSync(path.join(home, '.codex-global-state.sqlite'));
      try {
        db.exec('PRAGMA journal_mode=WAL; CREATE TABLE settings (scope TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(scope,key)) WITHOUT ROWID');
        const insert = db.prepare("INSERT INTO settings VALUES ('atom', ?, ?)");
        insert.run('draft-thread-identities-v1', JSON.stringify({ 'new-conversation': draft }));
        const aliases = new ThreadIdentities(home);
        let reads = 0;
        const refresh = aliases.refresh.bind(aliases);
        aliases.refresh = () => { reads++; refresh(); };
        assert.strictEqual(aliases.lookup(client), '');
        aliases.lastCheck = -Infinity;
        assert.strictEqual(aliases.lookup(client), '');
        assert.strictEqual(reads, 1, 'a stable draft does not keep reopening SQLite');
        insert.run('thread-client-id-v1:local%3A' + thread, JSON.stringify(client));
        assert.strictEqual(router.extractThreadId({ session_id: client }, aliases), thread, 'first request sees the newly persisted mapping');
        assert.strictEqual(reads, 2);
        assert.strictEqual(new ThreadIdentities(home).lookup(client), thread);
        insert.run('client-thread-bindings-v1', JSON.stringify({ [client]: other }));
        assert.strictEqual(new ThreadIdentities(home).lookup(client), null, 'conflicting maps fail closed');
        db.exec("DELETE FROM settings WHERE key = 'client-thread-bindings-v1'");
        insert.run('client-thread-bindings-v1', JSON.stringify({ [client]: thread }));
      } finally { db.close(); }
      fs.mkdirSync(folder, { recursive: true });
      fs.writeFileSync(rollout, JSON.stringify({ type: 'session_meta', payload: { id: thread } }) + '\n');
      events('task_started', 'turn1', null, -4000);
      events('token_count', 'turn1', { total_token_usage: { output_tokens: 120 } }, -1000);
      await launch();
      const fresh = { threadId: '' };
      hooks.onDrain({ clientThreadId: draft }, fresh);
      assert.strictEqual(hooks.buildState(fresh).pending, false);
      assert.strictEqual(hooks.buildState(fresh).clientDraft, true);
      hooks.onDrain({ clientThreadId: draft, hasMessages: true }, fresh);
      assert.strictEqual(hooks.buildState(fresh).pending, true, 'draft metadata cannot override visible history');
      const state = tick();
      assert.strictEqual(state.threadId, thread);
      assert.ok(state.speed.running && state.speed.rate > 0 && state.speed.output === 120);
      assert.strictEqual(tick('cfg:b', other).pending, true);
      assert.strictEqual(await send(thread), 'A');
      assert.strictEqual(tick('cfg:b').pendingProviderId, 'cfg:b');
      assert.strictEqual(tick().activeThreads.find(t => t.id === thread).bindingProviderId, '__original__',
        'a queued provider does not replace the current one in the active list');
      assert.strictEqual(await send('local:' + client), 'A', 'retry during same turn');
      assert.strictEqual(tick('__original__').pendingProviderId, '', 'cancel pending switch');
      assert.strictEqual(tick('cfg:b').bindingProviderId, '__original__');
      app.emit('will-quit');
      await launch();
      assert.strictEqual(tick().pendingProviderId, 'cfg:b');
      const open = await request(thread, { 'x-hold': '1' });
      events('turn_aborted', 'turn1');
      assert.strictEqual(tick().bindingProviderId, '__original__', 'wait for old HTTP response to close');
      assert.strictEqual((await request(thread)).status, 503, 'no overlap across a turn boundary');
      hold.end();
      assert.strictEqual(await open.text(), 'A');
      assert.deepStrictEqual(await Promise.all([send(thread), send(other)]), ['B', 'A']);
      const count = seen.length;
      assert.strictEqual((await request(thread, {
        'x-codex-turn-metadata': JSON.stringify({ thread_id: thread, turn_id: 'turn1' }),
      })).status, 409, 'late retry from the retired turn is blocked');
      assert.strictEqual(seen.length, count);
      const now = new Date();
      const recent = path.join(home, 'sessions', String(now.getFullYear()), String(now.getMonth() + 1).padStart(2, '0'), String(now.getDate()).padStart(2, '0'));
      fs.mkdirSync(recent, { recursive: true });
      fs.writeFileSync(path.join(recent, 'rollout-test-' + child + '.jsonl'), JSON.stringify({
        type: 'session_meta', payload: { id: child, session_id: thread, parent_thread_id: thread, source: { subagent: { other: 'worker' } } },
      }) + '\n');
      assert.strictEqual(await send(child), 'B', 'child created after index inherits its parent, even on first request');
      assert.strictEqual(tick().pendingProviderId, '');
      assert.strictEqual(tick('__original__').bindingProviderId, '__original__', 'stopped switch is immediate');
      assert.strictEqual(await send(thread), 'A');
      assert.strictEqual(await send(child), 'A', 'previous child does not keep a stale provider');
      const guardian = '01a27eda-2345-7123-8123-123456789abc';
      fs.writeFileSync(path.join(recent, 'rollout-test-' + guardian + '.jsonl'), JSON.stringify({
        type: 'session_meta', payload: { id: guardian, session_id: thread, parent_thread_id: thread,
          source: { subagent: { other: 'guardian' } } },
      }) + '\n' + JSON.stringify({ type: 'event_msg', timestamp: new Date().toISOString(),
        payload: { type: 'task_started', turn_id: 'review' } }) + '\n');
      const stream = (id, turn_id, model, extra) => fetch(endpoint, {
        method: 'POST', body: JSON.stringify({ model, stream: true }), signal: AbortSignal.timeout(4000),
        headers: { 'content-type': 'application/json', 'x-usage': '1', ...extra,
          'x-codex-turn-metadata': JSON.stringify({ thread_id: id, turn_id }) },
      });
      const main = await stream(thread, 'turn-main', 'deepseek-flash', { 'x-hold': '1' });
      const mainResponse = hold;
      const extra = await stream(other, 'extra', 'background', { 'x-hold': '1' });
      const extraResponse = hold;
      const opening = tick();
      assert.deepStrictEqual(Array.from(opening.activeThreads, t => t.id), [thread],
        'an unconfirmed gateway-only request must not create a second conversation');
      assert.ok(Number.isFinite(opening.speed.firstTokenMs));
      const browsing = hooks.buildState({ threadId: thread, browse: { query: '', page: 0 } });
      assert.ok(!browsing.threadPage.items.some(t => t.id === other));
      const parallel = hooks.buildState({ threadId: other });
      assert.deepStrictEqual(new Set(parallel.activeThreads.map(t => t.id)), new Set([thread, other]),
        'a real second window can identify a conversation even before its rollout exists');
      assert.strictEqual(tick().activeThreads.length, 2);
      extraResponse.end();
      await extra.text();
      mainResponse.end();
      await main.text();
      const before = tick().speed;
      assert.ok(before.sampled && before.rate > 0);
      const review = await stream(guardian, 'review', 'review-model', { 'x-hold': '1' });
      const reviewing = tick();
      assert.strictEqual(reviewing.activeThreads.length, 0, 'neither the review nor its idle parent is generating');
      assert.strictEqual(reviewing.speed.model, 'deepseek-flash');
      assert.deepStrictEqual(reviewing.speed.trend, before.trend, 'review must not reset the main turn');
      hold.end();
      await review.text();
      assert.strictEqual(tick().speed.avg, before.avg, 'review must not contribute to the conversation average');
      events('task_started', 'turn2');
      assert.strictEqual(tick('cfg:b').pendingProviderId, 'cfg:b');
      events('task_complete', 'turn2');
      events('task_started', 'turn3');
      assert.strictEqual(await send(thread), 'B', 'next turn begins before UI poll');
      app.emit('will-quit');
      await launch();
      assert.strictEqual(tick().bindingProviderId, 'cfg:b');
      assert.strictEqual(await send(thread), 'B');
      const page = hooks.buildState({ threadId: other, browse: { query: '', page: 0 } }).threadPage;
      assert.strictEqual(page.items.find(t => t.id === thread).bindingProviderId, 'cfg:b');
      assert.strictEqual(page.items.find(t => t.id === other).bindingProviderId, '__original__');
      assert.strictEqual(hooks.buildState({ threadId: child }).speed.bindingProviderId, 'cfg:b',
        'ordinary subagents display the provider they inherit from the parent');
      assert.ok(!page.items.some(t => t.id === guardian));
      const saved = JSON.parse(fs.readFileSync(path.join(data, 'bindings.json'), 'utf8'));
      assert.deepStrictEqual(saved.threads, { [thread]: 'cfg:b', [other]: '__original__' });
      assert.deepStrictEqual(saved.pendingSwitches, {});
      for (const [tag, auth] of seen) assert.strictEqual(auth, 'Bearer key-' + tag);
    } finally {
      app?.emit('will-quit');
      for (const server of servers) { server.closeAllConnections(); server.close(); }
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  await test('runtime: preserve settings, pin legacy chats and load CC Switch only on demand', async () => {
    const home = tmpDir('watch');
    const config = path.join(home, 'config.toml');
    const original = '# user\nmodel_provider = "openai" # saved\nnotify = ["old"]\n' +
      '[model_providers.demo]\nbase_url = "https://example.test"\nexperimental_bearer_token = "demo"\n';
    const old = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    const visible = 'aaaaaaaa-bbbb-cccc-dddd-111111111111';
    const fresh = 'aaaaaaaa-bbbb-cccc-dddd-222222222222';
    const archive = 'aaaaaaaa-bbbb-cccc-dddd-333333333333';
    const app = new (require('events').EventEmitter)();
    app.whenReady = async () => {};
    const realRequire = require('module').createRequire(path.join(RT, 'plugin.js'));
    let hooks, notify, debounce, route, gatewayOptions, previews = 0;
    const proc = Object.assign(new (require('events').EventEmitter)(), { env: {}, pid: process.pid, versions: {} });
    const context = {
      __dirname: RT, module: { exports: {} }, process: proc, clearTimeout() {},
      setTimeout(fn) { debounce = fn; return {}; },
      require(name) {
        if (name === 'electron') return { app };
        if (name === 'fs') return { ...fs, watch(dir, cb) {
          notify = cb;
          return { on() { return this; }, close() {} };
        } };
        if (name === './gateway') return { createGateway(opts) {
          gatewayOptions = opts;
          route = opts.resolveRoute;
          return { start: async () => ({ ok: true, port: 49552 }), stop() {}, activeThreads: () => [] };
        } };
        if (name === './util') return { ...realRequire(name), DATA_DIR: home, codexHome: () => home, log() {} };
        if (name === './ui-inject') return { installUiHooks(options) {
          hooks = options;
          return { install() {}, stop() {} };
        } };
        if (name === './ccswitch') return { ...ccswitch, preview() {
          previews++;
          return { available: true, items: [{ name: 'test' }] };
        } };
        return realRequire(name);
      },
    };
    const tick = (threadId, actions = [], cc = {}) => {
      const entry = { threadId };
      hooks.onDrain({ actions, ...cc }, entry);
      return hooks.buildState(entry);
    };
    const changed = text => {
      fs.writeFileSync(config, text);
      notify('change', 'config.toml');
      debounce();
      return tick('').status;
    };
    try {
      require('vm').runInNewContext(fs.readFileSync(path.join(RT, 'plugin.js'), 'utf8'), context);
      const plugin = context.module.exports;
      const data = plugin.profileDataDir(home);
      for (const [folder, id] of [['sessions/2025/01/03', old], ['archived_sessions', archive]]) {
        fs.mkdirSync(path.join(home, folder), { recursive: true });
        fs.writeFileSync(path.join(home, folder, 'rollout-test-' + id + '.jsonl'), '');
      }
      const prior = overlay.applyOverlay(original, { port: 1234, token: 'old', mode: 'openai_auth' });
      fs.mkdirSync(data, { recursive: true });
      const backup = path.join(data, 'original-config.toml');
      const snapshot = path.join(data, 'overlay-state.json');
      fs.writeFileSync(backup, original);
      fs.writeFileSync(snapshot, JSON.stringify({
        existed: true, originalHash: sha256Hex(original), appliedHash: sha256Hex(prior),
      }));
      fs.writeFileSync(config, prior.replace('["old"]', '["start"]'));
      plugin.start();
      await new Promise(resolve => setImmediate(resolve));
      const status = tick('').status;
      assert.ok(status.overlayOk, status.overlayError);
      gatewayOptions.onRequestStart({ threadId: visible, turnId: 'turn-visible', providerId: '__original__',
        started: 1000, codexModel: 'gpt-6.3-astra', codexEffort: 'low',
        model: 'gpt-6.3-astra', reasoningEffort: 'high' });
      gatewayOptions.onRequestMetric({ threadId: visible, turnId: 'turn-visible', providerId: '__original__',
        started: 1000, ended: 3000, outputTokens: 50 });
      const actual = tick(visible).speed;
      assert.strictEqual(actual.model, 'gpt-6.3-astra');
      assert.strictEqual(actual.reasoningEffort, 'high');
      assert.strictEqual(actual.rate, 25);
      const initial = fs.readFileSync(config, 'utf8');
      assert.match(initial, /:49552\//);
      const edited = initial.replace('["start"]', '["new"]');
      assert.strictEqual(changed(edited).overlayError, '');
      assert.strictEqual(fs.readFileSync(backup, 'utf8'), original.replace('old', 'new'));
      assert.strictEqual(JSON.parse(fs.readFileSync(snapshot)).appliedHash, sha256Hex(edited));
      const conflict = edited.replace(':49552/', ':7777/');
      assert.strictEqual(changed(conflict).overlayOk, false);
      assert.strictEqual(fs.readFileSync(config, 'utf8'), conflict);
      assert.strictEqual(JSON.parse(fs.readFileSync(snapshot)).appliedHash, sha256Hex(edited));
      assert.strictEqual(changed(edited).overlayError, '');

      tick(visible);
      tick('', [{ type: 'setDefaultProvider', providerId: 'cfg:demo' }]);
      assert.strictEqual(tick(visible).speed.model, 'gpt-6.3-astra', 'profile survives a later default-provider change');
      assert.strictEqual(tick(visible).speed.reasoningEffort, 'high');
      for (const id of [old, visible, archive]) {
        assert.strictEqual(tick(id).bindingProviderId, '__original__');
        assert.strictEqual(route({ session_id: id }).providerId, '__original__');
      }
      assert.strictEqual(route({ session_id: fresh }).providerId, 'cfg:demo');
      assert.strictEqual(tick(fresh, [{ type: 'bindThread', threadId: fresh, providerId: '__original__' }]).defaultProviderId, 'cfg:demo');
      assert.strictEqual(route({ session_id: fresh }).providerId, '__original__');
      assert.strictEqual(previews, 0);
      const first = tick('', [], { ccOpen: true });
      assert.strictEqual(first.ccSwitch.items[0].name, 'test');
      assert.strictEqual(tick('', [], { ccOpen: true, ccRevision: first.ccRevision }).ccSwitch, undefined);
      assert.strictEqual(tick('').ccSwitch, undefined);
      assert.strictEqual(previews, 1);
      assert.strictEqual(changed(edited.replace('["new"]', '["updated"]')).overlayOk, true);
      assert.strictEqual(tick('', [], { ccOpen: true, ccRevision: first.ccRevision }).ccSwitch, undefined);
      assert.strictEqual(previews, 1, 'unrelated config edits must not query CC Switch');
      tick('', [{ type: 'ccSwitchPreview' }], { ccOpen: true });
      assert.strictEqual(previews, 2);

      // CC Switch can switch to direct mode by changing the top-level provider
      // while the plugin's managed section is still in config.toml. The watcher
      // keeps that provider as user configuration and re-overlays the gateway.
      const switched = fs.readFileSync(config, 'utf8')
        .replace('model_provider = "codex_plugin"', 'model_provider = "openai"')
        .replace('["updated"]', '["final"]');
      assert.strictEqual(changed(switched).overlayOk, true);
      assert.match(fs.readFileSync(config, 'utf8'), /model_provider = "codex_plugin"/);
      assert.strictEqual((fs.readFileSync(config, 'utf8').match(/codex-plugin managed section >>>/g) || []).length, 1);
      assert.match(fs.readFileSync(backup, 'utf8'), /model_provider = "openai"/);
      assert.match(fs.readFileSync(backup, 'utf8'), /\["final"\]/);
      app.emit('will-quit');
      const restored = fs.readFileSync(config, 'utf8');
      assert.match(restored, /model_provider = "openai"/);
      assert.match(restored, /\["final"\]/);
      assert.ok(!restored.includes('codex-plugin managed section'));
    } finally {
      app.emit('will-quit');
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  await test('ui: only the desktop app window receives plugin state', async () => {
    const { installUiHooks } = require('../inject/ui-inject');
    const EventEmitter = require('node:events');
    const app = new EventEmitter(), calls = [];
    const hooks = installUiHooks({ app, log() {}, getUiScript: () => 'demo', buildState: () => ({}), onDrain() {} });
    hooks.install();
    try {
      for (const [id, url] of ['https://example.com', 'app://fs/file', 'app://-/index.html'].entries()) {
        const wc = Object.assign(new EventEmitter(), {
          id, getType: () => 'window', getURL: () => url, isDestroyed: () => false,
          executeJavaScript: async () => { calls.push(url); },
        });
        app.emit('web-contents-created', null, wc);
        wc.emit('dom-ready');
      }
      assert.deepStrictEqual(calls, ['app://-/index.html']);
    } finally { hooks.stop(); }
  });

  await test('ui: inject once per load, skip identical idle pushes and acknowledge actions', async () => {
    const { installUiHooks } = require('../inject/ui-inject');
    const EventEmitter = require('node:events');
    const app = new EventEmitter();
    let tick, scripts = 0, applies = 0;
    const drained = { threadId: '', actions: [] };
    const wc = Object.assign(new EventEmitter(), {
      id: 1, getType: () => 'window', getURL: () => 'app://-/index.html', isDestroyed: () => false,
      async executeJavaScript(source) {
        if (source === 'demo') scripts++;
        else if (source.includes('__codexPluginDrain')) return drained;
        else if (source.includes('__codexPluginApply')) applies++;
      },
    });
    const hooks = installUiHooks({ app, log() {}, getUiScript: () => 'demo', onDrain() {}, buildState: () => ({ v: 2 }) });
    const original = global.setInterval;
    try {
      global.setInterval = fn => { tick = fn; return {}; };
      hooks.install();
    } finally { global.setInterval = original; }
    try {
      app.emit('web-contents-created', null, wc);
      wc.emit('dom-ready');
      wc.emit('did-finish-load');
      for (let i = 0; i < 5; i++) await tick();
      assert.strictEqual(scripts, 1);
      assert.strictEqual(applies, 1);
      drained.actions = [{ type: 'setPrefs' }];
      await tick();
      assert.strictEqual(applies, 2);
      drained.actions = [];
      wc.emit('dom-ready');
      await tick();
      assert.strictEqual(scripts, 2);
      assert.strictEqual(applies, 3);
    } finally { hooks.stop(); }
  });

  await test('store: protect credentials in headers and prevent edits while busy', () => {
    const dir = tmpDir('busy');
    try {
      let busy = false;
      const store = new ProviderStore({ dataDir: dir, isBusy: () => busy });
      const p = store.addProvider({ name: 'test', baseUrl: 'https://example.test', apiKey: 'hidden-secret',
        headers: { 'x-api-key': 'hidden-header' }, query: { key: 'hidden-query' } });
      assert.doesNotMatch(fs.readFileSync(store.providersFile, 'utf8'), /hidden-|b64:/);
      const restored = new ProviderStore({ dataDir: dir });
      assert.deepStrictEqual(restored.getProvider(p.id).headers, p.headers);
      assert.deepStrictEqual(restored.getProvider(p.id).query, p.query);
      busy = true;
      assert.throws(() => store.deleteProvider(p.id), /正在使用/);
      assert.throws(() => store.updateProvider(p.id, { apiKey: 'changed' }), /正在使用/);
      assert.strictEqual(store.getProvider(p.id).key, 'hidden-secret');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  await test('monitor: publish a credential-free, self-contained snapshot atomically', () => {
    const dir = tmpDir('monitor');
    try {
      const file = path.join(dir, 'monitor-snapshot.json');
      const row = monitor.publicThread('thread-1', {
        running: true, rate: 7.5, avg: 6.9, trend: [4, 7.5], contextWindow: 200000,
        contextLeft: 11000, cacheHit: 0.942, cacheLast: false, output: 1492,
        totalTokens: 7110000, totalMs: 2840000, model: 'deepseek-chat', reasoningEffort: 'max',
        bindingProviderId: 'p1', apiKey: 'must-not-leak',
      }, 'A long conversation', 'Private provider', {
        firstTokenMs: 2340, firstTokenTrend: [2100, 2340],
      });
      assert.strictEqual(row.contextWindow, 200000);
      assert.strictEqual(row.firstTokenMs, 2340);
      assert.strictEqual(Object.prototype.hasOwnProperty.call(row, 'apiKey'), false);

      const first = monitor.snapshot({ now: 1000, rows: [row], codexHome: 'C:\\conversations' });
      assert.strictEqual(first.runningCount, 1);
      assert.strictEqual(first.totalRate, 7.5);
      const publisher = monitor.createPublisher({ file, capture: () => ({ ...first, updatedAt: 1000 }) });
      publisher.publish();
      const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
      assert.strictEqual(saved.rows[0].id, 'thread-1');
      assert.strictEqual(saved.rows[0].cacheHit, 0.942);
      assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /must-not-leak|apiKey/);
      const idle = monitor.createPublisher({ file, capture: () => ({ ...first, rows: [], totalRate: 3 }) });
      const kept = idle.publish();
      assert.strictEqual(kept.rows.length, 1);
      assert.strictEqual(kept.rows[0].running, false);
      assert.strictEqual(kept.totalRate, 0);
      publisher.stop();
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  await test('hud: shared renderer covers draft, current, progress settings and scopes', () => {
    const hud = require(path.join(RT, 'hud.js'));
    const providers = [
      { id: 'p1', name: 'Provider One', followCodex: false, model: 'override-model', reasoningEffort: 'max' },
      { id: 'p2', name: 'Provider Two', followCodex: true, model: '', reasoningEffort: '' },
    ];
    const currentRow = {
      id: 'thread-1', title: 'Current thread', running: true, sampled: true, provisional: false,
      rate: 12.5, avg: 10, trend: [9, 12.5], output: 120, totalTokens: 1000, totalMs: 10000,
      contextWindow: 200000, contextLeft: 60000, cacheHit: 0.9, cacheLast: false,
      model: 'actual-model', reasoningEffort: 'high', bindingProviderId: 'p1',
      firstTokenMs: 1500, firstTokenTrend: [1400, 1500], completedAt: null,
    };
    const activeRow = {
      ...currentRow, id: 'thread-2', title: 'Active thread', rate: 7, output: 80,
      contextLeft: 10000, firstTokenMs: 800, firstTokenTrend: [800, 900],
    };
    const draft = {
      v: 2, pending: false, threadId: '', threadTitle: '', clientThreadId: '', clientDraft: true,
      bindingProviderId: '', defaultProviderId: 'p1', providers,
      codexDefaults: { model: 'default-model', reasoningEffort: 'medium' },
      speed: null, activeThreads: [activeRow], recentThreads: [], prefs: { recentVisible: true, recentCount: 2 },
    };
    const draftHtml = hud.renderHud(draft, { folded: false, scope: 'hud' });
    assert.match(draftHtml, /class="cp-draft-profile"/);
    assert.match(draftHtml, /模型 override-model · 思考 max/);
    assert.match(draftHtml, /data-id="thread-2"/);
    assert.doesNotMatch(draftHtml, /aria-current="true"/);
    assert.deepStrictEqual(hud.currentProfile(draft), { model: 'override-model', reasoningEffort: 'max' });
    assert.deepStrictEqual(hud.currentProfile({ ...draft, currentProfile: { model: 'stored', reasoningEffort: 'low' } }),
      { model: 'stored', reasoningEffort: 'low' });

    const current = {
      ...draft, threadId: 'thread-1', threadTitle: 'Thread title', clientDraft: false,
      bindingProviderId: 'p1', codexDefaults: { model: 'fallback', reasoningEffort: 'medium' },
      speed: { ...currentRow, avg: 10, rate: 12.5, running: true },
      activeThreads: [activeRow],
    };
    const currentHtml = hud.renderHud(current, {
      folded: false, scope: 'hud', threadTitle: 'Window title',
      currentProfile: { model: 'actual-model', reasoningEffort: 'high' },
    });
    assert.match(currentHtml, /Thread title|Window title/);
    assert.match(currentHtml, /data-id="thread-1"[^>]*aria-current="true"/);
    assert.match(currentHtml, /模型 actual-model · 思考 high/);
    assert.doesNotMatch(currentHtml, /cp-context-progress/);

    const progress = { showProgressBars: true, progressOpacity: 0.5, progressHeight: 8 };
    const withProgress = hud.renderHud(current, { folded: false, scope: 'hud', progress });
    assert.strictEqual((withProgress.match(/class="cp-context-progress"/g) || []).length, 2);
    assert.match(withProgress, /style="height:8px;opacity:0\.5;color:var\(--cp-ok\)"[^>]*><i style="width:70%"/);
    assert.match(withProgress, /style="height:8px;opacity:0\.5;color:var\(--cp-danger\)"[^>]*><i style="width:95%"/);
    assert.doesNotMatch(hud.renderHud(current, { folded: false, scope: 'panel', progress }), /cp-context-progress/);
    assert.doesNotMatch(hud.renderHud(current, { folded: false, scope: 'browse', progress }), /cp-context-progress/);
    assert.strictEqual(hud.progressHtml({ ...currentRow, contextLeft: undefined }, progress), '');

    assert.deepStrictEqual(hud.clampProgress({ progressOpacity: -5, progressHeight: 99 }), { opacity: 0.1, height: 14 });
    assert.deepStrictEqual(hud.clampProgress({ progressOpacity: 0, progressHeight: 0 }), { opacity: 0.1, height: 2 });
    assert.deepStrictEqual(hud.clampProgress({ progressOpacity: 2, progressHeight: 1 }), { opacity: 1, height: 2 });
    assert.deepStrictEqual(hud.clampProgress({}), { opacity: 0.36, height: 4 });
    assert.match(hud.progressHtml(currentRow, { showProgressBars: true, progressOpacity: 99, progressHeight: 99 }),
      /height:14px;opacity:1;/);
    assert.match(hud.deepseekMappingHtml({
      ...draft, deepseekActive: true, deepseekEffort: 'auto',
      codexDefaults: { model: 'gpt-6.2-sol', reasoningEffort: '' },
    }, {}), /默认 → low/, 'model defaults map before any explicit Codex effort is chosen');
  });

  await test('monitor: shared preferences keep placement and normalize legacy fields', () => {
    const dir = tmpDir('monitor-prefs');
    try {
      const file = path.join(dir, 'monitor-ui.json');
      fs.writeFileSync(file, JSON.stringify({
        ShowProgressBars: true, ProgressOpacity: 0.48, ProgressHeight: 6,
        Expanded: false, Left: 1376, Top: 24,
      }));
      assert.deepStrictEqual(monitor.readUiPrefs(file), {
        showProgressBars: true, progressOpacity: 0.48, progressHeight: 6, expanded: false,
      });
      const first = monitor.writeUiPrefs(file, { progressOpacity: 9, progressHeight: 1 });
      assert.deepStrictEqual(first, {
        showProgressBars: true, progressOpacity: 1, progressHeight: 2, expanded: false,
      });
      const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
      assert.strictEqual(saved.left, undefined);
      assert.strictEqual(saved.Left, 1376);
      assert.strictEqual(saved.Top, 24);
      assert.strictEqual(saved.ShowProgressBars, undefined);
      assert.strictEqual(saved.showProgressBars, true);
      assert.strictEqual(saved.progressOpacity, 1);
      assert.strictEqual(saved.progressHeight, 2);
      const second = monitor.writeUiPrefs(file, { showProgressBars: false, expanded: true });
      assert.deepStrictEqual(second, {
        showProgressBars: false, progressOpacity: 1, progressHeight: 2, expanded: true,
      });
      assert.deepStrictEqual(monitor.normalizePreferences(null), {
        showProgressBars: false, progressOpacity: 0.36, progressHeight: 4, expanded: true,
      });
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  await test('monitor: active ownership requires fresh external control and a live PID', () => {
    const dir = tmpDir('monitor-control');
    const file = path.join(dir, 'monitor-control.json');
    const originalKill = process.kill;
    try {
      const now = 50000;
      monitor.writeControl(file, { display: 'external', pid: process.pid }, now);
      assert.strictEqual(monitor.externalActive(file, now), true);
      assert.strictEqual(monitor.externalActive(file, now + 8000), true);
      assert.strictEqual(monitor.externalActive(file, now + 8001), false);
      monitor.writeControl(file, { display: 'codex', pid: process.pid }, now);
      assert.strictEqual(monitor.externalActive(file, now), false);
      monitor.writeControl(file, { display: 'external', pid: 0 }, now);
      assert.strictEqual(monitor.externalActive(file, now), false);
      fs.writeFileSync(file, JSON.stringify({ version: 2, display: 'external', pid: process.pid, updatedAt: now }));
      assert.strictEqual(monitor.externalActive(file, now), false);
      monitor.writeControl(file, { display: 'external', pid: process.pid }, now);
      process.kill = () => { const error = new Error('missing'); error.code = 'ESRCH'; throw error; };
      assert.strictEqual(monitor.externalActive(file, now), false);
      process.kill = originalKill;
      monitor.writeControl(file, { display: 'external', pid: process.pid }, now);
      process.kill = () => { const error = new Error('denied'); error.code = 'EPERM'; throw error; };
      assert.strictEqual(monitor.externalActive(file, now), false);
      assert.strictEqual(monitor.externalActive(path.join(dir, 'missing.json'), now), false);
    } finally {
      process.kill = originalKill;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  await test('monitor: scoped threads keep binding ids and snapshot preserves HUD state', () => {
    const dir = tmpDir('monitor-scope');
    try {
      const row = monitor.publicThread('thread-1', {
        running: true, rate: 7.5, avg: 6.9, trend: Array.from({ length: 60 }, (_, i) => i),
        contextWindow: 200000, contextLeft: 11000, cacheHit: 0.942, cacheLast: false,
        output: 1492, totalTokens: 7110000, totalMs: 2840000, model: 'm'.repeat(260),
        reasoningEffort: 'max', bindingProviderId: 'p1', apiKey: 'secret', headers: { authorization: 'secret' },
      }, 'T'.repeat(220), 'P'.repeat(100), {
        firstTokenMs: 2340, firstTokenTrend: [...Array.from({ length: 40 }, (_, i) => i), -1, 'bad'],
      });
      assert.strictEqual(row.bindingProviderId, 'p1');
      assert.strictEqual(row.providerId, 'p1');
      assert.strictEqual(row.title.length, 160);
      assert.strictEqual(row.provider.length, 80);
      assert.strictEqual(row.model.length, 200);
      assert.strictEqual(row.trend.length, 48);
      assert.ok(row.firstTokenTrend.length > 0 && row.firstTokenTrend.length <= 32);
      assert.ok(row.firstTokenTrend.every((value) => Number.isFinite(value) && value >= 0));
      assert.strictEqual(Object.prototype.hasOwnProperty.call(row, 'apiKey'), false);
      assert.strictEqual(Object.prototype.hasOwnProperty.call(row, 'headers'), false);
      const hud = { v: 2, threadId: 'thread-1', clientDraft: false, currentProfile: { model: 'm', reasoningEffort: 'max' } };
      const snap = monitor.snapshot({ now: 123, rows: [row], currentThreadId: 'thread-1', hud });
      assert.deepStrictEqual(snap.hud, hud);
      assert.strictEqual(monitor.snapshot({ now: 123, rows: [], hud: [] }).hud, undefined);
      assert.strictEqual(monitor.snapshot({ now: 123, rows: [], hud: null }).hud, undefined);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  await test('plugin: publishes draft/current HUD and enforces external ownership', async () => {
    const dir = tmpDir('plugin-monitor');
    const home = path.join(dir, 'home');
    const data = path.join(dir, 'data');
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(data, { recursive: true });
    const thread = '11111111-1111-1111-1111-111111111111';
    fs.writeFileSync(path.join(home, 'config.toml'),
      'model = "gpt-fallback"\nmodel_reasoning_effort = "medium"\nmodel_provider = "openai"\n');
    const EventEmitter = require('node:events');
    const vm = require('node:vm');
    const realRequire = require('module').createRequire(path.join(RT, 'plugin.js'));
    const realMonitor = realRequire('./monitor');
    const source = fs.readFileSync(path.join(RT, 'plugin.js'), 'utf8');
    const currentStats = {
      running: true, sampled: true, provisional: false, rate: 25, avg: 20, trend: [18, 25],
      output: 500, totalTokens: 2000, totalMs: 12000, contextWindow: 200000, contextLeft: 100000,
      cacheHit: 0.85, cacheLast: false, model: 'gpt-atomic', reasoningEffort: 'high',
      firstTokenMs: 1800, firstTokenTrend: [1700, 1800], completedAt: null, ownerId: thread,
    };
    let release;
    const listening = new Promise(resolve => { release = resolve; });
    let options = null;
    let capture = null;
    const app = new EventEmitter();
    app.whenReady = () => Promise.resolve();
    app.getVersion = () => '9.9.9';
    app.getPath = () => home;
    const proc = Object.assign(new EventEmitter(), {
      pid: process.pid, env: {}, versions: { electron: 'test', chrome: 'test' },
    });
    const context = {
      __dirname: RT, module: { exports: {} }, process: proc,
      clearTimeout, setTimeout, setInterval, clearInterval, console, Buffer, URL,
      require(name) {
        if (name === 'electron') return { app, safeStorage: null };
        if (name === './gateway') return {
          createGateway: () => ({ start: () => listening, stop: async () => {}, activeThreads: () => [] }),
        };
        if (name === './util') return { ...realRequire(name), DATA_DIR: data, codexHome: () => home, log() {} };
        if (name === './speed') return { SpeedMeter: class {
          constructor() {
            this.historyFiles = new Map(); this.requestMeters = new Map(); this.guardianThreads = new Set();
          }
          snapshot(now, selected) { return selected === thread ? { [thread]: { ...currentStats } } : {}; }
          watch() {} start() {} stop() {} refresh() { return null; }
          ownerOf(id) { return id; } recentCompleted() { return []; } indexThreads() { return []; }
        } };
        if (name === './thread-history') return { ThreadHistory: class {
          constructor() { this.names = new Map(); }
          refreshNames() {}
          page() { return { query: '', page: 0, pages: 1, total: 0, items: [] }; }
          summary() { return currentStats; }
        } };
        if (name === './ui-inject') return {
          installUiHooks(value) {
            options = value;
            options.attached = new Map();
            return { attached: options.attached, install() {}, stop() {} };
          },
        };
        if (name === './monitor') return { ...realMonitor,
          createPublisher(value) {
            capture = value.capture;
            return { start() {}, stop() {}, publish() { return value.capture(); } };
          },
        };
        return realRequire(name);
      },
    };
    try {
      vm.runInNewContext(source, context);
      context.module.exports.start();
      await new Promise(resolve => setImmediate(resolve));
      release({ ok: true, port: 12345 });
      for (let i = 0; i < 12; i++) await new Promise(resolve => setImmediate(resolve));
      assert.ok(options && capture);
      let minimized = false;
      const entry = { id: 7, threadId: '', pending: false, clientThreadId: '', clientDraft: true,
        wc: { getURL: () => 'app://-/index.html',
          getOwnerBrowserWindow: () => ({ isVisible: () => true, isMinimized: () => minimized }) } };
      options.attached.set(entry.id, entry);
      const drain = (over = {}) => options.onDrain({
        threadId: entry.threadId, clientThreadId: '', hasMessages: false, browse: null,
        ccOpen: false, ccRevision: 0, remote: false, actions: [], ...over,
      }, entry);
      drain();
      let state = options.buildState(entry);
      assert.strictEqual(state.status.ready, true);
      assert.strictEqual(state.status.overlayOk, true);
      assert.strictEqual(state.monitor.external, false);
      let snap = capture();
      assert.strictEqual(snap.hud.threadId, '');
      assert.strictEqual(snap.hud.clientDraft, true);
      assert.strictEqual(snap.hud.currentProfile.model, 'gpt-fallback');
      assert.strictEqual(snap.hud.currentProfile.reasoningEffort, 'medium');
      assert.strictEqual(snap.rows.length, 0);
      for (const hideDesktopWhenOpen of [false, true]) {
        for (const showHudWhenOpen of [false, true]) {
          drain({ actions: [{ type: 'setPrefs', prefs: { hudVisible: false, hideDesktopWhenOpen, showHudWhenOpen } }] });
          for (minimized of [false, true, false]) {
            const view = options.buildState(entry);
            assert.strictEqual(view.prefs.hudVisible, false);
            assert.strictEqual(view.monitor.autoShowHud, showHudWhenOpen && !minimized);
            assert.strictEqual(capture().hud.hideDesktop, hideDesktopWhenOpen && !minimized);
          }
        }
      }

      entry.threadId = thread;
      drain({ threadId: thread, hasMessages: true });
      state = options.buildState(entry);
      assert.strictEqual(state.threadId, thread);
      assert.strictEqual(state.speed.rate, 25);
      snap = capture();
      assert.strictEqual(snap.hud.threadId, thread);
      assert.strictEqual(snap.hud.speed.rate, 25);
      assert.strictEqual(snap.rows[0].id, thread);
      assert.strictEqual(snap.rows[0].bindingProviderId, '');
      assert.strictEqual(snap.hud.currentProfile.model, 'gpt-fallback');
      assert.strictEqual(snap.hud.currentProfile.reasoningEffort, 'medium');
      drain({ theme: 'dark', picker: { model: '6.3 Astra', reasoningEffort: 'Extra High', rawModel: 'gpt-6.3-astra', rawEffort: 'xhigh' } });
      options.buildState(entry);
      snap = capture();
      assert.strictEqual(snap.hud.theme, 'dark');
      assert.strictEqual(snap.hud.displayProfile.model, '6.3 Astra');
      assert.strictEqual(snap.hud.displayProfile.reasoningEffort, 'Extra High');
      assert.doesNotMatch(JSON.stringify(snap), /apiKey|authorization|secret/i);

      drain({ threadId: thread, actions: [{
        type: 'setMonitorPrefs',
        prefs: { showProgressBars: true, progressOpacity: 0.48, progressHeight: 6 },
      }] });
      const prefsFile = path.join(data, 'monitor-ui.json');
      assert.deepStrictEqual(JSON.parse(fs.readFileSync(prefsFile, 'utf8')), {
        showProgressBars: true, progressOpacity: 0.48, progressHeight: 6, expanded: true,
      });
      const control = path.join(data, 'monitor-control.json');
      realMonitor.writeControl(control, { display: 'external', pid: process.pid }, Date.now());
      state = options.buildState(entry);
      assert.strictEqual(state.monitor.external, true);
      assert.strictEqual(state.monitor.prefs.showProgressBars, true);
      realMonitor.writeControl(control, { display: 'codex', pid: process.pid }, Date.now());
      assert.strictEqual(options.buildState(entry).monitor.external, false);
    } finally {
      app.emit('will-quit');
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });


  await test('reasoning/gateway: fallback mapping, effective model and dormant DeepSeek model isolation', async () => {
    const choose = reasoningPolicy.chooseDeepSeekEffort;
    assert.strictEqual(choose({ fallback: 'minimal' }), 'low');
    assert.strictEqual(choose({ fallback: 'medium' }), 'high');
    assert.strictEqual(choose({ fallback: 'xhigh' }), 'high');
    assert.strictEqual(choose({ fallback: 'ultra' }), 'max');
    assert.strictEqual(choose({ fallback: 'persistent' }), 'high');
    assert.strictEqual(choose({ model: 'gpt-6.3-astra' }), 'high');
    assert.strictEqual(choose({}), 'high');

    const received = [];
    const starts = [];
    const upstream = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => body += c);
      req.on('end', () => {
        received.push({ headers: req.headers, body });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"output":[]}');
      });
    });
    await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
    const baseUrl = `http://127.0.0.1:${upstream.address().port}`;
    const threadId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    const gw = createGateway({
      port: 0, token: 'tok',
      resolveRoute: (headers) => ({
        threadId, turnId: 'turn', providerId: headers['x-mode'] === 'override' ? 'override' : 'dormant',
        provider: headers['x-mode'] === 'override'
          ? { name: 'DeepSeek Override', kind: 'forward', baseUrl, followCodex: false,
              model: 'gpt-6.3-astra', reasoningEffort: '' }
          : { name: 'Relay', kind: 'forward', baseUrl, followCodex: true,
              model: 'deepseek-flash', reasoningEffort: 'max' },
      }),
      onRequestStart: (info) => starts.push(info),
    });
    try {
      const { port } = await gw.start();
      const call = (mode, body) => new Promise((resolve, reject) => {
        const payload = JSON.stringify(body);
        const req = http.request({ host: '127.0.0.1', port, path: '/tok/responses', method: 'POST', headers: {
          'content-type': 'application/json', 'content-length': Buffer.byteLength(payload), 'x-mode': mode,
        } }, (res) => { res.resume(); res.on('end', resolve); });
        req.on('error', reject); req.end(payload);
      });
      const dormant = { model: 'gpt-6.3-astra', input: 'hi', reasoning: { effort: 'low' } };
      await call('dormant', dormant);
      assert.strictEqual(received[0].body, JSON.stringify(dormant), 'follow mode forwards unchanged despite saved model');
      assert.notStrictEqual(received[0].headers['accept-encoding'], 'identity');
      assert.strictEqual(starts[0].deepseek, false, 'dormant model override must not enable DeepSeek repair');
      assert.strictEqual(starts[0].model, 'gpt-6.3-astra');

      await call('override', { model: 'gpt-6.2-sol', input: 'hi' });
      const overridden = JSON.parse(received[1].body);
      assert.strictEqual(overridden.model, 'gpt-6.3-astra');
      assert.strictEqual(overridden.reasoning.effort, 'high', 'default effort follows the effective provider model');
    } finally {
      await gw.stop();
      await new Promise((r) => upstream.close(r));
    }
  });

  await test('speed: fallback totals, rollback, aborted turns, cancellation and bounded maps', () => {
    const t0 = Date.parse('2026-12-16T10:00:00Z');
    const ev = (m, type, extra, ms) => m.accept({
      timestamp: new Date(t0 + ms).toISOString(), type: 'event_msg',
      payload: Object.assign({ type, turn_id: 't' }, extra || {}),
    });

    const repeated = new TurnMeter('t1');
    ev(repeated, 'task_started', {}, 0);
    ev(repeated, 'token_count', { info: { total_token_usage: { output_tokens: 100 } } }, 1000);
    ev(repeated, 'token_count', { info: { last_token_usage: { output_tokens: 40 } } }, 2000);
    ev(repeated, 'token_count', { info: { total_token_usage: { output_tokens: 140 } } }, 3000);
    assert.strictEqual(repeated.output, 140, 'cumulative return replaces the provisional last-only delta');
    ev(repeated, 'token_count', { info: { total_token_usage: { output_tokens: 50 } } }, 4000);
    assert.strictEqual(repeated.output, 190, 'shrinking cumulative starts a new segment without losing its delta');
    ev(repeated, 'token_count', { info: { total_token_usage: { output_tokens: 70 } } }, 5000);
    assert.strictEqual(repeated.output, 210);

    const totals = new TurnMeter('t2');
    ev(totals, 'task_started', {}, 0);
    ev(totals, 'token_count', { info: { last_token_usage: { input_tokens: 200, output_tokens: 10, total_tokens: 210 } } }, 1000);
    ev(totals, 'token_count', { info: { last_token_usage: { input_tokens: 200, output_tokens: 20, total_tokens: 220 } } }, 2000);
    assert.strictEqual(totals.counters(t0 + 2000).totalTokens, 30, 'last-only fallback avoids repeating shared input');
    ev(totals, 'token_count', { info: { total_token_usage: { input_tokens: 400, output_tokens: 50, total_tokens: 450 } } }, 3000);
    assert.strictEqual(totals.counters(t0 + 3000).totalTokens, 450, 'cumulative total reconciles prior fallback samples');

    const rollback = new TurnMeter('t3');
    ev(rollback, 'task_started', {}, 0);
    ev(rollback, 'token_count', { info: { total_token_usage: { output_tokens: 100 } } }, 5000);
    ev(rollback, 'token_count', { info: { total_token_usage: { output_tokens: 150 } } }, 1000);
    assert.strictEqual(rollback.output, 150, 'tokens from a clock-rollback record are still counted');
    assert.strictEqual(rollback.lastEvent, t0 + 5000);
    ev(rollback, 'token_count', { info: { total_token_usage: { output_tokens: 200 } } }, 6000);
    assert.strictEqual(rollback.output, 200);
    assert.ok(Number.isFinite(rollback.rate(t0 + 6000)) && rollback.rate(t0 + 6000) >= 0);

    const average = new TurnMeter('t4');
    ev(average, 'task_started', { turn_id: 'a' }, 0);
    ev(average, 'token_count', { turn_id: 'a', info: { total_token_usage: { output_tokens: 50 } } }, 1000);
    ev(average, 'task_complete', { turn_id: 'a' }, 5000);
    ev(average, 'task_started', { turn_id: 'b' }, 10000);
    ev(average, 'turn_aborted', { turn_id: 'b' }, 15000);
    assert.strictEqual(average.average(t0 + 20000), 10, 'zero-output aborted turns do not lower the average');

    const threadId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    const speed = new SpeedMeter('');
    speed.noteRequest({ threadId, turnId: 'a', requestId: 1, started: 1000 });
    speed.noteFirstToken({ threadId, requestId: 1, firstTokenMs: 300 });
    speed.acceptRequest({ threadId, turnId: 'a', requestId: 1, started: 1000, ended: 2000, outputTokens: 10 });
    speed.noteRequest({ threadId, turnId: 'b', requestId: 2, started: 2000 });
    speed.noteFirstToken({ threadId, requestId: 2, firstTokenMs: 500 });
    assert.strictEqual(speed.noteRequestProgress({ threadId, turnId: 'b', requestId: 2, started: 2000, ended: 2200, tokens: 5 }), true);
    assert.strictEqual(speed.snapshot(2200, threadId)[threadId].provisional, true);
    assert.strictEqual(speed.noteRequestProgress({ threadId, requestId: 2, cancelled: true }), true);
    const cancelled = speed.snapshot(2200, threadId)[threadId];
    assert.strictEqual(cancelled.provisional, false, 'cancelled request provisional speed is removed');
    assert.strictEqual(cancelled.firstTokenMs, 300, 'cancelled request first-token sample is removed');
    assert.deepStrictEqual(cancelled.firstTokenTrend, [300]);
    assert.strictEqual(speed.requestMeters.get(threadId).awaitingFirstToken, false);

    for (let i = 0; i < 300; i++) {
      const id = '00000000-0000-4000-8000-' + i.toString(16).padStart(12, '0');
      speed.noteRequest({ threadId: id, turnId: 'x', requestId: i + 1, started: Date.now() });
    }
    assert.ok(speed.requestMeters.size <= 256, 'request meters stay bounded');
    assert.ok(speed.requestMeters.size > 0);
    for (let i = 0; i < 1100; i++) {
      const id = '11111111-0000-4000-8000-' + i.toString(16).padStart(12, '0');
      speed.acceptLine({}, JSON.stringify({ type: 'session_meta', payload: { id, thread_source: 'guardian_review' } }));
    }
    assert.ok(speed.guardianThreads.size <= 1024, 'guardian thread set stays bounded');

    const dir = tmpDir('owner-nested');
    try {
      const nested = new SpeedMeter(dir);
      const folder = nested._folders(Date.now())[0];
      fs.mkdirSync(folder, { recursive: true });
      const top = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
      const mid = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
      const child = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
      const writeRollout = (id, meta) => fs.writeFileSync(
        path.join(folder, 'rollout-test-' + id + '.jsonl'), JSON.stringify({ type: 'session_meta', payload: meta }) + '\n');
      writeRollout(top, { id: top });
      writeRollout(mid, { id: mid, parent_thread_id: top, source: { subagent: { other: 'worker' } } });
      writeRollout(child, { id: child, parent_thread_id: mid, source: { subagent: { other: 'worker' } } });
      assert.strictEqual(nested.ownerOf(child), top, 'nested and legacy parent-only subtasks inherit the root owner');
      assert.strictEqual(nested.snapshot(Date.now(), child)[child].ownerId, top);
      nested.stop();
      assert.strictEqual(nested.requestMeters.size, 0);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  await test('monitor/thread-history: locked preferences, async publisher and chunked index reads', async () => {
    const { ThreadHistory } = require('../inject/thread-history');
    const dir = tmpDir('monitor-prefs-lock');
    try {
      const file = path.join(dir, 'monitor-ui.json');
      fs.writeFileSync(file, JSON.stringify({ left: 123, top: 45, showProgressBars: false, custom: 'keep' }));
      monitor.writeUiPrefs(file, { progressOpacity: 0.8 });
      const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
      assert.strictEqual(saved.left, 123);
      assert.strictEqual(saved.top, 45);
      assert.strictEqual(saved.custom, 'keep');
      assert.strictEqual(saved.progressOpacity, 0.8);
      assert.strictEqual(fs.existsSync(file + '.lock'), false);
      assert.ok(!fs.readdirSync(dir).some((name) => name.includes('.tmp-')));

      fs.writeFileSync(file, '{');
      assert.throws(() => monitor.writeUiPrefs(file, { progressOpacity: 0.5 }));
      assert.strictEqual(fs.readFileSync(file, 'utf8'), '{', 'corrupt preferences are not overwritten');

      fs.writeFileSync(file, JSON.stringify({ showProgressBars: false }));
      fs.writeFileSync(file + '.lock', 'stale');
      const old = new Date(Date.now() - 20000);
      fs.utimesSync(file + '.lock', old, old);
      monitor.writeUiPrefs(file, { showProgressBars: true });
      assert.strictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).showProgressBars, true);
      assert.strictEqual(fs.existsSync(file + '.lock'), false);

      const snapFile = path.join(dir, 'monitor-snapshot.json');
      const base = { version: 1, updatedAt: 10, codexHome: '', currentThreadId: '', runningCount: 1, totalRate: 5,
        rows: [{ id: 'thread-1', title: 'Live', running: true, rate: 5 }] };
      const publisher = monitor.createPublisher({ file: snapFile, capture: () => base });
      const written = await publisher.publishAsync();
      assert.strictEqual(written.rows[0].id, 'thread-1');
      assert.strictEqual(JSON.parse(fs.readFileSync(snapFile, 'utf8')).rows[0].running, true);
      publisher.stop();
      const idle = monitor.createPublisher({ file: snapFile, intervalMs: 100,
        capture: () => ({ ...base, updatedAt: 20, runningCount: 0, totalRate: 0, rows: [] }) });
      const kept = await idle.publishAsync();
      assert.strictEqual(kept.rows.length, 1);
      assert.strictEqual(kept.rows[0].running, false);
      idle.stop();
      assert.ok(!fs.readdirSync(dir).some((name) => name.includes('.tmp-')));

      const indexDir = path.join(dir, 'history');
      fs.mkdirSync(indexDir);
      const indexFile = path.join(indexDir, 'session_index.jsonl');
      let prefix = '';
      for (let i = 0; i < 260; i++) {
        const id = '22222222-2222-4222-8222-' + i.toString(16).padStart(12, '0');
        const line = JSON.stringify({ id, thread_name: 'Line ' + i });
        prefix += line + ' '.repeat(1000 - Buffer.byteLength(line) - 1) + '\n';
      }
      const longId = '33333333-3333-4333-8333-333333333333';
      const longTitle = 'A'.repeat(5000);
      const lastLine = JSON.stringify({ id: longId, thread_name: longTitle });
      fs.writeFileSync(indexFile, prefix + lastLine + '\n');
      const now = Date.now();
      const fakeSpeed = { codexHome: indexDir, lastIndex: now, historyFiles: new Map(),
        guardianThreads: new Set(), requestMeters: new Map(), indexThreads() {} };
      const history = new ThreadHistory(fakeSpeed);
      await history.refreshNames(now);
      assert.strictEqual(history.names.get(longId), 'A'.repeat(160),
        'a line crossing the 256KB chunk boundary is parsed completely');
      const appendedId = '44444444-4444-4444-8444-444444444444';
      fs.appendFileSync(indexFile, JSON.stringify({ id: appendedId, thread_name: 'Appended' }) + '\n');
      await history.refreshNames(now + 4000);
      assert.strictEqual(history.names.get(appendedId), 'Appended', 'appended index lines are read incrementally');
      assert.strictEqual(history.names.get(longId), 'A'.repeat(160));
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  await test('ui: pending conversation holds queued binding and keeps the saving overlay', () => {
    const nodes = {};
    const view = { loading: false };
    function element() {
      return {
        style: {}, classList: { add() {}, remove() {}, contains() { return false; } },
        setAttribute(name, value) { if (name === 'id') nodes[value] = this; this[name] = value; },
        getAttribute(name) { return this[name]; },
        addEventListener(name, fn) { this[name] = fn; },
        appendChild() {}, focus() {}, querySelector() { return null; }, querySelectorAll() { return []; },
        closest() { return this; },
        insertAdjacentElement(p, el) { this.nextElementSibling = el; el.isConnected = true; },
        getBoundingClientRect() { return { right: 400, top: 400, bottom: 440 }; },
      };
    }
    const location = { pathname: '/local/11111111-2222-3333-4444-555555555555' };
    const window = { addEventListener() {}, innerWidth: 1000, innerHeight: 800, location };
    const document = Object.assign(element(), {
      createElement: element, documentElement: element(),
      querySelector(q) {
        if (q.includes('data-thread-opening-pending') && view.loading) return { hidden: true };
        return null;
      },
      querySelectorAll() { return []; },
    });
    require('vm').runInNewContext(
      fs.readFileSync(path.join(RT, 'hud.js'), 'utf8') + '\n;' + fs.readFileSync(path.join(RT, 'ui.js'), 'utf8'), {
        window, document, setInterval() {}, location, console,
      });
    const threadId = '11111111-2222-3333-4444-555555555555';
    const otherId = '66666666-2222-3333-4444-555555555555';
    const quick = nodes['cp-quick'], hud = nodes['cp-hud'], modal = nodes['cp-modal'];
    modal.querySelector = element;
    const click = (node, attrs) => node.click({ target: { closest: () => Object.assign(element(), attrs) } });
    const drain = () => JSON.parse(JSON.stringify(window.__codexPluginDrain()));
    const state = {
      threadId, pending: false, providers: [
        { id: '__original__', name: 'Original', isOriginal: true, followCodex: true, model: 'gpt-6.3-astra', reasoningEffort: 'low' },
        { id: 'cc:local', name: 'Local', followCodex: true, model: 'gpt-6.3-astra', reasoningEffort: 'low' },
      ],
    };
    const selectLocal = () => {
      hud.pointerdown({ button: 0, preventDefault() {} });
      hud.pointerup({});
      click(quick, { 'data-cp-quick-provider': 'cc:local' });
    };
    window.__codexPluginApply(state);
    selectLocal();
    click(modal, { 'data-cp-confirm': 'ok' });
    assert.match(modal.innerHTML, /正在保存/);
    view.loading = true;
    const pendingDrain = drain();
    assert.deepStrictEqual(pendingDrain.actions, [], 'queued binding waits while the conversation is unresolved');
    assert.strictEqual(modal.hidden, false);
    window.__codexPluginApply({ ...state, pending: true, threadId: '', clientThreadId: '' });
    assert.strictEqual(modal.hidden, false, 'pending state must not close the saving overlay');
    assert.strictEqual(modal.innerHTML, modal.innerHTML);
    assert.match(modal.innerHTML, /正在保存/);
    view.loading = false;
    const resolved = drain();
    assert.deepStrictEqual(resolved.actions, [{ type: 'bindThread', threadId, providerId: 'cc:local' }]);
    window.__codexPluginApply({ ...state, pending: false });
    assert.strictEqual(modal.hidden, true, 'overlay closes after the held binding is delivered');

    selectLocal();
    click(modal, { 'data-cp-confirm': 'ok' });
    view.loading = true;
    assert.deepStrictEqual(drain().actions, []);
    view.loading = false;
    location.pathname = '/local/' + otherId;
    assert.deepStrictEqual(drain().actions, [], 'navigation during pending drops the queued binding');
    window.__codexPluginApply({ ...state, threadId: otherId });
    assert.strictEqual(modal.hidden, true);
  });

  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length) process.exit(1);
})();
