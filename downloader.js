// Model search (Hugging Face / mirror) + universal file downloader.
// Supports any model format (GGUF, safetensors, ONNX, zip...) and arbitrary direct URLs.
// Uses Node https directly — no extra npm dependency.
const https = require('https');
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { URL } = require('url');
const netGuard = require('./net-guard');

const SOURCES = {
  hf: { name: 'Hugging Face', api: 'https://huggingface.co', web: 'https://huggingface.co' },
  mirror: { name: 'HF 镜像 (国内)', api: 'https://hf-mirror.com', web: 'https://hf-mirror.com' },
  ms: { name: 'ModelScope 魔搭', api: 'https://www.modelscope.cn', web: 'https://www.modelscope.cn' },
};

const USER_AGENT = 'ModelLodge/1.0 (+local-model-manager)';

// ---- Multi-threaded segmented download ----
// Each file is fetched in N parallel HTTP Range requests and merged at the end.
// Servers that reject Range fall back to the original single-stream downloader.
const MIN_MULTI_BYTES = 32 * 1024 * 1024;   // don't split small files
const MIN_SEGMENT_BYTES = 4 * 1024 * 1024;  // keep segments reasonably large
let downloadThreads = 8;                    // default segments per file
function setDownloadThreads(n) {
  const v = Math.floor(Number(n));
  if (isFinite(v) && v >= 1 && v <= 16) downloadThreads = v;
}
function getDownloadThreads() { return downloadThreads; }

// Auth header helper: only send the token to the configured HF hosts,
// never forward it to CDN redirects (security).
function authHeaders(token, url) {
  const h = {};
  if (!token) return h;
  try {
    const host = new URL(url).hostname.toLowerCase();
    if (host === 'huggingface.co' || host.endsWith('.huggingface.co') ||
        host === 'hf-mirror.com' || host.endsWith('.hf-mirror.com')) {
      h.Authorization = 'Bearer ' + token;
    }
  } catch (e) { /* ignore invalid URL */ }
  return h;
}

// global token (set by main process from encrypted storage)
let hfToken = '';
function setHfToken(token) { hfToken = token || ''; }

// ---- Proxy support (HTTP/HTTPS, e.g. http://127.0.0.1:7890) ----
// Uses https-proxy-agent (declared production dependency). Agent is attached
// to every HTTP(S) request so downloads/metadata/search all respect it.
let proxyUrl = '';
let HttpsProxyAgent = null;
function setProxy(url) {
  proxyUrl = (url || '').trim();
  if (!proxyUrl) return;
  try { HttpsProxyAgent = require('https-proxy-agent').HttpsProxyAgent; }
  catch (e) { HttpsProxyAgent = null; }
}
function agentFor(url) {
  if (!proxyUrl || !HttpsProxyAgent) return undefined;
  // never proxy localhost
  try { if (new URL(url).hostname === '127.0.0.1' || new URL(url).hostname === 'localhost') return undefined; }
  catch (e) { /* ignore */ }
  return new HttpsProxyAgent(proxyUrl);
}

// ---- Mirror speed test (HEAD request timing) ----
async function testMirrorSpeed(sourceKey) {
  const src = SOURCES[sourceKey] || SOURCES.mirror;
  const testUrl = src.api + '/api/models?limit=1';
  const t0 = Date.now();
  return new Promise((resolve) => {
    let done = false;
    const finish = (ms, ok) => { if (done) return; done = true; resolve({ source: sourceKey, ms, ok }); };
    const lib = testUrl.startsWith('https:') ? https : http;
    const req = lib.get(testUrl, {
      headers: { 'User-Agent': USER_AGENT, ...authHeaders(hfToken, testUrl) },
      agent: agentFor(testUrl),
    }, (res) => { res.resume(); finish(Date.now() - t0, res.statusCode === 200); });
    req.on('error', () => finish(Date.now() - t0, false));
    req.setTimeout(8000, () => { req.destroy(); finish(8000, false); });
  });
}

function getJSON(url, redirects = 0) {
  return requestJSON('GET', url, null, redirects);
}

// Generic JSON request (GET / PUT / POST) with automatic retry on
// transient network failures (the CN mirrors time out fairly often).
// Metadata APIs (model search / README / file lists) also follow redirects.
// A compromised mirror must not be able to bounce a Bearer-bearing request
// into cloud metadata or the LAN; validate + pin every redirect target too.
async function guardRedirectTarget(rawUrl) {
  let u;
  try { u = new URL(String(rawUrl)); }
  catch (_) { return { ok: false, error: '重定向地址无效' }; }
  if (!/^https?:$/.test(u.protocol)) return { ok: false, error: '重定向协议不被允许' };
  const checked = await netGuard.resolveSafeHost(u.hostname);
  if (!checked.ok) return checked;
  return { ok: true, lookup: netGuard.pinnedLookup(checked.addresses) };
}

async function requestJSON(method, url, bodyObj, redirects = 0, attempt = 0, lookup) {
  try {
    return await requestJSONOnce(method, url, bodyObj, redirects, lookup);
  } catch (err) {
    const retriable = err && (err.code === 'ETIMEDOUT' || err.code === 'ECONNRESET' ||
      err.code === 'ECONNREFUSED' || err.code === 'EPIPE' || err.code === 'EAI_AGAIN' ||
      /timeout|socket hang up/i.test(err.message || ''));
    if (retriable && attempt < 2) {
      await new Promise((r) => setTimeout(r, 400 * (attempt + 1)));
      return requestJSON(method, url, bodyObj, redirects, attempt + 1, lookup);
    }
    throw err;
  }
}

function requestJSONOnce(method, url, bodyObj, redirects, lookup) {
  return new Promise((resolve, reject) => {
    if (redirects > 5) return reject(new Error('too many redirects'));
    const lib = url.startsWith('https:') ? https : http;
    const headers = { 'User-Agent': USER_AGENT, Accept: 'application/json', ...authHeaders(hfToken, url) };
    let body = null;
    if (bodyObj) {
      body = JSON.stringify(bodyObj);
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = Buffer.byteLength(body);
    }
    const req = lib.request(url, { method, headers, agent: agentFor(url), lookup }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        const next = new URL(res.headers.location, url).toString();
        guardRedirectTarget(next).then((g) => {
          if (!g.ok) return reject(new Error(g.error));
          return requestJSON(method, next, bodyObj, redirects + 1, 0, g.lookup).then(resolve, reject);
        }).catch(reject);
        return;
      }
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error('HTTP ' + res.statusCode));
      }
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => {
        try { resolve(JSON.parse(data)); }
        catch (e) { reject(new Error('invalid JSON response')); }
      });
    });
    req.on('error', reject);
    req.setTimeout(20000, () => req.destroy(new Error('request timeout')));
    if (body) req.write(body);
    req.end();
  });
}

// ---- ModelScope search (public PUT endpoint, no login required) ----
// POST/PUT /api/v1/dolphin/models  ->  { Code, Data:{ Model:{ Models:[...] } } }
async function searchModelScope(query, limit = 30) {
  const url = SOURCES.ms.api + '/api/v1/dolphin/models';
  const data = await requestJSON('PUT', url, {
    PageSize: Math.min(limit, 50),
    PageNumber: 1,
    Query: query,
    SortBy: 'Default',
    Target: '',
    SingleCriterion: [],
    PageSizeByCaller: limit,
  });
  const models = (data && data.Data && data.Data.Model && data.Data.Model.Models) || [];
  return models.map((m) => ({
    id: (m.Path ? m.Path + '/' : '') + m.Name,
    author: m.Path || '',
    name: m.Name,
    downloads: m.Downloads || 0,
    likes: m.Stars || 0,
    tags: (m.Tags || []).slice(0, 12),
    pipeline: (m.Tasks && m.Tasks[0] && m.Tasks[0].Name) || null,
    lastModified: m.LastUpdatedTime ? new Date(m.LastUpdatedTime * 1000).toISOString() : null,
    description: m.Description || '',
    private: false,
    source: 'ms',
  }));
}

