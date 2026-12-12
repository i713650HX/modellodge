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
const router = require('./model-router');
const reqLog = require('./api-request-log');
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

// ---- Advanced routing / skills (injected by main.js) --------------------
// api-server is deliberately kept free of Electron + secrets dependencies so
// audit scripts can require it under plain node. main.js injects:
//   setRouterConfig(cfgIn)        -> validated routing config
//   setSkills(list)               -> skills exposed as skill:* virtual models
//   setProviderResolver(fn)       -> async (id) => { baseUrl, key, model,
//                                     pinnedAddresses } | null (SSRF-checked)
// With no injection, behaviour is the original single-engine passthrough.
let routeCfg = router.normalizeRouter({});
let apiSkills = [];
let providerResolver = null;
const providerHealth = router.createHealth();

function setRouterConfig(cfgIn) { routeCfg = router.normalizeRouter(cfgIn); return Object.assign({}, routeCfg); }
function setSkills(list) { apiSkills = Array.isArray(list) ? list.slice(0, 100) : []; return apiSkills.length; }
function setProviderResolver(fn) { providerResolver = typeof fn === 'function' ? fn : null; }

function requestLog(opts) {
  const o = opts && typeof opts === 'object' ? opts : {};
  if (o.action === 'clear') { providerHealth.reset(); return reqLog.clear(); }
  if (o.action === 'csv') return { ok: true, csv: reqLog.exportCsv(reqLog.list({ limit: 500 })) };
  const filters = {};
  for (const k of ['client', 'ok', 'tier', 'route', 'skill', 'q', 'limit']) {
    if (o[k] !== undefined && o[k] !== '') filters[k] = o[k];
  }
  const stats = reqLog.stats();
  return {
    ok: true,
    items: reqLog.list(filters),
    stats,
    routing: {
      config: routeCfg,
      health: providerHealth.snapshot(),
      lastTier: stats.byTier,
      skills: stats.bySkill,
    },
  };
}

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

// Buffer the incoming body (chat requests need it parsed for routing / skill
// injection). 16 MB ceiling matches the old streaming guard.
function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > 16 * 1024 * 1024) { reject(new Error('request too large')); try { req.destroy(); } catch (_) {} return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', (e) => reject(e));
    req.on('aborted', () => reject(new Error('aborted')));
  });
}

// Pull token usage out of a response body. Works for both a single JSON reply
// and an SSE stream whose final chunk carries `usage` (OpenAI-compatible).
function extractUsage(text) {
  let prompt = 0; let completion = 0;
  let m;
  const reP = /"prompt_tokens"\s*:\s*(\d+)/g;
  while ((m = reP.exec(text))) prompt = Math.max(prompt, Number(m[1]) || 0);
  const reC = /"completion_tokens"\s*:\s*(\d+)/g;
  while ((m = reC.exec(text))) completion = Math.max(completion, Number(m[1]) || 0);
  if (!prompt && !completion) {
    const rePT = /"input_tokens"\s*:\s*(\d+)/g;
    while ((m = rePT.exec(text))) prompt = Math.max(prompt, Number(m[1]) || 0);
    const reCT = /"output_tokens"\s*:\s*(\d+)/g;
    while ((m = reCT.exec(text))) completion = Math.max(completion, Number(m[1]) || 0);
  }
  return { prompt, completion };
}

