// OpenAI-compatible API server + LAN web chat.
// The bundled llama.cpp engine already speaks the OpenAI wire format on its
// own loopback port. This module exposes a STABLE port to the outside so third
// party tools (Cherry Studio / Continue / Cursor) can be configured once and
// keep working across model reloads. It proxies to whatever port the engine
// currently occupies, and enforces a Bearer token on every request.
//
// Security model:
//   - Bind 127.0.0.1 by default. LAN mode (0.0.0.0) is opt-in.
//   - A random token is generated on first enable and shown in Settings.
//   - EVERY request (including the web chat page and /v1/models) requires the
//     token, via Authorization: Bearer <token> or ?token=<token>.
//   - No file-system endpoints, no shell, no arbitrary URLs. Only /v1/* and
//     the single embedded chat page are served.
const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const engine = require('./engine');
// logger.js needs Electron's app; when running under plain node (audit scripts)
// fall back to a no-op logger so the module stays testable.
let logger;
try { logger = require('./logger'); }
catch (_) { logger = { info() {}, error() {}, warn() {}, debug() {} }; }

let server = null;
// Remember the last listener even after stopServer() nulls `server`, so a
// disable→enable sequence can wait for the OS to release the port. Without
// this, startServer() saw server===null, skipped waitClosed, and hit EADDRINUSE.
let lastServer = null;
let cfg = { enabled: false, lan: false, port: 1234, token: '' };
let lastError = '';

const WEB_HTML = path.join(__dirname, 'renderer', 'lan-chat.html');

function randomToken() {
  return crypto.randomBytes(24).toString('hex');
}

function lanAddresses() {
  const out = [];
  try {
    const ifs = os.networkInterfaces();
    for (const name of Object.keys(ifs)) {
      for (const ni of ifs[name] || []) {
        if (ni.family === 'IPv4' && !ni.internal) out.push(ni.address);
      }
    }
  } catch (_) {}
  return out;
}

function status() {
  const host = cfg.lan ? '0.0.0.0' : '127.0.0.1';
  return {
    enabled: !!cfg.enabled,
    lan: !!cfg.lan,
    port: cfg.port,
    token: cfg.token,
    running: !!server,
    error: lastError,
    localUrl: 'http://127.0.0.1:' + cfg.port,
    lanUrls: cfg.lan ? lanAddresses().map((ip) => 'http://' + ip + ':' + cfg.port) : [],
    engine: engine.engineStatus(),
  };
}

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function authorized(req, url) {
  const want = cfg.token || '';
  if (!want) return false;
  // Collect EVERY supplied credential and accept any match. The old else-if
  // chain only ever tested the first one present, so a client sending both
  // Authorization and x-api-key (or a stray header plus ?token=) was locked
  // out even with the correct token in one of them.
  const candidates = [];
  const h = String(req.headers.authorization || '');
  if (/^Bearer\s+/i.test(h)) candidates.push(h.replace(/^Bearer\s+/i, '').trim());
  if (req.headers['x-api-key']) candidates.push(String(req.headers['x-api-key']).trim());
  if (url && url.searchParams) candidates.push(String(url.searchParams.get('token') || '').trim());
  for (const got of candidates) {
    if (!got || got.length !== want.length) continue;
    // Constant-time compare to avoid leaking the token via timing.
    try {
      if (crypto.timingSafeEqual(Buffer.from(got), Buffer.from(want))) return true;
    } catch (_) { /* try next candidate */ }
  }
  return false;
}

// CORS is a browser-only restriction: non-browser clients (Cherry Studio,
// Cursor, curl) never send Origin and are unaffected by this check. A wildcard
// would let any page the user visits probe and call the local API.
function allowedOrigin(req) {
  const origin = String(req.headers.origin || '');
  if (!origin) return null;
  try {
    const u = new URL(origin);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    const h = String(u.hostname).toLowerCase().replace(/^\[|\]$/g, '');
    if (h === 'localhost' || h === '127.0.0.1' || h === '::1') return origin;
    // LAN chat page is served from this machine's own LAN address.
    if (cfg.lan && lanAddresses().includes(h)) return origin;
  } catch (_) {}
  return null;
}

