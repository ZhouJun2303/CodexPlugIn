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

  function trusted(wc) {
    try {
      const u = new URL(wc.getURL());
      return u.protocol === 'app:' && u.host === '-';
    } catch { return false; }
  }

  async function inject(wc) {
    if (!wc || wc.isDestroyed()) return;
    if (!trusted(wc)) return;
    let source;
    try { source = getUiScript(); } catch (e) { log('read ui script failed', e.message); return; }
    try {
      await wc.executeJavaScript(source, false);
      log('ui injected into window', wc.id);
      return true;
    } catch (e) {
      log('ui inject failed', wc.id, (e && e.message) || String(e));
      return false;
    }
  }

  async function tick() {
    await Promise.all([...attached.values()].map(async (entry) => {
      const wc = entry.wc;
      if (!wc || wc.isDestroyed()) { attached.delete(entry.id); return; }
      if (entry.busy || !trusted(wc)) return;
      entry.busy = true;
      try {
        const drained = await wc.executeJavaScript('window.__codexPluginDrain ? window.__codexPluginDrain() : null', false);
        if (drained && typeof drained === 'object') {
          if (typeof drained.threadId === 'string') entry.threadId = drained.threadId;
          entry.pending = !!drained.pending;
          if (!trusted(wc)) return;
          await onDrain(drained, entry);
          if (!attached.has(entry.id) || wc.isDestroyed()) return;
        }
        if (!drained || !trusted(wc)) return;
        const state = buildState(entry);
        const arg = JSON.stringify(state);
        if (!drained.needsApply && !drained.actions?.length && arg === entry.lastState) return;
        await wc.executeJavaScript(`window.__codexPluginApply && window.__codexPluginApply(${arg})`, false);
        entry.lastState = arg;
      } catch (_) {
        // Page navigating/closed; next event or tick handles it.
      } finally {
        entry.busy = false;
      }
    }));
  }

  function install() {
    if (!app || typeof app.on !== 'function') return;
    app.on('web-contents-created', (event, wc) => {
      try {
        if (!wc || typeof wc.getType !== 'function') return;
        const type = wc.getType();
        if (!['window', 'browserView'].includes(type)) return;
        const entry = { id: wc.id, wc, threadId: '', busy: false };
        attached.set(wc.id, entry);
        wc.on('dom-ready', () => {
          entry.lastState = null;
          if (attached.has(wc.id)) entry.injection = inject(wc);
        });
        wc.on('did-finish-load', async () => {
          if (!(await entry.injection) && attached.has(wc.id)) entry.injection = inject(wc);
        });
        wc.on('destroyed', () => { attached.delete(wc.id); log('window detached', wc.id); });
        log('window attached', wc.id, type);
      } catch (e) {
        log('attach window failed', e.message);
      }
    });
    timer = setInterval(() => tick().catch((e) => log('ui tick failed', e.message)), 500);
    if (timer.unref) timer.unref();
  }

  function stop() {
    if (timer) { clearInterval(timer); timer = null; }
    attached.clear();
  }

  return { install, stop, attached };
}

module.exports = { installUiHooks };