// Search ALL models (no format filter) — GGUF, safetensors, ONNX, anything.
async function searchModels(query, sourceKey, limit = 30, typeFilter = '') {
  if (sourceKey === 'ms') return searchModelScope(query, limit);
  const src = SOURCES[sourceKey] || SOURCES.mirror;
  const params = { search: query, limit: String(limit), full: 'false' };
  // optional HF filter: gguf | safetensors | onnx ... or empty for everything
  if (typeFilter) params.filter = typeFilter;
  const url = src.api + '/api/models?' + new URLSearchParams(params);
  const data = await getJSON(url);
  if (!Array.isArray(data)) return [];
  return data.map((m) => ({
    id: m.id || m._id,
    author: (m.id || '').split('/')[0],
    name: (m.id || '').split('/').pop(),
    downloads: m.downloads || 0,
    likes: m.likes || 0,
    tags: (m.tags || []).filter((t) => !t.startsWith('license:')),
    pipeline: m.pipeline_tag || null,
    lastModified: m.lastModified || null,
    private: m.private || false,
    // HF gated repos (Llama / Gemma / etc.) need an accepted licence + Token.
    // We keep them marked instead of pretending ModelScope has the same repo.
    gated: !!m.gated,
    source: sourceKey,
  }));
}

// ---- Model detail page (LM-Studio style: description / params / README) ----
// HF: GET /api/models/{id}?blobs=true  -> gguf{ total, architecture, context_length }, cardData, siblings
// MS: GET /api/v1/models/{ns}/{name}  -> meta
//
// The detail endpoint and the file-list endpoint hit the same HF URL, so we
// cache the raw payload for a short window and serve both from it.
const repoCache = new Map(); // key -> { at, data }
const REPO_CACHE_MS = 30000;
const REPO_CACHE_MAX = 100; // each payload can be hundreds of KB

async function fetchRepoPayload(repoId, sourceKey) {
  const key = sourceKey + '|' + repoId;
  const now = Date.now();
  const hit = repoCache.get(key);
  if (hit && now - hit.at < REPO_CACHE_MS) return hit.data;
  const src = SOURCES[sourceKey] || SOURCES.mirror;
  const data = await getJSON(src.api + '/api/models/' + repoId + '?blobs=true');
  // Expired entries were never evicted: browsing many repos grew the map
  // without bound. Prune on write and cap to a small LRU-ish window.
  for (const [k, v] of repoCache) if (now - v.at >= REPO_CACHE_MS) repoCache.delete(k);
  if (repoCache.size >= REPO_CACHE_MAX && !repoCache.has(key)) {
    repoCache.delete(repoCache.keys().next().value); // oldest insertion first
  }
  repoCache.set(key, { at: now, data });
  return data;
}

async function getModelDetail(repoId, sourceKey, revision) {
  if (sourceKey === 'ms') return getModelScopeDetail(repoId, revision);
  const data = await fetchRepoPayload(repoId, sourceKey);
  const gguf = data.gguf || {};
  return {
    id: data.id || repoId,
    author: (data.id || repoId).split('/')[0],
    name: (data.id || repoId).split('/').pop(),
    downloads: data.downloads || 0,
    likes: data.likes || 0,
    lastModified: data.lastModified || null,
    gated: !!data.gated,
    tags: (data.tags || []).filter((t) => !t.startsWith('license:')),
    license: (data.cardData && data.cardData.license) || null,
    baseModel: (data.cardData && data.cardData.base_model) || null,
    description: buildDescriptionFromCard(data.cardData),
    // gguf metadata from the API — no need to download the file to know these
    paramBytes: gguf.total || null,
    architecture: gguf.architecture || null,
    contextLength: gguf.context_length || null,
    totalSize: data.usedStorage || null,
    source: sourceKey,
  };
}

function buildDescriptionFromCard(cardData) {
  if (!cardData) return '';
  const parts = [];
  if (cardData.base_model) parts.push('Base model: ' + cardData.base_model);
  if (cardData.license) parts.push('License: ' + cardData.license);
  if (cardData.language) parts.push('Language: ' + [].concat(cardData.language).join(', '));
  if (cardData.pipeline_tag) parts.push('Task: ' + cardData.pipeline_tag);
  return parts.join(' · ');
}

async function getModelScopeDetail(repoId, revision) {
  const rev = (revision || 'master').replace(/[^a-zA-Z0-9._\-]/g, '');
  const data = await getJSON(SOURCES.ms.api + '/api/v1/models/' + repoId);
  const d = (data && data.Data) || {};
  return {
    id: repoId,
    author: repoId.split('/')[0],
    name: repoId.split('/').pop(),
    downloads: d.Downloads || 0,
    likes: d.Stars || 0,
    lastModified: d.LastUpdatedTime ? new Date(d.LastUpdatedTime * 1000).toISOString() : null,
    gated: false,
    tags: d.Tags || [],
    license: d.License || null,
    baseModel: (d.BaseModel && d.BaseModel[0]) || null,
    description: d.Description || '',
    paramBytes: null,
    architecture: null,
    contextLength: null,
    totalSize: null,
    source: 'ms',
    revision: rev,
  };
}

// Read README (raw markdown) for a model repo.
async function getReadme(repoId, sourceKey, revision) {
  try {
    if (sourceKey === 'ms') {
      const rev = (revision || 'master').replace(/[^a-zA-Z0-9._\-]/g, '');
      const url = SOURCES.ms.api + '/api/v1/models/' + repoId + '/repo?Revision=' + encodeURIComponent(rev) + '&FilePath=README.md';
      const data = await getJSON(url);
      const content = data && data.Data && (data.Data.Content || data.Data.content);
      return typeof content === 'string' ? content : '';
    }
    const src = SOURCES[sourceKey] || SOURCES.mirror;
    const rev = revision || 'main';
    const url = src.api + '/' + repoId + '/raw/' + rev + '/README.md';
    const text = await getText(url);
    return text || '';
  } catch (e) {
    return '';
  }
}

// Raw text GET helper (with retry on transient network failures)
async function getText(url, redirects = 0, lookup) {
  try {
    return await getTextOnce(url, redirects, lookup);
  } catch (err) {
    const retriable = err && (err.code === 'ETIMEDOUT' || err.code === 'ECONNRESET' ||
      err.code === 'EPIPE' || err.code === 'EAI_AGAIN' || /timeout|socket hang up/i.test(err.message || ''));
    if (retriable && redirects < 4) {
      await new Promise((r) => setTimeout(r, 500 * (redirects + 1)));
      return getText(url, redirects + 1, lookup);
    }
    throw err;
  }
}

function getTextOnce(url, redirects, lookup) {
  return new Promise((resolve, reject) => {
    if (redirects > 5) return reject(new Error('too many redirects'));
    const lib = url.startsWith('https:') ? https : http;
    const headers = { 'User-Agent': USER_AGENT, ...authHeaders(hfToken, url) };
    const req = lib.get(url, { headers, agent: agentFor(url), lookup }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        const next = new URL(res.headers.location, url).toString();
        guardRedirectTarget(next).then((g) => {
          if (!g.ok) return reject(new Error(g.error));
          return getText(next, redirects + 1, g.lookup).then(resolve, reject);
        }).catch(reject);
        return;
      }
      if (res.statusCode !== 200) { res.resume(); return reject(new Error('HTTP ' + res.statusCode)); }
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { data += c; });
      res.on('end', () => resolve(data));
    });
    req.on('error', reject);
    req.setTimeout(20000, () => req.destroy(new Error('request timeout')));
  });
}