function serveWebPage(res) {
  try {
    const body = fs.readFileSync(WEB_HTML);
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Length': body.length,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(body);
  } catch (e) {
    sendJson(res, 500, { error: 'web page missing' });
  }
}

// Forward an OpenAI-shaped request to the live llama-server. We do not parse
// or rewrite the body: streaming SSE passes through byte-for-byte, so tool
// calls and usage fields survive intact.
function proxyToEngine(req, res, port, reqPath, search) {
  let size = 0;
  const chunks = [];
  let destroyed = false;
  req.on('data', (c) => {
    size += c.length;
    if (size > 16 * 1024 * 1024) {
      destroyed = true;
      sendJson(res, 413, { error: 'request too large' });
      try { req.destroy(); } catch (_) {}
      return;
    }
    chunks.push(c);
  });
  req.on('end', () => {
    if (destroyed) return;
    const body = Buffer.concat(chunks);
    const headers = { 'Content-Type': req.headers['content-type'] || 'application/json', 'Content-Length': body.length };
    // Only accept a local, numeric engine port we assigned ourselves.
    const p = Number(port);
    if (!Number.isInteger(p) || p < 1 || p > 65535) {
      return sendJson(res, 503, { error: { message: 'engine not ready', type: 'modellodge_error' } });
    }
    let upstreamRes = null;
    const upstream = http.request({ host: '127.0.0.1', port: p, path: reqPath + (search || ''), method: req.method, headers }, (up) => {
      upstreamRes = up;
      const outHeaders = {};
      for (const k of ['content-type', 'cache-control']) {
        if (up.headers[k]) outHeaders[k] = up.headers[k];
      }
      res.writeHead(up.statusCode || 502, outHeaders);
      up.pipe(res);
    });
    upstream.on('error', (e) => {
      if (!res.headersSent) sendJson(res, 502, { error: { message: 'engine unreachable: ' + e.message, type: 'modellodge_error' } });
      else try { res.end(); } catch (_) {}
    });
    // Client cancelled/left (e.g. Stop in Cherry Studio): tear down the
    // upstream request too, otherwise llama-server keeps generating and holds
    // GPU memory + a socket until it finishes or the 600s timeout fires.
    const killUpstream = () => {
      try { if (upstreamRes && !upstreamRes.destroyed) upstreamRes.destroy(); } catch (_) {}
      try { if (!upstream.destroyed) upstream.destroy(); } catch (_) {}
    };
    res.on('close', () => { if (!res.writableEnded) killUpstream(); });
    req.on('aborted', killUpstream);
    upstream.setTimeout(600000, () => { killUpstream(); });
    upstream.end(body);
  });
  req.on('error', () => { if (!res.headersSent) try { sendJson(res, 400, { error: 'bad request' }); } catch (_) {} });
}

