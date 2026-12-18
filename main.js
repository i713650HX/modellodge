const { app, BrowserWindow, ipcMain, dialog, shell, Menu, Tray, nativeImage, Notification } = require('electron');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { parseGGUF } = require('./gguf');
const logger = require('./logger');
const apiServer = require('./api-server');
const modelCheck = require('./model-check');
const updates = require('./updates');
const telemetry = require('./telemetry');
const crashReport = require('./crash-report');
const crashFollowup = require('./crash-followup');
const modelInventory = require('./model-inventory');
const modelLinks = require('./model-links');
const contextFit = require('./context-fit');
const skillPack = require('./skill-pack');
const scheduler = require('./scheduler');

let mainWindow;
const APP_VERSION = app.getVersion();

// Single-instance guard. Without this, a second launch writes over the first
// instance's crash marker, which the NEXT start reads as "last run crashed"
// and turns into a false GitHub Issue draft. The second instance also must not
// run will-quit cleanup (it would delete the primary's marker) nor restore the
// API server (port conflict with the primary).
const hasInstanceLock = app.requestSingleInstanceLock();

// Menu/tray callbacks may fire while the window is hidden or being destroyed.
// Sending into a destroyed webContents throws and silently kills the action.
function sendToMainWindow(channel, data) {
  try {
    if (mainWindow && !mainWindow.isDestroyed() && mainWindow.webContents && !mainWindow.webContents.isDestroyed()) {
      mainWindow.webContents.send(channel, data);
      return true;
    }
  } catch (_) {}
  return false;
}

// Restore / show / focus the real window with the same destroyed-window guard
// sendToMainWindow uses. Injected into the scheduler so a clicked task
// notification opens the app before the renderer highlights its history row.
function openMainWindow() {
  try {
    if (!mainWindow || mainWindow.isDestroyed() || !mainWindow.webContents || mainWindow.webContents.isDestroyed()) return false;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
    return true;
  } catch (_) {}
  return false;
}

// ---- Safe JSON persistence -------------------------------------------------
// Every config file is written temp+rename so an interrupted write (power
// loss, disk full, forced quit) cannot truncate the live file. A corrupt file
// falls back to the daily startup backup instead of silently wiping settings.
function atomicWrite(file, data) {
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, data);
  fs.renameSync(tmp, file);
}
function atomicWriteJson(file, obj, pretty) {
  atomicWrite(file, JSON.stringify(obj, null, pretty ? 2 : 0));
}
function loadJsonSafe(file, fallback) {
  try {
    if (fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, 'utf8')) || fallback;
  } catch (_) {
    try {
      const bak = path.join(app.getPath('userData'), 'backup',
        path.basename(file) + '.' + new Date().toISOString().slice(0, 10) + '.bak');
      if (fs.existsSync(bak)) return JSON.parse(fs.readFileSync(bak, 'utf8')) || fallback;
    } catch (_) {}
  }
  return fallback;
}

// Block SSRF / DNS rebinding through user-supplied OpenAI-compatible endpoints.
// Loopback is deliberately allowed (local Ollama / LM Studio are valid
// providers); LAN + cloud-metadata ranges are not. net-guard resolves ONCE and
// returns the validated IPs, which every request pins via a `lookup` callback.
const netGuard = require('./net-guard');
function isBlockedIp(addr) { return netGuard.isBlockedIp(addr); }
async function validateProviderUrl(base) {
  let u;
  try { u = new URL(String(base || '').trim()); } catch (_) {
    return { ok: false, error: '服务商地址格式无效' };
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return { ok: false, error: '服务商地址仅支持 http / https' };
  if (u.username || u.password) return { ok: false, error: '服务商地址不能包含用户名或密码' };
  const host = String(u.hostname).replace(/^\[|\]$/g, '').toLowerCase();
  const resolved = await netGuard.resolveSafeHost(host);
  if (!resolved.ok) return resolved;
  // `addresses` are the exact IPs we validated. Both request paths must pin to
  // them via netGuard.pinnedLookup — never re-resolve the hostname afterwards.
  return { ok: true, url: u.toString().replace(/\/+$/, ''), addresses: resolved.addresses };
}

// Batch streamed tokens into one IPC message per animation frame (~16ms).
// One IPC per token meant dozens of cross-process messages and forced DOM
// reflows per second — the main visible cause of a jittery chat bubble.
function deltaForwarder(sender, channel, reqId) {
  let buf = '';
  let timer = null;
  const flush = () => {
    if (timer) { clearTimeout(timer); timer = null; }
    if (!buf) return;
    const text = buf;
    buf = '';
    if (!sender || sender.isDestroyed()) return;
    try { sender.send(channel, { delta: text, reqId: reqId || '' }); } catch (_) {}
  };
  const push = (delta) => {
    if (!delta) return;
    buf += delta;
    if (buf.length >= 48) flush(); // long burst: don't wait for the timer
    else if (!timer) timer = setTimeout(flush, 16);
  };
  push.stop = flush;
  return push;
}

// Public download URL for the optional CUDA component pack. Change this one
// line if the zip is mirrored to another host (e.g. a China-friendly CDN).
const CUDA_PACK_URL = 'https://github.com/i713650HX/modellodge/releases/download/v2.5.0/ModelLodge-CUDA12-Component.zip';
function emitFileProgress(data) {
  for (const w of BrowserWindow.getAllWindows()) {
    try { w.webContents.send('file-progress', data); } catch (_) {}
  }
}

// ---- Crash reports (local, sanitized, user-consented to send) ----
const crashInit = hasInstanceLock
  ? crashReport.init(app.getPath('userData'), APP_VERSION)
  : { abnormalExit: false }; // second instance: never touch the shared marker
// ---- Optional anonymous failure telemetry (opt-in, local-only by default) ----
telemetry.init(app.getPath('userData'));
// Non-intrusive update check: runs once, low priority, never blocks startup.
// Remember which version we already pushed, so a long-running app can notify
// again when a NEWER release appears, without nagging about the same one.
let lastNotifiedVersion = '';
function backgroundUpdateCheck() {
  updates.check(false).then((r) => {
    if (!r || !r.hasUpdate || !r.latest) return;
    if (lastNotifiedVersion === r.latest) return;
    lastNotifiedVersion = r.latest;
    logger.info('update available: ' + r.latest);
    for (const w of BrowserWindow.getAllWindows()) {
      try { w.webContents.send('update-available', r); } catch (_) {}
    }
  }).catch(() => {});
}

// ---- Footprint optimizations (applied before app is ready) ----
// This app is a flat list UI: no 3D/canvas, so Chromium's GPU process is pure overhead.
// Software rendering is plenty fast here and removes one whole child process (~40-50 MB).
if (process.env.MODELLODGE_GPU !== '1') {
  app.commandLine.appendSwitch('disable-gpu');
  app.commandLine.appendSwitch('disable-gpu-compositing');
  app.commandLine.appendSwitch('disable-software-rasterizer');
}
// Trim Chromium background services we never use.
app.commandLine.appendSwitch('disable-background-networking');
app.commandLine.appendSwitch('disable-client-side-phishing-detection');
app.commandLine.appendSwitch('disable-default-apps');
app.commandLine.appendSwitch('disable-extensions');
app.commandLine.appendSwitch('disable-sync');
app.commandLine.appendSwitch('no-first-run');
app.commandLine.appendSwitch('disable-features', 'Translate,BackForwardCache,MediaRouter,DialMediaRouteProvider,AcceptCHFrame');
// Keep background downloads alive without full renderer throttling.
app.commandLine.appendSwitch('disable-background-timer-throttling');
app.commandLine.appendSwitch('disable-renderer-backgrounding');

// ---- Crash / error logging (local only, never uploaded) ----
logger.pruneOldLogs();
logger.info('=== ModelLodge ' + APP_VERSION + ' starting ===');
// Cleanup belongs in will-quit, NOT before-quit: a window `close` handler can
// veto the quit (minimize-to-tray while downloads run). Killing the engine /
// API in before-quit left the app alive in tray with an unloaded model and a
// dead gateway, with no way for the user to tell what happened.
app.on('will-quit', () => {
  if (!hasInstanceLock) return; // second instance must not clean the primary's marker
  try { scheduler.stop(); } catch (_) {} // clear the task timer + pending retries
  // Stop the optional API server and kill the bundled llama-server so neither
  // lingers holding a port or GPU memory.
  try { apiServer.stopServer(); } catch (_) {}
  try { require('./engine').stopEngine(); } catch (_) {}
  try { crashReport.cleanExit(); } catch (_) {}
  try { logger.flush(); } catch (_) {}
});

process.on('uncaughtException', (err) => {
  logger.crash('uncaughtException', err);
  try { crashReport.record('uncaughtException', { error: err }); } catch (_) {}
});
process.on('unhandledRejection', (reason) => {
  logger.crash('unhandledRejection', reason);
  try { crashReport.record('unhandledRejection', { error: reason instanceof Error ? reason : { message: String(reason) } }); } catch (_) {}
});

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1120,
    height: 740,
    minWidth: 780,
    minHeight: 540,
    frame: true,
    backgroundColor: '#ffffff',
    title: 'ModelLodge - 本地模型管理器',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  mainWindow.loadFile(path.join(__dirname, 'renderer', 'index.html'));

  // Minimize to tray while downloads are active, or while the user opted into
  // tray keep-alive for scheduled tasks. Otherwise quit normally.
  mainWindow.on('close', (e) => {
    if (trayQuitting) return; // explicit quit from tray menu
    const keepTasks = !!(appSettings.scheduler && appSettings.scheduler.trayKeepAlive)
      && typeof scheduler.hasPendingTasks === 'function' && scheduler.hasPendingTasks() && !!tray;
    const busyDownloads = activeDownloadCount > 0 && tray;
    // Only hide-to-tray when a tray actually exists. Otherwise preventing the
    // close leaves a windowless, trayless zombie process (createTray failed).
    if (busyDownloads || keepTasks) {
      e.preventDefault();
      mainWindow.hide();
      refreshTrayTooltip();
      if (!trayNotified) {
        trayNotified = true;
        logger.info('minimized to tray with ' + activeDownloadCount + ' active downloads, keepTasks=' + !!keepTasks);
      }
      if (keepTasks && !trayTasksNotified) {
        trayTasksNotified = true;
        // User asked for tray keep-alive: tell them once that closing the
        // window did NOT quit the app and where the real Exit button is.
        try {
          if (tray && typeof tray.displayBalloon === 'function') {
            tray.displayBalloon({
              title: 'ModelLodge · 计划任务仍在运行',
              content: '计划任务仍在后台运行，右键托盘图标 → 退出可完全关闭。',
            });
          }
        } catch (_) { /* balloon is best-effort; hide-to-tray must still work */ }
      }
    }
  });
}