// Get ALL files for a repo (not just gguf). Detect type from extension.
function detectFileType(fname) {
  const ext = (fname.match(/\.([a-z0-9]+)$/i) || [, ''])[1].toLowerCase();
  const map = {
    gguf: 'GGUF', safetensors: 'SafeTensors', bin: 'BIN', pt: 'PyTorch',
    pth: 'PyTorch', onnx: 'ONNX', ckpt: 'Checkpoint', h5: 'Keras',
    pb: 'TensorFlow', tflite: 'TFLite', npz: 'NumPy', zip: 'ZIP',
    tar: 'TAR', gz: 'GZip', json: 'JSON', py: 'Python', md: '文档',
    pdf: 'PDF', txt: '文本', jinja: '模板',
  };
  if (map[ext]) return map[ext];
  if (!ext) return '文件';
  return ext.toUpperCase();
}

// Get all files for a repo, with smart sorting (model files first, then by size).
async function getModelFiles(repoId, sourceKey, revision) {
  if (sourceKey === 'ms') return getModelScopeFiles(repoId, revision);
  // blobs=true gives us real file sizes -> we can show accurate download sizes
  // before the user clicks, exactly like LM Studio's "Download Options".
  const data = await fetchRepoPayload(repoId, sourceKey);
  const siblings = data.siblings || [];
  // model-like extensions get priority
  const modelExts = /\.(gguf|safetensors|bin|pt|pth|onnx|ckpt|h5|pb|tflite|npz|zip|tar|gz)$/i;
  const files = siblings
    .filter((s) => !s.rfilename.startsWith('.') && !s.rfilename.includes('/.'))
    .map((s) => {
      const fname = path.basename(s.rfilename);
      let quant = null;
      const qm = fname.match(/(iq\d[\w_]*|q\d[\w_]*|fp16|fp32|bf16|f16|f32)/i);
      if (qm) quant = qm[1].toUpperCase();
      // HF LFS objects expose the content SHA256 in lfs.oid (64 hex chars).
      // When present we verify the download byte-for-byte after it lands.
      const lfsOid = s.lfs && /^[a-f0-9]{64}$/i.test(s.lfs.oid || '') ? s.lfs.oid.toLowerCase() : null;
      return {
        name: fname,
        path: s.rfilename,
        size: s.size || null,
        quant,
        sha256: lfsOid,
        type: detectFileType(fname),
        isModel: modelExts.test(fname),
        dir: path.dirname(s.rfilename),
      };
    });
  // model files first, then others; within each group keep original order
  return [
    ...files.filter((f) => f.isModel),
    ...files.filter((f) => !f.isModel),
  ];
}

// ---- Download engine ----
const activeDownloads = new Map(); // id -> { cancelled, paused, ... }

function formatUrl(repoId, filePath, sourceKey, revision) {
  const src = SOURCES[sourceKey] || SOURCES.mirror;
  const rev = (revision || (sourceKey === 'ms' ? 'master' : 'main')).replace(/[^a-zA-Z0-9._\-\/]/g, '');
  if (sourceKey === 'ms') {
    return src.api + '/models/' + repoId + '/resolve/' + rev + '/' + filePath.split('/').map(encodeURIComponent).join('/');
  }
  return src.api + '/' + repoId + '/resolve/' + rev + '/' + filePath.split('/').map(encodeURIComponent).join('/') + '?download=true';
}

// ModelScope file list: GET /api/v1/models/{ns}/{name}/repo/files?Revision=master
async function getModelScopeFiles(repoId, revision) {
  const rev = (revision || 'master').replace(/[^a-zA-Z0-9._\-]/g, '');
  const url = SOURCES.ms.api + '/api/v1/models/' + repoId + '/repo/files?Revision=' + encodeURIComponent(rev);
  const data = await getJSON(url);
  const raw = (data.Data && data.Data.Files) || [];
  const modelExts = /\.(gguf|safetensors|bin|pt|pth|onnx|ckpt|h5|pb|tflite|npz|zip|tar|gz)$/i;
  return raw
    .filter(f => f.Path && !f.Path.startsWith('.'))
    .map(f => {
      const fname = path.basename(f.Path);
      let quant = null;
      const qm = fname.match(/(iq\d[\w_]*|q\d[\w_]*|fp16|fp32|bf16|f16|f32)/i);
      if (qm) quant = qm[1].toUpperCase();
      const size = f.Size ? parseInt(f.Size, 10) : null;
      const sha = (f.Sha256 || f.sha256 || '');
      return { name: fname, path: f.Path, size: isFinite(size) ? size : null, quant,
        sha256: /^[a-f0-9]{64}$/i.test(sha) ? sha.toLowerCase() : null,
        type: detectFileType(fname), isModel: modelExts.test(fname), dir: path.dirname(f.Path) };
    })
    .sort((a, b) => (b.isModel - a.isModel));
}

function requestOnce(url, opts, redirects = 0) {
  return new Promise((resolve, reject) => {
    if (redirects > 8) return reject(new Error('too many redirects'));
    const lib = url.startsWith('https:') ? https : http;
    const req = lib.request(url, {
      method: opts.method || 'GET',
      headers: opts.headers || {},
      agent: agentFor(url),
      // Pin to the IP validated at task intake (direct-URL downloads). A
      // rebinding domain cannot redirect the socket to LAN/metadata mid-flight.
      lookup: opts.lookup,
    }, async (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        const next = new URL(res.headers.location, url).toString();
        // Security: strip Authorization when leaving HF hosts (redirect to CDN)
        const nextOpts = { ...opts, headers: { ...opts.headers } };
        if (nextOpts.headers.Authorization && !authHeaders(hfToken, next).Authorization) {
          delete nextOpts.headers.Authorization;
        }
        // A redirect to a different host must be re-validated AND re-pinned.
        // Dropping lookup and reusing the hostname let a rebinding domain
        // resolve to 169.254.169.254 on the second lookup (SSRF). Literal-IP
        // checks alone never catch a hostname.
        try {
          const nh = new URL(next).hostname.replace(/^\[|\]$/g, '').toLowerCase();
          const oh = new URL(url).hostname.replace(/^\[|\]$/g, '').toLowerCase();
          if (nh !== oh) {
            const checked = await netGuard.resolveSafeHost(nh);
            if (!checked.ok) return reject(new Error('重定向目标指向内网或云元数据，已拒绝'));
            nextOpts.lookup = netGuard.pinnedLookup(checked.addresses);
          }
          // Same-host redirect keeps the already-pinned lookup, but still
          // reject if a literal private IP slipped into the Location header.
          if (netGuard.isBlockedIp(nh)) return reject(new Error('重定向目标指向内网或云元数据，已拒绝'));
        } catch (e) { return reject(e instanceof Error ? e : new Error('重定向校验失败')); }
        return requestOnce(next, nextOpts, redirects + 1).then(resolve, reject);
      }
      resolve(res);
    });
    req.on('error', reject);
    // A server that accepts the socket but never sends headers used to hang
    // forever — the stall watchdog only starts after headers arrive.
    req.setTimeout(30000, () => req.destroy(new Error('request header timeout')));
    if (opts.body) req.write(opts.body);
    req.end();
  });
}

