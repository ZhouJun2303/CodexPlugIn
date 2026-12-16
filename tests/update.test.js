'use strict';

// Integration tests for the self-update CLI against a local mock release server.
// Run: node tests/update.test.js   (builds the modifier first when needed)

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn, spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const PROJECT = path.join(ROOT, 'src', 'CodexPlugIn.App', 'CodexPlugIn.App.csproj');
const DLL = path.join(ROOT, 'src', 'CodexPlugIn.App', 'bin', 'Release', 'net9.0-windows', 'win-x64', 'CodexPlugIn.dll');

function readCurrentVersion() {
  const csproj = fs.readFileSync(PROJECT, 'utf8');
  const match = csproj.match(/<Version>(\d+\.\d+\.\d+)<\/Version>/);
  if (!match) throw new Error('no <Version> in csproj');
  return match[1];
}

function ensureBuilt() {
  if (fs.existsSync(DLL)) return;
  console.log('building modifier...');
  const build = spawnSync('dotnet', ['build', PROJECT, '-c', 'Release', '-v', 'q'], { stdio: 'inherit' });
  if (build.status !== 0) {
    console.error('build failed');
    process.exit(1);
  }
}

function runCli(args, envExtra) {
  return new Promise((resolve) => {
    const child = spawn('dotnet', [DLL, ...args], {
      env: Object.assign({}, process.env, envExtra || {}),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => { try { child.kill(); } catch (_) { /* ignore */ } }, 60000);
    child.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ status: code, stdout, stderr });
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ status: -1, stdout, stderr: String(err) });
    });
  });
}

function parseJson(res) {
  try {
    return JSON.parse(res.stdout);
  } catch (e) {
    throw new Error(`expected JSON stdout, got:\n${res.stdout}\nstderr:\n${res.stderr}`);
  }
}

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

let passed = 0;
const failures = [];
async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log('ok   ' + name);
  } catch (e) {
    failures.push({ name, error: e });
    console.log('FAIL ' + name + '\n     ' + ((e && e.stack) || e));
  }
}

