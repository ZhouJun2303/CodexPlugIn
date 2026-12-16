'use strict';

// Main-process bridge: injects ui.js into every app window with
// webContents.executeJavaScript (not subject to the page CSP) and pumps state
// back and forth through two globals installed on the page:
//   window.__codexPluginDrain()  -> { threadId, actions: [...] }
//   window.__codexPluginApply(s) -> updates the UI

function installUiHooks(options) {
  const app = options.app;
  const log = options.log;
  const getUiScript = options.getUiScript;
  const onDrain = options.onDrain;
  const buildState = options.buildState;
  const attached = new Map();
  let timer = null;

  function inject(wc) {
    if (!wc || wc.isDestroyed()) return;
    try {
      const url = typeof wc.getURL === 'function' ? String(wc.getURL() || '') : '';
      if (url.startsWith('devtools://') || url.startsWith('chrome-devtools://')) return;
    } catch (_) { /* ignore */ }
    let source;
    try { source = getUiScript(); } catch (e) { log('read ui script failed', e.message); return; }
    wc.executeJavaScript(source, false).then(() => {
      log('ui injected into window', wc.id);
    }).catch((e) => {
      log('ui inject failed', wc.id, (e && e.message) || String(e));
    });
  }

  async function tick() {
    for (const entry of [...attached.values()]) {
      const wc = entry.wc;
      if (!wc || wc.isDestroyed()) { attached.delete(entry.id); continue; }
      if (entry.busy) continue;
      entry.busy = true;
      try {
        const drained = await wc.executeJavaScript('window.__codexPluginDrain ? window.__codexPluginDrain() : null', false);
        if (drained && typeof drained === 'object') {
          if (typeof drained.threadId === 'string') entry.threadId = drained.threadId;
          onDrain(drained, entry);
        }
        const state = buildState(entry);
        const arg = JSON.stringify(state);
        await wc.executeJavaScript(`window.__codexPluginApply && window.__codexPluginApply(${arg})`, false);
      } catch (_) {
        // Page navigating/closed; next event or tick handles it.
      } finally {
        entry.busy = false;
      }
    }
  }

  function install() {
    if (!app || typeof app.on !== 'function') return;
    app.on('web-contents-created', (event, wc) => {
      try {
        if (!wc || typeof wc.getType !== 'function') return;
        const type = wc.getType();
        // The UI may live in a BrowserWindow, WebContentsView (browserView) or webview; attach
        // to every page-like webContents except background pages.
        if (type === 'backgroundPage') return;
        const entry = { id: wc.id, wc, threadId: '', busy: false };
        attached.set(wc.id, entry);
        wc.on('dom-ready', () => { if (attached.has(wc.id)) inject(wc); });
        wc.on('did-finish-load', () => { if (attached.has(wc.id)) inject(wc); });
        wc.on('destroyed', () => { attached.delete(wc.id); log('window detached', wc.id); });
        log('window attached', wc.id, type);
      } catch (e) {
        log('attach window failed', e.message);
      }
    });
    timer = setInterval(() => { tick().catch((e) => log('ui tick failed', e.message)); }, 500);
    if (timer.unref) timer.unref();
  }

  function stop() {
    if (timer) { clearInterval(timer); timer = null; }
    attached.clear();
  }

  return { install, stop, attached };
}

module.exports = { installUiHooks };