// HEAD request to learn remote file size + Range support (follows redirects).
function headFileInfo(url, redirects = 0, lookup) {
  return new Promise((resolve) => {
    if (redirects > 8) return resolve({ length: null, acceptRanges: '' });
    const lib = url.startsWith('https:') ? https : http;
    const req = lib.request(url, { method: 'HEAD', headers: { 'User-Agent': USER_AGENT, ...authHeaders(hfToken, url) }, agent: agentFor(url), lookup }, async (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        const next = new URL(res.headers.location, url).toString();
        // Same hardening as requestOnce: re-validate + re-pin cross-host
        // redirects instead of dropping lookup and resolving the hostname twice.
        let nextLookup = lookup;
        try {
          const nh = new URL(next).hostname.replace(/^\[|\]$/g, '').toLowerCase();
          const oh = new URL(url).hostname.replace(/^\[|\]$/g, '').toLowerCase();
          if (netGuard.isBlockedIp(nh)) return resolve({ length: null, acceptRanges: '' });
          if (nh !== oh) {
            const checked = await netGuard.resolveSafeHost(nh);
            if (!checked.ok) return resolve({ length: null, acceptRanges: '' });
            nextLookup = netGuard.pinnedLookup(checked.addresses);
          }
        } catch (_) { return resolve({ length: null, acceptRanges: '' }); }
        return headFileInfo(next, redirects + 1, nextLookup).then(resolve);
      }
      res.resume();
      const len = parseInt(res.headers['content-length'], 10);
      resolve({
        length: isFinite(len) && len > 0 ? len : null,
        acceptRanges: String(res.headers['accept-ranges'] || ''),
      });
    });
    req.on('error', () => resolve({ length: null, acceptRanges: '' }));
    req.setTimeout(10000, () => req.destroy());
    req.end();
  });
}
// Backwards-compatible helper used by the single-stream path.
function headContentLength(url, lookup) {
  return headFileInfo(url, 0, lookup).then((i) => i.length);
}

// SECURITY: normalize every file name before it touches the filesystem.
// Only ASCII word chars, dots, dashes, spaces and CJK ideographs are kept.
// Windows device names, leading dots and trailing dots/spaces are rejected.
function safeFileName(raw) {
  let name = String(raw == null ? '' : raw).replace(/\\/g, '/');
  try { name = decodeURIComponent(name); } catch (e) { /* keep raw */ }
  name = name.split('/').filter(Boolean).pop() || '';
  name = name.replace(/[^\w.\- \u4e00-\u9fff]/g, '_')
    .replace(/^[. ]+|[. ]+$/g, '')
    .slice(0, 180);
  const stem = name.split('.')[0].toUpperCase();
  if (!name || /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/.test(stem)) {
    return 'downloaded-file-' + Date.now();
  }
  return name;
}

// Return a path that is guaranteed to stay inside destDir, or null.
function containedPath(destDir, fileName) {
  const full = path.resolve(destDir, fileName);
  const rel = path.relative(path.resolve(destDir), full);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return full;
}

// Guess a file name from a direct URL (handles signed URLs with query strings).
function fileNameFromUrl(url) {
  try {
    const u = new URL(url);
    let name = decodeURIComponent(path.basename(u.pathname));
    if (!name || name === '/' || !name.includes('.')) {
      // fall back to a generic name
      name = 'downloaded-file-' + Date.now();
    }
    return safeFileName(name);
  } catch (e) {
    return 'downloaded-file-' + Date.now();
  }
}

// Stream a file through SHA256 without loading it into memory. Used only when
// the remote metadata supplied an expected hash, so we never hash blindly.
async function hashFile(filePath) {
  const hash = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(filePath)) hash.update(chunk);
  return hash.digest('hex').toLowerCase();
}

// Verify every downloaded file whose entry carried an expected SHA256.
// Results are advisory: a mismatch is reported but never deletes the file.
async function verifyDownloads(planned, skipped, onProgress, id) {
  const checks = [];
  for (const p of planned) {
    const expected = p.sha256 || (p.file && p.file.sha256);
    if (!expected || !fs.existsSync(p.destPath)) continue;
    try {
      onProgress({ id, status: 'verifying', name: p.fileName });
      const actual = await hashFile(p.destPath);
      const ok = actual === String(expected).toLowerCase();
      checks.push({ name: p.fileName, expected, actual, ok });
      onProgress({ id, status: 'verified', name: p.fileName, ok });
    } catch (e) {
      checks.push({ name: p.fileName, expected, ok: false, error: e.message });
    }
  }
  return checks;
}

async function downloadFile(task, onProgress) {
  const { id, destDir } = task;
  const entries = buildDownloadEntries(task);
  if (!entries.length) return { ok: false, error: '没有可下载的文件' };

  const conflict = task.conflict || 'skip';

  // Resolve final destination for every entry (rename policy needs the whole set).
  const planned = entries.map((e) => {
    // SECURITY: sanitize remote file names and verify containment before any write.
    const fileName = safeFileName(e.fileName);
    let destPath = containedPath(destDir, fileName);
    if (!destPath) {
      return { ...e, invalidName: true, destPath: path.join(destDir, 'downloaded-file-' + Date.now()), partPath: '' };
    }
    if (conflict === 'rename' && fs.existsSync(destPath)) {
      const ext = path.extname(fileName);
      const base = path.basename(fileName, ext);
      let i = 1;
      do {
        destPath = containedPath(destDir, base + '-' + i + ext);
        if (!destPath) return { ...e, invalidName: true, destPath: path.join(destDir, 'downloaded-file-' + Date.now()), partPath: '' };
        i++;
      }
      while (fs.existsSync(destPath));
    }
    const threads = e.threads !== undefined ? e.threads
      : (task.threads !== undefined ? task.threads : downloadThreads);
    return { ...e, fileName, destPath, partPath: destPath + '.part', threads };
  });
  const badEntries = planned.filter((p) => p.invalidName);
  if (badEntries.length) return { ok: false, error: '下载文件名不安全，已拒绝写入：' + badEntries[0].fileName };

  // Total size for the whole group (used for the shared progress bar).
  // When entries carry no known size (direct URLs), trust the per-file total
  // reported by the fetcher instead of showing a meaningless "1 byte" total.
  let groupTotal = planned.reduce((s, p) => s + (p.size || 0), 0);
  const groupTotalKnown = groupTotal > 0;
  if (!groupTotal) groupTotal = planned.length;

  // A second start with the same id used to overwrite the control block:
  // cancel/pause then hit the new task while the old one kept writing the
  // same file, and the old finally block deleted the new task's entry.
  if (activeDownloads.has(id)) return { ok: false, error: '该下载任务已在进行中' };
  const ctrl = { cancelled: false, paused: false, pauseResolvers: [], stream: null, streams: [] };
  ctrl.cancelPromise = new Promise((resolve) => { ctrl.cancelTrigger = resolve; });
  activeDownloads.set(id, ctrl);

  let groupLoaded = 0;
  // addLoaded accumulates bytes across all files of the group.
  const addLoaded = (delta) => { groupLoaded += (delta || 0); };

  try {
    fs.mkdirSync(destDir, { recursive: true });

    let skippedCount = 0;
    for (const p of planned) {
      if (ctrl.cancelled) return { ok: false, cancelled: true };
      const useMulti = Number(p.threads) > 1 && !p.invalidName;
      const fetchOne = useMulti ? downloadOneFileMulti : downloadOneFile;
      const res = await fetchOne(p, ctrl, conflict, (loaded, total, speed) => {
        onProgress({ id, status: 'downloading', loaded: groupLoaded + loaded,
          total: groupTotalKnown ? groupTotal : (total || groupTotal), speed, stalled: false });
      }, addLoaded);
      if (!res.ok) return res;
      if (res.skipped) skippedCount++;
    }

    // Integrity check. A mismatch is a FAILED download, not a warning: the
    // corrupt bytes are quarantined as .bad so they can never be loaded as a
    // model. Callers can opt into keeping them with task.keepCorrupt.
    let verification = [];
    try { verification = await verifyDownloads(planned, true, onProgress, id); }
    catch (e) { verification = [{ name: '', ok: false, error: e.message }]; }
    const bad = verification.filter((v) => !v.ok);
    if (bad.length && !task.keepCorrupt) {
      for (const v of bad) {
        const p = planned.find((x) => x.fileName === v.name);
        if (!p || !fs.existsSync(p.destPath)) continue;
        try { fs.renameSync(p.destPath, p.destPath + '.bad'); } catch (_) {}
      }
      onProgress({ id, status: 'hash-mismatch', name: bad[0].name, ok: false });
      return {
        ok: false,
        error: 'SHA256 校验失败，损坏文件已隔离为 .bad：' + (bad[0].name || '未知文件'),
        verification,
        files: planned.map((p) => p.destPath),
      };
    }

    const doneTotal = groupLoaded || groupTotal;
    onProgress({ id, status: 'done', loaded: doneTotal,
      total: groupTotalKnown ? groupTotal : doneTotal, speed: 0 });
    return {
      ok: true, path: planned[0].destPath,
      files: planned.map((p) => p.destPath), verification,
      // Only call the WHOLE task "skipped" when every file was already there.
      // One skipped file out of three must still say "download complete" so
      // the user knows the newly fetched files actually landed.
      skipped: skippedCount === planned.length && skippedCount > 0,
    };
  } finally {
    if (activeDownloads.get(id) === ctrl) activeDownloads.delete(id);
  }
}

