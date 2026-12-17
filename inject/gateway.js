'use strict';

const http = require('http');
const https = require('https');
const { log, isPlainObject } = require('./util');

const HOP_BY_HOP = new Set([
  'host', 'connection', 'keep-alive', 'proxy-connection', 'proxy-authorization',
  'te', 'trailer', 'transfer-encoding', 'upgrade',
]);

function rewriteRequestBody(body, provider) {
  let parsed;
  try { parsed = JSON.parse(body.toString('utf8')); } catch (_) { return null; }
  if (!isPlainObject(parsed)) return null;
  let changed = false;
  if (provider.model && parsed.model !== provider.model) {
    parsed.model = provider.model;
    changed = true;
  }
  if (provider.reasoningEffort) {
    const reasoning = isPlainObject(parsed.reasoning) ? { ...parsed.reasoning } : {};
    if (reasoning.effort !== provider.reasoningEffort) {
      reasoning.effort = provider.reasoningEffort;
      parsed.reasoning = reasoning;
      changed = true;
    }
  }
  return changed ? Buffer.from(JSON.stringify(parsed), 'utf8') : null;
}

function sendJson(res, status, payload) {
  if (res.headersSent) { try { res.end(); } catch (_) { /* ignore */ } return; }
  const body = Buffer.from(JSON.stringify(payload));
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': body.length,
  });
  res.end(body);
}

