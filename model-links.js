// model-links.js - share one model file across multiple local runners.
//
// Goal: a single GGUF on disk, linked into LM Studio / Ollama / any other
// runner that scans a folder, so we never copy multi-GB weights twice.
//
// Safety rules (mirrors model-inventory.js):
//   1. Source must be a real regular model file inside a configured folder.
//   2. Target directory must exist, be writable-looking, and NOT be a system
//      directory or the source directory (no self-linking / no recursion).
//   3. Same volume -> hard link (no extra space, no admin rights). Cross volume
//      -> file symlink; if Windows denies it we return a clear error instead of
//      silently copying.
//   4. Undo only ever unlinks the LINK, never the source file.
const fs = require('fs');
const path = require('path');

const MODEL_EXTS = new Set([
  '.gguf', '.safetensors', '.bin', '.pt', '.pth', '.onnx', '.ckpt', '.h5',
  '.pb', '.tflite', '.npz', '.model', '.cbm', '.ggml', '.mlmodel',
]);

function norm(p) {
  return path.resolve(String(p || '')).toLowerCase().split(path.sep).join('/');
}
function folderPrefixes(folders) {
  return (Array.isArray(folders) ? folders : [])
    .filter((p) => typeof p === 'string' && p.length > 2)
    .map((p) => norm(p) + '/');
}
function insideFolders(filePath, prefixes) {
  const p = norm(filePath) + '/';
  return prefixes.some((prefix) => p.startsWith(prefix));
}

// Directories we refuse to write links into, even if the user picks them.
// norm() uses forward slashes + lowercase, so the blacklist must too —
// comparing against 'c:\' or '/windows' silently missed C:\Windows.
function isForbiddenDir(dir) {
  const n = norm(dir);
  const sysRoot = norm(path.parse(process.env.SystemRoot || 'C:\\Windows').root); // 'c:/'
  const bad = [
    sysRoot,
    sysRoot + 'windows',
    sysRoot + 'program files',
    sysRoot + 'program files (x86)',
    sysRoot + 'programdata',
    sysRoot + 'windows/system32',
    '/windows', '/program files', '/program files (x86)', '/system',
    '/system32', '/etc', '/usr', '/bin', '/proc', '/dev',
  ];
  // Reject the directory itself or any of the shallow system roots.
  // A deep user path containing "windows" (D:\models\Windows-notes) is fine.
  const parts = n.split('/').filter(Boolean);
  if (parts.length <= 3) {
    return bad.some((b) => n === b || n.startsWith(b + '/'));
  }
  // Also reject any path that lands inside Windows / Program Files trees
  // regardless of depth (C:\Windows\System32\drivers is 4 parts).
  return bad.some((b) => b.length > 3 && (n === b || n.startsWith(b + '/')));
}

function loadState(statePath) {
  try {
    if (!fs.existsSync(statePath)) return [];
    const data = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    return Array.isArray(data) ? data : [];
  } catch (_) { return []; }
}
function saveState(statePath, arr) {
  // Atomic write: a crash mid-write used to leave a truncated/empty state
  // file, after which unlinkModel refused to undo the still-on-disk link.
  const tmp = statePath + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(arr, null, 2), 'utf8');
  fs.renameSync(tmp, statePath);
}

// Validate the source and the destination directory. Returns {src,dest,error}.
function validate(src, destDir, folders) {
  if (typeof src !== 'string' || !src.trim()) return { error: 'empty source path' };
  if (typeof destDir !== 'string' || !destDir.trim()) return { error: 'empty target directory' };
  const s = path.resolve(src);
  const d = path.resolve(destDir);
  if (!MODEL_EXTS.has(path.extname(s).toLowerCase())) return { error: 'not a model file' };
  const prefixes = folderPrefixes(folders);
  if (!prefixes.length || !insideFolders(s, prefixes)) return { error: 'source outside configured folders' };
  let st;
  try { st = fs.lstatSync(s); } catch (_) { return { error: 'source not found' }; }
  if (!st.isFile() || st.isSymbolicLink()) return { error: 'source is not a regular file' };
  let ds;
  try { ds = fs.statSync(d); } catch (_) { return { error: 'target directory not found' }; }
  if (!ds.isDirectory()) return { error: 'target is not a directory' };
  if (isForbiddenDir(d)) return { error: 'target is a system directory' };
  if (norm(s).startsWith(norm(d) + '/')) return { error: 'target contains the source' };
  // Linking into a SUBDIRECTORY of the source's folder is legitimate (e.g.
  // E:\models\x.gguf -> E:\models\links\x.gguf). The old check rejected any
  // target under the source's parent directory. Only the source directory
  // itself is refused (the link name would collide with the source file).
  if (norm(d) === norm(path.dirname(s))) return { error: 'target is the source directory' };
  return { src: s, dest: d };
}

