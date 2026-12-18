'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const monitor = require('../inject/desktop-monitor');

const envExe = 'C:\\override\\CodexMonitor.exe';
const dataDir = 'D:\\data';
const bundled = path.join(dataDir, 'CodexMonitor.exe');

assert.strictEqual(monitor.resolveExe({
  env: { CODEXPLUGIN_MONITOR_EXE: envExe },
  dataDir,
  exists: () => true,
}), envExe, 'env path wins when it exists');

assert.strictEqual(monitor.resolveExe({
  env: { CODEXPLUGIN_MONITOR_EXE: envExe },
  dataDir,
  exists: (file) => file === bundled,
}), bundled, 'data dir fallback when the env path is missing');
assert.strictEqual(monitor.resolveExe({
  env: {},
  dataDir,
  exists: (file) => file === bundled,
}), bundled, 'data dir fallback without an env override');

assert.strictEqual(monitor.resolveExe({
  env: { CODEXPLUGIN_MONITOR_EXE: envExe },
  dataDir,
  exists: () => false,
}), '', 'empty when neither path exists');
assert.strictEqual(monitor.resolveExe({
  env: {},
  dataDir,
  exists: () => false,
}), '', 'empty when the fallback is missing too');

assert.deepStrictEqual(monitor.args(42, 'D:\\data'), ['--parent', '42', '--data', 'D:\\data']);

{
  let unrefCalls = 0;
  let captured;
  const child = { pid: 7, unref() { unrefCalls++; } };
  const started = monitor.start({
    exe: envExe,
    parentPid: 42,
    dataDir: 'D:\\data',
    spawn(exe, argv, options) {
      captured = { exe, argv, options };
      return child;
    },
  });
  assert.strictEqual(started, child);
  assert.strictEqual(unrefCalls, 1);
  assert.deepStrictEqual(captured, {
    exe: envExe,
    argv: ['--parent', '42', '--data', 'D:\\data'],
    options: { windowsHide: true, stdio: 'ignore', detached: false },
  });
  const bare = monitor.start({
    exe: envExe, parentPid: 1, dataDir, spawn: () => ({ pid: 1 }),
  });
  assert.strictEqual(bare.pid, 1);
}

assert.strictEqual(monitor.start({
  exe: envExe, parentPid: 1, dataDir, spawn() { throw new Error('spawn failed'); },
}), null);

assert.strictEqual(monitor.alive(null), false);
assert.strictEqual(monitor.alive({ exitCode: 0, killed: false }), false);
assert.strictEqual(monitor.alive({ exitCode: null, killed: true }), false);
assert.strictEqual(monitor.alive({ exitCode: null, killed: false }), true);

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-desktop-monitor-'));
try {
  const file = path.join(dir, 'monitor-control.json');
  let killed = 0;
  let fileBeforeKill = false;
  monitor.stop({
    pid: 99,
    kill() {
      killed++;
      fileBeforeKill = fs.existsSync(file);
    },
  }, file);
  assert.strictEqual(killed, 1);
  assert.strictEqual(fileBeforeKill, true);
  const raw = fs.readFileSync(file, 'utf8');
  assert.ok(raw.endsWith('\n'));
  const parsed = JSON.parse(raw);
  assert.strictEqual(parsed.version, 1);
  assert.strictEqual(parsed.display, 'codex');
  assert.strictEqual(parsed.pid, 99);
  assert.ok(Number.isFinite(parsed.updatedAt) && parsed.updatedAt > 0);
  assert.ok(!fs.readdirSync(dir).some((name) => name.includes('.tmp-')));

  const empty = path.join(dir, 'empty-control.json');
  monitor.stop(null, empty);
  const emptyParsed = JSON.parse(fs.readFileSync(empty, 'utf8'));
  assert.strictEqual(emptyParsed.version, 1);
  assert.strictEqual(emptyParsed.display, 'codex');
  assert.strictEqual(emptyParsed.pid, 0);

  assert.doesNotThrow(() => monitor.stop({
    pid: 3,
    kill() { throw new Error('gone'); },
  }, file));
  const blocker = path.join(dir, 'not-a-dir');
  fs.writeFileSync(blocker, 'x');
  assert.doesNotThrow(() => monitor.stop(null, path.join(blocker, 'monitor-control.json')));
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}

const thread = '11111111-2222-3333-4444-555555555555';
const script = monitor.navigationScript(thread);
assert.match(script, /navigate-to-route/);
assert.match(script, new RegExp('/local/' + thread));
assert.strictEqual(monitor.navigationScript('not-a-thread'), '');
assert.deepStrictEqual(monitor.parseCommand({
  version: 1, type: 'open-thread', threadId: thread.toUpperCase(), seq: 17,
}), { threadId: thread, seq: 17 });
assert.strictEqual(monitor.parseCommand({ version: 1, type: 'open-thread', threadId: thread, seq: 1.5 }), null);
assert.strictEqual(monitor.parseCommand({ version: 1, type: 'other', threadId: thread, seq: 2 }), null);

console.log('ok   desktop monitor: exe resolution, spawn options, liveness and control handoff');
