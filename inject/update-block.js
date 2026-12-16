'use strict';

// Blocks Codex's built-in update checks from inside the Electron main process:
//   - neutralizes the native windows-updater addon (Store discovery / silent
//     download / CDN fallback results always report "no update");
//   - blocks update manifest / release feed / appcast requests made via
//     electron.net.fetch.
// Only update-specific entry points are touched; primary runtime framework
// helpers and package identity queries stay intact.

let installed = false;
let wrapAddon = (addon) => addon;

function isBlockedUpdateUrl(input) {
  let url;
  try { url = new URL(String(input)); } catch (_) { return false; }
  const protocol = url.protocol.toLowerCase();
  if (protocol !== 'https:' && protocol !== 'http:') return false;
  const host = url.hostname.toLowerCase();
  const p = url.pathname.toLowerCase();
  if (host === 'updates.oaistatic.com') return true;
  if (host === 'persistent.oaistatic.com' || host.endsWith('.oaistatic.com')) {
    if (p.includes('appcast') || p.includes('windows-update') || p.includes('windows-release')) return true;
    if (/\/codex-app[^/]*\/[^/]*\.json$/.test(p)) return true;
  }
  return false;
}

function createAddonWrapper() {
  const noOffer = () => ({ hasUpdate: false, canSilentlyDownload: false });
  const noResult = () => ({ hasUpdate: false, canSilentlyDownload: false, completed: false, overallState: 'NoUpdates' });
  const overrides = {
    // Returning false here makes the updater treat "store-no-offer" as final
    // (no CDN release-feed fallback). The real policy value is intentionally
    // not used because the fallback only triggers when it reports "blocked".
    isStoreUpdateBlockedByPolicy: () => false,
    discoverStoreUpdates: noOffer,
    trySilentDownloadStoreUpdates: noResult,
    trySilentDownloadAndInstallStoreUpdates: noResult,
    requestDownloadAndInstallStoreUpdates: () => ({ overallState: 'NoUpdates' }),
    stagePackage: () => undefined,
  };

  return function wrapAddon(addon) {
    if (!addon || typeof addon !== 'object') return addon;
    try {
      if (addon.__codexPluginWrapped) return addon;
      const wrapped = {};
      for (const key of Reflect.ownKeys(addon)) {
        let value;
        try { value = addon[key]; } catch (_) { continue; }
        if (Object.prototype.hasOwnProperty.call(overrides, key)) {
          wrapped[key] = overrides[key];
          continue;
        }
        wrapped[key] = typeof value === 'function' ? value.bind(addon) : value;
      }
      Object.defineProperty(wrapped, '__codexPluginWrapped', { value: true, enumerable: false });
      return wrapped;
    } catch (_) {
      return addon;
    }
  };
}

wrapAddon = createAddonWrapper();

function patchNet(net) {
  try {
    if (!net || typeof net.fetch !== 'function' || net.fetch.__codexPluginUpdateBlock) return;
    const origFetch = net.fetch.bind(net);
    const patchedFetch = function codexPluginNetFetch(input, init) {
      let url = '';
      if (typeof input === 'string') url = input;
      else if (input && typeof input === 'object') url = input.url || input.href || '';
      if (isBlockedUpdateUrl(url)) {
        return Promise.reject(new Error('Codex updates are blocked by CodexPlugIn'));
      }
      return origFetch(input, init);
    };
    patchedFetch.__codexPluginUpdateBlock = true;
    try { net.fetch = patchedFetch; } catch (_) {
      try { Object.defineProperty(net, 'fetch', { value: patchedFetch, configurable: true, writable: true }); } catch (_) { }
    }
    if (net.fetch !== patchedFetch) {
      const proto = Object.getPrototypeOf(net);
      try { if (proto && typeof proto.fetch === 'function') proto.fetch = patchedFetch; } catch (_) { }
    }
  } catch (_) { /* never break the host */ }
}

function installHooks(electronOverride) {
  if (installed) return;
  installed = true;

  try {
    const origDlopen = process.dlopen;
    if (typeof origDlopen === 'function' && !origDlopen.__codexPluginUpdateBlock) {
      const patchedDlopen = function codexPluginDlopen(module, filename) {
        const result = origDlopen.apply(this, arguments);
        try {
          const name = String(filename || '');
          if (module && /(^|[\\/])windows-updater\.node$/i.test(name)) {
            module.exports = wrapAddon(module.exports);
          }
        } catch (_) { /* never break addon loading */ }
        return result;
      };
      patchedDlopen.__codexPluginUpdateBlock = true;
      process.dlopen = patchedDlopen;
    }
  } catch (_) { /* ignore */ }

  try {
    const electron = electronOverride || require('electron');
    if (electron && electron.net) patchNet(electron.net);
  } catch (_) { /* electron net unavailable (plain Node tests) */ }

  // The bundle resolves electron lazily via require("electron"); patch every net object handed out.
  try {
    const Module = require('module');
    if (Module && typeof Module._load === 'function' && !Module._load.__codexPluginUpdateBlock) {
      const origLoad = Module._load;
      const patchedLoad = function codexPluginModuleLoad(request) {
        const result = origLoad.apply(this, arguments);
        try {
          if (request === 'electron' && result && result.net) patchNet(result.net);
        } catch (_) { /* ignore */ }
        return result;
      };
      patchedLoad.__codexPluginUpdateBlock = true;
      Module._load = patchedLoad;
    }
  } catch (_) { /* ignore */ }
}

module.exports = {
  isBlockedUpdateUrl,
  wrapAddon,
  installHooks,
};