// Build the list of concrete files to fetch for a task.
function buildDownloadEntries(task) {
  if (task.url) {
    return [{
      fileName: task.fileName || fileNameFromUrl(task.url),
      url: task.url, size: task.size || 0,
      sha256: task.sha256 || '',
      lookup: task.lookup, // pinned IP from main's SSRF validation
    }];
  }
  if (Array.isArray(task.files) && task.files.length) {
    return task.files.map((f) => ({
      fileName: f.name,
      url: formatUrl(task.repoId, f.path, task.sourceKey, task.revision),
      size: f.size || 0,
      sha256: f.sha256 || (f.lfs && f.lfs.oid) || '',
      file: f,
    }));
  }
  if (task.file) {
    return [{
      fileName: task.file.name,
      url: formatUrl(task.repoId, task.file.path, task.sourceKey, task.revision),
      size: task.file.size || 0,
      sha256: task.file.sha256 || (task.file.lfs && task.file.lfs.oid) || '',
      file: task.file,
    }];
  }
  return [];
}

// Download one file in parallel HTTP Range segments, then merge.
// Range support is verified per segment; any 200 response triggers a clean
// fallback to the original single-stream downloader.
async function downloadOneFileMulti(p, ctrl, conflict, onProgress, setBase) {
  const destPath = p.destPath;
  const partPath = p.partPath;
  const url = p.url;
  const lookup = p.lookup; // pinned IP from SSRF-validated direct URL

  const info = await headFileInfo(url, 0, lookup);
  const total = info.length || p.size || 0;
  const rangeOk = /bytes/i.test(info.acceptRanges || '');
  if (!total || total < MIN_MULTI_BYTES || !rangeOk) {
    return downloadOneFile(p, ctrl, conflict, onProgress, setBase);
  }

  const wanted = Math.max(1, Math.min(16, Math.floor(Number(p.threads) || 1)));
  const n = Math.min(wanted, Math.max(1, Math.ceil(total / MIN_SEGMENT_BYTES)));
  const segSize = Math.ceil(total / n);
  const segPaths = Array.from({ length: n }, (_, i) => partPath + '.seg' + i);
  const segLoaded = new Array(n).fill(0);

  // Honor the same conflict policy as the single-stream path. Without this,
  // the final renameSync would overwrite an existing model even under 'skip'.
  // Look for ANY leftover segment (older runs may have used a larger n).
  const straySeg = (i) => fs.existsSync(partPath + '.seg' + i);
  const hasSegments = Array.from({ length: 32 }, (_, i) => straySeg(i)).some(Boolean);
  // 'skip' must honor the existing file even when a FAILED overwrite left a
  // .part/.seg behind. The old guard required !partPath, so switching the
  // conflict policy to skip resumed the stale partial and the final rename
  // replaced the very file the user asked to keep.
  if (fs.existsSync(destPath) && conflict !== 'overwrite') {
    try { fs.unlinkSync(partPath); } catch (e) { /* ignore */ }
    for (let i = 0; i < 32; i++) { try { fs.unlinkSync(partPath + '.seg' + i); } catch (e) { /* ignore */ } }
    try { fs.unlinkSync(partPath + '.segmeta'); } catch (e) { /* ignore */ }
    setBase(fs.statSync(destPath).size);
    return { ok: true, skipped: true };
  }
  if (fs.existsSync(destPath) && !fs.existsSync(partPath) && !hasSegments) {
    const localSize = fs.statSync(destPath).size;
    if (localSize === total) {
      if (conflict === 'overwrite') {
        // Keep the old file until the NEW download finishes: the final
        // renameSync(partPath, destPath) replaces it atomically on Windows.
        // Deleting here lost the only good copy when the download failed.
      } else {
        // setBase already folded localSize into groupLoaded; a second
        // onProgress(localSize,...) here double-counted the skipped file.
        setBase(localSize);
        return { ok: true, skipped: true };
      }
    } else if (conflict === 'overwrite') {
      // Keep the old file until the NEW download finishes: the final
      // renameSync(partPath, destPath) replaces it atomically on Windows.
      // Deleting here lost the only good copy when the download failed.
    } else {
      // Size mismatch, but 'skip' must NEVER delete what is already on disk.
      setBase(localSize);
      return { ok: true, skipped: true };
    }
  }

  // Segment boundary safety: segs written under a different thread count (n)
  // or for a different total size do not line up with the current ranges —
  // resuming them would splice bytes at the wrong offsets and corrupt the
  // merged file. Persist n+total in a meta file and wipe segs on mismatch.
  const metaPath = partPath + '.segmeta';
  const metaStr = n + ':' + total;
  if (hasSegments) {
    let oldMeta = '';
    try { oldMeta = fs.readFileSync(metaPath, 'utf8').trim(); } catch (e) { /* ignore */ }
    if (oldMeta !== metaStr) {
      for (let i = 0; i < 32; i++) { try { fs.unlinkSync(partPath + '.seg' + i); } catch (e) { /* ignore */ } }
    }
  }
  try { fs.writeFileSync(metaPath, metaStr); } catch (e) { /* ignore */ }

  // A leftover single-stream .part is not valid segment state — but it holds
  // real downloaded bytes. Deleting it silently threw away hours of progress
  // when the user simply raised the thread count. Fall back to the single
  // stream path, which knows how to resume from .part via Range.
  if (fs.existsSync(partPath) && !segPaths.some((sp) => fs.existsSync(sp))) {
    try { fs.unlinkSync(metaPath); } catch (e) { /* ignore */ }
    return downloadOneFile(p, ctrl, conflict, onProgress, setBase);
  }
  for (let i = 0; i < n; i++) {
    const start = i * segSize;
    const end = Math.min(total - 1, (i + 1) * segSize - 1);
    const len = end - start + 1;
    try { segLoaded[i] = Math.min(len, fs.statSync(segPaths[i]).size); }
    catch (e) { segLoaded[i] = 0; }
  }

  let rangeRejected = false;
  let lastReport = Date.now();
  let lastLoaded = segLoaded.reduce((a, b) => a + b, 0);
  const streams = [];
  const report = () => {
    const now = Date.now();
    const sum = segLoaded.reduce((a, b) => a + b, 0);
    if (now - lastReport >= 400) {
      const speed = Math.max(0, Math.round((sum - lastLoaded) / ((now - lastReport) / 1000)));
      onProgress(sum, total, speed);
      lastReport = now; lastLoaded = sum;
    }
  };
  const timer = setInterval(report, 400);

  const downloadSegment = async (i) => {
    const start = i * segSize;
    const end = Math.min(total - 1, (i + 1) * segSize - 1);
    const len = end - start + 1;
    const segPath = segPaths[i];
    for (let attempt = 0; attempt <= 3; attempt++) {
      if (ctrl.cancelled || rangeRejected) return;
      // Refresh from disk on retries so a truncated write never skips bytes.
      try { segLoaded[i] = Math.min(len, fs.statSync(segPath).size); }
      catch (e) { segLoaded[i] = 0; }
      const already = segLoaded[i];
      if (already >= len) return;
      const from = start + already;
      const headers = { 'User-Agent': USER_AGENT, ...authHeaders(hfToken, url), Range: 'bytes=' + from + '-' + end };
      let res;
      try { res = await requestOnce(url, { headers, lookup }); }
      catch (e) { if (attempt === 3) throw e; continue; }
      if (res.statusCode === 206) {
        const m = String(res.headers['content-range'] || '').match(/bytes (\d+)-(\d+)\/(\d+)/);
        if (m && Number(m[1]) !== from) { res.resume(); continue; }
      } else if (res.statusCode === 200) {
        res.resume(); rangeRejected = true; return;
      } else {
        res.resume();
        if (attempt === 3) throw new Error('segment HTTP ' + res.statusCode);
        continue;
      }

      const result = await new Promise((resolve) => {
        let settled = false;
        let watchdog = null;
        const finish = (kind, extra) => {
          if (settled) return;
          settled = true;
          if (watchdog) clearInterval(watchdog);
          resolve({ kind, ...extra });
        };
        const stream = fs.createWriteStream(segPath, { flags: already > 0 ? 'a' : 'w' });
        streams.push(res);
        ctrl.streams.push(res); // so pauseDownload/resumeDownload can reach segments
        let written = 0;
        let lastDataAt = Date.now();
        ctrl.pauseResolvers.push(() => { lastDataAt = Date.now(); });
        (async () => {
          try {
            for await (const chunk of res) {
              if (ctrl.cancelled || rangeRejected) { finish('cancel'); return; }
              lastDataAt = Date.now();
              let piece = chunk;
              if (written + piece.length > len) piece = piece.slice(0, len - written);
              if (!piece.length) break;
              await new Promise((ok, bad) => {
                const onErr = (e) => { stream.removeListener('drain', onDrain); bad(e); };
                const onDrain = () => { stream.removeListener('error', onErr); ok(); };
                stream.once('drain', onDrain);
                stream.once('error', onErr);
                if (stream.write(piece)) {
                  stream.removeListener('drain', onDrain);
                  stream.removeListener('error', onErr);
                  ok();
                }
              });
              written += piece.length;
              segLoaded[i] = Math.min(len, already + written);
              if (written >= len) break;
            }
            await new Promise((ok, bad) => { stream.once('error', bad); stream.end(ok); });
            // A server may close early after a short body. Reporting 'ok' here
            // merged a truncated segment into a corrupt model. Short writes
            // are retried like stalls so the Range resume can fill the rest.
            if (written < len) finish('short', { written });
            else finish('ok', { written });
          } catch (e) {
            try { stream.destroy(); } catch (_) { /* ignore */ }
            finish('error', { error: e });
          }
        })();
        watchdog = setInterval(() => {
          if (ctrl.cancelled || rangeRejected) { res.destroy(); return finish('cancel'); }
          if (ctrl.paused) { lastDataAt = Date.now(); return; } // paused != stalled
          if (Date.now() - lastDataAt < 8000) return;
          res.destroy();
          finish('stall');
        }, 2000);
      });
      const at = streams.indexOf(res);
      if (at >= 0) streams.splice(at, 1);
      const cat = ctrl.streams.indexOf(res);
      if (cat >= 0) ctrl.streams.splice(cat, 1);
      if (result.kind === 'cancel') return;
      if (result.kind === 'ok') return;
      if (attempt === 3) throw result.error || new Error('segment stalled');
    }
  };

  try {
    await Promise.all(Array.from({ length: n }, (_, i) => downloadSegment(i)));
  } catch (e) {
    // One segment failed permanently: cancel the others too. Promise.all
    // rejects immediately on the first failure, leaving the remaining for-await
    // loops + watchdogs running and their sockets open, with no way to cancel
    // (downloadFile's finally already removed this ctrl from activeDownloads).
    ctrl.cancelled = true;
    for (const s of streams.concat(ctrl.streams)) { try { s.destroy(); } catch (_) {} }
    for (const sp of segPaths) { try { fs.unlinkSync(sp); } catch (_) {} }
    try { fs.unlinkSync(metaPath); } catch (_) {}
    throw e;
  } finally {
    clearInterval(timer);
  }

  report();
  if (ctrl.cancelled) return { ok: false, cancelled: true };
  if (rangeRejected) {
    for (const sp of segPaths) { try { fs.unlinkSync(sp); } catch (e) { /* ignore */ } }
    try { fs.unlinkSync(metaPath); } catch (e) { /* ignore */ }
    return downloadOneFile(p, ctrl, conflict, onProgress, setBase);
  }

  // Merge segments in order; delete each as soon as it is copied.
  const out = fs.createWriteStream(partPath, { flags: 'w' });
  try {
    for (let i = 0; i < n; i++) {
      await new Promise((resolve, reject) => {
        const rs = fs.createReadStream(segPaths[i], { highWaterMark: 1024 * 1024 });
        rs.on('error', reject);
        rs.on('end', resolve);
        rs.pipe(out, { end: false });
      });
      try { fs.unlinkSync(segPaths[i]); } catch (e) { /* ignore */ }
    }
    await new Promise((resolve, reject) => {
      out.once('error', reject);
      out.end(resolve);
    });
  } catch (e) {
    try { out.destroy(); } catch (_) { /* ignore */ }
    throw e;
  }

  // Last line of defence: a segment that streamed short (or a stale .seg from
  // an older run) must never be renamed into a model file. Without this, a
  // source with no SHA256 silently produced a truncated GGUF that failed to
  // load with a cryptic error much later.
  if (fs.statSync(partPath).size !== total) {
    try { fs.unlinkSync(partPath); } catch (e) { /* ignore */ }
    for (const sp of segPaths) { try { fs.unlinkSync(sp); } catch (e) { /* ignore */ } }
    throw new Error('segmented download size mismatch: expected ' + total + ' bytes');
  }

  fs.renameSync(partPath, destPath);
  try { fs.unlinkSync(metaPath); } catch (e) { /* ignore */ }
  // setBase already added this file's bytes to the group counter; calling
  // onProgress(total,...) here double-counted it (groupLoaded + total), so
  // the bar jumped over 100% and then fell back. The group 'done' event
  // reports the authoritative groupLoaded next.
  setBase(total);
  return { ok: true };
}

