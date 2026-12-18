'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const source = fs.readFileSync(path.join(__dirname, '..', 'src', 'CodexPlugIn.App', 'Monitor', 'MonitorModels.cs'), 'utf8');

assert.match(source, /public double ContextPercent/);
assert.match(source, /ContextWindow\.Value - ContextLeft\.Value/);
assert.match(source, /Math\.Clamp\(100d/);
assert.match(source, /ProgressOpacity = Math\.Clamp\(ProgressOpacity, 0\.1, 1\)/);
assert.match(source, /ProgressHeight = Math\.Clamp\(ProgressHeight, 2, 14\)/);
assert.match(source, /IsFresh\(DateTimeOffset now\)/);
assert.match(source, /File\.Move\(temp, path, true\)/);
assert.match(source, /public string BindingProviderId/);
assert.match(source, /public JsonElement\? Hud/);
assert.match(source, /PropertyNamingPolicy = JsonNamingPolicy\.CamelCase/);
assert.match(source, /value\.Hud\.Value\.ValueKind != JsonValueKind\.Object/);
assert.match(source, /FileShare\.ReadWrite \| FileShare\.Delete/);
assert.match(source, /public static MonitorPreferences UpdatePreferences/);
assert.match(source, /display,\s*pid = processId/);
console.log('ok   monitor model: bounded progress, preferences, shared reads and stale snapshot detection');
