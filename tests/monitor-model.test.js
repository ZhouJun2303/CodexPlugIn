'use strict';

const assert = require('assert');
const path = require('path');
const { spawnSync } = require('child_process');

// Exercise the native model and offscreen DIB instead of looking for the removed WPF source.
const dir = path.join(__dirname, '..', 'src', 'CodexMonitor');
const test = spawnSync('dotnet', ['run', '--project', path.join(dir, 'CodexMonitor.csproj'),
  '-c', 'Release', '--no-launch-profile', '--', '--test-card'], { encoding: 'utf8', windowsHide: true });
if (test.error) throw test.error;
assert.strictEqual(test.status, 0, 'monitor card self-test ' + test.status + '\n' + test.stdout + test.stderr);
console.log('ok   monitor: layout, interaction, alpha, samples, preferences and GDI cleanup');
