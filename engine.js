// Built-in inference engine manager.
//
// Backend priority for NVIDIA GPUs:
//   1. CUDA backend found on this machine (LM Studio extensions / manual llama.cpp)
//      — much faster than Vulkan on NVIDIA, uses the local CUDA runtime DLLs.
//   2. Bundled Vulkan backend — works offline on every GPU brand.
//   3. Bundled CPU fallback.
// For AMD / Intel GPUs the bundled Vulkan backend is preferred, then CPU.
//
// Everything talks to 127.0.0.1 only. Nothing leaves the machine.
const http = require('http');
const net = require('net');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn, spawnSync } = require('child_process');

const ENGINE_DIR_NAME = 'llama';

// ---- runtime capability probe --------------------------------------------
// llama.cpp builds vary (bundled Vulkan / installed CUDA / LM Studio vendor).
// Probe --help once per executable so we only pass flags the actual binary
// understands — an unknown flag makes llama-server exit immediately.
const capabilityCache = new Map();
const PROBABLE_FLAGS = [
  '--cache-type-k', '--cache-type-v', '--model-draft', '--draft',
  '--parallel', '--flash-attn', '--threads', '--no-mmap',
];
function engineCapabilities(exe) {
  if (!exe) return new Set();
  if (capabilityCache.has(exe)) return capabilityCache.get(exe);
  const found = new Set();
  try {
    const r = spawnSync(exe, ['--help'], { encoding: 'utf8', timeout: 5000, windowsHide: true });
    const text = ((r && r.stdout) || '') + ((r && r.stderr) || '');
    for (const flag of PROBABLE_FLAGS) if (text.includes(flag)) found.add(flag);
  } catch (_) { /* probe failed -> conservative defaults */ }
  capabilityCache.set(exe, found);
  return found;
}
// Engine-level tuning. Not a custom scheduler, but the knobs llama.cpp
// already ships — exposed with auto-selection so users don't need to know them.
const KV_TYPES = ['auto', 'f16', 'q8_0', 'q4_0', 'f32'];
function resolveKvType(requested, gpuLayers, ctx) {
  const v = KV_TYPES.includes(requested) ? requested : 'auto';
  if (v !== 'auto') return v;
  // Auto: q8_0 halves KV cache with negligible quality loss whenever VRAM or
  // long context is a concern; short CPU-only runs stay at full f16.
  return (gpuLayers >= 20 || ctx >= 8192) ? 'q8_0' : 'f16';
}

// ---- locating the runtime -------------------------------------------------

function bundledEngineDir() {
  const roots = [];
  if (process.resourcesPath) roots.push(path.join(process.resourcesPath, ENGINE_DIR_NAME));
  try {
    const appPath = require('electron').app.getAppPath();
    roots.push(path.join(appPath, 'resources', ENGINE_DIR_NAME));
  } catch (e) { /* not in electron */ }
  roots.push(path.join(__dirname, 'resources', ENGINE_DIR_NAME));
  for (const r of roots) {
    try { if (fs.existsSync(path.join(r, 'llama-server.exe'))) return r; } catch (e) {}
  }
  return null;
}

// CUDA runtime DLLs (cublasLt/cublas/cudart) live next to the bundled CUDA
// backend, or in LM Studio's vendor package. Without them llama-server.exe
// exits with 0xC0000135 (STATUS_DLL_NOT_FOUND).
// CUDA runtime DLLs: cudart / cublas / cublasLt, version 12 or 13.
// Without them llama-server.exe exits with 0xC0000135 (STATUS_DLL_NOT_FOUND).
function hasCudaRuntime(dir) {
  if (!dir) return false;
  // A partial CUDA runtime (e.g. only cudart) passes the old .some() check,
  // then llama-server dies with 0xC0000135. Require the full matching set.
  return [12, 13, 11].some((v) =>
    ['cudart64_' + v + '.dll', 'cublas64_' + v + '.dll', 'cublasLt64_' + v + '.dll']
      .every((f) => fs.existsSync(path.join(dir, f))));
}

function cudaVendorDirs() {
  // The installed component pack carries its own matching CUDA runtime DLLs.
  // If it is present, use ONLY that directory — never mix in LM Studio's
  // vendor folder. Two CUDA 12 vendor dirs in PATH can load mismatched DLLs
  // (0xC0000135 / silent crashes). Component pack wins, exclusively.
  const mine = installedCudaDir();
  if (mine && hasCudaRuntime(mine)) return [mine];

  const home = os.homedir();
  const roots = [];
  try {
    const locFile = path.join(home, '.lmstudio', '.internal', 'app-install-location.json');
    if (fs.existsSync(locFile)) {
      const j = JSON.parse(fs.readFileSync(locFile, 'utf8'));
      if (j && j.path) roots.push(path.dirname(j.path));
    }
  } catch (e) { /* ignore */ }
  roots.push(path.join(home, '.lmstudio', 'extensions', 'backends', 'vendor'));
  const out = [];
  for (const root of roots) {
    try {
      if (!fs.existsSync(root)) continue;
      const walk = (dir, depth) => {
        if (depth > 3) return;
        for (const name of fs.readdirSync(dir)) {
          const p = path.join(dir, name);
          let st;
          try { st = fs.statSync(p); } catch (e) { continue; }
          if (!st.isDirectory()) continue;
          if (/cuda/i.test(name)) {
            if (hasCudaRuntime(p) && out.indexOf(p) === -1) out.push(p);
          }
          walk(p, depth + 1);
        }
      };
      walk(root, 0);
    } catch (e) { /* ignore */ }
  }
  return out;
}

// CUDA component pack installed into userData/cuda by the user (optional
// download). Legacy `resources/llama-cuda` is also accepted if present.
function installedCudaDir() {
  const roots = [];
  try {
    const { app } = require('electron');
    if (app && app.getPath) roots.push(path.join(app.getPath('userData'), 'cuda'));
  } catch (e) { /* not in electron */ }
  roots.push(path.join(os.homedir(), 'AppData', 'Roaming', 'modellodge', 'cuda'));
  if (process.resourcesPath) roots.push(path.join(process.resourcesPath, 'llama-cuda'));
  roots.push(path.join(__dirname, 'resources', 'llama-cuda'));
  for (const r of roots) {
    try {
      if (fs.existsSync(path.join(r, 'llama-server.exe')) && fs.existsSync(path.join(r, 'ggml-cuda.dll'))) return r;
    } catch (e) { /* ignore */ }
  }
  return null;
}