// ---- Application menu ----
function buildMenu() {
  const template = [
    {
      label: '文件',
      submenu: [
        { label: '添加模型文件夹', accelerator: 'Ctrl+O', click: () => sendToMainWindow('menu-add-folder') },
        { label: '下载模型', accelerator: 'Ctrl+D', click: () => sendToMainWindow('menu-download') },
        { label: '刷新列表', accelerator: 'F5', click: () => sendToMainWindow('menu-refresh') },
        { label: '导出清单 (CSV)', accelerator: 'Ctrl+S', click: () => sendToMainWindow('menu-export') },
        { type: 'separator' },
        { label: '设置', accelerator: 'Ctrl+,', click: () => sendToMainWindow('menu-settings') },
        { type: 'separator' },
        { role: 'quit', label: '退出' },
      ],
    },
    {
      label: '编辑',
      submenu: [
        { role: 'undo', label: '撤销' },
        { role: 'redo', label: '重做' },
        { type: 'separator' },
        { role: 'cut', label: '剪切' },
        { role: 'copy', label: '复制' },
        { role: 'paste', label: '粘贴' },
        { role: 'selectAll', label: '全选' },
      ],
    },
    {
      label: '视图',
      submenu: [
        { role: 'reload', label: '重新加载' },
        { role: 'toggleDevTools', label: '开发者工具' },
        { type: 'separator' },
        { role: 'resetZoom', label: '重置缩放' },
        { role: 'zoomIn', label: '放大' },
        { role: 'zoomOut', label: '缩小' },
        { type: 'separator' },
        { role: 'togglefullscreen', label: '全屏' },
      ],
    },
    {
      label: '帮助',
      submenu: [
        { label: '使用指南', accelerator: 'F1', click: () => sendToMainWindow('menu-guide') },
        { label: '关于 ModelLodge', click: () => sendToMainWindow('menu-about') },
        { label: '开源致谢', click: () => sendToMainWindow('menu-licenses') },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// ---- System tray ----
let tray = null;
let trayQuitting = false;
let trayNotified = false;
let trayTasksNotified = false; // one-time background-run balloon for scheduled tasks

function refreshTrayTooltip() {
  if (!tray) return;
  const pending = typeof scheduler.snapshotTasks === 'function'
    ? scheduler.snapshotTasks().filter((t) => t.enabled && Number.isFinite(t.nextRunAt) && t.nextRunAt > Date.now()).length
    : 0;
  const parts = [];
  if (activeDownloadCount > 0) parts.push(activeDownloadCount + ' 个下载进行中');
  if (pending > 0) parts.push(pending + ' 个待运行计划任务');
  tray.setToolTip(parts.length
    ? 'ModelLodge - ' + parts.join('，') + '（双击恢复）'
    : 'ModelLodge - 本地模型管理器');
}

function createTray() {
  try {
    // Reuse the app icon for the tray (16px variant if available)
    const iconPath = path.join(__dirname, 'icon-16.png');
    let icon = fs.existsSync(iconPath) ? nativeImage.createFromPath(iconPath) : nativeImage.createEmpty();
    if (icon.isEmpty()) icon = nativeImage.createFromPath(path.join(__dirname, 'icon.png'));
    tray = new Tray(icon);
    refreshTrayTooltip();
    const ctx = Menu.buildFromTemplate([
      { label: '打开 ModelLodge', click: () => { if (mainWindow) { mainWindow.show(); mainWindow.focus(); } } },
      { label: '下载任务', click: () => { if (mainWindow) { mainWindow.show(); mainWindow.focus(); sendToMainWindow('menu-download'); } } },
      {
        label: '计划任务',
        click: () => {
          if (!mainWindow || mainWindow.isDestroyed()) return;
          if (mainWindow.isMinimized()) mainWindow.restore();
          mainWindow.show();
          mainWindow.focus();
          sendToMainWindow('menu-scheduler');
        },
      },
      { type: 'separator' },
      { label: '退出', click: () => { trayQuitting = true; app.quit(); } },
    ]);
    tray.setContextMenu(ctx);
    tray.on('double-click', () => { if (mainWindow) { mainWindow.show(); mainWindow.focus(); } });
  } catch (e) {
    logger.error('createTray failed', e);
  }
}

const SCREENSHOT_MODE = process.env.MODELLODGE_SCREENSHOT === '1';

// A second launch hands off to the primary instance: focus its window and
// quit. Everything below (window/tray/API/crash follow-up) runs only in the
// lock holder, so opening the app twice can no longer fake a crash or fight
// over the API port.
app.on('second-instance', () => {
  // Focus only the real app window. In screenshot/smoke mode there is no
  // mainWindow, and grabbing some other hidden window here would be wrong.
  if (SCREENSHOT_MODE) return;
  const w = mainWindow && !mainWindow.isDestroyed() ? mainWindow : null;
  if (w) {
    if (w.isMinimized()) w.restore();
    w.show();
    w.focus();
  }
});

app.whenReady().then(async () => {
  if (!hasInstanceLock) { app.quit(); return; }
  if (!SCREENSHOT_MODE) {
    createWindow();
    buildMenu();
    createTray();
  }
  // ---- Wire advanced API features (routing / skills / dashboard) --------
  // main.js owns secrets + settings, api-server stays Electron-free. Inject
  // callbacks so the server can route to cloud providers and expose skills.
  try {
    apiServer.setProviderList(() => (appSettings.providers || []).map((p) => ({
      id: String(p.id), name: String(p.name || p.id), model: String(p.model || 'local'),
    })));
    apiServer.setProviderResolver(async (id) => {
      const provider = (appSettings.providers || []).find((p) => String(p.id) === String(id));
      if (!provider) return null;
      const checked = await validateProviderUrl(provider.baseUrl);
      if (!checked.ok) return null;
      return {
        baseUrl: checked.url,
        key: readSecret('provider:' + provider.id),
        model: String(provider.model || 'local'),
        pinnedAddresses: checked.addresses,
      };
    });
    apiServer.setRouterConfig(appSettings.router || {});
    apiServer.setSkills(loadApiSkills());
  } catch (e) { logger.error('api feature wiring failed', e); }

  // Restore the OpenAI-compatible API server if the user left it enabled.
  try {
    const restored = await apiServer.restore({
      enabled: !!(appSettings.apiServer && appSettings.apiServer.enabled),
      lan: !!(appSettings.apiServer && appSettings.apiServer.lan),
      port: (appSettings.apiServer && appSettings.apiServer.port) || 1234,
      token: readSecret('apiToken'),
    });
    // Persist a freshly generated token on first enable (status is authoritative
    // now that restore() waited for listening/error).
    if (restored.enabled && restored.token && !readSecret('apiToken')) writeSecret('apiToken', restored.token);
    // The bind failed (port in use, timeout): remember it, so the next launch
    // does not retry a doomed bind and the toggle does not keep lying.
    if (restored && restored.ok === false && appSettings.apiServer && appSettings.apiServer.enabled) {
      appSettings.apiServer.enabled = false;
      try { atomicWriteJson(settingsPath, appSettings, true); } catch (e) { /* ignore */ }
      logger.warn('[api-server] startup failed, API server disabled: ' + (restored.error || 'unknown'));
    }
    // restore() reports bind failures instead of swallowing them now.
    if (restored && restored.ok === false) {
      logger.error('api-server restore: ' + (restored.error || 'failed to start'));
    }
  } catch (e) { logger.error('api-server restore failed', e); }

  // Scheduled tasks: app-runtime timer only. main.js keeps ownership of
  // settings.json, global memory and the skill catalog; inject those pieces
  // so scheduler.js never needs a circular require of main.js.
  try {
    scheduler.start({
      userDataDir: app.getPath('userData'),
      sendToMainWindow,
      openMainWindow,
      getMainWindow: () => mainWindow,
      onSchedulerStateChange: refreshTrayTooltip,
      getSettings: () => appSettings.scheduler || {},
      persistSettings: (s) => {
        appSettings.scheduler = s;
        atomicWriteJson(settingsPath, appSettings, true);
      },
      loadApiSkills,
      getMemoryPrompt: (question) => memoryStore.renderMemory(globalMemory, question),
      engine, contextFit, websearch, actions, logger,
    });
  } catch (e) { logger.error('scheduler start failed', e); }

  // Crash follow-up on next launch. Two modes, both WITHOUT any upload:
  //   autoCrashIssue = true  -> open the pre-filled Issue draft in the browser
  //                            once for any report not yet drafted, then flag it.
  //   autoCrashIssue = false -> just tell the renderer so it can offer the
  //                            existing "send it yourself" toast.
  // Only the browser's own Submit (user click) ever sends anything.
  // The orchestration lives in crash-followup.js so it can be E2E tested in
  // plain node with injected shell/report doubles.
  if (crashInit && crashInit.abnormalExit) {
    setTimeout(() => {
      crashFollowup.runCrashFollowup({
        crashReport,
        shell,
        logger,
        getWindows: () => BrowserWindow.getAllWindows(),
        settings: appSettings,
      }).catch((e) => logger.error('auto crash draft failed', e));
    }, 2500);
  }

  // Defer the update check until after first paint so startup stays instant.
  setTimeout(backgroundUpdateCheck, 4000);
  // Long-running sessions still get a quiet push if a new release appears.
  // updates.check() has its own 6h cache, and lastNotifiedVersion de-dupes the
  // event, so this never spams the user or the GitHub API.
  const updateTimer = setInterval(backgroundUpdateCheck, 6 * 60 * 60 * 1000);
  if (typeof updateTimer.unref === 'function') updateTimer.unref();

  app.on('activate', () => {
    if (mainWindow) { mainWindow.show(); mainWindow.focus(); }
    else createWindow();
  });
});

app.on('window-all-closed', () => {
  // Keep running in tray when downloads are active or scheduled tasks need us
  // and the user enabled tray keep-alive (default off).
  if (process.platform === 'darwin') return;
  if (tray && activeDownloadCount > 0) return; // stay alive for downloads
  const keepTasks = !!(appSettings.scheduler && appSettings.scheduler.trayKeepAlive)
    && typeof scheduler.hasPendingTasks === 'function' && scheduler.hasPendingTasks();
  if (tray && keepTasks && !trayQuitting) return; // stay alive for scheduled tasks
  // If the tray icon failed to create, closing the window must quit outright —
  // otherwise the process lingers with no window and no tray (invisible zombie).
  if (!tray || activeDownloadCount === 0 || trayQuitting) app.quit();
});

// Confirm before closing while downloads are active (partial files are kept for resume)
let activeDownloadCount = 0;
ipcMain.on('download-active-count', (event, count) => {
  activeDownloadCount = count;
  refreshTrayTooltip();
  if (count === 0) trayNotified = false;
});

// ---- Open folder picker ----
ipcMain.handle('pick-directory', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    properties: ['openDirectory'],
    title: '选择模型文件夹',
  });
  if (result.canceled || result.filePaths.length === 0) return null;
  return result.filePaths[0];
});

// ---- Pick individual GGUF files anywhere on disk (for chat) ----
// Remember the last directory: opening at "此电脑" makes Windows enumerate
// every drive (network drives, WSL, removable media), which can hang the dialog.
const lastModelDirPath = path.join(app.getPath('userData'), 'last-model-dir.json');
let lastModelDir = '';
try {
  if (fs.existsSync(lastModelDirPath)) {
    const saved = JSON.parse(fs.readFileSync(lastModelDirPath, 'utf8'));
    if (saved && typeof saved.dir === 'string' && fs.existsSync(saved.dir)) lastModelDir = saved.dir;
  }
} catch (e) { /* ignore */ }

function resolveStartDir() {
  if (lastModelDir && fs.existsSync(lastModelDir)) return lastModelDir;
  const home = app.getPath('home');
  const candidates = [path.join(home, '.lmstudio', 'models'), path.join(home, 'Downloads'), home];
  for (const c of candidates) { try { if (fs.existsSync(c)) return c; } catch (e) {} }
  return home;
}

ipcMain.handle('pick-model-files', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    properties: ['openFile', 'multiSelections'],
    title: '选择 GGUF 模型文件',
    defaultPath: resolveStartDir(),
    filters: [{ name: 'GGUF 模型', extensions: ['gguf'] }, { name: '所有文件', extensions: ['*'] }],
  });
  if (result.canceled || !result.filePaths.length) return [];
  try {
    const dir = path.dirname(result.filePaths[0]);
    if (dir && dir !== lastModelDir) {
      lastModelDir = dir;
      fs.writeFileSync(lastModelDirPath, JSON.stringify({ dir }), 'utf8');
    }
  } catch (e) { /* ignore */ }
  // Async stat in parallel: statSync on a slow/network drive blocks the main
  // process and is a common cause of the whole app freezing after a pick.
  const files = await Promise.all(result.filePaths.map(async (p) => {
    let size = 0;
    try { size = (await fs.promises.stat(p)).size; } catch (e) { /* ignore */ }
    return { path: p, name: path.basename(p), size };
  }));
  return files;
});

// ---- Recursive model-file scan with metadata parsing ----
let scanDepth = 6; // configurable via settings
// Directories that never contain model files. Users can extend the list in
// Settings; the defaults stop scans from walking system/cache trees.
const DEFAULT_SCAN_EXCLUDES = [
  'Windows', 'Program Files', 'Program Files (x86)', 'ProgramData',
  'AppData', '$Recycle.Bin', 'System Volume Information', 'Recovery',
  'node_modules', '__pycache__', '.git', 'venv', '.venv', 'site-packages',
  'dist', 'build', 'Cache', 'Code Cache', 'GPUCache', 'Temp',
];
let scanExcludes = DEFAULT_SCAN_EXCLUDES.slice();
function excludedDirName(name) {
  const n = name.toLowerCase();
  return scanExcludes.some((x) => n === x.toLowerCase());
}

// All model file formats we recognize (15+) for the local asset library.
const MODEL_EXTS = new Set([
  '.gguf', '.safetensors', '.bin', '.pt', '.pth', '.onnx', '.ckpt', '.h5',
  '.pb', '.tflite', '.npz', '.model', '.cbm', '.ggml', '.mlmodel',
]);
const MODEL_TYPE_LABEL = {
  gguf: 'GGUF', safetensors: 'SafeTensors', bin: 'BIN', pt: 'PyTorch', pth: 'PyTorch',
  onnx: 'ONNX', ckpt: 'Checkpoint', h5: 'Keras', pb: 'TensorFlow', tflite: 'TFLite',
  npz: 'NumPy', model: 'Model', cbm: 'CatBoost', ggml: 'GGML', mlmodel: 'CoreML',
};

function walkDir(dir, fileList, depth) {
  if (depth > scanDepth) return;
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    return;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name.startsWith('.')) continue;
      if (excludedDirName(entry.name)) continue;
      walkDir(full, fileList, depth + 1);
    } else if (entry.isFile()) {
      const ext = path.extname(entry.name).toLowerCase();
      if (MODEL_EXTS.has(ext)) {
        try {
          const stat = fs.statSync(full);
          // Infer publisher/repo from a .../{publisher}/{repo}/file.gguf layout
          const parts = path.dirname(full).split(path.sep).filter(Boolean);
          const origin = parts.length >= 2 ? parts.slice(-2).join('/') : '';
          fileList.push({
            name: entry.name,
            path: full,
            size: stat.size,
            modified: stat.mtimeMs,
            dir: path.dirname(full),
            ext: ext.slice(1),
            type: MODEL_TYPE_LABEL[ext.slice(1)] || ext.slice(1).toUpperCase(),
            origin,
          });
        } catch (err) {
          // skip unreadable files
        }
      }
    }
  }
}

// metadata cache: path -> { meta, mtime, size } — avoids re-parsing on every refresh
let metaCache = {};
const META_CACHE_FILE = path.join(app.getPath('userData'), 'meta-cache.json');

function loadMetaCache() {
  try {
    if (fs.existsSync(META_CACHE_FILE)) {
      metaCache = loadJsonSafe(META_CACHE_FILE, {});
    }
  } catch (err) {
    metaCache = {};
  }
}

let metaCacheTimer = null;
function saveMetaCacheSoon() {
  if (metaCacheTimer) clearTimeout(metaCacheTimer);
  metaCacheTimer = setTimeout(() => {
    try {
      atomicWriteJson(META_CACHE_FILE, metaCache);
    } catch (err) {
      // ignore
    }
  }, 800);
}

loadMetaCache();

ipcMain.handle('scan-models', async (event, dirs) => {
  const all = [];
  for (const dir of dirs) {
    if (!dir || !fs.existsSync(dir)) continue;
    walkDir(dir, all, 0);
  }
  // de-duplicate by path
  const seen = new Set();
  const models = all.filter((m) => {
    if (seen.has(m.path)) return false;
    seen.add(m.path);
    return true;
  });

  // enrich with GGUF header metadata (cached by path + size + mtime)
  let cacheDirty = false;
  for (const m of models) {
    const key = m.path;
    const cached = metaCache[key];
    const isGGUF = (m.ext || path.extname(m.path).slice(1).toLowerCase()) === 'gguf';
    if (cached && cached.size === m.size && cached.modified === m.modified) {
      m.meta = cached.meta;
    } else if (isGGUF) {
      const meta = parseGGUF(m.path);
      m.meta = meta;
      metaCache[key] = { size: m.size, modified: m.modified, meta };
      cacheDirty = true;
    } else {
      // Non-GGUF formats: no header metadata, show file type instead
      m.meta = { ok: false, format: m.type, noHeader: true };
    }
  }
  if (cacheDirty) saveMetaCacheSoon();

  return models;
});

// ---- Parse a single file on demand (for files added later) ----
ipcMain.handle('parse-gguf', async (event, filePath) => {
  return parseGGUF(filePath);
});

// ---- Actions ----
ipcMain.handle('copy-text', async (event, text) => {
  const { clipboard } = require('electron');
  clipboard.writeText(text);
  return true;
});

ipcMain.handle('show-in-folder', async (event, filePath) => {
  if (!fs.existsSync(filePath)) return false;
  shell.showItemInFolder(filePath);
  return true;
});

