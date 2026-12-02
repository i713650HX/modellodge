// model-inventory.js - local model disk browser / cache housekeeping.
//
// Design rules:
//   1. Never trust paths from the renderer. Every file must exist, have a
//      model extension, and live under one of the user's configured folders.
//   2. Deletion always goes through the OS trash (recoverable), never rmSync.
//   3. Duplicate detection is a cheap "same normalized name + same size"
//      hint; the UI asks for a real SHA256 before presenting it as fact.
//   4. "Fits VRAM" is an estimate from quant + parameter count, clearly
//      labelled as such; the existing health check remains the real proof.
const fs = require('fs');
const path = require('path');

const MODEL_EXTS = new Set([
  '.gguf', '.safetensors', '.bin', '.pt', '.pth', '.onnx', '.ckpt', '.h5',
  '.pb', '.tflite', '.npz', '.model', '.cbm', '.ggml', '.mlmodel',
]);

function normalizedName(name) {
  return String(name || '')
    .toLowerCase()
    .replace(/\.(gguf|safetensors|bin|pt|pth|onnx|ckpt|h5|pb|tflite|npz|model|cbm|ggml|mlmodel)$/i, '')
    .replace(/[-_](q[0-9]{1,2}_?[a-z0-9_]*|iq[0-9][a-z0-9_]*|f(16|32)|bf16)/gi, '')
    .replace(/[-_]\d+of\d+/gi, '')
    .replace(/[-_]+/g, '-')
    .trim();
}

function rootOf(filePath) {
  const parsed = path.parse(path.resolve(filePath));
  return parsed.root || path.sep;
}

function vramBytesOf(gpus) {
  let max = 0;
  for (const g of Array.isArray(gpus) ? gpus : []) {
    const b = Number(g && (g.vramBytes || (Number(g.vramMB) * 1024 * 1024)));
    if (Number.isFinite(b) && b > max) max = b;
  }
  return max;
}

// Rough bytes-per-weight by quantization; deliberately conservative.
function estimatedBytes(meta, size) {
  const q = String((meta && meta.quantization) || '').toUpperCase();
  const params = Number(meta && meta.parameterCount) || 0;
  let perWeight = size / (params || 1);
  if (/IQ[234]|Q[234]/.test(q)) perWeight = 0.6;
  else if (/IQ[56]|Q[56]/.test(q)) perWeight = 0.75;
  else if (/Q[678]|IQ[678]/.test(q)) perWeight = 1.05;
  else if (/F16|BF16|F32/.test(q)) perWeight = 2.2;
  if (params > 0 && perWeight > 0) return params * perWeight * 1.2; // KV-cache slack
  return Number(size) * 1.1; // no header info: assume weights dominate the file
}

function advise(estimated, vramBytes) {
  if (!vramBytes) return 'unknown';
  if (estimated <= vramBytes * 0.8) return 'fits';
  if (estimated <= vramBytes * 1.1) return 'tight';
  return 'tooBig';
}

function folderPrefixes(folders) {
  return (Array.isArray(folders) ? folders : [])
    .filter((p) => typeof p === 'string' && p.length > 2)
    .map((p) => path.resolve(p).toLowerCase().split(path.sep).join('/') + '/');
}

function insideFolders(filePath, prefixes) {
  const p = path.resolve(filePath).toLowerCase().split(path.sep).join('/') + '/';
  return prefixes.some((prefix) => p.startsWith(prefix));
}

// Build a sanitized inventory. `candidates` comes from the renderer's current
// model list but is re-validated against the filesystem and configured roots.
function buildInventory(candidates, gpus, folders) {
  const prefixes = folderPrefixes(folders);
  const vramBytes = vramBytesOf(gpus);
  const seen = new Set();
  const files = [];
  for (const c of Array.isArray(candidates) ? candidates : []) {
    if (!c || typeof c.path !== 'string') continue;
    const p = path.resolve(c.path);
    const key = p.toLowerCase();
    if (seen.has(key)) continue;
    if (!MODEL_EXTS.has(path.extname(p).toLowerCase())) continue;
    if (prefixes.length && !insideFolders(p, prefixes)) continue;
    let st;
    try { st = fs.statSync(p); } catch (_) { continue; }
    if (!st.isFile()) continue;
    const meta = (c.meta && typeof c.meta === 'object') ? c.meta : null;
    const estimate = estimatedBytes(meta, st.size);
    files.push({
      path: p,
      name: path.basename(p),
      dir: path.dirname(p),
      root: rootOf(p),
      size: st.size,
      modified: st.mtimeMs,
      type: String(c.type || path.extname(p).slice(1).toUpperCase()),
      origin: String(c.origin || ''),
      quantization: String((meta && meta.quantization) || ''),
      params: Number((meta && meta.parameterCount) || 0),
      estimate,
      advice: advise(estimate, vramBytes),
      duplicateKey: normalizedName(path.basename(p)) + ':' + st.size,
    });
    seen.add(key);
  }
  files.sort((a, b) => b.size - a.size);

  const buckets = new Map();
  for (const f of files) {
    if (!buckets.has(f.duplicateKey)) buckets.set(f.duplicateKey, []);
    buckets.get(f.duplicateKey).push(f.path);
  }
  const duplicates = [];
  for (const [key, paths] of buckets) {
    if (paths.length > 1) duplicates.push({ key, paths, confirmed: false });
  }

  const groups = new Map();
  for (const f of files) {
    if (!groups.has(f.root)) groups.set(f.root, { root: f.root, count: 0, bytes: 0 });
    const g = groups.get(f.root);
    g.count++;
    g.bytes += f.size;
  }
  return {
    ok: true,
    files,
    groups: [...groups.values()].sort((a, b) => b.bytes - a.bytes),
    duplicates,
    totals: {
      count: files.length,
      bytes: files.reduce((n, f) => n + f.size, 0),
      duplicateBytes: duplicates.reduce((n, d) => {
        const sizes = d.paths.map((p) => files.find((f) => f.path === p)).filter(Boolean);
        return n + sizes.slice(1).reduce((s, f) => s + f.size, 0);
      }, 0),
      vramBytes,
    },
  };
}

// Move exactly one verified model file to the OS trash. `shellImpl` is
// injected so the logic can be unit-tested without Electron.
async function trashModel(filePath, folders, shellImpl) {
  const prefixes = folderPrefixes(folders);
  if (typeof filePath !== 'string' || !filePath.trim()) return { ok: false, error: 'empty path' };
  const p = path.resolve(filePath);
  if (!MODEL_EXTS.has(path.extname(p).toLowerCase())) return { ok: false, error: 'not a model file' };
  if (!prefixes.length || !insideFolders(p, prefixes)) return { ok: false, error: 'outside configured folders' };
  let st;
  try { st = fs.statSync(p); } catch (_) { return { ok: false, error: 'file not found' }; }
  if (!st.isFile()) return { ok: false, error: 'not a regular file' };
  const shell = shellImpl || (() => { try { return require('electron').shell; } catch (_) { return null; } })();
  if (!shell || typeof shell.trashItem !== 'function') return { ok: false, error: 'trash unavailable' };
  try {
    await shell.trashItem(p);
    return { ok: true, path: p };
  } catch (e) { return { ok: false, error: e.message }; }
}

module.exports = {
  MODEL_EXTS, normalizedName, rootOf, vramBytesOf, estimatedBytes, advise,
  buildInventory, trashModel,
};
