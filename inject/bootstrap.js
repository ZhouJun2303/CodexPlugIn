(function () {
  'use strict';
  try {
    require('./plugin.js').start();
  } catch (e) {
    try { console.error('[codex-plugin] bootstrap failed:', e.message); } catch (_) {}
  }
})();