// CUDA-capable llama-server builds: installed component pack first, then
// backends already on this machine (LM Studio / manual llama.cpp).
function cudaCandidates() {
  const home = os.homedir();
  const local = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  const roots = [];
  const mine = installedCudaDir();
  if (mine) {
    return [{
      exe: path.join(mine, 'llama-server.exe'), dir: mine,
      label: 'CUDA · CUDA 组件包（已安装）', score: 10, bundled: true,
    }];
  }
  const addBackends = (root) => {
    if (!root) return;
    const p = path.join(root, '.lmstudio', 'extensions', 'backends');
    if (roots.indexOf(p) === -1) roots.push(p);
  };
  try {
    const locFile = path.join(home, '.lmstudio', '.internal', 'app-install-location.json');
    if (fs.existsSync(locFile)) {
      const j = JSON.parse(fs.readFileSync(locFile, 'utf8'));
      if (j && j.path) addBackends(path.dirname(j.path));
    }
  } catch (e) { /* ignore */ }
  addBackends(path.join(local, 'Programs', 'LM Studio'));
  addBackends(path.join(local, 'LM Studio'));
  roots.push(path.join(home, '.lmstudio', 'extensions', 'backends'));
  roots.push(path.join(home, 'llama.cpp', 'build', 'bin', 'Release'));

  const out = [];
  for (const root of roots) {
    try {
      if (!fs.existsSync(root)) continue;
      for (const dir of fs.readdirSync(root)) {
        const p = path.join(root, dir, 'llama-server.exe');
        if (!fs.existsSync(p)) continue;
        const hasCuda = fs.existsSync(path.join(root, dir, 'ggml-cuda.dll'));
        if (!hasCuda) continue;
        // CUDA 12 builds are smaller and prefer newer drivers; rank them top.
        const l = dir.toLowerCase();
        const score = l.includes('cuda12') ? 3 : l.includes('cuda') ? 2 : 1;
        out.push({ exe: p, dir: path.join(root, dir), label: 'CUDA · ' + dir, score });
      }
    } catch (e) { /* ignore */ }
  }
  // Prefer the newest CUDA build among equal ranks. fs.readdirSync returns
  // names alphabetically, so "2.50.0" used to win over "2.83.0" forever and
  // the app could silently run an old, slower llama.cpp backend.
  // Parse the version from the leaf directory name only: the full path may
  // contain unrelated numbers ("...\v2\backends\llama-cuda-2.83.0"), which
  // used to make versionRank read garbage from the parent path.
  const versionRank = (dir) => {
    const m = path.basename(String(dir)).match(/(\d+)\.(\d+)(?:\.(\d+))?/);
    return m ? (Number(m[1]) * 10000) + (Number(m[2]) * 100) + Number(m[3] || 0) : 0;
  };
  out.sort((a, b) => (b.score - a.score) || (versionRank(b.dir) - versionRank(a.dir)));
  return out;
}

// Third-party llama-server installs we can fall back to.
function externalEngineCandidates() {
  const home = os.homedir();
  const local = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  const out = [];
  const lmRoots = [];
  const addLmRoot = (root) => {
    if (!root) return;
    const backends = path.join(root, '.lmstudio', 'extensions', 'backends');
    if (lmRoots.indexOf(backends) === -1) lmRoots.push(backends);
  };
  try {
    const locFile = path.join(home, '.lmstudio', '.internal', 'app-install-location.json');
    if (fs.existsSync(locFile)) {
      const j = JSON.parse(fs.readFileSync(locFile, 'utf8'));
      if (j && j.path) addLmRoot(path.dirname(j.path));
    }
  } catch (e) { /* ignore */ }
  addLmRoot(path.join(local, 'Programs', 'LM Studio'));
  addLmRoot(path.join(local, 'LM Studio'));
  addLmRoot(path.join(home, 'AppData', 'Local', 'LM Studio'));

  for (const root of lmRoots) {
    try {
      if (!fs.existsSync(root)) continue;
      for (const dir of fs.readdirSync(root)) {
        const p = path.join(root, dir, 'llama-server.exe');
        if (fs.existsSync(p)) out.push({ path: p, label: 'LM Studio 后端 (' + dir + ')' });
      }
    } catch (e) { /* ignore */ }
  }
  const manual = [
    path.join(home, 'llama.cpp', 'build', 'bin', 'Release'),
    path.join(local, 'Programs', 'llama.cpp'),
  ];
  for (const dir of manual) {
    const p = path.join(dir, 'llama-server.exe');
    try { if (fs.existsSync(p)) out.push({ path: p, label: 'llama.cpp' }); } catch (e) {}
  }
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    const p = path.join(dir, 'llama-server.exe');
    try { if (fs.existsSync(p)) out.push({ path: p, label: 'llama.cpp (PATH)' }); } catch (e) {}
  }
  return out;
}