// Create a link. `statePath` is a JSON file under userData tracking our links.
function linkModel(src, destDir, folders, statePath) {
  const v = validate(src, destDir, folders);
  if (v.error) return { ok: false, error: v.error };
  const dest = path.join(v.dest, path.basename(v.src));
  // Already linked by us to this target: idempotent success.
  const state = loadState(statePath);
  const existing = state.find((x) => norm(x.src) === norm(v.src) && norm(x.linkPath) === norm(dest));
  if (existing && fs.existsSync(dest)) {
    return { ok: true, linkPath: dest, method: existing.method, already: true };
  }
  if (fs.existsSync(dest)) return { ok: false, error: 'target file already exists' };

  let method = 'hardlink';
  try {
    fs.linkSync(v.src, dest);
  } catch (e1) {
    // Cross-volume (EXDEV) or FS without hardlink support -> try a file symlink.
    method = 'symlink';
    try {
      fs.symlinkSync(v.src, dest, 'file');
    } catch (e2) {
      const msg = String(e2 && e2.message || e2);
      return {
        ok: false,
        error: /EPERM|EACCES|privilege|operation not permitted/i.test(msg)
          ? '跨盘链接需要管理员权限或开启「开发者模式」；可改用「复制路径」手动导入'
          : ('链接失败：' + msg),
      };
    }
  }
  // Verify the link resolves back to the source before recording it.
  try {
    if (method === 'hardlink') {
      const a = fs.statSync(v.src), b = fs.statSync(dest);
      if (a.ino !== b.ino || a.dev !== b.dev) throw new Error('hardlink identity mismatch');
    } else {
      if (norm(fs.realpathSync(dest)) !== norm(v.src)) throw new Error('symlink target mismatch');
    }
  } catch (e) {
    try { fs.unlinkSync(dest); } catch (_) {}
    return { ok: false, error: 'link verification failed: ' + e.message };
  }
  const rec = { src: v.src, linkPath: dest, runnerDir: v.dest, method, createdAt: Date.now() };
  state.push(rec);
  try { saveState(statePath, state); } catch (_) { /* link still valid even if log write fails */ }
  return { ok: true, linkPath: dest, method };
}

// Undo a link we created. NEVER touches the source file.
function unlinkModel(linkPath, statePath) {
  if (typeof linkPath !== 'string' || !linkPath.trim()) return { ok: false, error: 'empty path' };
  const l = path.resolve(linkPath);
  const state = loadState(statePath);
  const idx = state.findIndex((x) => norm(x.linkPath) === norm(l));
  if (idx < 0) return { ok: false, error: 'not a link created by ModelLodge' };
  let st;
  try { st = fs.lstatSync(l); } catch (_) { /* already gone: treat as success */ }
  if (st) {
    // Only remove a regular file or a symlink; refuse directories.
    if (!st.isFile() && !st.isSymbolicLink()) return { ok: false, error: 'link path is not a file' };
    try { fs.unlinkSync(l); } catch (e) { return { ok: false, error: e.message }; }
  }
  state.splice(idx, 1);
  try { saveState(statePath, state); } catch (_) {}
  return { ok: true, path: l };
}

function listLinks(statePath) {
  const state = loadState(statePath);
  return state.map((x) => Object.assign({}, x, { exists: fs.existsSync(x.linkPath) }));
}

// Best-effort default target directories for common runners.
function detectRunnerDirs(home, localAppData) {
  const h = home || require('os').homedir();
  const la = localAppData || process.env.LOCALAPPDATA || path.join(h, 'AppData', 'Local');
  const out = [];
  const candidates = [
    { runner: 'LM Studio', dir: path.join(h, '.lmstudio', 'models') },
    { runner: 'LM Studio', dir: path.join(la, 'lmstudio', 'models') },
    { runner: 'Ollama', dir: path.join(h, '.ollama', 'models') },
    { runner: 'Jan', dir: path.join(h, '.jan', 'models') },
  ];
  for (const c of candidates) {
    try { if (fs.statSync(c.dir).isDirectory()) out.push(c); } catch (_) {}
  }
  return out;
}

module.exports = {
  linkModel, unlinkModel, listLinks, detectRunnerDirs,
  validate, loadState, MODEL_EXTS,
};