// Network errors worth retrying with resume (as opposed to fatal ones like
// ENOSPC or a 4xx that must surface immediately).
function isRetriableNetError(e) {
  const code = e && e.code;
  return code === 'ETIMEDOUT' || code === 'ECONNRESET' || code === 'EPIPE' ||
    code === 'EAI_AGAIN' || code === 'ENETUNREACH' || code === 'ECONNABORTED' ||
    /timeout|socket hang up|aborted/i.test(String((e && e.message) || ''));
}

// Download one file with resume / stall-retry; returns { ok, cancelled }.
async function downloadOneFile(p, ctrl, conflict, onProgress, setBase) {  // setBase(delta) adds bytes
  const MAX_STALL_RETRIES = 3;
  const STALL_MS = 8000;
  const destPath = p.destPath;
  const partPath = p.partPath;
  const url = p.url;
  const lookup = p.lookup; // pinned IP from SSRF-validated direct URL

  // 'skip' honors the existing file even if a failed overwrite left a .part
  // behind — otherwise it resumed the stale partial and replaced the file.
  if (fs.existsSync(destPath) && conflict !== 'overwrite') {
    try { fs.unlinkSync(partPath); } catch (e) { /* ignore */ }
    setBase(fs.statSync(destPath).size);
    return { ok: true, skipped: true };
  }
  // Existing final file: verify size, then honor conflict policy.
  if (fs.existsSync(destPath) && !fs.existsSync(partPath)) {
    const localSize = fs.statSync(destPath).size;
    const remoteSize = await headContentLength(url, lookup);
    const valid = remoteSize === null || localSize === remoteSize;
    if (valid) {
      if (conflict === 'overwrite') {
        // Keep the old file until the NEW download finishes: the final
        // renameSync(partPath, destPath) replaces it atomically on Windows.
        // Deleting here lost the only good copy when the download failed.
      } else {
        // setBase already folded localSize into groupLoaded; a second
        // onProgress(localSize,...) here double-counted the skipped file.
        setBase(localSize);
        return { ok: true, skipped: true };
      }
    } else if (conflict === 'overwrite') {
      // Keep the old file until the NEW download finishes: the final
      // renameSync(partPath, destPath) replaces it atomically on Windows.
      // Deleting here lost the only good copy when the download failed.
    } else {
      // Size mismatch, but 'skip' must NEVER delete what is already on disk.
      setBase(localSize);
      return { ok: true, skipped: true };
    }
  }

  let stallRetries = 0;
  for (let attempt = 0; attempt <= MAX_STALL_RETRIES; attempt++) {
    if (ctrl.cancelled) return { ok: false, cancelled: true };

    // Re-check partial size each attempt (resume from where we stopped)
    let startByte = 0;
    let mode = 'w';
    if (fs.existsSync(partPath)) {
      const st = fs.statSync(partPath);
      if (st.size > 0) { startByte = st.size; mode = 'a'; }
    }

    const headers = { 'User-Agent': USER_AGENT, ...authHeaders(hfToken, url) };
    if (startByte > 0) headers.Range = 'bytes=' + startByte + '-';

    let res;
    try {
      res = await requestOnce(url, { headers, lookup });
    } catch (e) {
      // A dropped connection before the response is no different from a
      // stall mid-body: retry with resume instead of failing the whole file.
      if (isRetriableNetError(e) && attempt < MAX_STALL_RETRIES) {
        await new Promise((r) => setTimeout(r, 500 * (attempt + 1)));
        continue;
      }
      throw e;
    }
    if (startByte > 0 && res.statusCode === 200) { startByte = 0; mode = 'w'; }
    else if (res.statusCode === 416) {
      res.resume();
      // 416 means the server has nothing past our Range. Normally the .part
      // file is complete — finalize it. But if the .part was deleted by an
      // external tool/antivirus, don't statSync a missing file: restart cleanly.
      let finalized = false;
      if (fs.existsSync(partPath) && fs.statSync(partPath).size > 0) {
        // A 416 with a stale/empty .part must NOT be finalized over the old
        // file. The rename failure used to be swallowed, then the existing
        // destPath made this branch report success — verifyDownloads then
        // checked the OLD bytes and the task was falsely marked complete.
        try { fs.renameSync(partPath, destPath); finalized = true; }
        catch (e) { throw new Error('无法写入已下载文件（可能被其他程序占用）：' + e.message); }
      }
      // Success here means "WE wrote this file", not merely that a file
      // exists. An empty/missing .part with an old destPath still on disk must
      // restart from byte 0 instead of claiming the old copy was downloaded.
      if (finalized && fs.existsSync(destPath)) {
        const sz = fs.statSync(destPath).size;
        setBase(sz);
        return { ok: true };
      }
      // No local copy at all: retry this attempt from byte 0 with no Range.
      startByte = 0; mode = 'w';
      delete headers.Range;
      res.destroy();
      continue;
    } else if (res.statusCode !== 200 && res.statusCode !== 206) {
      res.resume();
      throw new Error('HTTP ' + res.statusCode);
    }

    const total = startByte + (parseInt(res.headers['content-length'], 10) || 0);
    const contentRange = res.headers['content-range'];
    let totalBytes = total;
    if (contentRange) {
      const m = contentRange.match(/\/(\d+)/);
      if (m) totalBytes = parseInt(m[1], 10);
    } else if (p.size && p.size > 0) {
      totalBytes = p.size;
    }

    if (startByte > 0 && totalBytes > 0 && startByte >= totalBytes) {
      startByte = 0; mode = 'w';
      res.destroy();
      try {
        const res2 = await requestOnce(url, { headers: { 'User-Agent': USER_AGENT, ...authHeaders(hfToken, url) }, lookup });
        res = res2;
      } catch (e) {
        if (isRetriableNetError(e) && attempt < MAX_STALL_RETRIES) continue;
        throw e;
      }
      if (res.statusCode !== 200 && res.statusCode !== 206) {
        res.resume(); throw new Error('HTTP ' + res.statusCode);
      }
    }

    // Stream this attempt. Watchdog rejects with STALL marker on no progress.
    const attemptResult = await new Promise((resolve) => {
      let resolved = false;
      const finish = (kind, extra) => {
        if (resolved) return;
        resolved = true;
        if (watchdog) clearInterval(watchdog);
        resolve({ kind, ...extra });
      };
      const stream = fs.createWriteStream(partPath, { flags: mode });
      ctrl.stream = res;
      let loaded = startByte;
      let lastReport = Date.now();
      let lastLoaded = startByte;
      let lastDataAt = Date.now();

      // Proper backpressure: pause the *source* on a false write and resume it
      // on 'drain'. The old code awaited a single drainWaiter slot inside an
      // async 'data' handler — concurrent events overwrote the slot and left
      // resolvers hanging, corrupting progress and causing write-after-end.
      stream.on('drain', () => { if (!ctrl.cancelled && !ctrl.paused && typeof res.resume === 'function') res.resume(); });

      res.on('data', (chunk) => {
        if (ctrl.cancelled) { res.destroy(); stream.destroy(); return finish('cancel'); }
        lastDataAt = Date.now();
        loaded += chunk.length;
        if (!stream.write(chunk) && !ctrl.cancelled && typeof res.pause === 'function') res.pause();
        const now = Date.now();
        if (now - lastReport >= 500) {
          const speed = Math.round((loaded - lastLoaded) / ((now - lastReport) / 1000));
          onProgress(loaded, totalBytes, speed);
          lastReport = now; lastLoaded = loaded;
        }
      });
      res.on('end', () => { stream.end(() => finish('ok', { loaded })); });
      res.on('error', (e) => { try { stream.destroy(); } catch (_) {} finish('error', { error: e }); });
      stream.on('error', (e) => finish('error', { error: e }));

      // watchdog: no bytes for STALL_MS => destroy this attempt, mark stalled.
      // A paused download legitimately produces no bytes — keep pushing the
      // timestamp forward so pausing never looks like a stall (and never
      // silently resumes by retrying with an unpaused response).
      const watchdog = setInterval(() => {
        if (ctrl.cancelled) {
          res.destroy();
          try { stream.destroy(); } catch (_) {}
          finish('cancel');
          return;
        }
        if (ctrl.paused) { lastDataAt = Date.now(); return; }
        if (Date.now() - lastDataAt < STALL_MS) return;
        onProgress(loaded, totalBytes, 0);
        res.destroy();
        try { stream.destroy(); } catch (_) {}
        finish('stall', { loaded });
      }, 2000);
    });

    if (attemptResult.kind === 'cancel') return { ok: false, cancelled: true };
    // Mid-stream network errors used to abort the whole file outright. Treat
    // them like a stall: retry with resume from .part. Non-network errors
    // (e.g. ENOSPC) still fail immediately.
    const netErr = attemptResult.kind === 'error' ? attemptResult.error : null;
    if (netErr && !isRetriableNetError(netErr)) throw netErr;
    if (attemptResult.kind === 'stall' || netErr) {
      stallRetries = attempt + 1;
      if (stallRetries > MAX_STALL_RETRIES) {
        return { ok: false, error: netErr ? ('download failed: ' + (netErr.message || netErr)) : ('download stalled after ' + MAX_STALL_RETRIES + ' retries') };
      }
      continue; // loop continues: re-open from .part (resume)
    }
    // success
    if (ctrl.cancelled) return { ok: false, cancelled: true };
    fs.renameSync(partPath, destPath);
    setBase(attemptResult.loaded);
    return { ok: true };
  }
  return { ok: false, error: 'download failed' };
}