// Quick check: is there an NVIDIA GPU, which driver, and current VRAM usage.
// ONE nvidia-smi call for all of it, cached briefly. Driver version matters
// because CUDA 12 runtimes need >= 525.60.13 (CUDA 12.8 wants >= 570); VRAM
// feeds the chat meter and the model-load suggestion. Previously the chat
// meter ran its own second nvidia-smi (~140ms) on every load — both are now
// served by this single cached call, so loading a model does not pay twice.
// Cache is short (4s) so the meter still looks live during active generation.
let nvidiaCache = { at: 0, name: '', driver: null, gpus: [] };
async function nvidiaInfo() {
  if (Date.now() - nvidiaCache.at < 4000) return nvidiaCache;
  const { execFile } = require('child_process');
  const query = async (fields) => new Promise((resolve) => {
    execFile('nvidia-smi', ['--query-gpu=' + fields, '--format=csv,noheader,nounits'],
      { timeout: 5000, windowsHide: true, encoding: 'utf8' },
      (err, stdout) => resolve(err ? '' : (stdout || '')));
  });
  // One combined call: name, driver, used/free/total MB, GPU utilisation.
  const out = await query('name,driver_version,memory.used,memory.free,memory.total,utilization.gpu');
  const line = (out || '').split(/\r?\n/).find(Boolean) || '';
  const cols = line.split(',').map((s) => s.trim());
  const name = cols[0] || '';
  const m = (cols[1] || '').match(/\d+\.\d+/);
  const driver = m ? m[0] : null;
  const gpus = [];
  if (cols.length >= 5) {
    const usedMB = parseFloat(cols[2]), freeMB = parseFloat(cols[3]), totalMB = parseFloat(cols[4]);
    if (isFinite(totalMB) && totalMB > 0) {
      gpus.push({ name, usedMB: isFinite(usedMB) ? usedMB : 0,
        freeMB: isFinite(freeMB) ? freeMB : 0, totalMB,
        util: isFinite(parseFloat(cols[5])) ? parseFloat(cols[5]) : 0 });
    }
  }
  nvidiaCache = { at: Date.now(), name, driver, gpus };
  return nvidiaCache;
}
async function hasNvidia() {
  const info = await nvidiaInfo();
  return /nvidia|geforce|rtx|quadro|tesla/i.test(info.name);
}
async function nvidiaDriverVersion() {
  return (await nvidiaInfo()).driver;
}
function driverMajor(version) {
  const m = String(version || '').match(/^(\d+)/);
  return m ? parseInt(m[1], 10) : 0;
}
// CUDA 12 GA minimum is 525.60.13; the CUDA 12.8 runtime in our optional
// component pack wants 570+. Old drivers must not attempt CUDA 12 at all.
function cudaDriverWarning(version) {
  const major = driverMajor(version);
  if (!major) return null; // unknown driver: let the engine try, don't block
  if (major < 525) {
    return 'NVIDIA 驱动 ' + version + ' 过旧：CUDA 12 组件需要 525 以上（建议 570+），已回退 Vulkan / CPU';
  }
  if (major < 570) {
    return 'NVIDIA 驱动 ' + version + ' 可运行 CUDA 12，但建议升级到 570+ 以获得最佳兼容性';
  }
  return null;
}

// What can we actually run right now?
async function detectEngines() {
  const bundled = bundledEngineDir();
  const cuda = cudaCandidates();
  const nvidia = await hasNvidia();
  const driver = await nvidiaDriverVersion();
  const result = {
    bundled: null,
    vulkan: false,
    cuda: cuda.length ? cuda[0].dir : null,
    cudaCount: cuda.length,
    cudaBackends: cuda.map((c) => ({ dir: c.dir, label: c.label })),
    nvidia,
    driverVersion: driver,
    cudaDriverWarning: cudaDriverWarning(driver),
    external: [],
    source: null,
  };
  if (bundled) {
    result.bundled = bundled;
    result.vulkan = fs.existsSync(path.join(bundled, 'ggml-vulkan.dll'));
    result.source = 'bundled';
  }
  // Prefer the installed CUDA component pack in the summary too.
  const mine = installedCudaDir();
  if (mine && cuda.length && cuda[0].dir === mine) {
    result.cuda = mine;
    result.source = 'cuda-pack';
  }
  result.external = externalEngineCandidates();
  if (!result.bundled && result.external.length) result.source = 'external';
  return result;
}

// ---- running the engine ---------------------------------------------------

let running = null; // { proc, port, model, dir, backend, label, preference }

// Serialize engine starts. Two rapid "load model" clicks used to spawn two
// llama-server processes; the second overwrote `running` and left an orphan
// holding GPU memory. OOM retries call doStartEngine directly so they are not
// blocked by this lock.
// Keyed by target model so switching models mid-load can't hand back the wrong
// model's promise. A monotonic generation lets stopEngine cancel an in-flight
// start (otherwise it "self-restarts" after Stop).
const startingByKey = new Map();
// Global FIFO for ALL starts (including different models). Without it two
// concurrent starts each spawned a server before `running` was set, orphaning
// the slower one. A queued start with a stale generation is cancelled by the
// in-loop check, so Stop still works.
let startQueue = Promise.resolve();
let startGeneration = 0;
// The in-flight llama-server (spawned but not yet healthy). stopEngine must
// be able to kill it: before `running` exists, Stop only bumped the
// generation and the process itself kept loading in the background.
let startingProc = null;
// Isolated probe engines (model check). A probe never touches the global
// `running` slot, so the health check can no longer kill or replace the
// engine the chat is using.
const probeProcs = new Map();
// Ownership token per spawned engine. startEngine returns it; stopEngine can
// be scoped with { onlyRunSeq } so e.g. model-check never kills a different
// caller's engine (chat) that replaced or adopted it mid-probe.
let runSeqCounter = 0;

function engineLogWarn(message) {
  try { require('./logger').warn(message); } catch (_) { /* audit scripts */ }
}

function notifyEngineCrash(info) {
  try {
    const { BrowserWindow } = require('electron');
    for (const w of BrowserWindow.getAllWindows()) {
      if (!w.isDestroyed()) w.webContents.send('engine-crashed', info || {});
    }
  } catch (_) { /* not running under Electron */ }
}

const activeRequests = new Map();

function abortChat(reqId) {
  if (!reqId) return false;
  const req = activeRequests.get(reqId);
  if (!req) return false;
  activeRequests.delete(reqId);
  try { req.destroy(new Error('__ABORTED__')); } catch (e) { /* already closed */ }
  return true;
}

// Is a TCP port actually free? Avoids clashing with an external llama.cpp
// server on 8080, Ollama on 11434, LM Studio on 1234, or any other listener.
function portFree(port) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', () => resolve(false));
    srv.listen(port, '127.0.0.1', () => srv.close(() => resolve(true)));
  });
}

