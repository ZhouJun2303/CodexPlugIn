// Standalone desktop monitor shell. It renders the same shared HUD as the
// in-Codex overlay and only talks to the C# host via WebView2 messages.
(function () {
  'use strict';

  var H = window.__codexHud;
  var hud = document.getElementById('cp-hud');
  var model = {
    snapshot: null,
    prefs: { showProgressBars: false, progressOpacity: 0.36, progressHeight: 4, expanded: true },
    mode: 'external',
    now: Date.now()
  };
  var ui = { folded: false, settings: false, adjusting: false, recentFolded: false, lastHtml: '' };
  var SHADOW_MARGIN = 10;
  var CHEVRON = '<svg aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9l6 6 6-6"/></svg>';

  function post(data) {
    try { window.chrome.webview.postMessage(data); } catch (_) { /* browser preview */ }
  }

  function rowBinding(row) {
    return row && (row.bindingProviderId || row.providerId || '') || '';
  }

  function legacyState(snapshot) {
    var rows = Array.isArray(snapshot.rows) ? snapshot.rows : [];
    var current = rows.find(function (row) { return row.id === snapshot.currentThreadId; }) || null;
    var providers = [];
    var seen = Object.create(null);
    rows.forEach(function (row) {
      var id = rowBinding(row);
      if (!id || seen[id]) return;
      seen[id] = true;
      providers.push({
        id: id, name: row.provider || id, followCodex: true, model: '', reasoningEffort: ''
      });
    });
    if (!providers.length) {
      providers.push({ id: '__original__', name: '未绑定供应商', followCodex: true, model: '', reasoningEffort: '' });
    }
    var active = rows.filter(function (row) { return row.id !== snapshot.currentThreadId && row.running; })
      .map(function (row) { return Object.assign({}, row, { bindingProviderId: rowBinding(row) }); });
    var recent = rows.filter(function (row) {
      return row.id !== snapshot.currentThreadId && !row.running && row.completedAt;
    }).map(function (row) { return Object.assign({}, row, { bindingProviderId: rowBinding(row) }); });
    var speed = current ? Object.assign({}, current, { bindingProviderId: rowBinding(current) }) : null;
    return {
      v: 2,
      pending: false,
      threadId: snapshot.currentThreadId || '',
      threadTitle: current ? (current.title || '') : '',
      clientThreadId: '',
      clientDraft: !snapshot.currentThreadId,
      selectionError: '',
      bindingProviderId: current ? rowBinding(current) : '',
      pendingProviderId: '',
      defaultProviderId: providers[0].id,
      providers: providers,
      codexDefaults: current ? {
        model: current.model || '', reasoningEffort: current.reasoningEffort || ''
      } : {},
      speed: speed,
      activeThreads: active,
      recentThreads: recent,
      prefs: { recentVisible: recent.length > 0, recentCount: recent.length },
    };
  }

  function hudState() {
    var snapshot = model.snapshot;
    if (!snapshot) return null;
    if (snapshot.hud && typeof snapshot.hud === 'object') return snapshot.hud;
    return legacyState(snapshot);
  }

  function clampPref(value, fallback, min, max) {
    var n = Number(value);
    return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : fallback;
  }
  function settingsHtml() {
    if (!ui.settings) return '';
    var opacity = Math.round(clampPref(model.prefs.progressOpacity, 0.36, 0.1, 1) * 100);
    var height = Math.round(clampPref(model.prefs.progressHeight, 4, 2, 14));
    return '<div class="monitor-settings" role="dialog" aria-label="半透明进度条设置">' +
      '<h3>半透明进度条</h3><p>按当前对话的上下文占用比例填充，保留原来的圆环。</p>' +
      '<label class="monitor-setting-switch"><span>显示上下文进度条</span><input type="checkbox" data-monitor-pref="show"' +
      (model.prefs.showProgressBars ? ' checked' : '') + '></label>' +
      '<label class="monitor-setting-row"><span>不透明度</span><input type="range" min="10" max="100" step="1" value="' +
      opacity + '" data-monitor-pref="opacity"><output id="monitor-opacity">' + opacity + '%</output></label>' +
      '<label class="monitor-setting-row"><span>进度条高度</span><input type="range" min="2" max="14" step="1" value="' +
      height + '" data-monitor-pref="height"><output id="monitor-height">' + height + ' px</output></label>' +
      '<div class="monitor-setting-actions"><span>显示位置</span><div class="monitor-display-choice">' +
      '<button class="monitor-mode-button' + (model.mode === 'external' ? ' active' : '') +
      '" data-cp-action="display-external">桌面</button>' +
      '<button class="monitor-mode-button' + (model.mode === 'codex' ? ' active' : '') +
      '" data-cp-action="display-codex">Codex 内</button></div>' +
      '<button class="cp-link" data-cp-action="close-settings">完成</button></div></div>';
  }

  function waitingHtml() {
    var html = '<div class="hud-head" title="拖动可移动">' +
      H.totalHtml({ activeThreads: [] }, { fresh: true }) +
      '<button class="cp-close" data-cp-action="fold" aria-expanded="' + !ui.folded +
      '" aria-label="' + (ui.folded ? '展开对话' : '收起对话') + '">' + CHEVRON + '</button></div>';
    if (!ui.folded) {
      html += settingsHtml() +
        '<div class="cp-empty-note" style="margin:5px 4px">等待 Codex 数据…</div>';
    }
    return html;
  }

  var ringStarts = new Map();
  function syncRings() {
    var now = window.performance && performance.now ? performance.now() : Date.now();
    hud.querySelectorAll('[data-cp-ring]').forEach(function (ring) {
      var id = ring.getAttribute('data-cp-ring');
      if (!ringStarts.has(id)) ringStarts.set(id, now);
      ring.style.setProperty('--cp-ring-delay', (ringStarts.get(id) - now) + 'ms');
    });
  }

  function render() {
    var state = hudState();
    var html;
    if (!state) {
      html = waitingHtml();
    } else {
      var snapshot = model.snapshot || {};
      var fresh = Number.isFinite(snapshot.updatedAt) && model.now - snapshot.updatedAt < 5000;
      html = H.renderHud(state, {
        folded: ui.folded,
        fresh: fresh,
        scope: 'hud',
        providerMenu: false,
        recentFolded: ui.recentFolded,
        progress: model.prefs,
        external: true,
        afterHeaderHtml: settingsHtml(),
      });
    }
    var list = hud.querySelector('.cp-live-list');
    var listTop = list ? list.scrollTop : 0;
    if (html !== ui.lastHtml) {
      hud.innerHTML = html;
      ui.lastHtml = html;
      list = hud.querySelector('.cp-live-list');
      if (list && listTop) list.scrollTop = listTop;
    }
    syncRings();
    measure();
  }

  function measure() {
    if (ui.adjusting) return;
    requestAnimationFrame(function () {
      var rect = hud.getBoundingClientRect();
      var width = Math.max(380, Math.min(520, Math.ceil(rect.right + SHADOW_MARGIN)));
      var height = Math.max(44, Math.min(680, Math.ceil(rect.bottom + SHADOW_MARGIN)));
      post({ type: 'size', width: width, height: height });
    });
  }

  function sendPrefs() {
    post({
      type: 'prefs',
      showProgressBars: !!model.prefs.showProgressBars,
      progressOpacity: clampPref(model.prefs.progressOpacity, 0.36, 0.1, 1),
      progressHeight: Math.round(clampPref(model.prefs.progressHeight, 4, 2, 14)),
      folded: !!ui.folded
    });
  }

  function previewProgress() {
    var height = Math.round(clampPref(model.prefs.progressHeight, 4, 2, 14));
    var opacity = clampPref(model.prefs.progressOpacity, 0.36, 0.1, 1);
    hud.querySelectorAll('.cp-context-progress').forEach(function (bar) {
      bar.style.height = height + 'px';
      bar.style.opacity = String(opacity);
      bar.style.display = model.prefs.showProgressBars ? '' : 'none';
    });
  }

  window.monitorOpenSettings = function () {
    if (ui.folded) { ui.folded = false; sendPrefs(); }
    ui.settings = true;
    render();
  };

  hud.addEventListener('click', function (event) {
    var target = event.target && event.target.closest ? event.target.closest('[data-cp-action]') : null;
    if (!target) return;
    var action = target.getAttribute('data-cp-action');
    if (action === 'fold') {
      ui.folded = !ui.folded;
      if (ui.folded) ui.settings = false;
      sendPrefs();
      render();
    } else if (action === 'fold-recent') {
      ui.recentFolded = !ui.recentFolded;
      render();
    } else if (action === 'provider' || action === 'settings') {
      ui.settings = !ui.settings;
      if (ui.folded) { ui.folded = false; ui.settings = true; sendPrefs(); }
      render();
    } else if (action === 'close-settings') {
      ui.settings = false;
      render();
    } else if (action === 'browse' || action === 'open-codex' || action === 'open-thread') {
      post({ type: 'open-codex', threadId: target.getAttribute('data-id') || '' });
    } else if (action === 'display-codex') {
      post({ type: 'display-codex' });
    } else if (action === 'display-external') {
      model.mode = 'external';
      post({ type: 'display-external' });
      render();
    }
  });

  hud.addEventListener('pointerdown', function (event) {
    if (event.button !== 0 || !event.target.closest('.hud-head') || event.target.closest('button,input')) return;
    post({ type: 'drag' });
  });

  hud.addEventListener('contextmenu', function (event) {
    event.preventDefault();
    ui.settings = !ui.settings;
    if (ui.folded) { ui.folded = false; sendPrefs(); }
    render();
  });

  hud.addEventListener('input', function (event) {
    var input = event.target;
    if (!input || !input.getAttribute) return;
    var key = input.getAttribute('data-monitor-pref');
    if (!key) return;
    ui.adjusting = true;
    if (key === 'show') model.prefs.showProgressBars = !!input.checked;
    if (key === 'opacity') {
      model.prefs.progressOpacity = Number(input.value) / 100;
      var opacity = document.getElementById('monitor-opacity');
      if (opacity) opacity.textContent = input.value + '%';
    }
    if (key === 'height') {
      model.prefs.progressHeight = Number(input.value);
      var height = document.getElementById('monitor-height');
      if (height) height.textContent = input.value + ' px';
    }
    previewProgress();
    sendPrefs();
    if (key === 'show') { ui.adjusting = false; render(); }
  });

  hud.addEventListener('change', function () {
    if (!ui.adjusting) return;
    ui.adjusting = false;
    render();
  });

  window.addEventListener('pointerup', function () {
    if (!ui.adjusting) return;
    ui.adjusting = false;
    render();
  });

  window.chrome.webview.addEventListener('message', function (event) {
    var data = event.data;
    if (!data || data.type !== 'snapshot') return;
    model.snapshot = data.snapshot;
    model.now = Number(data.now) || Date.now();
    model.mode = data.mode || 'external';
    if (data.prefs) {
      model.prefs.showProgressBars = !!data.prefs.showProgressBars;
      model.prefs.progressOpacity = clampPref(data.prefs.progressOpacity, 0.36, 0.1, 1);
      model.prefs.progressHeight = Math.round(clampPref(data.prefs.progressHeight, 4, 2, 14));
      if (!ui.settings && !ui.folded && data.prefs.expanded !== undefined) {
        ui.folded = data.prefs.expanded === false;
      }
    }
    if (!ui.adjusting) render();
  });

  window.addEventListener('resize', measure);
  setInterval(function () { model.now = Date.now(); if (!ui.adjusting) render(); }, 1000);
  render();
  post({ type: 'ready' });
})();