function cancelDownload(id) {
  const ctrl = activeDownloads.get(id);
  if (ctrl) {
    ctrl.cancelled = true;
    ctrl.paused = false;
    ctrl.pauseResolvers.forEach((r) => r());
    ctrl.pauseResolvers = [];
    if (typeof ctrl.cancelTrigger === 'function') ctrl.cancelTrigger();
    return true;
  }
  return false;
}

function pauseDownload(id) {
  const ctrl = activeDownloads.get(id);
  if (ctrl) {
    ctrl.paused = true;
    const all = (ctrl.streams || []).concat(ctrl.stream ? [ctrl.stream] : []);
    all.forEach((s) => { if (s && typeof s.pause === 'function') s.pause(); });
    return true;
  }
  return false;
}

function resumeDownload(id) {
  const ctrl = activeDownloads.get(id);
  if (ctrl) {
    ctrl.paused = false;
    const all = (ctrl.streams || []).concat(ctrl.stream ? [ctrl.stream] : []);
    all.forEach((s) => { if (s && typeof s.resume === 'function') s.resume(); });
    ctrl.pauseResolvers.forEach((r) => r());
    ctrl.pauseResolvers = [];
    return true;
  }
  return false;
}

// ---- Download options: group a repo's files into per-quantization choices ----
// LM Studio shows one clickable row per quantization (Q4_K_M / Q5_K_M / Q8_0 ...),
// each row downloading every shard of that quantization.
const QUANT_RE = /(iq\d[\w_]*|q\d[\w_]*|fp16|fp32|bf16|f16|f32)/i;
const QUANT_LABELS = {
  'IQ1_S': 'IQ1_S（极致压缩）', 'IQ1_M': 'IQ1_M', 'IQ2_XXS': 'IQ2_XXS', 'IQ2_XS': 'IQ2_XS', 'IQ2_S': 'IQ2_S',
  'IQ2_M': 'IQ2_M', 'IQ3_XXS': 'IQ3_XXS', 'IQ3_S': 'IQ3_S', 'IQ3_M': 'IQ3_M',
  'Q2_K': 'Q2_K', 'Q3_K_S': 'Q3_K_S', 'Q3_K_M': 'Q3_K_M', 'Q3_K_L': 'Q3_K_L',
  'Q4_0': 'Q4_0', 'Q4_1': 'Q4_1', 'Q4_K_S': 'Q4_K_S', 'Q4_K_M': 'Q4_K_M（均衡，推荐）',
  'Q5_0': 'Q5_0', 'Q5_1': 'Q5_1', 'Q5_K_S': 'Q5_K_S', 'Q5_K_M': 'Q5_K_M（高质量）',
  'Q6_K': 'Q6_K', 'Q8_0': 'Q8_0（接近无损）', 'FP16': 'FP16', 'FP32': 'FP32', 'BF16': 'BF16',
};
const QUANT_RANK = {
  IQ1_S: 1, IQ1_M: 2, IQ2_XXS: 3, IQ2_XS: 4, IQ2_S: 5, IQ2_M: 6,
  IQ3_XXS: 7, IQ3_S: 8, IQ3_M: 9, Q2_K: 10, Q3_K_S: 11, Q3_K_M: 12, Q3_K_L: 13,
  Q4_0: 14, Q4_1: 15, Q4_K_S: 16, Q4_K_M: 17, Q5_0: 18, Q5_1: 19,
  Q5_K_S: 20, Q5_K_M: 21, Q6_K: 22, Q8_0: 23, BF16: 24, FP16: 25, FP32: 26,
};