// Proxy a buffered request to an arbitrary OpenAI-compatible upstream (local
// engine or cloud provider). Response bytes pass through untouched; we only
// tee a copy to parse usage + status for the request dashboard.
function proxyUpstream(req, res, target, body, logEntry, ao) {
  const opt = ao && typeof ao === 'object' ? ao : {};
  return new Promise((resolve) => {
    const mod = target.protocol === 'https:' ? https : http;
    const opts = {
      host: target.host,
      port: target.port || undefined,
      path: target.path,
      method: req.method,
      headers: Object.assign({
        'Content-Type': req.headers['content-type'] || 'application/json',
        'Content-Length': body.length,
      }, target.extraHeaders || {}),
      timeout: 600000,
    };
    if (target.lookup) opts.lookup = target.lookup;
    const respChunks = [];
    let upstreamRes = null;
    let done = false;
    const finalize = (statusOverride, errorText, retryable) => {
      if (done) return;
      done = true;
      let usage = { prompt: 0, completion: 0 };
      try { usage = extractUsage(Buffer.concat(respChunks).toString('utf8')); } catch (_) {}
      const code = statusOverride || (upstreamRes ? upstreamRes.statusCode : 0) || 0;
      const ok = code >= 200 && code < 300;
      const ms = logEntry ? Date.now() - logEntry.at : 0;
      if (!opt.deferLog && logEntry) {
        reqLog.finish(logEntry, {
          status: code, ok, ms, attempt: opt.attempt || 1,
          promptTokens: usage.prompt, completionTokens: usage.completion,
          error: errorText || '',
        });
      }
      resolve({ ok, status: code, retryable: !!retryable, usage, ms, error: errorText || '' });
    };
    let upstream;
    try {
      upstream = mod.request(opts, (up) => {
        upstreamRes = up;
        const outHeaders = {};
        for (const k of ['content-type', 'cache-control']) if (up.headers[k]) outHeaders[k] = up.headers[k];
        if (logEntry && logEntry.tier) outHeaders['X-ModelLodge-Tier'] = logEntry.tier;
        if (logEntry && logEntry.route) outHeaders['X-ModelLodge-Route'] = encodeURIComponent(logEntry.route);
        if (logEntry && logEntry.reason) outHeaders['X-ModelLodge-Reason'] = encodeURIComponent(logEntry.reason);
        res.writeHead(up.statusCode || 502, outHeaders);
        up.on('data', (c) => { if (respChunks.length < 4000) respChunks.push(c); });
        up.pipe(res);
        up.on('end', () => finalize());
      });
    } catch (e) {
      if (!opt.canRetry && !res.headersSent) {
        sendJson(res, 502, { error: { message: 'bad upstream: ' + e.message, type: 'modellodge_error' } });
      }
      return finalize(502, e.message, true);
    }
    upstream.on('error', (e) => {
      if (!opt.canRetry) {
        if (!res.headersSent) sendJson(res, 502, { error: { message: 'upstream unreachable: ' + e.message, type: 'modellodge_error' } });
        else try { res.end(); } catch (_) {}
      }
      finalize(502, e.message, true);
    });
    const killUpstream = () => {
      try { if (upstreamRes && !upstreamRes.destroyed) upstreamRes.destroy(); } catch (_) {}
      try { if (!upstream.destroyed) upstream.destroy(); } catch (_) {}
    };
    res.on('close', () => { if (!res.writableEnded) { killUpstream(); finalize(0, 'client cancelled', false); } });
    req.on('aborted', killUpstream);
    upstream.setTimeout(600000, () => { killUpstream(); finalize(504, 'upstream timeout', true); });
    upstream.end(body);
  });
}

function localTarget(port, reqPath, search) {
  const p = Number(port);
  if (!Number.isInteger(p) || p < 1 || p > 65535) return null;
  return { host: '127.0.0.1', port: p, protocol: 'http:', path: reqPath + (search || '') };
}

// Turn a router target descriptor into a concrete upstream target. Returns
// null when a provider cannot be resolved (bad URL / revoked key / SSRF block).
async function targetForDescriptor(tgt, json, p, search, st) {
  if (!tgt || tgt.kind !== 'provider' || !providerResolver) {
    return { target: localTarget(st.port, p, search), body: Buffer.from(JSON.stringify(json)) };
  }
  const pr = await providerResolver(tgt.id);
  if (!pr || !pr.baseUrl) return null;
  const u = new URL(pr.baseUrl.replace(/\/+$/, '') + '/chat/completions');
  const out = Object.assign({}, json, { model: tgt.model });
  return {
    target: {
      host: u.hostname,
      port: u.port ? Number(u.port) : (u.protocol === 'https:' ? 443 : 80),
      protocol: u.protocol,
      path: u.pathname + u.search,
      extraHeaders: { Authorization: 'Bearer ' + String(pr.key || '') },
      lookup: pr.pinnedAddresses ? require('./net-guard').pinnedLookup(pr.pinnedAddresses) : undefined,
    },
    body: Buffer.from(JSON.stringify(out)),
  };
}

