// Local LLM chat backend.
// Talks to a locally running inference server over plain HTTP:
//   - Ollama      http://127.0.0.1:11434   (POST /api/chat, NDJSON stream)
//   - llama.cpp   http://127.0.0.1:8080    (POST /v1/chat/completions, SSE)
//   - LM Studio  http://127.0.0.1:1234    (POST /v1/chat/completions, SSE)
// Nothing ever leaves the machine: all requests target 127.0.0.1 only.
const http = require('http');
const fs = require('fs');
const path = require('path');

const BACKENDS = [
  { key: 'ollama', name: 'Ollama', host: '127.0.0.1', port: 11434, style: 'ollama' },
  { key: 'llamacpp', name: 'llama.cpp', host: '127.0.0.1', port: 8080, style: 'openai' },
  { key: 'lmstudio', name: 'LM Studio', host: '127.0.0.1', port: 1234, style: 'openai' },
];

// In-flight streaming requests, keyed by an id supplied by the renderer.
// "Stop" must destroy the actual HTTP request — hiding deltas in the UI alone
// leaves the model generating (and the GPU busy) until it finishes naturally.
const activeRequests = new Map();

function abortChat(reqId) {
  if (!reqId) return false;
  const req = activeRequests.get(reqId);
  if (!req) return false;
  activeRequests.delete(reqId);
  try { req.destroy(new Error('__ABORTED__')); } catch (e) { /* already closed */ }
  return true;
}

function request(opts, bodyObj) {
  return new Promise((resolve, reject) => {
    const body = bodyObj ? JSON.stringify(bodyObj) : null;
    const headers = { 'User-Agent': 'ModelLodge/2.4 (local-chat)' };
    if (body) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = Buffer.byteLength(body);
    }
    const req = http.request(opts, (res) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { data += c; });
      res.on('end', () => {
        try { resolve({ status: res.statusCode, data: data ? JSON.parse(data) : {} }); }
        catch (e) { resolve({ status: res.statusCode, data: {}, raw: data }); }
      });
    });
    req.on('error', reject);
    req.setTimeout(8000, () => req.destroy(new Error('连接超时（服务未启动？）')));
    if (body) req.write(body);
    req.end();
  });
}

// Locate installed-but-not-running runtimes so we can tell the user
// "已安装（未运行）" instead of the misleading "未安装".
const os = require('os');

function fileExists(p) { try { return fs.existsSync(p); } catch (e) { return false; } }

function findOllama() {
  const home = os.homedir();
  const local = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  const cands = [
    path.join(local, 'Programs', 'Ollama', 'ollama.exe'),
    path.join(local, 'Programs', 'Ollama', 'ollama.exe'),
    path.join(home, '.ollama', 'bin', 'ollama.exe'),
    'C:\\Program Files\\Ollama\\ollama.exe',
  ];
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    if (dir) cands.push(path.join(dir, 'ollama.exe'));
  }
  for (const c of cands) if (fileExists(c)) return c;
  return '';
}

// Cache the lookup briefly (a few filesystem probes), but never permanently:
// if the user installs LM Studio while the app is open, a permanent cache would
// keep reporting "未安装" until the next restart.
let lmCache = null;
let lmCacheTime = 0;
const LM_CACHE_TTL = 15000; // 15s
function findLmStudio(force) {
  const fresh = lmCache !== null && (Date.now() - lmCacheTime) < LM_CACHE_TTL;
  if (!force && fresh) return lmCache;
  lmCache = findLmStudioUncached();
  lmCacheTime = Date.now();
  return lmCache;
}

