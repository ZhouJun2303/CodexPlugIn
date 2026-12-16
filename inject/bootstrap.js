(function () {
  'use strict';
  try {
    const fs = require('fs');
    const path = require('path');
    const os = require('os');
    const argv = process.argv.slice(1);
    // Our own copy-mode launcher passes --user-data-dir together with CODEX_PLUGIN_COPY=1;
    // other launchers (e.g. CodexMulti) must keep skipping the plugin.
    const copyLaunch = String(process.env.CODEX_PLUGIN_COPY || '').trim() === '1' || argv.includes('--codex-plugin-copy');
    if (!copyLaunch && argv.some((a) => typeof a === 'string' && a.startsWith('--user-data-dir'))) return;
    const home = os.homedir();
    const envHome = (process.env.CODEX_HOME || '').trim();
    if (envHome) {
      const resolved = path.resolve(envHome).toLowerCase();
      const def = path.resolve(home, '.codex').toLowerCase();
      if (resolved !== def) return;
    }
    try { require('./update-block').installHooks(); } catch (e) {
      try { console.error('[codex-plugin] update-block failed:', (e && e.stack) || e); } catch (_) { /* ignore */ }
    }
    const local = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
    const dataDir = path.join(local, 'CodexPlugIn');
    const devEntry = path.join(dataDir, 'dev', 'plugin.js');
    const entry = fs.existsSync(devEntry) ? devEntry : path.join(__dirname, 'plugin.js');
    require(entry).start();
  } catch (e) {
    try { console.error('[codex-plugin] bootstrap failed:', (e && e.stack) || e); } catch (_) { /* ignore */ }
  }
})();