// A shard filename looks like "<base>-00001-of-00003.gguf".
const SHARD_RE = /^(.*)-(\d{5})-of-(\d{5})\.gguf$/i;

function detectQuant(name) {
  const m = String(name).match(QUANT_RE);
  return m ? m[1].toUpperCase().replace(/_/g, '_') : null;
}

function quantLabel(q) {
  if (!q) return '其它';
  return QUANT_LABELS[q] || q;
}

// Group repo files into download options: one per quantization, shards merged.
// Repos often ship BOTH a split file (name-00001-of-00002.gguf) and a merged
// copy (name.gguf). We prefer the merged single file when it exists.
function buildDownloadOptions(files) {
  const ggufFiles = (files || []).filter((f) => /\.(gguf)$/i.test(f.path || f.name));
  const otherFiles = [];

  // bucket by quantization
  const buckets = new Map(); // quant -> { quant, files[], shardFiles[], plainFiles[] }
  ggufFiles.forEach((f) => {
    const full = String(f.path || f.name);
    const isShard = SHARD_RE.test(full);
    const quant = (f.quant || detectQuant(f.name) || 'OTHER').toUpperCase();
    if (!buckets.has(quant)) buckets.set(quant, { quant, shardFiles: [], plainFiles: [] });
    if (isShard) buckets.get(quant).shardFiles.push(f);
    else buckets.get(quant).plainFiles.push(f);
  });

  const options = [];
  for (const b of buckets.values()) {
    let chosen = [], shardCount = 0;
    if (b.plainFiles.length) {
      // prefer a merged single file (largest one if several)
      chosen = [b.plainFiles.slice().sort((x, y) => (y.size || 0) - (x.size || 0))[0]];
      shardCount = 1;
    } else {
      chosen = b.shardFiles.slice().sort((x, y) => String(x.path).localeCompare(String(y.path)));
      const m0 = String(chosen[0] ? chosen[0].path : '').match(SHARD_RE);
      shardCount = m0 ? parseInt(m0[3], 10) : chosen.length;
    }
    if (!chosen.length) continue;
    const totalSize = chosen.reduce((s, f) => s + (f.size || 0), 0);
    options.push({
      key: 'q:' + b.quant,
      quant: b.quant === 'OTHER' ? null : b.quant,
      label: quantLabel(b.quant === 'OTHER' ? null : b.quant),
      fileName: chosen[0].name,
      filePath: chosen[0].path,
      shardCount,
      totalSize: totalSize || chosen[0].size || 0,
      files: chosen,
    });
  }

  (files || []).filter((f) => !/\.gguf$/i.test(f.path || f.name)).forEach((f) => otherFiles.push(f));

  // Sort: GGUF options by quantization quality, then by size.
  options.sort((a, b) => {
    const ra = QUANT_RANK[a.quant] || 99;
    const rb = QUANT_RANK[b.quant] || 99;
    if (ra !== rb) return ra - rb;
    return (a.totalSize || 0) - (b.totalSize || 0);
  });

  return { options, otherFiles };
}

module.exports = {
  SOURCES,
  setHfToken,
  setProxy,
  testMirrorSpeed,
  searchModels,
  searchModelScope,
  getModelFiles,
  getModelDetail,
  getReadme,
  buildDownloadOptions,
  detectFileType,
  fileNameFromUrl,
  safeFileName,
  containedPath,
  downloadFile,
  hashFile,
  guardRedirectTarget,
  setDownloadThreads,
  getDownloadThreads,
  cancelDownload,
  pauseDownload,
  resumeDownload,
};