async function pickPort() {
  const avoid = new Set([8080, 8090, 8098, 8099, 11434, 1234]);
  const start = 19000 + Math.floor(Math.random() * 400);
  for (let i = 0; i < 300; i++) {
    const p = start + i;
    if (avoid.has(p)) continue;
    if (await portFree(p)) return p;
  }
  // Last resort: OS-assigned ephemeral port.
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const p = srv.address().port;
      srv.close(() => resolve(p));
    });
  });
}

function httpGet(port, urlPath, timeout = 3000) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: urlPath, timeout }, (res) => {
      let d = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { d += c; });
      res.on('end', () => resolve({ status: res.statusCode, text: d }));
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('timeout')));
  });
}

// Choose the runtime. `preference` comes from settings: auto | cuda | vulkan | cpu.
async function pickEngine(preference, wantGpu) {
  const bundled = bundledEngineDir();
  const cuda = cudaCandidates();
  const nvidia = await hasNvidia();
  if (wantGpu && (preference === 'cuda' || (preference === 'auto' && nvidia && cuda.length))) {
    if (cuda.length) {
      // Refuse CUDA 12 on ancient drivers (<525) — it would fail to load
      // cublasLt/cudart with 0xC0000135. Fall through to Vulkan / CPU.
      const driverMajorNum = driverMajor(await nvidiaDriverVersion());
      // Our downloadable CUDA 12.8 component pack needs 570+; third-party
      // CUDA 12 backends still work from 525. Unknown drivers get one try.
      const min = cuda[0] && cuda[0].bundled ? 570 : 525;
      if (!driverMajorNum || driverMajorNum >= min) {
        const best = cuda[0];
        return {
          exe: best.exe,
          dir: best.dir,
          label: best.label,
          backend: 'cuda',
          accel: true,
          extraPath: cudaVendorDirs(),
        };
      }
    }
  }
  if (bundled) {
    const hasVulkan = fs.existsSync(path.join(bundled, 'ggml-vulkan.dll'));
    const useVulkan = wantGpu && hasVulkan && preference !== 'cpu';
    return {
      exe: path.join(bundled, 'llama-server.exe'),
      dir: bundled,
      label: useVulkan ? '内置引擎 (Vulkan 加速)' : '内置引擎 (CPU)',
      backend: useVulkan ? 'vulkan' : 'cpu',
      accel: useVulkan,
      extraPath: [],
    };
  }
  const external = externalEngineCandidates();
  if (external.length) {
    const score = (p) => {
      const s = p.toLowerCase();
      if (s.includes('cuda12')) return 5;
      if (s.includes('cuda')) return 4;
      if (s.includes('vulkan')) return 3;
      return 1;
    };
    const best = external.slice().sort((a, b) => score(b.path) - score(a.path))[0];
    return {
      exe: best.path, dir: path.dirname(best.path), label: best.label,
      backend: score(best.path) >= 4 ? 'cuda' : score(best.path) >= 3 ? 'vulkan' : 'cpu',
      accel: score(best.path) >= 3, extraPath: cudaVendorDirs(),
    };
  }
  return null;
}

// A CUDA out-of-memory failure. The exact wording varies between llama.cpp
// builds and CUDA versions, so match the stable parts of the message.
function isCudaOom(text) {
  // Include CUDA DLL/driver mismatches, not just OOM: otherwise a broken
  // CUDA runtime fails outright and never falls back to Vulkan/CPU.
  return /cudaMalloc failed|out of memory|cudaErrorMemoryAllocation|std::bad_alloc|(?:failed|unable) to allocate[^\r\n]{0,80}buffer|0xC0000135|STATUS_DLL_NOT_FOUND|no kernel image|cudaError|failed to load library|cudart64|cublas/i.test(String(text || ''));
}

// A single allocation for the model weights (a ~1-2.5 GiB contiguous block)
// failed. Stepping -ngl down cannot shrink that block — the weights are one
// buffer regardless of layer count — so each ladder rung would just spawn,
// fail and crash again (users saw 5 dead starts and a long wait). Detect the
// weight-buffer case and skip straight to the CPU rung.
function isWeightBlockOom(text) {
  const s = String(text || '');
  const bigBlock = /allocating\s+(\d+(?:\.\d+)?)\s*(MiB|GiB)[^\n]*out of memory|(?:failed|unable) to allocate (?:CUDA\d+|Vulkan\d+) buffer of size (\d{9,})/i.exec(s);
  if (!bigBiggerThan1GiB(bigBlock)) return false;
  return /alloc_buffer|buffer of size|cudaMalloc failed|allocateMemory/i.test(s);
}
function bigBiggerThan1GiB(m) {
  if (!m) return false;
  if (m[1]) {
    const n = Number(m[1]);
    return (m[2] || '').toLowerCase() === 'gib' ? n >= 0.9 : n >= 900;
  }
  if (m[3]) return Number(m[3]) >= 900 * 1024 * 1024;
  return false;
}

// Conservative default context length. Use *free* VRAM when the caller has it
// (nvidia-smi), otherwise fall back to the card's total. A big KV cache on a
// 6 GB card is a classic source of lazy OOM on the first chat message.
function defaultContext(vramMB, freeMB) {
  const eff = (freeMB && freeMB > 0) ? Math.min(Number(vramMB) || 0, Number(freeMB)) : (Number(vramMB) || 0);
  if (!eff || eff < 2000) return 2048;
  if (eff < 4500) return 4096;
  if (eff < 8000) return 4096;
  if (eff < 12000) return 8192;
  return 8192;
}

// How many layers can be offloaded? Based on memory that is actually free,
// not the card's nominal size. Reserve room for KV cache + CUDA scratch, and
// only then compare against the full weight size.
function suggestGpuLayers(modelBytes, vramBytes, freeBytes) {
  const total = Number(vramBytes) || 0;
  const free = Number(freeBytes) || 0;
  if (!modelBytes || total <= 0) return 0;
  // If a live reading is available, trust it; otherwise use total minus a
  // larger safety margin for the desktop and other GPU apps.
  const budgetMB = free > 256 * 1024 ** 2
    ? (free - 1.4 * 1024 ** 3) / 1024 ** 2
    : (total - 2.2 * 1024 ** 3) / 1024 ** 2;
  if (budgetMB <= 0) return 0;
  const weightMB = modelBytes / 1024 ** 2;
  if (weightMB <= budgetMB) return 99;
  return Math.max(0, Math.min(99, Math.floor(budgetMB / weightMB * 99)));
}