function createGateway(options) {
  const port = options.port;
  const token = options.token;
  const resolveRoute = options.resolveRoute;
  const prefix = '/' + token;
  let server = null;
  let listening = false;
  const inFlight = new Map();

  function handle(req, res) {
    const started = Date.now();
    let parsed;
    try { parsed = new URL(req.url, 'http://127.0.0.1'); } catch (_) {
      sendJson(res, 400, { error: { message: 'bad request url', type: 'codex_plugin_error' } });
      return;
    }
    if (parsed.pathname !== prefix && !parsed.pathname.startsWith(prefix + '/')) {
      sendJson(res, 404, { error: { message: 'not found', type: 'codex_plugin_error' } });
      return;
    }
    const suffix = parsed.pathname.slice(prefix.length) || '/';
    // WebSocket preflights have no conversation and must not hit the default
    // upstream. Codex retries over the HTTP/SSE transport configured here.
    if (req.method === 'GET' && /^\/(?:v1\/)?responses\/?$/.test(suffix)) {
      sendJson(res, 426, { error: { message: 'Use HTTP POST for Responses', type: 'codex_plugin_error' } });
      return;
    }
    const requiresThread = !['GET', 'HEAD', 'OPTIONS'].includes(req.method);
    let route;
    try { route = resolveRoute(req.headers, { requiresThread }); } catch (e) {
      log('gateway route rejected', req.method, e.status || 400);
      sendJson(res, e.status || 400, { error: { message: e.message, type: 'codex_plugin_error' } });
      return;
    }
    const { provider, threadId, providerId } = route;
    let upstream;
    try { upstream = new URL(provider.baseUrl); } catch (_) {
      sendJson(res, 502, { error: { message: `供应商 ${provider.name} 的服务地址无效`, type: 'codex_plugin_error' } });
      return;
    }
    if (upstream.protocol !== 'http:' && upstream.protocol !== 'https:') {
      sendJson(res, 502, { error: { message: `供应商 ${provider.name} 的服务地址必须是 http/https`, type: 'codex_plugin_error' } });
      return;
    }
    if (provider.kind === 'api_key' && !provider.key) {
      sendJson(res, 502, { error: { message: `供应商 ${provider.name} 缺少 API Key`, type: 'codex_plugin_error' } });
      return;
    }
    const basePath = upstream.pathname.replace(/\/+$/, '');
    const fullPath = basePath + (suffix.startsWith('/') ? suffix : '/' + suffix);

    const queryParts = [];
    if (provider.query) {
      for (const [k, v] of Object.entries(provider.query)) queryParts.push([k, v]);
    }
    for (const [k, v] of parsed.searchParams.entries()) queryParts.push([k, v]);
    const query = queryParts.length
      ? '?' + queryParts.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&')
      : '';

    const headers = {};
    for (const [k, v] of Object.entries(req.headers)) {
      if (HOP_BY_HOP.has(k.toLowerCase()) || v === undefined) continue;
      headers[k.toLowerCase()] = v;
    }
    if (provider.kind === 'api_key') {
      headers['authorization'] = `Bearer ${provider.key}`;
      delete headers['chatgpt-account-id'];
      delete headers.cookie;
      delete headers['x-api-key'];
    }
    if (provider.headers) {
      for (const [k, v] of Object.entries(provider.headers)) {
        const name = k.toLowerCase();
        if (HOP_BY_HOP.has(name) || ['authorization', 'cookie', 'chatgpt-account-id', 'content-length'].includes(name)) continue;
        headers[name] = v;
      }
    }
    headers['host'] = upstream.host;

    const lib = upstream.protocol === 'http:' ? http : https;
    let upstreamReq = null;
    const openUpstream = () => {
      try {
        upstreamReq = lib.request({
          protocol: upstream.protocol,
          hostname: upstream.hostname.replace(/^\[|\]$/g, ''),
          port: upstream.port || (upstream.protocol === 'http:' ? 80 : 443),
          path: fullPath + query,
          method: req.method,
          headers,
        });
      } catch (err) {
        // Node validates headers synchronously, before an error listener exists.
        log('gateway invalid upstream options', providerId, err.code || '');
        sendJson(res, 502, { error: { message: `供应商 ${provider.name} 的地址或请求头无效`, type: 'codex_plugin_error' } });
        return false;
      }
      upstreamReq.on('response', (upstreamRes) => {
        const outHeaders = {};
        for (const [k, v] of Object.entries(upstreamRes.headers)) {
          if (HOP_BY_HOP.has(k.toLowerCase()) || v === undefined) continue;
          outHeaders[k] = v;
        }
        try {
          res.writeHead(upstreamRes.statusCode || 502, outHeaders);
        } catch (_) {
          upstreamRes.destroy();
          sendJson(res, 502, { error: { message: '上游响应头无效', type: 'codex_plugin_error' } });
          return;
        }
        res.flushHeaders();
        if (res.socket) {
          try { res.socket.setNoDelay(true); } catch (_) { /* ignore */ }
        }
        upstreamRes.on('data', (chunk) => {
          // Write explicitly so every SSE frame goes out immediately.
          if (!res.write(chunk)) upstreamRes.pause();
        });
        res.on('drain', () => upstreamRes.resume());
        upstreamRes.on('end', () => {
          try { res.end(); } catch (_) { /* ignore */ }
          log(`gateway ${req.method} ${suffix} thread=${threadId || '-'} provider=${providerId} status=${upstreamRes.statusCode} ${Date.now() - started}ms`);
        });
        upstreamRes.on('error', (err) => {
          log(`gateway response error thread=${threadId || '-'} provider=${providerId}: ${err.message}`);
          try { res.destroy(err); } catch (_) { /* ignore */ }
        });
      });
      upstreamReq.on('error', (err) => {
        log(`gateway upstream error thread=${threadId || '-'} provider=${providerId} host=${upstream.host}: ${err.message}`);
        if (!res.headersSent) {
          sendJson(res, 502, { error: { message: `上游请求失败（${provider.name}）：${err.message}`, type: 'codex_plugin_error' } });
        } else {
          try { res.destroy(); } catch (_) { /* ignore */ }
        }
      });
      return true;
    };
    const hasOverrides = !!(provider.model || provider.reasoningEffort);
    const rewriteBody = hasOverrides && !headers['content-encoding'] &&
      !['GET', 'HEAD', 'OPTIONS'].includes(req.method);
    if (threadId) {
      inFlight.set(threadId, (inFlight.get(threadId) || 0) + 1);
      res.once('close', () => {
        const remaining = inFlight.get(threadId) - 1;
        if (remaining > 0) inFlight.set(threadId, remaining);
        else inFlight.delete(threadId);
      });
    }
    req.on('aborted', () => { if (upstreamReq) { try { upstreamReq.destroy(); } catch (_) { /* ignore */ } } });
    res.on('close', () => {
      if (!res.writableEnded && upstreamReq) { try { upstreamReq.destroy(); } catch (_) { /* ignore */ } }
    });
    log(`gateway >> ${req.method} ${suffix} thread=${threadId || '-'} provider=${providerId} upstream=${upstream.protocol}//${upstream.host}${fullPath}`);
    if (rewriteBody) {
      const chunks = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => {
        if (res.destroyed) return;
        const original = Buffer.concat(chunks);
        const rewritten = rewriteRequestBody(original, provider);
        const body = rewritten || original;
        if (rewritten) headers['content-length'] = String(rewritten.length);
        if (!openUpstream()) return;
        upstreamReq.end(body);
      });
      req.on('error', () => { if (upstreamReq) { try { upstreamReq.destroy(); } catch (_) { /* ignore */ } } });
      return;
    }
    if (!openUpstream()) return;
    req.pipe(upstreamReq);
  }

  function start() {
    return new Promise((resolve) => {
      if (server && listening) { resolve({ ok: true, port: server.address().port }); return; }
      server = http.createServer(handle);
      server.on('clientError', (err, socket) => { try { socket.end('HTTP/1.1 400 Bad Request\r\n\r\n'); } catch (_) { /* ignore */ } });
      let settled = false;
      const done = (value) => { if (!settled) { settled = true; resolve(value); } };
      server.once('error', (err) => {
        log('gateway listen error', err.code || '', err.message);
        done({ ok: false, port, error: err.code === 'EADDRINUSE' ? `端口 ${port} 已被本机其他程序占用` : err.message });
      });
      server.listen(port, '127.0.0.1', () => {
        listening = true;
        log(`gateway listening 127.0.0.1:${server.address().port}`);
        done({ ok: true, port: server.address().port });
      });
    });
  }

  function stop() {
    return new Promise((resolve) => {
      if (!server || !listening) { resolve(); return; }
      listening = false;
      try {
        server.close(() => resolve());
        if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      } catch (_) { resolve(); }
    });
  }

  return { start, stop, activeThreads: () => [...inFlight.keys()], get listening() { return listening; } };
}

module.exports = { createGateway };
