(function () {
  'use strict';
  if (window.__codexPluginInstalled) return;
  window.__codexPluginInstalled = true;

  var UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
  var state = null;
  var outbox = [];
  var ui = {
    panelOpen: false,
    browse: null,
    folded: false,
    recentFolded: false,
    quickOpen: false,
    ccOpen: false,
    editing: null, // provider id | 'new' | null
    draft: null,
    picker: {},
    importChecked: Object.create(null),
    lastNoticeAt: 0,
    lastSig: '',
    threadTitle: '',
  };
  var toastTimer = null;
  var pendingConfirm = null;
  var saving = '';

  // ---------- helpers ----------
  function el(tag, attrs, children) {
    var node = document.createElement(tag);
    if (attrs) {
      for (var k in attrs) {
        if (!Object.prototype.hasOwnProperty.call(attrs, k)) continue;
        if (k === 'text') node.textContent = attrs[k];
        else if (k === 'html') node.innerHTML = attrs[k];
        else if (attrs[k] !== null && attrs[k] !== undefined && attrs[k] !== false) node.setAttribute(k, attrs[k] === true ? '' : String(attrs[k]));
      }
    }
    if (children) for (var i = 0; i < children.length; i++) if (children[i]) node.appendChild(children[i]);
    return node;
  }
  function esc(v) {
    return String(v === null || v === undefined ? '' : v)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }
  function fmtRate(v) {
    var n = Number(v);
    if (!isFinite(n) || n < 0) return '0.0';
    return n >= 100 ? n.toFixed(0) : n.toFixed(1);
  }
  function fmtInt(v) {
    var n = Number(v) || 0;
    try { return n.toLocaleString('en-US'); } catch (_) { return String(n); }
  }
  function fmtDuration(ms) {
    var n = Number(ms);
    if (!isFinite(n) || n < 0) return '—';
    var seconds = Math.floor(n / 1000);
    if (seconds < 60) return (n > 0 && seconds === 0 ? '1' : String(seconds)) + '秒';
    var hours = Math.floor(seconds / 3600);
    seconds -= hours * 3600;
    var minutes = Math.floor(seconds / 60);
    seconds -= minutes * 60;
    if (hours > 0) return hours + '小时' + (minutes ? minutes + '分' : '');
    return minutes + '分' + (seconds ? seconds + '秒' : '');
  }
  function fmtTokens(v) {
    var n = Number(v);
    if (!isFinite(n) || n < 0) return '—';
    n = Math.round(n);
    if (n < 1000) return fmtInt(n) + ' tokens';
    var units = ['K', 'M', 'B', 'T'];
    var unit = -1;
    var value = n;
    while (value >= 1000 && unit < units.length - 1) {
      value /= 1000;
      unit++;
    }
    var text = (value >= 100 ? value.toFixed(0) : value.toFixed(1));
    if (Number(text) >= 1000 && unit < units.length - 1) {
      value /= 1000;
      unit++;
      text = (value >= 100 ? value.toFixed(0) : value.toFixed(1));
    }
    return text.replace(/\.0$/, '') + units[unit] + ' tokens';
  }
  function shortId(id) {
    var s = String(id || '');
    return s.length > 8 ? s.slice(0, 8) : s;
  }
  function send(action) {
    outbox.push(action);
  }
  function isDarkTheme() {
    var root = document.documentElement;
    var t = root.getAttribute('data-theme') || '';
    if (t === 'dark') return true;
    if (t === 'light') return false;
    if (root.classList.contains('dark')) return true;
    try { return window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches; } catch (_) { return false; }
  }

  // ---------- shadow layer ----------
  var host = el('div', { id: 'codex-plugin-host' });
  host.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483000;';
  var shadow = host.attachShadow ? host.attachShadow({ mode: 'open' }) : host;
  var styleEl = document.createElement('style');
  styleEl.textContent = typeof __CODEX_PLUGIN_CSS === 'string' ? __CODEX_PLUGIN_CSS : '';
  var layer = el('div', { id: 'cp-layer', 'data-theme': 'light' });
  var panel = el('aside', { id: 'cp-panel', hidden: true });
  var quick = el('div', { id: 'cp-quick', hidden: true, role: 'menu', 'aria-label': '选择供应商' });
  var modal = el('div', { id: 'cp-modal', hidden: true });
  var hud = el('div', { id: 'cp-hud', hidden: true, role: 'group', 'aria-label': '对话输出速度' });
  var toast = el('div', { id: 'cp-toast' });
  layer.appendChild(panel);
  layer.appendChild(quick);
  layer.appendChild(modal);
  layer.appendChild(hud);
  layer.appendChild(toast);
  shadow.appendChild(styleEl);
  shadow.appendChild(layer);

  function mountLayer() {
    if (!host.isConnected) {
      (document.body || document.documentElement).appendChild(host);
    }
  }

  // ---------- light-dom styles for the sidebar entry ----------
  var lightStyle = el('style', { 'data-codex-plugin-style': '1' });
  lightStyle.textContent = [
    '[data-codex-plugin-entry]{cursor:pointer;}',
    '[data-codex-plugin-entry] .cp-entry-badge{margin-left:auto;flex:0 0 auto;font-size:10.5px;line-height:16px;padding:0 6px;border-radius:999px;white-space:nowrap;font-variant-numeric:tabular-nums;background:rgba(127,127,127,0.16);color:inherit;opacity:0.78;font-weight:500;}',
    '[data-codex-plugin-entry] .cp-entry-badge:empty{display:none;}',
    '[data-sidebar-collapsed] [data-codex-plugin-entry] .cp-entry-badge{display:none;}',
    '[data-codex-plugin-entry] .cp-entry-label{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}',
  ].join('\n');

  // ---------- sidebar entry ----------
  var entryEl = null;
  var entryBadge = null;
  var entryAnchor = null;

  function findPluginsItem() {
    var root = document.querySelector('[data-sidebar-navigation-root]') || document;
    var links = root.querySelectorAll('a[href="/plugins"], a[href$="/plugins"]');
    for (var i = 0; i < links.length; i++) {
      var dest = links[i].closest('[data-sidebar-destination]') || links[i];
      if (dest && dest.getClientRects && dest.getClientRects().length > 0) return dest;
    }
    var items = root.querySelectorAll('[data-sidebar-destination]');
    for (var j = 0; j < items.length; j++) {
      var txt = (items[j].textContent || '').replace(/\s+/g, ' ').trim().toLowerCase();
      if (txt === 'plugins' || txt === '插件') return items[j];
      var link = items[j].querySelector('a[href="/plugins"]');
      if (link) return items[j];
    }
    return null;
  }

  function buildEntry(template) {
    var node = template.cloneNode(true);
    var attrs = node.attributes;
    for (var i = attrs.length - 1; i >= 0; i--) {
      var name = attrs[i].name;
      if (name === 'class') continue;
      if (name === 'href') { node.removeAttribute(name); continue; }
      if (name === 'type' || name === 'disabled') continue;
      node.removeAttribute(name);
    }
    if (node.tagName === 'A') {
      // Keep an <a>-like element but prevent navigation via click handler below.
      node.setAttribute('role', 'button');
      node.setAttribute('tabindex', '0');
    }
    node.setAttribute('data-codex-plugin-entry', '1');
    node.setAttribute('title', 'Codex 插件 — 每对话供应商 / 速度 / CC Switch 导入');
    // Replace label text with our own label and append the speed badge.
    var walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT, null);
    var replaced = false;
    var textNodes = [];
    while (walker.nextNode()) {
      var tn = walker.currentNode;
      if (tn.parentElement && tn.parentElement.closest && tn.parentElement.closest('svg')) continue;
      var txt = (tn.nodeValue || '').trim().toLowerCase();
      if (!txt) continue;
      textNodes.push(tn);
      if (txt === 'plugins' || txt === '插件' || txt === 'skills' || txt === '技能' || txt === 'skills & apps' || txt === '插件与应用') {
        tn.nodeValue = 'Codex 插件';
        replaced = true;
        break;
      }
    }
    if (!replaced) {
      var best = null;
      var bestLen = 0;
      for (var t = 0; t < textNodes.length; t++) {
        var len = (textNodes[t].nodeValue || '').trim().length;
        if (len > bestLen) { best = textNodes[t]; bestLen = len; }
      }
      if (best) { best.nodeValue = 'Codex 插件'; replaced = true; }
      if (!replaced) node.appendChild(document.createTextNode('Codex 插件'));
    }
    var badge = el('span', { class: 'cp-entry-badge' });
    var row = node.querySelector('.gap-nav-row-content') || node.querySelector('div');
    if (row) row.appendChild(badge); else node.appendChild(badge);
    node.addEventListener('click', function (ev) {
      ev.preventDefault();
      ev.stopPropagation();
      togglePanel();
    }, true);
    node.addEventListener('keydown', function (ev) {
      if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); togglePanel(); }
    }, true);
    return { node: node, badge: badge };
  }

  function ensureEntry() {
    try {
      mountLayer();
      if (!lightStyle.isConnected) (document.head || document.documentElement).appendChild(lightStyle);
      var plugins = entryEl && entryEl.isConnected && entryAnchor && entryAnchor.nextElementSibling === entryEl
        ? entryAnchor : findPluginsItem();
      if (!plugins) return;
      entryAnchor = plugins;
      if (!entryEl) {
        var built = buildEntry(plugins);
        entryEl = built.node;
        entryBadge = built.badge;
      }
      if (plugins.nextElementSibling !== entryEl) {
        plugins.insertAdjacentElement('afterend', entryEl);
      }
      if (!entryEl.isConnected) {
        plugins.insertAdjacentElement('afterend', entryEl);
      }
      // Cloned visual state: keep our entry styled like an ordinary destination item.
      entryEl.classList.toggle('cp-entry-self', true);
      updateEntryBadge();
    } catch (_) { /* never break the host UI */ }
  }

  function totalSpeed(st) {
    var tasks = st.activeThreads || [];
    var total = 0, sampled = 0;
    for (var task of tasks) {
      if (task.sampled === false || !Number.isFinite(task.rate) || task.rate < 0) continue;
      total += task.rate;
      sampled++;
    }
    var provisional = tasks.filter(function (task) {
      return task.sampled !== false && Number.isFinite(task.rate) && task.rate >= 0 && task.provisional;
    }).length;
    var title = tasks.length ? tasks.length + ' 个任务的合计输出速度' : '当前没有运行中的任务';
    if (sampled < tasks.length) title += '，其中 ' + (tasks.length - sampled) + ' 个等待首批数据';
    if (provisional) title += '，其中 ' + provisional + ' 个为流式估算，完成后校准';
    return { value: sampled ? (provisional ? '~' : '') + fmtRate(total) : tasks.length ? '…' : '—',
      count: tasks.length, title: title };
  }

  function updateEntryBadge() {
    if (!entryBadge) return;
    var st = state;
    var text = '';
    var title = '';
    if (st && (!st.prefs || st.prefs.entrySpeedVisible !== false)) {
      var total = totalSpeed(st);
      text = total.value + ' tok/s';
      title = total.title;
    }
    if (entryBadge.title !== title) entryBadge.title = title;
    if (entryBadge.textContent !== text) entryBadge.textContent = text;
  }

  // ---------- current thread detection ----------
  function threadKey(value) {
    var key = String(value || '').trim().toLowerCase().replace(/^(?:codex:thread:)?local:(?:local:)?/, '');
    if (UUID_RE.test(key)) return key;
    if (key.startsWith('client-new-thread:') && UUID_RE.test(key.slice('client-new-thread:'.length))) return key;
    return '';
  }

  function visible(node) {
    return !!node && (!node.getClientRects || node.getClientRects().length > 0);
  }

  // Read only the visible composer trigger. Open menus and hidden sizing
  // layers also contain labels for models and efforts that aren't selected.
  function readPicker() {
    var triggers = document.querySelectorAll('[data-composer-navigation-target="reasoning"]');
    for (var trigger of triggers) {
      if (!visible(trigger)) continue;
      var label = trigger.querySelector('[data-model-selection-label]');
      var model = label && label.getAttribute('data-model-selection-label');
      var effort = trigger.getAttribute('data-selected-reasoning-effort');
      if (!model && !effort) continue;
      var text = label && (label.textContent || '').trim();
      var effortText = '';
      for (var option of trigger.querySelectorAll('[data-reasoning-effort]')) {
        if (option.getAttribute('data-reasoning-effort') === effort) {
          effortText = (option.textContent || '').trim();
          if (effortText) break;
        }
      }
      return { model: text || model || '', reasoningEffort: effortText || effort || '' };
    }
    return {};
  }

  function detectThread() {
    // A client-new-thread UUID is a UI identity, not a request/rollout ID.
    var pending = { id: '', pending: true };
    var remote = { id: '', pending: true, remote: true };
    var draft = { id: '', title: '' };
    var result = { id: '', clientThreadId: '', title: '' };
    function add(key) {
      var field = UUID_RE.test(key) ? 'id' : 'clientThreadId';
      if (!key || (result[field] && result[field] !== key)) return false;
      result[field] = key;
      return true;
    }
    try {
      // Even the silent loading state has a hidden marker. The old composer
      // and sidebar selection can still be mounted during this transition.
      if (document.querySelector('[data-thread-opening-pending]')) return pending;
      var route = String(location.pathname || '') + String(location.hash || '');
      var match = /(?:^|[/#])local\/([^/?#]+)/i.exec(route);
      var hostParam = /[?&]hostId=([^&#]+)/.exec(String(location.search || '') + String(location.hash || ''));
      if (hostParam && decodeURIComponent(hostParam[1]) !== 'local') return remote;
      var isDraft = /(?:^|[/#])(?:local\/)?(?:new|home|draft|new-conversation|panel-new-conversation)\/?(?:[?#]|$)/i.test(route);
      if (match && !isDraft && !add(threadKey(decodeURIComponent(match[1])))) return pending;

      var home = document.querySelector('[data-codex-composer-root][data-composer-placement="home"]');
      var history = visible(document.querySelector('[data-local-conversation-user-anchor], [data-thread-user-message-navigation-content]'));
      result.hasMessages = history;
      var homeVisible = visible(home);
      var unknown = false;
      var elements = document.querySelectorAll('[data-above-composer-conversation-id]');
      for (var el of elements) {
        // Codex renders an empty:hidden portal even when its composer is visible.
        var root = el.closest && el.closest('[data-codex-composer-root]');
        if (!visible(root || el)) continue;
        var raw = el.getAttribute('data-above-composer-conversation-id');
        if (/^(?:local:)?(?:new|draft|new-conversation|panel-new-conversation)$/i.test(raw)) {
          isDraft = true;
          continue;
        }
        var key = threadKey(raw);
        if (!key) { if (raw) unknown = true; continue; }
        if (!add(key)) return pending;
      }
      if (unknown) return pending;
      if ((homeVisible || isDraft) && !history && !result.id && (!match || isDraft)) {
        return result.clientThreadId ? result : draft;
      }
      if (isDraft && (result.id || history)) return pending;

      // Only active/selected rows and rows matching the visible composer can
      // contribute. Avoid reading every attribute of every virtualized row.
      var filters = ['[data-app-action-sidebar-thread-active="true"]', '[aria-current="page"]', '[data-active="true"]',
        '[data-app-action-sidebar-thread-selected="true"]', '[aria-selected="true"]', '[data-selected="true"]'];
      for (var identity of [result.id, result.clientThreadId]) {
        if (!identity) continue;
        filters.push('[data-app-action-sidebar-thread-id$="' + identity + '" i]', '[data-sidebar-archive-thread-id$="' + identity + '" i]');
      }
      var rows = document.querySelectorAll('[data-app-action-sidebar-thread-id]:is(' + filters.join(',') + ')');
      var active = new Map(), selected = new Map();
      for (var row of rows) {
        var kind = row.getAttribute('data-app-action-sidebar-thread-kind');
        var hostId = row.getAttribute('data-app-action-sidebar-thread-host-id');
        var isActive = row.getAttribute('data-app-action-sidebar-thread-active') === 'true' ||
          row.getAttribute('aria-current') === 'page' || row.getAttribute('data-active') === 'true';
        var rowKey = threadKey(row.getAttribute('data-app-action-sidebar-thread-id'));
        var archived = threadKey(row.getAttribute('data-sidebar-archive-thread-id'));
        if ((hostId && hostId !== 'local') || (kind && kind !== 'local') || (!rowKey && !archived)) {
          if (isActive && hostId && hostId !== 'local') return remote;
          if (isActive) unknown = true;
          continue;
        }
        var title = row.getAttribute('data-app-action-sidebar-thread-title') || row.getAttribute('title') || '';
        if (result.id || result.clientThreadId) {
          if ([rowKey, archived].some(function (id) { return id && (id === result.id || id === result.clientThreadId); })) {
            if ((rowKey && !add(rowKey)) || (archived && !add(archived))) return pending;
            result.title = title;
          }
          continue;
        }
        var info = { rowKey: rowKey, archived: archived, title: title };
        if (isActive) active.set(archived || rowKey, info);
        else if (row.getAttribute('data-app-action-sidebar-thread-selected') === 'true' ||
                 row.getAttribute('aria-selected') === 'true' || row.getAttribute('data-selected') === 'true') {
          selected.set(archived || rowKey, info);
        }
      }
      if (result.id || result.clientThreadId) return result;
      var candidates = active.size ? active : selected;
      if (candidates.size > 1 || unknown) return pending;
      if (candidates.size === 1) {
        var item = candidates.values().next().value;
        if ((item.rowKey && !add(item.rowKey)) || (item.archived && !add(item.archived))) return pending;
        result.title = item.title;
        return result;
      }
      if (history || visible(document.querySelector('[data-local-conversation-item-target-ids], [data-thread-title-trigger]'))) return pending;
    } catch (_) { return pending; }
    return draft;
  }

  function sameSelection(info) {
    if (!state || state.pending || info.pending) return false;
    if (info.clientThreadId && info.clientThreadId !== state.clientThreadId) return false;
    if (info.id) return info.id === state.threadId;
    return info.clientThreadId ? !!state.threadId || (state.clientDraft && !info.hasMessages) : !state.threadId && !state.clientThreadId;
  }

  // ---------- panel rendering ----------
  function providerNameOf(st, id) {
    if (!st || !st.providers) return '';
    for (var i = 0; i < st.providers.length; i++) if (st.providers[i].id === id) return st.providers[i].name;
    return id || '';
  }
  function effectiveProviderId(st) {
    if (!st) return '';
    return st.bindingProviderId || st.defaultProviderId || '__original__';
  }
  function findProvider(st, id) {
    if (!st || !st.providers) return null;
    for (var i = 0; i < st.providers.length; i++) if (st.providers[i].id === id) return st.providers[i];
    return null;
  }
  function providerProfile(st, provider) {
    var overrides = provider && provider.followCodex === false ? provider : {};
    var defaults = st.codexDefaults || st.speed || {};
    var effort = ui.picker.reasoningEffort || (ui.picker.model ? '' : defaults.reasoningEffort);
    return {
      model: overrides.model || ui.picker.model || defaults.model || '跟随 Codex',
      reasoningEffort: overrides.reasoningEffort || effort || '默认',
    };
  }
  function currentProfile(st) {
    return providerProfile(st, findProvider(st, effectiveProviderId(st)));
  }
  function tag(text, cls) {
    return '<span class="cp-tag ' + (cls || '') + '">' + esc(text) + '</span>';
  }
  var icons = {
    check: 'M5 12.5l4.5 4.5L19 7',
    close: 'M6 6l12 12M18 6L6 18',
    add: 'M5 12h14M12 5v14',
    arrow: 'M4 12h15m-6-6 6 6-6 6',
    chevron: 'M6 9l6 6 6-6',
    refresh: 'M20 10a8 8 0 1 0-.8 6M20 4v6h-6',
    layers: 'M12 3 2 8l10 5 10-5zM2 12l10 5 10-5M2 16l10 5 10-5',
    server: 'M5 3.5h14a2 2 0 0 1 2 2V8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5.5a2 2 0 0 1 2-2ZM5 14h14a2 2 0 0 1 2 2v2.5a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V16a2 2 0 0 1 2-2ZM7 6.8h.5M7 17.2h.5',
  };
  function icon(name, size) {
    return '<svg aria-hidden="true" width="' + size + '" height="' + size + '" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="' +
      (name === 'check' ? 3 : 1.8) + '" stroke-linecap="round" stroke-linejoin="round"><path d="' + icons[name] + '"/></svg>';
  }
  function providerIcon(p) {
    return '<span class="cp-provider-icon">' + icon(p.isOriginal ? 'layers' : 'server', 18) + '</span>';
  }
  function sourceLabel(src) {
    if (src === 'original') return '原配置';
    if (src === 'manual') return '手动';
    if (src && src.indexOf('ccswitch') === 0) return 'CC Switch';
    if (src === 'config') return 'config.toml';
    return src || '';
  }

  function providerCardHtml(st, p) {
    var isBound = st.threadId && st.bindingProviderId === p.id;
    var effectiveId = effectiveProviderId(st);
    var isEffective = effectiveId === p.id;
    var isDefault = st.defaultProviderId === p.id;
    var defaultId = st.defaultProviderId || '__original__';
    var source = p.mergedCcSwitch ? '原配置 + CC Switch' : sourceLabel(p.source);
    var status = '';
    if (isEffective && st.threadId) status = isDefault ? '当前 · 新对话默认' : '当前对话';
    else if (isDefault) status = '新对话默认';
    if (p.id === st.pendingProviderId) status = '待切换';
    var keyLine = p.kind === 'forward'
      ? '使用 Codex 当前登录凭据原样透传'
      : ('Key: ' + esc(p.maskedKey || '（未设置）'));
    var profile = providerProfile(st, p);
    var overrideLine = '<span>' + (p.followCodex === false ? '自定义' : '跟随 Codex') + '</span>' +
      '<span>模型 ' + esc(profile.model) + '</span><span>思考强度 ' + esc(profile.reasoningEffort) + '</span>';
    var actions = [];
    if (st.threadId) {
      if (st.pendingProviderId && isEffective) {
        actions.push('<button class="cp-btn" data-cp-action="bind-thread" data-id="' + esc(p.id) + '">取消待切换</button>');
      } else if (isBound) {
        if (defaultId !== p.id) {
          var defName = providerNameOf(st, defaultId) || '默认';
          actions.push('<button class="cp-btn" data-cp-action="bind-thread" data-id="">恢复默认（' + esc(defName) + '）</button>');
        }
      } else if (!isEffective && p.id !== st.pendingProviderId) {
        actions.push('<button class="cp-btn primary" data-cp-action="bind-thread" data-id="' + esc(p.id) + '">切换到此供应商</button>');
      }
    }
    if (!isDefault) {
      actions.push('<button class="cp-btn' + (st.threadId ? '' : ' primary') + '" data-cp-action="set-default-provider" data-id="' + esc(p.id) + '" title="之后新建的对话默认使用该供应商">设为新对话默认</button>');
    }
    if (p.isOriginal || p.source === 'config') {
      actions.push('<button class="cp-btn" data-cp-action="edit-provider" data-id="' + esc(p.id) + '">编辑模型</button>');
    } else {
      actions.push('<button class="cp-btn" data-cp-action="edit-provider" data-id="' + esc(p.id) + '">编辑</button>');
      actions.push('<button class="cp-btn danger" data-cp-action="delete-provider" data-id="' + esc(p.id) + '">删除</button>');
    }
    return '<div class="cp-card cp-provider' + (isEffective ? ' cp-active' : '') + '" data-provider-card="' + esc(p.id) + '">' +
      '<div class="cp-provider-head">' + providerIcon(p) +
      '<div class="cp-provider-info"><div class="cp-name" title="' + esc(p.name) + '">' + esc(p.name) + '</div>' +
      '<div class="cp-sub" title="' + esc(p.baseUrl || p.host) + '">' + esc(p.host || p.baseUrl) + '</div></div>' +
      (status ? tag(status, isEffective ? 'accent' : '') : '') + '</div>' +
      '<div class="cp-provider-meta"><span>' + esc(source) + '</span>' + overrideLine + '<span>' + keyLine + '</span></div>' +
      (actions.length ? '<div class="cp-actions">' + actions.join('') + '</div>' : '') +
      '</div>';
  }

  function editorHtml(st) {
    if (!ui.editing) return '';
    var isNew = ui.editing === 'new';
    var modelOnly = ui.editing === '__original__' || ui.editing.startsWith('cfg:');
    var d = ui.draft;
    var efforts = [
      ['', '跟随 Codex 当前设置'],
      ['minimal', 'minimal（最低）'],
      ['low', 'low（低）'],
      ['medium', 'medium（中）'],
      ['high', 'high（高）'],
      ['xhigh', 'xhigh（超高）'],
      ['max', 'max（最大）'],
    ];
    var currentEffort = d.reasoningEffort || '';
    if (currentEffort && !efforts.some(function (item) { return item[0] === currentEffort; })) {
      efforts.push([currentEffort, currentEffort]);
    }
    var effortOptions = efforts.map(function (item) {
      return '<option value="' + esc(item[0]) + '"' + (item[0] === currentEffort ? ' selected' : '') + '>' + esc(item[1]) + '</option>';
    }).join('');
    var header = modelOnly ? '编辑模型设置' : (isNew ? '添加供应商' : '编辑供应商');
    return '<div class="cp-card cp-active" data-cp-editor="1">' +
      '<div class="cp-name" style="margin-bottom:8px;">' + header + '</div>' +
      (modelOnly
        ? '<div class="cp-hint" style="margin:0 0 8px;">名称、地址和密钥来自 config.toml。</div>'
        : '<div class="cp-input-row"><label>名称</label><input type="text" data-cp-field="name" placeholder="例如：公司中转" value="' + esc(d.name) + '"></div>' +
          '<div class="cp-input-row"><label>Base URL</label><input type="text" data-cp-field="baseUrl" placeholder="https://example.com 或 https://example.com/v1" value="' + esc(d.baseUrl) + '"></div>' +
          '<div class="cp-input-row"><label>API Key</label><input type="password" data-cp-field="apiKey" placeholder="' + (isNew ? 'sk-…' : '留空则保持不变') + '" value="' + esc(d.apiKey) + '"></div>') +
      '<div class="cp-pref-row cp-follow"><label><input type="checkbox" role="switch" data-cp-field="followCodex"' +
        (d.followCodex ? ' checked' : '') + '>跟随 Codex 的模型和思考强度</label></div>' +
      (d.followCodex ? '<div class="cp-hint">使用输入框当前选择。需要指定 DeepSeek 等模型时，请关闭此开关。</div>' :
        '<div class="cp-input-row"><label>模型</label><input type="text" data-cp-field="model" placeholder="留空跟随 Codex 当前模型" value="' + esc(d.model || '') + '"></div>' +
        '<div class="cp-input-row"><label>思考强度</label><select data-cp-field="reasoningEffort">' + effortOptions + '</select></div>' +
        '<div class="cp-hint">仅覆盖已填写的选项，留空的选项沿用 Codex 当前设置。</div>') +
      '<div class="cp-actions">' +
      '<button class="cp-btn primary" data-cp-action="save-provider">保存</button>' +
      '<button class="cp-btn" data-cp-action="cancel-edit">取消</button>' +
      '</div></div>';
  }

  function selectedCcIds(st) {
    return ((st.ccSwitch && st.ccSwitch.items) || [])
      .filter(function (it) { return it.selectable && ui.importChecked[it.id]; })
      .map(function (it) { return it.id; });
  }
  function importLabel(count) {
    return count ? '导入所选（' + count + '）' : '导入所选';
  }
  function ccSwitchHtml(st) {
    var cc = st.ccSwitch;
    var html = '<div class="cp-section-head"><button class="cp-disclosure" data-cp-action="cc-toggle" aria-expanded="' +
      ui.ccOpen + '">' + icon('chevron', 15) + '从 CC Switch 导入</button>';
    if (!ui.ccOpen) return html + '</div>';
    if (cc && cc.available) html += '<button class="cp-link" data-cp-action="cc-preview">' + icon('refresh', 15) + '刷新列表</button>';
    html += '</div>';
    if (!cc) {
      return html + '<div class="cp-sub" role="status">正在读取 CC Switch 供应商…</div>';
    }
    if (!cc.available) {
      html += '<div class="cp-card"><div class="cp-sub cp-error">' + esc(cc.error || '无法读取 CC Switch 数据库') + '</div>' +
        '<div class="cp-actions"><button class="cp-btn" data-cp-action="cc-preview">重试</button></div></div>';
      return html;
    }
    var selected = selectedCcIds(st).length;
    var items = cc.items || [];
    if (items.length === 0) {
      html += '<div class="cp-card"><div class="cp-sub">CC Switch 中没有 Codex 供应商。</div></div>';
      return html;
    }
    html += '<div class="cp-check-list">';
    for (var i = 0; i < items.length; i++) {
      var it = items[i];
      var checked = !!ui.importChecked[it.id] && it.selectable;
      var tags = [];
      if (it.matchesOriginal) tags.push(tag('已与原配置合并', 'ok'));
      if (!it.importable) tags.push(tag('不可导入', 'warn'));
      else if (it.changed) tags.push(tag('有更新', 'accent'));
      else if (it.alreadyImported && !it.matchesOriginal) tags.push(tag('已导入', 'ok'));
      var sub = it.importable
        ? esc(it.baseUrl || '') + (it.followCodex !== false ? ' · 跟随 Codex' :
          (it.model ? ' · ' + esc(it.model) : '') + (it.reasoningEffort ? ' · 思考强度 ' + esc(it.reasoningEffort) : ''))
        : esc(it.reason || '');
      html += '<label class="cp-check-item' + (it.selectable ? '' : ' disabled') + '">' +
        '<input type="checkbox" data-cp-field="cc-item" data-id="' + esc(it.id) + '"' + (checked ? ' checked' : '') + (it.selectable ? '' : ' disabled') + '>' +
        (it.selectable ? '<span class="cp-check-box">' + icon('check', 13) + '</span>' : '') +
        '<span class="cp-check-main"><span class="cp-between"><span class="cp-name">' + esc(it.name) + '</span><span class="cp-tags">' + tags.join('') + '</span></span>' +
        '<span class="cp-sub cp-muted" style="display:block;">' + sub + '</span></span></label>';
    }
    html += '</div>';
    html += '<div class="cp-actions"><button class="cp-btn primary" data-cp-action="cc-import" id="cp-cc-import-btn"' + (selected ? '' : ' disabled') + '>' + importLabel(selected) + '</button></div>';
    return html;
  }

  // Each conversation is measured against its own completed-request average.
  var bands = {
    high: { symbol: '↑', label: '高于均速' },
    near: { symbol: '≈', label: '接近均速' },
    low: { symbol: '↓', label: '低于均速' },
    unknown: { symbol: '', label: '' },
  };
  function speedBand(rate, avg) {
    if (!(avg > 0) || !Number.isFinite(rate)) return 'unknown';
    var ratio = rate / avg;
    return ratio > 1.1 ? 'high' : ratio < 0.9 ? 'low' : 'near';
  }

  function sparkline(sp, key) {
    var values = sp.trend || [];
    var avg = sp.avg > 0 ? sp.avg : 0;
    var peak = Math.max(avg * 1.25, ...values, 0.01);
    function y(rate) { return +(29 - 26 * rate / peak).toFixed(2); }
    var chart = '';
    var stroke = 'var(--cp-text-3)';
    if (avg) {
      // A vertical gradient with sharp stops splits even a single steep
      // segment exactly where it crosses the two comparison thresholds.
      var high = y(1.1 * avg), low = y(0.9 * avg);
      chart = '<defs><linearGradient id="' + key + '" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="0" y2="32">' +
        '<stop offset="' + high / 32 + '" stop-color="var(--cp-ok)"/><stop offset="' + high / 32 + '" stop-color="var(--cp-accent)"/>' +
        '<stop offset="' + low / 32 + '" stop-color="var(--cp-accent)"/><stop offset="' + low / 32 + '" stop-color="var(--cp-danger)"/>' +
        '</linearGradient></defs><path class="cp-mean" d="M0 ' + y(avg) + 'H100"/>';
      stroke = 'url(#' + key + ')';
    }
    if (values.length) {
      var points = values.map(function (v, i) {
        return (values.length === 1 ? 96 : +(3 + 93 * i / (values.length - 1)).toFixed(1)) + ',' + y(v);
      });
      var last = values[values.length - 1];
      chart += '<polyline stroke="' + stroke + '" points="' + points.join(' ') + '"/>' +
        '<circle class="cp-' + speedBand(last, avg) + '" cx="96" cy="' + y(last) + '" r="2.7" fill="currentColor"/>';
    }
    return '<svg class="cp-trend" aria-hidden="true" viewBox="0 0 100 32" preserveAspectRatio="none">' + chart + '</svg>';
  }

  function latencySparkline(sp, key) {
    var raw = Array.isArray(sp.firstTokenTrend) ? sp.firstTokenTrend : [];
    var values = raw.filter(function (v) { return Number.isFinite(v) && v >= 0; });
    if (!values.length && Number.isFinite(sp.firstTokenMs) && sp.firstTokenMs >= 0) values = [sp.firstTokenMs];
    if (!values.length) return '';
    var sum = 0;
    for (var i = 0; i < values.length; i++) sum += values[i];
    var mean = sum / values.length;
    var peak = Math.max(mean * 1.25, Math.max.apply(null, values), 1);
    function y(ms) { return +(29 - 26 * ms / peak).toFixed(2); }
    var chart = '';
    var stroke = 'var(--cp-text-3)';
    if (mean > 0) {
      // Lower latency is faster: the top half is red and the bottom half green.
      var slow = y(1.1 * mean), fast = y(0.9 * mean);
      chart = '<defs><linearGradient id="' + key + '" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="0" y2="32">' +
        '<stop offset="' + slow / 32 + '" stop-color="var(--cp-danger)"/><stop offset="' + slow / 32 + '" stop-color="var(--cp-accent)"/>' +
        '<stop offset="' + fast / 32 + '" stop-color="var(--cp-accent)"/><stop offset="' + fast / 32 + '" stop-color="var(--cp-ok)"/>' +
        '</linearGradient></defs><path class="cp-mean" d="M0 ' + y(mean) + 'H100"/>';
      stroke = 'url(#' + key + ')';
    }
    if (values.length > 1) {
      var points = values.map(function (v, index) {
        return +(3 + 93 * index / (values.length - 1)).toFixed(1) + ',' + y(v);
      });
      chart += '<polyline stroke="' + stroke + '" points="' + points.join(' ') + '"/>';
    }
    var last = values[values.length - 1];
    var ratio = mean > 0 ? last / mean : 1;
    var band = ratio < 0.9 ? 'cp-high' : ratio > 1.1 ? 'cp-low' : 'cp-near';
    chart += '<circle class="' + band + '" cx="96" cy="' + y(last) + '" r="2.7" fill="currentColor"/>';
    return '<svg class="cp-trend cp-latency-trend" aria-hidden="true" viewBox="0 0 100 32" preserveAspectRatio="none" title="首字耗时走势，越低越快">' +
      chart + '</svg>';
  }

  function totalsHtml(sp) {
    var hasTokens = Number.isFinite(sp.totalTokens) && sp.totalTokens >= 0;
    var hasMs = Number.isFinite(sp.totalMs) && sp.totalMs >= 0;
    if (!hasTokens && !hasMs) return '';
    var parts = [];
    if (hasTokens) parts.push('<span>累计 ' + fmtTokens(sp.totalTokens) + '</span>');
    if (hasMs) parts.push('<span>总耗时 ' + fmtDuration(sp.totalMs) + '</span>');
    var tip = '本对话累计使用 ' + (hasTokens ? fmtTokens(sp.totalTokens) : '未知') +
      '，总耗时 ' + (hasMs ? fmtDuration(sp.totalMs) : '未知');
    return '<span class="cp-conversation-totals" title="' + esc(tip) + '">' + parts.join('') + '</span>';
  }

  function contextRing(sp) {
    var known = Number.isFinite(sp.contextWindow) && sp.contextWindow > 0 && Number.isFinite(sp.contextLeft);
    var used = known ? Math.min(sp.contextWindow, Math.max(0, sp.contextWindow - sp.contextLeft)) : 0;
    var pct = known ? Math.min(100, Math.max(0, +(100 * used / sp.contextWindow).toFixed(1))) : 0;
    var tone = pct >= 90 ? 'danger' : pct >= 80 ? 'warn' : pct >= 50 ? 'ok' : 'accent';
    var stroke = tone === 'warn' ? 'var(--cp-context-warn)' : 'var(--cp-' + tone + ')';
    var shown = known ? Math.max(0, Math.min(100, Math.floor(pct))) : '—';
    var label = known ? '已用上下文 ' + pct + '%（' + fmtInt(used) + ' / ' +
      fmtInt(sp.contextWindow) + ' tokens）' : '暂无上下文用量';
    var circle = '<circle cx="16" cy="16" r="13" pathLength="100" ';
    var active = sp.running && !sp.completedAt && !sp.loading;
    var motion = active ? ' data-cp-ring="' + esc(sp.id) + '"' : '';
    var className = known ? 'cp-context cp-context-' + tone : 'cp-context cp-context-unknown';
    return '<span class="' + className + '"' + motion + ' title="' + label + '" aria-label="' + label + '" role="img">' +
      '<svg width="28" height="28" viewBox="0 0 32 32" fill="none" stroke-width="3" aria-hidden="true">' +
      circle + 'stroke="var(--cp-border-strong)"' + (known ? '' : ' stroke-dasharray="10 10"') +
      (active && !pct ? ' class="cp-ring-wait"' : '') + '/>' +
      (known ? circle + 'transform="rotate(-90 16 16)" stroke="' + stroke + '" stroke-dasharray="' + pct + ' 100"' +
        (active && pct ? ' class="cp-ring-fill" style="--cp-used:' + pct + '"' : '') + '/>' : '') +
      '</svg><span class="cp-context-value" aria-hidden="true">' + shown + '</span></span>';
  }

  function requestProfileHtml(sp, current) {
    var model = String(sp.model || '').trim();
    var effort = String(sp.reasoningEffort || '').trim();
    if (!model && !effort) return '';
    var parts = [];
    if (model) parts.push('模型 ' + model);
    parts.push('思考 ' + (effort || '默认'));
    var label = parts.join(' · ');
    return '<span class="cp-request-profile" title="' + (current ? '当前选择' : '实际请求') + ' · ' + esc(label) + '">' + esc(label) + '</span>';
  }

  function threadProviderHtml(st, binding) {
    var provider = findProvider(st, binding || st.defaultProviderId || '__original__');
    var name = provider ? provider.name : '供应商不可用';
    var label = (binding ? '供应商 ' : '默认供应商 ') + name;
    return '<span class="cp-thread-provider" title="' + esc(label) + '">' + icon('layers', 13) +
      '<span>' + esc(name) + '</span></span>';
  }

  function speedRow(st, sp, scope) {
    var current = sp.id === st.threadId;
    var title = (current && (ui.threadTitle || st.threadTitle)) || sp.title || '对话 ' + shortId(sp.id) + '…' + sp.id.slice(-4);
    var live = sp.running && sp.sampled !== false && Number.isFinite(sp.rate);
    var provisional = !!(live && sp.provisional);
    var rate = live ? (provisional ? '~' : '') + fmtRate(sp.rate) : sp.running || sp.loading ? '…' : '—';
    var avg = sp.avg > 0 ? fmtRate(sp.avg) : '—';
    var band = live && !provisional ? speedBand(sp.rate, sp.avg) : 'unknown';
    var status = sp.loading ? '读取中…' : sp.running ? (live ? (provisional ? '生成中 · 估算' : '生成中') : '等待采样') :
      sp.completedAt ? '已完成' : sp.archived ? '已归档' : '空闲';
    var output = sp.output != null ? '输出 ' + fmtInt(sp.output) : '';
    var meta = sp.loading || (sp.running && !live) ? status : output;
    var cache = Number.isFinite(sp.cacheHit) ? +(sp.cacheHit * 100).toFixed(1) + '%' : '—';
    var cacheLabel = (sp.cacheLast ? '最近一次请求' : '本对话累计') + '缓存命中率 ' + cache;
    var ms = sp.firstTokenMs;
    var measured = Number.isFinite(ms) && ms >= 0;
    var latency = !measured ? '—' : ms < 1000 ? ms + ' ms' : (ms / 1000).toFixed(2) + ' s';
    var latencyTip = '最近测得的首字耗时' + (measured ? ' ' + ms + ' ms' : '暂不可用') +
      '，从网关发出请求到收到首段正文、推理或工具参数；折线为历次请求首字耗时，越低越快（绿快红慢）';
    var totalsTip = Number.isFinite(sp.totalTokens) || Number.isFinite(sp.totalMs)
      ? '\n本对话累计 ' + fmtTokens(sp.totalTokens) + ' · 总耗时 ' + fmtDuration(sp.totalMs) : '';
    var tip = title + ' · ' + sp.id + '\n' + status + ' · ' +
      (provisional ? '~' + fmtRate(sp.rate) + ' tok/s（流式估算，完成后校准）' :
        rate + ' tok/s ' + bands[band].label) + ' · 请求均速 ' + avg + ' tok/s' + totalsTip +
      '\n虚线为请求均速/首字均线，点击定位到对话';
    var speedNumbers = sp.loading ? '<span class="cp-idle">' + status + '</span>' :
      sp.running ? '<span class="hud-speed cp-' + band + '">' + (bands[band].symbol ? bands[band].symbol + ' ' : '') +
        rate + '</span><span class="hud-avg">均 ' + avg + '</span>' :
      sp.avg > 0 ? '<span class="hud-avg cp-avg-main">均 ' + avg + '</span><span class="cp-idle">' + status + '</span>' :
      '<span class="cp-idle">' + status + '</span>';
    return '<button class="cp-speed-row" data-cp-action="open-thread" data-id="' + esc(sp.id) +
      '" title="' + esc(tip) + '"' + (current ? ' aria-current="true"' : '') + '>' +
      '<span class="cp-thread-title">' + (current ? tag('当前', 'accent') : '') +
      '<span class="cp-name">' + esc(title) + '</span>' +
      threadProviderHtml(st, sp.bindingProviderId || (current && st.bindingProviderId)) + '</span>' +
      '<span class="cp-thread-info"><span class="cp-thread-sub">' +
      contextRing(sp) + '<span title="' + cacheLabel + '">缓存 ' + cache + '</span>' +
      (meta ? '<span class="cp-output">· ' + esc(meta) + '</span>' : '') + '</span>' +
      totalsHtml(sp) +
      requestProfileHtml(current ? currentProfile(st) : sp, current) + '</span>' +
      '<span class="cp-request-stats">' +
      '<span class="cp-speed-chart">' + sparkline(sp, 'cp-line-' + scope + '-' + esc(sp.id)) + '</span>' +
      '<span class="cp-rates cp-' + band + '">' + speedNumbers + '</span>' +
      '<span class="cp-latency-chart">' + latencySparkline(sp, 'cp-lat-' + scope + '-' + esc(sp.id)) + '</span>' +
      '<span class="cp-latency-label" title="' + latencyTip + '">首字 ' + latency + '</span></span></button>';
  }

  function liveRows(st, scope) {
    var rows = '';
    if (st.threadId) rows += speedRow(st, Object.assign({ id: st.threadId }, st.speed), scope);
    else if (!st.pending) rows += '<div class="cp-draft-profile">' + requestProfileHtml(currentProfile(st), true) +
      threadProviderHtml(st, '') + '</div>';
    for (var t of st.activeThreads || []) {
      if (t.id !== st.threadId) rows += speedRow(st, Object.assign({ running: true }, t), scope);
    }
    if (scope === 'hud' && st.prefs?.recentVisible !== false && st.recentThreads?.length) {
      rows += '<button class="cp-recent-toggle" data-cp-action="fold-recent" aria-expanded="' + !ui.recentFolded +
        '">最近完成 · ' + st.recentThreads.length + icon('chevron', 13) + '</button>';
      if (!ui.recentFolded) {
        for (var recent of st.recentThreads) rows += speedRow(st, recent, scope);
      }
    }
    return rows ? '<div class="cp-live-list">' + rows + '</div>' : '';
  }

  function totalHtml(st) {
    var total = totalSpeed(st);
    return '<div class="cp-total" title="' + esc(total.title) + '"><span>合计</span><strong>' + total.value +
      '</strong><span>tok/s</span><span class="cp-count">' + total.count + ' 个生成中</span></div>';
  }

  function legendHtml() {
    return '<div class="cp-legend"><span>虚线 · 请求均速</span><span class="cp-high">↑ 高于</span>' +
      '<span class="cp-near">≈ ±10% 内</span><span class="cp-low">↓ 低于</span></div>';
  }

  function browseButton() {
    return '<button class="cp-link" data-cp-action="browse">全部对话' + icon('arrow', 14) + '</button>';
  }

  function statsHtml(st) {
    var h = '<div class="cp-section">' + totalHtml(st) +
      liveRows(st, 'panel') + legendHtml() +
      '<div class="cp-hint">速度按每次模型请求返回的输出 token 与请求耗时计算，工具执行和请求之间的等待不计入；流式期间以 ~ 显示估算速度，完成后用实际用量校准。首字折线为历次请求首字耗时，越低越快。</div>';
    if (st.threadId) {
      h += '<div class="cp-sub" style="margin-top:8px;">当前供应商：<b>' + esc(providerNameOf(st, effectiveProviderId(st)) || '—') +
        '</b>' + (st.bindingProviderId ? ' <span class="cp-muted">（已绑定）</span>' : '') + '</div>' +
        '<div class="cp-sub cp-muted">新对话默认：' + esc(providerNameOf(st, st.defaultProviderId || '__original__') || '—') + '</div>';
    }
    return h + '</div>';
  }

  function panelHtml(st, stats) {
    var h = '<div id="cp-stats">' + stats + '</div>';
    if (st.pending) return h + '<div class="cp-hint">' + esc(st.selectionError || '正在识别当前对话，暂时无法切换供应商。') + '</div>';
    h += '<div class="cp-section"><div class="cp-section-head"><div class="cp-section-title">' +
      (st.threadId ? '供应商' : '新对话供应商') + '</div>';
    if (!ui.editing) {
      h += '<button class="cp-link" data-cp-action="new-provider">' + icon('add', 16) + '添加供应商</button>';
    }
    h += '</div>';
    if (st.status && st.status.storeError) {
      h += '<div class="cp-card"><div class="cp-sub cp-error">数据初始化失败：' + esc(st.status.storeError) + '</div><div class="cp-hint">供应商切换与导入暂不可用，请重启 Codex或查看日志。</div></div>';
    }
    if (!st.threadId) h += '<div class="cp-section-note">发送前可更改默认供应商，首条消息发送后绑定。</div>';
    if (st.pendingProviderId) {
      h += '<div class="cp-hint">本轮结束或停止后切换到「' + esc(providerNameOf(st, st.pendingProviderId)) + '」。</div>';
    } else if (st.speed && st.speed.running) {
      h += '<div class="cp-hint">确认后将在本轮结束或停止后切换供应商。</div>';
    }
    if (ui.editing) {
      h += editorHtml(st);
    }
    var providers = st.providers || [];
    for (var i = 0; i < providers.length; i++) h += providerCardHtml(st, providers[i]);
    if (st.threadId) h += '<div class="cp-hint">切换只影响当前对话。新对话默认供应商可单独设置。</div>';
    h += '</div>';

    // CC Switch import
    h += '<div class="cp-section">' + ccSwitchHtml(st) + '</div>';

    // Preferences
    h += '<div class="cp-section"><div class="cp-section-title">显示</div><div class="cp-card">' +
      '<div class="cp-pref-row"><label><input type="checkbox" data-cp-field="pref-hud"' + (st.prefs && st.prefs.hudVisible ? ' checked' : '') + '> 显示悬浮速度条</label></div>' +
      '<div class="cp-pref-row"><label><input type="checkbox" role="switch" data-cp-field="pref-recent"' +
      (st.prefs?.recentVisible !== false ? ' checked' : '') + '> 悬浮窗显示最近完成的对话</label></div>' +
      '<div class="cp-pref-row cp-between cp-recent-limit"><span id="cp-recent-label">最近完成的对话数</span>' +
      '<div class="cp-recent-count" role="radiogroup" aria-labelledby="cp-recent-label">' +
      [1, 2, 3, 4, 5].map(function (n) {
        return '<label><input type="radio" name="cp-recent-count" data-cp-field="pref-recent-count" value="' + n + '"' +
          (n === (st.prefs?.recentCount || 2) ? ' checked' : '') + '><span>' + n + '</span></label>';
      }).join('') + '</div></div>' +
      '<div class="cp-pref-row"><label><input type="checkbox" data-cp-field="pref-entry"' + (!st.prefs || st.prefs.entrySpeedVisible !== false ? ' checked' : '') + '> 侧栏显示运行中任务的总速度</label></div>' +
      '</div></div>';

    // Status footer
    var status = st.status || {};
    var lines = [];
    if (status.gatewayOk) lines.push('本地网关 127.0.0.1:' + esc(status.gatewayPort) + ' 运行中');
    else if (status.gatewayError) lines.push('<span class="cp-error">网关异常：' + esc(status.gatewayError) + '</span>');
    if (status.overlayError) lines.push('<span class="cp-error">配置接管失败：' + esc(status.overlayError) + '</span>');
    if (status.storeError) lines.push('<span class="cp-error">数据初始化失败：' + esc(status.storeError) + '</span>');
    if (status.appVersion) lines.push('Codex ' + esc(status.appVersion) + ' · CodexPlugIn');
    return h + '<div class="cp-footer">' + lines.map(function (x) { return '<div>' + x + '</div>'; }).join('') + '</div>';
  }

  // Speed samples replace the row DOM. Resume each running ring on its own
  // timeline so frequent redraws never keep it near zero.
  var ringStarts = new Map();
  function syncContextRings(target) {
    var now = window.performance?.now() ?? Date.now();
    for (var ring of target.querySelectorAll?.('[data-cp-ring]') || []) {
      var id = ring.getAttribute('data-cp-ring');
      if (!ringStarts.has(id)) ringStarts.set(id, now);
      ring.style.setProperty('--cp-ring-delay', (ringStarts.get(id) - now) + 'ms');
    }
  }

  // Keep the list's scroll position and keyboard focus during speed updates.
  function updateSpeeds(target, html) {
    if (!target || target.__html === html) return;
    var list = target.querySelector('.cp-live-list');
    var focused = shadow.activeElement;
    var selector = '';
    if (focused && target.contains(focused) && focused.hasAttribute('data-cp-action')) {
      selector = '[data-cp-action="' + focused.getAttribute('data-cp-action') + '"]';
      if (focused.hasAttribute('data-id')) selector += '[data-id="' + focused.getAttribute('data-id') + '"]';
    }
    var top = list && list.scrollTop;
    target.innerHTML = html;
    syncContextRings(target);
    target.__html = html;
    if (top && (list = target.querySelector('.cp-live-list'))) list.scrollTop = top;
    if (selector) target.querySelector(selector)?.focus({ preventScroll: true });
  }

  function renderBrowse(force) {
    if (force) {
      panel.innerHTML = '<div class="cp-header"><span class="cp-title">全部对话</span><div class="cp-row">' +
        '<button class="cp-link" data-cp-action="settings">插件设置</button>' +
        '<button class="cp-close" data-cp-action="close-panel" aria-label="关闭面板">' + icon('close', 18) + '</button></div></div>' +
        '<div class="cp-body"><input type="text" maxlength="160" data-cp-field="search" placeholder="搜索对话标题或 ID" aria-label="搜索对话标题或 ID">' +
        '<div id="cp-results"></div></div>';
      panel.querySelector('[data-cp-field="search"]')?.focus();
    }
    var page = state.threadPage;
    var content = '<div class="cp-hint">正在读取对话…</div>';
    if (page && page.query === ui.browse.query && page.page === Math.min(ui.browse.page, page.pages - 1)) {
      content = page.items.map(function (t) { return speedRow(state, t, 'browse'); }).join('') ||
        '<div class="cp-empty-note">没有找到对话</div>';
      content += '<div class="cp-between cp-pager"><span class="cp-sub">共 ' + page.total + ' 个对话</span>' +
        '<div class="cp-row"><button data-cp-action="prev" class="cp-btn"' + (page.page ? '' : ' disabled') + '>上一页</button>' +
        '<span class="cp-sub">' + (page.page + 1) + ' / ' + page.pages + '</span>' +
        '<button data-cp-action="next" class="cp-btn"' + (page.page + 1 >= page.pages ? ' disabled' : '') + '>下一页</button></div></div>';
    }
    updateSpeeds(panel.querySelector('#cp-results'), totalHtml(state) + legendHtml() + content);
  }

  function renderPanel(force) {
    if (!panel || panel.hidden) return;
    if (!state) return;
    if (ui.browse) { renderBrowse(force); return; }
    var sig = JSON.stringify({
      threadId: state.threadId,
      pending: state.pending,
      queued: state.pendingProviderId,
      selectionError: state.selectionError,
      binding: state.bindingProviderId,
      def: state.defaultProviderId,
      providers: state.providers,
      profile: providerProfile(state, null),
      prefs: state.prefs,
      cc: ui.ccOpen && state.ccSwitch && state.ccRevision,
      status: state.status && {
        g: state.status.gatewayOk, ge: state.status.gatewayError, oe: state.status.overlayError,
        se: state.status.storeError, ready: state.status.ready, av: state.status.appVersion,
      },
      editing: ui.editing,
      running: !!(state.speed && state.speed.running),
    });
    var stats = statsHtml(state);
    if (!force && sig === ui.lastSig) {
      if (stats !== ui.lastStats) {
        var targetStats = panel.querySelector('#cp-stats');
        updateSpeeds(targetStats, stats);
        ui.lastStats = stats;
      }
      return;
    }
    ui.lastSig = sig;
    ui.lastStats = stats;

    var body = panel.querySelector('.cp-body');
    var scrollTop = body ? body.scrollTop : 0;
    var focusSelector = null;
    var selStart = null;
    var selEnd = null;
    try {
      var focused = shadow.activeElement;
      if (focused && panel.contains(focused) && focused.hasAttribute('data-cp-field')) {
        focusSelector = '[data-cp-field="' + focused.getAttribute('data-cp-field') + '"]';
        if (focused.type === 'radio') focusSelector += ':checked';
        selStart = focused.selectionStart;
        selEnd = focused.selectionEnd;
      }
    } catch (_) { /* ignore */ }

    panel.innerHTML =
      '<div class="cp-header"><span class="cp-title">插件设置</span>' +
      '<div class="cp-row">' + browseButton() +
      '<button class="cp-close" data-cp-action="close-panel" title="关闭" aria-label="关闭面板">' + icon('close', 18) + '</button></div></div>' +
      '<div class="cp-body">' + panelHtml(state, stats) + '</div>';
    syncContextRings(panel);
    var newBody = panel.querySelector('.cp-body');
    if (newBody) newBody.scrollTop = scrollTop;
    if (focusSelector) {
      try {
        var target = panel.querySelector(focusSelector);
        if (target && target.focus) {
          target.focus({ preventScroll: true });
          if (selStart !== null && target.setSelectionRange) target.setSelectionRange(selStart, selEnd);
        }
      } catch (_) { /* ignore */ }
    }
  }

  function togglePanel(open) {
    ui.panelOpen = open === undefined ? !ui.panelOpen : !!open;
    panel.hidden = !ui.panelOpen;
    if (ui.panelOpen) {
      toggleQuick(false);
      ui.lastSig = '';
      renderPanel(true);
    } else {
      ui.browse = null;
      ui.ccOpen = false;
    }
  }
  window.addEventListener('keydown', function (ev) {
    if (saving && ev.key === 'Enter') { ev.preventDefault(); ev.stopPropagation(); return; }
    if (ev.key !== 'Escape') return;
    if (pendingConfirm) { ev.stopPropagation(); closeConfirm(); return; }
    if (ui.quickOpen) { ev.stopPropagation(); toggleQuick(false); return; }
    if (ui.panelOpen) { ev.stopPropagation(); togglePanel(false); }
  }, true);

  // ---------- HUD quick switch popover ----------
  function quickHtml(st) {
    var sp = st.speed;
    var running = !!(sp && sp.running);
    var effId = effectiveProviderId(st);
    var threadText = ui.threadTitle || st.threadTitle || '对话 ' + shortId(st.threadId);
    var providers = st.providers || [];
    var rows = '';
    for (var i = 0; i < providers.length; i++) {
      var p = providers[i];
      var current = p.id === effId;
      var host = p.host || p.baseUrl || '';
      var source = p.mergedCcSwitch ? '原配置 + CC Switch' : sourceLabel(p.source);
      var tip = current && st.pendingProviderId ? '取消待切换' : p.name + ' · ' + source + ' · ' + (p.baseUrl || host);
      var profile = providerProfile(st, p);
      var quickOverride = ' · ' + profile.model + ' / ' + profile.reasoningEffort;
      rows += '<button class="cp-quick-item' + (current ? ' current' : '') + '" role="menuitemradio" aria-checked="' + current +
        '" data-cp-quick-provider="' + esc(p.id) + '" title="' + esc(tip) + '">' +
        providerIcon(p) + '<span class="cp-quick-info"><span class="cp-quick-name">' + esc(p.name) + (st.pendingProviderId === p.id ? ' · 待切换' : '') + '</span>' +
        '<span class="cp-quick-host">' + esc(host + quickOverride) + (p.mergedCcSwitch ? ' · 原配置' : '') + '</span></span>' +
        '<span class="cp-quick-radio">' + (current ? icon('check', 13) : '') + '</span></button>';
    }
    if (!rows) rows = '<div class="cp-quick-empty">暂无可用供应商，请打开详细面板添加。</div>';
    var hint = !st.threadId ? '确认后设为新对话默认' : (running ? '确认后下一轮生效' : '切换前需二次确认');
    if (st.pendingProviderId) hint = '选当前供应商可取消';
    var title = st.threadId ? '切换当前对话供应商' : '选择新对话供应商';
    return '<div class="cp-quick-head"><span class="cp-quick-title">' + title + '</span>' +
      '<button class="cp-close" data-cp-action="close-quick" aria-label="关闭">' + icon('close', 16) + '</button></div>' +
      (st.threadId ? '<div class="cp-quick-sub">' + esc(threadText) + '</div>' : '') +
      '<div class="cp-quick-list">' + rows + '</div>' +
      '<div class="cp-quick-foot"><span class="cp-quick-hint">' + esc(hint) + '</span>' +
      '<button class="cp-link" data-cp-action="open-panel">详细面板' + icon('arrow', 15) + '</button></div>';
  }

  function positionQuick() {
    if (quick.hidden) return;
    var rect = hud.getBoundingClientRect();
    var qw = quick.offsetWidth || 324;
    var qh = quick.offsetHeight || 220;
    var margin = 12;
    var left = Math.min(Math.max(margin, rect.right - qw), Math.max(margin, window.innerWidth - qw - margin));
    var top = rect.bottom + 10;
    if (top + qh > window.innerHeight - margin) top = Math.max(margin, rect.top - qh - 10);
    quick.style.left = left + 'px';
    quick.style.top = top + 'px';
  }

  function renderQuick(force) {
    if (quick.hidden || !state) return;
    var html = quickHtml(state);
    if (!force && quick.__html === html) return;
    quick.__html = html;
    quick.innerHTML = html;
    positionQuick();
  }

  function toggleQuick(open) {
    if (open !== false && state) {
      var context = detectThread();
      if (!sameSelection(context) || saving) return;
    }
    ui.quickOpen = open === undefined ? !ui.quickOpen : !!open;
    quick.hidden = !ui.quickOpen;
    hud.querySelector('.hud-provider')?.setAttribute('aria-expanded', String(ui.quickOpen));
    if (ui.quickOpen) {
      if (ui.panelOpen) togglePanel(false);
      quick.__html = '';
      renderQuick(true);
    }
  }

  quick.addEventListener('click', function (ev) {
    var target = ev.target && ev.target.closest ? ev.target.closest('[data-cp-action],[data-cp-quick-provider]') : null;
    if (!target) return;
    var action = target.getAttribute('data-cp-action');
    if (action === 'close-quick') { toggleQuick(false); return; }
    if (action === 'open-panel') {
      toggleQuick(false);
      togglePanel(true);
      return;
    }
    var pid = target.getAttribute('data-cp-quick-provider');
    if (!pid) return;
    var st = state || {};
    if (effectiveProviderId(st) === pid ? !st.pendingProviderId : pid === st.pendingProviderId) return;
    var provider = findProvider(st, pid);
    if (!provider) { showToast('目标供应商不存在'); return; }
    toggleQuick(false);
    openBindConfirm(st.threadId, pid, provider, false);
  });

  quick.addEventListener('keydown', function (ev) {
    if (ev.key !== 'ArrowDown' && ev.key !== 'ArrowUp') return;
    var items = quick.querySelectorAll('.cp-quick-item:enabled');
    if (!items.length) return;
    ev.preventDefault();
    ev.stopPropagation();
    var i = Array.prototype.indexOf.call(items, ev.target);
    var step = ev.key === 'ArrowDown' ? 1 : -1;
    if (i < 0 && step < 0) i = 0;
    items[(i + step + items.length) % items.length].focus();
  });

  document.addEventListener('pointerdown', function (ev) {
    if (!ui.quickOpen) return;
    var path = ev.composedPath ? ev.composedPath() : [];
    if (path.indexOf(hud) >= 0 || path.indexOf(quick) >= 0 || path.indexOf(modal) >= 0) return;
    toggleQuick(false);
  }, true);

  // ---------- panel events ----------
  function openThread(id) {
    if (!UUID_RE.test(id) || saving || pendingConfirm) return;
    toggleQuick(false);
    togglePanel(false);
    if (id === state.threadId && sameSelection(detectThread())) return;
    // The desktop route also opens threads outside the virtualized sidebar.
    window.dispatchEvent(new MessageEvent('message', {
      origin: window.location.origin, source: window,
      data: { type: 'navigate-to-route', path: '/local/' + id + '?hostId=local',
        threadSelection: { kind: 'local', hostId: 'local', conversationId: id } },
    }));
  }

  function showAllThreads() {
    ui.browse = { query: '', page: 0 };
    togglePanel(true);
  }

  function showToast(msg) {
    if (!msg) return;
    toast.textContent = msg;
    toast.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { toast.classList.remove('show'); }, 3600);
  }

  panel.addEventListener('click', function (ev) {
    var target = ev.target && ev.target.closest ? ev.target.closest('[data-cp-action]') : null;
    if (!target) return;
    var action = target.getAttribute('data-cp-action');
    var id = target.getAttribute('data-id') || '';
    var st = state || {};
    if (action === 'close-panel') { togglePanel(false); return; }
    if (action === 'browse') { showAllThreads(); return; }
    if (action === 'settings') { ui.browse = null; renderPanel(true); return; }
    if (action === 'open-thread') { openThread(id); return; }
    if ((action === 'prev' || action === 'next') && ui.browse && st.threadPage) {
      ui.browse.page = st.threadPage.page + (action === 'next' ? 1 : -1);
      renderBrowse(false);
      return;
    }
    if (action === 'bind-thread') {
      if (!st.threadId) { showToast('请先打开一个对话'); return; }
      var isReset = !id;
      if (isReset && !st.bindingProviderId) { showToast('当前对话已在默认供应商上'); return; }
      if (!isReset && st.bindingProviderId === id && !st.pendingProviderId) return;
      var targetProvider = findProvider(st, isReset ? (st.defaultProviderId || '__original__') : id);
      if (!targetProvider) { showToast('目标供应商不存在'); return; }
      openBindConfirm(st.threadId, isReset ? '' : id, targetProvider, isReset);
      return;
    }
    if (action === 'new-provider') {
      ui.editing = 'new';
      ui.draft = { name: '', baseUrl: '', apiKey: '', followCodex: true, model: '', reasoningEffort: '' };
      renderPanel(true);
      return;
    }
    if (action === 'set-default-provider') {
      var provider = findProvider(st, id);
      if (provider && st.defaultProviderId !== id) openBindConfirm('', id, provider, false);
      return;
    }
    if (action === 'edit-provider') {
      var p = null;
      for (var i = 0; i < (st.providers || []).length; i++) if (st.providers[i].id === id) p = st.providers[i];
      if (!p) return;
      ui.editing = id;
      ui.draft = { name: p.name || '', baseUrl: p.baseUrl || '', apiKey: '',
        followCodex: p.followCodex !== false,
        model: p.model || '', reasoningEffort: p.reasoningEffort || '' };
      renderPanel(true);
      return;
    }
    if (action === 'cancel-edit') {
      ui.editing = null;
      ui.draft = null;
      renderPanel(true);
      return;
    }
    if (action === 'save-provider') {
      var d = ui.draft;
      var patch = { followCodex: d.followCodex, model: d.model.trim(), reasoningEffort: d.reasoningEffort };
      if (ui.editing !== '__original__' && !ui.editing.startsWith('cfg:')) {
        if (!d.name.trim()) { showToast('请填写供应商名称'); return; }
        if (!d.baseUrl.trim()) { showToast('请填写 Base URL'); return; }
        if (ui.editing === 'new' && !d.apiKey.trim()) { showToast('请填写 API Key'); return; }
        patch.name = d.name.trim();
        patch.baseUrl = d.baseUrl.trim();
        if (d.apiKey.trim()) patch.apiKey = d.apiKey.trim();
      }
      send(ui.editing === 'new' ? Object.assign({ type: 'addProvider' }, patch) :
        { type: 'updateProvider', id: ui.editing, patch: patch });
      ui.editing = null;
      ui.draft = null;
      renderPanel(true);
      return;
    }
    if (action === 'delete-provider') {
      send({ type: 'deleteProvider', id: id });
      if (ui.editing === id) { ui.editing = null; renderPanel(true); }
      return;
    }
    if (action === 'cc-toggle') {
      ui.ccOpen = !ui.ccOpen;
      renderPanel(true);
      var toggle = panel.querySelector('[data-cp-action="cc-toggle"]');
      if (toggle) toggle.focus({ preventScroll: true });
      return;
    }
    if (action === 'cc-preview') { send({ type: 'ccSwitchPreview' }); return; }
    if (action === 'cc-import') {
      var importableIds = selectedCcIds(st);
      if (!importableIds.length) { showToast('请先勾选可导入的供应商'); return; }
      send({ type: 'importCcSwitch', ids: importableIds });
      ui.importChecked = Object.create(null);
      renderPanel(true);
      return;
    }
  });

  panel.addEventListener('input', function (ev) {
    var field = ev.target && ev.target.getAttribute && ev.target.getAttribute('data-cp-field');
    if (field === 'search') {
      ui.browse = { query: ev.target.value, page: 0 };
      renderBrowse(false);
    }
    if (field === 'name' || field === 'baseUrl' || field === 'apiKey' || field === 'model' || field === 'reasoningEffort') {
      ui.draft[field] = ev.target.value;
    }
  });

  panel.addEventListener('change', function (ev) {
    var t = ev.target;
    if (!t || !t.getAttribute) return;
    var field = t.getAttribute('data-cp-field');
    if (field === 'followCodex') {
      ui.draft.followCodex = t.checked;
      renderPanel(true);
      return;
    }
    if (field === 'model' || field === 'reasoningEffort') { ui.draft[field] = t.value; return; }
    if (field === 'cc-item') {
      var id = t.getAttribute('data-id');
      if (t.checked) ui.importChecked[id] = true; else delete ui.importChecked[id];
      var btn = panel.querySelector('#cp-cc-import-btn');
      var n = selectedCcIds(state).length;
      if (btn) { btn.disabled = n === 0; btn.textContent = importLabel(n); }
      return;
    }
    if (field === 'pref-hud') { send({ type: 'setPrefs', prefs: { hudVisible: !!t.checked } }); syncHudVisibility(); return; }
    if (field === 'pref-recent') {
      ui.recentFolded = false;
      send({ type: 'setPrefs', prefs: { recentVisible: !!t.checked } });
      return;
    }
    if (field === 'pref-recent-count') { send({ type: 'setPrefs', prefs: { recentCount: Number(t.value) } }); return; }
    if (field === 'pref-entry') { send({ type: 'setPrefs', prefs: { entrySpeedVisible: !!t.checked } }); updateEntryBadge(); return; }
  });

  // ---------- confirmation modal (secondary confirm before switching URL/key) ----------
  function openBindConfirm(threadId, providerId, provider, isReset) {
    if (saving || !sameSelection(detectThread())) return;
    pendingConfirm = { threadId: threadId, providerId: providerId, provider: provider, isReset: !!isReset,
      cancel: !!(threadId && state.pendingProviderId && providerId === effectiveProviderId(state)) };
    renderConfirm();
  }
  function closeConfirm() {
    pendingConfirm = null;
    modal.hidden = true;
    modal.innerHTML = '';
  }
  function renderConfirm() {
    if (!pendingConfirm) { modal.hidden = true; modal.innerHTML = ''; return; }
    var c = pendingConfirm;
    var p = c.provider;
    var keyLine = p.kind === 'forward'
      ? '使用 Codex 当前登录凭据原样透传（原配置）'
      : ('API Key: ' + (p.maskedKey || '（未设置）'));
    var title = c.isReset ? '确认恢复默认供应商' : '确认切换供应商';
    var desc = c.isReset
      ? '将当前对话 <b>' + esc(shortId(c.threadId)) + '</b> 恢复为默认供应商：'
      : '将当前对话 <b>' + esc(shortId(c.threadId)) + '</b> 切换到以下供应商：';
    var warnText = c.isReset
      ? '此对话将绑定到当前默认供应商。以后更改默认值不会影响它。'
      : '仅切换此对话后续请求使用的供应商。其他对话和新对话默认值保持不变。';
    if (!c.threadId) {
      title = '设置新对话默认供应商';
      desc = '新对话将从第一条消息开始使用以下供应商';
      warnText = '此设置适用于尚未发送首条消息的新对话。已有对话保留当前供应商。';
    } else if (c.cancel) {
      title = '确认取消待切换';
      desc = '此对话将继续使用以下供应商';
      warnText = '取消后，下一轮仍使用当前供应商。';
    } else if (state.speed && state.speed.running) {
      title = '确认下一轮切换供应商';
      warnText = '本轮继续使用当前供应商，结束或停止后切换。仅影响此对话。';
    }
    var profile = providerProfile(state, p);
    modal.innerHTML = '<div class="cp-modal-card" role="dialog" aria-modal="true">' +
      '<div class="cp-modal-title">' + title + '</div>' +
      '<div class="cp-modal-desc">' + desc + '</div>' +
      '<div class="cp-mini-card">' +
      '<div class="cp-name">' + esc(p.name) + '</div>' +
      '<div class="cp-sub">' + esc(p.host || p.baseUrl) + '</div>' +
      '<div class="cp-sub cp-muted">模型 ' + esc(profile.model) + ' · 思考强度 ' + esc(profile.reasoningEffort) + '</div>' +
      '<div class="cp-sub cp-muted">' + esc(keyLine) + '</div>' +
      '</div>' +
      '<div class="cp-modal-warn">' + esc(warnText) + '</div>' +
      '<div class="cp-modal-actions">' +
      '<button class="cp-btn" data-cp-confirm="cancel">取消</button>' +
      '<button class="cp-btn primary" data-cp-confirm="ok">' + (!c.threadId ? '确认设置' : c.cancel ? '确认取消' : c.isReset ? '确认恢复' : '确认切换') + '</button>' +
      '</div></div>';
    modal.hidden = false;
    modal.querySelector('[data-cp-confirm="cancel"]').focus();
  }
  modal.addEventListener('click', function (ev) {
    if (saving) return;
    if (ev.target === modal) { closeConfirm(); return; }
    var btn = ev.target && ev.target.closest ? ev.target.closest('[data-cp-confirm]') : null;
    if (!btn) return;
    var decision = btn.getAttribute('data-cp-confirm');
    if (decision === 'ok' && pendingConfirm) {
      var now = detectThread();
      if (!sameSelection(now) || (pendingConfirm.threadId && pendingConfirm.threadId !== state.threadId)) {
        closeConfirm();
        return;
      }
      if (pendingConfirm.threadId) {
        send({ type: 'bindThread', threadId: pendingConfirm.threadId, providerId: pendingConfirm.provider.id });
      } else {
        send({ type: 'setDefaultProvider', providerId: pendingConfirm.providerId,
          draftClient: state.clientDraft ? state.clientThreadId : undefined });
      }
      // Keep the overlay up across the bridge round trip. A fast Enter/click
      // must not start the next turn with the previous binding.
      saving = 'queued';
      pendingConfirm = null;
      modal.innerHTML = '<div class="cp-modal-card" role="status">正在保存供应商设置…</div>';
      return;
    }
    closeConfirm();
  });

  // ---------- HUD ----------
  var hudPos = null;
  try {
    var savedPos = localStorage.getItem('codexPlugin.hudPos');
    if (savedPos) hudPos = JSON.parse(savedPos);
  } catch (_) { hudPos = null; }

  function applyHudPosition() {
    if (hudPos && typeof hudPos.left === 'number' && typeof hudPos.top === 'number') {
      var maxLeft = Math.max(8, window.innerWidth - hud.offsetWidth - 8);
      var maxTop = Math.max(8, window.innerHeight - hud.offsetHeight - 8);
      var left = Math.min(Math.max(8, hudPos.left), maxLeft);
      var top = Math.min(Math.max(8, hudPos.top), maxTop);
      hud.style.left = left + 'px';
      hud.style.top = top + 'px';
      hud.style.right = 'auto';
      hud.style.bottom = 'auto';
    } else {
      hud.style.left = 'auto';
      hud.style.top = 'auto';
      hud.style.right = 'min(20px, 4vw)';
      hud.style.bottom = 'clamp(8px, 14vh, 108px)';
    }
  }

  function syncHudVisibility() {
    var visible = state ? (!state.prefs || state.prefs.hudVisible !== false) : true;
    hud.hidden = !visible;
    if (visible) applyHudPosition();
  }

  var drag = null;
  hud.addEventListener('click', function (ev) {
    var button = ev.target.closest('[data-cp-action]');
    if (!button) return;
    var action = button.getAttribute('data-cp-action');
    if (action === 'open-thread') { openThread(button.getAttribute('data-id')); return; }
    if (action === 'browse') { showAllThreads(); return; }
    if (action === 'fold' || action === 'fold-recent') {
      toggleQuick(false);
      if (action === 'fold') ui.folded = !ui.folded;
      else ui.recentFolded = !ui.recentFolded;
      renderHud();
      return;
    }
    toggleQuick();
    if (ui.quickOpen && !ev.detail) {
      var selected = quick.querySelector('.current:enabled') || quick.querySelector('button:enabled');
      if (selected) selected.focus();
    }
  });
  hud.addEventListener('pointerdown', function (ev) {
    if (ev.button !== 0 || ev.target?.closest('button')) return;
    var rect = hud.getBoundingClientRect();
    drag = { startX: ev.clientX, startY: ev.clientY, left: rect.left, top: rect.top, moved: false };
    try { hud.setPointerCapture(ev.pointerId); } catch (_) { /* ignore */ }
    hud.classList.add('dragging');
    ev.preventDefault();
  });
  hud.addEventListener('pointermove', function (ev) {
    if (!drag) return;
    var dx = ev.clientX - drag.startX;
    var dy = ev.clientY - drag.startY;
    if (Math.abs(dx) + Math.abs(dy) > 3) drag.moved = true;
    if (!drag.moved) return;
    var left = Math.min(Math.max(4, drag.left + dx), window.innerWidth - 80);
    var top = Math.min(Math.max(4, drag.top + dy), window.innerHeight - 40);
    hudPos = { left: left, top: top };
    applyHudPosition();
    if (ui.quickOpen) positionQuick();
  });
  function endDrag(ev) {
    if (!drag) return;
    var moved = drag.moved;
    drag = null;
    hud.classList.remove('dragging');
    try { hud.releasePointerCapture(ev.pointerId); } catch (_) { /* ignore */ }
    if (moved) {
      try { localStorage.setItem('codexPlugin.hudPos', JSON.stringify(hudPos)); } catch (_) { /* ignore */ }
      if (ui.quickOpen) positionQuick();
    } else if (ev.type !== 'pointercancel') {
      toggleQuick();
    }
  }
  hud.addEventListener('pointerup', endDrag);
  hud.addEventListener('pointercancel', endDrag);
  window.addEventListener('resize', function () {
    applyHudPosition();
    if (ui.quickOpen) positionQuick();
  });

  function renderHud() {
    var st = state;
    if (!st) return;
    var name = providerNameOf(st, effectiveProviderId(st)) || '—';
    if (st.pendingProviderId) name += ' · 待切换 ' + providerNameOf(st, st.pendingProviderId);
    if (st.pending) name = st.selectionError || '正在识别对话…';
    var html = '<div class="hud-head" title="拖动可移动">' + totalHtml(st) +
      '<button class="cp-close" data-cp-action="fold" aria-expanded="' + !ui.folded +
      '" aria-label="' + (ui.folded ? '展开对话' : '收起对话') + '">' + icon('chevron', 15) + '</button></div>';
    if (!ui.folded) {
      html += liveRows(st, 'hud') + '<div class="hud-foot"><button class="hud-provider" data-cp-action="provider" ' +
        'aria-haspopup="menu" aria-expanded="' + ui.quickOpen + '" title="' + esc(name) + '">' + icon('layers', 15) +
        '<span>' + esc(name) + '</span>' + icon('chevron', 13) + '</button>' + browseButton() + '</div>';
    }
    updateSpeeds(hud, html);
    syncHudVisibility();
    if (ui.quickOpen) positionQuick();
  }

  // ---------- state in / out ----------
  window.__codexPluginDrain = function () {
    var actions = outbox.splice(0, outbox.length);
    var info = detectThread();
    var picker = info.pending ? {} : readPicker();
    var needsApply = !state || ui.refreshAfterPress || !!saving || !!actions.length || ui.threadTitle !== info.title ||
      ui.picker.model !== picker.model || ui.picker.reasoningEffort !== picker.reasoningEffort;
    ui.picker = picker;
    if (!entryEl || !entryEl.isConnected || !entryAnchor || entryAnchor.nextElementSibling !== entryEl ||
        !host.isConnected || !lightStyle.isConnected) ensureEntry();
    var theme = isDarkTheme() ? 'dark' : 'light';
    if (layer.getAttribute('data-theme') !== theme) layer.setAttribute('data-theme', theme);
    if (saving === 'queued') saving = 'sent';
    if (!sameSelection(info)) {
      actions = actions.filter(function (a) {
        return a.type !== 'bindThread' && a.type !== 'setDefaultProvider';
      });
    }
    ui.threadTitle = info.title;
    return { threadId: info.id, clientThreadId: info.clientThreadId || '', hasMessages: !!info.hasMessages,
      browse: ui.browse,
      pending: !!info.pending, remote: !!info.remote, actions: actions, needsApply: needsApply,
      ccOpen: ui.panelOpen && ui.ccOpen && !info.pending,
      ccRevision: state && state.ccSwitch ? state.ccRevision : null };
  };

  window.__codexPluginApply = function (next) {
    if (!next || typeof next !== 'object') return;
    if (saving === 'sent') { saving = ''; closeConfirm(); }
    if (state && (next.threadId !== state.threadId || next.pending !== state.pending ||
        next.clientThreadId !== state.clientThreadId || next.pendingProviderId !== state.pendingProviderId)) {
      closeConfirm();
      toggleQuick(false);
    }
    if (!ui.ccOpen) next.ccSwitch = null;
    else if (!next.ccSwitch && state && next.ccRevision === state.ccRevision) next.ccSwitch = state.ccSwitch;
    state = next;
    for (var id of ringStarts.keys()) {
      if (!(next.threadId === id && next.speed?.running) &&
          !next.activeThreads?.some(t => t.id === id && t.running !== false) &&
          !next.threadPage?.items?.some(t => t.id === id && t.running)) ringStarts.delete(id);
    }
    try {
      ensureEntry();
      // A refresh between pointerdown and pointerup would detach the clicked
      // button. Redraw on the next bridge tick, including the last idle tick.
      ui.refreshAfterPress = !!layer.querySelector('#cp-hud button:active, #cp-stats button:active, #cp-results button:active');
      if (!ui.refreshAfterPress) renderHud();
      renderQuick(false);
      if (ui.panelOpen && !ui.refreshAfterPress) renderPanel(false);
      var notice = next.status && next.status.notice;
      if (notice && notice.at && notice.at !== ui.lastNoticeAt) {
        ui.lastNoticeAt = notice.at;
        showToast(notice.msg);
      }
    } catch (e) {
      try { console.error('[codex-plugin] apply', e); } catch (_) { /* ignore */ }
    }
  };

  // The existing bridge tick repairs a remounted sidebar. Observing the entire
  // document here would also react to every streaming message.
  ensureEntry();
})();