// Parse X-ModelLodge-Args: a small JSON object of skill template variables.
function headerArgs(req) {
  const raw = String((req.headers && req.headers['x-modellodge-args']) || '');
  if (!raw) return {};
  try {
    const v = JSON.parse(Buffer.from(raw, 'base64').toString('utf8'));
    return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
  } catch (_) {}
  try {
    const v = JSON.parse(raw);
    return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
  } catch (_) { return {}; }
}

// Handle a chat completion: skill virtual model -> template render -> route
// decision -> proxy with automatic failover -> one dashboard entry.
// `bodyOverride` is used by /v1/skills/invoke and by internal retries.
async function handleChat(req, res, url, p, st, bodyOverride) {
  let body = bodyOverride;
  if (!body) {
    try { body = await readBody(req); }
    catch (e) { return sendJson(res, e.message === 'request too large' ? 413 : 400, { error: e.message }); }
  }

  let json = null;
  try { json = JSON.parse(body.toString('utf8')); } catch (_) { /* opaque body: pass through */ }
  if (!json) {
    // Non-JSON body: preserve the original byte-for-byte engine passthrough.
    const target = localTarget(st.port, p, url.search || '');
    if (!target) return sendJson(res, 503, { error: { message: 'engine not ready', type: 'modellodge_error' } });
    return proxyUpstream(req, res, target, body, null);
  }

  const messages = Array.isArray(json.messages) ? json.messages : [];
  const requestedModel = String(json.model || '') || 'local';
  const localModelName = String(st.model || 'local').split(/[\\/]/).pop().replace(/\.gguf$/i, '') || 'local';
  const search = url.search || '';
  const headers = req.headers || {};

  // Skill virtual model (or explicit X-ModelLodge-Skill header) injects the
  // rendered prompt as a system message. {{input}} uses the latest user text.
  const skill = router.findSkill(apiSkills, headers['x-modellodge-skill'] || requestedModel);
  let lastUser = '';
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m && m.role === 'user') { lastUser = typeof m.content === 'string' ? m.content : ''; break; }
  }
  let inputText = lastUser;
  if (json.skill_input) { inputText = String(json.skill_input); delete json.skill_input; }
  let args = headerArgs(req);
  if (json.skill_args && typeof json.skill_args === 'object') { args = Object.assign({}, args, json.skill_args); delete json.skill_args; }
  if (skill) {
    json.messages = router.injectSkill(messages, skill, {
      input: inputText, args, skills: apiSkills,
    });
    json.model = localModelName;
  }
  // Caller may pin a tier/target via headers even when routing is off — useful
  // when Cherry knows a specific task needs the strong model.
  const forceTier = String(headers['x-modellodge-tier'] || '').toLowerCase();
  const forceTarget = String(headers['x-modellodge-target'] || '');
  const forceOn = routeCfg.enabled || !!forceTier || !!forceTarget;

  let decision = null;
  let chain = [{ kind: 'engine', id: '', model: '', label: 'local engine' }];
  if (forceOn) {
    decision = router.routeDecision(json.messages, routeCfg, providerList(), {
      forceTier: forceTier === 'fast' || forceTier === 'strong' ? forceTier : '',
      forceTarget,
      client: reqLog.clientFromUA(headers['user-agent']),
      health: providerHealth,
    });
    chain = decision.chain;
  }
  const first = decision ? decision.primary : chain[0];
  const entry = reqLog.start({
    method: req.method, path: p, userAgent: headers['user-agent'],
    ip: (req.socket && req.socket.remoteAddress) || '',
    model: requestedModel, messages,
    tier: decision ? decision.tier : '',
    route: first.label, routeKind: first.kind,
    reason: decision ? (decision.override || decision.reason) : '',
    score: decision ? decision.score : 0,
    tokensEstimated: decision ? decision.tokens : router.estimateTokens(lastUser),
    skill: skill ? router.skillModel(skill) : '',
  });

  let last = { ok: false, status: 502, retryable: false, usage: { prompt: 0, completion: 0 }, error: 'no target' };
  for (let i = 0; i < chain.length; i++) {
    const tgt = chain[i];
    let prepared = null;
    try { prepared = await targetForDescriptor(tgt, json, p, search, st); }
    catch (_) { prepared = null; }
    if (!prepared || !prepared.target) {
      if (tgt.kind === 'provider') providerHealth.record(tgt.id, false);
      last = { ok: false, status: 502, retryable: true, usage: { prompt: 0, completion: 0 }, error: 'provider unavailable' };
      continue;
    }
    const canRetry = i < chain.length - 1;
    last = await proxyUpstream(req, res, prepared.target, prepared.body, entry, {
      deferLog: canRetry, canRetry, attempt: i + 1,
    });
    if (tgt.kind === 'provider') providerHealth.record(tgt.id, last.ok);
    if (last.ok || !last.retryable) break;
  }
  if (!entry.finished) {
    reqLog.finish(entry, {
      status: last.status || 502, ok: !!last.ok, ms: Date.now() - entry.at,
      attempt: chain.length, promptTokens: last.usage.prompt,
      completionTokens: last.usage.completion, error: last.error,
    });
  }
}