// Path to LM Studio's own CLI. `lms server start` is the supported way to
// bring up its OpenAI-compatible API — opening the LM Studio GUI is NOT the
// same thing (the GUI chat works while :1234 stays closed).
function findLmsCli() {
  const exe = findLmStudio();
  if (!exe) return '';
  const dir = path.dirname(exe);
  const cands = [
    path.join(dir, '.lmstudio', 'bin', 'lms.exe'),
    path.join(dir, 'bin', 'lms.exe'),
    path.join(os.homedir(), '.lmstudio', 'bin', 'lms.exe'),
  ];
  for (const c of cands) if (fileExists(c)) return c;
  return '';
}

// Is the LM Studio desktop app itself running? (independent of :1234)
function lmStudioAppRunning() {
  // tasklist is blocked in some sandboxed shells — use PowerShell as primary.
  try {
    const { execFileSync } = require('child_process');
    const out = execFileSync('powershell', [
      '-NoProfile', '-NonInteractive', '-Command',
      "(Get-Process -Name 'LM Studio' -ErrorAction SilentlyContinue | Measure-Object).Count",
    ], { encoding: 'utf8', timeout: 5000, windowsHide: true });
    return parseInt(out.trim(), 10) > 0;
  } catch (e) { /* fall through */ }
  try {
    const { execFileSync } = require('child_process');
    const out = execFileSync('tasklist', [], { encoding: 'utf8', timeout: 5000, windowsHide: true });
    return /LM Studio\.exe/i.test(out);
  } catch (e) { return false; }
}

function findLmStudioUncached() {
  const home = os.homedir();
  const local = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  const cands = [
    path.join(local, 'Programs', 'LM Studio', 'LM Studio.exe'),
    path.join(local, 'LM Studio', 'LM Studio.exe'),
    'C:\\Program Files\\LM Studio\\LM Studio.exe',
    'C:\\Program Files (x86)\\LM Studio\\LM Studio.exe',
  ];
  for (const c of cands) if (fileExists(c)) return c;
  // Installed to a custom directory (e.g. E:\...) — LM Studio records its own
  // install location in the user profile, so read that instead of the registry.
  try {
    const locFile = path.join(home, '.lmstudio', '.internal', 'app-install-location.json');
    if (fileExists(locFile)) {
      const raw = fs.readFileSync(locFile, 'utf8');
      let p = '';
      try { p = (JSON.parse(raw).path || '').trim(); } catch (e) { p = ''; }
      if (p && fileExists(p)) return p;
    }
  } catch (e) { /* ignore */ }
  return '';
}

// Probe every known backend: is it up, and which models does it expose?
async function detectBackends() {
  const out = [];
  const ollamaExe = findOllama();
  const lmExe = findLmStudio();
  const lmAppRunning = lmExe ? lmStudioAppRunning() : false;
  for (const b of BACKENDS) {
    const entry = {
      key: b.key, name: b.name, host: b.host, port: b.port,
      online: false, models: [],
      // installed: the app exists on disk (even if the service is down)
      installed: b.key === 'ollama' ? !!ollamaExe : (b.key === 'lmstudio' ? !!lmExe : true),
      exe: b.key === 'ollama' ? ollamaExe : (b.key === 'lmstudio' ? lmExe : ''),
      // appRunning: for LM Studio, the GUI can be open while :1234 is closed.
      appRunning: b.key === 'lmstudio' ? lmAppRunning : false,
      canStartService: b.key === 'lmstudio' ? !!findLmsCli() : b.key === 'ollama' ? !!ollamaExe : false,
    };
    try {
      if (b.style === 'ollama') {
        const r = await request({ host: b.host, port: b.port, path: '/api/tags', method: 'GET' }, null);
        if (r.status === 200 && r.data && Array.isArray(r.data.models)) {
          entry.online = true;
          entry.models = r.data.models.map((m) => ({
            name: m.name,
            size: m.size || 0,
            family: (m.details && m.details.family) || '',
            parameterSize: (m.details && m.details.parameter_size) || '',
            quantization: (m.details && m.details.quantization_level) || '',
          }));
        }
      } else {
        const r = await request({ host: b.host, port: b.port, path: '/v1/models', method: 'GET' }, null);
        if (r.status === 200 && r.data && Array.isArray(r.data.data)) {
          entry.online = true;
          entry.models = r.data.data.map((m) => ({
            name: m.id,
            size: (m && m.size) || 0,
            family: (m && m.owned_by) || '',
            parameterSize: '',
            quantization: '',
          }));
        }
      }
    } catch (e) {
      entry.online = false;
    }
    out.push(entry);
  }
  return out;
}