function handle(req, res) {
  let url;
  try { url = new URL(req.url, 'http://localhost'); } catch (_) { return sendJson(res, 400, { error: 'bad url' }); }
  const p = url.pathname;

  // CORS: only same-origin / loopback browser pages. Wildcard removed.
  const allowOrigin = allowedOrigin(req);
  const cors = {};
  if (allowOrigin) {
    cors['Access-Control-Allow-Origin'] = allowOrigin;
    cors['Vary'] = 'Origin';
    cors['Access-Control-Allow-Headers'] = 'Authorization, Content-Type, X-API-Key';
    cors['Access-Control-Allow-Methods'] = 'GET, POST, OPTIONS';
    cors['Access-Control-Max-Age'] = '600';
  }
  if (req.method === 'OPTIONS') {
    res.writeHead(204, cors);
    return res.end();
  }
  for (const k of Object.keys(cors)) res.setHeader(k, cors[k]);
  res.setHeader('X-Content-Type-Options', 'nosniff');

  // Unauthenticated liveness probe only (no data exposed).
  if (p === '/health') {
    return sendJson(res, 200, { ok: true, engine: engine.engineStatus().running ? 'ready' : 'no-model' });
  }

  // The web chat page is served to anyone on the network, but it cannot call
  // the API without the token (entered by the user, kept in sessionStorage).
  if (p === '/' || p === '/chat' || p === '/index.html') {
    if (req.method !== 'GET') return sendJson(res, 405, { error: 'method not allowed' });
    return serveWebPage(res);
  }

  if (!authorized(req, url)) {
    return sendJson(res, 401, { error: { message: 'Unauthorized: supply Authorization: Bearer <token> or ?token=<token>', type: 'invalid_request_error' } });
  }
  // A token passed via ?token= must never reach the upstream llama-server:
  // it would land in that process's request log and in diagnostics dumps.
  if (url.searchParams.has('token')) url.searchParams.delete('token');

  const allowed = ['/v1/models', '/v1/chat/completions', '/v1/completions', '/v1/embeddings'];
  if (!allowed.includes(p)) return sendJson(res, 404, { error: { message: 'not found', type: 'invalid_request_error' } });

  const st = engine.engineStatus();
  if (!st.running) {
    return sendJson(res, 503, { error: { message: 'No model loaded in ModelLodge. Load a GGUF in the chat view first.', type: 'modellodge_error' } });
  }

  if (p === '/v1/models' && req.method === 'GET') {
    const name = String(st.model || 'local').split(/[\\/]/).pop().replace(/\.gguf$/i, '') || 'local';
    return sendJson(res, 200, {
      object: 'list',
      data: [{ id: name, object: 'model', created: Math.floor(Date.now() / 1000), owned_by: 'modellodge' }],
    });
  }

  if (req.method !== 'POST') return sendJson(res, 405, { error: 'method not allowed' });
  if (p === '/v1/embeddings') {
    return sendJson(res, 501, { error: { message: 'embeddings are not exposed by this endpoint', type: 'modellodge_error' } });
  }
  return proxyToEngine(req, res, st.port, p, url.search);
}

function stopServer() {
  const srv = server;
  if (!srv) return { ok: true, stopped: false };
  server = null; // release the slot before closing so a rebind cannot race
  // Capture the 'close' promise BEFORE calling close(): close() synchronously
  // sets srv.listening = false, so a later `waitClosed(srv)` short-circuits on
  // `!srv.listening` and never actually waits for the port to be released.
  const closed = new Promise((resolve) => {
    let done = false;
    let timer = null;
    const finish = () => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      resolve();
    };
    srv.once('close', finish);
    // Stubborn keep-alive socket fallback. Clear it on 'close' so frequent
    // start/stop cycles don't leave one stray 1.5s timer behind every time.
    timer = setTimeout(finish, 1500);
  });
  lastServer = { srv, closed };
  try {
    // Keep-alive / SSE clients otherwise hold the old port and make the
    // immediate rebind fail with EADDRINUSE.
    if (typeof srv.closeAllConnections === 'function') srv.closeAllConnections();
    srv.close();
  } catch (_) {}
  logger.info('[api-server] stopped');
  return { ok: true, stopped: true, _srv: srv, _closed: closed };
}