ipcMain.handle('open-path', async (event, target) => {
  // Never let a renderer-supplied path launch an executable via the shell.
  // Strip trailing dots/spaces first (Windows ignores them, so "evil.exe."
  // would otherwise slip past extname) and blacklist shell resolvers too.
  const pnorm = String(target || '').replace(/[.\s]+$/, '');
  // NTFS Alternate Data Streams: "evil.exe::$DATA" / "x.docx:stream" make
  // extname return ".exe::$DATA" (not blacklisted) while shell.openPath still
  // executes the file. Strip the ADS suffix before the extension check; the
  // actual open still uses the original path so normal files are unaffected.
  const noAds = pnorm.replace(/:[^\\/:*?"<>|]+$/, '');
  const ext = path.extname(noAds).toLowerCase();
  if (['.exe', '.bat', '.cmd', '.ps1', '.scr', '.msi', '.vbs', '.js', '.hta',
       '.lnk', '.pif', '.com', '.msc', '.cpl', '.jar', '.reg'].includes(ext)) return false;
  shell.openPath(String(target || ''));
  return true;
});

// ---- Notes / tags store ----
const notesPath = path.join(app.getPath('userData'), 'notes.json');
let notes = {};
try {
  if (fs.existsSync(notesPath)) {
    notes = loadJsonSafe(notesPath, {});
  }
} catch (err) {
  notes = {};
}

// ---- Work notes: Markdown notepad that interops with chat ----
const workNotesPath = path.join(app.getPath('userData'), 'work-notes.json');
let workNotes = [];
try {
  if (fs.existsSync(workNotesPath)) {
    const v = loadJsonSafe(workNotesPath, []);
    if (Array.isArray(v)) workNotes = v;
  }
} catch (_) { workNotes = []; }

ipcMain.handle('worknote-list', async () => workNotes);

ipcMain.handle('worknote-save', async (event, note) => {
  if (!note || typeof note !== 'object' || !note.id) return { ok: false, error: 'invalid note' };
  const clean = {
    id: String(note.id),
    title: String(note.title || '未命名笔记').slice(0, 120),
    content: String(note.content || ''),
    updatedAt: Date.now(),
  };
  const i = workNotes.findIndex((n) => n.id === clean.id);
  if (i >= 0) workNotes[i] = { ...workNotes[i], ...clean };
  else workNotes.unshift(clean);
  try { atomicWriteJson(workNotesPath, workNotes, true); return { ok: true, note: clean }; }
  catch (err) { return { ok: false, error: err.message }; }
});

ipcMain.handle('worknote-delete', async (event, id) => {
  workNotes = workNotes.filter((n) => n.id !== id);
  try { atomicWriteJson(workNotesPath, workNotes, true); return { ok: true }; }
  catch (err) { return { ok: false, error: err.message }; }
});

// ---- Global memory: stable facts shared across every chat session ----
const memoryStore = require('./memory-store');
const memoryPath = path.join(app.getPath('userData'), 'memory.json');
let globalMemory = memoryStore.emptyMemory();
try {
  if (fs.existsSync(memoryPath)) globalMemory = memoryStore.normalizeMemory(loadJsonSafe(memoryPath, globalMemory));
} catch (_) { globalMemory = memoryStore.emptyMemory(); }

ipcMain.handle('memory-load', async () => globalMemory);
ipcMain.handle('memory-save', async (event, payload) => {
  const normalized = memoryStore.normalizeMemory(payload);
  globalMemory = normalized;
  try { atomicWriteJson(memoryPath, normalized, true); return { ok: true, memory: normalized }; }
  catch (err) { return { ok: false, error: err.message, memory: normalized }; }
});

ipcMain.handle('load-notes', async () => notes);

ipcMain.handle('save-note', async (event, filePath, payload) => {
  if (!filePath) return false;
  // payload is an object { tags: [], note: '' } — normalize legacy string form too.
  let entry = { tags: [], note: '' };
  if (typeof payload === 'string') {
    entry = { tags: [], note: payload };
  } else if (payload && typeof payload === 'object') {
    const tags = Array.isArray(payload.tags) ? payload.tags.filter((t) => typeof t === 'string' && t.trim()) : [];
    const note = typeof payload.note === 'string' ? payload.note : '';
    // favorite is a first-class field: a starred model with no tags/note must
    // still be persisted. Distinguish an explicit false (un-star) from "not
    // supplied" (legacy callers) — `||` used to swallow explicit false and
    // made un-starring impossible (the star revived on restart).
    const favorite = typeof payload.favorite === 'boolean'
      ? payload.favorite
      : !!(notes[filePath] && notes[filePath].favorite);
    entry = favorite ? { tags: tags.map((t) => t.trim()), note: note.trim(), favorite: true } : { tags: tags.map((t) => t.trim()), note: note.trim() };
  }
  const hasContent = entry.tags.length > 0 || entry.note.length > 0 || !!entry.favorite;
  if (hasContent) {
    notes[filePath] = entry;
  } else {
    delete notes[filePath];
  }
  try {
    atomicWriteJson(notesPath, notes, true);
    return true;
  } catch (err) {
    return false;
  }
});

// ---- Persist folders ----
const storePath = path.join(app.getPath('userData'), 'folders.json');

// A config wipe (uninstall / manual reset) must not make models "disappear".
// These helpers rebuild the folder list from whatever is actually on disk.
function dirHasModel(dir, maxDepth, budget) {
  const stack = [{ dir, depth: 0 }];
  let checked = 0;
  while (stack.length && checked < budget.n) {
    const cur = stack.shift();
    let entries;
    try { entries = fs.readdirSync(cur.dir, { withFileTypes: true }); } catch (_) { continue; }
    for (const e of entries) {
      checked++; budget.n--;
      if (budget.n <= 0) break;
      if (e.isFile()) {
        if (MODEL_EXTS.has(path.extname(e.name).toLowerCase())) return true;
      } else if (e.isDirectory() && cur.depth < maxDepth && !excludedDirName(e.name) && !e.name.startsWith('.')) {
        stack.push({ dir: path.join(cur.dir, e.name), depth: cur.depth + 1 });
      }
    }
  }
  return false;
}

function discoverModelFolders() {
  const candidates = [];
  const add = (p) => {
    try { if (p && fs.existsSync(p)) { const abs = path.resolve(p); if (!candidates.includes(abs)) candidates.push(abs); } } catch (_) {}
  };
  // Previously used download / import directories (if their config survived).
  for (const file of [lastModelDirPath, downloadsPath]) {
    try {
      if (!fs.existsSync(file)) continue;
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      const dirs = Array.isArray(data)
        ? data.map((d) => d && (d.destDir || d.dir)).filter(Boolean)
        : [data && (data.dir || data.destDir)].filter(Boolean);
      dirs.forEach(add);
    } catch (_) {}
  }
  const home = app.getPath('home');
  add(path.join(home, '.lmstudio', 'models'));
  add(path.join(home, 'AppData', 'Local', 'lmstudio', 'models'));
  add(path.join(home, 'Downloads'));
  const drives = [];
  if (process.platform === 'win32') {
    for (const letter of 'CDEFGHIJKLMNOPQRSTUVWXYZ') {
      const root = letter + ':\\';
      try { if (fs.existsSync(root)) drives.push(root); } catch (_) {}
    }
  } else drives.push('/');
  const hintNames = ['LMStudio_Models', 'LM Studio', 'llama.cpp', 'models', 'Models', '模型', 'gguf', 'GGUF', 'LLM', 'Downloads'];
  // Round 1: well-known names on every drive first (cheap, high hit rate).
  for (const root of drives) for (const name of hintNames) add(path.join(root, name));
  // Round 2: one/two levels under each drive root — catches e.g. E:\Videos\x.gguf.
  // Keep a separate list so a big system drive cannot crowd out the hints.
  const looseCandidates = [];
  const addLoose = (p) => {
    try { if (p && fs.existsSync(p)) { const abs = path.resolve(p); if (!candidates.includes(abs) && !looseCandidates.includes(abs)) looseCandidates.push(abs); } } catch (_) {}
  };
  for (const root of drives) {
    try {
      for (const e of fs.readdirSync(root, { withFileTypes: true })) {
        if (!e.isDirectory() || excludedDirName(e.name)) continue;
        const d = path.join(root, e.name);
        addLoose(d);
        try {
          for (const e2 of fs.readdirSync(d, { withFileTypes: true })) {
            if (e2.isDirectory() && !excludedDirName(e2.name)) addLoose(path.join(d, e2.name));
          }
        } catch (_) {}
      }
    } catch (_) {}
  }
  // Keep only directories that really contain a model, drop child dirs covered
  // by an already-confirmed parent, and cap the list so scans stay fast.
  const budget = { n: 60000 };
  const confirmed = [];
  for (const c of candidates.concat(looseCandidates)) {
    if (confirmed.length >= 20 || budget.n <= 0) break;
    if (dirHasModel(c, 4, budget)) confirmed.push(c);
  }
  return confirmed.filter((p) => !confirmed.some((q) => q !== p && p.startsWith(q + path.sep)));
}

ipcMain.handle('load-folders', async () => {
  try {
    if (fs.existsSync(storePath)) {
      const data = loadJsonSafe(storePath, null);
      if (Array.isArray(data) && data.length) return data;
    }
  } catch (err) {
    // ignore
  }
  // Config missing or empty: rebuild from disk so models never look "deleted".
  try {
    const discovered = discoverModelFolders();
    if (discovered.length) {
      atomicWriteJson(storePath, discovered, true);
      return discovered;
    }
  } catch (err) {
    logger.warn('folder discovery failed: ' + err.message);
  }
  // default candidate folders
  const home = app.getPath('home');
  const defaults = [
    path.join(home, '.lmstudio', 'models'),
    path.join(home, 'AppData', 'Local', 'lmstudio', 'models'),
  ].filter((p) => fs.existsSync(p));
  return defaults;
});

ipcMain.handle('save-folders', async (event, folders) => {
  try {
    atomicWriteJson(storePath, folders, true);
    return true;
  } catch (err) {
    return false;
  }
});

// ---- Persist chat's explicitly-imported GGUF files ----
// Without this, importing a model from an arbitrary path only lives in memory
// and is lost on restart — which defeats the whole "import from anywhere" flow.
const importedModelsPath = path.join(app.getPath('userData'), 'imported-models.json');

ipcMain.handle('load-imported-models', async () => {
  try {
    if (fs.existsSync(importedModelsPath)) {
      const data = loadJsonSafe(importedModelsPath, null);
      if (Array.isArray(data)) {
        // Drop entries whose file no longer exists, so the dropdown stays honest.
        return data.filter((m) => m && m.path && fs.existsSync(m.path));
      }
    }
  } catch (err) { /* ignore */ }
  return [];
});

ipcMain.handle('save-imported-models', async (event, models) => {
  try {
    if (!Array.isArray(models)) return false;
    atomicWriteJson(importedModelsPath, models, true);
    return true;
  } catch (err) {
    return false;
  }
});

// ---- Work assistant: document context, chat sessions, Markdown export ----
// Everything stays on disk under userData. Nothing is uploaded anywhere.
const chatSessionsPath = path.join(app.getPath('userData'), 'chat-sessions.json');

// Document parsing lives in document.js so PDF / Word / Excel / PowerPoint /
// text files all go through one local pipeline. Nothing is uploaded.
const { parseDocument, TEXT_EXTS: DOC_TEXT_EXTS } = require('./document');
const CONTEXT_TEXT_EXTS = Array.from(DOC_TEXT_EXTS).concat(['pdf', 'docx', 'xlsx', 'xls', 'pptx']);
const MAX_CONTEXT_CHARS = 32000;

ipcMain.handle('pick-context-files', async () => {
  try {
    const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, {
      title: '选择要加入对话的文件（可多选）',
      properties: ['openFile', 'multiSelections'],
      filters: [
        { name: '文档 / 表格 / 代码', extensions: CONTEXT_TEXT_EXTS },
        { name: '所有文件', extensions: ['*'] },
      ],
    });
    if (canceled || !filePaths || !filePaths.length) return { ok: false, canceled: true };
    return {
      ok: true,
      files: filePaths.map((p) => ({ name: path.basename(p), path: p })),
    };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

// Every file is parsed independently: one bad file never blocks the batch.
// Reading is confirmed up front — the work assistant can call this with paths
// the model picked, so it must meet the same bar as read_file (default Cancel).
ipcMain.handle('read-context-files', async (event, filePaths) => {
  const paths = filePaths || [];
  if (!paths.length) return { ok: true, files: [] };
  const names = paths.slice(0, 8).map((p) => '· ' + path.basename(String(p)));
  if (paths.length > 8) names.push('…（共 ' + paths.length + ' 个文件）');
  const confirm = await dialog.showMessageBox(mainWindow, {
    type: 'question',
    buttons: ['确认读取', '取消'],
    defaultId: 1,
    cancelId: 1,
    title: 'ModelLodge · 读取文件确认',
    message: '将读取 ' + paths.length + ' 个文件加入对话上下文',
    detail: names.join('\n') + '\n\n内容只在本机解析；若开启联网搜索，请勿把文件内容写进搜索词。',
  });
  if (confirm.response !== 0) return { ok: false, canceled: true };
  const files = [];
  let budget = MAX_CONTEXT_CHARS;
  for (const p of paths) {
    const parsed = await parseDocument(p);
    if (!parsed.ok) {
      files.push({ name: path.basename(p), path: p, content: '', error: parsed.error });
      continue;
    }
    let content = parsed.text || '';
    let truncated = !!parsed.truncated;
    if (content.length > budget) {
      content = content.slice(0, budget);
      truncated = true;
    }
    budget -= content.length;
    files.push({ name: parsed.name, path: p, content, truncated, type: parsed.type });
    if (budget <= 0) break;
  }
  return { ok: true, files };
});

// ---- Local knowledge base (TF-IDF retrieval, no embeddings leave the app) ----
const knowledge = require('./knowledge');
const KB_USERDATA = app.getPath('userData');
ipcMain.handle('kb-stats', async () => {
  try { return knowledge.getStats(KB_USERDATA); } catch (e) { return { ok: false, error: e.message }; }
});
ipcMain.handle('kb-add-files', async () => {
  try {
    const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, {
      title: '添加文档到知识库（可多选）',
      properties: ['openFile', 'multiSelections'],
      filters: [
        { name: '文档 / 表格 / 代码', extensions: CONTEXT_TEXT_EXTS },
        { name: '所有文件', extensions: ['*'] },
      ],
    });
    if (canceled || !filePaths || !filePaths.length) return { ok: false, canceled: true };
    const added = [];
    const errors = [];
    for (const p of filePaths) {
      const parsed = await parseDocument(p);
      if (!parsed.ok) { errors.push(path.basename(p) + '：' + parsed.error); continue; }
      const r = knowledge.addDocument(KB_USERDATA, { name: parsed.name, text: parsed.text, source: p });
      if (r.ok) added.push({ name: parsed.name, chunks: r.chunks });
      else errors.push(path.basename(p) + '：' + r.error);
    }
    return { ok: true, added, errors, stats: knowledge.getStats(KB_USERDATA).stats };
  } catch (e) { return { ok: false, error: e.message }; }
});
ipcMain.handle('kb-remove', async (event, docId) => {
  try { return knowledge.removeDocument(KB_USERDATA, docId); } catch (e) { return { ok: false, error: e.message }; }
});
ipcMain.handle('kb-clear', async () => {
  try { return knowledge.clear(KB_USERDATA); } catch (e) { return { ok: false, error: e.message }; }
});
ipcMain.handle('kb-retrieve', async (event, question, topK) => {
  try { return knowledge.retrieve(KB_USERDATA, question, topK); } catch (e) { return { ok: false, error: e.message }; }
});
ipcMain.handle('kb-inspect', async (event, docId) => {
  try { return knowledge.inspectDocument(KB_USERDATA, docId); } catch (e) { return { ok: false, error: e.message }; }
});

ipcMain.handle('load-chat-sessions', async () => {
  try {
    if (fs.existsSync(chatSessionsPath)) {
      const data = loadJsonSafe(chatSessionsPath, null);
      if (data && Array.isArray(data.sessions)) {
        return { ok: true, sessions: data.sessions, activeId: data.activeId || null };
      }
    }
  } catch (err) { /* corrupt file: start fresh */ }
  return { ok: true, sessions: [], activeId: null };
});

ipcMain.handle('save-chat-sessions', async (event, payload) => {
  try {
    if (!payload || !Array.isArray(payload.sessions)) return false;
    const data = {
      activeId: payload.activeId || null,
      sessions: payload.sessions.slice(0, 100),
    };
    atomicWriteJson(chatSessionsPath, data);
    return true;
  } catch (err) {
    return false;
  }
});

// Synchronous flush on renderer unload. Debounced session/note writes (600ms /
// 700ms) used to be lost when the window closed inside that window: the timer
// died with the page. beforeunload has no time for async IPC, so the renderer
// hands us its pending state here and we write it synchronously.
ipcMain.on('flush-state', (event, payload) => {
  try {
    if (payload && payload.sessions && Array.isArray(payload.sessions.sessions)) {
      atomicWriteJson(chatSessionsPath, {
        activeId: payload.sessions.activeId || null,
        sessions: payload.sessions.sessions.slice(0, 100),
      });
    }
    if (payload && payload.workNote && payload.workNote.id) {
      const n = payload.workNote;
      const clean = {
        id: String(n.id),
        title: String(n.title || '未命名笔记').slice(0, 120),
        content: String(n.content || ''),
        updatedAt: Date.now(),
      };
      const i = workNotes.findIndex((x) => x.id === clean.id);
      if (i >= 0) workNotes[i] = { ...workNotes[i], ...clean };
      else workNotes.unshift(clean);
      atomicWriteJson(workNotesPath, workNotes, true);
    }
    // Unfinished download queue: same keep-mapping as save-downloads. The
    // renderer debounce kept getting reset by progress ticks and never fired
    // during an active download, so without a flush here the queue vanished
    // on every window close.
    if (payload && Array.isArray(payload.downloads)) {
      const keep = payload.downloads
        .filter((t) => t && ['pending', 'downloading', 'paused', 'error', 'stalled'].includes(t.status))
        .map((t) => ({
          id: t.id, name: t.name, status: t.status === 'downloading' ? 'paused' : t.status,
          loaded: t.loaded || 0, total: t.total || 0, task: t.task, error: t.error || '',
          savedAt: Date.now(),
        }));
      atomicWriteJson(downloadsPath, keep, true);
    }
    event.returnValue = true;
  } catch (err) {
    logger.warn('flush-state failed: ' + err.message);
    event.returnValue = false;
  }
});

// ---- Office export: Word / Excel / PDF / Markdown -------------------------
const officeExport = require('./export-office');

const EXPORT_FORMATS = {
  md: { title: '导出对话记录', name: 'Markdown', ext: 'md' },
  docx: { title: '导出为 Word 文档', name: 'Word 文档', ext: 'docx' },
  xlsx: { title: '导出为 Excel 表格', name: 'Excel 表格', ext: 'xlsx' },
  pdf: { title: '导出为 PDF', name: 'PDF 文档', ext: 'pdf' },
};

ipcMain.handle('export-chat-md', async (event, content, suggestedName, format) => {
  const fmt = EXPORT_FORMATS[format] || EXPORT_FORMATS.md;
  try {
    // Build the target path by swapping the extension on the suggested name.
    const base = String(suggestedName || 'ModelLodge-对话').replace(/\.[a-z0-9]+$/i, '');
    const { canceled, filePath } = await dialog.showSaveDialog(mainWindow, {
      title: fmt.title,
      defaultPath: base + '.' + fmt.ext,
      filters: [
        { name: fmt.name, extensions: [fmt.ext] },
        { name: 'Markdown', extensions: ['md'] },
      ],
    });
    if (canceled || !filePath) return { ok: false, canceled: true };
    const title = base;
    if (format === 'docx') {
      const r = officeExport.exportDocx(filePath, title, content);
      logger.info('[export] docx blocks=' + r.blocks);
    } else if (format === 'xlsx') {
      const r = officeExport.exportXlsx(filePath, title, content);
      logger.info('[export] xlsx tables=' + r.tables);
    } else if (format === 'pdf') {
      await officeExport.exportPdf(filePath, title, content);
      logger.info('[export] pdf done');
    } else {
      fs.writeFileSync(filePath, content || '', 'utf8');
    }
    return { ok: true, path: filePath };
  } catch (err) {
    logger.error('[export] failed: ' + err.message);
    return { ok: false, error: err.message };
  }
});

// ---- Curated software catalogue + controlled computer actions ----
const actions = require('./actions');
const { executeAction } = require('./actions');
const { listSoftware } = require('./software-catalog');

ipcMain.handle('software-list', async (event, query) => ({ ok: true, items: listSoftware(query) }));

ipcMain.handle('assistant-action', async (event, key, param, opts) => {
  try {
    // All actions — including download_software — go through executeAction,
    // which enforces native confirmation for writes, scripts and downloads.
    // Never special-case a download here: that would bypass the confirmation.
    const wrapped = {
      ...(opts || {}),
      onProgress: (progress) => {
        try { if (!event.sender.isDestroyed()) event.sender.send('download-progress', progress); } catch (_) {}
      },
      onDone: (data) => {
        try { if (!event.sender.isDestroyed()) event.sender.send('software-download-done', data); } catch (_) {}
      },
    };
    return await executeAction(key, param, mainWindow, wrapped);
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

// ---- Export models to CSV ----
ipcMain.handle('export-csv', async (event, rows) => {
  try {
    const result = await dialog.showSaveDialog(mainWindow, {
      title: '导出模型清单',
      defaultPath: path.join(app.getPath('documents'), 'ModelLodge-模型清单.csv'),
      filters: [
        { name: 'CSV 文件', extensions: ['csv'] },
        { name: '所有文件', extensions: ['*'] },
      ],
    });
    if (result.canceled || !result.filePath) return { ok: false, canceled: true };

    // UTF-8 BOM so Excel opens Chinese correctly
    const header = ['文件名', '大小(字节)', '格式化大小', '修改时间', '路径', '架构', '量化', '上下文长度', '参数量', '标签', '备注'];
    const esc = (v) => {
      const s = String(v == null ? '' : v);
      return '"' + s.replace(/"/g, '""') + '"';
    };
    const lines = [header.map(esc).join(',')];
    for (const r of rows) {
      lines.push([
        r.name, r.size, r.sizeText, r.dateText, r.path,
        r.architecture, r.quantization, r.contextLength, r.parameterCount,
        r.tags, r.note,
      ].map(esc).join(','));
    }
    fs.writeFileSync(result.filePath, '\ufeff' + lines.join('\r\n'), 'utf8');
    return { ok: true, path: result.filePath };
  } catch (err) {
    return { ok: false, error: err.message || String(err) };
  }
});

// ---- App info ----
ipcMain.handle('get-app-info', async () => ({
  version: APP_VERSION,
  electron: process.versions.electron,
  node: process.versions.node,
  chrome: process.versions.chrome,
  platform: process.platform,
}));

ipcMain.handle('open-external', async (event, url) => {
  if (!/^https?:\/\//.test(url)) return false;
  shell.openExternal(url);
  return true;
});

// ---- Model downloader (Hugging Face) ----
const downloader = require('./downloader');
const chat = require('./chat');
const engine = require('./engine');
const websearch = require('./websearch');
const searchBrain = require('./search-brain');
const answerMouth = require('./answer-mouth');
const { downloadFile, searchModels, getModelFiles, getModelDetail, getReadme, buildDownloadOptions, cancelDownload, pauseDownload, resumeDownload, setHfToken, setDownloadThreads, setProxy: setDownloaderProxy, testMirrorSpeed } = downloader;
// Apply proxy to both the downloader and web search in one place.
function setProxy(url) {
  setDownloaderProxy(url);
  try { websearch.setProxy(url); } catch (e) { /* ignore */ }
}

ipcMain.handle('hf-search', async (event, query, source, typeFilter) => {
  try {
    const models = await searchModels(query, source, 40, typeFilter || '');
    // Gated repos are never silently swapped for same-named ModelScope repos:
    // those are often unrelated community uploads. Surface the requirement.
    const gatedHint = source !== 'ms' && /(llama|gemma|mistral|nous-hermes)/i.test(query || '')
      ? '若目标是 Hugging Face 上的受限（gated）模型，需要在设置里保存 HF Token 并先在网页接受许可；软件不会自动改用魔搭同名仓库。'
      : '';
    return { ok: true, models, gatedHint };
  } catch (err) {
    logger.error('hf-search failed', err);
    return { ok: false, error: err.message || String(err) };
  }
});

// Model detail page: description, params, license, README.
ipcMain.handle('model-detail', async (event, repoId, source, revision) => {
  try {
    const detail = await getModelDetail(repoId, source, revision);
    return { ok: true, detail };
  } catch (err) {
    logger.error('model-detail failed', err);
    return { ok: false, error: err.message || String(err) };
  }
});

ipcMain.handle('model-readme', async (event, repoId, source, revision) => {
  try {
    const text = await getReadme(repoId, source, revision);
    return { ok: true, text };
  } catch (err) {
    return { ok: false, error: err.message || String(err) };
  }
});

// Download options for a repo: one entry per quantization (shards merged).
ipcMain.handle('model-options', async (event, repoId, source, revision) => {
  try {
    const files = await getModelFiles(repoId, source, revision);
    const { options, otherFiles } = buildDownloadOptions(files);
    return { ok: true, options, otherFiles, files };
  } catch (err) {
    logger.error('model-options failed', err);
    return { ok: false, error: err.message || String(err) };
  }
});

// One round trip for the model page: metadata + download options.
// README is deliberately NOT included here — the raw README endpoint is slow
// on CN mirrors and would block the quantization list the user actually wants.
ipcMain.handle('model-page', async (event, repoId, source, revision) => {
  const out = { ok: true, detail: null, options: [], otherFiles: [] };
  const jobs = [
    getModelDetail(repoId, source, revision).then((d) => { out.detail = d; }).catch((e) => { out.detailError = e.message; }),
    getModelFiles(repoId, source, revision)
      .then((files) => {
        const r = buildDownloadOptions(files);
        out.options = r.options;
        out.otherFiles = r.otherFiles;
      })
      .catch((e) => { out.optionsError = e.message; }),
  ];
  await Promise.all(jobs);
  return out;
});

ipcMain.handle('hf-files', async (event, repoId, source, revision) => {
  try {
    const files = await getModelFiles(repoId, source, revision);
    return { ok: true, files };
  } catch (err) {
    logger.error('hf-files failed', err);
    return { ok: false, error: err.message || String(err) };
  }
});

ipcMain.handle('download-start', async (event, task) => {
  // task: { id, repoId, file/files, destDir, sourceKey }
  if (!task.conflict) task.conflict = appSettings.conflict || 'skip';
  try {
    const result = await downloadFile(task, (progress) => {
      // Send to the window that started the download (not necessarily the main one).
      const target = event.sender;
      if (target && !target.isDestroyed()) {
        target.send('download-progress', progress);
      }
    });
    return result;
  } catch (err) {
    if (err.message === 'cancelled') return { ok: false, cancelled: true };
    logger.error('download failed', err);
    return { ok: false, error: err.message || String(err) };
  }
});

ipcMain.handle('download-cancel', async (event, id) => cancelDownload(id));
ipcMain.handle('download-pause', async (event, id) => pauseDownload(id));
ipcMain.handle('download-resume', async (event, id) => resumeDownload(id));

ipcMain.handle('pick-download-dir', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    properties: ['openDirectory'],
    title: '选择下载目录',
  });
  if (result.canceled || result.filePaths.length === 0) return null;
  return result.filePaths[0];
});

// ---- Direct URL download (universal: any model, any source) ----
ipcMain.handle('download-url', async (event, task) => {
  // task: { id, url, fileName, destDir }
  if (!task || !task.url) return { ok: false, error: '缺少下载地址' };
  let target;
  try { target = new URL(String(task.url)); } catch (_) { return { ok: false, error: '下载地址格式无效' }; }
  if (target.protocol !== 'http:' && target.protocol !== 'https:') return { ok: false, error: '下载仅支持 http / https' };
  // Resolve the host ONCE and pin the download to those validated IPs. The old
  // literal-only check let a rebinding domain resolve to LAN/metadata later,
  // and a 302 could redirect straight to 169.254.169.254.
  const resolved = await netGuard.resolveSafeHost(target.hostname);
  if (!resolved.ok) return { ok: false, error: resolved.error };
  task.lookup = netGuard.pinnedLookup(resolved.addresses);
  if (!task.conflict) task.conflict = appSettings.conflict || 'skip';
  try {
    const result = await downloadFile(task, (progress) => {
      const target = event.sender;
      if (target && !target.isDestroyed()) {
        target.send('download-progress', progress);
      }
    });
    return result;
  } catch (err) {
    if (err.message === 'cancelled') return { ok: false, cancelled: true };
    logger.error('download failed', err);
    return { ok: false, error: err.message || String(err) };
  }
});

// ---- GPU VRAM detection & model fit ----
const vram = require('./vram');
let gpuCache = null;

ipcMain.handle('get-gpus', async () => {
  if (!gpuCache) gpuCache = await vram.detectGPUs();
  return gpuCache;
});

ipcMain.handle('refresh-gpus', async () => {
  gpuCache = await vram.detectGPUs();
  return gpuCache;
});

ipcMain.handle('assess-fit', async (event, modelBytes) => {
  if (!gpuCache) gpuCache = await vram.detectGPUs();
  // pick the best GPU (NVIDIA first, biggest VRAM)
  const gpu = gpuCache && gpuCache[0];
  return vram.assessFit(modelBytes, gpu);
});

// ---- Supported GPU brands list (for UI legend) ----
ipcMain.handle('get-brands', async () => {
  const { BRANDS } = require('./brands');
  return BRANDS.map((b) => ({
    key: b.key, name: b.name, short: b.short, origin: b.origin,
  }));
});

// ---- Disk space check before download ----
ipcMain.handle('check-disk-space', async (event, dir, requiredBytes) => {
  try {
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const st = fs.statfsSync(dir);
    const free = st.bavail * st.bsize;
    return { ok: true, free, required: requiredBytes || 0, enough: !requiredBytes || free >= requiredBytes };
  } catch (err) {
    return { ok: false, error: err.message || String(err) };
  }
});

// ---- SHA256 checksum of a local file (streamed, no memory blowup) ----
ipcMain.handle('file-sha256', async (event, filePath) => {
  try {
    if (!fs.existsSync(filePath)) return { ok: false, error: 'file not found' };
    const crypto = require('crypto');
    const hash = crypto.createHash('sha256');
    const total = fs.statSync(filePath).size;
    const stream = fs.createReadStream(filePath);
    const started = Date.now();
    let done = 0;
    let lastSent = 0;
    for await (const chunk of stream) {
      hash.update(chunk);
      done += chunk.length;
      // Throttle events to ~100ms; big GGUFs can be tens of GB.
      if (Date.now() - lastSent > 100 && mainWindow) {
        lastSent = Date.now();
        const pct = total ? done / total : 0;
        const eta = pct > 0 ? Math.round((Date.now() - started) * (1 - pct) / pct / 1000) : -1;
        emitFileProgress({ kind: 'sha256', name: path.basename(filePath), pct, done, total, eta });
      }
    }
    emitFileProgress({ kind: 'sha256', name: path.basename(filePath), pct: 1, done: total, total, eta: 0 });
    return { ok: true, sha256: hash.digest('hex') };
  } catch (err) {
    return { ok: false, error: err.message || String(err) };
  }
});

// ---- Local model inventory (disk browser / recoverable cleanup) ----
function currentModelFolders() {
  try {
    if (fs.existsSync(storePath)) {
      const data = loadJsonSafe(storePath, null);
      if (Array.isArray(data) && data.length) return data;
    }
  } catch (_) {}
  try { return discoverModelFolders(); } catch (_) { return []; }
}
ipcMain.handle('inventory-build', async (event, candidates, gpus) => {
  try { return modelInventory.buildInventory(candidates, gpus, currentModelFolders()); }
  catch (e) { return { ok: false, error: e.message || String(e) }; }
});
ipcMain.handle('inventory-trash', async (event, filePath) => {
  try { return await modelInventory.trashModel(filePath, currentModelFolders(), shell); }
  catch (e) { return { ok: false, error: e.message || String(e) }; }
});

// ---- Share one model file across runners (hardlink / symlink) ----
const modelLinksPath = path.join(app.getPath('userData'), 'model-links.json');
ipcMain.handle('model-link-create', async (event, src, destDir) => {
  try { return modelLinks.linkModel(src, destDir, currentModelFolders(), modelLinksPath); }
  catch (e) { return { ok: false, error: e.message || String(e) }; }
});
ipcMain.handle('model-link-undo', async (event, linkPath) => {
  try { return modelLinks.unlinkModel(linkPath, modelLinksPath); }
  catch (e) { return { ok: false, error: e.message || String(e) }; }
});
ipcMain.handle('model-link-list', async () => {
  try { return { ok: true, links: modelLinks.listLinks(modelLinksPath) }; }
  catch (e) { return { ok: false, error: e.message || String(e) }; }
});
ipcMain.handle('model-link-runners', async () => {
  try { return { ok: true, dirs: modelLinks.detectRunnerDirs() }; }
  catch (e) { return { ok: false, error: e.message || String(e) }; }
});
ipcMain.handle('model-link-pick-dir', async () => {
  try {
    const result = await dialog.showOpenDialog(mainWindow, {
      properties: ['openDirectory'], title: '选择运行器的模型目录',
      defaultPath: path.join(app.getPath('home'), '.lmstudio', 'models'),
    });
    return result.canceled || !result.filePaths.length ? null : result.filePaths[0];
  } catch (e) { return null; }
});

// ---- Scan depth setting ----
const settingsPath = path.join(app.getPath('userData'), 'settings.json');
let appSettings = {};
try {
  appSettings = loadJsonSafe(settingsPath, {});
} catch (e) { appSettings = {}; }
// Older builds wrote the API token in plaintext here; capture it before the
// settings object is rebuilt below, then migrate it into DPAPI-protected storage.
// Skills are authored in the renderer (localStorage is their source of truth),
// but the API server lives in the main process. The renderer pushes a sanitized
// copy here on every save so /v1/models and skill:* routing stay in sync.
const apiSkillsPath = path.join(app.getPath('userData'), 'api-skills.json');
function loadApiSkills() {
  try {
    const data = loadJsonSafe(apiSkillsPath, []);
    if (!Array.isArray(data)) return [];
    return data.filter((s) => s && typeof s === 'object' && typeof s.name === 'string' && typeof s.prompt === 'string')
      .slice(0, 100)
      .map((s) => ({ name: String(s.name).slice(0, 40), desc: String(s.desc || '').slice(0, 120), prompt: String(s.prompt).slice(0, 20000) }));
  } catch (_) { return []; }
}
function saveApiSkills(list) {
  try {
    const clean = Array.isArray(list)
      ? list.filter((s) => s && typeof s.name === 'string' && typeof s.prompt === 'string')
        .slice(0, 100)
        .map((s) => ({ name: String(s.name).slice(0, 40), desc: String(s.desc || '').slice(0, 120), prompt: String(s.prompt).slice(0, 20000) }))
      : [];
    atomicWriteJson(apiSkillsPath, clean, true);
    apiServer.setSkills(clean);
    return clean.length;
  } catch (e) { logger.error('saveApiSkills failed', e); return -1; }
}

const legacyApiToken = (appSettings.apiServer && appSettings.apiServer.token) || '';
if (appSettings.scanDepth && appSettings.scanDepth >= 1 && appSettings.scanDepth <= 20) {
  scanDepth = appSettings.scanDepth;
}
if (typeof appSettings.scanExcludes === 'string' && appSettings.scanExcludes.trim()) {
  scanExcludes = DEFAULT_SCAN_EXCLUDES.concat(
    appSettings.scanExcludes.split(/[,，\n]/).map((s) => s.trim()).filter(Boolean)
  );
}
// Apply the persisted segmented-download thread count at startup.
setDownloadThreads(appSettings.downloadThreads || 8);

ipcMain.handle('load-settings', async () => ({
  scanDepth,
  scanExcludes: scanExcludes.join(', '),
  backendPreference: appSettings.backendPreference || 'auto',
  proxy: appSettings.proxy || '', conflict: appSettings.conflict || 'skip',
  concurrent: appSettings.concurrent || 2, theme: appSettings.theme || 'light',
  downloadThreads: appSettings.downloadThreads || 8,
  lang: appSettings.lang || 'zh',
  cols: appSettings.cols || null,
  autoCrashIssue: appSettings.autoCrashIssue !== false,
  apiServer: {
    enabled: !!(appSettings.apiServer && appSettings.apiServer.enabled),
    lan: !!(appSettings.apiServer && appSettings.apiServer.lan),
    port: (appSettings.apiServer && appSettings.apiServer.port) || 1234,
  },
  scheduler: scheduler.normalizeSettings(appSettings.scheduler),
  engineTuning: Object.assign(
    { kvCacheType: 'auto', draftModel: '', parallel: 1, flashAttn: false, threads: 0, mmproj: '' },
    appSettings.engineTuning || {}
  ),
  providers: Array.isArray(appSettings.providers) ? appSettings.providers : [],
  activeProvider: appSettings.activeProvider || '',
  router: {
    enabled: !!(appSettings.router && appSettings.router.enabled),
    fast: (appSettings.router && appSettings.router.fast) || '__engine__',
    strong: (appSettings.router && appSettings.router.strong) || '__engine__',
    threshold: (appSettings.router && appSettings.router.threshold) || 3,
  },
  onboardingDone: !!appSettings.onboardingDone,
  // CRITICAL: these must survive restarts. Missing/undefined => GPU ON,
  // thinking OFF, so a fresh or lost config always uses the fast path.
  gpuEnabled: appSettings.gpuEnabled !== false,
  thinkingEnabled: appSettings.thinkingEnabled === true,
  // 2026-12-14: factual/time-sensitive questions must be searched, not refused
  // because the user forgot to flip the web toggle. Opt-out available.
  autoWebForFacts: appSettings.autoWebForFacts !== false,
}));

ipcMain.handle('save-settings', async (event, settings) => {
  try {
    if (!settings) return false;
    if (settings.scanDepth >= 1 && settings.scanDepth <= 20) {
      scanDepth = settings.scanDepth;
      appSettings.scanDepth = scanDepth;
    }
    if (typeof settings.scanExcludes === 'string') {
      const extra = settings.scanExcludes.split(/[,，\n]/).map((s) => s.trim()).filter(Boolean);
      scanExcludes = DEFAULT_SCAN_EXCLUDES.concat(extra);
      appSettings.scanExcludes = settings.scanExcludes;
    }
    if (['auto', 'cuda', 'vulkan', 'cpu'].includes(settings.backendPreference)) {
      appSettings.backendPreference = settings.backendPreference;
    }
    if (typeof settings.autoCrashIssue === 'boolean') {
      appSettings.autoCrashIssue = settings.autoCrashIssue;
    }
    if (typeof settings.autoWebForFacts === 'boolean') {
      appSettings.autoWebForFacts = settings.autoWebForFacts;
    }
    if (typeof settings.proxy === 'string') {
      appSettings.proxy = settings.proxy.trim();
      setProxy(appSettings.proxy);
    }
    if (['skip', 'overwrite', 'rename'].includes(settings.conflict)) {
      appSettings.conflict = settings.conflict;
    }
    if (settings.concurrent >= 1 && settings.concurrent <= 8) {
      appSettings.concurrent = settings.concurrent;
    }
    if (settings.downloadThreads >= 1 && settings.downloadThreads <= 16) {
      appSettings.downloadThreads = Math.floor(settings.downloadThreads);
      setDownloadThreads(appSettings.downloadThreads);
    }
    if (['light', 'dark', 'system'].includes(settings.theme)) {
      appSettings.theme = settings.theme;
    }
    if (['zh', 'en', 'ja'].includes(settings.lang)) appSettings.lang = settings.lang;
    if (settings.cols && typeof settings.cols === 'object') appSettings.cols = settings.cols;
    // Advanced engine tuning — validated, never passed through blindly.
    if (settings.engineTuning && typeof settings.engineTuning === 'object') {
      const t = settings.engineTuning;
      const cur = appSettings.engineTuning || {};
      if (['auto', 'f16', 'q8_0', 'q4_0', 'f32'].includes(t.kvCacheType)) cur.kvCacheType = t.kvCacheType;
      if (typeof t.draftModel === 'string') cur.draftModel = t.draftModel;
      if (typeof t.mmproj === 'string') cur.mmproj = t.mmproj;
      if (t.parallel >= 1 && t.parallel <= 16) cur.parallel = Math.floor(t.parallel);
      if (typeof t.flashAttn === 'boolean') cur.flashAttn = t.flashAttn;
      if (t.threads >= 0 && t.threads <= 64) cur.threads = Math.floor(t.threads);
      appSettings.engineTuning = cur;
    }
    // Cloud provider endpoints (keys are NEVER stored here — see secrets.json).
    if (Array.isArray(settings.providers)) {
      appSettings.providers = settings.providers
        .filter((p) => p && typeof p === 'object' && typeof p.baseUrl === 'string' && p.baseUrl.trim())
        .map((p) => ({
          id: String(p.id || Date.now()),
          name: String(p.name || '自定义').slice(0, 60),
          baseUrl: p.baseUrl.trim(),
          model: String(p.model || '').slice(0, 120),
          keyRef: String(p.keyRef || '').slice(0, 80),
        }));
    }
    // Refresh the API server's view of providers so routing targets resolve live.
    if (apiServer.setProviderList) {
      apiServer.setProviderList(() => (appSettings.providers || []).map((p) => ({
        id: String(p.id), name: String(p.name || p.id), model: String(p.model || 'local'),
      })));
    }
    if (typeof settings.activeProvider === 'string') appSettings.activeProvider = settings.activeProvider;
    // Intelligent routing config — validated, applied live to the API server.
    if (settings.router && typeof settings.router === 'object') {
      const modelRouter = require('./model-router');
      const norm = modelRouter.normalizeRouter(settings.router);
      const validIds = new Set((appSettings.providers || []).map((p) => String(p.id)));
      if (norm.fast !== modelRouter.ENGINE_TARGET && !validIds.has(norm.fast)) norm.fast = modelRouter.ENGINE_TARGET;
      if (norm.strong !== modelRouter.ENGINE_TARGET && !validIds.has(norm.strong)) norm.strong = modelRouter.ENGINE_TARGET;
      if (norm.fallback !== modelRouter.ENGINE_TARGET && !validIds.has(norm.fallback)) norm.fallback = modelRouter.ENGINE_TARGET;
      appSettings.router = norm;
      apiServer.setRouterConfig(norm);
    }
    // Scheduler settings are a nested whitelist: booleans only, never passed
    // through blindly. applySettings also updates the live timer immediately.
    if (settings.scheduler && typeof settings.scheduler === 'object') {
      const sched = scheduler.normalizeSettings(Object.assign({}, appSettings.scheduler, settings.scheduler));
      appSettings.scheduler = sched;
      scheduler.applySettings(sched);
    }
    if (typeof settings.onboardingDone === 'boolean') appSettings.onboardingDone = settings.onboardingDone;
    if (typeof settings.gpuEnabled === 'boolean') appSettings.gpuEnabled = settings.gpuEnabled;
    if (typeof settings.thinkingEnabled === 'boolean') appSettings.thinkingEnabled = settings.thinkingEnabled;
    atomicWriteJson(settingsPath, appSettings, true);
    return true;
  } catch (e) {
    logger.error('save-settings failed', e);
    return false;
  }
});

// mirror speed test
ipcMain.handle('test-mirror-speed', async (event, sourceKey) => {
  try { return await testMirrorSpeed(sourceKey); }
  catch (e) { return { source: sourceKey, ms: -1, ok: false }; }
});

// ---- Third-party license notices ----
ipcMain.handle('get-licenses', async () => {
  const candidates = [
    path.join(__dirname, 'THIRD_PARTY_NOTICES.md'),
    path.join(process.resourcesPath || '', 'THIRD_PARTY_NOTICES.md'),
    path.join(app.getAppPath(), 'THIRD_PARTY_NOTICES.md'),
  ];
  for (const p of candidates) {
    try {
      if (fs.existsSync(p)) {
        return { ok: true, text: fs.readFileSync(p, 'utf8'), path: p };
      }
    } catch (e) { /* try next */ }
  }
  return { ok: false, error: 'license file not found' };
});

ipcMain.handle('open-license-file', async (event, name) => {
  // open bundled license files in default app (Notepad / browser).
  // Renderer input is a file NAME, never a path — no .. traversal.
  const safe = path.basename(String(name || ''));
  if (!/^[\w.\-]+$/.test(safe) || safe.includes('..')) return false;
  const candidates = [
    path.join(process.resourcesPath || '', safe),
    path.join(path.dirname(process.execPath), safe),
    path.join(__dirname, safe),
  ];
  for (const p of candidates) {
    try {
      if (fs.existsSync(p)) {
        shell.openPath(p);
        return true;
      }
    } catch (e) { /* try next */ }
  }
  return false;
});

// ---- Renderer log forwarding (local file only) ----
ipcMain.on('renderer-log', (event, level, message) => {
  const fn = level === 'error' || level === 'crash' ? logger.error : logger.info;
  fn('[renderer] ' + String(message));
});

ipcMain.handle('get-log-dir', async () => logger.getLogDir());

// ---- User guide ----
ipcMain.handle('get-guide', async () => {
  const candidates = [
    path.join(__dirname, 'GUIDE.md'),
    path.join(process.resourcesPath || '', 'GUIDE.md'),
    path.join(app.getAppPath(), 'GUIDE.md'),
  ];
  for (const p of candidates) {
    try {
      if (fs.existsSync(p)) return { ok: true, text: fs.readFileSync(p, 'utf8') };
    } catch (e) { /* try next */ }
  }
  return { ok: false, error: 'guide file not found' };
});

// ---- Encrypted credential storage (Electron safeStorage = Windows DPAPI) ----
const { safeStorage } = require('electron');
const secretsPath = path.join(app.getPath('userData'), 'secrets.json');
let secrets = {};
try {
  secrets = loadJsonSafe(secretsPath, {});
} catch (e) { secrets = {}; }

function readSecret(key) {
  const v = secrets[key];
  if (!v) return '';
  if (safeStorage.isEncryptionAvailable()) {
    try { return safeStorage.decryptString(Buffer.from(v, 'base64')); }
    catch (_) { return ''; }
  }
  return v; // fallback: plain (rare on Windows); still local-only
}
function writeSecret(key, value) {
  if (value && value.trim()) {
    secrets[key] = safeStorage.isEncryptionAvailable()
      ? safeStorage.encryptString(value.trim()).toString('base64')
      : value.trim();
  } else {
    delete secrets[key];
  }
  atomicWriteJson(secretsPath, secrets, true);
  syncCrashRedaction();
}

ipcMain.handle('set-secret', async (event, key, value) => {
  try {
    writeSecret(key, value);
    syncHfToken();
    return true;
  } catch (err) {
    logger.error('set-secret failed', err);
    return false;
  }
});

ipcMain.handle('get-secret', async (event, key) => {
  try {
    // Whitelist only what the UI actually needs. Never hand the API gateway
    // token (or any arbitrary stored secret) to the renderer — a single XSS
    // or injected script must not be able to dump every credential.
    if (key === 'hfToken') return readSecret(key);
    if (typeof key === 'string' && key.startsWith('provider:')) {
      const id = key.slice('provider:'.length);
      if ((appSettings.providers || []).some((p) => String(p.id) === id)) return readSecret(key);
    }
    return '';
  } catch (err) { return ''; }
});

ipcMain.handle('has-secret', async (event, key) => {
  // Same whitelist as get-secret so a renderer cannot probe for the existence
  // of credentials it is not allowed to read (e.g. the API gateway token).
  if (key === 'hfToken') return !!secrets[key];
  if (typeof key === 'string' && key.startsWith('provider:')) {
    const id = key.slice('provider:'.length);
    if ((appSettings.providers || []).some((p) => String(p.id) === id)) return !!secrets[key];
  }
  return false;
});

// One-time migration: older builds kept the API token in plaintext settings.json.
try {
  if (legacyApiToken && !readSecret('apiToken')) {
    writeSecret('apiToken', legacyApiToken);
    atomicWriteJson(settingsPath, appSettings, true);
    logger.info('[migration] API token moved into encrypted secrets.json');
  }
} catch (e) { logger.error('api token migration failed', e); }

// One-time migration: older builds shipped dark as the default and wrote it
// into settings.json. New default is light, so flip the old auto-written dark
// value once — but never override a deliberate choice made AFTER this marker
// exists (users who still prefer dark keep it on every launch).
try {
  if (!appSettings.themeMigratedToLight) {
    if (appSettings.theme === 'dark' || !appSettings.theme) {
      appSettings.theme = 'light';
      atomicWriteJson(settingsPath, appSettings, true);
      logger.info('[migration] theme default migrated dark -> light');
    }
    appSettings.themeMigratedToLight = true;
    atomicWriteJson(settingsPath, appSettings, true);
  }
} catch (e) { logger.error('theme migration failed', e); }

// Sync HF token into the downloader on startup and whenever it changes.
function syncCrashRedaction() {
  try { crashReport.setSecretValues(Object.keys(secrets).map(readSecret)); } catch (_) {}
}

function syncHfToken() {
  try { setHfToken(readSecret('hfToken')); } catch (e) { setHfToken(''); }
}
syncHfToken();
syncCrashRedaction();

// ---- Startup config backup: one snapshot per day, keep the last 30 ----
// Recovery scanning is a fallback; a real backup prevents the loss in the
// first place (e.g. an uninstaller deleting userData).
function backupConfigFiles() {
  try {
    const dir = path.join(app.getPath('userData'), 'backup');
    fs.mkdirSync(dir, { recursive: true });
    const day = new Date().toISOString().slice(0, 10);
    for (const p of [settingsPath, secretsPath]) {
      try {
        if (fs.existsSync(p)) fs.copyFileSync(p, path.join(dir, path.basename(p) + '.' + day + '.bak'));
      } catch (_) {}
    }
    for (const name of [path.basename(settingsPath), path.basename(secretsPath)]) {
      try {
        const files = fs.readdirSync(dir)
          .filter((f) => f.startsWith(name + '.') && f.endsWith('.bak'))
          .sort();
        while (files.length > 30) {
          try { fs.unlinkSync(path.join(dir, files.shift())); } catch (_) { break; }
        }
      } catch (_) {}
    }
  } catch (e) { logger.error('config backup failed', e); }
}
backupConfigFiles();
// Apply saved proxy on startup
try { setProxy(appSettings.proxy || ''); } catch (e) { /* ignore */ }

// ---- Download task persistence (survive restart) ----
const downloadsPath = path.join(app.getPath('userData'), 'downloads.json');
ipcMain.handle('save-downloads', async (event, tasks) => {
  try {
    // Only keep non-terminal tasks; strip runtime-only fields.
    const keep = (tasks || []).filter(t => ['pending', 'downloading', 'paused', 'error', 'stalled'].includes(t.status))
      .map(t => ({
        id: t.id, name: t.name, status: t.status === 'downloading' ? 'paused' : t.status,
        loaded: t.loaded || 0, total: t.total || 0, task: t.task, error: t.error || '',
        savedAt: Date.now(),
      }));
    atomicWriteJson(downloadsPath, keep, true);
    return true;
  } catch (e) { logger.error('save-downloads failed', e); return false; }
});

ipcMain.handle('load-downloads', async () => {
  try {
    const arr = loadJsonSafe(downloadsPath, []);
    // Drop tasks older than 30 days (stale records)
    const cutoff = Date.now() - 30 * 24 * 3600 * 1000;
    return arr.filter(t => !t.savedAt || t.savedAt > cutoff);
  } catch (e) { return []; }
});

// ---- Safetensors shard integrity precheck ----
// Given a model file path, look for a sibling *.index.json and verify all shards exist.
ipcMain.handle('check-shards', async (event, filePath) => {
  try {
    const dir = path.dirname(filePath);
    const name = path.basename(filePath);
    // find shard pattern: model-00001-of-00004.safetensors
    const m = name.match(/^(.*?)(\d+)-of-(\d+)\.safetensors$/i);
    if (!m) return { applicable: false };
    const total = parseInt(m[3], 10);
    const prefix = m[1];
    const files = fs.readdirSync(dir);
    const shards = files.filter(f => f.startsWith(prefix) && /\.safetensors$/i.test(f));
    const missing = [];
    for (let i = 1; i <= total; i++) {
      const expected = prefix + String(i).padStart(5, '0') + '-of-' + String(total).padStart(5, '0') + '.safetensors';
      if (!files.includes(expected)) missing.push(expected);
    }
    // look for index json
    const indexFiles = files.filter(f => f.endsWith('.index.json') || f === 'model.safetensors.index.json');
    return {
      applicable: true,
      total,
      found: shards.length,
      missing,
      hasIndex: indexFiles.length > 0,
      ok: missing.length === 0,
    };
  } catch (e) {
    return { applicable: false, error: e.message };
  }
});

// ---- Drag & drop model files/folders into the app ----
// Resolve dropped paths to their containing folders; renderer merges with its folder list.
ipcMain.handle('import-dropped-paths', async (event, paths, currentFolders) => {
  try {
    const folders = Array.isArray(currentFolders) ? [...currentFolders] : [];
    const addedDirs = [];
    for (const p of (paths || [])) {
      try {
        const st = fs.statSync(p);
        const dir = st.isDirectory() ? p : path.dirname(p);
        if (!folders.includes(dir)) { folders.push(dir); addedDirs.push(dir); }
      } catch (e) { /* skip invalid paths */ }
    }
    if (addedDirs.length) atomicWriteJson(storePath, folders, true);
    return { ok: true, added: addedDirs.length, folders };
  } catch (e) { return { ok: false, error: e.message }; }
});

// ---- Desktop notification on download completion ----
ipcMain.on('notify-download-done', (event, name) => {
  try {
    if (!Notification.isSupported()) return;
    const n = new Notification({ title: 'ModelLodge - 下载完成', body: name, icon: path.join(__dirname, 'icon.png') });
    n.on('click', () => { if (mainWindow) { mainWindow.show(); mainWindow.focus(); } });
    n.show();
  } catch (e) { /* notifications are best-effort */ }
});

// ---- File management: rename / move model file (batch-friendly IPC) ----
// These IPC handlers are reachable from the renderer. Until now they accepted
// ANY path (a compromised renderer could rename C:\Windows\... or move a
// private desktop file). Mirror the same rules actions.js enforces for
// model-proposed moves: source must be a regular file inside a configured
// model folder, and the destination must not be a system directory.
function loadConfiguredFolders() {
  try {
    const data = JSON.parse(fs.readFileSync(storePath, 'utf8'));
    return Array.isArray(data) ? data.filter((x) => typeof x === 'string') : [];
  } catch (_) { return []; }
}
function isProtectedPath(p) {
  const n = path.resolve(String(p || '')).toLowerCase().replace(/\\/g, '/');
  const sysRoot = path.parse(process.env.SystemRoot || 'C:\\Windows').root.toLowerCase().replace(/\\/g, '/');
  const bad = [
    sysRoot, sysRoot + 'windows', sysRoot + 'program files',
    sysRoot + 'program files (x86)', sysRoot + 'programdata',
  ];
  if (bad.some((b) => n === b || n.startsWith(b + '/'))) return true;
  // Profile internals (AppData, Default, Public) stay protected, but the rest
  // of the user tree (Desktop / Downloads / custom model folders) must remain
  // operable — a blanket "users" rule made rename/move unusable for every
  // model stored under C:\Users.
  const usersRoot = sysRoot + 'users/';
  if (n.startsWith(usersRoot)) {
    const rest = n.slice(usersRoot.length);
    if (/^[^/]+\/appdata(\/|$)/.test(rest)) return true;
    if (/^(public|default|default user|all users)(\/|$)/.test(rest)) return true;
  }
  return false;
}
function isModelFileInsideFolders(p, folders) {
  const abs = path.resolve(String(p || ''));
  const prefixes = (Array.isArray(folders) ? folders : [])
    .filter((x) => typeof x === 'string' && x.length > 2)
    .map((x) => path.resolve(x).toLowerCase().replace(/\\/g, '/') + '/');
  const n = abs.toLowerCase().replace(/\\/g, '/');
  return prefixes.some((pre) => n.startsWith(pre));
}

ipcMain.handle('rename-model-file', async (event, oldPath, newName) => {
  try {
    const folders = loadConfiguredFolders();
    const abs = path.resolve(String(oldPath || ''));
    if (isProtectedPath(abs)) return { ok: false, error: '禁止操作系统目录' };
    if (!isModelFileInsideFolders(abs, folders)) return { ok: false, error: '只能重命名模型目录中的文件' };
    let st;
    try { st = fs.lstatSync(abs); } catch (_) { return { ok: false, error: '源文件不存在' }; }
    if (!st.isFile() || st.isSymbolicLink()) return { ok: false, error: '只能重命名普通模型文件' };
    const dir = path.dirname(abs);
    const safe = String(newName).replace(/[<>:"|?*\\/]/g, '_').trim();
    if (!safe) return { ok: false, error: 'invalid name' };
    const newPath = path.join(dir, safe);
    if (isProtectedPath(newPath)) return { ok: false, error: '禁止操作系统目录' };
    if (fs.existsSync(newPath)) return { ok: false, error: '目标文件已存在' };
    fs.renameSync(abs, newPath);
    return { ok: true, path: newPath };
  } catch (e) { return { ok: false, error: e.message }; }
});

ipcMain.handle('move-model-files', async (event, filePaths, targetDir) => {
  try {
    const folders = loadConfiguredFolders();
    const destDir = path.resolve(String(targetDir || ''));
    if (isProtectedPath(destDir)) return { ok: false, error: '禁止移动到系统目录' };
    if (!fs.existsSync(destDir)) fs.mkdirSync(destDir, { recursive: true });
    const moved = [];
    const errors = [];
    for (let idx = 0; idx < filePaths.length; idx++) {
      const src = path.resolve(String(filePaths[idx] || ''));
      const name = path.basename(src);
      const dest = path.join(destDir, name);
      try {
        if (isProtectedPath(src)) { errors.push(name + ': 禁止操作系统目录'); continue; }
        if (!isModelFileInsideFolders(src, folders)) { errors.push(name + ': 只能移动模型目录中的文件'); continue; }
        let st;
        try { st = fs.lstatSync(src); } catch (_) { errors.push(name + ': 源文件不存在'); continue; }
        if (!st.isFile() || st.isSymbolicLink()) { errors.push(name + ': 只能移动普通模型文件'); continue; }
        if (fs.existsSync(dest)) { errors.push(name + ': target exists'); continue; }
        try {
          fs.renameSync(src, dest); // same volume: instant
        } catch (e) {
          // Cross-volume: stream into a .part first. Writing directly to dest
          // left a truncated file on failure, and the next retry was blocked
          // forever by the "target exists" check above.
          const total = fs.statSync(src).size;
          const tmp = dest + '.mlmove-part';
          const read = fs.createReadStream(src);
          const write = fs.createWriteStream(tmp);
          try {
            const started = Date.now();
            let done = 0;
            let lastSent = 0;
            for await (const chunk of read) {
              if (!write.write(chunk)) await new Promise((r, rej) => { write.once('drain', r); write.once('error', rej); });
              done += chunk.length;
              if (Date.now() - lastSent > 120 && mainWindow) {
                lastSent = Date.now();
                const pct = total ? done / total : 0;
                const eta = pct > 0 ? Math.round((Date.now() - started) * (1 - pct) / pct / 1000) : -1;
                emitFileProgress({ kind: 'move', name: name + ' (' + (idx + 1) + '/' + filePaths.length + ')', pct, done, total, eta });
              }
            }
            await new Promise((resolve, reject) => { write.end(resolve); write.once('error', reject); });
            // Verify before the source is dropped: size first, then a tail
            // hash so a silently corrupted copy (same size, wrong bytes)
            // cannot lose the original.
            const ds = fs.statSync(tmp);
            if (ds.size !== total) throw new Error('复制校验失败：大小不一致');
            const tailHash = (fp) => {
              const st = fs.statSync(fp);
              const len = Math.min(st.size, 1024 * 1024);
              const fd = fs.openSync(fp, 'r');
              try {
                const buf = Buffer.allocUnsafe(len);
                fs.readSync(fd, buf, 0, len, st.size - len);
                return require('crypto').createHash('sha256').update(buf).digest('hex');
              } finally { fs.closeSync(fd); }
            };
            if (tailHash(src) !== tailHash(tmp)) throw new Error('复制校验失败：内容不一致');
            fs.renameSync(tmp, dest); // atomic: dest appears only when complete
            fs.unlinkSync(src);
          } catch (copyErr) {
            // Destroy both handles BEFORE unlinking: an open write handle made
            // the unlink fail on Windows and left a stale .mlmove-part behind.
            try { read.destroy(); } catch (_) {}
            try { write.destroy(); } catch (_) {}
            try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch (_) {}
            throw copyErr;
          }
        }
        emitFileProgress({ kind: 'move', name, pct: 1, done: 1, total: 1, eta: 0 });
        moved.push(dest);
      } catch (e) {
        errors.push(name + ': ' + e.message);
      }
    }
    return { ok: true, moved, errors };
  } catch (e) { return { ok: false, error: e.message }; }
});

// ---- Runtime detection & one-click model launch ----
const { spawn, spawnSync } = require('child_process');

function findExecutable(name, extraDirs) {
  // PATH lookup
  const pathVar = process.env.PATH || '';
  const exts = process.platform === 'win32' ? (process.env.PATHEXT || '.EXE;.CMD;.BAT').split(';') : [''];
  const dirs = pathVar.split(path.delimiter).concat(extraDirs || []);
  for (const dir of dirs) {
    if (!dir) continue;
    for (const ext of exts) {
      const p = path.join(dir, name + ext);
      try { if (fs.existsSync(p) && fs.statSync(p).isFile()) return p; } catch (_) {}
    }
  }
  return null;
}

ipcMain.handle('detect-runtimes', async () => {
  const home = app.getPath('home');
  const local = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  const out = [];
  // Ollama — distinguish "installed" from "service running".
  const ollama = findExecutable('ollama', [
    path.join(local, 'Programs', 'Ollama'),
    path.join(home, '.ollama', 'bin'),
    'C:\\Program Files\\Ollama',
  ]);
  let ollamaRunning = false;
  try {
    const bl = await chat.detectBackends();
    const ob = bl.find((b) => b.key === 'ollama');
    ollamaRunning = !!(ob && ob.online);
  } catch (e) { /* ignore */ }
  out.push({
    key: 'ollama', name: 'Ollama', exe: ollama || '', found: !!ollama,
    running: ollamaRunning, hint: 'https://ollama.com/download',
  });
  // llama.cpp — the bundled engine counts as found.
  // detectEngines() is async; without await its Promise had no `.bundled`,
  // so the built-in engine was always shown as "未安装" here.
  const eng = await engine.detectEngines();
  const llamaServer = eng.bundled
    ? path.join(eng.bundled, 'llama-server.exe')
    : findExecutable('llama-server', [
      path.join(home, 'llama.cpp', 'build', 'bin', 'Release'),
      path.join(local, 'Programs', 'llama.cpp'),
    ]);
  out.push({
    key: 'llamacpp', name: 'llama.cpp', exe: llamaServer || '', found: !!llamaServer,
    running: engine.engineStatus().running, bundled: !!eng.bundled, vulkan: eng.vulkan,
    hint: 'https://github.com/ggml-org/llama.cpp',
  });
  // LM Studio — may live in a custom directory; chat.findLmStudio() checks
  // the standard paths plus the registry.
  const lm = chat.findLmStudio();
  out.push({ key: 'lmstudio', name: 'LM Studio', exe: lm || '', found: !!lm, hint: 'https://lmstudio.ai/download' });
  return out;
});

ipcMain.handle('launch-model', async (event, runtime, modelPath, opts) => {
  try {
    if (!fs.existsSync(modelPath)) return { ok: false, error: '模型文件不存在' };
    let exe, args = [], cwd;
    const home = app.getPath('home');
    const local = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
    if (runtime === 'llamacpp') {
      exe = findExecutable('llama-server', [
        path.join(home, 'llama.cpp', 'build', 'bin', 'Release'),
        path.join(local, 'Programs', 'llama.cpp'),
      ]);
      if (!exe) return { ok: false, error: '未找到 llama-server' };
      args = ['-m', modelPath, '--ctx-size', String((opts && opts.ctx) || 4096), '--host', '127.0.0.1', '--port', String((opts && opts.port) || 8080)];
    } else if (runtime === 'lmstudio') {
      const cands = [
        path.join(local, 'Programs', 'LM Studio', 'LM Studio.exe'),
        path.join(local, 'LM Studio', 'LM Studio.exe'),
        'C://Program Files\\LM Studio\\LM Studio.exe',
      ];
      exe = cands.find(p => { try { return fs.existsSync(p); } catch (_) { return false; } });
      if (!exe) return { ok: false, error: '未找到 LM Studio' };
      // LM Studio has no reliable CLI to open a specific GGUF; just launch it.
      args = [];
    } else if (runtime === 'ollama') {
      exe = findExecutable('ollama', [path.join(local, 'Programs', 'Ollama')]);
      if (!exe) return { ok: false, error: '未找到 Ollama' };
      // Auto-import GGUF into Ollama: write a temp Modelfile, run `ollama create`, then `ollama run`.
      const name = String((opts && opts.name) || 'model').replace(/[^a-zA-Z0-9_.-]/g, '-').toLowerCase();
      const modelfile = path.join(app.getPath('temp'), 'modellodge-' + Date.now() + '.Modelfile');
      fs.writeFileSync(modelfile, 'FROM ' + modelPath + '\n', 'utf8');
      try {
        const r = spawnSync(exe, ['create', name, '-f', modelfile], { encoding: 'utf8', timeout: 300000, windowsHide: true });
        if (r.status !== 0) return { ok: false, error: 'Ollama 导入失败：' + ((r.stderr || r.stdout || '').slice(0, 200) || '未知错误') };
      } finally {
        try { fs.unlinkSync(modelfile); } catch (_) {}
      }
      // launch interactive run in a new console window
      const child = spawn(exe, ['run', name], { detached: true, stdio: 'ignore', windowsHide: false });
      child.unref();
      return { ok: true, pid: child.pid, exe, args: ['run', name], imported: true, modelName: name };
    } else {
      return { ok: false, error: '未知运行时' };
    }
    const child = spawn(exe, args, { cwd, detached: true, stdio: 'ignore', windowsHide: false });
    child.unref();
    return { ok: true, pid: child.pid, exe, args };
  } catch (e) { return { ok: false, error: e.message }; }
});

// What runtimes are usable? Reports bundled engine + installed external apps.
ipcMain.handle('engine-detect', async () => {
  try {
    const e = await engine.detectEngines();
    return {
      ok: true,
      engine: {
        bundled: !!e.bundled,
        bundledPath: e.bundled || '',
        vulkan: e.vulkan,
        nvidia: e.nvidia,
        cuda: e.cuda,
        cudaCount: e.cudaCount || 0,
        cudaBackends: e.cudaBackends || [],
        externalCount: e.external.length,
        source: e.source,
      },
      status: engine.engineStatus(),
    };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

// Lightweight "is my model already running?" check. The send path and the
// model-selection pre-warm only need the in-memory running slot — they do NOT
// need detectEngines()'s filesystem scans + nvidia-smi (~400ms) on every send.
// Keeps the full engine-detect IPC for the status panel that needs the details.
ipcMain.handle('engine-status', async () => {
  try { return { ok: true, status: engine.engineStatus() }; }
  catch (err) { return { ok: false, error: err.message }; }
});

// Suggest conservative runtime parameters from VRAM + model size.
// Which advanced flags the actual llama-server binary understands. The UI
// uses this to disable unsupported options instead of letting startup fail.
ipcMain.handle('engine-capabilities', async () => {
  try {
    const pick = await engine.pickEngine('auto', true);
    const exe = pick && pick.exe;
    const caps = exe ? Array.from(engine.engineCapabilities(exe)) : [];
    return { ok: true, exe: exe || '', flags: caps };
  } catch (err) { return { ok: false, error: err.message }; }
});

// Pick a GGUF for either the speculative-decoding draft model or a vision
// projector (mmproj). Both are auxiliary GGUF files.
ipcMain.handle('pick-draft-model', async (event, kind) => {
  try {
    const isVision = kind === 'mmproj';
    const r = await dialog.showOpenDialog(mainWindow, {
      properties: ['openFile'],
      title: isVision ? '选择视觉投影文件（mmproj GGUF）' : '选择草稿模型（投机解码用小 GGUF）',
      filters: [{ name: 'GGUF 模型', extensions: ['gguf'] }],
    });
    if (r.canceled || !r.filePaths || !r.filePaths.length) return null;
    return r.filePaths[0];
  } catch (_) { return null; }
});

ipcMain.handle('engine-suggest', async (event, modelBytes, vramMB, freeMB) => {
  const vramBytes = (Number(vramMB) || 0) * 1024 * 1024;
  const freeBytes = (Number(freeMB) || 0) * 1024 * 1024;
  return {
    ok: true,
    ctx: engine.defaultContext(Number(vramMB) || 0, freeBytes ? Number(freeMB) : 0),
    gpuLayers: engine.suggestGpuLayers(Number(modelBytes) || 0, vramBytes, freeBytes),
  };
});

// Live dedicated VRAM usage (NVIDIA). Used for the chat-page meter and
// "spilling into shared memory" warning. Local only — no telemetry.
// Shares engine.nvidiaInfo()'s single cached nvidia-smi call with engine
// detection / model-load suggestions, so a load no longer spawns a second
// ~140ms nvidia-smi just to read the same card.
ipcMain.handle('vram-usage', async () => {
  try {
    const info = await engine.nvidiaInfo();
    return { ok: true, gpus: info.gpus || [] };
  } catch (e) {
    return { ok: false, gpus: [], error: e.message };
  }
});

// ---- Update check (informational only; never auto-downloads or forces) ----
ipcMain.handle('update-check', async (event, force) => {
  try {
    const r = await updates.check(!!force);
    return { ok: true, ...r };
  } catch (e) { return { ok: false, error: e.message }; }
});
ipcMain.handle('update-open-page', async () => {
  try { await shell.openExternal(updates.RELEASES_PAGE); return { ok: true }; }
  catch (e) { return { ok: false, error: e.message }; }
});

// ---- Crash reports (local, sanitized, user consented before send) ----
ipcMain.handle('crash-list', async () => ({ ok: true, reports: crashReport.list() }));
ipcMain.handle('crash-clear', async () => crashReport.clear());
ipcMain.handle('crash-open-issue', async (event, ids) => {
  try {
    const reports = crashReport.list().filter((r) => !ids || ids.includes(r.id));
    const url = crashReport.issueUrl(reports.length ? reports : crashReport.list());
    await shell.openExternal(url);
    crashReport.markReported((reports.length ? reports : crashReport.list()).map((r) => r.id));
    return { ok: true };
  } catch (e) { return { ok: false, error: e.message }; }
});

// ---- In-app feedback window ---------------------------------------------
// Preview and submit both build the same sanitized Issue. "Submit" only opens
// a pre-filled draft in the browser — the app never posts anything itself.
function feedbackContext() {
  let crashes = [];
  try {
    crashes = crashReport.list().slice(0, 3).map((r) => ({
      time: r.time, type: r.type, version: r.version,
    }));
  } catch (_) {}
  return {
    version: APP_VERSION,
    electron: process.versions.electron,
    node: process.versions.node,
    chrome: process.versions.chrome,
    platform: os.platform(),
    arch: os.arch(),
    crashes,
  };
}
ipcMain.handle('feedback-preview', async (event, payload) => {
  try { return { ok: true, ...crashReport.feedbackIssue(payload, feedbackContext()) }; }
  catch (e) { return { ok: false, error: e.message }; }
});
ipcMain.handle('feedback-open-issue', async (event, payload) => {
  try {
    const issue = crashReport.feedbackIssue(payload, feedbackContext());
    await shell.openExternal(issue.url);
    return { ok: true, ...issue };
  } catch (e) { return { ok: false, error: e.message }; }
});

// ---- Optional anonymous telemetry (opt-in) ----
ipcMain.handle('telemetry-status', async () => telemetry.status());
ipcMain.handle('telemetry-configure', async (event, cfg) => {
  try { return { ok: true, ...telemetry.configure(cfg) }; }
  catch (e) { return { ok: false, error: e.message }; }
});
ipcMain.handle('telemetry-clear', async () => telemetry.clear());
ipcMain.handle('telemetry-export', async () => {
  try {
    const dest = path.join(app.getPath('desktop'), 'ModelLodge-telemetry-' + Date.now() + '.json');
    fs.writeFileSync(dest, JSON.stringify(telemetry.exportBundle(), null, 2), 'utf8');
    return { ok: true, path: dest };
  } catch (e) { return { ok: false, error: e.message }; }
});

// Bundle local logs + non-secret settings into a zip on the Desktop.
// Developer page: read the tail of the latest local log, sanitised. Used only
// by the in-app Developer view; it never leaves the machine and never includes
// chat content, tokens or raw filesystem paths.
ipcMain.handle('dev-logs', async (event, opts) => {
  try {
    const dir = logger.getLogDir();
    if (!fs.existsSync(dir)) return { ok: true, lines: [] };
    const files = fs.readdirSync(dir)
      .filter((f) => /^modellodge-\d{4}-\d{2}-\d{2}(-\d+)?\.log$/.test(f))
      .sort()
      .reverse();
    if (!files.length) return { ok: true, lines: [] };
    const limit = Math.min(Math.max(Number(opts && opts.limit) || 120, 1), 400);
    // Read asynchronously (never block the main thread) and take the TAIL
    // lines BEFORE sanitising. crashReport.sanitize() caps at 8000 chars —
    // sanitising the whole file first kept only the OLDEST 8000 chars, so the
    // newest lines were invisible on any real log. Sanitise each tail line
    // individually instead.
    const raw = await fs.promises.readFile(path.join(dir, files[0]), 'utf8');
    const lines = raw.split(/\r?\n/).filter(Boolean).slice(-limit)
      .map((ln) => crashReport.sanitize(ln));
    return { ok: true, file: files[0], lines };
  } catch (e) { return { ok: false, error: e.message, lines: [] }; }
});

ipcMain.handle('export-diagnostics', async () => {
  try {
    const AdmZip = require('adm-zip');
    const zip = new AdmZip();
    const logDir = logger.getLogDir();
    if (fs.existsSync(logDir)) {
      for (const name of fs.readdirSync(logDir)) {
        const p = path.join(logDir, name);
        try {
          if (fs.statSync(p).isFile()) {
            zip.addFile('logs/' + name, Buffer.from(crashReport.sanitize(fs.readFileSync(p, 'utf8')), 'utf8'));
          }
        } catch (_) {}
      }
    }
    // chat-sessions.json is NEVER bundled: it contains every prompt/answer.
    // Provider entries and proxy URLs are also excluded from settings.
    const safeSettings = {
      theme: appSettings.theme, lang: appSettings.lang,
      gpuEnabled: appSettings.gpuEnabled, thinkingEnabled: appSettings.thinkingEnabled,
      backendPreference: appSettings.backendPreference,
      downloadThreads: appSettings.downloadThreads, concurrent: appSettings.concurrent,
      scanDepth: appSettings.scanDepth, engineTuning: appSettings.engineTuning,
    };
    zip.addFile('config/settings.json', Buffer.from(JSON.stringify(safeSettings, null, 2), 'utf8'));
    for (const name of ['folders.json', 'imported-models.json']) {
      const p = path.join(app.getPath('userData'), name);
      try {
        if (fs.existsSync(p)) {
          zip.addFile('config/' + name, Buffer.from(crashReport.sanitize(fs.readFileSync(p, 'utf8')), 'utf8'));
        }
      } catch (_) {}
    }
    zip.addFile('README.txt', Buffer.from(
      'ModelLodge diagnostics bundle\n' +
      'Chat history (chat-sessions.json), provider secrets, proxy URLs and API tokens are NOT included.\n' +
      'Logs and folder/model paths are passed through the local sanitizer (users, IPs, tokens and high-entropy strings are redacted).\n' +
      'Review the bundle before sending it to anyone.\n' +
      'Generated: ' + new Date().toISOString() + '\n', 'utf8'));
    const dest = path.join(app.getPath('desktop'), 'ModelLodge-diagnostics-' + Date.now() + '.zip');
    zip.writeZip(dest);
    return { ok: true, path: dest };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

// Remove stale engine caches the app itself created in userData / temp.
// The live engine under resources/llama is never touched.
ipcMain.handle('clean-old-engines', async () => {
  const candidates = [];
  const scan = (root) => {
    try {
      if (!fs.existsSync(root)) return;
      for (const name of fs.readdirSync(root)) {
        if (!/^(llama|engine|modellodge-engine)/i.test(name)) continue;
        const p = path.join(root, name);
        let st;
        try { st = fs.statSync(p); } catch (_) { continue; }
        if (!st.isDirectory()) continue;
        let bytes = 0;
        const walk = (d) => {
          try {
            for (const n of fs.readdirSync(d)) {
              const f = path.join(d, n);
              const s = fs.statSync(f);
              bytes += s.isDirectory() ? walk(f) : s.size;
            }
          } catch (_) {}
          return bytes;
        };
        walk(p);
        candidates.push({ path: p, bytes });
      }
    } catch (_) {}
  };
  scan(app.getPath('userData'));
  // Also handle engine caches named modellodge-engine-* in the temp root.
  try {
    for (const name of fs.readdirSync(os.tmpdir())) {
      if (/^modellodge-engine-/i.test(name)) {
        const p = path.join(os.tmpdir(), name);
        if (fs.statSync(p).isDirectory() && !candidates.some((c) => c.path === p)) {
          let bytes = 0;
          const walk = (d) => { for (const n of fs.readdirSync(d)) { const f = path.join(d, n); const s = fs.statSync(f); bytes += s.isDirectory() ? walk(f) : s.size; } return bytes; };
          try { bytes = walk(p); } catch (_) {}
          candidates.push({ path: p, bytes });
        }
      }
    }
  } catch (_) {}
  let freed = 0;
  const removed = [];
  for (const c of candidates) {
    try { fs.rmSync(c.path, { recursive: true, force: true }); freed += c.bytes; removed.push(c.path); } catch (_) {}
  }
  return { ok: true, removed, freedBytes: freed };
});

// ---- Optional CUDA component pack ---------------------------------------
// The main installer stays ~98 MB. Users who want CUDA on NVIDIA cards can
// download the separate component zip and import it here; it is unpacked into
// userData/cuda and the engine picks it up as the top-priority backend.
const CUDA_PACK_DIR = () => path.join(app.getPath('userData'), 'cuda');

// Open the public download page. The pack is ~713 MB, so let the browser /
// download manager handle it rather than streaming it through the app.
ipcMain.handle('cuda-pack-download', async () => {
  try {
    await shell.openExternal(CUDA_PACK_URL);
    return { ok: true, url: CUDA_PACK_URL };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

ipcMain.handle('cuda-pack-status', async () => {
  try {
    const dir = CUDA_PACK_DIR();
    const server = path.join(dir, 'llama-server.exe');
    const cudaDll = fs.existsSync(path.join(dir, 'ggml-cuda.dll'));
    let bytes = 0;
    const walk = (d) => {
      for (const n of fs.readdirSync(d)) {
        const f = path.join(d, n);
        const s = fs.statSync(f);
        bytes += s.isDirectory() ? walk(f) : s.size;
      }
      return bytes;
    };
    if (fs.existsSync(dir)) { try { bytes = walk(dir); } catch (_) {} }
    const installed = fs.existsSync(server) && cudaDll;
    const driverVersion = await engine.nvidiaDriverVersion();
    return {
      ok: true, installed, dir, bytes,
      hasRuntime: engine.hasCudaRuntime(dir),
      driverVersion,
      driverWarning: engine.cudaDriverWarning(driverVersion),
    };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

ipcMain.handle('cuda-pack-import', async () => {
  try {
    const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, {
      title: '选择 CUDA 组件包（zip）',
      filters: [{ name: 'CUDA 组件包', extensions: ['zip'] }, { name: '所有文件', extensions: ['*'] }],
      properties: ['openFile'],
    });
    if (canceled || !filePaths || !filePaths.length) return { ok: false, canceled: true };
    const zipPath = filePaths[0];
    const AdmZip = require('adm-zip');
    const zip = new AdmZip(zipPath);
    const entries = zip.getEntries();
    if (!entries.length) return { ok: false, error: '组件包是空的' };
    // SECURITY: reject path traversal entries before extracting anything.
    for (const e of entries) {
      const entryPath = e.entryName.split('/').join(path.sep);
      const full = path.resolve(CUDA_PACK_DIR(), entryPath);
      const rel = path.relative(CUDA_PACK_DIR(), full);
      if (rel.startsWith('..') || path.isAbsolute(rel)) {
        return { ok: false, error: '组件包含有不安全的路径，已拒绝导入' };
      }
    }
    const dir = CUDA_PACK_DIR();
    const tmp = dir + '.tmp-' + Date.now();
    fs.mkdirSync(tmp, { recursive: true });
    zip.extractAllTo(tmp, true);
    // Accept both layouts: files at zip root, or inside a single top folder.
    let src = tmp;
    const top = fs.readdirSync(tmp, { withFileTypes: true });
    if (top.length === 1 && top[0].isDirectory() && !fs.existsSync(path.join(tmp, 'llama-server.exe'))) {
      src = path.join(tmp, top[0].name);
    }
    if (!fs.existsSync(path.join(src, 'llama-server.exe')) || !fs.existsSync(path.join(src, 'ggml-cuda.dll'))) {
      try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {}
      return { ok: false, error: '组件包缺少 llama-server.exe 或 ggml-cuda.dll，不是有效的 CUDA 组件包' };
    }
    // Runtime DLLs are mandatory: without cudart/cublasLt the server exits
    // with 0xC0000135 even though the CUDA backend itself is present.
    if (!engine.hasCudaRuntime(src)) {
      try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {}
      return { ok: false, error: '组件包缺少 CUDA 运行时 DLL（cudart/cublas/cublasLt），无法启动 CUDA' };
    }
    if (fs.existsSync(dir)) {
      const backup = dir + '.old-' + Date.now();
      try { fs.renameSync(dir, backup); } catch (_) {}
    }
    fs.renameSync(src, dir);
    if (src !== tmp) { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {} }
    return { ok: true, dir, message: 'CUDA 组件包已安装，重启软件后生效' };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

ipcMain.handle('cuda-pack-remove', async () => {
  try {
    const dir = CUDA_PACK_DIR();
    if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

// Custom skill packages: JSON / SKILL.md / ZIP. Prompts only — never executed.
ipcMain.handle('skill-import', async () => {
  try {
    const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, {
      title: 'Import skill package',
      filters: [
        { name: 'Skill package (json / md / zip)', extensions: ['json', 'md', 'markdown', 'zip'] },
        { name: 'All files', extensions: ['*'] },
      ],
      properties: ['openFile'],
    });
    if (canceled || !filePaths || !filePaths.length) return { ok: false, canceled: true };
    const skills = skillPack.parseSkillPackFile(filePaths[0]);
    if (!skills.length) return { ok: false, error: 'No valid skills found in this package' };
    return { ok: true, file: filePaths[0], skills };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

ipcMain.handle('skill-export', async (_event, skills) => {
  try {
    if (!Array.isArray(skills) || !skills.length) return { ok: false, error: 'No skills to export' };
    const { canceled, filePath } = await dialog.showSaveDialog(mainWindow, {
      title: 'Export skill package',
      defaultPath: 'modellodge-skills.json',
      filters: [{ name: 'Skill package (json)', extensions: ['json'] }],
    });
    if (canceled || !filePath) return { ok: false, canceled: true };
    atomicWrite(filePath, skillPack.buildSkillPack(skills));
    return { ok: true, file: filePath, count: skills.length };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

// Sync renderer-authored skills into the main process so the API server can
// expose them as skill:* models. Triggered after every skill save/import/delete.
ipcMain.handle('skills-sync', async (_event, skills) => {
  try { return { ok: true, count: saveApiSkills(skills) }; }
  catch (e) { return { ok: false, error: e.message }; }
});

// Live request dashboard for the API server (in-memory ring buffer).
ipcMain.handle('api-request-log', async (_event, opts) => {
  try { return { ok: true, ...apiServer.requestLog(opts || {}) }; }
  catch (e) { return { ok: false, error: e.message }; }
});

// Export the current request log to a local CSV (UTF-8 BOM for Excel).
ipcMain.handle('api-request-export', async (_event, opts) => {
  try {
    const r = apiServer.requestLog({ action: 'csv' });
    if (!r || !r.ok) return { ok: false, error: 'csv generation failed' };
    const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
    const { canceled, filePath } = await dialog.showSaveDialog(mainWindow, {
      title: 'Export API request log',
      defaultPath: 'ModelLodge-API-Log-' + stamp + '.csv',
      filters: [{ name: 'CSV', extensions: ['csv'] }],
    });
    if (canceled || !filePath) return { ok: false, canceled: true };
    fs.writeFileSync(filePath, r.csv, 'utf8');
    logger.info('[api-log] exported ' + filePath);
    return { ok: true, path: filePath };
  } catch (e) { return { ok: false, error: e.message }; }
});

// ---- OpenAI-compatible API server (stable port + token auth) ----
ipcMain.handle('api-server-status', async () => {
  try { return { ok: true, ...apiServer.status() }; }
  catch (e) { return { ok: false, error: e.message }; }
});

// next: { enabled, lan, port, regenerateToken }. Persists to settings.json.
ipcMain.handle('api-server-configure', async (event, next) => {
  try {
    if (!next || typeof next !== 'object') return { ok: false, error: 'invalid config' };
    // Never let the renderer set the token directly; only regenerate it here.
    const cfgIn = {
      port: next.port,
      lan: !!next.lan,
      enabled: !!next.enabled,
      token: next.regenerateToken ? apiServer.regenerateToken() : undefined,
    };
    const r = await apiServer.configure(cfgIn);
    const st = apiServer.status();
    // Token is a credential: keep it in DPAPI-protected secrets.json only.
    appSettings.apiServer = {
      enabled: st.enabled, lan: st.lan, port: st.port,
    };
    writeSecret('apiToken', st.token);
    atomicWriteJson(settingsPath, appSettings, true);
    return { ok: r.ok, error: r.error || st.error || '', status: st };
  } catch (e) {
    logger.error('api-server-configure failed', e);
    return { ok: false, error: e.message };
  }
});

ipcMain.handle('api-server-token-regenerate', async () => {
  try {
    const token = apiServer.regenerateToken();
    const st = apiServer.status();
    appSettings.apiServer = {
      enabled: st.enabled, lan: st.lan, port: st.port,
    };
    writeSecret('apiToken', token);
    atomicWriteJson(settingsPath, appSettings, true);
    return { ok: true, token };
  } catch (e) { return { ok: false, error: e.message }; }
});

// ---- Curated model catalog (recommendations by use case / VRAM) ----
const curated = require('./curated');
ipcMain.handle('curated-models', async (event, tag, vramGB) => {
  try { return curated.filter(tag, vramGB); } catch (e) { return { ok: false, error: e.message }; }
});

// ---- Cloud / third-party OpenAI-compatible providers ----
// Test a provider by calling GET /models with the key. Never logs the key.
// Pick image files for vision chat. Returns base64 data URLs so the renderer
// can build OpenAI-style image_url content. Images stay in memory only.
ipcMain.handle('pick-chat-images', async () => {
  try {
    const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, {
      title: '选择图片（可多选，需视觉模型 + mmproj）',
      properties: ['openFile', 'multiSelections'],
      filters: [{ name: '图片', extensions: ['png', 'jpg', 'jpeg', 'webp', 'bmp', 'gif'] }],
    });
    if (canceled || !filePaths || !filePaths.length) return { ok: false, canceled: true };
    const images = [];
    const MIME = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', bmp: 'image/bmp', gif: 'image/gif' };
    for (const p of filePaths.slice(0, 6)) {
      try {
        const ext = path.extname(p).slice(1).toLowerCase();
        const buf = fs.readFileSync(p);
        if (buf.length > 12 * 1024 * 1024) continue; // skip >12MB images
        images.push({
          name: path.basename(p),
          url: 'data:' + (MIME[ext] || 'image/jpeg') + ';base64,' + buf.toString('base64'),
        });
      } catch (_) {}
    }
    return { ok: true, images };
  } catch (e) { return { ok: false, error: e.message }; }
});

ipcMain.handle('provider-test', async (event, cfg) => {
  const https = require('https');
  const httpMod = require('http');
  try {
    const base = String((cfg && cfg.baseUrl) || '').trim().replace(/\/+$/, '');
    if (!/^https?:\/\//i.test(base)) return { ok: false, error: 'Base URL 必须以 http:// 或 https:// 开头' };
    const checked = await validateProviderUrl(base);
    if (!checked.ok) return { ok: false, error: checked.error };
    const key = String((cfg && cfg.key) || '').trim();
    if (!key) return { ok: false, error: '请填写 API Key' };
    // Preserve the base path: `new URL('/models', base)` drops /v1, so a
    // provider at https://host/v1 was tested at /models but actually called
    // at /v1/chat/completions — "测试连接" failed while chat worked.
    // Append to pathname so an existing query (Azure ?api-version=...) is kept.
    const url = new URL(checked.url);
    url.pathname = url.pathname.replace(/\/+$/, '') + '/models';
    const mod = url.protocol === 'https:' ? https : httpMod;
    const body = await new Promise((resolve, reject) => {
      const req = mod.request({
        hostname: url.hostname, port: url.port || undefined,
        // Pin to the IPs validated above. Without this, Node re-resolves the
        // hostname and a rebinding domain could receive the Bearer key.
        lookup: netGuard.pinnedLookup(checked.addresses),
        path: url.pathname + url.search, method: 'GET',
        headers: { Authorization: 'Bearer ' + key, Accept: 'application/json' },
        timeout: 15000,
      }, (res) => {
        let data = '';
        res.on('data', (c) => { data += c; });
        res.on('end', () => resolve({ status: res.statusCode, body: data.slice(0, 2000) }));
      });
      req.on('timeout', () => req.destroy(new Error('连接超时')));
      req.on('error', reject);
      req.end();
    });
    if (body.status === 200) {
      let models = [];
      try {
        const j = JSON.parse(body.body);
        models = Array.isArray(j.data) ? j.data.slice(0, 8).map((m) => m.id) : [];
      } catch (_) {}
      return { ok: true, models };
    }
    return { ok: false, error: 'HTTP ' + body.status + '：' + body.body.slice(0, 200) };
  } catch (e) { return { ok: false, error: e.message }; }
});

// ---- Model health check (tier probe + per-model profile) ----
ipcMain.handle('model-check', async (event, modelPath, opts, runId) => {
  try {
    const sender = event.sender;
    const report = await modelCheck.runCheck(modelPath, opts || {}, (p) => {
      if (!sender.isDestroyed()) sender.send('model-check-progress', p);
    }, runId);
    return { ok: true, report };
  } catch (e) { return { ok: false, error: e.message }; }
});
ipcMain.handle('model-check-cancel', async (event, runId) => {
  try { modelCheck.cancelCheck(runId); return { ok: true }; } catch (e) { return { ok: false, error: e.message }; }
});
ipcMain.handle('model-profile-get', async (event, modelPath) => {
  try { return { ok: true, profile: modelCheck.getProfile(app.getPath('userData'), modelPath) }; }
  catch (e) { return { ok: false, error: e.message }; }
});
ipcMain.handle('model-profile-save', async (event, modelPath, profile) => {
  try {
    const saved = modelCheck.putProfile(app.getPath('userData'), modelPath, profile || {});
    return { ok: true, profile: saved };
  } catch (e) { return { ok: false, error: e.message }; }
});
ipcMain.handle('model-profile-remove', async (event, modelPath) => {
  try { modelCheck.removeProfile(app.getPath('userData'), modelPath); return { ok: true }; }
  catch (e) { return { ok: false, error: e.message }; }
});
// Aggregate every saved health-check profile into a local benchmark board.
ipcMain.handle('model-profile-board', async () => {
  try {
    const all = modelCheck.loadProfiles(app.getPath('userData')) || {};
    const fsMod = require('fs'), pathMod = require('path');
    const rows = Object.keys(all).map((modelPath) => {
      const p = all[modelPath] || {};
      let exists = false, name = pathMod.basename(modelPath), size = 0;
      try { const st = fsMod.statSync(modelPath); exists = st.isFile(); size = st.size; } catch (_) {}
      // Prefer the model's display name if the renderer supplied one.
      return {
        modelPath, name: p.name || name, size, exists,
        tps: Number(p.tps) || 0,
        ttftMs: Number(p.ttftMs) || 0,
        gpuLayers: Number(p.gpuLayers) || 0,
        ctx: Number(p.ctx) || 0,
        backend: String(p.backendPreference || p.backend || ''),
        probedAt: Number(p.probedAt || p.updatedAt) || 0,
      };
    });
    return { ok: true, rows };
  } catch (e) { return { ok: false, error: e.message }; }
});

// Start the built-in engine on a GGUF file.
ipcMain.handle('engine-start', async (event, modelPath, opts) => {
  try {
    const merged = Object.assign({}, appSettings.engineTuning || {}, opts || {});
    const r = await engine.startEngine(modelPath, merged);
    if (!r || r.ok === false) telemetry.record('engine_start_fail');
    return r;
  } catch (err) {
    telemetry.record('engine_start_fail');
    return { ok: false, error: err.message };
  }
});

ipcMain.handle('engine-stop', async () => {
  try {
    return engine.stopEngine();
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

// Optional web search for chat. Only called when the user enables the toggle.
ipcMain.handle('web-search', async (event, query) => {
  try {
    const r = await websearch.searchWeb(query);
    if (r.ok) r.context = websearch.buildContextMessage(r.results, query);
    return r;
  } catch (err) {
    return { ok: false, results: [], error: err.message || String(err) };
  }
});

// Rebuilt retrieval brain: returns a structured EvidencePack (sources + atomic
// facts + gaps) instead of a blob of web-page summaries. The renderer feeds it
// to the answer mouth both for the pre-generation directive and post-check.
// 2026-12-18: semantic web-need decision. Zero network / zero model call —
// the renderer asks this before generation to decide auto-web, replacing the
// brittle product-model regex that missed real questions and matched stray
// tokens in creative writing.
ipcMain.handle('decide-web', async (event, query) => {
  try {
    return searchBrain.decideWeb(String(query || ''));
  } catch (err) {
    return { needsWeb: false, confidence: 'low', reason: 'error', intent: 'general' };
  }
});

ipcMain.handle('research', async (event, query, opts) => {
  try {
    const pack = await searchBrain.research(query, opts || {});
    // Pre-render the two strings the renderer needs, so the renderer never has
    // to require Node modules (contextIsolation: true).
    pack.evidenceText = searchBrain.renderEvidence(pack);
    pack.directive = answerMouth.buildDirective(pack, query);
    return pack;
  } catch (err) {
    const bad = { ok: false, question: String(query || ''), sources: [], facts: [], gaps: [], warnings: [err.message || String(err)] };
    bad.evidenceText = '';
    bad.directive = answerMouth.buildDirective(bad, query);
    return bad;
  }
});

// Post-generation mouth check: verify() only records concrete conflicts for
// logs/history; composeLive() is pass-through, so text already streamed to the
// user is NEVER replaced. The stricter compose() fallback stays non-live.
ipcMain.handle('mouth-check', async (event, answer, evidence, question) => {
  try {
    // No degradation on this path: return exactly what the user saw.
    return answerMouth.composeLive(answer, evidence, question);
  } catch (err) {
    return { content: String(answer || ''), degraded: false, check: { ok: true, reason: 'check unavailable' } };
  }
});

// Abort an in-flight generation. The renderer passes the request id it created
// when sending; we destroy the real socket so the GPU stops working immediately.
ipcMain.handle('engine-abort', async (event, reqId) => {
  try {
    return { ok: engine.abortChat(reqId) };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});
ipcMain.handle('chat-abort', async (event, reqId) => {
  try {
    return { ok: chat.abortChat(reqId) };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

// Chat against the built-in engine (llama.cpp OpenAI-compatible endpoint).
ipcMain.handle('engine-chat', async (event, messages, opts) => {
  scheduler.markUserChat(true); // scheduled generation yields to the user
  const reqId = (opts && opts.reqId) || '';
  const forward = deltaForwarder(event.sender, 'chat-delta', reqId);
  const forwardThink = deltaForwarder(event.sender, 'chat-reasoning', reqId);
  const startedAt = Date.now();
  let firstDeltaAt = 0;
  try {
    const st = engine.engineStatus();
    if (!st.running) return { ok: false, error: '引擎未运行' };
    const ctx = Number(opts && opts.ctx) || st.ctx || 2048;
    const fitted = contextFit.fitMessages(messages, ctx, { extraTokens: Number(opts && opts.extraTokens) || 0 });
    if (fitted.promptTokens >= fitted.ctx) {
      return { ok: false, error: '上下文仍然超出模型窗口，请缩短输入或新建对话' };
    }
    // Never force a minimum larger than what is left: the old Math.max(256,...)
    // pushed an already-full prompt back over n_ctx and produced HTTP 400.
    const outputBudget = fitted.ctx - fitted.promptTokens - 32;
    const callOpts = Object.assign({}, opts || {}, {
      onReasoning: (think) => forwardThink(think),
      maxTokens: Math.max(16, Math.min(Number(opts && opts.maxTokens) || 2048, outputBudget)),
    });
    const result = await engine.streamChat(st.port, fitted.messages, (delta) => {
      if (!firstDeltaAt && delta) firstDeltaAt = Date.now();
      forward(delta);
    }, callOpts);
    // First successful fast GPU chat becomes this model's profile automatically.
    // Without this, the first session used generic auto settings and could run
    // on CPU/Vulkan for minutes until the user manually ran 模型体检.
    // Never save a slow/CPU run: that would permanently lock in the bad path.
    if (result.ok && !result.aborted) {
      try {
        const now = engine.engineStatus();
        if (now.running && now.model && (now.gpuLayers || 0) > 0 && now.backend !== 'cpu') {
          const ud = app.getPath('userData');
          if (!modelCheck.getProfile(ud, now.model)) {
            const elapsed = Math.max(1, Date.now() - startedAt);
            const ttftMs = firstDeltaAt ? Math.max(1, firstDeltaAt - startedAt) : 0;
            if (ttftMs && ttftMs < 3000) {
              let bytes = 0;
              try { bytes = fs.statSync(now.model).size; } catch (_) {}
              modelCheck.putProfile(ud, now.model, {
                gpuLayers: now.gpuLayers || 0,
                ctx: now.ctx || 4096,
                backendPreference: now.backend || 'auto',
                tps: Math.round((String(result.content || '').length / 4 / elapsed) * 1000 * 10) / 10,
                ttftMs,
                bytes,
                autoApplied: true,
                probedBy: 'first-chat',
              });
            }
          }
        }
      } catch (_) { /* profile is best-effort; never break chat */ }
    }
    return {
      ok: true, content: result.content, reasoning: result.reasoning,
      aborted: !!result.aborted, trimmed: fitted.trimmed,
      promptTokens: fitted.promptTokens, ctx: fitted.ctx,
    };
  } catch (err) {
    logger.error('engine-chat failed', err);
    return { ok: false, error: err.message || String(err) };
  } finally {
    scheduler.markUserChat(false);
    forward.stop();
    forwardThink.stop();
  }
});

// Start the Ollama service if it is installed but not running.
ipcMain.handle('chat-start-ollama', async () => {
  try {
    return await chat.startOllamaService();
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

// Clear a stuck Ollama CUDA context (cudaMalloc fails while VRAM is free).
ipcMain.handle('chat-restart-ollama', async () => {
  try {
    return await chat.restartOllamaService();
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle('chat-start-lmstudio', async (event, port) => {
  try {
    return await chat.startLmStudioService(port);
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle('chat-detect', async () => {
  try {
    const backends = await chat.detectBackends();
    return { ok: true, backends };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

// Cloud / third-party OpenAI-compatible provider streaming. The key is read
// from DPAPI-protected secrets here in the main process; renderer never sees
// it except through this call.
ipcMain.handle('provider-chat', async (event, providerId, messages, opts) => {
  const reqId = (opts && opts.reqId) || '';
  const forward = deltaForwarder(event.sender, 'chat-delta', reqId);
  const forwardThink = deltaForwarder(event.sender, 'chat-reasoning', reqId);
  try {
    const provider = (appSettings.providers || []).find((p) => p.id === providerId);
    if (!provider) return { ok: false, error: '服务商不存在，请到设置里重新添加' };
    // Never attach the stored bearer key to an endpoint that resolves into
    // the user's LAN or a cloud metadata service (SSRF + credential leak).
    const checked = await validateProviderUrl(provider.baseUrl);
    if (!checked.ok) return { ok: false, error: checked.error };
    const key = readSecret('provider:' + providerId);
    const fitted = contextFit.fitMessages(messages, Number(opts && opts.ctx) || 16384);
    const o = Object.assign({}, opts || {}, {
      onReasoning: (think) => forwardThink(think),
    });
    const result = await chat.streamProvider(
      { baseUrl: checked.url, model: provider.model, key, pinnedAddresses: checked.addresses },
      fitted.messages,
      (delta) => forward(delta),
      o
    );
    return {
      ok: true, content: result.content, reasoning: result.reasoning || '',
      aborted: !!result.aborted, trimmed: fitted.trimmed,
    };
  } catch (err) {
    logger.error('provider-chat failed', err);
    telemetry.record('provider_fail');
    return { ok: false, error: err.message || String(err) };
  } finally {
    forward.stop();
    forwardThink.stop();
  }
});

ipcMain.handle('chat-start-llama', async (event, modelPath, opts) => {
  try {
    return await chat.startLlamaServer(modelPath, opts);
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

// Streaming chat: deltas are pushed to the renderer as 'chat-delta' events.
ipcMain.handle('chat-send', async (event, backendKey, modelName, messages, opts) => {
  scheduler.markUserChat(true); // scheduled generation yields to the user
  const reqId = (opts && opts.reqId) || '';
  const forward = deltaForwarder(event.sender, 'chat-delta', reqId);
  try {
    const fitted = contextFit.fitMessages(messages, Number(opts && opts.ctx) || 4096);
    const result = await chat.streamChat(backendKey, modelName, fitted.messages, (delta) => forward(delta), opts);
    return { ok: true, content: result.content, aborted: !!result.aborted, trimmed: fitted.trimmed };
  } catch (err) {
    logger.error('chat-send failed', err);
    telemetry.record('chat_fail');
    return { ok: false, error: err.message || String(err) };
  } finally {
    scheduler.markUserChat(false);
    forward.stop();
  }
});