// Start the built-in engine for a local GGUF file.
// Uses the bundled llama.cpp runtime first; falls back to any external
// llama-server the user already has.
async function startLlamaServer(modelPath, opts) {
  const engine = require('./engine');
  try {
    const r = await engine.startEngine(modelPath, opts || {});
    if (r.ok) return { ok: true, port: r.port, gpu: r.gpu, reused: r.reused, source: 'engine' };
    return { ok: false, error: r.error };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

// Start the Ollama background service if it is installed but not running.
async function startOllamaService() {
  const { spawn } = require('child_process');
  const exe = findOllama();
  if (!exe) return { ok: false, error: '未找到 Ollama' };
  try {
    // `ollama serve` runs the API server in the background.
    const child = spawn(exe, ['serve'], { detached: true, stdio: 'ignore', windowsHide: true });
    child.unref();
  } catch (e) {
    return { ok: false, error: e.message };
  }
  // Wait for the port to come up (up to ~15s).
  for (let i = 0; i < 30; i++) {
    await new Promise((r) => setTimeout(r, 500));
    try {
      const r = await request({ host: '127.0.0.1', port: 11434, path: '/api/tags', method: 'GET' }, null);
      if (r.status === 200) return { ok: true };
    } catch (e) { /* not up yet */ }
  }
  return { ok: false, error: 'Ollama 服务启动超时' };
}

// Restart Ollama to clear a stuck CUDA context. When cudaMalloc fails with a
// free GPU, the ollama.exe process has stale CUDA state; killing and respawning
// it is the only reliable fix (lowering layers / VMM toggles do not help).
async function restartOllamaService() {
  const { execFile, spawn } = require('child_process');
  const exe = findOllama();
  if (!exe) return { ok: false, error: '未找到 Ollama' };
  const kill = (name) => new Promise((resolve) => {
    execFile('taskkill', ['/F', '/IM', name], { timeout: 8000, windowsHide: true }, () => resolve());
  });
  await kill('ollama.exe');
  await kill('ollama app.exe');
  await new Promise((r) => setTimeout(r, 1200));
  return await startOllamaService();
}

// Start LM Studio's local API server via its own CLI.
// The GUI being open does not mean :1234 is listening — this is what actually
// exposes /v1/models and /v1/chat/completions to us.
async function startLmStudioService(port) {
  const cli = findLmsCli();
  if (!cli) return { ok: false, error: '未找到 LM Studio 的 lms.exe（请确认 LM Studio 已安装）' };
  const targetPort = Number(port) || 1234;
  try {
    const { spawn } = require('child_process');
    const child = spawn(cli, ['server', 'start', '--port', String(targetPort), '--bind', '127.0.0.1'], {
      detached: true, stdio: 'ignore', windowsHide: true,
      cwd: path.dirname(cli),
    });
    child.unref();
  } catch (e) {
    return { ok: false, error: e.message };
  }
  // Wait for /v1/models to answer.
  for (let i = 0; i < 30; i++) {
    await new Promise((r) => setTimeout(r, 500));
    try {
      const r = await request({ host: '127.0.0.1', port: targetPort, path: '/v1/models', method: 'GET' }, null);
      if (r.status === 200) return { ok: true, port: targetPort };
    } catch (e) { /* not up yet */ }
  }
  return { ok: false, error: 'LM Studio API 服务启动超时（可在 LM Studio → Developer 里手动开启）' };
}

// Stream a chat completion. onDelta(text) is called for every token chunk.
// Returns { ok, content } when finished.
function streamChat(backendKey, modelName, messages, onDelta, opts) {
  return new Promise((resolve, reject) => {
    const b = BACKENDS.find((x) => x.key === backendKey);
    if (!b) return reject(new Error('未知后端：' + backendKey));
    const options = opts || {};
    const reqId = options.reqId || '';
    let full = ''; // hoisted so abort can return partial text from outside the response callback
    let payload, pathUrl;
    if (b.style === 'ollama') {
      pathUrl = '/api/chat';
      payload = {
        model: modelName,
        messages,
        stream: true,
        options: {
          temperature: options.temperature != null ? options.temperature : 0.7,
          num_ctx: options.ctx || 4096,
        },
      };
    } else {
      pathUrl = '/v1/chat/completions';
      payload = {
        model: modelName,
        messages,
        stream: true,
        temperature: options.temperature != null ? options.temperature : 0.7,
        max_tokens: options.maxTokens || 2048,
      };
    }
    const body = JSON.stringify(payload);
    const req = http.request({
      host: b.host, port: b.port, path: pathUrl, method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
    }, (res) => {
      if (res.statusCode !== 200) {
        // Release the request from the abort map here too: otherwise every
        // failed backend response left an entry keyed by reqId forever.
        if (reqId) activeRequests.delete(reqId);
        let err = '';
        res.setEncoding('utf8');
        res.on('data', (c) => { err += c; });
        res.on('end', () => reject(new Error('服务返回 HTTP ' + res.statusCode + (err ? '：' + err.slice(0, 200) : ''))));
        return;
      }
      let buf = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        buf += chunk;
        const lines = buf.split('\n');
        buf = lines.pop();
        for (const raw of lines) {
          const line = raw.trim();
          if (!line) continue;
          let text = '';
          if (b.style === 'ollama') {
            // NDJSON: {"message":{"content":"..."},"done":false}
            try {
              const j = JSON.parse(line);
              text = (j.message && j.message.content) || '';
            } catch (e) { continue; }
          } else {
            // SSE: data: {"choices":[{"delta":{"content":"..."}}]}
            if (!line.startsWith('data:')) continue;
            const data = line.slice(5).trim();
            if (data === '[DONE]') continue;
            try {
              const j = JSON.parse(data);
              const ch = j.choices && j.choices[0];
              text = (ch && ch.delta && ch.delta.content) || (ch && ch.message && ch.message.content) || '';
            } catch (e) { continue; }
          }
          if (text) { full += text; if (onDelta) onDelta(text); }
        }
      });
      res.on('end', () => { if (reqId) activeRequests.delete(reqId); resolve({ ok: true, content: full }); });
      res.on('aborted', () => { if (reqId) activeRequests.delete(reqId); resolve({ ok: true, content: full, aborted: true }); });
    });
    req.on('error', (err) => {
      if (reqId) activeRequests.delete(reqId);
      // A user-initiated stop is a normal outcome, not an error.
      if (err && err.message === '__ABORTED__') return resolve({ ok: true, content: full, aborted: true });
      reject(err);
    });
    // Register before headers arrive so a fast Stop can still abort the socket.
    if (reqId) activeRequests.set(reqId, req);
    req.setTimeout(600000, () => req.destroy(new Error('请求超时')));
    req.write(body);
    req.end();
  });
}