(async () => {
  ensureBuilt();
  const currentVersion = readCurrentVersion();
  const nextVersion = `${Number(currentVersion.split('.')[0]) + 1}.0.0`;

  const fakeExe = Buffer.alloc(280 * 1024, 0);
  Buffer.from('MZ fake update payload for CodexPlugIn tests\n').copy(fakeExe, 0);
  for (let i = 64; i < fakeExe.length; i++) fakeExe[i] = (i * 31) & 0xff;
  const fakeSha = sha256(fakeExe);

  let manifestText = '';
  let exeRequests = 0;
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/latest.json') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(manifestText);
      return;
    }
    if (url.pathname === `/releases/download/v${nextVersion}/CodexPlugIn-${nextVersion}.exe`) {
      exeRequests++;
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': fakeExe.length });
      res.end(fakeExe);
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;
  const exeUrl = `${base}/releases/download/v${nextVersion}/CodexPlugIn-${nextVersion}.exe`;
  const manifestUrl = `${base}/latest.json`;
  const env = { CODEXPLUGIN_UPDATE_MANIFEST_URL: manifestUrl };

  const makeManifest = (version, overrides) => JSON.stringify(Object.assign({
    appVersion: version,
    appCode: 2,
    notes: '✨ 测试更新\n· 修复问题 A\n· 改进 B',
    downloadUrl: `${base}/releases/latest`,
    downloads: { windows: { url: exeUrl, sha256: fakeSha, size: fakeExe.length } },
  }, overrides || {}));

  try {
    await test('check-update: newer version is parsed with SHA-256 and asset name', async () => {
      manifestText = makeManifest(nextVersion);
      const res = await runCli(['--check-update', '--json'], env);
      assert.strictEqual(res.status, 0, res.stdout + res.stderr);
      const j = parseJson(res);
      assert.strictEqual(j.ok, true);
      assert.strictEqual(j.upToDate, false);
      assert.strictEqual(j.currentVersion, currentVersion);
      assert.strictEqual(j.notice.appVersion, nextVersion);
      assert.strictEqual(j.notice.installable, true);
      assert.strictEqual(j.notice.fileName, `CodexPlugIn-${nextVersion}.exe`);
      assert.strictEqual(j.notice.sha256, fakeSha);
      assert.strictEqual(j.notice.fileSize, fakeExe.length);
      assert.ok(j.notice.notes.includes('测试更新'));
      assert.strictEqual(j.releaseUrl, `${base}/releases/latest`);
    });

    await test('check-update: same version reports up to date', async () => {
      manifestText = makeManifest(currentVersion);
      const res = await runCli(['--check-update', '--json'], env);
      assert.strictEqual(res.status, 0, res.stdout + res.stderr);
      const j = parseJson(res);
      assert.strictEqual(j.ok, true);
      assert.strictEqual(j.upToDate, true);
      assert.strictEqual(j.notice, undefined);
    });

    await test('check-update: foreign download host is not installable', async () => {
      manifestText = makeManifest(nextVersion, {
        downloads: { windows: { url: `https://evil.example/CodexPlugIn-${nextVersion}.exe`, sha256: fakeSha } },
      });
      const res = await runCli(['--check-update', '--json'], env);
      assert.strictEqual(res.status, 0, res.stdout + res.stderr);
      const j = parseJson(res);
      assert.strictEqual(j.ok, true);
      assert.strictEqual(j.notice.installable, false);
    });

    await test('check-update: missing sha256 is not installable', async () => {
      manifestText = makeManifest(nextVersion, {
        downloads: { windows: { url: exeUrl, sha256: '' } },
      });
      const res = await runCli(['--check-update', '--json'], env);
      const j = parseJson(res);
      assert.strictEqual(j.ok, true);
      assert.strictEqual(j.notice.installable, false);
    });

    await test('check-update: malformed manifest reports an error', async () => {
      manifestText = 'not json at all';
      const res = await runCli(['--check-update', '--json'], env);
      assert.strictEqual(res.status, 1);
      const j = parseJson(res);
      assert.strictEqual(j.ok, false);
      assert.ok(j.error.length > 0);
    });

    await test('download-update: downloads, verifies SHA-256 and stages the exe', async () => {
      manifestText = makeManifest(nextVersion, { downloads: { windows: { url: exeUrl, sha256: fakeSha, size: fakeExe.length } } });
      const staging = fs.mkdtempSync(path.join(os.tmpdir(), 'codexplugin-update-'));
      const res = await runCli(['--download-update', '--json'], Object.assign({}, env, { CODEXPLUGIN_UPDATE_DIR: staging }));
      assert.strictEqual(res.status, 0, res.stdout + res.stderr);
      const j = parseJson(res);
      assert.strictEqual(j.ok, true);
      assert.strictEqual(j.version, nextVersion);
      assert.ok(fs.existsSync(j.path), 'staged file should exist');
      assert.ok(j.path.startsWith(staging));
      const bytes = fs.readFileSync(j.path);
      assert.strictEqual(sha256(bytes), fakeSha);
      assert.ok(bytes.equals(fakeExe));
      const leftovers = fs.readdirSync(staging).filter((n) => n.endsWith('.partial'));
      assert.strictEqual(leftovers.length, 0);
      fs.rmSync(staging, { recursive: true, force: true });
    });

    await test('download-update: bad hash is rejected and partial file removed', async () => {
      manifestText = makeManifest(nextVersion, { downloads: { windows: { url: exeUrl, sha256: 'b'.repeat(64) } } });
      const staging = fs.mkdtempSync(path.join(os.tmpdir(), 'codexplugin-update-'));
      const res = await runCli(['--download-update', '--json'], Object.assign({}, env, { CODEXPLUGIN_UPDATE_DIR: staging }));
      assert.strictEqual(res.status, 1, res.stdout + res.stderr);
      const j = parseJson(res);
      assert.strictEqual(j.ok, false);
      assert.ok(/SHA-256|校验/.test(j.error), j.error);
      assert.strictEqual(fs.readdirSync(staging).length, 0);
      fs.rmSync(staging, { recursive: true, force: true });
    });

    await test('apply-update: replaces target exe and removes temp file', async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codexplugin-apply-'));
      const target = path.join(dir, 'CodexPlugIn.exe');
      const source = path.join(dir, 'new-version.bin');
      fs.writeFileSync(target, Buffer.from('old version'));
      fs.writeFileSync(source, fakeExe);
      const res = await runCli(['--apply-update', '--pid', '0', '--target', target, '--source', source]);
      assert.strictEqual(res.status, 0, res.stdout + res.stderr);
      assert.ok(fs.readFileSync(target).equals(fakeExe), 'target should contain the new bytes');
      assert.ok(!fs.existsSync(target + '.new'), 'temp file should be removed');
      fs.rmSync(dir, { recursive: true, force: true });
    });

    await test('apply-update: missing source fails cleanly', async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codexplugin-apply-'));
      const target = path.join(dir, 'CodexPlugIn.exe');
      fs.writeFileSync(target, Buffer.from('old version'));
      const res = await runCli(['--apply-update', '--pid', '0', '--target', target, '--source', path.join(dir, 'missing.exe')]);
      assert.strictEqual(res.status, 1);
      assert.ok(fs.readFileSync(target).equals(Buffer.from('old version')));
      fs.rmSync(dir, { recursive: true, force: true });
    });

    assert.ok(exeRequests >= 1, 'mock download endpoint should have been hit');
  } finally {
    await new Promise((r) => server.close(r));
  }

  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length) process.exit(1);
})();