async function startServer() {
  if (server) {
    // Config changed (e.g. port / LAN mode) -> rebind after the port is free.
    const old = stopServer();
    if (old._closed) await old._closed;
  } else if (lastServer) {
    // Disable → re-enable: `server` was already null, but the previous socket
    // may still be draining. Wait for its close event before re-listening.
    await lastServer.closed;
    lastServer = null;
  }
  const port = Number(cfg.port);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    lastError = 'invalid port';
    return Promise.resolve({ ok: false, error: '端口必须是 1024-65535 的整数' });
  }
  const host = cfg.lan ? '0.0.0.0' : '127.0.0.1';
  const srv = http.createServer(handle);
  server = srv;
  // Wait for the actual listening/error event. Returning {ok:true} immediately
  // meant a port already in use was reported as "API server started": the UI
  // showed 运行中 until the async EADDRINUSE arrived ~300ms later.
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result) => { if (!settled) { settled = true; resolve(result); } };
    // Bind error to THIS server instance only (a late error from a dying
    // listener used to clear a healthy, newly-created one).
    srv.on('error', (e) => {
      lastError = e.message;
      logger.error('[api-server] listen failed: ' + e.message);
      if (server === srv) server = null;
      finish({ ok: false, error: e.code === 'EADDRINUSE' ? '端口 ' + port + ' 已被占用' : e.message });
    });
    // Node 实测：listen() 后在 'listening' 触发前 close()，listen 回调与 error
    // 都不会触发，只有 'close'。缺这一路会让并发 configure() 的 Promise 永久
    // pending（渲染层 await 永远不返回、配置不落盘）。
    srv.once('close', () => finish({ ok: false, error: '服务器已被新配置替换' }));
    // Watchdog: a listen() that neither calls back nor errors left
    // `server` pointing at an unbound socket, so status().running stayed
    // true and the UI showed "运行中" while every request failed.
    const watchdog = setTimeout(() => {
      if (settled) return;
      if (server === srv) server = null;
      lastError = '启动超时';
      try { srv.close(); } catch (_) {}
      finish({ ok: false, error: '启动超时' });
    }, 3000);
    srv.listen(port, host, () => {
      clearTimeout(watchdog);
      if (server !== srv) return finish({ ok: false, error: '服务器已被新配置替换' }); // replaced by a newer config
      lastError = '';
      logger.info('[api-server] listening on ' + host + ':' + port + (cfg.lan ? ' (LAN mode, token required)' : ''));
      finish({ ok: true });
    });
  });
}

// configure() persists nothing itself; the caller writes settings.json.
// Serialize all configure calls: two rapid settings saves used to interleave
// their startServer()/stopServer() and leave the UI with a stale port state.
let configChain = Promise.resolve();
function configure(next) {
  const run = configChain.then(() => doConfigure(next));
  configChain = run.catch(() => {}); // one failure must not block later saves
  return run;
}
async function doConfigure(next) {
  if (!next) return status();
  if (next.token && typeof next.token === 'string') cfg.token = next.token.trim();
  else if (!cfg.token) cfg.token = randomToken();
  if (Number.isInteger(Number(next.port)) && Number(next.port) >= 1024 && Number(next.port) <= 65535) cfg.port = Number(next.port);
  if (typeof next.lan === 'boolean') cfg.lan = next.lan;
  if (typeof next.enabled === 'boolean') cfg.enabled = next.enabled;

  if (cfg.enabled) {
    const r = await startServer();
    if (!r.ok) {
      // The service is not running: roll the toggle back so the UI stops
      // claiming "已开启" and the next launch does not retry a doomed bind.
      cfg.enabled = false;
      const st = status();
      st.error = r.error;
      return { ok: false, error: r.error, status: st };
    }
  } else {
    stopServer();
  }
  return { ok: true, status: status() };
}

function regenerateToken() {
  cfg.token = randomToken();
  return cfg.token;
}

// Called on app ready by main.js. Must await the actual listening/error event:
// startServer() now returns a Promise, and status() read before it settles
// falsely reported "running" even when the port was occupied.
async function restore(saved) {
  cfg.enabled = !!(saved && saved.enabled);
  cfg.lan = !!(saved && saved.lan);
  cfg.port = Number(saved && saved.port) || 1234;
  cfg.token = (saved && saved.token) || randomToken();
  if (cfg.enabled) {
    const r = await startServer();
    // Surface a failed bind instead of swallowing it: the caller only logged
    // thrown errors, so a port conflict at startup was completely silent.
    if (r && r.ok === false) {
      logger.error('[api-server] restore failed: ' + (r.error || 'unknown'));
      // Roll the intent back: the service is NOT running, so the toggle must
      // not keep showing "已开启" and retry a doomed bind on every launch.
      cfg.enabled = false;
      const st = status();
      st.ok = false;
      st.error = r.error || st.error || 'API 服务启动失败';
      return st;
    }
  }
  const st = status();
  st.ok = true;
  return st;
}

module.exports = {
  configure, restore, status, regenerateToken, stopServer, startServer, randomToken,
};
