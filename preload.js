const { contextBridge, ipcRenderer } = require('electron');

// Every on* subscription replaces the previous handler for that channel.
// Previously each click stacked another listener, so progress events fired N
// times after N clicks and the old closures were never released.
const subscriptions = new Map();
function listen(channel, callback) {
  const prev = subscriptions.get(channel);
  if (prev) ipcRenderer.removeListener(channel, prev);
  const handler = (event, data) => { try { callback(data); } catch (_) {} };
  subscriptions.set(channel, handler);
  ipcRenderer.on(channel, handler);
  return () => {
    if (subscriptions.get(channel) === handler) subscriptions.delete(channel);
    ipcRenderer.removeListener(channel, handler);
  };
}

contextBridge.exposeInMainWorld('api', {
  // Synchronous path hints for the compact tool prompt. No IPC round-trip.
  paths: (() => {
    const home = process.env.USERPROFILE || '';
    return {
      home,
      desktop: home ? home + '\\Desktop' : '',
      downloads: home ? home + '\\Downloads' : '',
    };
  })(),
  pickDirectory: () => ipcRenderer.invoke('pick-directory'),
  scanModels: (dirs) => ipcRenderer.invoke('scan-models', dirs),
  parseGGUF: (p) => ipcRenderer.invoke('parse-gguf', p),
  copyText: (text) => ipcRenderer.invoke('copy-text', text),
  showInFolder: (p) => ipcRenderer.invoke('show-in-folder', p),
  openPath: (p) => ipcRenderer.invoke('open-path', p),
  openExternal: (url) => ipcRenderer.invoke('open-external', url),
  loadFolders: () => ipcRenderer.invoke('load-folders'),
  saveFolders: (folders) => ipcRenderer.invoke('save-folders', folders),
  loadNotes: () => ipcRenderer.invoke('load-notes'),
  saveNote: (filePath, note) => ipcRenderer.invoke('save-note', filePath, note),
  worknoteList: () => ipcRenderer.invoke('worknote-list'),
  worknoteSave: (note) => ipcRenderer.invoke('worknote-save', note),
  worknoteDelete: (id) => ipcRenderer.invoke('worknote-delete', id),
  exportCsv: (rows) => ipcRenderer.invoke('export-csv', rows),
  getAppInfo: () => ipcRenderer.invoke('get-app-info'),
  getGpus: () => ipcRenderer.invoke('get-gpus'),
  refreshGpus: () => ipcRenderer.invoke('refresh-gpus'),
  assessFit: (bytes) => ipcRenderer.invoke('assess-fit', bytes),
  getBrands: () => ipcRenderer.invoke('get-brands'),
  checkDiskSpace: (dir, bytes) => ipcRenderer.invoke('check-disk-space', dir, bytes),
  fileSha256: (filePath) => ipcRenderer.invoke('file-sha256', filePath),
  inventoryBuild: (models, gpus) => ipcRenderer.invoke('inventory-build', models, gpus),
  inventoryTrash: (filePath) => ipcRenderer.invoke('inventory-trash', filePath),
  modelLinkCreate: (src, destDir) => ipcRenderer.invoke('model-link-create', src, destDir),
  modelLinkUndo: (linkPath) => ipcRenderer.invoke('model-link-undo', linkPath),
  modelLinkList: () => ipcRenderer.invoke('model-link-list'),
  modelLinkRunners: () => ipcRenderer.invoke('model-link-runners'),
  modelLinkPickDir: () => ipcRenderer.invoke('model-link-pick-dir'),
  reportActiveDownloads: (count) => ipcRenderer.send('download-active-count', count),
  loadSettings: () => ipcRenderer.invoke('load-settings'),
  saveSettings: (settings) => ipcRenderer.invoke('save-settings', settings),
  getLicenses: () => ipcRenderer.invoke('get-licenses'),
  openLicenseFile: (name) => ipcRenderer.invoke('open-license-file', name),
  log: (level, message) => ipcRenderer.send('renderer-log', level, message),
  notifyDownloadDone: (name) => ipcRenderer.send('notify-download-done', name),
  detectRuntimes: () => ipcRenderer.invoke('detect-runtimes'),
  launchModel: (runtime, path, opts) => ipcRenderer.invoke('launch-model', runtime, path, opts),
  getLogDir: () => ipcRenderer.invoke('get-log-dir'),
  getGuide: () => ipcRenderer.invoke('get-guide'),
  setSecret: (key, value) => ipcRenderer.invoke('set-secret', key, value),
  getSecret: (key) => ipcRenderer.invoke('get-secret', key),
  hasSecret: (key) => ipcRenderer.invoke('has-secret', key),

  // model downloader
  hfSearch: (q, source, typeFilter) => ipcRenderer.invoke('hf-search', q, source, typeFilter),
  hfFiles: (repo, source, revision) => ipcRenderer.invoke('hf-files', repo, source, revision),
  modelDetail: (repo, source, revision) => ipcRenderer.invoke('model-detail', repo, source, revision),
  modelReadme: (repo, source, revision) => ipcRenderer.invoke('model-readme', repo, source, revision),
  modelOptions: (repo, source, revision) => ipcRenderer.invoke('model-options', repo, source, revision),
  modelPage: (repo, source, revision) => ipcRenderer.invoke('model-page', repo, source, revision),
  downloadStart: (task) => ipcRenderer.invoke('download-start', task),
  downloadUrl: (task) => ipcRenderer.invoke('download-url', task),
  downloadCancel: (id) => ipcRenderer.invoke('download-cancel', id),
  downloadPause: (id) => ipcRenderer.invoke('download-pause', id),
  downloadResume: (id) => ipcRenderer.invoke('download-resume', id),
  pickDownloadDir: () => ipcRenderer.invoke('pick-download-dir'),
  testMirrorSpeed: (source) => ipcRenderer.invoke('test-mirror-speed', source),
  saveDownloads: (tasks) => ipcRenderer.invoke('save-downloads', tasks),
  loadDownloads: () => ipcRenderer.invoke('load-downloads'),
  checkShards: (p) => ipcRenderer.invoke('check-shards', p),
  importDroppedPaths: (paths, folders) => ipcRenderer.invoke('import-dropped-paths', paths, folders),
  renameModelFile: (oldPath, newName) => ipcRenderer.invoke('rename-model-file', oldPath, newName),
  moveModelFiles: (paths, targetDir) => ipcRenderer.invoke('move-model-files', paths, targetDir),
  onDownloadProgress: (callback) => listen('download-progress', callback),

  // AI chat (local inference backends: Ollama / llama.cpp / LM Studio)
  chatDetect: () => ipcRenderer.invoke('chat-detect'),
  chatSend: (backend, model, messages, opts) => ipcRenderer.invoke('chat-send', backend, model, messages, opts),
  chatAbort: (reqId) => ipcRenderer.invoke('chat-abort', reqId),
  webSearch: (query) => ipcRenderer.invoke('web-search', query),
  // Rebuilt retrieval/answer pipeline: structured evidence pack + mouth check.
  decideWeb: (query) => ipcRenderer.invoke('decide-web', query),
  research: (query, opts) => ipcRenderer.invoke('research', query, opts || {}),
  mouthCheck: (answer, evidence, question) => ipcRenderer.invoke('mouth-check', answer, evidence, question),
  chatStartLlama: (modelPath, opts) => ipcRenderer.invoke('chat-start-llama', modelPath, opts),
  chatStartOllama: () => ipcRenderer.invoke('chat-start-ollama'),
  chatRestartOllama: () => ipcRenderer.invoke('chat-restart-ollama'),
  chatStartLmStudio: (port) => ipcRenderer.invoke('chat-start-lmstudio', port),
  pickModelFiles: () => ipcRenderer.invoke('pick-model-files'),
  loadImportedModels: () => ipcRenderer.invoke('load-imported-models'),
  saveImportedModels: (models) => ipcRenderer.invoke('save-imported-models', models),

  // Work assistant: document context, persistent sessions, export
  pickContextFiles: () => ipcRenderer.invoke('pick-context-files'),
  readContextFiles: (paths) => ipcRenderer.invoke('read-context-files', paths),
  loadChatSessions: () => ipcRenderer.invoke('load-chat-sessions'),
  saveChatSessions: (payload) => ipcRenderer.invoke('save-chat-sessions', payload),
  // Global memory (stable facts injected into every chat)
  memoryLoad: () => ipcRenderer.invoke('memory-load'),
  memorySave: (payload) => ipcRenderer.invoke('memory-save', payload),
  // Synchronous, best-effort flush on window unload (debounced writes die with
  // the page when the user closes within 600-700ms).
  flushState: (payload) => ipcRenderer.sendSync('flush-state', payload),
  exportChatMd: (content, suggestedName, format) => ipcRenderer.invoke('export-chat-md', content, suggestedName, format),
  assistantAction: (key, param, opts) => ipcRenderer.invoke('assistant-action', key, param, opts),
  softwareList: (query) => ipcRenderer.invoke('software-list', query),
  onSoftwareDownloadDone: (callback) => listen('software-download-done', callback),

  // Built-in inference engine (llama.cpp shipped with the app)
  engineDetect: () => ipcRenderer.invoke('engine-detect'),
  engineStatus: () => ipcRenderer.invoke('engine-status'),
  engineStart: (modelPath, opts) => ipcRenderer.invoke('engine-start', modelPath, opts),
  engineStop: () => ipcRenderer.invoke('engine-stop'),
  engineChat: (messages, opts) => ipcRenderer.invoke('engine-chat', messages, opts),
  engineAbort: (reqId) => ipcRenderer.invoke('engine-abort', reqId),
  onEngineCrashed: (callback) => listen('engine-crashed', callback),
  onChatDelta: (callback) => listen('chat-delta', callback),
  onChatReasoning: (callback) => listen('chat-reasoning', callback),
  engineSuggest: (bytes, vramMB, freeMB) => ipcRenderer.invoke('engine-suggest', bytes, vramMB, freeMB),
  engineCapabilities: () => ipcRenderer.invoke('engine-capabilities'),
  pickDraftModel: (kind) => ipcRenderer.invoke('pick-draft-model', kind),
  // Knowledge base (local TF-IDF retrieval)
  kbStats: () => ipcRenderer.invoke('kb-stats'),
  kbAddFiles: () => ipcRenderer.invoke('kb-add-files'),
  kbRemove: (docId) => ipcRenderer.invoke('kb-remove', docId),
  kbClear: () => ipcRenderer.invoke('kb-clear'),
  kbRetrieve: (question, topK) => ipcRenderer.invoke('kb-retrieve', question, topK),
  kbInspect: (docId) => ipcRenderer.invoke('kb-inspect', docId),
  // Cloud / third-party providers
  providerTest: (cfg) => ipcRenderer.invoke('provider-test', cfg),
  providerChat: (id, messages, opts) => ipcRenderer.invoke('provider-chat', id, messages, opts),
  pickChatImages: () => ipcRenderer.invoke('pick-chat-images'),
  curatedModels: (tag, vramGB) => ipcRenderer.invoke('curated-models', tag, vramGB),
  vramUsage: () => ipcRenderer.invoke('vram-usage'),
  exportDiagnostics: () => ipcRenderer.invoke('export-diagnostics'),
  devLogs: (opts) => ipcRenderer.invoke('dev-logs', opts),
  cleanOldEngines: () => ipcRenderer.invoke('clean-old-engines'),
  cudaPackDownload: () => ipcRenderer.invoke('cuda-pack-download'),
  cudaPackStatus: () => ipcRenderer.invoke('cuda-pack-status'),
  cudaPackImport: () => ipcRenderer.invoke('cuda-pack-import'),
  cudaPackRemove: () => ipcRenderer.invoke('cuda-pack-remove'),
  skillImport: () => ipcRenderer.invoke('skill-import'),
  skillExport: (skills) => ipcRenderer.invoke('skill-export', skills),
  skillsSync: (skills) => ipcRenderer.invoke('skills-sync', skills),
  apiRequestLog: (opts) => ipcRenderer.invoke('api-request-log', opts || {}),
  apiRequestExport: () => ipcRenderer.invoke('api-request-export'),
  apiServerStatus: () => ipcRenderer.invoke('api-server-status'),
  apiServerConfigure: (cfg) => ipcRenderer.invoke('api-server-configure', cfg),
  apiServerTokenRegenerate: () => ipcRenderer.invoke('api-server-token-regenerate'),
  modelCheck: (modelPath, opts, runId) => ipcRenderer.invoke('model-check', modelPath, opts, runId),
  modelCheckCancel: (runId) => ipcRenderer.invoke('model-check-cancel', runId),
  modelProfileGet: (modelPath) => ipcRenderer.invoke('model-profile-get', modelPath),
  modelProfileSave: (modelPath, profile) => ipcRenderer.invoke('model-profile-save', modelPath, profile),
  modelProfileRemove: (modelPath) => ipcRenderer.invoke('model-profile-remove', modelPath),
  modelProfileBoard: () => ipcRenderer.invoke('model-profile-board'),
  onModelCheckProgress: (callback) => listen('model-check-progress', callback),
  onFileProgress: (callback) => listen('file-progress', callback),

  // Product layer: update notice + opt-in anonymous telemetry
  updateCheck: (force) => ipcRenderer.invoke('update-check', force),
  updateOpenPage: () => ipcRenderer.invoke('update-open-page'),
  onUpdateAvailable: (callback) => listen('update-available', callback),
  telemetryStatus: () => ipcRenderer.invoke('telemetry-status'),
  telemetryConfigure: (cfg) => ipcRenderer.invoke('telemetry-configure', cfg),
  telemetryClear: () => ipcRenderer.invoke('telemetry-clear'),
  telemetryExport: () => ipcRenderer.invoke('telemetry-export'),

  // Crash reports: local records + user-consented send via pre-filled Issue
  crashList: () => ipcRenderer.invoke('crash-list'),
  crashClear: () => ipcRenderer.invoke('crash-clear'),
  crashOpenIssue: (ids) => ipcRenderer.invoke('crash-open-issue', ids),
  onCrashFound: (callback) => listen('crash-found', callback),
  onCrashDraftOpened: (callback) => listen('crash-draft-opened', callback),

  // Scheduled tasks (main process owns the timer and the persistent stores)
  schedulerList: () => ipcRenderer.invoke('scheduler-list'),
  schedulerCreate: (task) => ipcRenderer.invoke('scheduler-create', task),
  schedulerSave: (task) => ipcRenderer.invoke('scheduler-save', task),
  schedulerDelete: (id) => ipcRenderer.invoke('scheduler-delete', id),
  schedulerSetEnabled: (id, enabled) => ipcRenderer.invoke('scheduler-set-enabled', id, enabled),
  schedulerRunNow: (id) => ipcRenderer.invoke('scheduler-run-now', id),
  schedulerHistory: (filter) => ipcRenderer.invoke('scheduler-history', filter || {}),
  schedulerClearHistory: () => ipcRenderer.invoke('scheduler-clear-history'),
  schedulerSettings: (patch) => ipcRenderer.invoke('scheduler-settings', patch || {}),
  schedulerTemplate: (templateId) => ipcRenderer.invoke('scheduler-template', templateId),
  onSchedulerReady: (callback) => listen('scheduler-ready', callback),
  onSchedulerTaskUpdated: (callback) => listen('scheduler-task-updated', callback),
  onSchedulerRunEvent: (callback) => listen('scheduler-run-event', callback),
  onSchedulerOpenHistory: (callback) => listen('scheduler-open-history', callback),

  // In-app feedback window: local preview + user-consented Issue draft
  feedbackPreview: (payload) => ipcRenderer.invoke('feedback-preview', payload),
  feedbackOpenIssue: (payload) => ipcRenderer.invoke('feedback-open-issue', payload),

  // menu events from main process — use the same dedup wrapper as other
  // listeners so a re-init can't stack callbacks (double dialogs, etc.).
  onMenu: (callback) => {
    const events = ['menu-add-folder', 'menu-download', 'menu-refresh', 'menu-export', 'menu-settings', 'menu-scheduler', 'menu-about', 'menu-licenses', 'menu-guide'];
    events.forEach((evt) => listen(evt, () => callback(evt)));
  },
});