// Provider list is supplied by main.js via setProviderList(); optional.
let providerList = () => [];
function setProviderList(fn) { providerList = typeof fn === 'function' ? fn : () => []; }

async function handle(req, res) {
  let url;
  try { url = new URL(req.url, 'http://localhost'); } catch (_) { return sendJson(res, 400, { error: 'bad url' }); }
  const p = url.pathname;

  // CORS: only same-origin / loopback browser pages. Wildcard removed.
  const allowOrigin = allowedOrigin(req);
  const cors = {};
  if (allowOrigin) {
    cors['Access-Control-Allow-Origin'] = allowOrigin;
    cors['Vary'] = 'Origin';
    cors['Access-Control-Allow-Headers'] = 'Authorization, Content-Type, X-API-Key, X-ModelLodge-Tier, X-ModelLodge-Target, X-ModelLodge-Skill, X-ModelLodge-Args';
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

  const allowed = ['/v1/models', '/v1/chat/completions', '/v1/completions', '/v1/embeddings', '/v1/skills', '/v1/skills/invoke'];
  if (!allowed.includes(p)) return sendJson(res, 404, { error: { message: 'not found', type: 'invalid_request_error' } });

  const st = engine.engineStatus();
  const now = Math.floor(Date.now() / 1000);

  // /v1/skills — discovery endpoint so clients can enumerate callable skills.
  if (p === '/v1/skills' && req.method === 'GET') {
    const skillCalls = reqLog.stats().bySkill;
    return sendJson(res, 200, {
      object: 'list',
      data: apiSkills.map((s) => {
        const prompt = String(s.prompt || '');
        const vars = new Set();
        let vm;
        const varRe = /\{\{args\.([a-z0-9_\u4e00-\u9fa5]+)\}\}/gi;
        while ((vm = varRe.exec(prompt))) vars.add(vm[1]);
        const sv = /\ \{\{skill:/.test(' ' + prompt);
        return {
          id: router.skillModel(s),
          object: 'skill',
          name: String(s.name || ''),
          description: String(s.desc || ''),
          variables: [...vars],
          accepts_input: /\{\{input\}\}/i.test(prompt),
          composes: !!sv,
          calls: skillCalls[router.skillModel(s)] || 0,
          created: now,
          owned_by: 'modellodge',
        };
      }),
    });
  }

  // /v1/skills/invoke — direct workflow call: {"skill":"名称","input":"...","args":{...}}
  // Returns a normal OpenAI chat-completion response so any OpenAI client can
  // trigger a stored skill without knowing the skill: model convention.
  if (p === '/v1/skills/invoke' && req.method === 'POST') {
    let raw;
    try { raw = await readBody(req); }
    catch (e) { return sendJson(res, e.message === 'request too large' ? 413 : 400, { error: e.message }); }
    let inv = null;
    try { inv = JSON.parse(raw.toString('utf8')); } catch (_) {}
    if (!inv || typeof inv !== 'object') {
      return sendJson(res, 400, { error: { message: 'expected JSON body', type: 'invalid_request_error' } });
    }
    const sk = router.findSkill(apiSkills, inv.skill || inv.model || inv.id);
    if (!sk) {
      return sendJson(res, 404, { error: { message: 'unknown skill', type: 'invalid_request_error' } });
    }
    const msgs = Array.isArray(inv.messages) ? inv.messages.slice() : [];
    const input = inv.input !== undefined ? inv.input : inv.prompt;
    if (input !== undefined && input !== null && String(input)) {
      msgs.push({ role: 'user', content: String(input) });
    }
    if (!msgs.length) {
      return sendJson(res, 400, { error: { message: 'input or messages required', type: 'invalid_request_error' } });
    }
    const chatBody = Object.assign({}, inv, {
      model: router.skillModel(sk),
      messages: msgs,
      skill_args: inv.args && typeof inv.args === 'object' ? inv.args : undefined,
    });
    delete chatBody.skill; delete chatBody.input; delete chatBody.prompt;
    delete chatBody.args; delete chatBody.id;
    const st2 = engine.engineStatus();
    if (!st2.running) {
      if (!(routeCfg.enabled && providerList().length)) {
        return sendJson(res, 503, { error: { message: 'no model or cloud provider available', type: 'modellodge_error' } });
      }
      st2.port = 0;
    }
    return handleChat(req, res, url, '/v1/chat/completions', st2, Buffer.from(JSON.stringify(chatBody)));
  }

  const stReady = !!st.running;
  // A chat request can still be served by a cloud provider even with no local
  // GGUF loaded — but only when routing is on and a provider target exists.
  const cloudOnly = routeCfg.enabled && providerList().length > 0;

  if (p === '/v1/models' && req.method === 'GET') {
    // Without a local model AND without cloud routing, keep the historical 503
    // so clients clearly know nothing is loadable right now.
    if (!stReady && !cloudOnly) {
      return sendJson(res, 503, { error: { message: 'No model loaded in ModelLodge. Load a GGUF in the chat view first.', type: 'modellodge_error' } });
    }
    const name = String(st.model || 'local').split(/[\\/]/).pop().replace(/\.gguf$/i, '') || 'local';
    const data = stReady
      ? [{ id: name, object: 'model', created: now, owned_by: 'modellodge' }]
      : [];
    for (const s of apiSkills) {
      data.push({ id: router.skillModel(s), object: 'model', created: now, owned_by: 'modellodge', description: String(s.desc || '') });
    }
    return sendJson(res, 200, { object: 'list', data });
  }

  if (!stReady && !cloudOnly) {
    return sendJson(res, 503, { error: { message: 'No model loaded in ModelLodge. Load a GGUF in the chat view first.', type: 'modellodge_error' } });
  }

  if (req.method !== 'POST') return sendJson(res, 405, { error: 'method not allowed' });
  if (p === '/v1/embeddings') {
    return sendJson(res, 501, { error: { message: 'embeddings are not exposed by this endpoint', type: 'modellodge_error' } });
  }
  if (p === '/v1/chat/completions') {
    // Cloud-only mode has no engine port: fabricate a target that handleChat
    // will replace with the routed provider.
    if (!stReady) st.port = 0;
    return handleChat(req, res, url, p, st);
  }
  // /v1/completions keeps the original byte-for-byte passthrough (no routing).
  if (!stReady) return sendJson(res, 503, { error: { message: 'engine not ready', type: 'modellodge_error' } });
  const target = localTarget(st.port, p, url.search);
  return proxyRaw(req, res, target, p, url.search);
}

// Legacy streaming passthrough for /v1/completions (body not buffered here).
function proxyRaw(req, res, target, reqPath, search) {
  return new Promise((resolve) => {
    if (!target) { sendJson(res, 503, { error: 'engine not ready' }); return resolve(); }
    const upstream = http.request({
      host: target.host, port: target.port, path: reqPath + (search || ''),
      method: req.method, headers: { 'Content-Type': req.headers['content-type'] || 'application/json' },
    }, (up) => {
      const out = {};
      for (const k of ['content-type', 'cache-control']) if (up.headers[k]) out[k] = up.headers[k];
      res.writeHead(up.statusCode || 502, out);
      up.pipe(res);
    });
    upstream.on('error', (e) => { if (!res.headersSent) sendJson(res, 502, { error: e.message }); else try { res.end(); } catch (_) {} resolve(); });
    req.pipe(upstream);
  });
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
  // Advanced: routing / skills / request dashboard (injected by main.js).
  setRouterConfig, setSkills, setProviderResolver, setProviderList, requestLog,
  // Exposed for audit scripts.
  extractUsage,
};
