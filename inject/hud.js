/* Shared HUD renderer for the in-Codex overlay and standalone desktop monitor. */
(function (root, factory) {
  'use strict';
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (typeof window !== 'undefined' && root) root.__codexHud = api;
})(typeof window !== 'undefined' ? window : (typeof globalThis !== 'undefined' ? globalThis : null), function () {
  'use strict';

  var bands = {
    high: { symbol: '↑', label: '高于均速' },
    near: { symbol: '≈', label: '接近均速' },
    low: { symbol: '↓', label: '低于均速' },
    unknown: { symbol: '', label: '' }
  };
  var icons = {
    settings: 'M10 2h4l.6 2.6 1.8 1L19 5l2 3.5-1.9 1.9v3.2l1.9 1.9-2 3.5-2.6-.6-1.8 1L14 22h-4l-.6-2.6-1.8-1L5 19l-2-3.5 1.9-1.9v-3.2L3 8.5 5 5l2.6.6 1.8-1L10 2ZM15.5 12a3.5 3.5 0 1 1-7 0 3.5 3.5 0 0 1 7 0Z',
    refresh: 'M20 10a8 8 0 1 0-.8 6M20 4v6h-6',
    chevron: 'M6 9l6 6 6-6',
    layers: 'M12 3 2 8l10 5 10-5zM2 12l10 5 10-5M2 16l10 5 10-5',
    arrow: 'M4 12h15m-6-6 6 6-6 6',
    close: 'M6 6l12 12M18 6L6 18'
  };

  function esc(v) {
    return String(v === null || v === undefined ? '' : v)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }
  function fmtRate(v) {
    var n = Number(v);
    if (!Number.isFinite(n) || n < 0) return '0.0';
    return n >= 100 ? n.toFixed(0) : n.toFixed(1);
  }
  function fmtInt(v) {
    var n = Number(v) || 0;
    try { return n.toLocaleString('en-US'); } catch (_) { return String(n); }
  }
  function fmtDuration(ms) {
    var n = Number(ms);
    if (!Number.isFinite(n) || n < 0) return '—';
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
    if (!Number.isFinite(n) || n < 0) return '—';
    n = Math.round(n);
    if (n < 1000) return fmtInt(n) + ' tokens';
    var units = ['K', 'M', 'B', 'T'];
    var unit = -1;
    var value = n;
    while (value >= 1000 && unit < units.length - 1) {
      value /= 1000;
      unit++;
    }
    var text = value >= 100 ? value.toFixed(0) : value.toFixed(1);
    if (Number(text) >= 1000 && unit < units.length - 1) {
      value /= 1000;
      unit++;
      text = value >= 100 ? value.toFixed(0) : value.toFixed(1);
    }
    return text.replace(/\.0$/, '') + units[unit] + ' tokens';
  }
  function shortId(id) {
    var s = String(id || '');
    return s.length > 8 ? s.slice(0, 8) : s;
  }
  function tag(text, cls) {
    return '<span class="cp-tag ' + (cls || '') + '">' + esc(text) + '</span>';
  }
  function icon(name, size) {
    return '<svg aria-hidden="true" width="' + size + '" height="' + size + '" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="' + icons[name] + '"/></svg>';
  }
  function findProvider(st, id) {
    if (!st || !st.providers) return null;
    for (var i = 0; i < st.providers.length; i++) if (st.providers[i].id === id) return st.providers[i];
    return null;
  }
  function providerNameOf(st, id) {
    if (!st || !st.providers) return '';
    for (var i = 0; i < st.providers.length; i++) if (st.providers[i].id === id) return st.providers[i].name;
    return id || '';
  }
  function isDeepSeekText(value) {
    return /deepseek/i.test(String(value || ''));
  }
  function detectDeepSeek(st) {
    if (!st) return false;
    if (st.deepseekActive) return true;
    if (st.currentProfile && (st.currentProfile.deepseek || isDeepSeekText(st.currentProfile.model))) return true;
    var provider = findProvider(st, effectiveProviderId(st));
    if (provider && isDeepSeekText([provider.name, provider.model, provider.host, provider.baseUrl].join(' '))) return true;
    if (st.speed && (st.speed.deepseek || isDeepSeekText(st.speed.model))) return true;
    return false;
  }
  var DEEPSEEK_EFFORT_MAP = {
    none: 'none', minimal: 'low', low: 'low', medium: 'high', high: 'high',
    xhigh: 'high', max: 'max', ultra: 'max', persistent: 'high'
  };
  var CODEX_MODEL_DEFAULTS = {
    'gpt-6.3-astra': 'medium', 'gpt-6.2-sol': 'low', 'gpt-6.2-astra': 'low',
    'gpt-6.1-sol': 'low', 'gpt-6.1-terra': 'low', 'gpt-6-astra': 'low',
    'gpt-6-sol': 'medium', 'gpt-6-luna': 'medium', 'gpt-6-cyber': 'medium',
    'codex-auto-review': 'medium'
  };
  var DEEPSEEK_HUD_OPTIONS = [
    ['auto', '自动'],
    ['none', '关闭'],
    ['low', '轻度'],
    ['high', '高'],
    ['max', '最大']
  ];
  function cleanEffort(value) {
    return String(value == null ? '' : value).trim().toLowerCase();
  }
  function codexEffortValue(value) {
    var effort = cleanEffort(value);
    if (!effort) return '';
    var aliases = {
      'light': 'low', '轻度': 'low', '低': 'low', 'low': 'low',
      'minimal': 'minimal', '最低': 'minimal',
      'medium': 'medium', '中': 'medium', '中等': 'medium',
      'high': 'high', '高': 'high', '高强度': 'high',
      'extra high': 'xhigh', 'extra-high': 'xhigh', 'xhigh': 'xhigh', '超高': 'xhigh',
      'max': 'max', '最大': 'max', 'ultra': 'ultra', 'persistent': 'persistent',
      'none': 'none', 'off': 'none', '关闭': 'none'
    };
    return aliases[effort] || effort;
  }
  function mapEffortForDeepSeek(requested) {
    var effort = codexEffortValue(requested);
    return DEEPSEEK_EFFORT_MAP[effort] || 'high';
  }
  function codexDefaultEffort(model) {
    var key = String(model || '').trim().toLowerCase().replace(/^openai\//, '');
    if (CODEX_MODEL_DEFAULTS[key]) return CODEX_MODEL_DEFAULTS[key];
    if (/^codex-auto-review(?:[-._]|$)/i.test(key)) return 'medium';
    return 'high';
  }
  function deepseekProfile(st, picker) {
    var provider = findProvider(st, effectiveProviderId(st));
    var overrides = provider && provider.followCodex === false ? provider : {};
    var defaults = (st && st.codexDefaults) || {};
    var p = picker || {};
    var model = overrides.model || p.rawModel || p.model || defaults.model ||
      (st && st.speed && st.speed.model) || '跟随 Codex';
    var requested = codexEffortValue(p.rawEffort || p.reasoningEffort ||
      defaults.reasoningEffort || (st && st.speed && st.speed.reasoningEffort) || '');
    if (!requested && overrides.reasoningEffort &&
        /^(?:none|low|high|max)$/.test(String(overrides.reasoningEffort).toLowerCase())) {
      requested = String(overrides.reasoningEffort).toLowerCase();
    }
    if (!requested) requested = codexDefaultEffort(model);
    var manual = String(st && st.deepseekEffort || 'auto').trim().toLowerCase();
    if (!/^(?:auto|none|low|high|max)$/.test(manual)) manual = 'auto';
    return {
      model: model,
      reasoningEffort: manual === 'auto' ? mapEffortForDeepSeek(requested) : manual,
      deepseek: true,
      deepseekAuto: manual === 'auto'
    };
  }
  function deepseekEffortContext(st, picker) {
    var state = st || {};
    var p = picker || {};
    var isNew = !state.threadId;
    var rawCodexEffort = codexEffortValue(p.rawEffort || p.reasoningEffort ||
      (state.codexDefaults && state.codexDefaults.reasoningEffort) || '');
    var model = p.rawModel || p.model || (state.codexDefaults && state.codexDefaults.model) || '';
    var codexEffort = rawCodexEffort || codexDefaultEffort(model);
    var sourceEffort = rawCodexEffort || '默认';
    var manual = cleanEffort(state.deepseekEffort || (isNew ? state.deepseekDefaultEffort : 'auto')) || 'auto';
    if (!/^(?:auto|none|low|high|max)$/.test(manual)) manual = 'auto';
    var mapped = mapEffortForDeepSeek(codexEffort);
    var pending = cleanEffort(state.pendingDeepseekEffort);
    var note = manual === 'auto' ? sourceEffort + ' → ' + mapped : '固定 ' + manual;
    if (pending) note += ' · 待本轮后';
    var tip = '自动按本次 Codex 请求匹配 DeepSeek：none→none，minimal/low→low，medium/high/xhigh→high，max/ultra→max。' +
      '当前 ' + (model || 'Codex') + ' · ' + sourceEffort + ' → ' + mapped + '。代码审查固定 low。' +
      (isNew ? '用于之后的新对话。' : '下一轮生效；生成中则本轮结束后生效。');
    return { manual: manual, note: note, tip: tip, isNew: isNew, mapped: mapped, sourceEffort: sourceEffort };
  }
  function deepseekEffortOptionsHtml(value) {
    var selected = cleanEffort(value) || 'auto';
    if (!DEEPSEEK_HUD_OPTIONS.some(function (item) { return item[0] === selected; })) selected = 'auto';
    return DEEPSEEK_HUD_OPTIONS.map(function (item) {
      return '<option value="' + esc(item[0]) + '"' + (item[0] === selected ? ' selected' : '') + '>' + esc(item[1]) + '</option>';
    }).join('');
  }
  function deepseekMappingHtml(st, picker) {
    if (!detectDeepSeek(st)) return '';
    var ctx = deepseekEffortContext(st, picker);
    return '<div class="cp-ds-mapping" data-cp-ds-mapping="1" title="' + esc(ctx.tip) + '">' +
      '<span>' + esc(ctx.note) + '</span></div>';
  }
  function deepseekHudControlHtml(st, picker) {
    if (!detectDeepSeek(st)) return '';
    var ctx = deepseekEffortContext(st, picker);
    return '<div class="cp-hud-deepseek" data-cp-hud-deepseek="1" title="' + esc(ctx.tip) + '">' +
      '<label for="cp-hud-deepseek-effort">思考</label>' +
      '<select id="cp-hud-deepseek-effort" data-cp-hud-field="deepseek-effort" aria-label="DeepSeek 思考强度" title="' + esc(ctx.tip) + '">' +
      deepseekEffortOptionsHtml(ctx.manual) + '</select>' +
      '<span class="cp-hud-deepseek-note">' + esc(ctx.note) + '</span></div>';
  }
  function effectiveProviderId(st) {
    if (!st) return '';
    return st.bindingProviderId || st.defaultProviderId || '__original__';
  }
  function providerProfile(st, provider, picker) {
    var overrides = provider && provider.followCodex === false ? provider : {};
    var defaults = (st && st.codexDefaults) || (st && st.speed) || {};
    var p = picker || {};
    var effort = p.reasoningEffort || (p.model ? '' : defaults.reasoningEffort);
    return {
      model: overrides.model || p.model || defaults.model || '跟随 Codex',
      reasoningEffort: overrides.reasoningEffort || effort || '默认'
    };
  }
  function currentProfile(st, picker) {
    if (detectDeepSeek(st)) return deepseekProfile(st, picker);
    var fallback = providerProfile(st, findProvider(st, effectiveProviderId(st)), picker);
    var stored = st && st.currentProfile;
    if (!stored || typeof stored !== 'object') return fallback;
    return {
      model: stored.model || fallback.model,
      reasoningEffort: stored.reasoningEffort || fallback.reasoningEffort
    };
  }
  function speedBand(rate, avg) {
    if (!(avg > 0) || !Number.isFinite(rate)) return 'unknown';
    var ratio = rate / avg;
    return ratio > 1.1 ? 'high' : ratio < 0.9 ? 'low' : 'near';
  }
  function clampProgress(prefs) {
    var opacity = Number(prefs && prefs.progressOpacity);
    var height = Number(prefs && prefs.progressHeight);
    return {
      opacity: Number.isFinite(opacity) ? Math.max(0.1, Math.min(1, opacity)) : 0.36,
      height: Number.isFinite(height) ? Math.max(2, Math.min(14, Math.round(height))) : 4
    };
  }
  function contextTone(value) {
    return value >= 90 ? 'danger' : value >= 80 ? 'warn' : value >= 50 ? 'ok' : 'accent';
  }
  function knownContext(sp) {
    return Number.isFinite(sp.contextWindow) && sp.contextWindow > 0 && Number.isFinite(sp.contextLeft);
  }
  function contextPercent(sp) {
    if (!knownContext(sp)) return 0;
    var used = sp.contextWindow - sp.contextLeft;
    return Math.min(100, Math.max(0, +(100 * used / sp.contextWindow).toFixed(1)));
  }

  function sparkline(sp, key) {
    var values = Array.isArray(sp.trend) ? sp.trend : [];
    var avg = sp.avg > 0 ? sp.avg : 0;
    var peak = Math.max(avg * 1.25, Math.max.apply(null, values.concat([0.01])));
    function y(rate) { return +(29 - 26 * rate / peak).toFixed(2); }
    var chart = '', stroke = 'var(--cp-text-3)';
    if (avg) {
      var high = y(1.1 * avg), low = y(0.9 * avg);
      chart = '<defs><linearGradient id="' + key + '" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="0" y2="32">' +
        '<stop offset="' + high / 32 + '" stop-color="var(--cp-ok)"/><stop offset="' + high / 32 + '" stop-color="var(--cp-accent)"/>' +
        '<stop offset="' + low / 32 + '" stop-color="var(--cp-accent)"/><stop offset="' + low / 32 + '" stop-color="var(--cp-danger)"/>' +
        '</linearGradient></defs><path class="cp-mean" d="M0 ' + y(avg) + 'H100"/>';
      stroke = 'url(#' + key + ')';
    }
    if (values.length) {
      var points = values.map(function (value, index) {
        return (values.length === 1 ? 96 : +(3 + 93 * index / (values.length - 1)).toFixed(1)) + ',' + y(value);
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
    var sum = 0, i;
    for (i = 0; i < values.length; i++) sum += values[i];
    var mean = sum / values.length;
    var peak = Math.max(mean * 1.25, Math.max.apply(null, values.concat([1])));
    function y(ms) { return +(29 - 26 * ms / peak).toFixed(2); }
    var chart = '', stroke = 'var(--cp-text-3)';
    if (mean > 0) {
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
    var last = values[values.length - 1], ratio = mean > 0 ? last / mean : 1;
    var band = ratio < 0.9 ? 'cp-high' : ratio > 1.1 ? 'cp-low' : 'cp-near';
    chart += '<circle class="' + band + '" cx="96" cy="' + y(last) + '" r="2.7" fill="currentColor"/>';
    return '<svg class="cp-trend cp-latency-trend" aria-hidden="true" viewBox="0 0 100 32" preserveAspectRatio="none" title="首字耗时走势，越低越快">' + chart + '</svg>';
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

  function contextRing(sp, activeOverride) {
    var known = knownContext(sp);
    var used = known ? Math.min(sp.contextWindow, Math.max(0, sp.contextWindow - sp.contextLeft)) : 0;
    var pct = known ? contextPercent(sp) : 0;
    var tone = contextTone(pct);
    var stroke = tone === 'warn' ? 'var(--cp-context-warn)' : 'var(--cp-' + tone + ')';
    var shown = known ? Math.max(0, Math.min(100, Math.floor(pct))) : '—';
    var label = known ? '已用上下文 ' + pct + '%（' + fmtInt(used) + ' / ' + fmtInt(sp.contextWindow) + ' tokens）' : '暂无上下文用量';
    var running = arguments.length > 1 ? !!activeOverride : !!sp.running;
    var active = running && !sp.completedAt && !sp.loading;
    var motion = active ? ' data-cp-ring="' + esc(sp.id) + '"' : '';
    var className = known ? 'cp-context cp-context-' + tone : 'cp-context cp-context-unknown';
    var circle = '<circle cx="16" cy="16" r="13" pathLength="100" ';
    return '<span class="' + className + '"' + motion + ' title="' + label + '" aria-label="' + label + '" role="img">' +
      '<svg width="28" height="28" viewBox="0 0 32 32" fill="none" stroke-width="3" aria-hidden="true">' +
      circle + 'stroke="var(--cp-border-strong)"' + (known ? '' : ' stroke-dasharray="10 10"') +
      (active && !pct ? ' class="cp-ring-wait"' : '') + '/>' +
      (known ? circle + 'transform="rotate(-90 16 16)" stroke="' + stroke + '" stroke-dasharray="' + pct + ' 100"' +
        (active && pct ? ' class="cp-ring-fill" style="--cp-used:' + pct + '"' : '') + '/>' : '') +
      '<text class="cp-context-value" x="16" y="16" text-anchor="middle" dy=".35em" font-size="' +
      (shown === 100 ? 11 : 12) + '">' + shown + '</text></svg></span>';
  }

  function requestProfileHtml(sp, current) {
    var model = String(sp && sp.model || '').trim();
    var effort = String(sp && sp.reasoningEffort || '').trim();
    if (!model && !effort) return '';
    var parts = [];
    if (model) parts.push('模型 ' + model);
    var deep = !!(sp && (sp.deepseek || isDeepSeekText(model)));
    var last = !!(sp && (sp.lastRequest || (!current && deep)));
    parts.push((last && deep ? '上次思考 ' : '思考 ') + (effort || '默认'));
    var label = parts.join(' · ');
    var scope = last ? '上次实际请求' : current ? '当前选择' : '实际请求';
    return '<span class="cp-request-profile" title="' + scope + ' · ' + esc(label) + '">' + esc(label) + '</span>';
  }

  function progressHtml(sp, prefs) {
    if (!prefs || !prefs.showProgressBars || !knownContext(sp)) return '';
    var pct = contextPercent(sp), tone = contextTone(pct);
    var color = tone === 'warn' ? 'var(--cp-context-warn)' : 'var(--cp-' + tone + ')';
    var clamped = clampProgress(prefs);
    var height = clamped.height;
    var opacity = clamped.opacity;
    return '<span class="cp-context-progress" style="height:' + height + 'px;opacity:' + opacity + ';color:' + color + '" aria-hidden="true"><i style="width:' + pct + '%"></i></span>';
  }

  function threadProviderHtml(st, binding) {
    var provider = findProvider(st, binding || st.defaultProviderId || '__original__');
    var name = provider ? provider.name : '供应商不可用';
    var label = (binding ? '供应商 ' : '默认供应商 ') + name;
    return '<span class="cp-thread-provider" title="' + esc(label) + '">' + icon('layers', 13) +
      '<span>' + esc(name) + '</span></span>';
  }

  function speedRow(st, sp, options) {
    var opts = options || {};
    var scope = opts.scope || 'hud';
    var current = sp.id === st.threadId;
    var title = (current && (opts.threadTitle || st.threadTitle)) || sp.title ||
      '对话 ' + shortId(sp.id) + '…' + String(sp.id || '').slice(-4);
    var running = !!sp.running && opts.fresh !== false;
    var live = running && sp.sampled !== false && Number.isFinite(sp.rate);
    var provisional = !!(live && sp.provisional);
    var rate = live ? (provisional ? '~' : '') + fmtRate(sp.rate) : running || sp.loading ? '…' : '—';
    var avg = sp.avg > 0 ? fmtRate(sp.avg) : '—';
    var band = live && !provisional ? speedBand(sp.rate, sp.avg) : 'unknown';
    var status = sp.loading ? '读取中…' : running ? (live ? (provisional ? '生成中 · 估算' : '生成中') : '等待采样') :
      sp.completedAt ? '已完成' : sp.archived ? '已归档' : '空闲';
    var output = sp.output != null ? '输出 ' + fmtInt(sp.output) : '';
    var meta = sp.loading || (running && !live) ? status : output;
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
      '\n虚线为请求均速/首字均线，' + (opts.external ? '点击打开 Codex' : '点击定位到对话');
    var speedNumbers = sp.loading ? '<span class="cp-idle">' + status + '</span>' :
      running ? '<span class="hud-speed cp-' + band + '">' + (bands[band].symbol ? bands[band].symbol + ' ' : '') +
        rate + '</span><span class="hud-avg">均 ' + avg + '</span>' :
      sp.avg > 0 ? '<span class="hud-avg cp-avg-main">均 ' + avg + '</span><span class="cp-idle">' + status + '</span>' :
      '<span class="cp-idle">' + status + '</span>';
    var lastProfile = current && opts.lastRequestProfile && detectDeepSeek(st)
      ? Object.assign({}, opts.lastRequestProfile, { lastRequest: true }) : null;
    var profile = current ? (lastProfile || opts.currentProfile || currentProfile(st, opts.picker)) : sp;
    var progress = scope === 'hud' && opts.progress && opts.progress.showProgressBars
      ? progressHtml(sp, opts.progress) : '';
    return '<button class="cp-speed-row" data-cp-action="open-thread" data-id="' + esc(sp.id) +
      '" title="' + esc(tip) + '"' + (current ? ' aria-current="true"' : '') + '>' +
      '<span class="cp-thread-title">' + (current ? tag('当前', 'accent') : '') +
      '<span class="cp-name">' + esc(title) + '</span>' +
      threadProviderHtml(st, sp.bindingProviderId || (current && st.bindingProviderId)) + '</span>' +
      '<span class="cp-thread-sub">' +
      contextRing(sp, running) + '<span title="' + cacheLabel + '">缓存 ' + cache + '</span>' +
      (meta ? '<span class="cp-output">· ' + esc(meta) + '</span>' : '') + '</span>' +
      '<span class="cp-request-stats">' +
      '<span class="cp-speed-chart">' + sparkline(sp, 'cp-line-' + scope + '-' + esc(sp.id)) + '</span>' +
      '<span class="cp-rates cp-' + band + '">' + speedNumbers + '</span>' +
      '<span class="cp-latency-chart">' + latencySparkline(sp, 'cp-lat-' + scope + '-' + esc(sp.id)) + '</span>' +
      '<span class="cp-latency-label" title="' + latencyTip + '">首字 ' + latency + '</span></span>' +
      totalsHtml(sp) + requestProfileHtml(profile, !lastProfile && current) +
      progress + '</button>';
  }

  function liveRows(st, options) {
    var opts = options || {};
    var scope = opts.scope || 'hud';
    var rows = '';
    var rowOpts = {
      scope: scope, picker: opts.picker, fresh: opts.fresh, currentProfile: opts.currentProfile,
      lastRequestProfile: opts.lastRequestProfile || (st && st.lastRequestProfile),
      threadTitle: opts.threadTitle, progress: scope === 'hud' ? opts.progress : null, external: !!opts.external
    };
    if (st.threadId) rows += speedRow(st, Object.assign({ id: st.threadId }, st.speed || {}), rowOpts);
    else if (!st.pending) rows += '<div class="cp-draft-profile">' +
      (opts.draftProviderHtml ? opts.draftProviderHtml(st, opts.currentProfile || currentProfile(st, opts.picker)) :
        requestProfileHtml(opts.currentProfile || currentProfile(st, opts.picker), true) + threadProviderHtml(st, '')) + '</div>';
    var active = st.activeThreads || [];
    for (var i = 0; i < active.length; i++) {
      if (active[i].id !== st.threadId) rows += speedRow(st, Object.assign({ running: true }, active[i]), rowOpts);
    }
    if (scope === 'hud' && (!st.prefs || st.prefs.recentVisible !== false) && st.recentThreads && st.recentThreads.length) {
      rows += '<button class="cp-recent-toggle" data-cp-action="fold-recent" aria-expanded="' + !opts.recentFolded +
        '">最近完成 · ' + st.recentThreads.length + icon('chevron', 13) + '</button>';
      if (!opts.recentFolded) {
        for (var j = 0; j < st.recentThreads.length; j++) {
          rows += speedRow(st, st.recentThreads[j], rowOpts);
        }
      }
    }
    return rows ? '<div class="cp-live-list">' + rows + '</div>' : '';
  }

  function totalSpeed(st, fresh) {
    var source = st && Array.isArray(st.activeThreads) ? st.activeThreads : [];
    var tasks = fresh === false ? [] : source;
    var total = 0, sampled = 0;
    for (var i = 0; i < tasks.length; i++) {
      var task = tasks[i];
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
    return {
      value: sampled ? (provisional ? '~' : '') + fmtRate(total) : tasks.length ? '…' : '—',
      count: tasks.length,
      title: title
    };
  }

  function totalHtml(st, options) {
    var opts = options || {};
    var total = totalSpeed(st, opts.fresh);
    return '<div class="cp-total" title="' + esc(total.title) + '"><span>合计</span><strong>' + total.value +
      '</strong><span>tok/s</span><span class="cp-count">' + total.count + ' 个生成中</span></div>';
  }

  function browseButton() {
    return '<button class="cp-link" data-cp-action="browse">全部对话' + icon('arrow', 14) + '</button>';
  }

  function settingsButton() {
    return '<button class="cp-close" data-cp-action="settings" title="插件设置" aria-label="插件设置">' +
      icon('settings', 17) + '</button>';
  }

  function resetPositionButton() {
    return '<button class="cp-close" data-cp-action="reset-hud-position" title="重置内置悬浮位置" aria-label="重置内置悬浮位置">' +
      icon('refresh', 17) + '</button>';
  }

  function hudParts(st, options) {
    var opts = options || {};
    if (!st) return { live: '', controls: '' };
    var name = providerNameOf(st, effectiveProviderId(st)) || '—';
    if (st.pendingProviderId) name += ' · 待切换 ' + providerNameOf(st, st.pendingProviderId);
    if (st.pending) name = st.selectionError || '正在识别对话…';
    var controls = '';
    var html = '<div class="hud-head" title="拖动可移动，点击刷新图标可重置到右下角">' + totalHtml(st, opts) + resetPositionButton() + settingsButton() +
      '<button class="cp-close" data-cp-action="fold" aria-expanded="' + !opts.folded +
      '" aria-label="' + (opts.folded ? '展开对话' : '收起对话') + '">' + icon('chevron', 15) + '</button></div>';
    if (!opts.folded) {
      if (opts.afterHeaderHtml) html += opts.afterHeaderHtml;
      html += liveRows(st, opts);
      if (opts.deepseekControl) controls += deepseekHudControlHtml(st, opts.picker);
      controls += '<div class="hud-foot"><button class="hud-provider" data-cp-action="provider"' +
        (opts.providerMenu ? ' aria-haspopup="menu" aria-expanded="' + !!opts.providerExpanded + '"' : '') +
        ' title="' + esc(name) + '">' + icon('layers', 15) +
        '<span>' + esc(name) + '</span>' + icon('chevron', 13) + '</button>' + browseButton() + '</div>';
    }
    return { live: html, controls: controls };
  }

  function renderHud(st, options) {
    if (!st) return '';
    var parts = hudParts(st, options);
    return '<div class="cp-hud-live">' + parts.live + '</div>' + parts.controls;
  }

  return {
    settingsButton: settingsButton, resetPositionButton: resetPositionButton, hudParts: hudParts,
    esc: esc, fmtRate: fmtRate, fmtInt: fmtInt, fmtDuration: fmtDuration, fmtTokens: fmtTokens,
    shortId: shortId, speedBand: speedBand, contextTone: contextTone, knownContext: knownContext,
    contextPercent: contextPercent, findProvider: findProvider, providerNameOf: providerNameOf,
    effectiveProviderId: effectiveProviderId, isDeepSeekText: isDeepSeekText, detectDeepSeek: detectDeepSeek,
    codexEffortValue: codexEffortValue, mapEffortForDeepSeek: mapEffortForDeepSeek,
    codexDefaultEffort: codexDefaultEffort, deepseekProfile: deepseekProfile,
    deepseekEffortContext: deepseekEffortContext, deepseekEffortOptionsHtml: deepseekEffortOptionsHtml,
    deepseekMappingHtml: deepseekMappingHtml, DEEPSEEK_EFFORT_MAP: DEEPSEEK_EFFORT_MAP,
    deepseekHudControlHtml: deepseekHudControlHtml,
    providerProfile: providerProfile, currentProfile: currentProfile,
    sparkline: sparkline, latencySparkline: latencySparkline, totalsHtml: totalsHtml, contextRing: contextRing,
    requestProfileHtml: requestProfileHtml, clampProgress: clampProgress, progressHtml: progressHtml, threadProviderHtml: threadProviderHtml,
    speedRow: speedRow, liveRows: liveRows, totalSpeed: totalSpeed, totalHtml: totalHtml,
    renderHud: renderHud
  };
});