const NGL_LADDER = [99, 75, 50, 35, 20, 8, 0];

function nextGpuLayers(current) {
  return NGL_LADDER.filter((n) => n < current).sort((a, b) => b - a)[0] ?? null;
}

// Start the engine on a model. Waits until /health answers.
//
// Warmup is deliberately NOT disabled: llama.cpp allocates its CUDA buffers
// during warmup, so an out-of-memory condition fails here where we can retry
// with fewer layers, instead of surfacing as a 500 on the first chat message.
async function startEngine(modelPath, opts = {}) {
  // Public entry point: collapse concurrent start requests for the SAME model
  // into one. OOM retries bypass the lock via _internal.
  // ALL starts are serialized through startQueue: two different models started
  // at once both saw `running === null` before either reached /health, spawned
  // two llama-servers, and the first one ready became an orphan holding VRAM
  // (easy OOM + wrong model served). Queuing makes each start see the previous
  // `running` and replace it correctly.
  if (opts && opts._internal) return doStartEngine(modelPath, opts);
  const preference = opts.backendPreference || 'auto';
  // The dedupe key must include the tuning: with only modelPath|preference a
  // model check and a chat asked for the same model shared ONE start promise,
  // so the check ended up holding the chat's engine token and stopped the
  // chat's engine when it finished.
  const key = [
    opts._probe ? 'probe' : 'chat', String(modelPath), preference,
    Number(opts.ctx) || 4096, Number(opts.gpuLayers) || 0,
    opts.kvCacheType || '', opts.draftModel || '',
    Number(opts.parallel) || 1, opts.flashAttn ? 1 : 0,
    Number(opts.threads) || 0, opts.mmproj || '',
  ].join('|');
  if (startingByKey.has(key)) {
    // Joiner: the engine belongs to whoever started it first.
    return startingByKey.get(key).then((r) => (r && r.ok ? { ...r, borrowed: true } : r));
  }
  const generation = startGeneration;
  const run = () => doStartEngine(modelPath, { ...opts, _generation: generation });
  const queued = startQueue.then(run, run);
  startQueue = queued.catch(() => {});
  const p = queued.finally(() => {
    if (startingByKey.get(key) === p) startingByKey.delete(key);
  });
  startingByKey.set(key, p);
  return p;
}