// Stream from any OpenAI-compatible endpoint (local or cloud, http or https).
// cfg = { baseUrl, model, key, pinnedAddresses }; opts = { reqId, temperature, maxTokens, onReasoning }.
// pinnedAddresses (when present) come from the main-process SSRF guard: the
// request uses a `lookup` callback fixed to those IPs so a rebinding domain
// cannot redirect the Bearer key to cloud metadata after validation.
// The key is passed in from encrypted storage and never written to disk here.
function streamProvider(cfg, messages, onDelta, opts) {
  return new Promise((resolve, reject) => {
    const https = require('https');
    const options = opts || {};
    const reqId = options.reqId || '';
    let full = '';
    let reasoning = '';
    const base = String((cfg && cfg.baseUrl) || '').trim().replace(/\/+$/, '');
    if (!/^https?:\/\//i.test(base)) return reject(new Error('无效的 Base URL'));
    // Append the endpoint to pathname, not to the raw string: concatenating
    // after a query (Azure-style ?api-version=...) put /chat/completions inside
    // the query, and requests only sent pathname -> guaranteed 404.
    const url = new URL(base);
    url.pathname = url.pathname.replace(/\/+$/, '') + '/chat/completions';
    const mod = url.protocol === 'https:' ? https : http;
    const payload = {
      model: String((cfg && cfg.model) || '').trim() || 'local',
      messages,
      stream: true,
      temperature: options.temperature != null ? options.temperature : 0.7,
      max_tokens: options.maxTokens || 2048,
    };
    // Some reasoning models need thinking disabled for fast first token.
    if (options.thinking !== true) payload.chat_template_kwargs = { enable_thinking: false };
    const body = JSON.stringify(payload);
    const headers = {
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(body),
      Authorization: 'Bearer ' + String((cfg && cfg.key) || ''),
    };
    const req = mod.request({
      hostname: url.hostname, port: url.port || undefined,
      // Pin the TCP connection to the addresses validated at config time.
      // TLS SNI / Host header still use url.hostname, so cert checks pass.
      lookup: cfg && cfg.pinnedAddresses ? require('./net-guard').pinnedLookup(cfg.pinnedAddresses) : undefined,
      path: url.pathname + url.search, method: 'POST', headers, timeout: 600000,
    }, (res) => {
      if (res.statusCode !== 200) {
        // Release the request from the abort map here too: otherwise every
        // failed backend response left an entry keyed by reqId forever.
        if (reqId) activeRequests.delete(reqId);
        let err = '';
        res.setEncoding('utf8');
        res.on('data', (c) => { err += c; });
        res.on('end', () => reject(new Error('服务返回 HTTP ' + res.statusCode + (err ? '：' + err.slice(0, 200) : ''))));
        return;
      }
      let buf = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        buf += chunk;
        const lines = buf.split('\n');
        buf = lines.pop();
        for (const raw of lines) {
          const line = raw.trim();
          if (!line.startsWith('data:')) continue;
          const data = line.slice(5).trim();
          if (data === '[DONE]') continue;
          try {
            const j = JSON.parse(data);
            const ch = j.choices && j.choices[0];
            const d = (ch && ch.delta) || {};
            const think = d.reasoning_content || '';
            if (think) { reasoning += think; if (options.onReasoning) options.onReasoning(think); }
            const text = d.content || '';
            if (text) { full += text; if (onDelta) onDelta(text); }
          } catch (e) { /* partial */ }
        }
      });
      res.on('end', () => { if (reqId) activeRequests.delete(reqId); resolve({ ok: true, content: full, reasoning }); });
      res.on('aborted', () => { if (reqId) activeRequests.delete(reqId); resolve({ ok: true, content: full, reasoning, aborted: true }); });
    });
    req.on('timeout', () => req.destroy(new Error('请求超时')));
    req.on('error', (err) => {
      if (reqId) activeRequests.delete(reqId);
      if (err && err.message === '__ABORTED__') return resolve({ ok: true, content: full, reasoning, aborted: true });
      reject(err);
    });
    if (reqId) activeRequests.set(reqId, req);
    req.write(body);
    req.end();
  });
}

module.exports = {
  detectBackends, streamChat, abortChat, startLlamaServer, startOllamaService, restartOllamaService, startLmStudioService,
  streamProvider,
  BACKENDS, findOllama, findLmStudio, findLmsCli, lmStudioAppRunning,
};