async function doStartEngine(modelPath, opts = {}) {
  // Validate before spawn: a leading '-' would be parsed as a llama-server
  // flag (argument injection), and a non-GGUF path is never loadable here.
  if (typeof modelPath !== 'string' || !path.isAbsolute(modelPath) || modelPath.startsWith('-')) {
    return { ok: false, error: '模型路径无效' };
  }
  try {
    const st = fs.statSync(modelPath);
    if (!st.isFile() || path.extname(modelPath).toLowerCase() !== '.gguf') {
      return { ok: false, error: '模型文件无效（仅支持 GGUF）' };
    }
  } catch (_) {
    return { ok: false, error: '模型文件不存在或无法访问' };
  }
  const preference = opts.backendPreference || 'auto';
  // Allocate the run token up front: a caller that gives up while the model
  // is still loading must be able to cancel exactly this start.
  const runSeq = ++runSeqCounter;
  const attempt = Number(opts._attempt) || 0;
  const ctx = Number(opts.ctx) || 4096;
  const gpuLayers = Number(opts.gpuLayers) || 0;
  // Advanced tuning (all optional; safe defaults when omitted).
  const kvType = resolveKvType(opts.kvCacheType, gpuLayers, ctx);
  const draftModel = typeof opts.draftModel === 'string' && opts.draftModel && fs.existsSync(opts.draftModel)
    ? opts.draftModel : '';
  const parallel = Math.max(1, Math.min(16, Number(opts.parallel) || 1));
  const flashAttn = !!opts.flashAttn;
  // llama.cpp's own auto thread count (-1) under-selects on hybrid P+E CPUs:
  // measured on a 20-logical-core i7, auto gave ~5 tok/s while 20 threads
  // gave 12 tok/s. CPU-only inference is thread-bound, so default to all
  // logical cores (capped at 32) when no explicit value is set. GPU offload
  // keeps auto (0): the GPU is the bottleneck and extra host threads only add
  // scheduler overhead. An explicit user value always wins.
  const requestedThreads = Math.max(0, Math.min(64, Number(opts.threads) || 0));
  const autoThreads = Math.max(1, Math.min(32, os.cpus().length || 4));
  const threads = requestedThreads > 0 ? requestedThreads : (gpuLayers > 0 ? 0 : autoThreads);
  const mmproj = typeof opts.mmproj === 'string' && opts.mmproj && fs.existsSync(opts.mmproj)
    ? opts.mmproj : '';
  // ctx and -ngl are user-visible settings: reusing a server that ignored a
  // changed value made the UI lie. Include them in the reuse identity.
  const tuningKey = [ctx, gpuLayers, kvType, draftModel, parallel, flashAttn, threads, mmproj].join('|');

  // A probe (model check) must never reuse, replace or kill the engine the
  // chat is using: it gets its own process on its own port.
  const isProbe = !!opts._probe;
  if (running && !isProbe) {
    // Compare the user's backend *preference*, not the resolved backend:
    // 'auto' resolves to cuda/vulkan/cpu, so the old check never matched and
    // reloaded an identical model on every chat switch (seconds of warmup).
    if (running.model === modelPath && running.preference === preference && running.tuningKey === tuningKey) {
      // The run token identifies the PROCESS, not the caller. Handing out a
      // new token on every reuse let a model-check probe "adopt" the chat
      // engine and later kill it with a scoped stop. Reuse therefore keeps the
      // original token and reports `borrowed`: the caller must not stop it.
      return {
        ok: true, port: running.port, reused: true, borrowed: true, backend: running.backend,
        label: running.label, gpuLayers: running.gpuLayers || 0, ctx: running.ctx || ctx,
        runSeq: running.runSeq,
      };
    }
    // Replacing a different running model must NOT bump the generation token:
    // doStartEngine captured `myGeneration` from the caller, and a bump here
    // would immediately invalidate it, so the second consecutive model switch
    // was reported as "已取消". Only an explicit user Stop may cancel a start.
    stopEngine({ _internalReplace: true });
  }

  const wantGpu = gpuLayers > 0;
  const pick = await pickEngine(preference, wantGpu);
  if (!pick) return { ok: false, error: '未找到推理引擎' };

  const port = await pickPort();
  const effectiveLayers = wantGpu && pick.accel ? gpuLayers : 0;
  const args = [
    '-m', modelPath,
    '--ctx-size', String(ctx),
    '--host', '127.0.0.1',
    '--port', String(port),
  ];
  // Always pass -ngl, including 0. llama.cpp defaults to 99 when omitted,
  // so leaving it out silently offloaded every layer even in CPU mode.
  args.push('-ngl', String(effectiveLayers));

  // Advanced knobs — only for flags this exact binary supports.
  const caps = engineCapabilities(pick.exe);
  if (kvType && kvType !== 'f16') {
    if (caps.has('--cache-type-k')) args.push('--cache-type-k', kvType);
    if (caps.has('--cache-type-v')) args.push('--cache-type-v', kvType);
    // Some builds accept only the short forms.
    if (!caps.has('--cache-type-k') && !caps.has('--cache-type-v')) {
      args.push('-ctk', kvType, '-ctv', kvType);
    }
  }
  if (draftModel && caps.has('--model-draft')) args.push('--model-draft', draftModel);
  else if (draftModel && caps.has('--draft')) args.push('--draft', draftModel);
  if (mmproj && caps.has('--mmproj')) args.push('--mmproj', mmproj);
  else if (mmproj) args.push('--mmproj', mmproj); // llama.cpp vision builds all accept it
  if (parallel > 1 && caps.has('--parallel')) args.push('--parallel', String(parallel));
  if (flashAttn && caps.has('--flash-attn')) args.push('--flash-attn', 'on');
  if (threads > 0 && caps.has('--threads')) args.push('--threads', String(threads));

  const env = { ...process.env };
  for (const k of ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy']) delete env[k];
  if (pick.extraPath && pick.extraPath.length) {
    env.PATH = pick.extraPath.concat(path.dirname(pick.exe), env.PATH || '').join(path.delimiter);
  }

  let proc;
  try {
    proc = spawn(pick.exe, args, {
      cwd: pick.dir, env, detached: false,
      stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    });
  } catch (e) {
    return { ok: false, error: '引擎启动失败：' + e.message };
  }
  startingProc = proc;
  const spawnAt = Date.now(); // for adaptive health-poll cadence
  proc.__mlRunSeq = runSeq;
  if (isProbe) probeProcs.set(runSeq, { proc, port, model: modelPath, startedAt: Date.now() });

  let log = '';
  let spawnError = null;
  let startupExited = false;
  // Use an integer token, not `|| 0`: generation 0 was falsy, so Stop during
  // the very first start never invalidated it.
  const myGeneration = Number.isInteger(opts._generation) ? opts._generation : -1;
  const cap = (buf) => { log = (log + buf.toString()).slice(-6000); };
  proc.stdout.on('data', cap);
  proc.stderr.on('data', cap);
  // A broken exe / bad path used to only append to the log, so the UI sat at
  // "loading" for the full 180s deadline. Fail fast instead.
  proc.on('error', (e) => { log += '\n' + e.message; spawnError = e; });
  // Register exit immediately (not only after /health succeeds): a crash
  // during warmup (CUDA DLL missing, OOM kill) must notify the UI too.
  proc.once('exit', (code, signal) => {
    if (proc.__mlStopped) return; // intentionally stopped/replaced
    if (myGeneration >= 0 && myGeneration !== startGeneration) return; // cancelled by Stop
    if (running && running.proc === proc) return; // healthy-handler owns this one
    if (startingProc === proc) startingProc = null; // never leave a dead proc in the slot
    if (isProbe) probeProcs.delete(runSeq);
    startupExited = true;
    const reason = '引擎启动中退出（code=' + code + (signal ? ', signal=' + signal : '') + '）';
    engineLogWarn(reason);
    notifyEngineCrash({ reason, code, signal, phase: 'startup' });
  });

  // Retry a CUDA OOM by stepping down -ngl, then the context, then CPU.
  const fail = async (error) => {
    // Mark our own kill as intentional. Otherwise the startup-phase exit
    // handler reported a crash for a process WE just killed on timeout /
    // spawn error — users saw "引擎启动中退出" for a normal retry.
    proc.__mlStopped = true;
    if (startingProc === proc) startingProc = null;
    if (isProbe) probeProcs.delete(runSeq);
    try { proc.kill(); } catch (e) {}
    // 7 layer tiers + ctx halving + CPU switch. Counting only attempts used
    // to make the last two rungs unreachable after six OOM retries.
    if (isCudaOom(error) && attempt < NGL_LADDER.length + 2) {
      let next = null;
      const lower = nextGpuLayers(gpuLayers);
      // Weight block cannot fit (e.g. Windows commit limit exhausted): no
      // -ngl value helps because the weights are allocated as one buffer.
      // Skip the whole ladder and go straight to CPU — one fast retry.
      if (isWeightBlockOom(error) && preference !== 'cpu') {
        next = { gpuLayers: 0, ctx, backendPreference: 'cpu' };
      } else if (effectiveLayers > 0 && lower !== null) {
        // Big contexts inflate the KV cache; shrink both pressure sources.
        const smallerCtx = ctx > 4096 ? Math.max(4096, Math.floor(ctx / 2)) : ctx;
        next = { gpuLayers: lower, ctx: smallerCtx, backendPreference: preference };
      } else if (ctx > 2048) {
        const smaller = Math.max(2048, Math.floor(ctx / 2));
        next = { gpuLayers: 0, ctx: smaller, backendPreference: preference };
      } else if (preference !== 'cpu') {
        next = { gpuLayers: 0, ctx, backendPreference: 'cpu' };
      }
      if (next) {
        const retried = await doStartEngine(modelPath, { ...opts, ...next, _attempt: attempt + 1, _internal: true, _deadline: deadline, _generation: myGeneration });
        if (retried.ok) {
          // Report the FINAL settings, not just this step of the ladder. A
          // failed single weight block usually means the Windows commit limit
          // is exhausted (pagefile full), not that VRAM is short — say so.
          const why = isWeightBlockOom(error)
            ? '显卡权重块分配失败（可能是系统内存/页面文件不足）'
            : '显存不足';
          return { ...retried, message: why + '，已自动降级到 ' + (retried.gpuLayers || 0) + ' 层 / ' + (retried.ctx || ctx) + ' 上下文启动成功' };
        }
        return retried;
      }
    }
    return { ok: false, error, backend: pick.backend, gpuLayers: effectiveLayers, ctx, runSeq };
  };

  // Shared deadline across the whole OOM ladder: each retry used to get its
  // own 180s, so a hanging process could keep the UI at "loading" for ~21min.
  const deadline = opts._deadline || (Date.now() + (opts.timeout || 180000));
  let lastErr = '';
  while (Date.now() < deadline) {
    if (myGeneration >= 0 && myGeneration !== startGeneration) {
      proc.__mlStopped = true;
      if (startingProc === proc) startingProc = null;
      // The exit handler returns early for __mlStopped procs, so without this
      // a cancelled probe left a dead ChildProcess in probeProcs forever.
      if (isProbe) probeProcs.delete(runSeq);
      try { proc.kill(); } catch (e) {}
      return { ok: false, error: '已取消', cancelled: true, runSeq };
    }
    // The caller may cancel while the model is still loading (model-check).
    // Without this the "取消" button did nothing for up to 4 minutes.
    if (typeof opts.shouldCancel === 'function') {
      let cancelled = false;
      try { cancelled = !!opts.shouldCancel(); } catch (_) { cancelled = false; }
      if (cancelled) {
        proc.__mlStopped = true;
        if (startingProc === proc) startingProc = null;
        if (isProbe) probeProcs.delete(runSeq);
        try { proc.kill(); } catch (e) {}
        return { ok: false, error: '已取消', cancelled: true, runSeq };
      }
    }
    if (spawnError) {
      return await fail('引擎进程启动失败：' + spawnError.message);
    }
    if (proc.exitCode !== null || startupExited) {
      return await fail('引擎进程已退出：\n' + (log.slice(-600) || '未知错误'));
    }
    try {
      const r = await httpGet(port, '/health', 1500);
      if (r.status === 200) {
        // Stop may land while we await /health. Re-check the generation token
        // BEFORE publishing `running`, otherwise a start the user stopped
        // resurrects itself as the running engine right after Stop.
        if (myGeneration >= 0 && myGeneration !== startGeneration) {
          proc.__mlStopped = true;
          // Registered as a starting probe at the top — the exit handler
          // skips __mlStopped procs, so delete here or the slot leaks.
          if (isProbe) probeProcs.delete(runSeq);
          try { proc.kill(); } catch (e) {}
          if (startingProc === proc) startingProc = null;
          return { ok: false, error: '已取消', cancelled: true, runSeq };
        }
        if (startingProc === proc) startingProc = null;
        if (isProbe) {
          // Publish the probe in its own registry only.
          probeProcs.set(runSeq, { proc, port, model: modelPath, startedAt: Date.now(), ready: true });
          proc.once('exit', (code, signal) => { probeProcs.delete(runSeq); });
          return {
            ok: true, port, gpu: effectiveLayers > 0, probe: true,
            backend: pick.backend, label: pick.label, gpuLayers: effectiveLayers, ctx,
            runSeq,
          };
        }
        running = {
          proc, port, model: modelPath, dir: pick.dir, log,
          backend: pick.backend, label: pick.label, accel: pick.accel,
          preference, gpuLayers: effectiveLayers, ctx, tuningKey,
          kvType, draftModel, parallel, flashAttn, threads, mmproj,
          runSeq: proc.__mlRunSeq,
        };
        // A crashed engine used to leave `running` pointing at a dead port:
        // chat errored and the API gateway proxied to a dead socket forever.
        proc.once('exit', (code, signal) => {
          if (!running || running.proc !== proc) return; // stopped/replaced already
          running = null;
          const reason = '引擎进程已退出（code=' + code + (signal ? ', signal=' + signal : '') + '）';
          engineLogWarn(reason);
          notifyEngineCrash({ reason, code, signal });
        });
        return {
          ok: true, port, gpu: effectiveLayers > 0,
          backend: pick.backend, label: pick.label, gpuLayers: effectiveLayers, ctx,
          runSeq: proc.__mlRunSeq,
        };
      }
    } catch (e) { lastErr = e.message; }
    // Adaptive poll: most models become ready within the first few seconds,
    // so poll fast there (<=150ms) to cut the old fixed-800ms "ready but still
    // waiting for the next tick" waste. After 8s, relax to 500ms so a slow
    // CPU load / OOM ladder does not hammer the port. No behaviour changes —
    // the same /health gate, generation checks and deadline still apply.
    const waited = Date.now() - spawnAt;
    await new Promise((r) => setTimeout(r, waited < 8000 ? 150 : 500));
  }
  return await fail('引擎启动超时' + (lastErr ? '（' + lastErr + '）' : '') + '\n' + log.slice(-400));
}

function stopEngine(opts = {}) {
  // Scoped stop: when the caller passes onlyRunSeq (the token its startEngine
  // returned), never touch an engine owned by someone else — model-check used
  // to unconditionally stopEngine() after each tier and killed the chat's
  // engine that had replaced or adopted it in the meantime.
  const only = opts && opts.onlyRunSeq != null ? Number(opts.onlyRunSeq) : null;
  const match = (proc) => !!proc && (only == null || proc.__mlRunSeq === only);
  // Isolated probe engine (model check): stop only that one.
  if (only != null && probeProcs.has(only)) {
    const pr = probeProcs.get(only);
    probeProcs.delete(only);
    if (pr && pr.proc) {
      pr.proc.__mlStopped = true;
      try { pr.proc.kill(); } catch (e) {}
    }
    if (startingProc && startingProc.__mlRunSeq === only) startingProc = null;
    return { ok: true };
  }
  if (only != null && !match(startingProc) && !(running && match(running.proc))) {
    return { ok: true, skipped: true };
  }
  // Invalidate any in-flight start. Without the generation bump, a start still
  // polling /health would write `running` again after Stop — the engine appeared
  // to "restart itself" and release the input while still loading.
  // An internal model switch passes _internalReplace: it kills the old process
  // but must keep the new start's generation token valid.
  // A SCOPED stop (onlyRunSeq) must NOT touch the global generation: the
  // model-check probe would otherwise cancel a chat engine that was starting
  // at the same time. The scoped path cancels its own in-flight spawn by
  // killing the process below instead.
  if (!opts._internalReplace && only == null) startGeneration++;
  if (only == null) startingByKey.clear();
  // Kill the in-flight spawn too: before it becomes `running`, Stop used to
  // only bump the generation and the process kept loading (and could still
  // publish itself if the cancellation check raced with a 200 from /health).
  if (startingProc && (!running || running.proc !== startingProc) && match(startingProc)) {
    startingProc.__mlStopped = true;
    try { startingProc.kill(); } catch (e) {}
    startingProc = null;
  }
  if (!running) return { ok: true };
  if (!match(running.proc)) return { ok: true, skipped: true };
  // Mark an intentional kill so the startup-phase exit handler doesn't report
  // it as a crash (it can no longer rely on the generation bump for switches).
  running.proc.__mlStopped = true;
  try { running.proc.kill(); } catch (e) {}
  running = null;
  return { ok: true };
}

function engineStatus() {
  if (!running) return { running: false };
  return {
    running: true, port: running.port, model: running.model,
    backend: running.backend, label: running.label,
    gpuLayers: running.gpuLayers || 0, ctx: running.ctx || 0,
    kvType: running.kvType, draftModel: running.draftModel || '',
    parallel: running.parallel || 1, flashAttn: !!running.flashAttn,
    mmproj: running.mmproj || '',
  };
}

// ---- chat ----------------------------------------------------------------

function streamChat(port, messages, onDelta, opts = {}) {
  return new Promise((resolve, reject) => {
    const reqId = opts.reqId || '';
    let full = '';
    let reasoning = '';
    const payload = {
      model: 'local',
      messages,
      stream: true,
      temperature: opts.temperature != null ? opts.temperature : 0.7,
      max_tokens: opts.maxTokens || 2048,
    };
    // Qwen3 / DeepSeek-R1 style reasoning models think by default, which makes
    // a simple "你好" take ~2s with an empty bubble before any visible text.
    // Thinking OFF by default gives ~300ms first token. An explicit opt-in
    // (opts.thinking === true) keeps deep reasoning available. llama.cpp reads
    // this via the model's Jinja chat template.
    if (opts.thinking !== true) {
      payload.chat_template_kwargs = { enable_thinking: false };
    }
    const body = JSON.stringify(payload);
    const req = http.request({
      host: '127.0.0.1', port, path: '/v1/chat/completions', method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
    }, (res) => {
      if (res.statusCode !== 200) {
        if (reqId) activeRequests.delete(reqId); // no leak on failed responses
        let err = '';
        res.setEncoding('utf8');
        res.on('data', (c) => { err += c; });
        res.on('end', () => reject(new Error('服务返回 HTTP ' + res.statusCode + (err ? '：' + err.slice(0, 300) : ''))));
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
          if (!data || data === '[DONE]') continue;
          try {
            const j = JSON.parse(data);
            const ch = j.choices && j.choices[0];
            const d = (ch && ch.delta) || {};
            // Reasoning models stream their "thinking" in reasoning_content.
            // Forward it separately so the UI can show it instead of an empty bubble.
            const think = d.reasoning_content || '';
            if (think) { reasoning += think; if (opts.onReasoning) opts.onReasoning(think); }
            const text = d.content || '';
            if (text) { full += text; if (onDelta) onDelta(text); }
          } catch (e) { /* ignore partial */ }
        }
      });
      res.on('end', () => { if (reqId) activeRequests.delete(reqId); resolve({ ok: true, content: full, reasoning }); });
      res.on('aborted', () => { if (reqId) activeRequests.delete(reqId); resolve({ ok: true, content: full, reasoning, aborted: true }); });
    });
    req.on('error', (err) => {
      if (reqId) activeRequests.delete(reqId);
      if (err && err.message === '__ABORTED__') return resolve({ ok: true, content: full, aborted: true });
      reject(err);
    });
    if (reqId) activeRequests.set(reqId, req);
    req.setTimeout(600000, () => req.destroy(new Error('请求超时')));
    req.write(body);
    req.end();
  });
}

function vulkanInstalled() {
  const dir = bundledEngineDir();
  if (!dir) return false;
  return fs.existsSync(path.join(dir, 'ggml-vulkan.dll'));
}

module.exports = {
  detectEngines, startEngine, stopEngine, engineStatus, streamChat, abortChat,
  bundledEngineDir, installedCudaDir, vulkanInstalled, cudaCandidates, cudaVendorDirs,
  hasCudaRuntime, nvidiaInfo, nvidiaDriverVersion, cudaDriverWarning, driverMajor,
  defaultContext, suggestGpuLayers, isCudaOom, nextGpuLayers,
  portFree, pickPort, hasNvidia, pickEngine,
  engineCapabilities, resolveKvType, KV_TYPES,
};
