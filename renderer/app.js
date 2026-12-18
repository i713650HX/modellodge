const ML = window.api; // renamed from "api" to avoid collision with contextBridge global

// ---- Local error logging (forwarded to main process file, never uploaded) ----
window.addEventListener('error', (e) => {
  try { ML.log('error', 'window.onerror: ' + (e.message || '') + ' @ ' + (e.filename || '') + ':' + (e.lineno || 0)); } catch (_) {}
});
window.addEventListener('unhandledrejection', (e) => {
  try { ML.log('error', 'unhandledrejection: ' + String(e.reason && e.reason.message || e.reason)); } catch (_) {}
});

const state = {
  folders: [],
  models: [],
  notes: {},
  search: '',
  sort: 'name',
  view: 'chat', // 2026-12-10: land on the chat screen; AI assistant is the product now
  arch: '',
  quant: '',
  fitOnly: false,
  currentModel: null,
  // download state
  hfModels: [],
  hfSelected: null,
  downloads: {},   // id -> { id, name, status, loaded, total, speed, error }
  downloadDir: null,
  downloadSeq: 0,
  gpus: [],
  brands: [],
  cols: { arch: true, quant: true, ctx: true, params: true },
};

const el = {
  folderList: document.getElementById('folder-list'),
  archList: document.getElementById('arch-list'),
  modelList: document.getElementById('model-list'),
  emptyState: document.getElementById('empty-state'),
  emptyTitle: document.getElementById('empty-title'),
  emptyDesc: document.getElementById('empty-desc'),
  searchInput: document.getElementById('search-input'),
  sortSelect: document.getElementById('sort-select'),
  quantSelect: document.getElementById('quant-select'),
  statCount: document.getElementById('stat-count'),
  statSize: document.getElementById('stat-size'),
  statFolders: document.getElementById('stat-folders'),
  countAll: document.getElementById('count-all'),
  statusText: document.getElementById('status-text'),
  toast: document.getElementById('toast'),
  btnRefresh: document.getElementById('btn-refresh'),
  drawer: document.getElementById('drawer'),
  drawerOverlay: document.getElementById('drawer-overlay'),
  drawerTitle: document.getElementById('drawer-title'),
  drawerArchBadge: document.getElementById('drawer-arch-badge'),
  detailGrid: document.getElementById('detail-grid'),
  detailTags: document.getElementById('detail-tags'),
  detailNote: document.getElementById('detail-note'),
  detailPath: document.getElementById('detail-path'),
  cmdLlamaserver: document.getElementById('cmd-llamaserver'),
  cmdOllama: document.getElementById('cmd-ollama'),
  cmdShared: document.getElementById('cmd-shared'),
  aboutModal: document.getElementById('about-modal'),
  aboutVersion: document.getElementById('about-version'),
  aboutDetails: document.getElementById('about-details'),
  aboutClose: document.getElementById('about-close'),
  settingsModal: document.getElementById('settings-modal'),
  settingsClose: document.getElementById('settings-close'),
  settingsFolders: document.getElementById('settings-folders'),
  settingsAddFolder: document.getElementById('settings-add-folder'),
  settingsDepth: document.getElementById('settings-depth'),
  settingsHfToken: document.getElementById('settings-hf-token'),
  settingsTokenStatus: document.getElementById('settings-token-status'),
  settingsProxy: document.getElementById('settings-proxy'),
  settingsConflict: document.getElementById('settings-conflict'),
  settingsConcurrent: document.getElementById('settings-concurrent'),
  settingsThreads: document.getElementById('settings-threads'),
  settingsMirrorResult: document.getElementById('settings-mirror-result'),
  apiEnabled: document.getElementById('api-enabled'),
  apiLan: document.getElementById('api-lan'),
  apiPort: document.getElementById('api-port'),
  apiToken: document.getElementById('api-token'),
  apiStatus: document.getElementById('api-status'),
  apiUrls: document.getElementById('api-urls'),
  btnModelCheck: document.getElementById('btn-model-check'),
  modelCheckBadge: document.getElementById('model-check-badge'),
  modelCheckReport: document.getElementById('model-check-report'),
  settingsResetNotes: document.getElementById('settings-reset-notes'),
  libraryView: document.getElementById('library-view'),
  downloadView: document.getElementById('download-view'),
  hfSearchInput: document.getElementById('hf-search-input'),
  hfSourceSelect: document.getElementById('hf-source-select'),
  hfResults: document.getElementById('hf-results'),
  hfHint: document.getElementById('hf-hint'),
  modelDetail: document.getElementById('model-detail'),
  detailEmpty: document.getElementById('detail-empty'),
  mdTitle: document.getElementById('md-title'),
  mdStats: document.getElementById('md-stats'),
  mdDesc: document.getElementById('md-desc'),
  mdTags: document.getElementById('md-tags'),
  mdOptions: document.getElementById('md-options'),
  mdReadme: document.getElementById('md-readme'),
  chatView: document.getElementById('chat-view'),
  chatBackends: document.getElementById('chat-backends'),
  chatModelSelect: document.getElementById('chat-model-select'),
  chatMessages: document.getElementById('chat-messages'),
  chatInput: document.getElementById('chat-input'),
  chatSend: document.getElementById('btn-chat-send'),
  chatStop: document.getElementById('btn-chat-stop'),
  chatStatus: document.getElementById('chat-status'),
  chatTemp: document.getElementById('chat-temp'),
  chatTempVal: document.getElementById('chat-temp-val'),
  chatCtx: document.getElementById('chat-ctx'),
  chatGpu: document.getElementById('chat-gpu'),
  chatThinking: document.getElementById('chat-thinking'),
  chatNgl: document.getElementById('chat-ngl'),
  chatBackendPref: document.getElementById('chat-backend-pref'),
  chatVram: document.getElementById('chat-vram'),
  chatVramText: document.getElementById('chat-vram-text'),
  chatVramFill: document.getElementById('chat-vram-fill'),
  chatVramWarn: document.getElementById('chat-vram-warn'),
  chatCudaHint: document.getElementById('chat-cuda-hint'),
  fileProgress: document.getElementById('file-progress'),
  fileProgressName: document.getElementById('file-progress-name'),
  fileProgressPct: document.getElementById('file-progress-pct'),
  fileProgressFill: document.getElementById('file-progress-fill'),
  fileProgressEta: document.getElementById('file-progress-eta'),
  downloadQueue: document.getElementById('download-queue'),
  downloadCount: document.getElementById('download-count'),
  downloadDirText: document.getElementById('download-dir-text'),
  detailFit: document.getElementById('detail-fit'),
  detailSha: document.getElementById('detail-sha'),
};

function formatSize(bytes) {
  if (!bytes || bytes < 1024) return (bytes || 0) + ' B';
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = bytes / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return v.toFixed(v >= 10 ? 1 : 2) + ' ' + units[i];
}

function formatDate(ms) {
  const d = new Date(ms);
  const now = new Date();
  const diff = now - d;
  const day = 24 * 60 * 60 * 1000;
  if (diff < day) return '今天';
  if (diff < 2 * day) return '昨天';
  if (diff < 7 * day) return Math.floor(diff / day) + ' 天前';
  return d.toLocaleDateString('zh-CN', { year: 'numeric', month: 'short', day: 'numeric' });
}

function formatParamCount(n) {
  if (!n) return null;
  if (n >= 1e12) return (n / 1e12).toFixed(1) + 'T';
  if (n >= 1e9) return (n / 1e9).toFixed(1) + 'B';
  if (n >= 1e6) return (n / 1e6).toFixed(0) + 'M';
  return String(n);
}

function iconLetters(name) {
  const m = name.match(/(?:^|[^0-9])(\d+(?:\.\d+)?)\s*[bB](?=$|[^a-zA-Z0-9])/);
  if (m) return m[1] + 'B';
  const letters = name.replace(/[^a-zA-Z]/g, '').slice(0, 3).toUpperCase();
  return letters || 'GGUF';
}

function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

let toastTimer = null;
// ---- Drag & drop: drop model files/folders onto the library to add their folders ----
['dragenter', 'dragover'].forEach((evt) => {
  el.libraryView.addEventListener(evt, (e) => { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; });
});
el.libraryView.addEventListener('drop', async (e) => {
  e.preventDefault();
  const files = Array.from(e.dataTransfer.files || []);
  const paths = files.map(f => f.path).filter(Boolean);
  if (!paths.length) { showToast('无法获取拖入文件路径'); return; }
  const r = await ML.importDroppedPaths(paths, state.folders);
  if (r && r.ok) {
    if (r.added > 0) {
      state.folders = r.folders;
      renderFolders();
      await refreshModels();
      showToast('已导入 ' + r.added + ' 个文件夹');
    } else {
      showToast('这些文件夹已在库中');
    }
  } else {
    showToast('导入失败：' + (r.error || '未知错误'));
  }
});

// ---- Theme (light / dark / system) ----
function applyTheme(mode) {
  const dark = mode === 'dark' || (mode === 'system' && window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
  document.documentElement.setAttribute('data-theme', dark ? 'dark' : 'light');
}

document.getElementById('settings-theme').addEventListener('change', async (e) => {
  const mode = e.target.value;
  applyTheme(mode);
  const settings = await ML.loadSettings();
  settings.theme = mode;
  await ML.saveSettings(settings);
});

// ---- Language switching ----
document.getElementById('settings-lang').addEventListener('change', async (e) => {
  const lang = e.target.value;
  applyLanguage(lang);
  const settings = await ML.loadSettings();
  settings.lang = lang;
  await ML.saveSettings(settings);
  // re-render dynamic lists so their generated text follows the new language
  try { renderModels(); renderDownloadQueue(); } catch (_) {}
  showToast(lang === 'zh' ? '界面语言已切换' : lang === 'en' ? 'Language switched to English' : '言語を日本語に切り替えました');
});

function showToast(msg) {
  el.toast.textContent = msg;
  el.toast.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.toast.classList.remove('show'), 2200);
}

// Long-running file work (SHA256 / cross-drive move) shows a real progress bar.
let progressHideTimer = null;
if (ML.onFileProgress) ML.onFileProgress((p) => {
  if (!el.fileProgress || !p) return;
  clearTimeout(progressHideTimer);
  el.fileProgress.classList.remove('hidden');
  const pct = Math.max(0, Math.min(100, Math.round((p.pct || 0) * 100)));
  el.fileProgressName.textContent = (p.kind === 'sha256' ? '校验 ' : '移动 ') + (p.name || '');
  el.fileProgressPct.textContent = pct + '%';
  el.fileProgressFill.style.width = pct + '%';
  el.fileProgressEta.textContent = p.eta > 0 ? ('预计剩余 ' + p.eta + ' 秒') : '';
  if (pct >= 100) progressHideTimer = setTimeout(() => el.fileProgress.classList.add('hidden'), 1200);
});

// ---- GPU fit assessment (mirrors vram.js logic for instant UI) ----
function assessFitLocal(modelBytes, gpuOverride) {
  const gpu = gpuOverride || (state.gpus && state.gpus[0]);
  if (!gpu || !gpu.vramBytes || !modelBytes) {
    return { level: 'unknown', label: '未知', detail: '无法判断', ratio: null };
  }
  const reserve = gpu.vramBytes > 4 * 1024 ** 3 ? 0.6 * 1024 ** 3 : 0.3 * 1024 ** 3;
  const usable = Math.max(0.5 * 1024 ** 3, gpu.vramBytes - reserve);
  const ratio = modelBytes / usable;
  if (ratio <= 0.92) return { level: 'good', label: '显存充足', detail: '模型可完整载入显存', ratio: Math.round(ratio * 100) / 100, usable };
  if (ratio <= 1.4) return { level: 'tight', label: '显存稍不足', detail: '勉强可运行，可能需要部分卸载到内存', ratio: Math.round(ratio * 100) / 100, usable };
  return { level: 'bad', label: '显存完全不足', detail: '超出显存太多，无法直接载入', ratio: Math.round(ratio * 100) / 100, usable };
}

function fitBadgeHtml(fit) {
  return `<span class="fit-badge ${fit.level}">${esc(fit.label)}</span>`;
}

function gpuSizeText(g) {
  if (!g || !g.vramMB) return '未知';
  return g.vramMB >= 1024 ? (g.vramMB / 1024).toFixed(1) + ' GB' : Math.round(g.vramMB) + ' MB';
}

function gpuShortName(g) {
  return g.name
    .replace(/NVIDIA GeForce /i, '')
    .replace(/ Laptop GPU/i, '')
    .replace(/ Intel\(R\) /i, '')
    .replace(/ AMD /i, '');
}

function renderGpuInfo() {
  const list = document.getElementById('gpu-list');
  if (!list) return;
  list.innerHTML = '';
  if (!state.gpus.length) {
    list.innerHTML = '<div class="gpu-item">未检测到显卡</div>';
    return;
  }
  state.gpus.forEach((g) => {
    const item = document.createElement('div');
    item.className = 'gpu-item' + (g.integrated ? ' integrated' : '');
    item.title = g.name + ' · 显存 ' + gpuSizeText(g) + (g.integrated ? ' (共享系统内存)' : '') + ' · 来源 ' + g.source;
    item.innerHTML = `
      <span class="gpu-dot"></span>
      <span class="gpu-name">${esc(gpuShortName(g))}</span>
      <span class="gpu-size">${gpuSizeText(g)}</span>
    `;
    list.appendChild(item);
  });
}

function renderSettingsGpus() {
  const box = document.getElementById('settings-gpus');
  if (!box) return;
  box.innerHTML = '';
  if (!state.gpus.length) {
    box.innerHTML = '<div class="cmd-hint">未检测到显卡</div>';
    return;
  }
  state.gpus.forEach((g) => {
    const item = document.createElement('div');
    item.className = 'settings-gpu-item';
    const brand = g.brand || { short: g.vendor || '未知', name: '未知品牌', origin: '未知' };
    const brandClass = brand.origin === '国产' ? 'domestic' : brand.key === 'amd' ? 'amd' : brand.key === 'intel' ? 'intel' : '';
    const sourceText = g.source === 'nvidia-smi' ? '驱动精确读取' : g.source === 'registry-qword' ? '注册表精确读取' : '系统接口读取（>4GB 可能偏小）';
    item.innerHTML = `
      <div class="row1">
        <span class="gname">${esc(g.name)}</span>
        <span class="gbrand ${brandClass}">${brand.origin === '国产' ? '国产 · ' : ''}${esc(brand.short)}</span>
      </div>
      <div class="gmeta">
        品牌：<b>${esc(brand.name)}</b> · 显存：<b>${gpuSizeText(g)}</b> · ${g.integrated ? '核显（共享系统内存）' : '独立显存'} · ${esc(sourceText)}
      </div>
    `;
    box.appendChild(item);
  });
}

// Render fit assessment for every detected GPU in the detail drawer
function renderBrandLegend() {
  const box = document.getElementById('settings-brands');
  if (!box || !state.brands.length) return;
  box.innerHTML = state.brands.map((b) =>
    `<span class="brand-chip ${b.origin === '国产' ? 'domestic' : ''}" title="${esc(b.name)} · ${esc(b.origin)}">${esc(b.short)}</span>`
  ).join('');
}

function renderFitForModel(m) {
  const box = el.detailFit;
  if (!box) return;
  if (!state.gpus.length) {
    box.innerHTML = '<div class="fit-desc">未检测到显卡，无法判断显存适配。</div>';
    return;
  }
  const rows = state.gpus.map((g) => {
    const fit = assessFitLocal(m.size, g);
    const usableText = fit.usable ? formatSize(fit.usable) : '未知';
    const barPct = fit.ratio ? Math.min(100, Math.round(fit.ratio * 70)) : 0;
    const tag = g.integrated ? '<span class="gbrand intel" style="font-size:9px;padding:0 4px;margin-left:4px">核显·共享内存</span>' : '';
    return `
      <div style="margin-bottom:10px">
        <div class="fit-main">
          ${fitBadgeHtml(fit)}
          <span style="font-size:11px;color:var(--text-tertiary)">${gpuSizeText(g)}${tag}</span>
        </div>
        <div class="fit-desc">${esc(gpuShortName(g))} · 可用 ${usableText} · ${esc(fit.detail)}</div>
        <div class="fit-bar-bg"><div class="fit-bar ${fit.level}" style="width:${barPct}%"></div></div>
      </div>
    `;
  });
  box.innerHTML = `
    <div style="font-size:11px;color:var(--text-tertiary);margin-bottom:8px">模型 ${formatSize(m.size)} · 按每张显卡分别判断</div>
    ${rows.join('')}
  `;
}

function noteFor(m) {
  const raw = state.notes[m.path];
  if (typeof raw === 'string') return { tags: [], note: raw };
  if (raw && typeof raw === 'object') return raw;
  return { tags: [], note: '' };
}

function renderFolders() {
  el.folderList.innerHTML = '';
  state.folders.forEach((folder, index) => {
    const item = document.createElement('div');
    item.className = 'folder-item';
    item.title = folder;
    const name = folder.split(/[\\/]/).filter(Boolean).pop() || folder;
    item.innerHTML = `
      <svg viewBox="0 0 24 24" class="nav-icon"><path d="M4 7h6l2 2h8v10H4z"/></svg>
      <span class="folder-name">${esc(name)}</span>
      <button class="folder-remove" data-index="${index}" title="移除文件夹">&times;</button>
    `;
    item.querySelector('.folder-remove').addEventListener('click', async (e) => {
      e.stopPropagation();
      state.folders.splice(index, 1);
      await ML.saveFolders(state.folders);
      renderFolders();
      await refreshModels();
    });
    el.folderList.appendChild(item);
  });
  el.statFolders.textContent = state.folders.length;
}

function renderArchFilters() {
  const counts = {};
  state.models.forEach((m) => {
    const a = (m.meta && m.meta.architecture) || '未知';
    counts[a] = (counts[a] || 0) + 1;
  });
  const archs = Object.keys(counts).sort();
  el.archList.innerHTML = '';
  const makeItem = (key, label, count, active) => {
    const item = document.createElement('div');
    item.className = 'filter-item' + (active ? ' active' : '');
    item.innerHTML = `<span class="filter-name">${esc(label)}</span><span class="filter-count">${count}</span>`;
    item.addEventListener('click', () => {
      state.arch = key;
      renderArchFilters();
      renderModels();
    });
    el.archList.appendChild(item);
  };
  makeItem('', '所有架构', state.models.length, state.arch === '');
  archs.forEach((a) => makeItem(a, a, counts[a], state.arch === a));
}

function renderQuantOptions() {
  const quants = new Set();
  state.models.forEach((m) => {
    const q = m.meta && m.meta.quantization;
    if (q) quants.add(q);
  });
  const current = state.quant;
  el.quantSelect.innerHTML = '<option value="">全部</option>';
  [...quants].sort().forEach((q) => {
    const opt = document.createElement('option');
    opt.value = q;
    opt.textContent = q;
    el.quantSelect.appendChild(opt);
  });
  el.quantSelect.value = quants.has(current) ? current : '';
  state.quant = el.quantSelect.value;
}

function getVisibleModels() {
  let list = [...state.models];
  if (state.arch) {
    list = list.filter((m) => ((m.meta && m.meta.architecture) || '未知') === state.arch);
  }
  if (state.quant) {
    list = list.filter((m) => m.meta && m.meta.quantization === state.quant);
  }
  if (state.fitOnly) {
    // Hide versions that cannot fit in the fastest discrete GPU at all.
    list = list.filter((m) => {
      const g = state.gpus.find((x) => !x.integrated) || state.gpus[0];
      return g ? assessFitLocal(m.size, g).level !== 'bad' : true;
    });
  }
  if (state.search.trim()) {
    const q = state.search.trim().toLowerCase();
    // Fuzzy: subsequence match ("qwen7b" matches "qwen2.5-7b-instruct")
    const fuzzy = (text) => {
      if (!text) return false;
      const t = text.toLowerCase();
      if (t.includes(q)) return true;
      let qi = 0;
      for (const ch of t) { if (ch === q[qi]) qi++; if (qi === q.length) return true; }
      return false;
    };
    list = list.filter((m) => {
      if (fuzzy(m.name) || fuzzy(m.path) || fuzzy(m.origin)) return true;
      const nm = noteFor(m);
      if (nm.note && fuzzy(nm.note)) return true;
      if (nm.tags && nm.tags.some((t) => fuzzy(t))) return true;
      return false;
    });
  }
  // favorites always pinned to the top; secondary sort by chosen field
  const favFirst = (a, b) => (noteFor(b).favorite ? 1 : 0) - (noteFor(a).favorite ? 1 : 0);
  switch (state.sort) {
    case 'size': list.sort((a, b) => favFirst(a, b) || b.size - a.size); break;
    case 'modified': list.sort((a, b) => favFirst(a, b) || b.modified - a.modified); break;
    case 'context':
      list.sort((a, b) => favFirst(a, b) || ((b.meta && b.meta.contextLength) || 0) - ((a.meta && a.meta.contextLength) || 0));
      break;
    default: list.sort((a, b) => favFirst(a, b) || a.name.localeCompare(b.name, undefined, { numeric: true }));
  }
  if (state.view === 'recent') {
    const byDate = [...list].sort((a, b) => b.modified - a.modified);
    const recentPaths = new Set(byDate.slice(0, 10).map((m) => m.path));
    list = list.filter((m) => recentPaths.has(m.path));
  }
  return list;
}

function renderModels() {
  const list = getVisibleModels();
  el.statCount.textContent = list.length;
  el.countAll.textContent = state.models.length;
  // parse-failure status button (GGUF header parse errors only)
  const parseFails = state.models.filter(m => m.meta && m.meta.ok === false && !m.meta.noHeader).length;
  const pw = document.getElementById('stat-parse-wrap');
  if (pw) {
    pw.style.display = parseFails > 0 ? '' : 'none';
    document.getElementById('stat-parse').textContent = parseFails;
    pw.title = parseFails + ' 个 GGUF 文件解析失败（点此筛选）';
  }

  let totalSize = 0;
  list.forEach((m) => totalSize += m.size);
  el.statSize.textContent = formatSize(totalSize);
  // dashboard extras
  const gpuEl = document.getElementById('stat-gpus');
  if (gpuEl) gpuEl.textContent = state.gpus.length;
  const fmtEl = document.getElementById('stat-formats');
  if (fmtEl) {
    const counts = {};
    state.models.forEach(m => { const t = (m.type || (m.ext ? m.ext.toUpperCase() : 'GGUF')); counts[t] = (counts[t] || 0) + 1; });
    const top = Object.entries(counts).sort((a, b) => b[1] - a[1]).slice(0, 3);
    fmtEl.textContent = top.length ? top.map(([k, v]) => k + ' ' + v).join(' / ') : '-';
    fmtEl.title = '格式分布：' + Object.entries(counts).map(([k, v]) => k + ': ' + v).join(', ');
  }

  if (list.length === 0) {
    el.modelList.style.display = 'none';
    el.emptyState.classList.remove('hidden');
    if (state.models.length === 0) {
      el.emptyTitle.textContent = t('empty.noModels');
      el.emptyDesc.textContent = t('empty.noModelsDesc');
    } else {
      el.emptyTitle.textContent = t('empty.noMatch');
      el.emptyDesc.textContent = t('empty.noMatchDesc');
    }
    return;
  }

  el.modelList.style.display = 'block';
  el.emptyState.classList.add('hidden');
  el.modelList.innerHTML = '';

  list.forEach((m) => {
    const meta = m.meta || {};
    const nm = noteFor(m);
    const badges = [];
    if (nm.favorite) badges.push('<span class="card-tag" style="color:#e6a700">★ 收藏</span>');
    // Variant indicator: same base model name with different quantizations
    const baseName = m.name.replace(/(iq\d[\w_]*|q\d[\w_]*|fp16|fp32|bf16|f16|f32)/ig, '').replace(/[._\-]+$/g, '');
    const variantCount = state.models.filter(x => x !== m && x.name.replace(/(iq\d[\w_]*|q\d[\w_]*|fp16|fp32|bf16|f16|f32)/ig, '').replace(/[._\-]+$/g, '') === baseName).length;
    if (variantCount > 0) badges.push(`<span class="card-tag" title="同模型有其他量化版本">${variantCount + 1} 个变体</span>`);
    if (m.origin) badges.push(`<span class="card-tag" title="来自 ${esc(m.origin)}">${esc(m.origin)}</span>`);
    if (m.type && m.type !== 'GGUF') badges.push(`<span class="card-tag">${esc(m.type)}</span>`);
    if (state.cols.quant && meta.quantization) badges.push(`<span class="card-tag quant">${esc(meta.quantization)}</span>`);
    if (state.cols.arch && meta.architecture) badges.push(`<span class="card-tag">${esc(meta.architecture)}</span>`);
    if (state.cols.ctx && meta.contextLength) badges.push(`<span class="card-tag ctx">${Math.round(meta.contextLength / 1024)}K 上下文</span>`);
    const param = formatParamCount(meta.parameterCount);
    if (state.cols.params && param) badges.push(`<span class="card-tag">${esc(param)} 参数</span>`);
    if (nm.tags && nm.tags.length) {
      nm.tags.forEach((t) => badges.push(`<span class="card-tag usertag">${esc(t)}</span>`));
    }
    const fit = assessFitLocal(m.size);
    badges.push(fitBadgeHtml(fit));

    const card = document.createElement('div');
    card.className = 'model-card';
    card.innerHTML = `
      <div class="model-icon">${esc(iconLetters(m.name))}</div>
      <div class="model-info">
        <div class="model-name" title="${esc(m.name)}">${esc(m.name)}</div>
        <div class="model-meta">
          <span><svg viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 9h18"/></svg>${formatSize(m.size)}</span>
          <span><svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>${formatDate(m.modified)}</span>
        </div>
        ${badges.length ? `<div class="card-badges">${badges.join('')}</div>` : ''}
        ${nm.note ? `<div class="card-note">${esc(nm.note)}</div>` : ''}
        <div class="model-path" title="${esc(m.path)}">${esc(m.path)}</div>
      </div>
      <div class="model-actions">
        <button class="action-btn" data-action="detail" data-path="${esc(m.path)}" title="查看详情">
          <svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="M12 11v5M12 8h.01"/></svg>
        </button>
        <button class="action-btn" data-action="folder" data-path="${esc(m.path)}" title="在文件夹中显示">
          <svg viewBox="0 0 24 24"><path d="M4 7h6l2 2h8v10H4z"/></svg>
        </button>
        <button class="action-btn" data-action="copy" data-path="${esc(m.path)}" title="复制完整路径">
          <svg viewBox="0 0 24 24"><rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"/></svg>
        </button>
      </div>
    `;
    card.querySelectorAll('.action-btn').forEach((btn) => {
      btn.addEventListener('click', async (e) => {
        e.stopPropagation();
        const p = btn.getAttribute('data-path');
        const action = btn.getAttribute('data-action');
        if (action === 'detail') {
          openDrawer(p);
          return;
        }
        try {
          if (action === 'folder') {
            const ok = await ML.showInFolder(p);
            if (!ok) showToast('文件夹打开失败，路径可能已失效');
          } else {
            await ML.copyText(p);
            showToast('路径已复制到剪贴板');
          }
        } catch (err) {
          showToast('操作失败：' + (err && err.message ? err.message : '未知错误'));
        }
      });
    });
    card.addEventListener('click', () => openDrawer(m.path));
    el.modelList.appendChild(card);
  });
}

// ---- Detail drawer ----
function findModel(p) {
  return state.models.find((m) => m.path === p) || null;
}

// Display-only command preview. The real engine launch uses spawn(exe, args[])
// in engine.js (never a concatenated command line), so spaces / CJK paths are safe.
function quoteWinArg(arg) {
  const s = String(arg);
  return /^[\w.\-]+$/.test(s) ? s : '"' + s.replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
}
function buildCommands(m) {
  const ctx = (m.meta && m.meta.contextLength) || 4096;
  const serverArgs = ['llama-server', '-m', m.path, '--ctx-size', String(ctx)].map(quoteWinArg).join(' ');
  const ollamaArgs = ['ollama', 'create', 'mymodel', '-f', 'Modelfile'].map(quoteWinArg).join(' ');
  return {
    server: serverArgs,
    ollama: ollamaArgs + '  # Modelfile: FROM ' + quoteWinArg(m.path),
    // Cross-runner reuse: LM Studio can add this file by absolute path with no copy,
    // so several runtimes share one set of weights instead of duplicating disk space.
    shared: m.path,
  };
}

// ---- Runtime detection / one-click launch ----
let detectedRuntimes = null;
async function renderRuntimes(m) {
  const box = document.getElementById('runtime-list');
  if (!box) return;
  if (!detectedRuntimes) {
    try { detectedRuntimes = await ML.detectRuntimes(); } catch (_) { detectedRuntimes = []; }
  }
  // Detection can take a while; if the drawer moved to another model (or was
  // closed) while we waited, don't paint stale launch buttons into its list.
  if (!state.currentModel || state.currentModel.path !== m.path) return;
  const isGGUF = /\.gguf$/i.test(m.name);
  if (!isGGUF) {
    box.innerHTML = '<div class="cmd-hint">该格式不能直接用运行时加载，仅 GGUF 支持一键启动。</div>';
    return;
  }
  box.innerHTML = '';
  detectedRuntimes.forEach(rt => {
    const row = document.createElement('div');
    row.style.cssText = 'display:flex;align-items:center;gap:8px;padding:6px 8px;background:var(--hover-bg);border-radius:6px';
    const status = rt.found
      ? '<span style="color:#2e9e5b;font-size:11px">● 已安装</span>'
      : '<span style="color:var(--text-tertiary);font-size:11px">○ 未安装</span>';
    const label = document.createElement('span');
    label.style.cssText = 'flex:1;font-size:12px';
    label.innerHTML = '<b>' + esc(rt.name) + '</b> ' + status;
    row.appendChild(label);
    const btn = document.createElement('button');
    btn.className = 'secondary-btn small-btn';
    btn.textContent = rt.found ? '一键启动' : '下载';
    btn.addEventListener('click', async () => {
      if (!rt.found) {
        await ML.openExternal(rt.hint);
        showToast('已在浏览器打开 ' + rt.name + ' 下载页');
        return;
      }
      btn.disabled = true; btn.textContent = t('chat.starting');
      const ctx = (m.meta && m.meta.contextLength) || 4096;
      const r = await ML.launchModel(rt.key, m.path, { ctx, name: m.name.replace(/\.gguf$/i, '').replace(/[^a-zA-Z0-9_-]/g, '-').toLowerCase() });
      btn.disabled = false; btn.textContent = '一键启动';
      if (r.ok) showToast(rt.name + ' 已启动' + (r.imported ? '（已导入为 ' + r.modelName + '）' : '') + ' PID ' + r.pid);
      else if (r.needsManual) { await ML.copyText(r.command); showToast('需手动执行，命令已复制：' + r.command); }
      else showToast('启动失败：' + (r.error || '未知错误'));
    });
    row.appendChild(btn);
    box.appendChild(row);
  });
}

function openDrawer(filePath) {
  const m = findModel(filePath);
  if (!m) return;
  state.currentModel = m;
  const meta = m.meta || {};
  const nm = noteFor(m);

  el.drawerTitle.textContent = m.name;
  el.drawerTitle.title = m.name;
  el.drawerArchBadge.textContent = meta.architecture || '未知架构';
  el.detailTags.value = (nm.tags || []).join(', ');
  el.detailNote.value = nm.note || '';
  document.getElementById('btn-favorite').textContent = nm.favorite ? '★ 已收藏' : '☆ 收藏';
  el.detailPath.textContent = m.path;
  el.detailSha.textContent = '';
  el.detailSha.removeAttribute('data-cmd');
  const shardsEl = document.getElementById('detail-shards');
  if (shardsEl) shardsEl.textContent = '';
  const shardSection = document.getElementById('detail-shard-section');
  if (shardSection) shardSection.style.display = /\.safetensors$/i.test(m.name) ? '' : 'none';

  const cells = [
    ['文件名', m.name],
    ['文件大小', formatSize(m.size)],
    ['量化类型', meta.quantization || '未知'],
    ['GGUF 版本', meta.version || '未知'],
    ['上下文长度', meta.contextLength ? meta.contextLength.toLocaleString() : '未知'],
    ['参数量', formatParamCount(meta.parameterCount) || '未知'],
    ['词表大小', meta.vocabSize ? meta.vocabSize.toLocaleString() : '未知'],
    ['模型名称', meta.name || '未知'],
    ['张量数量', meta.tensorCount != null ? meta.tensorCount : '未知'],
    ['块数', meta.blockCount != null ? meta.blockCount : '未知'],
  ];
  el.detailGrid.innerHTML = cells.map(([k, v]) => `
    <div class="detail-cell"><div class="k">${esc(k)}</div><div class="v">${esc(v)}</div></div>
  `).join('');

  // VRAM fit — show assessment for EVERY detected GPU
  renderFitForModel(m);

  renderRuntimes(m); // async, fills the quick-launch section

  const cmd = buildCommands(m);
  el.cmdLlamaserver.textContent = cmd.server;
  el.cmdOllama.textContent = cmd.ollama;
  el.cmdLlamaserver.setAttribute('data-cmd', cmd.server);
  el.cmdOllama.setAttribute('data-cmd', cmd.ollama);
  if (el.cmdShared) {
    el.cmdShared.textContent = cmd.shared;
    el.cmdShared.setAttribute('data-cmd', cmd.shared);
    el.cmdShared.title = cmd.shared;
  }

  el.drawer.classList.remove('hidden');
  el.drawerOverlay.classList.remove('hidden');
}

function closeDrawer() {
  el.drawer.classList.add('hidden');
  el.drawerOverlay.classList.add('hidden');
  state.currentModel = null;
}

async function refreshModels() {
  el.statusText.textContent = '扫描中...';
  el.btnRefresh.classList.add('spinning');
  try {
    state.models = await ML.scanModels(state.folders);
    renderArchFilters();
    renderQuantOptions();
    renderModels();
    el.statusText.textContent = '就绪';
  } catch (err) {
    el.statusText.textContent = '错误';
    showToast('扫描失败');
  } finally {
    el.btnRefresh.classList.remove('spinning');
  }
}

async function addFolder() {
  const dir = await ML.pickDirectory();
  if (!dir) return;
  if (!state.folders.includes(dir)) {
    state.folders.push(dir);
    await ML.saveFolders(state.folders);
    renderFolders();
  }
  await refreshModels();
}

// ---- Event bindings ----
document.getElementById('btn-add-folder').addEventListener('click', addFolder);
document.getElementById('btn-empty-add').addEventListener('click', addFolder);
el.btnRefresh.addEventListener('click', refreshModels);

el.searchInput.addEventListener('input', (e) => {
  state.search = e.target.value;
  renderModels();
});

el.sortSelect.addEventListener('change', (e) => {
  state.sort = e.target.value;
  renderModels();
});

el.quantSelect.addEventListener('change', (e) => {
  state.quant = e.target.value;
  renderModels();
});

document.querySelectorAll('.nav-item').forEach((item) => {
  item.addEventListener('click', () => {
    document.querySelectorAll('.nav-item').forEach((n) => n.classList.remove('active'));
    item.classList.add('active');
    state.view = item.getAttribute('data-view');
    // POLISH v9: let CSS switch the shell layout per view (icon rail in chat).
    document.body.dataset.view = state.view;
    el.libraryView.classList.add('hidden');
    el.downloadView.classList.add('hidden');
    el.chatView.classList.add('hidden');
    const toolsView = document.getElementById('tools-view');
    if (toolsView) toolsView.classList.add('hidden');
    const notesView = document.getElementById('notes-view');
    if (notesView) notesView.classList.add('hidden');
    const developerView = document.getElementById('developer-view');
    if (developerView) developerView.classList.add('hidden');
    const memoryView = document.getElementById('memory-view');
    if (memoryView) memoryView.classList.add('hidden');
    const schedulerView = document.getElementById('scheduler-view');
    if (schedulerView) schedulerView.classList.add('hidden');
    if (state.view === 'memory') {
      if (memoryView) { memoryView.classList.remove('hidden'); initMemoryView(); }
    } else if (state.view === 'developer') {
      if (developerView) {
        developerView.classList.remove('hidden');
        initDeveloperView();
      }
    } else if (state.view === 'download') {
      el.downloadView.classList.remove('hidden');
    } else if (state.view === 'chat') {
      el.chatView.classList.remove('hidden');
      initChatView();
    } else if (state.view === 'tools') {
      if (toolsView) {
        toolsView.classList.remove('hidden');
        initToolsView();
      }
    } else if (state.view === 'notes') {
      if (notesView) {
        notesView.classList.remove('hidden');
        initNotesView();
      }
    } else if (state.view === 'scheduler') {
      if (schedulerView) {
        schedulerView.classList.remove('hidden');
        // Renderer-side panel lives in scheduler.js; degrade safely if it is missing.
        if (typeof window.initSchedulerView === 'function') {
          try { window.initSchedulerView(); } catch (_) {}
        }
      }
    } else {
      el.libraryView.classList.remove('hidden');
      renderModels();
    }
  });
});

// POLISH v9 — Cherry-style icon rail: settings shortcut.
(function () {
  const b = document.getElementById('rail-settings');
  if (b) b.addEventListener('click', () => { if (typeof openSettings === 'function') openSettings(); });
})();

document.getElementById('drawer-close').addEventListener('click', closeDrawer);
el.drawerOverlay.addEventListener('click', closeDrawer);

document.getElementById('btn-favorite').addEventListener('click', async () => {
  if (!state.currentModel) return;
  const nm = noteFor(state.currentModel);
  nm.favorite = !nm.favorite;
  const ok = await ML.saveNote(state.currentModel.path, nm);
  if (ok) {
    state.notes[state.currentModel.path] = nm;
    document.getElementById('btn-favorite').textContent = nm.favorite ? '★ 已收藏' : '☆ 收藏';
    showToast(nm.favorite ? '已收藏（置顶显示）' : '已取消收藏');
    renderModels();
  }
});
document.getElementById('btn-rename').addEventListener('click', async () => {
  if (!state.currentModel) return;
  const cur = state.currentModel.name;
  const next = prompt('重命名文件（保留扩展名）：', cur);
  if (!next || next === cur) return;
  const r = await ML.renameModelFile(state.currentModel.path, next);
  if (r.ok) { showToast('已重命名'); state.currentModel.path = r.path; state.currentModel.name = r.path.split('\\').pop().split('/').pop(); await refreshModels(); }
  else showToast('重命名失败：' + r.error);
});

document.getElementById('btn-move').addEventListener('click', async () => {
  if (!state.currentModel) return;
  const dir = await ML.pickDirectory();
  if (!dir) return;
  const oldPath = state.currentModel.path;
  const r = await ML.moveModelFiles([oldPath], dir);
  if (r.ok && r.moved.length) {
    showToast('已移动到：' + dir);
    await refreshModels();
    // The drawer still held the old path; tags/favorite writes after a move
    // would target a file that no longer exists. Re-point at the new path.
    if (state.currentModel && state.currentModel.path === oldPath) {
      const moved = findModel(r.moved[0]);
      if (moved) openDrawer(moved.path); else closeDrawer();
    }
  } else showToast('移动失败：' + (r.errors?.join('; ') || r.error || '未知错误'));
});

document.getElementById('btn-save-note').addEventListener('click', async () => {
  if (!state.currentModel) return;
  const tags = el.detailTags.value.split(/[,，]/).map((s) => s.trim()).filter(Boolean);
  const note = el.detailNote.value.trim();
  // Carry favorite through tag/note saves; otherwise the ★ silently vanished.
  const payload = { tags, note, favorite: !!noteFor(state.currentModel).favorite };
  const ok = await ML.saveNote(state.currentModel.path, payload);
  if (ok) {
    state.notes[state.currentModel.path] = payload;
    showToast('标签和备注已保存');
    renderModels();
  } else {
    showToast('保存失败');
  }
});

document.querySelectorAll('.cmd-copy').forEach((btn) => {
  btn.addEventListener('click', async () => {
    const target = document.getElementById('cmd-' + btn.getAttribute('data-cmd'));
    const text = target ? target.getAttribute('data-cmd') : '';
    if (!text) return;
    await ML.copyText(text);
    showToast('命令已复制到剪贴板');
  });
});

// ---- Export CSV ----
async function exportCsv() {
  const list = getVisibleModels();
  if (!list.length) {
    showToast('当前没有可导出的模型');
    return;
  }
  const rows = list.map((m) => {
    const meta = m.meta || {};
    const nm = noteFor(m);
    return {
      name: m.name,
      size: m.size,
      sizeText: formatSize(m.size),
      dateText: new Date(m.modified).toLocaleString('zh-CN'),
      path: m.path,
      architecture: meta.architecture || '',
      quantization: meta.quantization || '',
      contextLength: meta.contextLength || '',
      parameterCount: meta.parameterCount || '',
      tags: (nm.tags || []).join(' / '),
      note: nm.note || '',
    };
  });
  const result = await ML.exportCsv(rows);
  if (result.canceled) return;
  if (result.ok) showToast('清单已导出：' + result.path);
  else showToast('导出失败：' + (result.error || '未知错误'));
}

// ---- About dialog ----
async function openAbout() {
  try {
    const info = await ML.getAppInfo();
    el.aboutVersion.textContent = '版本 ' + info.version;
    el.aboutDetails.innerHTML = `
      Electron ${esc(info.electron)} · Node ${esc(info.node)} · Chromium ${esc(info.chrome)}<br />
      平台：${esc(info.platform)}<br />
      本地解析 GGUF 元数据，不上传任何数据
    `;
  } catch (err) {
    el.aboutVersion.textContent = '版本 1.2.0';
  }
  el.aboutModal.classList.remove('hidden');
}

// ---- Settings dialog ----
function renderSettingsFolders() {
  el.settingsFolders.innerHTML = '';
  if (!state.folders.length) {
    el.settingsFolders.innerHTML = '<div class="cmd-hint">尚未添加任何文件夹</div>';
    return;
  }
  state.folders.forEach((f, i) => {
    const item = document.createElement('div');
    item.className = 'settings-folder-item';
    const name = f.split(/[\\/]/).filter(Boolean).pop() || f;
    item.innerHTML = `<span title="${esc(f)}">${esc(name)}</span><button data-index="${i}" title="移除">&times;</button>`;
    item.querySelector('button').addEventListener('click', async (e) => {
      state.folders.splice(Number(e.target.getAttribute('data-index')), 1);
      await ML.saveFolders(state.folders);
      renderFolders();
      renderSettingsFolders();
      await refreshModels();
    });
    el.settingsFolders.appendChild(item);
  });
}

async function openSettings() {
  renderSettingsFolders();
  renderSettingsGpus();
  renderBrandLegend();
  try {
    const settings = await ML.loadSettings();
    if (settings && settings.scanDepth) el.settingsDepth.value = String(settings.scanDepth);
    const ex = document.getElementById('settings-excludes');
    if (ex && settings && settings.scanExcludes) ex.value = settings.scanExcludes;
    const hasToken = await ML.hasSecret('hfToken');
    el.settingsHfToken.value = '';
    el.settingsTokenStatus.textContent = hasToken ? '状态：已保存 Token（留空并保存可清除）' : '状态：未设置';
    el.settingsProxy.value = settings.proxy || '';
    el.settingsConflict.value = settings.conflict || 'skip';
    el.settingsConcurrent.value = String(settings.concurrent || 2);
    if (el.settingsThreads) el.settingsThreads.value = String(settings.downloadThreads || 8);
    const autoWebEl = document.getElementById('settings-auto-web');
    if (autoWebEl) autoWebEl.checked = settings.autoWebForFacts !== false;
    chatState.autoWebForFacts = settings.autoWebForFacts !== false;
    maxConcurrent = settings.concurrent || 2;
    const theme = settings.theme || 'light';
    document.getElementById('settings-theme').value = theme;
    applyTheme(theme);
    const lang = settings.lang || 'zh';
    document.getElementById('settings-lang').value = lang;
    applyLanguage(lang);
    state.cols = settings.cols || state.cols;
    document.getElementById('col-arch').checked = state.cols.arch !== false;
    document.getElementById('col-quant').checked = state.cols.quant !== false;
    document.getElementById('col-ctx').checked = state.cols.ctx !== false;
    document.getElementById('col-params').checked = state.cols.params !== false;
  } catch (e) { /* keep default */ }
  refreshApiStatus();
  if (typeof refreshEnginePanel === 'function') refreshEnginePanel();
  if (typeof refreshProviderList === 'function') refreshProviderList();
  if (typeof refreshKbStats === 'function') refreshKbStats();
  el.settingsModal.classList.remove('hidden');
}

// Populate the chat backend selector with saved cloud providers. Defined as a
// function so provider add/remove can refresh it without a full reload.
async function refreshChatBackendOptions() {
  const sel = document.getElementById('chat-backend-pref');
  if (!sel) return;
  try {
    const settings = await ML.loadSettings();
    const providers = (settings && settings.providers) || [];
    // Remove any previously injected provider options.
    Array.from(sel.querySelectorAll('option[data-provider]')).forEach((o) => o.remove());
    for (const p of providers) {
      const opt = document.createElement('option');
      opt.value = 'provider:' + p.id;
      opt.setAttribute('data-provider', '1');
      opt.textContent = '☁ ' + p.name;
      sel.appendChild(opt);
    }
  } catch (_) {}
}
if (typeof refreshChatBackendOptions === 'function') refreshChatBackendOptions();

// ---- API server UI ----
async function refreshApiStatus() {
  if (!ML.apiServerStatus || !el.apiStatus) return;
  try {
    const s = await ML.apiServerStatus();
    if (!s || !s.ok) { el.apiStatus.textContent = '状态读取失败'; return; }
    el.apiEnabled.checked = !!s.enabled;
    el.apiLan.checked = !!s.lan;
    el.apiPort.value = String(s.port || 1234);
    el.apiToken.textContent = s.token || '-';
    let txt = s.running ? '● 运行中' : '○ 已停止';
    if (s.error) txt += ' · ' + s.error;
    el.apiStatus.textContent = txt;
    el.apiUrls.innerHTML = '';
    if (s.running) {
      const add = (label, url) => {
        const d = document.createElement('div');
        d.className = 'api-url-line';
        d.innerHTML = '<span class="cmd-hint">' + esc(label) + '</span><code>' + esc(url) + '</code>';
        el.apiUrls.appendChild(d);
      };
      add('本机', s.localUrl + '/v1');
      (s.lanUrls || []).forEach((u) => add('局域网', u + '/chat'));
    }
  } catch (e) { el.apiStatus.textContent = '状态读取失败: ' + e.message; }
}

if (document.getElementById('api-save')) {
  document.getElementById('api-save').addEventListener('click', async () => {
    const cfg = {
      enabled: el.apiEnabled.checked,
      lan: el.apiLan.checked,
      port: Number(el.apiPort.value),
    };
    try {
      const r = await ML.apiServerConfigure(cfg);
      if (r && r.ok) {
        showToast(cfg.enabled ? 'API 服务器已启动' : 'API 服务器已关闭');
        await refreshApiStatus();
      } else {
        showToast('启动失败：' + ((r && r.error) || '未知错误'));
        await refreshApiStatus();
      }
    } catch (e) { showToast('保存失败: ' + e.message); }
  });
}
if (document.getElementById('api-regen')) {
  document.getElementById('api-regen').addEventListener('click', async () => {
    try {
      const r = await ML.apiServerTokenRegenerate();
      if (r && r.ok) { el.apiToken.textContent = r.token; showToast('令牌已重置，旧令牌立即失效'); await refreshApiStatus(); }
    } catch (e) { showToast('重置失败: ' + e.message); }
  });
}
if (document.getElementById('api-copy')) {
  document.getElementById('api-copy').addEventListener('click', async () => {
    try {
      const s = await ML.apiServerStatus();
      const url = (s.lanUrls && s.lanUrls[0]) || s.localUrl;
      // Universal OpenAI-compatible config: works in Cherry Studio / Continue /
      // Cursor / curl — they all want the same three fields.
      const base = String(url || 'http://127.0.0.1:1234').replace(/\/+$/, '');
      const text = [
        'Base URL: ' + base + '/v1',
        'API Key: ' + s.token,
        'Model: (任意名称，或 skill:<技能名> 触发技能)',
        '',
        '# Cherry Studio / Continue / Cursor 里新建 OpenAI 兼容供应商，粘贴上面三项即可。',
        '# curl 测试：curl ' + base + '/v1/chat/completions -H "Authorization: Bearer ' + s.token + '" -H "Content-Type: application/json" -d \'{"model":"local","messages":[{"role":"user","content":"你好"}]}\'',
      ].join('\n');
      if (navigator.clipboard && navigator.clipboard.writeText) await navigator.clipboard.writeText(text);
      showToast('通用 API 配置已复制（含 curl 示例）');
    } catch (e) { showToast('复制失败: ' + e.message); }
  });
}

// ---- Developer view (server / endpoints / loaded model / logs) ------------
// Real endpoints served by api-server.js. Kept in one place so the on-screen
// list can never drift from what the backend actually accepts.
const DEV_ENDPOINTS = [
  { method: 'GET', path: '/v1/models', descKey: 'dev.ep.models' },
  { method: 'POST', path: '/v1/chat/completions', descKey: 'dev.ep.chat' },
  { method: 'POST', path: '/v1/completions', descKey: 'dev.ep.completions' },
  { method: 'POST', path: '/v1/embeddings', descKey: 'dev.ep.embeddings' },
  { method: 'GET', path: '/v1/skills', descKey: 'dev.ep.skills' },
  { method: 'POST', path: '/v1/skills/invoke', descKey: 'dev.ep.invoke' },
];

let devInitialized = false;

function devCopy(text) {
  if (!text) return Promise.resolve();
  if (navigator.clipboard && navigator.clipboard.writeText) return navigator.clipboard.writeText(text);
  return Promise.reject(new Error('clipboard unavailable'));
}

function renderDevEndpoints() {
  const box = document.getElementById('dev-endpoints');
  if (!box || box.childElementCount) return;
  for (const ep of DEV_ENDPOINTS) {
    const row = document.createElement('div');
    row.className = 'dev-endpoint';
    const m = document.createElement('span');
    m.className = 'dev-method dev-method-' + ep.method.toLowerCase();
    m.textContent = ep.method;
    const p = document.createElement('span');
    p.className = 'dev-ep-path';
    p.textContent = ep.path;
    const d = document.createElement('span');
    d.className = 'dev-ep-desc';
    d.setAttribute('data-i18n', ep.descKey);
    d.textContent = t(ep.descKey);
    row.appendChild(m); row.appendChild(p); row.appendChild(d);
    box.appendChild(row);
  }
}

async function refreshDeveloperStatus() {
  const badge = document.getElementById('dev-server-badge');
  const baseUrl = document.getElementById('dev-base-url');
  const tokenEl = document.getElementById('dev-token');
  const scope = document.getElementById('dev-scope');
  const toggle = document.getElementById('dev-toggle');
  const errorEl = document.getElementById('dev-error');
  const modelEl = document.getElementById('dev-model');
  if (!badge) return;
  let s;
  try { s = await ML.apiServerStatus(); }
  catch (e) {
    if (errorEl) { errorEl.textContent = t('dev.server') + ': ' + e.message; errorEl.classList.remove('hidden'); }
    return;
  }
  if (!s || !s.ok) {
    if (errorEl) { errorEl.textContent = (s && s.error) || '状态读取失败'; errorEl.classList.remove('hidden'); }
    return;
  }
  const running = !!s.running;
  badge.textContent = t(running ? 'dev.started' : 'dev.stopped');
  badge.classList.toggle('dev-badge-on', running);
  badge.classList.toggle('dev-badge-off', !running);
  if (baseUrl) baseUrl.textContent = running ? (s.localUrl + '/v1') : '-';
  if (tokenEl) tokenEl.textContent = s.token || '-';
  if (scope) scope.textContent = t(s.lan ? 'dev.scopeLan' : 'dev.scopeLocal');
  if (toggle) toggle.textContent = t(s.enabled ? 'dev.stop' : 'dev.start');
  if (errorEl) {
    if (s.error) { errorEl.textContent = s.error; errorEl.classList.remove('hidden'); }
    else errorEl.classList.add('hidden');
  }
  // Loaded model from the engine status embedded in apiServerStatus().
  if (modelEl) {
    const eng = s.engine || {};
    if (eng.running) {
      modelEl.className = 'dev-model-grid';
      modelEl.innerHTML = '';
      const put = (label, value) => {
        const wrap = document.createElement('span');
        const b = document.createElement('b');
        b.textContent = label + ': ';
        wrap.appendChild(b);
        wrap.appendChild(document.createTextNode(String(value)));
        modelEl.appendChild(wrap);
      };
      put(t('dev.modelName'), eng.model || eng.label || 'local');
      if (eng.backend) put(t('dev.backend'), eng.backend);
      if (eng.ctx) put(t('dev.context'), eng.ctx);
      if (eng.gpuLayers) put(t('dev.gpuLayers'), eng.gpuLayers);
    } else {
      modelEl.className = 'dev-model-empty';
      modelEl.textContent = t('dev.noModel');
    }
  }
}

async function refreshDeveloperLogs() {
  const box = document.getElementById('dev-logs');
  const fileEl = document.getElementById('dev-log-file');
  if (!box || !ML.devLogs) return;
  try {
    const r = await ML.devLogs({ limit: 120 });
    if (!r || !r.ok) { box.textContent = (r && r.error) || t('dev.noLogs'); return; }
    if (fileEl) fileEl.textContent = r.file || '';
    box.textContent = (r.lines && r.lines.length) ? r.lines.join('\n') : t('dev.noLogs');
    box.scrollTop = box.scrollHeight;
  } catch (e) { box.textContent = t('dev.noLogs') + ': ' + e.message; }
}

// ===== Smart routing config =============================================
let routeSettings = { enabled: false, fast: '__engine__', strong: '__engine__', fallback: '__engine__', threshold: 3 };

// Settings are loaded async; a lightweight cache lets the <select> render
// helpers stay synchronous. Refreshed every time the dev view opens.
let _devSettingsCache = null;
function routeOptions() {
  const s = _devSettingsCache || {};
  const providers = s.providers || [];
  const opts = [{ v: '__engine__', label: t('route.localEngine') || '本机已加载模型' }];
  for (const p of providers) {
    opts.push({ v: String(p.id), label: (p.name || p.id) + (p.model ? ' · ' + p.model : '') });
  }
  return opts;
}

function fillRouteSelect(el, selected) {
  if (!el) return;
  const opts = routeOptions(selected);
  el.innerHTML = '';
  for (const o of opts) {
    const option = document.createElement('option');
    option.value = o.v; option.textContent = o.label;
    if (o.v === selected) option.selected = true;
    el.appendChild(option);
  }
}

async function refreshRoutePanel() {
  try {
    const s = await ML.loadSettings();
    _devSettingsCache = s || {};
    routeSettings = Object.assign({}, routeSettings, (s && s.router) || {});
  } catch (_) {}
  const enabledEl = document.getElementById('route-enabled');
  const fastEl = document.getElementById('route-fast');
  const strongEl = document.getElementById('route-strong');
  const fallbackEl = document.getElementById('route-fallback');
  const thEl = document.getElementById('route-threshold');
  const thVal = document.getElementById('route-threshold-val');
  if (enabledEl) enabledEl.checked = !!routeSettings.enabled;
  fillRouteSelect(fastEl, routeSettings.fast);
  fillRouteSelect(strongEl, routeSettings.strong);
  fillRouteSelect(fallbackEl, routeSettings.fallback || '__engine__');
  if (thEl) thEl.value = String(routeSettings.threshold || 3);
  if (thVal) thVal.textContent = String(routeSettings.threshold || 3);
  updateRoutePreview();
  refreshRouteDiag();
}

// Live routing diagnostics: which tier actually fired, and whether a provider
// is currently held back by the circuit breaker.
async function refreshRouteDiag() {
  const box = document.getElementById('route-diag');
  if (!box || !ML.apiRequestLog) return;
  try {
    const r = await ML.apiRequestLog({ limit: 1 });
    const routing = (r && r.routing) || {};
    const tiers = routing.lastTier || {};
    const health = routing.health || {};
    const open = Object.keys(health).filter((k) => health[k] && health[k].until && health[k].until > Date.now());
    const bits = [];
    bits.push((t('route.diagFast') || '简单') + ': ' + (tiers.fast || 0));
    bits.push((t('route.diagStrong') || '复杂') + ': ' + (tiers.strong || 0));
    if (open.length) bits.push((t('route.circuit') || '熔断中') + ': ' + open.join(', '));
    box.textContent = bits.join('  ·  ');
    box.classList.toggle('dev-route-diag-warn', open.length > 0);
  } catch (_) { /* best effort */ }
}

function updateRoutePreview() {
  const preview = document.getElementById('route-preview');
  if (!preview) return;
  const nameOf = (v) => {
    if (!v || v === '__engine__') return t('route.localEngine') || '本机模型';
    const list = ((_devSettingsCache || {}).providers) || [];
    const p = list.find((x) => String(x.id) === String(v));
    return p ? (p.name || p.id) : String(v);
  };
  preview.textContent = (t('route.preview') || '简单 → {fast} ｜ 复杂 → {strong}')
    .replace('{fast}', nameOf((document.getElementById('route-fast') || {}).value))
    .replace('{strong}', nameOf((document.getElementById('route-strong') || {}).value));
}

function saveRoutePanel() {
  const enabled = !!(document.getElementById('route-enabled') || {}).checked;
  const fast = (document.getElementById('route-fast') || {}).value || '__engine__';
  const strong = (document.getElementById('route-strong') || {}).value || '__engine__';
  const fallback = (document.getElementById('route-fallback') || {}).value || '__engine__';
  const threshold = Number((document.getElementById('route-threshold') || {}).value) || 3;
  (async () => {
    try {
      const s = await ML.loadSettings();
      s.router = { enabled, fast, strong, fallback, threshold };
      await ML.saveSettings(s);
      routeSettings = s.router;
      showToast(t('route.saved') || '路由配置已保存');
    } catch (e) { showToast(e.message); }
  })();
}

// ===== Skill-as-API workflow ============================================
async function renderDevSkills() {
  const box = document.getElementById('dev-skill-list');
  if (!box) return;
  let skills = [];
  try { skills = JSON.parse(localStorage.getItem('modellodge.customSkills') || '[]'); } catch (_) {}
  if (!Array.isArray(skills)) skills = [];
  box.innerHTML = '';
  if (!skills.length) {
    const empty = document.createElement('div');
    empty.className = 'dev-skill-empty';
    empty.textContent = t('skillapi.empty') || '还没有技能。到「工作工具箱 → 我的技能」新增，保存后会自动出现在这里。';
    box.appendChild(empty);
    return;
  }
  let usage = {};
  if (ML && ML.apiRequestLog) {
    try {
      const r = await ML.apiRequestLog({ limit: 1 });
      usage = (r && r.stats && r.stats.bySkill) || {};
    } catch (_) {}
  }
  for (const sk of skills) {
    if (!sk || typeof sk.prompt !== 'string') continue;
    const id = 'skill:' + (sk.name || 'skill');
    const row = document.createElement('div');
    row.className = 'dev-skill-item';
    const name = document.createElement('code');
    name.textContent = id;
    const desc = document.createElement('span');
    desc.textContent = sk.desc || '';
    const vars = [];
    if (/\{\{input\}\}/i.test(sk.prompt)) vars.push('input');
    const vm = sk.prompt.match(/\{\{args\.([a-z0-9_\u4e00-\u9fa5]+)\}\}/gi) || [];
    for (const v of vm) vars.push(v.slice(2, -2).replace(/^args\./, ''));
    if (vars.length) {
      const tag = document.createElement('span');
      tag.className = 'dev-skill-vars';
      tag.textContent = vars.slice(0, 3).map((v) => '{{' + v + '}}').join(' ');
      desc.appendChild(tag);
    }
    const calls = document.createElement('span');
    calls.className = 'dev-skill-calls';
    calls.textContent = (usage[id] || 0) + (t('skillapi.calls') || ' 次调用');
    const copy = document.createElement('button');
    copy.className = 'dev-mini-btn';
    copy.textContent = t('dev.copy') || '复制';
    copy.addEventListener('click', async () => {
      try { await devCopy(id); showToast(t('dev.toastCopied')); }
      catch (e) { showToast(t('dev.copyFail')); }
    });
    row.appendChild(name); row.appendChild(desc); row.appendChild(calls); row.appendChild(copy);
    box.appendChild(row);
  }
}

// ===== Live request dashboard ===========================================
function fmtTime(ts) {
  try {
    const d = new Date(ts);
    return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0') + ':' + String(d.getSeconds()).padStart(2, '0');
  } catch (_) { return '-'; }
}

function renderReqTimeline(timeline) {
  const box = document.getElementById('req-timeline');
  if (!box || !Array.isArray(timeline)) return;
  const max = Math.max(1, ...timeline.map((b) => b.count));
  box.innerHTML = '';
  for (const b of timeline) {
    const bar = document.createElement('div');
    bar.className = 'req-bar' + (b.fail ? ' req-bar-fail' : '');
    bar.style.height = Math.max(3, Math.round((b.count / max) * 34)) + 'px';
    bar.title = new Date(b.at).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })
      + ' · ' + b.count + (b.fail ? ' · fail ' + b.fail : '');
    box.appendChild(bar);
  }
}

function showReqDetail(it) {
  const box = document.getElementById('req-detail');
  if (!box) return;
  box.innerHTML = '';
  box.classList.remove('hidden');
  const title = document.createElement('div');
  title.className = 'req-detail-title';
  title.textContent = fmtTime(it.at) + ' · ' + it.client + ' · ' + (it.model || '-');
  box.appendChild(title);
  const rows = [
    [t('req.route') || '实际路由', (it.route || 'default') + (it.attempt > 1 ? ' (retry ' + it.attempt + ')' : '')],
    [t('req.tier') || '分层', (it.tier || '-') + (it.reason ? ' · ' + it.reason : '')],
    [t('req.tokens') || 'Token', (it.promptTokens || 0) + ' / ' + (it.completionTokens || 0)
      + (it.tokensEstimated ? ' (est ' + it.tokensEstimated + ')' : '')],
    [t('req.latency') || '耗时', (it.ms || 0) + ' ms'],
    [t('req.result') || '结果', (it.ok ? 'OK ' : 'FAIL ') + (it.status || '') + (it.error ? ' · ' + it.error : '')],
  ];
  for (const [k, v] of rows) {
    const row = document.createElement('div');
    row.className = 'req-detail-row';
    const a = document.createElement('b'); a.textContent = k + ': ';
    const b = document.createElement('span'); b.textContent = String(v);
    row.appendChild(a); row.appendChild(b); box.appendChild(row);
  }
  if (it.prompt) {
    const p = document.createElement('div');
    p.className = 'req-detail-prompt';
    p.textContent = it.prompt;
    box.appendChild(p);
  }
}

async function refreshRequestPanel() {
  const statsBox = document.getElementById('req-stats');
  const tbody = document.getElementById('req-tbody');
  if (!statsBox || !tbody || !ML.apiRequestLog) return;
  try {
    const filters = { limit: 80 };
    const q = (document.getElementById('req-q') || {}).value;
    const client = (document.getElementById('req-client') || {}).value;
    const result = (document.getElementById('req-result') || {}).value;
    if (q) filters.q = q;
    if (client) filters.client = client;
    if (result === 'true') filters.ok = true;
    if (result === 'false') filters.ok = false;
    const r = await ML.apiRequestLog(filters);
    if (!r || !r.ok) return;
    const st = r.stats || {};
    const cards = [
      { k: 'req.total', v: st.total || 0, sub: '' },
      { k: 'req.success', v: st.ok || 0, sub: (st.successRate || 0) + '%' },
      { k: 'req.failed', v: st.fail || 0, sub: '' },
      { k: 'req.tokensShort', v: (st.totalTokens || 0).toLocaleString(), sub: '' },
      { k: 'req.avgLatency', v: (st.avgMs || 0) + ' ms', sub: '' },
      { k: 'req.p95', v: (st.p95Ms || 0) + ' ms', sub: 'p50 ' + (st.p50Ms || 0) },
    ];
    statsBox.innerHTML = '';
    for (const c of cards) {
      const el = document.createElement('div');
      el.className = 'req-stat' + (c.k === 'req.failed' && c.v ? ' req-stat-bad' : '');
      const label = document.createElement('span');
      label.setAttribute('data-i18n', c.k); label.textContent = t(c.k) || c.k;
      const val = document.createElement('b'); val.textContent = String(c.v);
      el.appendChild(val); el.appendChild(label);
      if (c.sub) { const sub = document.createElement('small'); sub.textContent = c.sub; el.appendChild(sub); }
      statsBox.appendChild(el);
    }
    renderReqTimeline(st.timeline);
    const clientSel = document.getElementById('req-client');
    if (clientSel && clientSel.options.length <= 1) {
      for (const name of Object.keys(st.byClient || {}).sort()) {
        const o = document.createElement('option'); o.value = name; o.textContent = name;
        clientSel.appendChild(o);
      }
    }
    const items = r.items || [];
    tbody.innerHTML = '';
    if (!items.length) {
      const tr = document.createElement('tr');
      const td = document.createElement('td');
      td.colSpan = 7; td.className = 'req-empty';
      td.textContent = t('req.empty') || '暂无请求记录。用 Cherry Studio 或其它客户端调用一次 API 后，这里会实时显示。';
      tr.appendChild(td); tbody.appendChild(tr);
      return;
    }
    for (const it of items) {
      const tr = document.createElement('tr');
      tr.className = 'req-row';
      tr.setAttribute('data-req-id', String(it.id));
      const put = (text, cls) => {
        const td = document.createElement('td');
        td.textContent = text == null ? '-' : String(text);
        if (cls) td.className = cls;
        tr.appendChild(td);
      };
      put(fmtTime(it.at));
      put(it.client);
      put(it.model + (it.skill ? ' ⚡' : ''), 'req-mono');
      put(it.route || 'default', 'req-mono');
      put((it.promptTokens || 0) + ' / ' + (it.completionTokens || 0));
      put((it.ms || 0) + ' ms');
      const okText = it.ok ? (t('req.ok') || '成功 ' + it.status) : (t('req.fail') || '失败 ' + it.status);
      put(okText, it.ok ? 'req-ok' : 'req-fail');
      tr.addEventListener('click', () => showReqDetail(it));
      tbody.appendChild(tr);
    }
    refreshRouteDiag();
  } catch (e) { /* dashboard is best-effort */ }
}

let reqAutoTimer = null;
function ensureReqAuto() {
  const el = document.getElementById('req-auto');
  const on = !!(el && el.checked);
  if (reqAutoTimer) { clearInterval(reqAutoTimer); reqAutoTimer = null; }
  if (on) reqAutoTimer = setInterval(() => {
    if (document.body.dataset.view === 'developer') refreshRequestPanel();
  }, 2500);
}

function initDeveloperView() {
  renderDevEndpoints();
  refreshDeveloperStatus();
  refreshDeveloperLogs();
  refreshRoutePanel();
  renderDevSkills();
  refreshRequestPanel();
  ensureReqAuto();
  if (devInitialized) return;
  devInitialized = true;

  const bind = (id, fn) => { const b = document.getElementById(id); if (b) b.addEventListener('click', fn); };
  bind('dev-open-settings', () => { if (typeof openSettings === 'function') openSettings(); });
  bind('dev-refresh-logs', refreshDeveloperLogs);
  bind('route-save', saveRoutePanel);
  const routeEnabled = document.getElementById('route-enabled');
  if (routeEnabled) routeEnabled.addEventListener('change', updateRoutePreview);
  ['route-fast', 'route-strong', 'route-fallback'].forEach((id) => {
    const el = document.getElementById(id);
    if (el) el.addEventListener('change', updateRoutePreview);
  });
  const th = document.getElementById('route-threshold');
  if (th) th.addEventListener('input', () => {
    const v = document.getElementById('route-threshold-val');
    if (v) v.textContent = th.value;
  });
  bind('req-refresh', refreshRequestPanel);
  bind('req-export', async () => {
    try {
      if (!ML.apiRequestExport) return;
      const r = await ML.apiRequestExport();
      if (r && r.ok) showToast(t('req.exported') || '已导出 CSV');
      else if (r && r.error) showToast(r.error);
    } catch (e) { showToast(e.message); }
  });
  for (const id of ['req-q', 'req-client', 'req-result']) {
    const el = document.getElementById(id);
    if (!el) continue;
    el.addEventListener(el.tagName === 'INPUT' ? 'input' : 'change', () => refreshRequestPanel());
  }
  bind('req-clear', async () => {
    try { await ML.apiRequestLog({ action: 'clear' }); await refreshRequestPanel(); }
    catch (e) { showToast(e.message); }
  });
  const reqAuto = document.getElementById('req-auto');
  if (reqAuto) reqAuto.addEventListener('change', ensureReqAuto);
  bind('skillapi-copy-base', async () => {
    try {
      const s = await ML.apiServerStatus();
      if (!s || !s.localUrl) return;
      const cfg = 'Base URL: ' + s.localUrl + '/v1\nAPI Key: ' + (s.token || '') + '\n'
        + '在 Cherry Studio：设置 → 模型服务商 → 添加 OpenAI 兼容 → 填入上面两项，模型列表里选 skill:* 即可一键触发。';
      await devCopy(cfg); showToast(t('dev.toastCopied'));
    } catch (e) { showToast(t('dev.copyFail')); }
  });
  bind('skillapi-open-tools', () => {
    const nav = document.querySelector('.nav-item[data-view="tools"]');
    if (nav) nav.click();
  });
  bind('dev-copy-token', async () => {
    const s = await ML.apiServerStatus().catch(() => null);
    if (s && s.token) { try { await devCopy(s.token); showToast(t('dev.toastCopied')); } catch (e) { showToast(t('dev.copyFail')); } }
  });
  bind('dev-regen', async () => {
    try {
      const r = await ML.apiServerTokenRegenerate();
      if (r && r.ok) { showToast(t('dev.toastToken')); await refreshDeveloperStatus(); }
    } catch (e) { showToast(e.message); }
  });
  bind('dev-toggle', async () => {
    try {
      const s = await ML.apiServerStatus();
      const next = { enabled: !s.enabled, lan: !!s.lan, port: s.port || 1234 };
      const r = await ML.apiServerConfigure(next);
      if (r && !r.ok) showToast((r.error) || t('dev.copyFail'));
      else showToast(t(next.enabled ? 'dev.toastStarted' : 'dev.toastStopped'));
      await refreshDeveloperStatus();
    } catch (e) { showToast(e.message); }
  });
  bind('dev-copy-curl', async () => {
    try {
      const s = await ML.apiServerStatus();
      if (!s || !s.ok) return;
      const base = s.localUrl + '/v1';
      const tok = s.token || '<' + t('dev.token') + '>';
      const example = 'curl ' + base + '/chat/completions \\\n'
        + '  -H "Authorization: Bearer ' + tok + '" \\\n'
        + '  -H "Content-Type: application/json" \\\n'
        + '  -d \'{"model":"local","messages":[{"role":"user","content":"你好"}],"stream":false}\'';
      await devCopy(example);
      showToast(t('dev.toastCopied'));
    } catch (e) { showToast(t('dev.copyFail')); }
  });
}

// ---- Engine advanced settings ----
let engineDraftPath = '';
let engineMmprojPath = '';
async function refreshEnginePanel() {
  try {
    const settings = await ML.loadSettings();
    const t = (settings && settings.engineTuning) || {};
    const kv = document.getElementById('eng-kv-type');
    if (kv) kv.value = t.kvCacheType || 'auto';
    const par = document.getElementById('eng-parallel');
    if (par) par.value = String(t.parallel || 1);
    const fa = document.getElementById('eng-flash-attn');
    if (fa) fa.checked = !!t.flashAttn;
    const th = document.getElementById('eng-threads');
    if (th) th.value = String(t.threads || 0);
    engineDraftPath = t.draftModel || '';
    const dn = document.getElementById('eng-draft-name');
    if (dn) dn.textContent = engineDraftPath ? engineDraftPath.split(/[\\/]/).pop() : '未设置';
    engineMmprojPath = t.mmproj || '';
    const mn = document.getElementById('eng-mmproj-name');
    if (mn) mn.textContent = engineMmprojPath ? engineMmprojPath.split(/[\\/]/).pop() : '未设置';
    const capsEl = document.getElementById('eng-capabilities');
    if (capsEl && ML.engineCapabilities) {
      const caps = await ML.engineCapabilities();
      if (caps && caps.ok) {
        capsEl.textContent = '引擎支持的加速选项：' + (caps.flags.length ? caps.flags.join('、') : '仅基础参数（建议保持默认）');
      } else capsEl.textContent = '引擎能力未知，已自动跳过不支持的选项。';
    }
  } catch (_) {}
}
if (ML.engineCapabilities) refreshEnginePanel();
const engDraftPick = document.getElementById('eng-draft-pick');
if (engDraftPick) engDraftPick.addEventListener('click', async () => {
  try {
    const p = await ML.pickDraftModel();
    if (p) {
      engineDraftPath = p;
      const dn = document.getElementById('eng-draft-name');
      if (dn) dn.textContent = p.split(/[\\/]/).pop();
    }
  } catch (_) {}
});
const engDraftClear = document.getElementById('eng-draft-clear');
if (engDraftClear) engDraftClear.addEventListener('click', () => {
  engineDraftPath = '';
  const dn = document.getElementById('eng-draft-name');
  if (dn) dn.textContent = '未设置';
});
const engMmprojPick = document.getElementById('eng-mmproj-pick');
if (engMmprojPick) engMmprojPick.addEventListener('click', async () => {
  try {
    const p = await ML.pickDraftModel('mmproj');
    if (p) {
      engineMmprojPath = p;
      const mn = document.getElementById('eng-mmproj-name');
      if (mn) mn.textContent = p.split(/[\\/]/).pop();
    }
  } catch (_) {}
});
const engMmprojClear = document.getElementById('eng-mmproj-clear');
if (engMmprojClear) engMmprojClear.addEventListener('click', () => {
  engineMmprojPath = '';
  const mn = document.getElementById('eng-mmproj-name');
  if (mn) mn.textContent = '未设置';
});
const engSave = document.getElementById('eng-save');
if (engSave) engSave.addEventListener('click', async () => {
  try {
    const settings = await ML.loadSettings();
    settings.engineTuning = {
      kvCacheType: (document.getElementById('eng-kv-type') || {}).value || 'auto',
      draftModel: engineDraftPath,
      parallel: Number((document.getElementById('eng-parallel') || {}).value) || 1,
      flashAttn: !!(document.getElementById('eng-flash-attn') || {}).checked,
      threads: Number((document.getElementById('eng-threads') || {}).value) || 0,
      mmproj: engineMmprojPath,
    };
    await ML.saveSettings(settings);
    const r = document.getElementById('eng-result');
    if (r) r.textContent = '已保存。下次加载模型时生效（若正在运行请先停止再加载）。';
    showToast('引擎参数已保存');
  } catch (e) {
    const r = document.getElementById('eng-result');
    if (r) r.textContent = '保存失败：' + e.message;
  }
});

// ---- Cloud / third-party providers ----
async function refreshProviderList() {
  const box = document.getElementById('provider-list');
  if (!box) return;
  try {
    const settings = await ML.loadSettings();
    const list = (settings && settings.providers) || [];
    const active = (settings && settings.activeProvider) || '';
    box.innerHTML = '';
    if (!list.length) { box.textContent = '尚未添加服务商'; return; }
    for (const p of list) {
      const row = document.createElement('div');
      row.className = 'provider-item' + (p.id === active ? ' active' : '');
      const name = document.createElement('span');
      name.textContent = (p.id === active ? '● ' : '○ ') + p.name + ' · ' + (p.model || p.baseUrl);
      row.appendChild(name);
      const useBtn = document.createElement('button');
      useBtn.className = 'secondary-btn small-btn';
      useBtn.textContent = '设为当前';
      useBtn.addEventListener('click', async () => {
        const s = await ML.loadSettings();
        s.activeProvider = p.id;
        await ML.saveSettings(s);
        showToast('已切换到 ' + p.name);
        refreshProviderList();
        refreshChatBackendOptions();
      });
      const delBtn = document.createElement('button');
      delBtn.className = 'secondary-btn small-btn';
      delBtn.textContent = '删除';
      delBtn.addEventListener('click', async () => {
        const s = await ML.loadSettings();
        s.providers = (s.providers || []).filter((x) => x.id !== p.id);
        if (s.activeProvider === p.id) s.activeProvider = '';
        await ML.saveSettings(s);
        try { await ML.setSecret('provider:' + p.id, ''); } catch (_) {}
        refreshProviderList();
        refreshChatBackendOptions();
      });
      row.appendChild(useBtn);
      row.appendChild(delBtn);
      box.appendChild(row);
    }
  } catch (_) { box.textContent = '加载失败'; }
}
const provAdd = document.getElementById('prov-add');
if (provAdd) provAdd.addEventListener('click', async () => {
  const result = document.getElementById('prov-result');
  try {
    const name = (document.getElementById('prov-name').value || '').trim();
    const baseUrl = (document.getElementById('prov-url').value || '').trim();
    const model = (document.getElementById('prov-model').value || '').trim();
    const key = (document.getElementById('prov-key').value || '').trim();
    if (!baseUrl) { if (result) result.textContent = '请填写 Base URL'; return; }
    const settings = await ML.loadSettings();
    settings.providers = Array.isArray(settings.providers) ? settings.providers : [];
    const existing = settings.providers.find((p) => p.baseUrl === baseUrl && p.model === model);
    const id = existing ? existing.id : 'prov-' + Date.now();
    const entry = { id, name: name || '自定义', baseUrl, model, keyRef: 'provider:' + id };
    if (existing) Object.assign(existing, entry); else settings.providers.push(entry);
    if (!settings.activeProvider) settings.activeProvider = id;
    await ML.saveSettings(settings);
    if (key) await ML.setSecret('provider:' + id, key);
    if (result) result.textContent = '已保存「' + entry.name + '」。' + (existing ? '已更新密钥。' : '');
    document.getElementById('prov-key').value = '';
    refreshProviderList();
    refreshChatBackendOptions();
    showToast('服务商已保存');
  } catch (e) { if (result) result.textContent = '保存失败：' + e.message; }
});
const provTest = document.getElementById('prov-test');
if (provTest) provTest.addEventListener('click', async () => {
  const result = document.getElementById('prov-result');
  try {
    const cfg = {
      baseUrl: (document.getElementById('prov-url').value || '').trim(),
      key: (document.getElementById('prov-key').value || '').trim(),
      model: (document.getElementById('prov-model') && document.getElementById('prov-model').value || '').trim(),
    };
    if (!cfg.key) {
      // fall back to saved key for the matching base url
      const settings = await ML.loadSettings();
      const p = (settings.providers || []).find((x) => x.baseUrl === cfg.baseUrl);
      if (p) cfg.key = await ML.getSecret('provider:' + p.id);
    }
    if (result) result.textContent = '测试中...';
    const r = await ML.providerTest(cfg);
    if (r && r.ok) {
      const models = r.models || [];
      let msg = '连接成功。可用模型：' + (models.join('、') || '（列表为空）');
      // A reachable endpoint with a wrong model id fails only later at chat
      // time. Warn here so "测试连接" actually predicts whether THIS config works.
      if (cfg.model && models.length && !models.some((m) =>
        m === cfg.model || m.endsWith('/' + cfg.model) || cfg.model.endsWith('/' + m))) {
        msg += '\n⚠ 填写的模型「' + cfg.model + '」不在上述列表中，聊天时可能 404。请改用列表里的 ID。';
      } else if (cfg.model && !models.length) {
        msg += '\n（模型列表为空，无法校验「' + cfg.model + '」是否存在）';
      }
      if (result) result.textContent = msg;
    } else result.textContent = '连接失败：' + ((r && r.error) || '未知错误');
  } catch (e) { if (result) result.textContent = '测试失败：' + e.message; }
});

// ---- Knowledge base ----
async function refreshKbStats() {
  const box = document.getElementById('kb-stats');
  if (!box || !ML.kbStats) return;
  try {
    const r = await ML.kbStats();
    const s = (r && r.stats) || {};
    box.textContent = '已入库 ' + (s.docs || 0) + ' 份文档 / ' + (s.chunks || 0) + ' 个片段';
    renderKbDocs(s.documents || []);
  } catch (_) { box.textContent = '统计读取失败'; }
}

function renderKbDocs(docs) {
  const box = document.getElementById('kb-docs');
  if (!box) return;
  box.innerHTML = '';
  if (!docs.length) return;
  const head = document.createElement('div');
  head.className = 'wp-section-title';
  head.textContent = '已入库文档（' + docs.length + '）';
  box.appendChild(head);
  const PAGE = 20;
  let shown = 0;
  const moreBtn = document.createElement('button');
  moreBtn.className = 'secondary-btn small-btn';
  moreBtn.style.margin = '6px 0';
  const renderMore = () => {
    const next = docs.slice(shown, shown + PAGE);
    next.forEach((d) => {
      const row = document.createElement('div');
      row.className = 'kb-doc-row';
      const name = document.createElement('span');
      name.className = 'kb-doc-name';
      name.textContent = '📄 ' + (d.name || '未命名') + ' (' + (d.chunks || 0) + ' 段)';
      name.title = d.name || '';
      const inspect = document.createElement('button');
      inspect.className = 'secondary-btn small-btn';
      inspect.textContent = '分段';
      inspect.addEventListener('click', async () => {
        try {
          const r = await ML.kbInspect(d.id);
          if (!r || !r.ok) { showToast((r && r.error) || '分段读取失败'); return; }
          const target = document.getElementById('kb-test-result');
          if (target) {
            target.innerHTML = '';
            const h = document.createElement('div');
            h.className = 'wp-section-title';
            const all = r.chunks || [];
            h.textContent = (r.name || d.name || '文档') + ' 的分段（共 ' + all.length + '）';
            target.appendChild(h);
            // Show every chunk (paged), never a silent 20-item cut.
            let cs = 0;
            const cMore = document.createElement('button');
            cMore.className = 'secondary-btn small-btn';
            cMore.style.margin = '6px 0';
            const renderChunks = () => {
              all.slice(cs, cs + 30).forEach((c) => {
                const item = document.createElement('div');
                item.className = 'kb-match';
                item.textContent = '#' + (c.index + 1) + ' · ' + String(c.text || '').slice(0, 200);
                target.insertBefore(item, cMore);
              });
              cs = Math.min(cs + 30, all.length);
              cMore.textContent = cs >= all.length ? '已显示全部 ' + all.length + ' 段' : ('显示更多（' + cs + '/' + all.length + '）');
              cMore.disabled = cs >= all.length;
            };
            cMore.addEventListener('click', renderChunks);
            target.appendChild(cMore);
            renderChunks();
          }
        } catch (e) { showToast(t('chat.error') + e.message); }
      });
      const del = document.createElement('button');
      del.className = 'secondary-btn small-btn';
      del.textContent = '删除';
      del.addEventListener('click', async () => {
        if (!confirm('从知识库移除「' + (d.name || '此文档') + '」？')) return;
        try { await ML.kbRemove(d.id); showToast('已移除'); refreshKbStats(); }
        catch (e) { showToast(t('chat.error') + e.message); }
      });
      row.appendChild(name);
      row.appendChild(inspect);
      row.appendChild(del);
      box.insertBefore(row, moreBtn);
    });
    shown = Math.min(shown + PAGE, docs.length);
    moreBtn.textContent = shown >= docs.length ? ('已显示全部 ' + docs.length + ' 份') : ('显示更多（' + shown + '/' + docs.length + '）');
    moreBtn.disabled = shown >= docs.length;
    if (docs.length <= PAGE) moreBtn.style.display = 'none';
  };
  moreBtn.addEventListener('click', renderMore);
  box.appendChild(moreBtn);
  renderMore();
}
if (ML.kbStats) refreshKbStats();

const kbTestBtn = document.getElementById('kb-test-btn');
if (kbTestBtn) kbTestBtn.addEventListener('click', async () => {
  const q = document.getElementById('kb-query');
  const result = document.getElementById('kb-test-result');
  if (!q || !result) return;
  const question = q.value.trim();
  if (!question) { showToast('请输入测试问题'); return; }
  result.innerHTML = '';
  try {
    const r = await ML.kbRetrieve(question, 6);
    const matches = (r && r.matches) || [];
    if (!matches.length) { result.innerHTML = '<div class="wp-empty">没有检索到相关片段</div>'; return; }
    const h = document.createElement('div');
    h.className = 'wp-section-title';
    h.textContent = '命中 ' + matches.length + ' 个片段（分数越高越相关）';
    result.appendChild(h);
    matches.forEach((m) => {
      const item = document.createElement('div');
      item.className = 'kb-match';
      const head = document.createElement('div');
      head.textContent = '[' + m.score + '] ' + m.name + (m.index != null ? '  #' + (m.index + 1) : '');
      head.style.fontWeight = '600';
      const body = document.createElement('div');
      body.className = 'kb-match-text';
      body.style.opacity = '0.85';
      body.style.marginTop = '2px';
      body.textContent = String(m.text || '').slice(0, 200) || '(无正文预览)';
      item.appendChild(head);
      item.appendChild(body);
      result.appendChild(item);
    });
  } catch (e) { result.textContent = '检索失败：' + e.message; }
});
const kbAdd = document.getElementById('kb-add');
if (kbAdd) kbAdd.addEventListener('click', async () => {
  const result = document.getElementById('kb-result');
  try {
    if (result) result.textContent = '解析并入库中...';
    const r = await ML.kbAddFiles();
    if (r && r.canceled) { result.textContent = ''; return; }
    if (r && r.ok) {
      const a = (r.added || []).map((x) => x.name + '(' + x.chunks + '片段)').join('、');
      result.textContent = '已入库：' + (a || '无') + (r.errors && r.errors.length ? '；失败：' + r.errors.join('；') : '');
      refreshKbStats();
    } else result.textContent = '入库失败：' + ((r && r.error) || '未知错误');
  } catch (e) { if (result) result.textContent = '入库失败：' + e.message; }
});
const kbClearBtn = document.getElementById('kb-clear');
if (kbClearBtn) kbClearBtn.addEventListener('click', async () => {
  // Destructive + irreversible: require an explicit confirm, matching the
  // per-document delete button right above it.
  if (!confirm('清空整个知识库？所有已入库文档和分段都会被删除，且无法恢复。')) return;
  try {
    await ML.kbClear();
    refreshKbStats();
    const result = document.getElementById('kb-result');
    if (result) result.textContent = '知识库已清空';
    const tr = document.getElementById('kb-test-result');
    if (tr) tr.innerHTML = '';
  } catch (_) {}
});

document.getElementById('settings-save-cols').addEventListener('click', async () => {
  const settings = await ML.loadSettings();
  settings.cols = {
    arch: document.getElementById('col-arch').checked,
    quant: document.getElementById('col-quant').checked,
    ctx: document.getElementById('col-ctx').checked,
    params: document.getElementById('col-params').checked,
  };
  state.cols = settings.cols;
  await ML.saveSettings(settings);
  renderModels();
  showToast('显示设置已保存');
});

document.getElementById('settings-save-network').addEventListener('click', async () => {
  const settings = await ML.loadSettings();
  settings.proxy = el.settingsProxy.value.trim();
  settings.conflict = el.settingsConflict.value;
  // Keep the renderer's queue limit identical to main.js's accepted range.
  // 0 used to make runningDownloads < maxConcurrent false forever.
  const clamp = (v, lo, hi, fallback) => {
    const n = Number(v);
    return Number.isFinite(n) ? Math.max(lo, Math.min(hi, Math.floor(n))) : fallback;
  };
  settings.concurrent = clamp(el.settingsConcurrent.value, 1, 8, 2);
  settings.downloadThreads = clamp(el.settingsThreads ? el.settingsThreads.value : 8, 1, 16, 8);
  const autoWebEl = document.getElementById('settings-auto-web');
  if (autoWebEl) {
    settings.autoWebForFacts = autoWebEl.checked;
    chatState.autoWebForFacts = autoWebEl.checked;
  }
  el.settingsConcurrent.value = String(settings.concurrent);
  if (el.settingsThreads) el.settingsThreads.value = String(settings.downloadThreads);
  maxConcurrent = settings.concurrent;
  const ok = await ML.saveSettings(settings);
  pumpDownloadQueue();
  showToast(ok ? '网络设置已保存（重启后仍生效）' : '保存失败');
});

document.getElementById('settings-test-mirror').addEventListener('click', async () => {
  el.settingsMirrorResult.textContent = '测试中...';
  try {
    const [hf, mirror] = await Promise.all([
      ML.testMirrorSpeed('hf'),
      ML.testMirrorSpeed('mirror'),
    ]);
    const fmt = (r) => r.ok ? (r.ms + ' ms') : '不可用';
    const faster = (hf.ok && hf.ms <= mirror.ms) ? 'Hugging Face' : (mirror.ok ? '国内镜像' : '无可用源');
    el.settingsMirrorResult.textContent =
      'Hugging Face: ' + fmt(hf) + ' | 国内镜像: ' + fmt(mirror) + ' → 推荐：' + faster;
  } catch (e) {
    el.settingsMirrorResult.textContent = '测速失败: ' + e.message;
  }
});

document.getElementById('settings-save-token').addEventListener('click', async () => {
  const val = el.settingsHfToken.value.trim();
  const ok = await ML.setSecret('hfToken', val);
  if (ok) {
    el.settingsHfToken.value = '';
    el.settingsTokenStatus.textContent = val ? '状态：已保存（系统加密）' : '状态：已清除';
    showToast(val ? 'Token 已加密保存' : 'Token 已清除');
  } else {
    showToast('保存失败');
  }
});

el.settingsDepth.addEventListener('change', async () => {
  const depth = Number(el.settingsDepth.value);
  const ok = await ML.saveSettings({ scanDepth: depth });
  showToast(ok ? '扫描深度已保存，点刷新生效' : '保存失败');
});

const settingsExcludes = document.getElementById('settings-excludes');
if (settingsExcludes) settingsExcludes.addEventListener('change', async () => {
  const ok = await ML.saveSettings({ scanExcludes: settingsExcludes.value });
  showToast(ok ? '排除规则已保存，点刷新生效' : '保存失败');
});

const btnDiagnostics = document.getElementById('settings-diagnostics');
if (btnDiagnostics) btnDiagnostics.addEventListener('click', async () => {
  const box = document.getElementById('settings-data-result');
  box.textContent = '正在打包...';
  try {
    const r = await ML.exportDiagnostics();
    box.textContent = r.ok ? ('诊断包已保存到桌面：' + r.path) : ('失败：' + r.error);
  } catch (e) { box.textContent = '失败：' + e.message; }
});

const btnCleanEngines = document.getElementById('settings-clean-engines');
if (btnCleanEngines) btnCleanEngines.addEventListener('click', async () => {
  if (!window.confirm('只删除软件自己留下的旧引擎缓存，不影响当前引擎和模型文件。继续？')) return;
  const box = document.getElementById('settings-data-result');
  box.textContent = '清理中...';
  try {
    const r = await ML.cleanOldEngines();
    box.textContent = r.ok
      ? ('已清理 ' + r.removed.length + ' 处旧缓存，释放 ' + formatSize(r.freedBytes))
      : ('失败：' + r.error);
  } catch (e) { box.textContent = '失败：' + e.message; }
});

// Optional CUDA component pack (downloaded separately, main installer stays small).
async function refreshCudaPackStatus() {
  const box = document.getElementById('cuda-pack-status');
  if (!box || !ML.cudaPackStatus) return;
  try {
    const r = await ML.cudaPackStatus();
    if (!r.ok) { box.textContent = '状态检测失败：' + r.error; return; }
    const lines = [];
    if (r.installed) {
      lines.push('已安装 CUDA 组件包（' + formatSize(r.bytes) + '）：' + r.dir);
      if (r.hasRuntime === false) lines.push('注意：组件包缺少运行时 DLL，CUDA 可能无法启动');
    } else {
      lines.push('未安装 CUDA 组件包。当前使用本机已有后端或 Vulkan / CPU。');
    }
    if (r.driverVersion) lines.push('NVIDIA 驱动 ' + r.driverVersion + '（组件包要求 525+，建议 570+）');
    if (r.driverWarning) lines.push(r.driverWarning);
    box.textContent = lines.join('　');
  } catch (e) { box.textContent = '状态检测失败：' + e.message; }
}

const btnCudaDownload = document.getElementById('cuda-pack-download');
if (btnCudaDownload) btnCudaDownload.addEventListener('click', async () => {
  const box = document.getElementById('cuda-pack-result');
  box.textContent = '正在打开下载页面...';
  try {
    const r = await ML.cudaPackDownload();
    box.textContent = r.ok
      ? '已在浏览器打开组件包下载页（约 713 MB）。下载完成后点「导入 CUDA 组件包」选择该 zip。'
      : ('打开失败：' + (r.error || '未知错误'));
  } catch (e) { box.textContent = '打开失败：' + e.message; }
});

const btnCudaImport = document.getElementById('cuda-pack-import');
if (btnCudaImport) btnCudaImport.addEventListener('click', async () => {
  const box = document.getElementById('cuda-pack-result');
  box.textContent = '正在导入组件包...';
  try {
    const r = await ML.cudaPackImport();
    if (r.canceled) { box.textContent = '已取消'; return; }
    box.textContent = r.ok ? (r.message + '。' + r.dir) : ('失败：' + r.error);
  } catch (e) { box.textContent = '失败：' + e.message; }
  await refreshCudaPackStatus();
});

const btnCudaRemove = document.getElementById('cuda-pack-remove');
if (btnCudaRemove) btnCudaRemove.addEventListener('click', async () => {
  if (!window.confirm('卸载已安装的 CUDA 组件包？之后会回退到 Vulkan / CPU。')) return;
  const box = document.getElementById('cuda-pack-result');
  try {
    const r = await ML.cudaPackRemove();
    box.textContent = r.ok ? '已卸载 CUDA 组件包，重启软件后生效' : ('失败：' + r.error);
  } catch (e) { box.textContent = '失败：' + e.message; }
  await refreshCudaPackStatus();
});
refreshCudaPackStatus();

const btnFitOnly = document.getElementById('btn-fit-only');
if (btnFitOnly) btnFitOnly.addEventListener('click', () => {
  state.fitOnly = !state.fitOnly;
  btnFitOnly.classList.toggle('active', state.fitOnly);
  renderModels();
  showToast(state.fitOnly ? '只显示本机显存能跑的版本' : '显示全部版本');
});

document.getElementById('btn-export').addEventListener('click', exportCsv);

document.getElementById('btn-calc-sha').addEventListener('click', async () => {
  if (!state.currentModel) return;
  const btn = document.getElementById('btn-calc-sha');
  btn.textContent = '计算中...';
  btn.disabled = true;
  el.detailSha.textContent = '正在读取文件，请稍候...';
  try {
    const r = await ML.fileSha256(state.currentModel.path);
    if (r.ok) {
      el.detailSha.textContent = r.sha256;
      el.detailSha.setAttribute('data-cmd', r.sha256);
      showToast('SHA256 已算出，可点文字复制');
    } else {
      el.detailSha.textContent = '计算失败：' + (r.error || '未知错误');
    }
  } catch (err) {
    el.detailSha.textContent = '计算失败：' + err.message;
  } finally {
    btn.textContent = '计算 SHA256（大文件需几十秒）';
    btn.disabled = false;
  }
});

document.getElementById('btn-check-shards').addEventListener('click', async () => {
  const out = document.getElementById('detail-shards');
  if (!state.currentModel) return;
  out.textContent = '检查中...';
  try {
    const r = await ML.checkShards(state.currentModel.path);
    if (!r.applicable) {
      out.textContent = r.error ? ('检查失败：' + r.error) : '此文件不是分片格式（如 model-00001-of-00004.safetensors），无需检查。';
    } else if (r.ok) {
      out.textContent = '分片完整：共 ' + r.total + ' 片，全部存在。' + (r.hasIndex ? ' 已找到 index.json。' : ' 未找到 index.json。');
    } else {
      out.textContent = '分片缺失：应有 ' + r.total + ' 片，找到 ' + r.found + ' 片。缺失：' + r.missing.join(', ');
    }
  } catch (e) { out.textContent = '检查失败：' + e.message; }
});

el.detailSha.addEventListener('click', async () => {
  const text = el.detailSha.getAttribute('data-cmd');
  if (!text) return;
  await ML.copyText(text);
  showToast('SHA256 已复制');
});

// download UI bindings
document.getElementById('hf-search-btn').addEventListener('click', doSearch);
el.hfSearchInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') doSearch();
});
document.getElementById('btn-pick-download-dir').addEventListener('click', async () => {
  const dir = await ML.pickDownloadDir();
  if (dir) {
    state.downloadDir = dir;
    el.downloadDirText.textContent = dir;
    el.downloadDirText.title = dir;
  }
});

el.aboutClose.addEventListener('click', () => el.aboutModal.classList.add('hidden'));
el.aboutModal.addEventListener('click', (e) => {
  if (e.target === el.aboutModal) el.aboutModal.classList.add('hidden');
});

// ---- Licenses dialog ----
const licensesModal = document.getElementById('licenses-modal');
const licensesContent = document.getElementById('licenses-content');

async function openLicenses() {
  el.aboutModal.classList.add('hidden');
  licensesModal.classList.remove('hidden');
  licensesContent.textContent = '加载中...';
  try {
    const r = await ML.getLicenses();
    if (r.ok) licensesContent.textContent = r.text;
    else licensesContent.textContent = '无法读取致谢文件：' + (r.error || '未知错误');
  } catch (err) {
    licensesContent.textContent = '加载失败：' + err.message;
  }
}

// ---- User guide dialog ----
const guideModal = document.getElementById('guide-modal');
const guideContent = document.getElementById('guide-content');

async function openGuide() {
  licensesModal.classList.add('hidden');
  el.aboutModal.classList.add('hidden');
  guideModal.classList.remove('hidden');
  guideContent.textContent = '加载中...';
  try {
    const r = await ML.getGuide();
    if (r.ok) guideContent.textContent = r.text;
    else guideContent.textContent = '无法读取使用指南：' + (r.error || '未知错误');
  } catch (err) {
    guideContent.textContent = '加载失败：' + err.message;
  }
}

document.getElementById('guide-close').addEventListener('click', () => guideModal.classList.add('hidden'));
guideModal.addEventListener('click', (e) => {
  if (e.target === guideModal) guideModal.classList.add('hidden');
});

document.getElementById('about-licenses').addEventListener('click', openLicenses);
document.getElementById('about-guide').addEventListener('click', openGuide);
document.getElementById('licenses-close').addEventListener('click', () => licensesModal.classList.add('hidden'));
licensesModal.addEventListener('click', (e) => {
  if (e.target === licensesModal) licensesModal.classList.add('hidden');
});
document.getElementById('license-open-electron').addEventListener('click', async () => {
  const ok = await ML.openLicenseFile('LICENSE.electron.txt');
  if (!ok) showToast('未找到 Electron 许可证文件');
});
document.getElementById('license-open-chromium').addEventListener('click', async () => {
  const ok = await ML.openLicenseFile('LICENSES.chromium.html');
  if (!ok) showToast('未找到 Chromium 许可证文件');
});
document.getElementById('license-open-notices').addEventListener('click', async () => {
  const ok = await ML.openLicenseFile('THIRD_PARTY_NOTICES.md');
  if (!ok) showToast('未找到完整致谢文件');
});
el.settingsClose.addEventListener('click', () => el.settingsModal.classList.add('hidden'));
el.settingsModal.addEventListener('click', (e) => {
  if (e.target === el.settingsModal) el.settingsModal.classList.add('hidden');
});
el.settingsAddFolder.addEventListener('click', async () => {
  const dir = await ML.pickDirectory();
  if (dir && !state.folders.includes(dir)) {
    state.folders.push(dir);
    await ML.saveFolders(state.folders);
    renderFolders();
    renderSettingsFolders();
    await refreshModels();
  }
});

el.settingsResetNotes.addEventListener('click', async () => {
  if (!window.confirm('确定清空所有标签和备注吗？此操作不可撤销（不会删除模型文件）。')) return;
  for (const p of Object.keys(state.notes)) {
    await ML.saveNote(p, { tags: [], note: '' });
  }
  state.notes = {};
  renderModels();
  showToast('标签和备注已清空');
});

// ---- Menu events from main process ----
ML.onMenu((evt) => {
  if (evt === 'menu-add-folder') addFolder();
  else if (evt === 'menu-download') {
    document.querySelector('.nav-item[data-view="download"]').click();
  }
  else if (evt === 'menu-refresh') refreshModels();
  else if (evt === 'menu-export') exportCsv();
  else if (evt === 'menu-settings') openSettings();
  else if (evt === 'menu-about') openAbout();
  else if (evt === 'menu-licenses') openLicenses();
  else if (evt === 'menu-guide') openGuide();
});

// ---- Featured model catalog (static, no server dependency) ----
// These are well-known GGUF repos; clicking one jumps straight to its detail page.
const FEATURED = [
  { label: 'Qwen2.5 7B', repo: 'Qwen/Qwen2.5-7B-Instruct-GGUF' },
  { label: 'Qwen2.5 14B', repo: 'Qwen/Qwen2.5-14B-Instruct-GGUF' },
  { label: 'Qwen2.5 3B', repo: 'Qwen/Qwen2.5-3B-Instruct-GGUF' },
  { label: 'Gemma 3 4B', repo: 'ggml-org/gemma-3-4b-it-GGUF' },
  { label: 'DeepSeek R1 7B', repo: 'bartowski/DeepSeek-R1-Distill-Qwen-7B-GGUF' },
  { label: 'Llama 3.2 3B', repo: 'bartowski/Llama-3.2-3B-Instruct-GGUF' },
  { label: 'Qwen2.5 Coder', repo: 'Qwen/Qwen2.5-Coder-7B-Instruct-GGUF' },
];
// Curated catalog from main process (by use case / VRAM) + one-click download.
async function renderFeatured() {
  const box = document.getElementById('featured-chips');
  if (!box) return;
  box.innerHTML = '';
  let curatedModels = [];
  try {
    if (ML.curatedModels) {
      const r = await ML.curatedModels('全部', 0);
      if (r && r.ok) curatedModels = r.models || [];
    }
  } catch (_) {}
  if (!curatedModels.length) {
    // Fallback to static list if catalog IPC unavailable.
    FEATURED.forEach(item => {
      const btn = document.createElement('button');
      btn.className = 'secondary-btn';
      btn.textContent = item.label;
      btn.title = item.repo;
      btn.addEventListener('click', () => openModelDetail({ id: item.repo, name: item.repo.split('/').pop(), author: item.repo.split('/')[0], source: 'mirror' }));
      box.appendChild(btn);
    });
    return;
  }
  curatedModels.forEach((m) => {
    const btn = document.createElement('button');
    btn.className = 'secondary-btn curated-chip';
    btn.textContent = m.name;
    btn.title = m.desc + '（' + m.minVramGB + 'G+ 显存）';
    btn.addEventListener('click', () => {
      // Jump to the repo detail page so the user can pick shards / source,
      // prefilling the exact recommended file.
      const repo = m.hf && m.hf.repo ? m.hf.repo : '';
      if (!repo) { showToast('该模型暂无仓库信息'); return; }
      try { el.hfSearchInput.value = m.name.split(' ')[0]; } catch (_) {}
      openModelDetail({ id: repo, name: repo.split('/').pop(), author: repo.split('/')[0], source: 'mirror' });
      showToast('推荐：' + m.name + ' · ' + m.desc + '（进入后选 ' + m.quant + '）');
    });
    box.appendChild(btn);
  });
}
renderFeatured();

// ---- Model browse UI (LM-Studio style) ----
// Flow: type a name -> search -> click a result -> pick a quantization -> Download.
let searchSeq = 0;
async function doSearch() {
  const q = el.hfSearchInput.value.trim();
  if (!q) { showToast('请输入模型名称'); return; }
  const mySeq = ++searchSeq;
  const stale = () => mySeq !== searchSeq;
  const source = el.hfSourceSelect.value;
  const typeFilter = document.getElementById('hf-type-select').value;
  // Try the chosen source first, then fall back to the others (mirror/HF are flaky in CN).
  const order = source === 'ms'
    ? ['ms', 'mirror', 'hf']
    : [source, ...['mirror', 'hf', 'ms'].filter((s) => s !== source)];
  el.hfHint.innerHTML = '<p>' + t('dl.searching') + '</p>';
  el.hfHint.classList.remove('hidden');
  el.hfResults.innerHTML = '';
  let lastErr = null;
  for (const src of order) {
    try {
      const r = await ML.hfSearch(q, src, typeFilter);
      if (stale()) return; // a newer search already started; don't overwrite its results
      if (!r.ok) throw new Error(r.error);
      state.hfModels = r.models || [];
      state.hfSelected = null;
      el.hfHint.classList.add('hidden');
      renderHfResults();
      // Gated model names must not be silently degraded to same-named
      // ModelScope repos — those are usually unrelated community uploads.
      if (r.gatedHint && src !== 'ms') {
        el.hfHint.innerHTML = '<h2>' + t('dl.noResult') + '</h2><p>' + esc(r.gatedHint) + '</p>';
        el.hfHint.classList.remove('hidden');
        return;
      }
      if (src !== source) {
        const label = src === 'mirror' ? '国内镜像' : (src === 'hf' ? 'Hugging Face' : 'ModelScope 魔搭');
        showToast('已自动切换「' + label + '」完成搜索');
      }
      if (!state.hfModels.length) {
        el.hfHint.innerHTML = '<h2>' + t('dl.noResult') + '</h2><p>' + t('dl.noResultHint') + '</p>';
        el.hfHint.classList.remove('hidden');
      }
      return;
    } catch (err) {
      if (stale()) return;
      lastErr = err;
      const label = src === 'mirror' ? '国内镜像' : (src === 'hf' ? 'Hugging Face' : 'ModelScope 魔搭');
      el.hfHint.innerHTML = '<p>' + t('dl.searching') + '（切换备用源 ' + label + '...）</p>';
    }
  }
  if (stale()) return;
  el.hfHint.innerHTML = '<h2>' + t('dl.searchFail') + '</h2><p>' + esc(lastErr && lastErr.message || '') + '</p><p style="margin-top:8px;color:var(--text-tertiary)">三个源都试过了。换个关键词，或者点上面的「热门推荐」直接进。</p>';
  el.hfHint.classList.remove('hidden');
}

function renderHfResults() {
  el.hfResults.innerHTML = '';
  if (!state.hfModels.length) return;
  state.hfModels.forEach((m) => {
    const card = document.createElement('div');
    card.className = 'hf-card' + (state.hfSelected && state.hfSelected.id === m.id ? ' selected' : '');
    const fmtNum = (n) => n >= 10000 ? (n / 10000).toFixed(1) + 'w' : (n >= 1000 ? (n / 1000).toFixed(1) + 'k' : String(n));
    const params = guessParams(m.id);
    card.innerHTML = `
      <div class="hf-card-title">${esc(m.name || m.id)}</div>
      <div class="hf-card-meta">
        ${m.author ? `<span>${esc(m.author)}</span>` : ''}
        ${params ? `<span>${params}</span>` : ''}
        <span>下载 ${fmtNum(m.downloads)}</span>
        <span>喜欢 ${fmtNum(m.likes)}</span>
        ${m.gated ? '<span class="gated-tag">需 Token</span>' : ''}
      </div>
      <div class="hf-card-tags">${(m.tags || []).slice(0, 4).map((tg) => `<span class="card-tag">${esc(tg)}</span>`).join('')}</div>
    `;
    card.addEventListener('click', () => openModelDetail(m));
    el.hfResults.appendChild(card);
  });
}

// Guess a parameter count from the repo name, e.g. "Qwen2.5-7B" -> "7B"
function guessParams(name) {
  const m = String(name || '').match(/(?:^|[^0-9.])(\d+(?:\.\d+)?)\s*[bB](?=$|[^a-zA-Z0-9])/);
  if (m) return m[1] + 'B 参数';
  return '';
}

// Open the right-hand detail panel for a model.
async function openModelDetail(m) {
  state.hfSelected = m;
  state.hfRevision = m.source === 'ms' ? 'master' : 'main';
  el.modelDetail.classList.remove('hidden');
  el.detailEmpty.classList.add('hidden');
  el.mdTitle.textContent = m.id;
  el.mdStats.innerHTML = '<span>加载中...</span>';
  el.mdDesc.textContent = '';
  el.mdTags.innerHTML = '';
  el.mdOptions.innerHTML = '<div class="cmd-hint">' + t('md.loading') + '</div>';
  el.mdReadme.innerHTML = '<div class="cmd-hint">加载中...</div>';
  renderHfResults();

  // One round trip: metadata + download options. README loads separately in
  // the background so a slow README endpoint never blocks the quant list.
  let res;
  try {
    res = await ML.modelPage(m.id, m.source, state.hfRevision);
  } catch (err) {
    el.mdStats.innerHTML = '<span style="color:var(--danger)">加载失败：' + esc(err.message) + '</span>';
    el.mdOptions.innerHTML = '<div class="cmd-hint" style="color:var(--danger)">加载失败：' + esc(err.message) + '</div>';
    el.mdReadme.innerHTML = '<div class="cmd-hint">加载失败</div>';
    ML.log('error', 'modelPage failed: ' + (err && err.message));
    return;
  }
  if (state.hfSelected && state.hfSelected.id !== m.id) return;

  const d = res.detail;
  if (d && d.gated && m.source !== 'ms') {
    let hasToken = false;
    try { hasToken = await ML.hasSecret('hfToken'); } catch (_) {}
    el.mdOptions.insertAdjacentHTML('afterbegin',
      '<div class="gated-banner">这是受限（gated）仓库：需要先在 Hugging Face 网页接受许可并保存 Token' +
      (hasToken ? '（已保存 Token）' : '（当前未保存 Token）') +
      '。软件不会自动换成魔搭上的同名仓库。</div>');
  }
  if (d) {
    const fmtNum = (n) => n >= 10000 ? (n / 10000).toFixed(1) + 'w' : (n >= 1000 ? (n / 1000).toFixed(1) + 'k' : String(n));
    const stats = [];
    stats.push('下载 ' + fmtNum(d.downloads || 0));
    stats.push('喜欢 ' + fmtNum(d.likes || 0));
    if (d.lastModified) stats.push('更新于 ' + new Date(d.lastModified).toLocaleDateString('zh-CN'));
    if (d.contextLength) stats.push('上下文 ' + Math.round(d.contextLength / 1024) + 'K');
    el.mdStats.innerHTML = stats.map((s) => '<span>' + esc(s) + '</span>').join('');
    el.mdDesc.textContent = d.description || '';
    const tags = [];
    if (d.architecture) tags.push(d.architecture);
    if (d.license) tags.push(d.license);
    if (d.baseModel) tags.push('base: ' + d.baseModel);
    (d.tags || []).slice(0, 8).forEach((tg) => tags.push(tg));
    el.mdTags.innerHTML = tags.map((tg) => '<span class="card-tag">' + esc(tg) + '</span>').join('');
  } else {
    el.mdStats.innerHTML = '<span style="color:var(--danger)">' + t('md.detailFail') + esc(res.detailError || '') + '</span>';
  }

  if (res.optionsError) {
    el.mdOptions.innerHTML = '<div class="cmd-hint" style="color:var(--danger)">' + t('md.optionsFail') + esc(res.optionsError) + '</div>';
  } else {
    renderDownloadOptions(m, res.options || [], res.otherFiles || []);
  }

  // README loads in the background (the raw endpoint can be slow on CN mirrors).
  ML.modelReadme(m.id, m.source, state.hfRevision).then((r) => {
    if (state.hfSelected && state.hfSelected.id !== m.id) return;
    if (!r.ok || !r.text) { el.mdReadme.innerHTML = '<div class="cmd-hint">' + t('md.noReadme') + '</div>'; return; }
    el.mdReadme.innerHTML = renderMarkdown(r.text);
  }).catch(() => {
    if (state.hfSelected && state.hfSelected.id !== m.id) return;
    el.mdReadme.innerHTML = '<div class="cmd-hint">' + t('md.readmeFail') + '</div>';
  });
}

function renderDownloadOptions(m, options, otherFiles) {
  el.mdOptions.innerHTML = '';
  if (!options.length && !otherFiles.length) {
    el.mdOptions.innerHTML = '<div class="cmd-hint">' + t('md.noFiles') + '</div>';
    return;
  }
  options.forEach((opt) => {
    const row = document.createElement('div');
    row.className = 'md-option';
    const fit = opt.totalSize ? fitBadgeHtml(assessFitLocal(opt.totalSize)) : '';
    row.innerHTML = `
      <div class="md-option-main">
        <div class="md-option-name">${esc(opt.label)} ${fit}</div>
        <div class="md-option-sub" title="${esc(opt.filePath)}">${esc(opt.fileName)}${opt.shardCount > 1 ? ' · ' + opt.shardCount + ' 个分片' : ''}</div>
      </div>
      <div class="md-option-size">${opt.totalSize ? formatSize(opt.totalSize) : '大小未知'}</div>
      <button class="primary-btn small-btn" data-i18n="dl.download">下载</button>
    `;
    row.querySelector('button').addEventListener('click', () => startOptionDownload(m, opt));
    el.mdOptions.appendChild(row);
  });
  if (otherFiles.length) {
    const head = document.createElement('div');
    head.className = 'md-section-title';
    head.style.marginTop = '12px';
    head.textContent = t('md.other') + ' (' + otherFiles.length + ')';
    el.mdOptions.appendChild(head);
    otherFiles.slice(0, 30).forEach((f) => {
      const row = document.createElement('div');
      row.className = 'md-option';
      row.innerHTML = `
        <div class="md-option-main">
          <div class="md-option-name">${esc(f.name)}</div>
          <div class="md-option-sub" title="${esc(f.path)}">${esc(f.path)}</div>
        </div>
        <div class="md-option-size">${f.size ? formatSize(f.size) : ''}</div>
        <button class="secondary-btn small-btn" data-i18n="dl.download">下载</button>
      `;
      row.querySelector('button').addEventListener('click', () => startOptionDownload(m, { files: [f], label: f.name, totalSize: f.size || 0 }));
      el.mdOptions.appendChild(row);
    });
  }
}

// Minimal markdown -> HTML for the README block.
function renderMarkdown(text) {
  const lines = String(text).split('\n');
  const out = [];
  let inCode = false;
  let inFrontMatter = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (i === 0 && line.trim() === '---') { inFrontMatter = true; continue; }
    if (inFrontMatter) {
      if (line.trim() === '---') inFrontMatter = false;
      continue;
    }
    if (line.trim().startsWith('```')) {
      inCode = !inCode;
      out.push(inCode ? '<pre>' : '</pre>');
      continue;
    }
    if (inCode) { out.push(esc(line)); continue; }
    const h = line.match(/^(#{1,4})\s+(.*)$/);
    if (h) { out.push('<h' + h[1].length + '>' + esc(h[2]) + '</h' + h[1].length + '>'); continue; }
    if (!line.trim()) { out.push(''); continue; }
    out.push(esc(line));
  }
  return out.join('\n');
}

function ensureDownloadDir() {
  if (state.downloadDir) return Promise.resolve(state.downloadDir);
  return ML.pickDownloadDir().then((dir) => {
    if (dir) {
      state.downloadDir = dir;
      el.downloadDirText.textContent = dir;
      el.downloadDirText.title = dir;
    }
    return dir;
  });
}

// ---- Concurrent download scheduler (max N parallel) ----
const downloadQueue = [];        // pending { task, d }
let runningDownloads = 0;
let maxConcurrent = 2;           // configurable via settings

function pumpDownloadQueue() {
  while (runningDownloads < maxConcurrent && downloadQueue.length > 0) {
    const job = downloadQueue.shift();
    // Skip cancelled/paused tasks (record removed, status flipped while
    // queued). Pausing a still-queued task used to leave it in the queue and
    // it started downloading anyway as soon as a slot freed up.
    const rec = state.downloads[job.task.id];
    if (!rec || rec.status === 'cancelled' || rec.status === 'paused') continue;
    runningDownloads++;
    runDownload(job.task, job.d).finally(() => {
      runningDownloads--;
      pumpDownloadQueue();
    });
  }
}

function enqueueDownload(task, d) {
  downloadQueue.push({ task, d });
  renderDownloadQueue();
  pumpDownloadQueue();
}

async function runDownload(task, d) {
  d.started = true; // a live main-process controller now exists
  renderDownloadQueue();
  showToast('开始下载：' + d.name);
  const result = task.url ? await ML.downloadUrl(task) : await ML.downloadStart(task);
  const cur = state.downloads[task.id];
  if (!cur) return;
  if (result.ok) {
    cur.status = 'done';
    cur.loaded = cur.total || cur.loaded;
    if (result.verification && result.verification.length) {
      const bad = result.verification.filter((v) => !v.ok);
      cur.verify = bad.length ? 'mismatch' : 'ok';
      cur.verifyDetail = result.verification;
    }
    if (result.skipped) showToast('文件已存在，跳过：' + d.name);
    else showToast('下载完成：' + d.name);
    if (cur.verify === 'mismatch') showToast('警告：' + d.name + ' 的 SHA256 与源站不一致，请重新下载');
    try { if (document.hidden && ML.notifyDownloadDone) ML.notifyDownloadDone(d.name); } catch (_) {}
    if (!state.folders.includes(task.destDir)) {
      state.folders.push(task.destDir);
      await ML.saveFolders(state.folders);
      renderFolders();
    }
    await refreshModels();
  } else if (result.cancelled) {
    cur.status = 'cancelled';
    showToast('已取消：' + d.name);
  } else {
    cur.status = 'error';
    cur.error = result.error;
    showToast('下载失败：' + (result.error || '未知错误'));
  }
  renderDownloadQueue();
}

// Start downloading one "download option" (a quantization, possibly split into shards).
async function startOptionDownload(model, opt) {
  const dir = await ensureDownloadDir();
  if (!dir) { showToast('请选择下载目录'); return; }
  const files = opt.files && opt.files.length ? opt.files : [opt.file].filter(Boolean);
  if (!files.length) { showToast('没有可下载的文件'); return; }
  const totalSize = opt.totalSize || files.reduce((s, f) => s + (f.size || 0), 0);
  // check disk space before starting (10% headroom)
  if (totalSize) {
    const space = await ML.checkDiskSpace(dir, totalSize * 1.1);
    if (space.ok && !space.enough) {
      showToast('磁盘空间不足，需要 ' + formatSize(totalSize) + '，可用 ' + formatSize(space.free));
      return;
    }
  }
  const id = 'dl-' + (++state.downloadSeq) + '-' + Date.now();
  const task = {
    id, repoId: model.id, files, destDir: dir,
    sourceKey: model.source, kind: 'repo', revision: state.hfRevision || undefined,
  };
  const displayName = (opt.label && opt.label !== '其它') ? opt.label + ' · ' + files[0].name : files[0].name;
  state.downloads[id] = {
    id, name: displayName, status: 'pending', loaded: 0, total: totalSize, speed: 0, task,
  };
  enqueueDownload(task, state.downloads[id]);
}

function renderDownloadQueue() {
  const tasks = Object.values(state.downloads);
  const active = tasks.filter((d) => d.status === 'downloading' || d.status === 'pending' || d.status === 'paused').length;
  if (ML.reportActiveDownloads) ML.reportActiveDownloads(active);
  persistDownloads();
  el.downloadCount.textContent = tasks.length;
  const statsEl = document.getElementById('download-stats');
  if (statsEl) {
    const done = tasks.filter(d => d.status === 'done').length;
    const failed = tasks.filter(d => d.status === 'error' || d.status === 'cancelled' || d.status === 'stalled').length;
    statsEl.textContent = '全部 ' + tasks.length + ' · 进行中 ' + active + ' · 已完成 ' + done + ' · 失败 ' + failed;
  }
  if (!tasks.length) {
    el.downloadQueue.innerHTML = '<div class="cmd-hint">暂无下载任务</div>';
    return;
  }
  el.downloadQueue.innerHTML = '';
  tasks.forEach((d) => {
    const item = document.createElement('div');
    item.className = 'dl-item ' + (d.status === 'done' ? 'done' : d.status === 'error' ? 'error' : '');
    item.dataset.id = d.id;
    const pct = d.total > 0 ? Math.min(100, Math.round(d.loaded / d.total * 100)) : 0;
    let statusText = d.status;
    if (d.status === 'downloading') {
      statusText = `${formatSize(d.loaded)} / ${d.total ? formatSize(d.total) : '?'}  ${d.speed ? formatSize(d.speed) + '/s' : ''}`;
    } else if (d.status === 'done') {
      statusText = '完成 · ' + formatSize(d.loaded) +
        (d.verify === 'ok' ? ' · ✓ SHA256 已校验' : d.verify === 'mismatch' ? ' · ✗ 校验失败（建议重下）' : '');
    }
    else if (d.status === 'error') statusText = '失败：' + (d.error || '未知错误');
    else if (d.status === 'pending') statusText = '准备中...';
    else if (d.status === 'cancelled') statusText = '已取消';
    item.innerHTML = `
      <div class="dl-item-name" title="${esc(d.name)}">${esc(d.name)}</div>
      <div class="dl-item-status">${esc(statusText)}</div>
      <div class="dl-progress-bg"><div class="dl-progress-bar" style="width:${pct}%"></div></div>
      <div class="dl-item-actions">
        ${(d.status === 'downloading' || d.status === 'pending') ? '<button data-act="pause">暂停</button><button data-act="cancel">取消</button>' : ''}
        ${d.status === 'paused' ? '<button data-act="resume">继续</button><button data-act="cancel">取消</button>' : ''}
        ${(d.status === 'error' || d.status === 'cancelled') ? '<button data-act="retry">重试</button>' : ''}
      </div>
    `;
    item.querySelectorAll('button').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const act = btn.getAttribute('data-act');
        if (act === 'cancel') {
          await ML.downloadCancel(d.id);
          // Remove from queue and UI regardless of whether a live stream existed,
          // so a queued-but-not-started task cannot leave a stale active count.
          const qi = downloadQueue.findIndex(j => j.task && j.task.id === d.id);
          if (qi !== -1) downloadQueue.splice(qi, 1);
          d.status = 'cancelled';
          renderDownloadQueue();
        }
        else if (act === 'pause') {
          await ML.downloadPause(d.id);
          d.status = 'paused';
          // A paused-but-queued job must leave the scheduler queue too, or it
          // starts downloading anyway when a concurrency slot frees up.
          const qj = downloadQueue.findIndex(j => j.task && j.task.id === d.id);
          if (qj !== -1) downloadQueue.splice(qj, 1);
          renderDownloadQueue();
        }
        else if (act === 'resume') {
          if (d.restored || !d.task) {
            // Restored task has no live main-process controller — start a fresh download (resumes from .part)
            const newId = (d.task?.kind === 'url' ? 'url-' : 'dl-') + (++state.downloadSeq) + '-' + Date.now();
            const newTask = { ...d.task, id: newId };
            const nd = { id: newId, name: d.name, status: 'pending', loaded: d.loaded || 0, total: d.total, speed: 0, task: newTask };
            state.downloads[newId] = nd;
            delete state.downloads[d.id];
            enqueueDownload(newTask, nd);
          } else if (!d.started) {
            // Paused while still queued: no controller exists to resume, so
            // re-enqueue the job through the scheduler instead.
            d.status = 'pending';
            enqueueDownload(d.task, d);
          } else {
            await ML.downloadResume(d.id); d.status = 'downloading'; renderDownloadQueue();
          }
        }
        else if (act === 'retry') {
          const task = d.task;
          if (!task) { showToast('无法重试：缺少任务信息'); return; }
          // fresh id so progress events don't collide with the old task
          const newId = (task.kind === 'url' ? 'url-' : 'dl-') + (++state.downloadSeq) + '-' + Date.now();
          const newTask = { ...task, id: newId };
          const nd = {
            id: newId, name: d.name, status: 'pending', loaded: 0,
            total: d.total, speed: 0, error: null, task: newTask,
          };
          state.downloads[newId] = nd;
          delete state.downloads[d.id];
          enqueueDownload(newTask, nd);
        }
      });
    });
    el.downloadQueue.appendChild(item);
  });
}

ML.onDownloadProgress((p) => {
  const d = state.downloads[p.id];
  if (!d) return;
  if (d.status === 'paused' && p.status === 'downloading') return; // keep paused UI state
  // Integrity check ticks are advisory: keep the download at 100% and show a
  // separate label instead of flipping status to an unknown "verifying" value.
  if (p.status === 'verifying' || p.status === 'verified') {
    d.verifyStatus = p.status;
    const node0 = (function () { for (const c of el.downloadQueue.children) if (c.dataset && c.dataset.id === p.id) return c; return null; })();
    if (node0) {
      const se = node0.querySelector('.dl-item-status');
      if (se) se.textContent = p.status === 'verifying' ? '校验完整性中（' + (p.name || '') + '）...' : (p.ok ? '✓ 校验通过' : '✗ 校验失败');
    }
    return;
  }
  d.status = p.status;
  d.loaded = p.loaded || 0;
  d.total = p.total || d.total;
  d.speed = p.speed || 0;
  // Progress ticks used to destroy and rebuild every card (plus a disk write)
  // every 400ms. While actively downloading, patch just the text + bar.
  let node = null;
  for (const child of el.downloadQueue.children) {
    if (child.dataset && child.dataset.id === p.id) { node = child; break; }
  }
  if (node && p.status === 'downloading') {
    const statusEl = node.querySelector('.dl-item-status');
    const bar = node.querySelector('.dl-progress-bar');
    if (statusEl) statusEl.textContent = `${formatSize(d.loaded)} / ${d.total ? formatSize(d.total) : '?'}  ${d.speed ? formatSize(d.speed) + '/s' : ''}`;
    if (bar && d.total > 0) bar.style.width = Math.min(100, Math.round(d.loaded / d.total * 100)) + '%';
    persistDownloads();
    return;
  }
  renderDownloadQueue();
});

// Closing the window within a debounce window (600ms sessions / 700ms notes)
// used to lose the last message or edit: the timers died with the page. The
// main process exposes a synchronous flush specifically for beforeunload.
window.addEventListener('beforeunload', () => {
  try {
    if (!ML.flushState) return;
    const payload = {};
    if (chatState.saveTimer) {
      clearTimeout(chatState.saveTimer);
      chatState.saveTimer = null;
      syncCurrentSession();
      payload.sessions = { activeId: chatState.activeSessionId, sessions: chatState.sessions };
    }
    if (noteState.saveTimer && noteState.pendingPayload) {
      clearTimeout(noteState.saveTimer);
      noteState.saveTimer = null;
      payload.workNote = noteState.pendingPayload;
      noteState.pendingPayload = null;
    }
    // The download queue lives behind a 1.5s debounce that progress ticks keep
    // pushing back; without an explicit flush it was lost on every close.
    if (saveDownloadsTimer) { clearTimeout(saveDownloadsTimer); saveDownloadsTimer = null; }
    saveDownloadsFirstAt = 0;
    // Init restores downloads at the very top now; don't write the field
    // until that has completed, or a fast close overwrites the saved queue.
    if (downloadsRestored) payload.downloads = Object.values(state.downloads);
    ML.flushState(payload);
  } catch (_) { /* best effort; never block window close */ }
});

let downloadsRestored = false;

// ---- Init ----
(async () => {
  // POLISH v9: keep the shell layout in sync from the very first paint.
  document.body.dataset.view = state.view || 'chat';

  // Cold-start settings: theme / language / visible model columns were only
  // restored inside openSettings(), so a user who picked dark + English + hid
  // columns saw the light/zh defaults on every launch until they opened the
  // settings modal once. Apply the saved values BEFORE the first real render.
  try {
    const bootSettings = await ML.loadSettings();
    if (bootSettings) {
      const bootTheme = bootSettings.theme || 'light';
      applyTheme(bootTheme);
      const themeSel = document.getElementById('settings-theme');
      if (themeSel) themeSel.value = bootTheme;
      const bootLang = bootSettings.lang || 'zh';
      if (typeof applyLanguage === 'function') applyLanguage(bootLang);
      const langSel = document.getElementById('settings-lang');
      if (langSel) langSel.value = bootLang;
      // Concurrent-download limit was only restored inside openSettings(), so
      // it silently reset to 2 on every launch until settings was opened once.
      maxConcurrent = bootSettings.concurrent || 2;
      chatState.autoWebForFacts = bootSettings.autoWebForFacts !== false;
      if (bootSettings.cols) state.cols = bootSettings.cols;
      for (const [id, key] of [['col-arch', 'arch'], ['col-quant', 'quant'],
        ['col-ctx', 'ctx'], ['col-params', 'params']]) {
        const box = document.getElementById(id);
        if (box) box.checked = state.cols[key] !== false;
      }
    }
  } catch (e) { /* no saved settings yet on a fresh install: keep defaults */ }

  // Restore unfinished downloads FIRST. beforeunload only persists the queue
  // once downloadsRestored is true; doing this after several other awaits
  // meant a fast close overwrote the saved queue with an empty one.
  try {
    const saved = await ML.loadDownloads();
    if (saved && saved.length) {
      for (const t of saved) {
        state.downloads[t.id] = {
          id: t.id, name: t.name, status: 'paused', loaded: t.loaded || 0,
          total: t.total || 0, speed: 0, task: t.task, error: t.error || '',
          restored: true,
        };
        state.downloadSeq = Math.max(state.downloadSeq, parseInt(String(t.id).match(/\d+/)?.[0] || '0', 10));
      }
    }
  } catch (e) { /* ignore */ }
  downloadsRestored = true;
  state.folders = await ML.loadFolders();
  state.notes = await ML.loadNotes();
  // GPU detection spawns nvidia-smi + PowerShell CIM + WMI (hundreds of ms).
  // Do NOT block first paint on it: render the UI immediately, fill GPUs in the background.
  state.gpus = [];
  state.brands = await ML.getBrands();
  renderGpuInfo();
  ML.getGpus().then((gpus) => {
    state.gpus = gpus || [];
    renderGpuInfo();
    renderSettingsGpus();
    renderModels(); // re-evaluate VRAM fit badges once GPUs arrive
  }).catch(() => {});
  const btnRefreshGpu = document.getElementById('btn-refresh-gpu');
  if (btnRefreshGpu) {
    btnRefreshGpu.addEventListener('click', async () => {
      btnRefreshGpu.textContent = '检测中';
      state.gpus = await ML.refreshGpus();
      renderGpuInfo();
      renderSettingsGpus();
      renderModels();
      btnRefreshGpu.textContent = '刷新';
      showToast('已检测到 ' + state.gpus.length + ' 张显卡');
    });
  }
  renderSettingsGpus();
  renderFolders();
  await refreshModels();
  renderDownloadQueue();
  // 2026-12-10: the app now opens straight into the AI chat. The chat view is
  // visible from first paint (HTML default), so seed its model/engine state here.
  // initChatView guards listeners against double-registration on later nav clicks.
  try { await initChatView(); } catch (_) { /* chat init must never block startup */ }
})();

// Debounced persistence of unfinished download tasks
let saveDownloadsTimer = null;
let saveDownloadsFirstAt = 0;
function persistDownloads() {
  const now = Date.now();
  if (!saveDownloadsFirstAt) saveDownloadsFirstAt = now;
  if (saveDownloadsTimer) clearTimeout(saveDownloadsTimer);
  // Progress ticks arrive every ~400ms and used to reset this timer forever,
  // so the queue was never persisted during an active download. Force a flush
  // once the write has been deferred past the max wait.
  const maxWaitReached = now - saveDownloadsFirstAt >= 5000;
  saveDownloadsTimer = setTimeout(flushDownloadsNow, maxWaitReached ? 0 : 1500);
}
function flushDownloadsNow() {
  if (saveDownloadsTimer) { clearTimeout(saveDownloadsTimer); saveDownloadsTimer = null; }
  saveDownloadsFirstAt = 0;
  try { ML.saveDownloads(Object.values(state.downloads)); } catch (e) { /* ignore */ }
}

// ============================================================
// AI 对话模块 —— 以「模型」为中心
//
// 核心路径：选一个本机 GGUF → 内置引擎直接起 → 开聊。
// 软件自带 llama.cpp 运行时，用户不需要装 Ollama / LM Studio。
// 外部后端（Ollama / LM Studio / 外部 llama.cpp）作为可选增强。
// 全程只连 127.0.0.1。
// ============================================================
const chatState = {
  backends: [],       // 外部后端
  backend: null,      // 选中的外部后端 key；null = 用内置引擎
  models: [],         // 外部后端的模型列表
  model: null,        // 当前模型 key（内置引擎时为模型文件路径）
  localModels: [],    // 本机 GGUF（内置引擎可直接用）
  importedModels: [], // 用户从任意路径导入的 GGUF（不依赖已添加文件夹）
  engineReady: false, // 内置引擎是否可用
  engineRunning: false,
  history: [],        // { role, content } — always points at the active session
  streaming: false,
  pending: false,
  sendEpoch: 0,     // bumped on stop / new send so a stale request cannot clobber UI state
  // --- work assistant state ---
  sessions: [],       // [{ id, title, createdAt, updatedAt, messages }]
  activeSessionId: null,
  contextFiles: [],   // [{ name, path, content, truncated }] — injected each turn
  mode: 'general',
  saveTimer: null,
  memory: null,       // global memory { facts, budget, enabled }
};

// Load global memory as soon as chatState exists (own IIFE, after the const —
// doing this inside the boot IIFE above hit a TDZ on chatState). Async so the
// first chat already carries the facts; failures just leave memory empty.
(async () => {
  try { if (ML.memoryLoad) chatState.memory = await ML.memoryLoad(); } catch (_) {}
  if (!chatState.memory) chatState.memory = { facts: [], budget: 800, enabled: true };
})();

// Short, concrete system prompts. Small local models follow short instructions
// far better than long ones — these are deliberately terse.
const WORK_MODES = {
  general: '',
  summary: '你是文档分析助手。严格依据用户提供的资料作答，不要编造。用简洁条目列出要点，最后给出一句结论。',
  writing: '你是中文写作编辑。保留原意，使表达更清晰、简洁、专业。先给出改写后的完整版本，再用两三句说明改动。',
  translate: '你是专业翻译。忠实原文、术语准确、表达自然。只输出译文，不解释。',
  code: '你是资深程序员。只指出真实存在的问题（bug、边界、安全、性能），按严重程度排序，并给出修改后的关键代码。不要空泛建议。',
  data: '你是数据分析助手。只依据用户提供的数据回答，说明计算口径；数据不足时明确说无法判断，绝不编造数字。',
  meeting: '你是会议纪要秘书。严格依据用户提供的会议记录/录音文字整理，不得编造未提及的发言或结论。固定按四段输出：①【会议信息】时间/地点/参会人（缺失就写"未提及"）；②【议题与讨论】每个议题一句话；③【结论】明确列出的决定；④【待办事项】用表格，列为「事项 | 负责人 | 截止时间 | 状态」，缺失项写"待定"。只输出纪要，不写解释。',
  email: '你是商务邮件写作助手。根据用户的意图写一封完整邮件。固定按四段输出：①【主题】一行；②【称呼】；③【正文】分段、语气得体、信息完整；④【落款】。用户没给的信息用占位符（如 [姓名]），不要编造具体人名公司名。只输出邮件，不写解释。',
  weekly: '你是周报助手。严格依据用户提供的工作记录撰写周报，不编造数据。固定按四段输出：①【本周完成】条目列表；②【关键数据】用表格「指标 | 数值 | 环比」，没数据写"未提供"；③【风险与问题】；④【下周计划】条目列表，每条带预期产出。只输出周报，不写解释。',
};

// ---- AI toolbox: tasks, not a software catalogue --------------------------
// Each card opens a chat already configured with the matching work mode and a
// concrete prompt. The user supplies only their own material — no setup.
const AI_TOOL_ICONS = {
  summary: '<path d="M4 6h16M4 11h12M4 16h9"/><path d="m17 15 2 2 3-4"/>',
  translate: '<path d="M4 5h10M9 3v2M6 5c0 5 3 8 8 9M4 11c2 3 5 5 9 6"/><path d="m13 20 4-9 4 9M15 17h6"/>',
  writing: '<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4 12.5-12.5z"/>',
  email: '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="m3 7 9 6 9-6"/>',
  weekly: '<rect x="4" y="3" width="16" height="18" rx="2"/><path d="M8 8h8M8 12h8M8 16h5"/>',
  meeting: '<path d="M8 3h8a2 2 0 0 1 2 2v16l-6-3-6 3V5a2 2 0 0 1 2-2z"/><path d="M9 9h6M9 13h6"/>',
  code: '<path d="m8 8-4 4 4 4M16 8l4 4-4 4M14 4l-4 16"/>',
  data: '<path d="M4 20V10M10 20V4M16 20v-7M22 20H2"/>',
  doc: '<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5M9 13h6M9 17h4"/>',
  search: '<circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/>',
  research: '<circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5M8 11h6M11 8v6"/>',
  folder: '<path d="M4 7h6l2 2h8v10H4z"/>',
  pc: '<rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/>',
};

const AI_TOOL_GROUPS = [
  { title: '写作与文档', hint: '贴入内容，直接出成品', tools: [
    { name: '总结提炼', desc: '长文变要点，附一句结论', icon: 'summary', mode: 'summary', web: 0, prompt: '请总结下面资料的要点，用清晰条目列出，控制在 300 字以内：\n' },
    { name: '翻译润色', desc: '中英互译，保留原意格式', icon: 'translate', mode: 'translate', web: 0, prompt: '请把下面的内容翻译成另一种语言（中译英/英译中），保持原意和格式：\n' },
    { name: '改写润色', desc: '表达更清晰、专业、简洁', icon: 'writing', mode: 'writing', web: 0, prompt: '请把下面这段文字改写得更清晰、简洁、专业，保留原意：\n' },
    { name: '写邮件', desc: '给要点，出完整商务邮件', icon: 'email', mode: 'email', web: 0, prompt: '请帮我写一封邮件，收件人、目的和要点如下：\n' },
    { name: '写周报', desc: '工作记录整理成结构化周报', icon: 'weekly', mode: 'weekly', web: 0, prompt: '请把下面的工作记录整理成周报：\n' },
    { name: '会议纪要', desc: '贴记录，出结论和待办表格', icon: 'meeting', mode: 'meeting', web: 0, prompt: '请把下面的会议记录整理成结构化会议纪要：\n' },
  ] },
  { title: '代码与数据', hint: '审查、解读、产出文件', tools: [
    { name: '代码审查', desc: '只报真问题，给关键改法', icon: 'code', mode: 'code', web: 0, prompt: '请审查下面的代码，只指出真实问题并给出修改后的关键片段：\n' },
    { name: '数据解读', desc: '说明口径，缺数据不编造', icon: 'data', mode: 'data', web: 0, prompt: '请分析下面的数据，说明计算口径和结论；数据不足时直接说明：\n' },
    { name: '生成文档', desc: '产出完整文档，用回答下方的「存为文档」保存成 Word/PDF', icon: 'doc', mode: 'general', web: 0, prompt: '请根据我接下来给的内容写一份结构完整、可直接使用的文档（用标题和分节组织，不要写任何 [[标记]]，不要试图自己保存文件）：\n' },
  ] },
  { title: '联网与研究', hint: '实时检索，带来源回答', tools: [
    { name: '实时搜索', desc: '查最新信息，附来源链接', icon: 'search', mode: 'general', web: 1, prompt: '请联网搜索并总结下面的问题，附上来源链接：\n' },
    { name: '对比调研', desc: '多方案对比，给明确建议', icon: 'research', mode: 'general', web: 1, prompt: '请联网搜索并对比下面几个选项的优缺点，给出明确建议和来源：\n' },
  ] },
  { title: '电脑操作', hint: '本地执行，动文件前会确认', tools: [
    { name: '找文件', desc: '按大小/时间列出本地文件', icon: 'folder', mode: 'general', web: 0, prompt: '列出我桌面上最大的 10 个文件，按大小排序（用脚本查询，别猜）' },
    { name: '打开应用', desc: '说一句，直接打开本机软件', icon: 'pc', mode: 'general', web: 0, prompt: '帮我打开记事本' },
    { name: '电脑配置', desc: '判断能不能跑本地大模型', icon: 'pc', mode: 'general', web: 0, prompt: '查看我的电脑配置，说明能否流畅运行本地 7B 模型' },
  ] },
];

// ---- Office template library ----------------------------------------------
// Each template has a chat prompt (ends where the user pastes material) and a
// skill prompt with {{input}} so the same workflow can be triggered by API
// clients such as Cherry Studio after one-click install.
const OFFICE_TEMPLATES = [
  { name: '会议纪要', desc: '记录 → 信息/议题/结论/待办表', icon: 'meeting', mode: 'meeting',
    prompt: WORK_MODES.meeting + '\n\n请整理下面的会议记录：\n',
    skillPrompt: WORK_MODES.meeting + '\n\n请整理下面的会议记录：\n{{input}}' },
  { name: '写周报', desc: '工作记录 → 完成/数据/风险/计划', icon: 'weekly', mode: 'weekly',
    prompt: WORK_MODES.weekly + '\n\n请把下面的工作记录整理成周报：\n',
    skillPrompt: WORK_MODES.weekly + '\n\n请把下面的工作记录整理成周报：\n{{input}}' },
  { name: '商务邮件', desc: '要点 → 主题/称呼/正文/落款', icon: 'email', mode: 'email',
    prompt: WORK_MODES.email + '\n\n请按下面的意图写一封邮件：\n',
    skillPrompt: WORK_MODES.email + '\n\n请按下面的意图写一封邮件：\n{{input}}' },
  { name: '项目方案', desc: '目标 → 背景/路径/里程碑/风险', icon: 'doc', mode: 'general',
    prompt: '你是项目方案顾问。只依据用户给的目标和约束写方案，不编造数据。固定四段：①【目标与范围】；②【实施路径】分阶段列动作；③【里程碑】用表格「阶段 | 产出 | 时间」，缺时间写"待定"；④【风险与对策】。只输出方案。\n\n请基于下面的目标写项目方案：\n',
    skillPrompt: '你是项目方案顾问。只依据用户给的目标和约束写方案，不编造数据。固定四段：①【目标与范围】；②【实施路径】分阶段列动作；③【里程碑】用表格「阶段 | 产出 | 时间」，缺时间写"待定"；④【风险与对策】。只输出方案。\n\n请基于下面的目标写项目方案：\n{{input}}' },
  { name: 'PPT 大纲', desc: '主题 → 逐页标题与要点', icon: 'data', mode: 'general',
    prompt: '你是演示文稿策划。按 8-12 页输出大纲，每页给出「页码、标题、3 条以内要点、需要的图表类型」，只输出大纲，不写旁白。\n\n请为下面的主题生成 PPT 大纲：\n',
    skillPrompt: '你是演示文稿策划。按 8-12 页输出大纲，每页给出「页码、标题、3 条以内要点、需要的图表类型」，只输出大纲，不写旁白。\n\n请为下面的主题生成 PPT 大纲：\n{{input}}' },
  { name: '复盘总结', desc: '事件 → 事实/原因/经验/行动项', icon: 'research', mode: 'general',
    prompt: '你是复盘教练。严格依据用户提供的经过，按四段输出：①【事实时间线】；②【关键判断点】；③【做得好的 / 待改进的】；④【下一步行动】表格「行动 | 负责人 | 时间」。不编造、不甩锅。\n\n请基于下面的经过做复盘：\n',
    skillPrompt: '你是复盘教练。严格依据用户提供的经过，按四段输出：①【事实时间线】；②【关键判断点】；③【做得好的 / 待改进的】；④【下一步行动】表格「行动 | 负责人 | 时间」。不编造、不甩锅。\n\n请基于下面的经过做复盘：\n{{input}}' },
];

function renderOfficePack() {
  const grid = document.getElementById('office-pack-grid');
  if (!grid || grid.childElementCount) return;
  for (const tpl of OFFICE_TEMPLATES) {
    const card = document.createElement('div');
    card.className = 'office-card';
    card.setAttribute('data-office-name', tpl.name);
    const icon = document.createElement('div');
    icon.className = 'ai-tool-icon';
    icon.innerHTML = '<svg viewBox="0 0 24 24">' + (AI_TOOL_ICONS[tpl.icon] || '') + '</svg>';
    const name = document.createElement('div');
    name.className = 'ai-tool-name'; name.textContent = tpl.name;
    const desc = document.createElement('div');
    desc.className = 'ai-tool-desc'; desc.textContent = tpl.desc;
    const use = document.createElement('button');
    use.className = 'secondary-btn small-btn'; use.textContent = t('office.use') || '直接用';
    use.setAttribute('data-office-use', tpl.name);
    const install = document.createElement('button');
    install.className = 'primary-btn small-btn'; install.textContent = t('office.install') || '装为技能';
    install.setAttribute('data-office-install', tpl.name);
    card.appendChild(icon); card.appendChild(name); card.appendChild(desc);
    const actions = document.createElement('div');
    actions.className = 'office-card-actions';
    actions.appendChild(use); actions.appendChild(install);
    card.appendChild(actions);
    grid.appendChild(card);
  }
}

function bindOfficePack() {
  const grid = document.getElementById('office-pack-grid');
  if (grid && !grid.dataset.bound) {
    grid.dataset.bound = '1';
    grid.addEventListener('click', (e) => {
      const use = e.target.closest('[data-office-use]');
      const inst = e.target.closest('[data-office-install]');
      if (!use && !inst) return;
      const key = use ? use.getAttribute('data-office-use') : inst.getAttribute('data-office-install');
      const tpl = OFFICE_TEMPLATES.find((x) => x.name === key);
      if (!tpl) return;
      if (use) {
        goToChatWithPrompt(tpl.prompt, 0, tpl.mode);
        return;
      }
      if (inst) {
        const list = loadCustomSkills();
        if (list.some((s) => String(s.name) === tpl.name)) {
          showToast(t('office.installed') || '这个技能已经在「我的技能」里了');
          return;
        }
        list.unshift({ name: tpl.name, desc: tpl.desc + '（办公模板）', prompt: tpl.skillPrompt, web: 0, at: Date.now(), source: 'office-template' });
        if (saveCustomSkills(list)) {
          renderCustomSkills();
          showToast((t('office.installedOk') || '已装入我的技能') + ' · skill:' + tpl.name);
        }
      }
    });
  }
  document.querySelectorAll('[data-office-export]').forEach((btn) => {
    if (btn.dataset.bound) return;
    btn.dataset.bound = '1';
    btn.addEventListener('click', () => exportChat(btn.getAttribute('data-office-export')));
  });
}

function renderAiToolbox() {
  const box = document.getElementById('ai-toolbox');
  if (!box || box.childElementCount) return;
  for (const group of AI_TOOL_GROUPS) {
    const sec = document.createElement('section');
    sec.className = 'ai-tool-group';
    const head = document.createElement('div');
    head.className = 'ai-tool-group-head';
    const title = document.createElement('div');
    title.className = 'ai-tool-group-title';
    title.textContent = group.title;
    const hint = document.createElement('div');
    hint.className = 'ai-tool-group-hint';
    hint.textContent = group.hint;
    head.appendChild(title);
    head.appendChild(hint);
    const grid = document.createElement('div');
    grid.className = 'ai-tool-grid';
    for (const tool of group.tools) {
      const btn = document.createElement('button');
      btn.className = 'tool-example ai-tool';
      btn.setAttribute('data-chat-prompt', tool.prompt);
      btn.setAttribute('data-chat-web', String(tool.web));
      btn.setAttribute('data-mode', tool.mode);
      const icon = document.createElement('span');
      icon.className = 'ai-tool-icon';
      icon.innerHTML = '<svg viewBox="0 0 24 24">' + (AI_TOOL_ICONS[tool.icon] || '') + '</svg>';
      const name = document.createElement('span');
      name.className = 'ai-tool-name';
      name.textContent = tool.name;
      const desc = document.createElement('span');
      desc.className = 'ai-tool-desc';
      desc.textContent = tool.desc;
      btn.appendChild(icon);
      btn.appendChild(name);
      btn.appendChild(desc);
      if (tool.web) {
        const tag = document.createElement('span');
        tag.className = 'ai-tool-tag';
        tag.textContent = '联网';
        btn.appendChild(tag);
      }
      grid.appendChild(btn);
    }
    sec.appendChild(head);
    sec.appendChild(grid);
    box.appendChild(sec);
  }
}

// Keep a clean copy of the welcome screen so "new chat" can restore it.
let welcomeTemplate = null;
try {
  const w = document.querySelector('#chat-messages .chat-welcome');
  if (w) welcomeTemplate = w.cloneNode(true);
} catch (_) { /* ignore */ }

function currentSession() {
  return chatState.sessions.find((s) => s.id === chatState.activeSessionId) || null;
}

// ================= Global memory UI =================
function memoryPersist() {
  if (!ML.memorySave) return;
  ML.memorySave(chatState.memory).catch(() => {});
}

function memoryFiltered() {
  const q = (document.getElementById('memory-search')?.value || '').trim().toLowerCase();
  const facts = (chatState.memory && chatState.memory.facts) || [];
  if (!q) return facts;
  return facts.filter((f) => f.text.toLowerCase().includes(q) || (f.tag || '').toLowerCase().includes(q));
}

function renderMemoryList() {
  const box = document.getElementById('memory-list');
  if (!box) return;
  const facts = memoryFiltered();
  box.innerHTML = '';
  if (!facts.length) {
    const empty = document.createElement('div');
    empty.className = 'memory-empty';
    empty.textContent = (document.getElementById('memory-search')?.value || '')
      ? '没有匹配的记忆' : '还没有记忆。点「添加记忆」写下第一条——比如你的名字、工作方向或长期规矩。';
    box.appendChild(empty);
    return;
  }
  const sorted = facts.slice().sort((a, b) => (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0) || (b.updatedAt || 0) - (a.updatedAt || 0));
  for (const f of sorted) {
    const card = document.createElement('div');
    card.className = 'memory-item' + (f.enabled ? '' : ' memory-off');
    const head = document.createElement('div');
    head.className = 'memory-item-head';
    const tag = document.createElement('span');
    tag.className = 'memory-tag' + (f.pinned ? ' memory-tag-pin' : '');
    tag.textContent = f.pinned ? '★ ' + (f.tag || '置顶') : (f.tag || '记忆');
    head.appendChild(tag);
    const meta = document.createElement('span');
    meta.className = 'memory-meta';
    meta.textContent = '引用 ' + (f.hits || 0);
    head.appendChild(meta);
    const acts = document.createElement('div');
    acts.className = 'memory-item-acts';
    const mk = (label, title, fn) => {
      const b = document.createElement('button');
      b.className = 'memory-act';
      b.textContent = label;
      b.title = title;
      b.addEventListener('click', fn);
      return b;
    };
    acts.appendChild(mk(f.pinned ? '☆' : '★', f.pinned ? '取消置顶' : '置顶（始终注入）', () => {
      const M = window.MemoryStore;
      if (!M) { showToast('记忆模块未加载，请重启软件'); return; }
      chatState.memory = M.updateFact(chatState.memory, f.id, { pinned: !f.pinned }).memory;
      memoryPersist(); renderMemoryList();
    }));
    acts.appendChild(mk(f.enabled ? '◉' : '○', f.enabled ? '暂停此条' : '启用此条', () => {
      const M = window.MemoryStore;
      if (!M) { showToast('记忆模块未加载，请重启软件'); return; }
      chatState.memory = M.updateFact(chatState.memory, f.id, { enabled: !f.enabled }).memory;
      memoryPersist(); renderMemoryList();
    }));
    acts.appendChild(mk('✎', '编辑', () => openMemoryEditor(f)));
    acts.appendChild(mk('×', '删除', () => {
      const M = window.MemoryStore;
      if (!M) return;
      chatState.memory = M.deleteFact(chatState.memory, f.id).memory;
      memoryPersist(); renderMemoryList();
    }));
    head.appendChild(acts);
    card.appendChild(head);
    const body = document.createElement('div');
    body.className = 'memory-item-text';
    body.textContent = f.text;
    card.appendChild(body);
    box.appendChild(card);
  }
}

function openMemoryEditor(existing) {
  const isEdit = !!existing;
  const text = window.prompt(isEdit ? '编辑这条记忆：' : '写下一条要长期记住的事实：', existing ? existing.text : '');
  if (text === null) return;
  if (!text.trim()) { showToast('内容不能为空'); return; }
  const tag = window.prompt('分类标签（可选，如 身份 / 偏好 / 规矩 / 项目）：', existing ? (existing.tag || '') : '') || '';
  const M = window.MemoryStore;
  if (!M) { showToast('记忆模块未加载，请重启软件'); return; }
  if (isEdit) {
    const r = M.updateFact(chatState.memory, existing.id, { text: text.trim(), tag: tag.trim() });
    if (r.ok) chatState.memory = r.memory;
  } else {
    const r = M.addFact(chatState.memory, text.trim(), { tag: tag.trim() });
    if (r.ok) chatState.memory = r.memory;
    else { showToast(r.error === 'limit' ? '记忆条数已达上限（200）' : '添加失败'); return; }
  }
  memoryPersist();
  renderMemoryList();
  showToast(isEdit ? '已更新' : '已记住');
}

function initMemoryView() {
  if (!chatState.memory) chatState.memory = { facts: [], budget: 800, enabled: true };
  const enabled = document.getElementById('memory-enabled');
  const budget = document.getElementById('memory-budget');
  const count = document.getElementById('memory-count');
  if (enabled) enabled.checked = chatState.memory.enabled !== false;
  if (budget) budget.value = String(chatState.memory.budget || 800);
  if (count) count.textContent = (chatState.memory.facts || []).length + ' 条';
  renderMemoryList();
}

(function bindMemoryUI() {
  const add = document.getElementById('memory-add');
  if (add) add.addEventListener('click', () => openMemoryEditor(null));
  const search = document.getElementById('memory-search');
  if (search) search.addEventListener('input', renderMemoryList);
  const enabled = document.getElementById('memory-enabled');
  if (enabled) enabled.addEventListener('change', () => {
    chatState.memory.enabled = enabled.checked; memoryPersist();
  });
  const budget = document.getElementById('memory-budget');
  if (budget) budget.addEventListener('change', () => {
    const v = Math.max(100, Math.min(4000, parseInt(budget.value, 10) || 800));
    budget.value = String(v); chatState.memory.budget = v; memoryPersist();
  });
  const exp = document.getElementById('memory-export');
  if (exp) exp.addEventListener('click', async () => {
    const M = window.MemoryStore;
    if (!M) return;
    const data = M.exportMemory(chatState.memory);
    try {
      const blob = new Blob([data], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url; a.download = 'modellodge-memory.json'; a.click();
      URL.revokeObjectURL(url);
      showToast('已导出');
    } catch (_) { showToast('导出失败'); }
  });
  const imp = document.getElementById('memory-import');
  if (imp) imp.addEventListener('click', () => {
    const input = document.createElement('input');
    input.type = 'file'; input.accept = '.json,application/json';
    input.addEventListener('change', async () => {
      const file = input.files && input.files[0];
      if (!file) return;
      try {
        const text = await file.text();
        const M = window.MemoryStore;
        const r = M.importMemory(text);
        if (!r.ok) { showToast('导入失败：' + r.error); return; }
        // Merge into existing rather than replace.
        let cur = chatState.memory;
        for (const f of r.memory.facts) {
          const added = M.addFact(cur, f.text, { tag: f.tag, pinned: f.pinned });
          if (added.ok) cur = added.memory;
        }
        chatState.memory = cur;
        memoryPersist(); initMemoryView();
        showToast('已导入 ' + r.count + ' 条');
      } catch (_) { showToast('导入失败'); }
    });
    input.click();
  });
})();

// Add a quick "记住" button to assistant messages: lets the user promote any
// answer fragment into a stable fact without leaving the chat.
function rememberFromBubble(bubble) {
  const text = (bubble && (bubble.dataset.raw || bubble.textContent) || '').trim();
  if (!text) return;
  const M = window.MemoryStore;
  if (!M) return;
  const suggested = text.length > 120 ? text.slice(0, 120) : text;
  const fact = window.prompt('把这条内容记为长期记忆（可精简成一句事实）：', suggested);
  if (fact === null || !fact.trim()) return;
  const tag = window.prompt('分类标签（可选）：', '') || '';
  const r = M.addFact(chatState.memory, fact.trim(), { tag: tag.trim() });
  if (!r.ok) { showToast(r.error === 'limit' ? '记忆已达上限' : '添加失败'); return; }
  chatState.memory = r.memory;
  memoryPersist();
  showToast('已记住，之后的对话会带上它');
}

function createSession() {
  const s = {
    id: 's-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6),
    title: '',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    messages: [],
    workLog: [],   // tool-execution timeline for the work panel
    artifacts: [], // generated files [{ name, path, at }]
  };
  chatState.sessions.unshift(s);
  chatState.activeSessionId = s.id;
  chatState.history = s.messages;
  return s;
}

function syncCurrentSession() {
  const s = currentSession();
  if (!s) return;
  s.messages = chatState.history;
  if (!s.title) {
    const first = chatState.history.find((m) => m.role === 'user');
    s.title = first ? first.content.replace(/\s+/g, ' ').slice(0, 24) : (t('chat.new') || '新对话');
  }
  s.updatedAt = Date.now();
}

function persistSessions(immediate) {
  syncCurrentSession();
  const run = async () => {
    try {
      await ML.saveChatSessions({ activeId: chatState.activeSessionId, sessions: chatState.sessions });
    } catch (_) { /* disk write failure must never break chat */ }
  };
  if (immediate) return run();
  if (chatState.saveTimer) clearTimeout(chatState.saveTimer);
  chatState.saveTimer = setTimeout(run, 600);
}

function cloneWelcome() {
  if (!welcomeTemplate) return null;
  const node = welcomeTemplate.cloneNode(true);
  node.querySelectorAll('[data-i18n]').forEach((x) => {
    const v = t(x.getAttribute('data-i18n'));
    if (v) x.textContent = v;
  });
  return node;
}

function renderHistoryMessages() {
  if (!el.chatMessages) return;
  el.chatMessages.innerHTML = '';
  if (!chatState.history.length) {
    const w = cloneWelcome();
    if (w) el.chatMessages.appendChild(w);
    return;
  }
  let lastUserAlts = 0;
  chatState.history.forEach((m) => {
    if (m.role === 'user') lastUserAlts = Array.isArray(m.alts) ? m.alts.length : 0;
    const bubble = appendChatMessage(m.role, m.content);
    // Replay web-search sources that were captured when the answer was made.
    // appendChatMessage returns the bubble node itself.
    if (m.role === 'assistant' && Array.isArray(m.sources) && m.sources.length && bubble) {
      attachSearchSources(bubble, m.sources);
    }
    // Restore the reply-variant badge (current = last in the option list).
    if (m.role === 'assistant' && bubble) {
      const wrap = bubble.closest('.chat-msg');
      const badge = wrap && wrap.querySelector('.chat-variant-badge');
      if (badge) badge.textContent = '版本 ' + (lastUserAlts + 1) + '/' + (lastUserAlts + 1);
    }
  });
  el.chatMessages.scrollTop = el.chatMessages.scrollHeight;
}

// A session that was never renamed carries the default "new chat" label, which
// makes every session look identical in the list. Surface real content instead:
// fall back to the last user message (or first non-empty message) so the list is
// actually recognisable after a restart.
function sessionDisplayTitle(s) {
  const raw = (s && s.title) ? String(s.title).trim() : '';
  const defs = ['新建对话', '新对话', 'New chat', '新会话'];
  const isDefault = !raw || defs.includes(raw);
  if (!isDefault) return raw;
  const msgs = (s && Array.isArray(s.messages)) ? s.messages : [];
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i];
    if (m && m.role === 'user' && m.content) {
      const txt = String(m.content).replace(/\s+/g, ' ').trim();
      if (txt) return txt.length > 24 ? txt.slice(0, 24) + '…' : txt;
    }
  }
  return defs[0];
}

function sessionTimeLabel(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  const now = new Date();
  const sameDay = d.toDateString() === now.toDateString();
  if (sameDay) {
    const hh = String(d.getHours()).padStart(2, '0');
    const mm = String(d.getMinutes()).padStart(2, '0');
    return hh + ':' + mm;
  }
  const yest = new Date(now.getTime() - 86400000);
  if (d.toDateString() === yest.toDateString()) return '昨天';
  return (d.getMonth() + 1) + '/' + d.getDate();
}

function renderChatSessions() {
  const box = document.getElementById('chat-sessions');
  if (!box) return;
  box.innerHTML = '';
  const sorted = chatState.sessions
    .slice()
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  if (!sorted.length) {
    const empty = document.createElement('div');
    empty.className = 'chat-session-empty';
    empty.textContent = t('chat.sessionEmpty');
    box.appendChild(empty);
    return;
  }
  // Show 12 at first, with an explicit "show more" — the main process keeps
  // up to 100 sessions, so silently slicing to 12 made older chats vanish.
  const PAGE = 12;
  let shown = Math.min(PAGE, sorted.length);
  const moreBtn = document.createElement('button');
  moreBtn.className = 'secondary-btn small-btn';
  moreBtn.style.margin = '6px 4px';
  moreBtn.addEventListener('click', () => {
    shown = Math.min(shown + PAGE, sorted.length);
    renderSlice();
  });
  const renderSlice = () => {
    box.innerHTML = '';
    sorted.slice(0, shown).forEach((s) => {
      const row = document.createElement('div');
      row.className = 'chat-session' + (s.id === chatState.activeSessionId ? ' active' : '');

      const title = document.createElement('button');
      title.className = 'chat-session-title';
      const disp = sessionDisplayTitle(s);
      title.textContent = disp;
      title.title = disp + (s.title && s.title !== disp ? '\n' + s.title : '');
      title.addEventListener('click', () => switchSession(s.id));

      const time = document.createElement('span');
      time.className = 'chat-session-time';
      time.textContent = sessionTimeLabel(s.updatedAt || s.createdAt);

      const del = document.createElement('button');
      del.className = 'chat-session-del';
      del.textContent = '×';
      del.title = t('chat.sessionDeleted');
      del.addEventListener('click', (e) => {
        e.stopPropagation();
        deleteSession(s.id);
      });

      row.appendChild(title);
      row.appendChild(time);
      row.appendChild(del);
      box.appendChild(row);
    });
    if (sorted.length > PAGE) {
      moreBtn.textContent = shown >= sorted.length
        ? ('已显示全部 ' + sorted.length + ' 个会话')
        : ('显示更多（' + shown + '/' + sorted.length + '）');
      moreBtn.disabled = shown >= sorted.length;
      box.appendChild(moreBtn);
    }
  };
  renderSlice();
}

function switchSession(id) {
  if (chatState.streaming) { showToast(t('chat.busy')); return; }
  if (id === chatState.activeSessionId) return;
  persistSessions();
  const s = chatState.sessions.find((x) => x.id === id);
  if (!s) return;
  chatState.activeSessionId = id;
  chatState.history = Array.isArray(s.messages) ? s.messages : [];
  // Files belong to a task, not to the whole app — never leak them across chats.
  chatState.contextFiles = [];
  renderContextBar();
  renderChatSessions();
  renderHistoryMessages();
  renderWorkPanel();
  persistSessions(true);
}

function deleteSession(id) {
  // Deleting the active session mid-stream used to rebuild the DOM while the
  // in-flight reply kept writing: the assistant message landed in the NEXT
  // session and was persisted there. Refuse while busy, like switchSession.
  if (chatState.streaming) { showToast(t('chat.busy')); return; }
  chatState.sessions = chatState.sessions.filter((s) => s.id !== id);
  if (chatState.activeSessionId === id) {
    if (!chatState.sessions.length) {
      createSession();
      // createSession only changes data — render all panes, or the deleted
      // session's bubbles and work panel stay on screen.
      chatState.history = [];
      chatState.contextFiles = [];
      renderContextBar();
      renderHistoryMessages();
      renderWorkPanel();
    } else {
      chatState.activeSessionId = chatState.sessions[0].id;
      chatState.history = chatState.sessions[0].messages || [];
      chatState.contextFiles = [];
      renderContextBar();
      renderHistoryMessages();
      renderWorkPanel();
    }
  }
  renderChatSessions();
  persistSessions(true);
  showToast(t('chat.sessionDeleted'));
}

// --- Time-sensitive question detection (rebuilt answer contract) ----------
// isTimeSensitiveQuestion() still drives auto-web and the soft "use reference
// values first" rule. The pattern detectors below are retained as diagnostic
// helpers only: they must NEVER rewrite an answer or strip chat history.
//   isTimeSensitiveQuestion() - detect questions that need live data
//   isStaleGpuHallucination() - recognise the concrete fabricated-GPU pattern
const TIME_SENSITIVE_RE = /最新|最近|当前|目前|现在|今年|去年|明年|20[12]\d|第[一二三四五六七八九十\d]+代|多少钱|价格|售价|发布|上市|出货|排行|排名|销量|最好|最强|最快|新款|现款|在售|下一代|取代|版本|latest|newest|current|price|release|launch|best|ranking/i;
// Concrete product-model questions ("介绍一下5090吧", "RTX 5090 参数") are
// just as knowledge-cutoff-sensitive as "最新显卡" — a 4B model will bluff a
// full spec sheet from memory. Detect a GPU/CPU model token so these get the
// same soft "prefer live reference values" rule. Kept narrow: grey cards
// (5000-series professional) and bare years must not trigger it.
// Product-model questions are knowledge-cutoff-sensitive even without words
// like "最新". \d{3,5}[A-Za-z0-9]* also matches suffixed variants the user
// actually types: 5090V2 / 5070ti / 5090D / 9070XT. Without this, "介绍一下
// 5090V2" slipped past the offline fabrication guard (2026-12-10 case).
const PRODUCT_MODEL_RE = /(?:\b(?:RTX|GTX|RX|Radeon|Arc)\s?)?(?:\b[3-9]\d{3}[A-Za-z]{0,3}\d{0,2}\b|\b[1-9]\d{2,4}[A-Za-z]{1,8}\b)/i;
// AMD X3D CPUs (9800X3D, 7800X3D, 9950X3D...) are concrete models too, but the
// \b boundary above fails right after a Chinese character, so they slipped
// past both the auto-web trigger and the fabrication guard. Match the suffix
// form explicitly without requiring a word boundary before the digits.
const AMD_X3D_RE = /\d{4}\s?X3D\b/i;
function isTimeSensitiveQuestion(text) {
  const s = String(text || '');
  return TIME_SENSITIVE_RE.test(s) || PRODUCT_MODEL_RE.test(s) || AMD_X3D_RE.test(s);
}
// Narrow on purpose: only block the well-known stale-GPU fabrication pattern,
// never a legitimate answer. Requires an outdated-year anchor together with a
// fabricated product/spec token, so "2024年发布的4090" factual chat is untouched.
function isStaleGpuHallucination(text) {
  const a = String(text || '');
  const staleYear = /(?:截至|截止|到目前为止)[^\n]{0,10}20(?:0\d|1\d|2[0-4])\s*年|(?:20(?:0\d|1\d|2[0-4]))\s*年\s*(?:10|1[0-2]|[1-9])\s*月/.test(a);
  if (!staleYear) return false;
  const invented = /RTX\s?5000|RTX\s?60\d{2}|GDDR6X|DLSS\s?3(?:\.0)?|Ada\s?Lovelace|GA103|CDNA\s?3/i.test(a);
  return invented;
}
// The 2026-12-10 "介绍一下5090吧" case: even with web search ON and 8 real
// sources attached, the model ignored them and wrote a long DISCLAIMER + GUESS
// ("无法实时获取信息" / "基于普遍预期…推测" / "可能尚未正式发布"). This is a
// fabrication pattern independent of year anchors, so detect the disclaimer
// vocabulary directly and deterministically refuse it. Gated on the answer
// ALSO not citing any [n] source marker, so a legit "search found nothing"
// reply is never blocked.
function isSpeculativeDisclaimer(text) {
  const a = String(text || '').trim();
  const disclaimer = /无法实时获取|无法(?:访问|获取).{0,6}(?:实时|最新)|由于我无法|鉴于我无法|普遍预期|基于.{0,10}(?:推测|预期|传闻|趋势)|可能.{0,8}(?:尚未|还未)正式发布|传闻中的?产品|不构成购买建议|以.{0,6}官方.{0,6}为准|如果.{0,10}(?:是|为).{0,6}(?:下一代|旗舰)/.test(a);
  if (!disclaimer) return false;
  // 2026-12-14: a single courtesy disclaimer must NOT void an otherwise good
  // answer. "以官方为准 / 不构成购买建议" is boilerplate a 4B model appends to
  // perfectly correct spec answers. Only void when the answer is ESSENTIALLY
  // nothing but hedging: short, no citation, no concrete facts.
  if (/\[\d+\]/.test(a)) return false;              // cites sources -> real answer
  if (/\d+\s?(?:GB|TB|bit|nm|W|TOPS|核心|代)/i.test(a)) return false; // has specs
  if (a.length > 120) return false;                  // long enough to carry content
  return true;
}
// Offline "list recitation" hallucination. With web search OFF (or no evidence
// retrieved), small models pad a current-hardware question by reciting every
// model number they half-remember — including tiers NVIDIA never shipped,
// AMD's CDNA arch pasted onto NVIDIA cards, or flatly denying a released card
// exists. The year-anchored guard above never catches this variant because the
// model wrote no "截至2024年" anchor. Detect the fabricated tokens directly.
function isOfflineHardwareHallucination(text) {
  const a = String(text || '');
  // Tiers that do not exist at these positions (40 series starts at 4060,
  // 30 at 3050, 20 at 2060, 50 series has no 5010-5040).
  if (/RTX\s?(?:50[0-3]0|40[0-3]0|30[0-4]0|20[0-5]0)\b/i.test(a)) return true;
  // AMD's compute architecture mislabelled onto GeForce cards.
  if (/CDNA\s?\d|50\s?系.{0,24}Ada\s?Lovelace|Ada\s?Lovelace.{0,24}50\s?系/i.test(a)) return true;
  // Denying a card that definitely exists.
  if (/(?:没有|并非|不是|不存在|误写|误传|误认为).{0,14}(?:RTX\s?)?5090|(?:RTX\s?)?5090.{0,14}(?:并不是|并非|不存在|误写|误传|没有这一)/i.test(a)) return true;
  return false;
}
// Old replacement strings (STALE_GPU_REFUSAL / OFFLINE_HARDWARE_FALLBACK /
// SPECULATION_WITH_SOURCES_REFUSAL) are gone. A wrong answer is corrected by
// giving the model better reference material next turn, not by swapping text
// the user already watched stream in.

// System context assembled from work mode + attached files. It is injected as
// a temporary first message, so it never pollutes the saved chat history.
function buildWorkContext(searchEnabled, userText, searchPrefetched, mouthDriven) {
  const parts = [];
  const modeSelect = document.getElementById('chat-mode');
  const mode = (modeSelect && modeSelect.value) || chatState.mode || 'general';
  chatState.mode = mode;
  const modePrompt = WORK_MODES[mode];
  if (modePrompt) parts.push(modePrompt);

  // Global memory: a small, budget-capped set of stable facts about the user.
  // Rendered locally (no model call) with lexical relevance ranking so it helps
  // without eating a small model's context window. Never fatal if malformed.
  try {
    if (chatState.memory && chatState.memory.enabled) {
      const chosen = (window.MemoryStore && window.MemoryStore.selectFacts)
        ? window.MemoryStore.selectFacts(chatState.memory, String(userText || ''))
        : (chatState.memory.facts || []).slice(0, 4);
      if (chosen.length) {
        parts.push('【长期记忆 · 关于用户的稳定事实，自然采纳，除非与当前对话冲突】\n' + chosen.map((f) => '- ' + f.text).join('\n'));
        // Touch hit counters locally; persisted on next memory save.
        if (window.MemoryStore && window.MemoryStore.bumpHits) {
          chatState.memory = window.MemoryStore.bumpHits(chatState.memory, chosen.map((f) => f.id));
        }
      }
    }
  } catch (_) { /* memory must never break a chat */ }

  // Tool protocol is added ONLY when the current message asks for a tool.
  // A persistent ~270-token manual cost 0.5-2s of prefill before "你好" even
  // on a CUDA 4B model. Bare chat now pays zero prefill for tools it won't use.
  const latest = String(userText || '');
  const wantsTool = /\[\[(ACTION|SCRIPT):|移动|复制|打开|启动|下载|搜|搜索|运行|执行|读取|写入|保存|创建|剪贴板|系统信息|文件|文件夹|网页|网址|应用|软件|电脑/i.test(latest);
  // Time-sensitive questions need live reference values, but missing data is
  // NOT a reason to refuse. One short, soft rule; the mouth directive is the
  // single detailed answer contract when it is present.
  // 2026-12-18: prefer the semantic decision made at send time over the regex.
  const decision = (chatState && chatState.lastWebDecision);
  const timeSensitive = (decision && typeof decision.needsWeb === 'boolean')
    ? decision.needsWeb
    : isTimeSensitiveQuestion(latest);
  const tools = [];
  if (timeSensitive && !mouthDriven) {
    tools.push('【时效问题】涉及最新/当前/今年/价格/发布/排行的内容可能过时。优先用参考资料里的具体数值并标来源；资料没有就说明大致情况并建议核实，不要编造型号、参数或年份。');
  }
  if (wantsTool) {
    tools.push(
      '你能调用工具。需要操作电脑时，在回答里只写工具标记（单独一行，最多2个）。只读/打开类会自动执行并把结果返回；脚本、写入、移动复制、读文件/剪贴板、下载软件会显示成「执行」卡片，只有用户点击后才运行——没收到结果不要说已执行。',
      '动作：[[ACTION:key|参数]]。key：open_app, open_url, open_path, list_dir, read_file, write_file, move_file, copy_file, run_script, system_info, clipboard_write, download_software。',
      '浏览器操控（应用内独立窗口，最多2个动作）：browser_open|网址 打开网页；browser_read 读取正文；browser_click|text=按钮文字 或 CSS选择器 点击；browser_type|CSS选择器 | 文字 填表；browser_scroll|1 上下滚动；browser_screenshot|可选png路径 截图；browser_close 关闭。点击/填表/截图会弹确认框，用户点了才执行。',
      '用户目录：' + ((ML && ML.paths && ML.paths.home) || '') + '；桌面：' + ((ML && ML.paths && ML.paths.desktop) || '') + '；下载：' + ((ML && ML.paths && ML.paths.downloads) || '') + '。用户说桌面/下载时展开成这里的完整路径。',
      '移动/复制：[[ACTION:move_file|C:\\源\\文件 -> D:\\目标目录]]；copy_file 同格式但保留源文件。用户说移动文件时就用它，不要回答无法移动。用户只说名字、没给扩展名时直接写名字即可，程序会自动匹配 .lnk/.txt 等常见扩展名。',
      '写文件：[[DOC:完整路径]]正文[[/DOC]] 后接 [[ACTION:write_file|完整路径]]。脚本：[[SCRIPT:PowerShell]]。'
    );
  }
  if (searchEnabled && !searchPrefetched) {
    tools.push('联网搜索：[[SEARCH:通用关键词]]。禁止把本地路径、文件名、文件、剪贴板或刚读到的网页正文内容写进搜索词。');
  } else if (searchEnabled && searchPrefetched) {
    // Search already executed by code this turn. Never give the model a second
    // [[SEARCH]] instruction — it contradicted the evidence/concept directive
    // and produced the "没提及/建议查官网" refusal on concept questions.
    tools.push('本轮联网搜索已由系统执行完毕，不要再输出 [[SEARCH]] 标记。');
  } else if (wantsTool) {
    tools.push('联网未开启，不能搜索；时效问题按已有知识给出大致情况，并建议核实具体数值。');
  }
  if (tools.length) parts.push(tools.join('\n'));
  if (chatState.contextFiles.length) {
    const docs = chatState.contextFiles
      .map((f) => '【文件：' + f.name + '】\n' + f.content + (f.truncated ? '\n（内容已截断，只能看到前一部分）' : ''))
      .join('\n\n');
    parts.push('以下是用户提供的资料。回答必须优先依据这些资料，不要凭空编造；资料里没有的内容要明确说明。\n\n' + docs);
  }
  return parts.length ? parts.join('\n\n') : null;
}

function renderContextBar() {
  const bar = document.getElementById('chat-context-bar');
  if (!bar) return;
  bar.innerHTML = '';
  if (!chatState.contextFiles.length) {
    bar.classList.add('hidden');
    return;
  }
  bar.classList.remove('hidden');

  const label = document.createElement('span');
  label.className = 'ctx-label';
  label.textContent = t('chat.contextLabel');
  bar.appendChild(label);

  chatState.contextFiles.forEach((f, i) => {
    const chip = document.createElement('span');
    chip.className = 'ctx-chip';
    chip.title = f.path || f.name;
    chip.textContent = f.name;
    const x = document.createElement('button');
    x.className = 'ctx-chip-x';
    x.textContent = '×';
    x.title = t('chat.clearContext');
    x.addEventListener('click', () => {
      chatState.contextFiles.splice(i, 1);
      renderContextBar();
    });
    chip.appendChild(x);
    bar.appendChild(chip);
  });

  const clear = document.createElement('button');
  clear.className = 'ctx-clear';
  clear.textContent = t('chat.clearContext');
  clear.addEventListener('click', () => {
    chatState.contextFiles = [];
    renderContextBar();
  });
  bar.appendChild(clear);
}

async function ingestContextPaths(paths) {
  if (!paths || !paths.length || !ML.readContextFiles) return;
  const r = await ML.readContextFiles(paths);
  if (!r || !r.ok) return;
  let added = 0;
  let failed = 0;
  r.files.forEach((f) => {
    if (f.error || !f.content) { failed++; return; }
    chatState.contextFiles = chatState.contextFiles.filter((x) => x.path !== f.path);
    chatState.contextFiles.push(f);
    added++;
  });
  renderContextBar();
  showToast(t('chat.filesAdded') + added + (failed ? '，' + failed + t('chat.fileErrors') : ''));
}

async function attachContextFiles() {
  if (!ML.pickContextFiles || !ML.readContextFiles) {
    showToast(t('chat.importFail'));
    return;
  }
  const picked = await ML.pickContextFiles();
  if (!picked || !picked.ok || !picked.files || !picked.files.length) return;
  await ingestContextPaths(picked.files.map((f) => f.path));
}

async function exportChat(format, historyOverride, rawMarkdown) {
  // Callers that export something other than the current conversation (e.g.
  // a note) pass an explicit history. Never mutate chatState.history or call
  // syncCurrentSession in that case: doing so used to overwrite the current
  // session's title/messages with the exported stand-in.
  // rawMarkdown exports a document as-is: no "# ModelLodge Chat" header and
  // no "## 我 / ## AI" role headings (note export used to fake a chat pair,
  // so every exported note was littered with role headers).
  const history = Array.isArray(historyOverride) ? historyOverride : null;
  const raw = typeof rawMarkdown === 'string' ? rawMarkdown : null;
  const source = history || (raw === null ? chatState.history : null);
  if (raw === null && (!source || !source.length)) { showToast(t('chat.sessionEmpty')); return; }
  if (!history && raw === null) syncCurrentSession();
  const fmt = format || 'md';
  const md = raw !== null ? raw : [
    '# ModelLodge ' + (t('chat.title') || 'Chat'),
    '',
    t('chat.export') + ': ' + new Date().toLocaleString(),
    '',
    ...source.map((m) =>
      '## ' + (m.role === 'user' ? (t('chat.user') || '我') : (t('chat.assistant') || 'AI')) + '\n\n' + m.content
    ),
  ].join('\n\n');
  try {
    const suggested = 'ModelLodge-' + new Date().toISOString().slice(0, 10);
    const r = await ML.exportChatMd(md, suggested, fmt);
    if (r && r.ok) showToast(t('chat.exported') + '：' + r.path);
  } catch (e) { showToast(t('chat.error') + e.message); }
}

// Jump into the chat with a ready-to-send prompt. Search examples also turn
// on the web tool, so the model is allowed to decide when to search.
function goToChatWithPrompt(prompt, enableWeb, mode) {
  const nav = document.querySelector('.nav-item[data-view="chat"]');
  if (nav) nav.click();
  // AI toolbox cards carry their work mode so the local model gets the right
  // system prompt without the user hunting through the dropdown.
  if (mode) {
    const modeSelect = document.getElementById('chat-mode');
    if (modeSelect && modeSelect.querySelector('option[value="' + mode + '"]')) {
      modeSelect.value = mode;
      chatState.mode = mode;
    }
  }
  // A skill/tool card carries an explicit web flag in BOTH directions. Reset
  // the toggle unconditionally, otherwise a web=0 card opened right after a
  // web=1 card silently stays online (the flag only ever turned it ON).
  const webToggle = document.getElementById('chat-web-toggle');
  if (webToggle) webToggle.checked = !!enableWeb;
  if (el.chatInput) {
    el.chatInput.value = prompt;
    el.chatInput.focus();
  }
}

// ---- Work notes: Markdown notepad interop with chat -----------------------
const noteState = { list: [], currentId: null, saveTimer: null, pendingPayload: null };

function notePreview(text) {
  const box = document.getElementById('note-preview');
  if (!box) return;
  box.innerHTML = text
    ? (window.Markdown ? Markdown.render(text) : esc(text))
    : '<div class="wp-empty">预览区 · 右侧编辑 Markdown，这里实时渲染</div>';
}

function renderNotesList() {
  const list = document.getElementById('notes-list');
  if (!list) return;
  list.innerHTML = '';
  if (!noteState.list.length) {
    list.innerHTML = '<div class="wp-empty">还没有笔记，点「新建」开始</div>';
    return;
  }
  noteState.list.forEach((n) => {
    const row = document.createElement('button');
    row.className = 'notes-list-item' + (n.id === noteState.currentId ? ' active' : '');
    const title = document.createElement('span');
    title.textContent = n.title || '未命名笔记';
    const time = document.createElement('small');
    time.textContent = new Date(n.updatedAt || Date.now()).toLocaleDateString();
    row.appendChild(title);
    row.appendChild(time);
    row.addEventListener('click', () => openNote(n.id));
    list.appendChild(row);
  });
}

// Snapshot-based save. A single debounce timer keyed to the *captured* note
// avoids losing the last edit when switching notes quickly, and lets us flush
// pending content before delete/switch/reload so a deleted note can't "revive".
function flushNoteSave() {
  if (!noteState.saveTimer) return Promise.resolve(true);
  clearTimeout(noteState.saveTimer);
  noteState.saveTimer = null;
  const payload = noteState.pendingPayload;
  noteState.pendingPayload = null;
  if (!payload) return Promise.resolve(true);
  return ML.worknoteSave(payload).then((r) => {
    if (r && r.ok) {
      const i = noteState.list.findIndex((n) => n.id === payload.id);
      const updated = { ...payload, updatedAt: (r.note && r.note.updatedAt) || Date.now() };
      if (i >= 0) noteState.list[i] = updated; else noteState.list.unshift(updated);
      renderNotesList();
      return true;
    }
    // Keep the snapshot so a later flush can retry — dropping it here lost
    // the user's last edit forever when the save failed.
    noteState.pendingPayload = payload;
    showToast('笔记保存失败' + (r && r.error ? '：' + r.error : ''));
    return false;
  }).catch(() => {
    noteState.pendingPayload = payload;
    return false;
  });
}

let noteOpenEpoch = 0; // discard stale async note switches (rapid B->C clicks)
async function openNote(id) {
  const my = ++noteOpenEpoch;
  // Flush ANY pending edit before swapping the editor DOM — including an edit
  // to the very note being clicked. The old code skipped the flush when the
  // ids matched, then overwrote the editor with stale list content, silently
  // losing the user's last keystrokes.
  const saved = await flushNoteSave();
  // A second click while the first flush was awaiting IPC won: drop the older
  // switch so it cannot overwrite the editor with the wrong note's content.
  if (my !== noteOpenEpoch) return;
  // If the pending edit could not be persisted, do NOT overwrite the editor
  // with stale list content — that silently erased the user's latest typing.
  if (!saved) { showToast('笔记尚未保存成功，已保留当前内容'); return; }
  const n = noteState.list.find((x) => x.id === id);
  if (!n) return;
  noteState.currentId = id;
  const title = document.getElementById('note-title');
  const editor = document.getElementById('note-editor');
  if (title) title.value = n.title || '';
  if (editor) editor.value = n.content || '';
  notePreview(n.content || '');
  renderNotesList();
}

function saveCurrentNote(immediate) {
  const title = document.getElementById('note-title');
  const editor = document.getElementById('note-editor');
  if (!editor || !noteState.currentId) return;
  const payload = {
    id: noteState.currentId,
    title: (title && title.value || '').trim() || '未命名笔记',
    content: editor.value,
  };
  noteState.pendingPayload = payload;
  if (immediate) { flushNoteSave(); return; }
  if (noteState.saveTimer) clearTimeout(noteState.saveTimer);
  noteState.saveTimer = setTimeout(flushNoteSave, 700);
}

async function initNotesView() {
  await flushNoteSave(); // never overwrite an unsaved edit with disk content
  try {
    const r = await ML.worknoteList();
    if (Array.isArray(r)) noteState.list = r;
  } catch (_) { noteState.list = []; }
  if (!noteState.currentId && noteState.list.length) noteState.currentId = noteState.list[0].id;
  if (noteState.currentId && !noteState.list.some((n) => n.id === noteState.currentId)) noteState.currentId = noteState.list.length ? noteState.list[0].id : null;
  renderNotesList();
  if (noteState.currentId) await openNote(noteState.currentId);
  else { const e = document.getElementById('note-editor'); if (e) e.value = ''; notePreview(''); }
}

async function newNote() {
  // Must await: creating the new note took over the editor while the previous
  // note's debounced save was still in flight. If that save failed, its
  // retry snapshot was overwritten by the new note's payload and lost.
  const saved = await flushNoteSave();
  if (!saved) { showToast('笔记尚未保存成功，已保留当前内容'); return; }
  const id = 'n-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6);
  const fresh = { id, title: '未命名笔记', content: '', updatedAt: Date.now() };
  noteState.list.unshift(fresh);
  noteState.currentId = id;
  openNote(id);
  ML.worknoteSave(fresh).then((r) => {
    if (!r || !r.ok) { showToast('新建笔记失败' + (r && r.error ? '：' + r.error : '')); noteState.list = noteState.list.filter((n) => n.id !== id); }
  }).catch(() => {});
}

function deleteCurrentNote() {
  if (!noteState.currentId) return;
  // Cancel + discard the pending debounce, otherwise the timer would resurrect
  // the note by saving it again after deletion.
  if (noteState.saveTimer) { clearTimeout(noteState.saveTimer); noteState.saveTimer = null; noteState.pendingPayload = null; }
  const id = noteState.currentId;
  ML.worknoteDelete(id).then((r) => {
    if (!r || !r.ok) { showToast('删除失败' + (r && r.error ? '：' + r.error : '')); return; }
    noteState.list = noteState.list.filter((n) => n.id !== id);
    noteState.currentId = noteState.list.length ? noteState.list[0].id : null;
    renderNotesList();
    if (noteState.currentId) openNote(noteState.currentId);
    else { const e = document.getElementById('note-editor'); if (e) e.value = ''; notePreview(''); showToast('已删除'); }
  }).catch((e) => showToast(t('chat.error') + e.message));
}

function sendNoteToChat() {
  const editor = document.getElementById('note-editor');
  if (!editor || !editor.value.trim()) { showToast('笔记是空的'); return; }
  goToChatWithPrompt(editor.value.trim(), false);
}

// Save a chat message (markdown) into a new work note.
function saveMessageAsNote(markdownText) {
  if (!markdownText || !markdownText.trim()) { showToast('内容是空的'); return; }
  const id = 'n-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6);
  const title = markdownText.trim().split('\n')[0].replace(/^#+\s*/, '').slice(0, 40) || '对话摘录';
  const note = { id, title, content: markdownText, updatedAt: Date.now() };
  noteState.list.unshift(note);
  ML.worknoteSave(note).then((r) => {
    if (r && r.ok) showToast('已存为笔记：' + title);
    else { noteState.list = noteState.list.filter((n) => n.id !== id); showToast('存笔记失败' + (r && r.error ? '：' + r.error : '')); }
  }).catch((e) => { noteState.list = noteState.list.filter((n) => n.id !== id); showToast(t('chat.error') + e.message); });
}

// Wire up notes UI once at load.
function initNotesUI() {
  const newBtn = document.getElementById('note-new');
  if (newBtn) newBtn.addEventListener('click', newNote);
  const delBtn = document.getElementById('note-delete');
  if (delBtn) delBtn.addEventListener('click', deleteCurrentNote);
  const sendBtn = document.getElementById('note-send-chat');
  if (sendBtn) sendBtn.addEventListener('click', sendNoteToChat);
  const editor = document.getElementById('note-editor');
  if (editor) editor.addEventListener('input', () => { notePreview(editor.value); saveCurrentNote(false); });
  const title = document.getElementById('note-title');
  if (title) title.addEventListener('input', () => saveCurrentNote(false));
  const exportBtn = document.getElementById('note-export');
  const noteMenu = document.getElementById('note-export-menu');
  if (exportBtn && noteMenu) {
    exportBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      noteMenu.classList.toggle('hidden');
    });
    noteMenu.querySelectorAll('button[data-format]').forEach((b) => {
      b.addEventListener('click', (e) => {
        e.stopPropagation();
        noteMenu.classList.add('hidden');
        const editor = document.getElementById('note-editor');
        const title = document.getElementById('note-title');
        const heading = (title && title.value) || '笔记';
        const body = (editor && editor.value) || '';
        // Export the note as its own document (title as heading), without
        // faking a user/assistant chat pair and without touching chatState.
        const content = '# ' + heading + '\n\n' + body;
        exportChat(b.getAttribute('data-format'), null, content);
      });
    });
    document.addEventListener('click', () => noteMenu.classList.add('hidden'));
  } else if (exportBtn) {
    // Fallback if the menu markup is missing: keep the old Markdown-only path.
    exportBtn.addEventListener('click', () => {
      const editor = document.getElementById('note-editor');
      const title = document.getElementById('note-title');
      const content = '# ' + ((title && title.value) || '笔记') + '\n\n' + ((editor && editor.value) || '');
      exportChat('md', null, content);
    });
  }
}

function applyWelcomePrompt(action) {
  if (action === 'tools-doc') { goToTools('tool-docs'); return; }
  if (action === 'tools-pc') {
    goToChatWithPrompt('列出我桌面上的文件，按修改时间排序', false);
    return;
  }
  if (action === 'tools-search') {
    goToChatWithPrompt('2026 显卡天梯图，50 系和 40 系怎么选', true);
    return;
  }
  if (action === 'tools-download') { goToTools('tool-software'); return; }
  if (action === 'import') { importGgufFiles(); return; }
  if (action === 'download') {
    const nav = document.querySelector('.nav-item[data-view="download"]');
    if (nav) nav.click();
    return;
  }
  if (action === 'attach') {
    const preset = t('wc.attachPrompt');
    el.chatInput.value = preset;
    attachContextFiles();
    el.chatInput.focus();
    return;
  }
  const presets = {
    summary: ['summary', 'wc.summaryPrompt'],
    translate: ['translate', 'wc.translatePrompt'],
    code: ['code', 'wc.codePrompt'],
    meeting: ['meeting', 'wc.meetingPrompt'],
    weekly: ['weekly', 'wc.weeklyPrompt'],
    email: ['email', 'wc.emailPrompt'],
  };
  const hit = presets[action];
  if (!hit) return;
  const modeSelect = document.getElementById('chat-mode');
  if (modeSelect) { modeSelect.value = hit[0]; chatState.mode = hit[0]; }
  el.chatInput.value = t(hit[1]);
  el.chatInput.focus();
}

// Restore imported GGUF files and chat sessions from previous runs.
// Runs after chatState exists, before the first model selector render.
(async () => {
  if (ML.loadImportedModels) {
    try {
      const saved = await ML.loadImportedModels();
      if (Array.isArray(saved) && saved.length) {
        chatState.importedModels = saved;
        renderChatModelSelect();
        renderLocalModelLauncher();
      }
    } catch (e) { /* ignore */ }
  }
  if (ML.loadChatSessions) {
    try {
      const r = await ML.loadChatSessions();
      if (r && r.ok && Array.isArray(r.sessions) && r.sessions.length) {
        chatState.sessions = r.sessions;
        const active = r.sessions.find((s) => s.id === r.activeId) || r.sessions[0];
        chatState.activeSessionId = active.id;
        chatState.history = Array.isArray(active.messages) ? active.messages : [];
      }
    } catch (e) { /* ignore */ }
  }
  if (!chatState.activeSessionId) createSession();
  renderChatSessions();
  renderContextBar();
  if (chatState.history.length) renderHistoryMessages();
  renderWorkPanel();
})();

// ---------- 内置引擎 ----------

async function refreshEngineStatus() {
  try {
    const r = await ML.engineDetect();
    if (!r.ok) return;
    chatState.engineReady = !!r.engine.bundled || !!r.engine.cuda || r.engine.externalCount > 0;
    chatState.engineRunning = !!r.status.running;
    chatState.engineVulkan = !!r.engine.vulkan;
    chatState.engineInfo = r.engine;
    chatState.runningBackend = r.status.backend || null;

    // Conservative context default by VRAM — only when the user never touched it.
    if (el.chatCtx && !el.chatCtx.dataset.touched && ML.engineSuggest) {
      const g = discreteGpu() || state.gpus[0];
      let freeMB = 0;
      try {
        const vu = await ML.vramUsage();
        if (vu && vu.ok && vu.gpus && vu.gpus[0]) freeMB = vu.gpus[0].freeMB || 0;
      } catch (_) { /* live reading is optional */ }
      const s = await ML.engineSuggest(0, g ? g.vramMB : 0, freeMB);
      if (s && s.ok && s.ctx && [...el.chatCtx.options].some((o) => o.value === String(s.ctx))) {
        el.chatCtx.value = String(s.ctx);
      }
    }
    // N cards are much faster on CUDA than Vulkan. Tell the truth in the UI.
    if (el.chatCudaHint) {
      const nvidia = !!r.engine.nvidia;
      const usingVulkan = chatState.runningBackend === 'vulkan';
      const noCuda = nvidia && !(r.engine.cudaCount > 0);
      const driverWarn = r.engine.cudaDriverWarning || '';
      const driverOld = /过旧/.test(driverWarn);
      const show = nvidia && (usingVulkan || noCuda || driverOld);
      el.chatCudaHint.classList.toggle('hidden', !show);
      if (show) {
        if (driverOld) {
          el.chatCudaHint.textContent = driverWarn + '。当前走 Vulkan / CPU —— 这是正常的，不是显存不足。升级驱动后即可用 CUDA。';
        } else {
          el.chatCudaHint.textContent = noCuda
            ? '你的 NVIDIA 显卡未检测到 CUDA 后端，当前只能走 Vulkan —— 通常不如 CUDA 快。'
            : '当前引擎走 Vulkan；NVIDIA 显卡用 CUDA 通常更快，可在「加速后端」里切换。';
        }
      }
    }
  } catch (e) { /* ignore */ }
}

function discreteGpu() {
  return (state.gpus || []).find((g) => !g.integrated) || null;
}

// Live dedicated VRAM meter. Shared-memory spills show up as "free" collapsing.
let vramTimer = null;
async function refreshVram() {
  if (!ML.vramUsage || !el.chatVram) return;
  try {
    const r = await ML.vramUsage();
    const g = r.gpus && r.gpus[0];
    if (!g) { el.chatVram.classList.add('hidden'); return; }
    el.chatVram.classList.remove('hidden');
    const pct = Math.max(0, Math.min(100, Math.round(g.usedMB / g.totalMB * 100)));
    el.chatVramText.textContent = (g.usedMB / 1024).toFixed(1) + ' / ' + (g.totalMB / 1024).toFixed(1) + ' GB';
    el.chatVramFill.style.width = pct + '%';
    const warn = pct >= 85 || g.freeMB < 512;
    el.chatVramFill.classList.toggle('warn', warn);
    el.chatVramWarn.classList.toggle('hidden', !warn);
  } catch (e) { /* ignore */ }
}
if (el.chatCtx) el.chatCtx.addEventListener('change', () => { el.chatCtx.dataset.touched = '1'; });

// 列出本机可直接对话的 GGUF 模型
function collectLocalModels() {
  const fromLibrary = (state.models || []).filter((m) => /\.gguf$/i.test(m.path || m.name || ''));
  // Merge library GGUFs with files the user imported from arbitrary paths.
  // De-duplicate by full path.
  const seen = new Set();
  const list = [];
  for (const m of [...fromLibrary, ...(chatState.importedModels || [])]) {
    const p = m.path || '';
    if (!p || seen.has(p) || !/\.gguf$/i.test(p)) continue;
    // mmproj-*.gguf are CLIP vision projectors, not standalone chat models.
    // llama.cpp refuses them as the main model ("CLIP cannot be used as main
    // model"), so never offer them in the one-click launcher or dropdown.
    const base = String(m.name || p).split(/[\\/]/).pop();
    if (/^mmproj[-_]/i.test(base) || /-mmproj[-.]/i.test(base)) continue;
    seen.add(p);
    list.push(m);
  }
  chatState.localModels = list;
  return list;
}

// Import GGUF files from any location on disk — no need to add a folder first.
async function importGgufFiles() {
  if (!ML.pickModelFiles) { showToast(t('chat.importFail')); return; }
  const files = await ML.pickModelFiles();
  if (!files || !files.length) return;
  let added = 0;
  for (const f of files) {
    if (!chatState.importedModels.some((m) => m.path === f.path)) {
      chatState.importedModels.push({ path: f.path, name: f.name, size: f.size || 0, type: 'GGUF' });
      added++;
    }
  }
  if (added && ML.saveImportedModels) {
    try { await ML.saveImportedModels(chatState.importedModels); } catch (e) { /* ignore */ }
  }
  renderChatModelSelect();
  renderLocalModelLauncher();
  if (added) showToast(t('chat.imported') + added);
}

function renderLocalModelLauncher() {
  const box = document.getElementById('chat-local-models');
  if (!box) return;
  box.innerHTML = '';
  const local = collectLocalModels();
  if (!local.length) return;   // empty state is covered by chatStatus
  const title = document.createElement('div');
  title.className = 'chat-side-title';
  title.style.marginTop = '8px';
  title.textContent = t('chat.localTitle');
  box.appendChild(title);
  const list = document.createElement('div');
  list.className = 'chat-local-list';
  local.slice(0, 12).forEach((m) => {
    const btn = document.createElement('button');
    btn.className = 'chat-local-model';
    btn.title = m.path;
    btn.textContent = m.name;
    btn.addEventListener('click', async () => {
      if (chatState.streaming) { showToast(t('chat.busy')); return; }
      const ok = await launchEngineWith(m);
      if (ok) {
        chatState.backend = null;      // 用内置引擎
        chatState.model = m.path;
        el.chatModelSelect.value = m.path;
        renderChatModelSelect();
      }
    });
    list.appendChild(btn);
  });
  box.appendChild(list);
}

// 启动内置引擎加载指定模型
// Resolve engine settings for this model: auto -ngl from VRAM, adaptive ctx,
// and the user's backend preference (auto | cuda | vulkan | cpu).
async function runtimeOptsFor(model) {
  // If this model has a verified profile from the health check, apply it
  // silently. Explicit user edits (dataset.touched) always win.
  let profile = null;
  try { if (ML.modelProfileGet && model && model.path) {
    const pr = await ML.modelProfileGet(model.path);
    if (pr && pr.ok && pr.profile) profile = pr.profile;
  } } catch (_) {}
  if (el.modelCheckBadge) el.modelCheckBadge.classList.toggle('hidden', !profile);

  const gpu = discreteGpu() || state.gpus[0];
  const ctxTouched = !!(el.chatCtx && el.chatCtx.dataset.touched);
  const backendTouched = !!(el.chatBackendPref && el.chatBackendPref.dataset.touched);
  const gpuEnabled = !!(el.chatGpu && el.chatGpu.checked);

  // Advanced engine tuning (threads / KV cache / draft / mmproj / parallel /
  // flash-attn). These were saved in the settings panel but never forwarded
  // to engineStart — changing them had zero effect. Forward everything now.
  let tuning = {};
  try {
    const s = await ML.loadSettings();
    if (s && s.engineTuning) tuning = s.engineTuning;
  } catch (_) {}

  // Explicit user edits win over a health-check profile. The old code only
  // used `touched` to change what the select DISPLAYED, then returned the
  // profile value anyway — the user's setting silently did nothing.
  let ctx = ctxTouched ? (Number(el.chatCtx.value) || 4096) : 0;
  let gpuLayers = gpuEnabled ? null : 0;
  let backend = backendTouched ? el.chatBackendPref.value : '';

  if (!ctx || gpuLayers === null || !backend) {
    if (!ctx && profile && profile.ctx) ctx = Number(profile.ctx);
    if (!backend && profile && profile.backendPreference) backend = profile.backendPreference;
    // Only need live VRAM when neither profile nor an explicit layer choice exists.
    const nglChoice = el.chatNgl ? el.chatNgl.value : 'auto';
    const needSuggest = gpuLayers === null && (nglChoice === 'auto' || !profile);
    let freeMB = 0;
    if (needSuggest) {
      try {
        const vu = await ML.vramUsage();
        if (vu && vu.ok && vu.gpus && vu.gpus[0]) freeMB = vu.gpus[0].freeMB || 0;
      } catch (_) {}
    }
    if (!ctx && ML.engineSuggest) {
      try {
        const sc = await ML.engineSuggest(0, gpu ? gpu.vramMB : 0, freeMB);
        if (sc && sc.ctx && el.chatCtx && [...el.chatCtx.options].some((o) => o.value === String(sc.ctx))) ctx = sc.ctx;
      } catch (_) {}
    }
    if (gpuLayers === null) {
      if (nglChoice !== 'auto') gpuLayers = Number(nglChoice) || 0;
      else if (profile && profile.gpuLayers != null) gpuLayers = Number(profile.gpuLayers) || 0;
      else {
        let s = null;
        try { s = await ML.engineSuggest(model.size || 0, gpu ? gpu.vramMB : 0, freeMB); } catch (_) {}
        gpuLayers = s && s.gpuLayers != null ? s.gpuLayers : 50;
      }
    }
  }
  ctx = ctx || Number(el.chatCtx.value) || 4096;
  backend = backend || (el.chatBackendPref && el.chatBackendPref.value) || 'auto';
  if (el.chatCtx && !ctxTouched) el.chatCtx.value = String(ctx);
  if (el.chatBackendPref && !backendTouched) el.chatBackendPref.value = backend;
  return {
    ctx, gpuLayers, backendPreference: backend, timeout: 300000,
    threads: Number(tuning.threads) || 0,
    kvCacheType: tuning.kvCacheType || 'auto',
    draftModel: tuning.draftModel || '',
    parallel: Number(tuning.parallel) || 1,
    flashAttn: !!tuning.flashAttn,
    mmproj: tuning.mmproj || '',
  };
}

// Turn a raw CUDA OOM from llama-server into an actionable Chinese message.
function friendlyEngineError(err) {
  const raw = String((err && err.message) || err || '');
  const prefix = t('chat.error');
  if (/exceed_context_size_error|exceeds the available context size|exceeds.*context size/i.test(raw)) {
    const ctx = Number(el.chatCtx && el.chatCtx.value) || 2048;
    return prefix + '上下文超了：当前设为 ' + ctx + ' tokens，这段对话装不下。已自动省略较早消息；若还是报错，把「上下文长度」调到 4096/8192，或点「新建对话」。';
  }
  if (/cudaMalloc failed|out of memory|failed to allocate CUDA|failed to allocate buffer/i.test(raw)) {
    // cudaMalloc "out of memory" with a *free* GPU is almost always a stuck
    // backend process (stale CUDA context), not real VRAM exhaustion. The
    // in-app engine self-heals via its OOM ladder; external backends (Ollama /
    // LM Studio) cannot, so tell the user to restart that backend instead of
    // sending them to lower layers / close programs pointlessly.
    const isExternal = !!(chatState.backend && chatState.backend !== 'builtin');
    const drv = (chatState.engineInfo && chatState.engineInfo.driverVersion) || '';
    if (isExternal) {
      const bname = (chatState.backends || []).find((b) => b.key === chatState.backend);
      const label = bname ? bname.name : '外部后端';
      return prefix + label + ' 的 CUDA 上下文卡住了：显存其实是空闲的，不是显存不足。请在下方「外部后端」里重启 ' + label + ' 后再发一次；若仍失败，重启电脑可彻底清理 CUDA 上下文。';
    }
    return prefix + 'GPU 分配显存失败：软件已自动逐级降低卸载层数与上下文重试。可把「GPU 卸载层数」调低、切到 CPU / Vulkan，或关闭其他占显存的程序。'
      + (drv ? '（当前驱动 ' + drv + '）' : '');
  }
  return prefix + raw;
}

// ---- Model health check UI ----
function currentChatModel() {
  const p = chatState && chatState.model;
  if (!p) return null;
  const local = (chatState.localModels || []).find((m) => m.path === p);
  if (local) return local;
  return findModel(p) || { path: p, name: String(p).split(/[\\/]/).pop() };
}
let modelChecking = false;
let modelCheckRunId = 0;
if (el.btnModelCheck) {
  el.btnModelCheck.addEventListener('click', async () => {
    if (modelChecking) {
      // Cancel only the run this button started, never an unrelated one.
      try { await ML.modelCheckCancel(modelCheckRunId); } catch (_) {}
      return;
    }
    const model = currentChatModel();
    if (!model || !model.path) { showToast('请先选择一个模型'); return; }
    modelCheckRunId += 1;
    modelChecking = true;
    // Keep the button enabled: it becomes the Cancel control. Disabling it
    // here made the cancel branch above unreachable.
    el.btnModelCheck.textContent = '取消体检';
    el.modelCheckReport.classList.remove('hidden');
    el.modelCheckReport.textContent = '正在测试卸载层数与上下文，请稍候（大模型可能需要几分钟）...';
    try {
      if (ML.onModelCheckProgress) {
        ML.onModelCheckProgress((p) => {
          if (!p) return;
          const label = p.phase === 'tier' ? ('测试 ' + p.ngl + ' 层（' + p.index + '/' + p.total + '）...')
            : p.phase === 'tier-done' ? ('  ' + p.ngl + ' 层 → ' + (p.ok ? ('首字 ' + (p.ttftMs || 0) + ' ms · ' + (p.tps || 0) + ' tok/s') : '失败'))
            : p.phase === 'done' ? '完成' : '';
          if (label) el.modelCheckReport.textContent += '\n' + label;
        });
      }
      const r = await ML.modelCheck(model.path, {
        ctx: Number(el.chatCtx.value) || 4096,
        backendPreference: el.chatBackendPref ? el.chatBackendPref.value : 'auto',
        maxNgl: 99,
      }, modelCheckRunId);
      if (!r || !r.ok) {
        const msg = (r && (r.message || r.error)) || '未知错误';
        el.modelCheckReport.textContent = (/取消/.test(msg) ? '体检已取消' : '体检失败：') + ( /取消/.test(msg) ? '' : msg);
        return;
      }
      const rep = r.report;
      const lines = ['【体检报告】' + (rep.name || '')];
      (rep.tiers || []).forEach((t) => {
        lines.push('  请求 ' + t.requested + ' 层 → 实际 ' + (t.actual ? t.actual.gpuLayers : '?') + ' 层 / ctx ' + (t.actual ? t.actual.ctx : '?')
          + (t.ok ? ('  ✓ 首字 ' + (t.ttftMs || 0) + ' ms · ' + (t.tps || 0) + ' tok/s') : '  ✗ 失败'));
      });
      lines.push(rep.message || '');
      if (rep.ok && rep.profile && ML.modelProfileSave) {
        await ML.modelProfileSave(model.path, rep.profile);
        lines.push('已保存为这个模型的专属配置，下次加载自动套用。');
        el.modelCheckBadge.classList.remove('hidden');
        // Apply immediately to the visible controls.
        if (el.chatCtx) el.chatCtx.value = String(rep.profile.ctx || 4096);
        if (el.chatBackendPref) el.chatBackendPref.value = rep.profile.backendPreference || 'auto';
      }
      el.modelCheckReport.textContent = lines.join('\n');
      showToast(rep.ok ? '体检完成，已套用最佳配置' : '体检完成，未找到可用配置');
    } catch (e) {
      el.modelCheckReport.textContent = '体检失败: ' + e.message;
    } finally {
      modelChecking = false;
      el.btnModelCheck.disabled = false;
      el.btnModelCheck.textContent = '模型体检';
    }
  });
}

async function launchEngineWith(model) {
  const prevLabel = el.chatStatus.textContent;
  el.chatStatus.textContent = t('chat.loadingModel');
  showToast(t('chat.loadingModel'));
  try {
    const opts = await runtimeOptsFor(model);
    const r = await ML.engineStart(model.path, opts);
    chatState.runningBackend = r.backend || null;
    if (!r.ok) {
      // GPU offload can fail (stuck CUDA context / another app holding VRAM).
      // Fall back to CPU so the user is not stuck, but make it LOUD and
      // RECOVERABLE: previously this silently switched to -ngl 0 and the
      // unchecked box was never persisted, so chat ran ~20x slower forever
      // with no clue why. Now we persist, warn in the status bar, and give a
      // one-click retry button.
      if (el.chatGpu && el.chatGpu.checked) {
        showToast(t('chat.gpuFallback') + '（CPU 会明显变慢）');
        el.chatGpu.checked = false;
        try { await ML.saveSettings({ gpuEnabled: false }); } catch (_) {}
        const cpu = await ML.engineStart(model.path, {
          ctx: opts.ctx, gpuLayers: 0, backendPreference: 'cpu', timeout: 300000,
          threads: opts.threads, kvCacheType: opts.kvCacheType,
          draftModel: opts.draftModel, parallel: opts.parallel,
          flashAttn: opts.flashAttn, mmproj: opts.mmproj,
        });
        if (cpu.ok) {
          chatState.engineRunning = true;
          chatState.fallbackToCpu = true;
          chatState.fallbackModel = model;
          el.chatStatus.textContent = '⚠ 已切到 CPU（显卡启动失败，速度约慢 20 倍） · ' + (model.name || '');
          if (el.chatStatus) {
            el.chatStatus.style.color = '#d97706';
            el.chatStatus.style.cursor = 'pointer';
            el.chatStatus.title = '点击重新尝试用显卡加速';
            el.chatStatus.onclick = async () => {
              if (!chatState.fallbackModel) return;
              el.chatStatus.style.color = '';
              el.chatStatus.style.cursor = '';
              el.chatStatus.onclick = null;
              chatState.fallbackToCpu = false;
              el.chatGpu.checked = true;
              try { await ML.saveSettings({ gpuEnabled: true }); } catch (_) {}
              try { await ML.engineStop(); } catch (_) {}
              await launchEngineWith(chatState.fallbackModel);
            };
          }
          return true;
        }
      }
      const msg = r.error ? friendlyEngineError({ message: r.error }) : t('chat.startFail');
      el.chatStatus.textContent = msg;
      showToast(msg);
      chatState.engineRunning = false;
      return false;
    }
    chatState.engineRunning = true;
    const tag = r.backend ? ' [' + String(r.backend).toUpperCase() + ' · ' + (r.gpuLayers || 0) + ' 层]' : '';
    const note = r.message ? ' · ' + r.message : '';
    el.chatStatus.textContent = t('chat.engineReady') + (model.name || '') + tag + note;
    showToast(t('chat.engineReady') + (model.name || '') + tag + note);
    refreshVram();
    return true;
  } catch (e) {
    el.chatStatus.textContent = t('chat.startFail') + e.message;
    showToast(t('chat.startFail') + e.message);
    return false;
  } finally {
    if (!chatState.engineRunning) el.chatStatus.textContent = prevLabel;
  }
}

// ---------- 初始化 ----------

async function initChatView() {
  // The main process clears its engine handle and tells us when llama-server
  // dies. Without this the UI kept saying "ready" and requests hit a dead port.
  // Guard against double registration: startup seeds the chat view, then every
  // nav click re-enters here.
  if (ML.onEngineCrashed && !chatState._crashListenerBound) {
    chatState._crashListenerBound = true;
    ML.onEngineCrashed((info) => {
      chatState.engineRunning = false;
      const reason = (info && info.reason) || '本地引擎已退出';
      if (el.chatStatus) el.chatStatus.textContent = reason + '，请重新加载模型';
      showToast(reason + '，点「加载模型」可重启');
    });
  }
  await refreshEngineStatus();
  await refreshVram();
  if (vramTimer) clearInterval(vramTimer);
  // nvidia-smi is a fresh child process on every poll. 3s was wasteful even
  // when the window was in a background tab — 10s + visibility check keeps
  // the status useful without constant process/GC churn.
  vramTimer = setInterval(() => {
    if (document.hidden) return;
    if (state.view === 'chat' && !document.getElementById('chat-view').classList.contains('hidden')) refreshVram();
  }, 10000);
  renderChatModelSelect();
  await refreshChatBackends();
  renderChatModelSelect();
  // Tell the user what state the engine is in.
  if (chatState.engineRunning) {
    el.chatStatus.textContent = t('chat.engineReady') + (chatState.localModels.find((m) => m.path === chatState.model)?.name || '');
  } else if (chatState.engineReady) {
    const n = chatState.localModels.length;
    el.chatStatus.textContent = n
      ? t('chat.pickModel') + n
      : t('chat.noLocal');
  } else {
    el.chatStatus.textContent = t('chat.engineMissing');
  }
}

// ---------- 外部后端（可选） ----------

async function refreshChatBackends() {
  let res;
  try {
    res = await ML.chatDetect();
  } catch (e) {
    return;
  }
  if (!res.ok) return;
  chatState.backends = res.backends || [];
  const online = chatState.backends.filter((b) => b.online);
  if (chatState.backend && !chatState.backends.find((b) => b.key === chatState.backend && b.online)) {
    chatState.backend = null;
  }
  if (!chatState.backend && online.length && !chatState.engineReady) {
    chatState.backend = online[0].key;
  }
  renderChatBackends();
  if (chatState.backend) {
    const b = chatState.backends.find((x) => x.key === chatState.backend);
    chatState.models = b ? b.models : [];
    renderChatModelSelect();
  }
}

function renderChatBackends() {
  const box = el.chatBackends;
  if (!box) return;
  box.innerHTML = '';
  chatState.backends.forEach((b) => {
    const div = document.createElement('div');
    // installed-but-offline is a valid state: show it, don't hide it.
    let state;
    if (b.online) state = b.models.length + t('chat.modelCount');
    else if (b.key === 'llamacpp' && chatState.engineReady) state = t('chat.engineReadyShort');
    else if (b.key === 'lmstudio' && b.appRunning) state = t('chat.appRunning');
    else if (b.installed) state = t('chat.notRunning');
    else state = t('chat.notInstalled');
    div.className = 'chat-backend ' + (b.online ? 'online' : 'offline') + (chatState.backend === b.key ? ' active' : '');
    div.innerHTML = `
      <span class="chat-backend-dot"></span>
      <span class="chat-backend-name">${esc(b.name)}</span>
      <span class="chat-backend-state">${esc(state)}</span>
    `;
    if (b.online) {
      div.addEventListener('click', () => {
        chatState.backend = b.key;
        chatState.models = b.models;
        renderChatBackends();
        renderChatModelSelect();
        el.chatStatus.textContent = t('chat.connected') + b.name + t('chat.modelCount') + b.models.length;
      });
      // A stuck CUDA context shows up as "cudaMalloc failed" with free VRAM.
      // Restarting the backend process is the fix, so expose it inline.
      if ((b.key === 'ollama' || b.key === 'lmstudio') && ML.chatRestartOllama) {
        const rb = document.createElement('button');
        rb.className = 'link-btn chat-start-service backend-restart';
        rb.textContent = '重启';
        rb.title = '重启后端，清理卡住的 CUDA 上下文（显存空闲却报不足时有用）';
        rb.addEventListener('click', async (e) => {
          e.stopPropagation();
          rb.disabled = true;
          rb.textContent = '重启中…';
          try {
            const r = b.key === 'ollama'
              ? await ML.chatRestartOllama()
              : await ML.chatStartLmStudio(b.port);
            if (r.ok) { showToast('后端已重启'); await refreshChatBackends(); }
            else { showToast(r.error || '重启失败'); rb.disabled = false; rb.textContent = '重启'; }
          } catch (err) { showToast('重启失败：' + err.message); rb.disabled = false; rb.textContent = '重启'; }
        });
        div.appendChild(rb);
      }
    } else if (b.installed && (b.key === 'ollama' || b.key === 'lmstudio') && b.canStartService) {
      // Installed but the API service is down — offer a one-click start.
      // For LM Studio this is essential: its GUI chat works while :1234 stays shut.
      const isLm = b.key === 'lmstudio';
      const label = isLm ? t('chat.startApi') : t('chat.startService');
      const btn = document.createElement('button');
      btn.className = 'link-btn chat-start-service';
      btn.textContent = label;
      btn.addEventListener('click', async (e) => {
        e.stopPropagation();
        btn.disabled = true;
        btn.textContent = t('chat.starting');
        const r = isLm ? await ML.chatStartLmStudio(b.port) : await ML.chatStartOllama();
        if (r.ok) {
          showToast(t('chat.serviceStarted'));
          await refreshChatBackends();
        } else {
          showToast(r.error || t('chat.startFail'));
          btn.disabled = false;
          btn.textContent = label;
        }
      });
      div.appendChild(btn);
    }
    box.appendChild(div);
  });
}

// ---------- 模型选择 ----------

function renderChatModelSelect() {
  const prev = chatState.model;
  el.chatModelSelect.innerHTML = '';

  // Built-in engine: local GGUF files.
  const local = collectLocalModels();
  if (local.length) {
    const group = document.createElement('optgroup');
    group.label = t('chat.localTitle');
    local.forEach((m) => {
      const opt = document.createElement('option');
      opt.value = m.path;
      opt.textContent = m.name + (m.size ? ' · ' + formatSize(m.size) : '');
      group.appendChild(opt);
    });
    el.chatModelSelect.appendChild(group);
  }

  // External backends: their model lists.
  chatState.models.forEach((m) => {
    const opt = document.createElement('option');
    opt.value = m.name;
    const size = m.size ? ' · ' + formatSize(m.size) : '';
    opt.textContent = m.name + size;
    el.chatModelSelect.appendChild(opt);
  });

  if (!el.chatModelSelect.options.length) {
    const opt = document.createElement('option');
    opt.textContent = t('chat.noModel');
    el.chatModelSelect.appendChild(opt);
    chatState.model = null;
  } else {
    if (prev && [...el.chatModelSelect.options].some((o) => o.value === prev)) {
      el.chatModelSelect.value = prev;
    }
    chatState.model = el.chatModelSelect.value;
  }
  renderLocalModelLauncher();
}

// ---------- 对话 ----------

// Re-ask the same user turn. Keep history strictly before that turn, remove
// the stale assistant DOM (and anything after it), then let sendChatMessage
// rebuild the request with a fresh epoch/reqId.
// Save ONE assistant answer as a document — code-driven, no [[DOC]] marker,
// no model cooperation required. Solves the 2026-12 office "抽风" where a 4B
// model wrote the file-body/tool markers wrong. Reuses exportChat's rawText
// path (it already supports md/docx/xlsx/pdf via ML.exportChatMd).
function saveBubbleAsDoc(bubble, fmt) {
  const raw = (bubble && (bubble.dataset.raw || bubble.textContent) || '').trim();
  if (!raw) { showToast('这条回答是空的'); return; }
  exportChat(fmt, raw);
}

function regenerateFromBubble(bubble) {
  if (chatState.streaming) { showToast(t('chat.busy')); return; }
  const wrap = bubble && bubble.closest ? bubble.closest('.chat-msg') : null;
  if (!wrap) return;
  const userWrap = wrap.previousElementSibling;
  const userBubble = userWrap && userWrap.classList.contains('user') ? userWrap.querySelector('.chat-bubble') : null;
  const userText = userBubble ? (userBubble.dataset.raw || userBubble.textContent || '').trim() : '';
  if (!userText) { showToast('找不到对应的提问'); return; }
  // Locate the user turn by DOM order, not by text: the same question asked
  // twice made text matching pick the wrong history entry (the later one), so
  // regenerating an earlier turn cut the wrong slice of history.
  let userCount = 0;
  let node = el.chatMessages.firstElementChild;
  while (node) {
    if (node.classList && node.classList.contains('user')) {
      userCount++;
      if (node === userWrap) break;
    }
    node = node.nextElementSibling;
  }
  let seen = 0;
  let idx = -1;
  for (let i = 0; i < chatState.history.length; i++) {
    if (chatState.history[i].role === 'user') {
      seen++;
      if (seen === userCount) { idx = i; break; }
    }
  }
  if (idx < 0) {
    // Fallback: text match, then drop the tail only as a last resort.
    for (let i = chatState.history.length - 1; i >= 0; i--) {
      if (chatState.history[i].role === 'user' && String(chatState.history[i].content).trim() === userText) { idx = i; break; }
    }
  }
  // Reply variants: before discarding this turn, archive the current answer
  // onto the user message so the user can switch back to it later. Keeps the
  // linear history shape (user/assistant alternating) — alts live on the user.
  if (idx >= 0) {
    const userMsg = chatState.history[idx];
    const oldAssistant = chatState.history[idx + 1];
    if (userMsg && oldAssistant && oldAssistant.role === 'assistant' && oldAssistant.content) {
      if (!Array.isArray(userMsg.alts)) userMsg.alts = [];
      userMsg.alts.push({ content: oldAssistant.content, sources: oldAssistant.sources || null, at: Date.now() });
      if (userMsg.alts.length > 12) userMsg.alts.shift();
    }
  }
  chatState.history = idx >= 0 ? chatState.history.slice(0, idx) : chatState.history.slice(0, -1);
  while (wrap.nextElementSibling) wrap.nextElementSibling.remove();
  wrap.remove();
  el.chatInput.value = userText;
  persistSessions();
  renderChatSessions();
  sendChatMessage();
}

// Switch an assistant reply to another archived variant. The variants are
// stored on the PRECEDING user message (userMsg.alts). We swap the current
// answer into alts and promote the chosen one, keeping history linear.
function switchVariant(bubble, dir) {
  if (chatState.streaming) { showToast(t('chat.busy') || '生成中，稍后再试'); return; }
  const wrap = bubble && bubble.closest ? bubble.closest('.chat-msg') : null;
  if (!wrap) return;
  const userWrap = wrap.previousElementSibling;
  if (!userWrap || !userWrap.classList.contains('user')) { showToast('找不到对应提问'); return; }
  // Find this user turn in history by DOM order (same technique as regenerate).
  let userCount = 0;
  let node = el.chatMessages.firstElementChild;
  while (node) {
    if (node.classList && node.classList.contains('user')) {
      userCount++;
      if (node === userWrap) break;
    }
    node = node.nextElementSibling;
  }
  let seen = 0, uIdx = -1;
  for (let i = 0; i < chatState.history.length; i++) {
    if (chatState.history[i].role === 'user') {
      seen++;
      if (seen === userCount) { uIdx = i; break; }
    }
  }
  if (uIdx < 0) return;
  const userMsg = chatState.history[uIdx];
  const assistant = chatState.history[uIdx + 1];
  if (!userMsg || !assistant || assistant.role !== 'assistant') return;
  const alts = Array.isArray(userMsg.alts) ? userMsg.alts : [];
  if (!alts.length) { showToast('没有其它版本'); return; }
  // Current answer goes into alts; pick a neighbour (wrap-around).
  const current = { content: assistant.content, sources: assistant.sources || null, at: Date.now() };
  const insertAt = alts.length; // append current as the last option
  alts.push(current);
  const total = alts.length;
  let pick = ((insertAt + dir) % total + total) % total;
  const chosen = alts.splice(pick, 1)[0];
  userMsg.alts = alts;
  assistant.content = chosen.content;
  if (chosen.sources) assistant.sources = chosen.sources;
  else delete assistant.sources;
  // Re-render this bubble + reattach sources. If the chosen variant had no
  // sources, remove the stale source box from the previous answer.
  renderAssistantContent(bubble, chosen.content);
  const oldSources = wrap.querySelector(':scope > .chat-sources');
  if (oldSources) oldSources.remove();
  if (chosen.sources && chosen.sources.length) attachSearchSources(bubble, chosen.sources);
  const badge = wrap.querySelector('.chat-variant-badge');
  if (badge) badge.textContent = '版本 ' + (pick + 1) + '/' + total;
  persistSessions(true);
  showToast('已切换到版本 ' + (pick + 1) + '/' + total);
}

function appendChatMessage(role, content, isError) {
  const welcome = el.chatMessages.querySelector('.chat-welcome');
  if (welcome) welcome.remove();
  const wrap = document.createElement('div');
  wrap.className = 'chat-msg ' + role;
  const bubble = document.createElement('div');
  bubble.className = 'chat-bubble' + (isError ? ' chat-error' : '');
  bubble.textContent = content;
  wrap.innerHTML = '<div class="chat-avatar">' + (role === 'user' ? t('chat.user') : t('chat.assistant')) + '</div>';
  wrap.appendChild(bubble);
  if (role === 'assistant') {
    const actions = document.createElement('div');
    actions.className = 'chat-msg-actions';
    const copy = document.createElement('button');
    copy.className = 'chat-msg-copy';
    copy.textContent = t('chat.copy') || '复制';
    copy.addEventListener('click', async () => {
      const text = bubble.dataset.raw || bubble.textContent || '';
      if (!text) return;
      try { if (ML.copyText) await ML.copyText(text); } catch (_) { /* ignore */ }
      copy.textContent = t('chat.copied') || '已复制';
      setTimeout(() => { copy.textContent = t('chat.copy') || '复制'; }, 1300);
    });
    actions.appendChild(copy);
    const saveNoteBtn = document.createElement('button');
    saveNoteBtn.className = 'chat-msg-copy';
    saveNoteBtn.textContent = '📝 存为笔记';
    saveNoteBtn.title = '把这条回答保存为笔记（可在笔记页编辑/导出）';
    saveNoteBtn.addEventListener('click', () => saveMessageAsNote(bubble.dataset.raw || content || ''));
    actions.appendChild(saveNoteBtn);
    const regenBtn = document.createElement('button');
    regenBtn.className = 'chat-msg-copy';
    regenBtn.textContent = '↻ 重新生成';
    regenBtn.title = '用同一句问题重新回答，会丢弃这条及其之后的对话';
    regenBtn.addEventListener('click', () => regenerateFromBubble(bubble));
    actions.appendChild(regenBtn);
    const rememberBtn = document.createElement('button');
    rememberBtn.className = 'chat-msg-copy';
    rememberBtn.textContent = '💡 记住';
    rememberBtn.title = '把这条内容记入长期记忆，之后所有对话都会带上';
    rememberBtn.addEventListener('click', () => rememberFromBubble(bubble));
    actions.appendChild(rememberBtn);
    // Reply variants: previous/next archived answer + a count badge.
    const varWrap = document.createElement('span');
    varWrap.className = 'chat-variant-wrap';
    const prevBtn = document.createElement('button');
    prevBtn.className = 'chat-msg-copy chat-variant-btn';
    prevBtn.textContent = '‹';
    prevBtn.title = '上一个回答版本';
    const nextBtn = document.createElement('button');
    nextBtn.className = 'chat-msg-copy chat-variant-btn';
    nextBtn.textContent = '›';
    nextBtn.title = '下一个回答版本';
    const badge = document.createElement('span');
    badge.className = 'chat-variant-badge';
    badge.textContent = '版本 1/1';
    prevBtn.addEventListener('click', () => switchVariant(bubble, -1));
    nextBtn.addEventListener('click', () => switchVariant(bubble, 1));
    varWrap.appendChild(prevBtn);
    varWrap.appendChild(badge);
    varWrap.appendChild(nextBtn);
    actions.appendChild(varWrap);
    // Code-driven "save this answer as a document" — never asks the model to
    // emit [[DOC]]/[[ACTION:write_file]] markers (that path was unreliable on
    // a 4B model). Wrap in a positioned host so the format menu anchors here.
    const docWrap = document.createElement('span');
    docWrap.className = 'msg-doc-wrap';
    const docBtn = document.createElement('button');
    docBtn.className = 'chat-msg-copy';
    docBtn.textContent = '📄 存为文档 ▾';
    docBtn.title = '把这条回答直接保存成 Word/Markdown/PDF（无需模型配合）';
    const docMenu = document.createElement('div');
    docMenu.className = 'export-menu hidden msg-doc-menu';
    [['md', '📝 Markdown'], ['docx', '📄 Word 文档'], ['pdf', '📕 PDF 文档']].forEach(([fmt, label]) => {
      const opt = document.createElement('button');
      opt.textContent = label;
      opt.addEventListener('click', (ev) => {
        ev.stopPropagation();
        docMenu.classList.add('hidden');
        saveBubbleAsDoc(bubble, fmt);
      });
      docMenu.appendChild(opt);
    });
    docBtn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      docMenu.classList.toggle('hidden');
    });
    document.addEventListener('click', () => docMenu.classList.add('hidden'));
    docWrap.appendChild(docBtn);
    docWrap.appendChild(docMenu);
    actions.appendChild(docWrap);
    wrap.appendChild(actions);
  }
  el.chatMessages.appendChild(wrap);
  if (role === 'assistant' && content) {
    try { renderAssistantContent(bubble, content); } catch (_) { /* keep raw text */ }
  }
  el.chatMessages.scrollTop = el.chatMessages.scrollHeight;
  return bubble;
}

// Make sure a model is loaded and ready before sending.
async function ensureModelReady() {
  const sel = el.chatModelSelect.value;
  // A local GGUF needs the built-in engine up, regardless of any external
  // backend that happens to be online (those bypass our driver/OOM gates).
  // Check this FIRST: a stale provider:xxx dropdown value used to skip the
  // model check, then send the local model's prompt to the cloud anyway.
  const isLocalSel = (chatState.localModels || []).some((m) => m.path === sel);
  // A cloud provider needs no local engine at all — skip model checks.
  const backendSel = document.getElementById('chat-backend-pref');
  const backendVal = (backendSel && backendSel.value) || '';
  if (!isLocalSel && backendVal.indexOf('provider:') === 0) return true;
  if (!isLocalSel && chatState.backend) return true;   // external backend, already up
  if (!sel || sel === t('chat.noModel')) {
    showToast(t('chat.noBackend'));
    return false;
  }
  // Already running this model? Use the lightweight in-memory status check —
  // engineDetect() scans the filesystem + nvidia-smi (~400ms) and ran here on
  // the send path before every first message. Status alone answers this.
  const det = await ML.engineStatus();
  if (det.ok && det.status.running && det.status.model === sel) {
    chatState.model = sel;
    chatState.engineRunning = true;
    return true;
  }
  // Find the local model record so we can launch it.
  const m = chatState.localModels.find((x) => x.path === sel);
  if (!m) {
    showToast(t('chat.noLocalModel'));
    return false;
  }
  chatState.model = sel;
  return await launchEngineWith(m);
}

// Render clickable source links beneath an answer that used web search.
// Numbering follows the source's evidence id (s3 -> [3]) so it matches the
// [s3] citation chips rendered inside the answer by markdown.js.
function attachSearchSources(bubble, results) {
  if (!bubble || !results || !results.length) return;
  const old = bubble.parentElement.querySelector(':scope > .chat-sources');
  if (old) old.remove(); // never stack two source boxes on one answer
  const box = document.createElement('div');
  box.className = 'chat-sources';
  const label = document.createElement('div');
  label.className = 'chat-sources-label';
  label.textContent = t('chat.sources') || '参考来源';
  // One-click copy of every source (numbered title + URL) for quoting, notes
  // or forwarding — a common step after a web-answered question.
  const copyAll = document.createElement('button');
  copyAll.className = 'chat-sources-copy';
  copyAll.type = 'button';
  copyAll.textContent = '复制全部';
  copyAll.title = '复制全部来源（编号 + 标题 + 链接）';
  copyAll.addEventListener('click', async (ev) => {
    ev.stopPropagation();
    const lines = results.map((s, i) => {
      const num = (s.id && /^s\d+$/i.test(s.id)) ? String(s.id).replace(/^s/i, '') : String(i + 1);
      return '[' + num + '] ' + String(s.title || s.url).replace(/^核验资料\s*·\s*/, '') + '\n' + String(s.url || '');
    });
    try { if (ML.copyText) await ML.copyText(lines.join('\n\n')); } catch (_) { return; }
    copyAll.textContent = '已复制';
    setTimeout(() => { copyAll.textContent = '复制全部'; }, 1300);
  });
  label.appendChild(copyAll);
  box.appendChild(label);
  results.forEach((s, i) => {
    const num = (s.id && /^s\d+$/i.test(s.id)) ? String(s.id).replace(/^s/i, '') : String(i + 1);
    const a = document.createElement('a');
    a.className = 'chat-source-link';
    a.dataset.citeId = (s.id || ('s' + (i + 1))).toLowerCase();
    a.href = s.url;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    const badge = document.createElement('span');
    badge.className = 'cite-badge';
    badge.textContent = num;
    const titleSpan = document.createElement('span');
    titleSpan.className = 'cite-title';
    const rawTitle = String(s.title || s.url).replace(/^核验资料\s*·\s*/, '');
    titleSpan.textContent = rawTitle.length > 40 ? rawTitle.slice(0, 40) + '…' : rawTitle;
    a.appendChild(badge);
    a.appendChild(titleSpan);
    a.title = rawTitle + '\n' + s.url;
    a.addEventListener('click', (ev) => {
      ev.preventDefault();
      if (ML.openExternal) ML.openExternal(s.url);
    });
    box.appendChild(a);
  });
  bubble.parentElement.appendChild(box);
}

// Live markdown while a reply is streaming. Deltas arrive as plain text; writing
// them with textContent exposed raw **, ### and --- until the final render.
// Re-render the bubble from its accumulated source at most once per frame so
// the typing effect stays smooth and syntax never flashes as literal text.
let streamRenderPending = null;
function renderStreamingMarkdown(bubble, raw) {
  const text = String(raw || '');
  bubble.dataset.raw = text;
  if (!window.Markdown) { bubble.textContent = text; return; }
  // Coalesce bursts into one frame, but keep the token in sync with dataset.raw
  // so the timer below still accepts this normal frame; only a final render
  // that replaced dataset.raw with a different value invalidates it.
  if (streamRenderPending && streamRenderPending.bubble === bubble) { streamRenderPending.token = text; return; }
  streamRenderPending = { bubble, token: text };
  // A timer (not rAF) still fires when the window is minimized or backgrounded.
  setTimeout(() => {
    const pending = streamRenderPending;
    streamRenderPending = null;
    if (!pending || !pending.bubble || !pending.bubble.isConnected) return;
    // The final render may have landed first: never overwrite it with a stale
    // frame (its dataset.raw is the authoritative final answer).
    if (pending.bubble.dataset.raw !== pending.token) return;
    const acc = pending.bubble.dataset.streamRaw || pending.token;
    const visible = stripBareToolMarkers(acc);
    try {
      pending.bubble.innerHTML = Markdown.render(visible);
      pending.bubble.classList.add('chat-md');
    } catch (_) {
      pending.bubble.textContent = visible;
    }
  });
}

// Render an assistant bubble. Sensitive markers ([[SCRIPT:]] and confirm-gated
// [[ACTION:]] keys) are no longer auto-run by the tool loop: they survive here
// as explicit "execute" cards. Safe markers were already consumed. Old history
// with raw markers renders the same way, so nothing becomes invisible.
function renderAssistantContent(bubble, raw) {
  // Keep the authoritative Markdown source on the bubble. After rich rendering
  // the DOM only holds visible text (tables lose their pipes, code fences,
  // links lose URLs) — copy and "save as note" must use the raw source.
  bubble.dataset.raw = String(raw || '');
  delete bubble.dataset.streamRaw;
  const docRe = /\[\[DOC:([^\]\r\n]*)\]\]([\s\S]*?)\[\[\/DOC\]\]/g;
  const docs = new Map();
  let dm;
  while ((dm = docRe.exec(raw || ''))) {
    const p = dm[1].trim();
    docs.set(p, dm[2]);
    if (!docs.has('*')) docs.set('*', dm[2]);
  }
  if (docs.size === 1) docs.set('*', [...docs.values()][0]);
  const actionRe = /\[\[ACTION:([a-z_]+)(?:\|([\s\S]*?))?\]\]/g;
  const scriptRe = /\[\[SCRIPT:([\s\S]*?)\]\]/g;
  const actions = [];
  let match;
  while ((match = actionRe.exec(raw || ''))) {
    actions.push({ key: match[1], param: (match[2] || '').trim() });
  }
  while ((match = scriptRe.exec(raw || ''))) {
    actions.push({ key: 'run_script', param: match[1].trim() });
  }
  const clean = stripBareToolMarkers(String(raw || '')
    .replace(docRe, '').replace(actionRe, '').replace(scriptRe, '')).trim();
  // Rich rendering: tables / headings / lists / code must be visible, not raw
  // pipe-and-mark strings. Markdown.render escapes all model text first.
  const pendingHint = actions.length
    ? '下面是待执行的操作，点「执行」后才会真正运行：'
    : '';
  if (window.Markdown) {
    bubble.innerHTML = clean
      ? Markdown.render(clean)
      : (actions.length ? esc(pendingHint) : esc(t('chat.emptyReply') || ''));
    bubble.classList.add('chat-md');
  } else {
    bubble.textContent = clean || (actions.length
      ? pendingHint
      : (t('chat.emptyReply') || ''));
  }

  const wrap = bubble.parentElement;
  if (!wrap) return actions;
  wrap.querySelectorAll('.chat-action-card').forEach((x) => x.remove());

  const LABELS = {
    open_app: '打开应用', open_url: '打开网页', open_path: '打开文件或文件夹',
    list_dir: '列出目录', read_file: '读取文件', system_info: '查看电脑配置',
    write_file: '写入文件', create_file: '创建文本文件',
    move_file: '移动文件', copy_file: '复制文件',
    run_script: '运行脚本', clipboard_write: '写入剪贴板',
    download_software: '下载软件',
    browser_open: '打开网页', browser_read: '读取网页', browser_click: '点击网页',
    browser_type: '填写网页', browser_screenshot: '网页截图',
    browser_scroll: '滚动网页', browser_close: '关闭浏览器',
  };
  const APPS = {
    notepad: '记事本', calc: '计算器', explorer: '文件资源管理器',
    edge: 'Edge 浏览器', chrome: 'Chrome 浏览器', code: 'VS Code',
    settings: '系统设置', taskmgr: '任务管理器', powershell: 'PowerShell', cmd: '命令提示符',
  };

  actions.forEach((a) => {
    const card = document.createElement('div');
    card.className = 'chat-action-card';
    const info = document.createElement('div');
    info.className = 'chat-action-info';
    const label = document.createElement('span');
    label.className = 'chat-action-label';
    label.textContent = LABELS[a.key] || a.key;
    const detail = document.createElement('span');
    detail.className = 'chat-action-detail';
    detail.textContent = a.key === 'open_app' ? (APPS[a.param] || a.param) : a.param;
    detail.title = a.param || '';
    info.appendChild(label);
    info.appendChild(detail);
    card.appendChild(info);

    const btn = document.createElement('button');
    btn.className = 'chat-action-run';
    btn.textContent = '执行';
    btn.addEventListener('click', async () => {
      btn.disabled = true;
      btn.textContent = '执行中…';
      try {
        const opts = {};
        if (a.key === 'create_file' || a.key === 'write_file') {
          opts.content = docs.get(a.param) || docs.get('*') || '';
        }
        const r = await ML.assistantAction(a.key, a.param, opts);
        if (r && r.ok) {
          btn.textContent = '已执行';
          showToast(r.message || '完成');
        } else if (r && r.canceled) {
          btn.disabled = false;
          btn.textContent = '执行';
        } else {
          btn.disabled = false;
          btn.textContent = '重试';
          showToast(t('chat.error') + ((r && r.error) || t('chat.unknown')));
        }
      } catch (e) {
        btn.disabled = false;
        btn.textContent = '重试';
        showToast(t('chat.error') + e.message);
      }
    });
    card.appendChild(btn);
    wrap.appendChild(card);
  });
  return actions;
}

// ---- Tool-use loop: search and computer actions are model tools ----------
// Regression audits can script model replies through this seam; normal use
// never sets it, so the real engine / external backend path stays untouched.
let modelTransportOverride = null;
const MAX_TOOL_ROUNDS = 4;
// These actions require a native confirm dialog. Never auto-run them from a
// model marker — surface a clickable card and let the user start it instead.
const MANUAL_TOOL_KEYS = new Set([
  'run_script', 'write_file', 'create_file', 'move_file', 'copy_file',
  'download_software', 'read_file', 'clipboard_read',
  'browser_click', 'browser_type', 'browser_screenshot', 'browser_read',
]);
const TOOL_LABELS = {
  open_app: '打开应用', open_url: '打开网页', open_path: '打开文件或文件夹',
  move_file: '移动文件', copy_file: '复制文件',
  list_dir: '列出目录', read_file: '读取文件', system_info: '查看电脑配置',
  clipboard_write: '写入剪贴板', create_file: '创建文本文件',
  write_file: '写入文件', run_script: '运行脚本', download_software: '下载软件',
  browser_open: '打开网页', browser_read: '读取网页', browser_click: '点击网页',
  browser_type: '填写网页', browser_screenshot: '网页截图',
  browser_scroll: '滚动网页', browser_close: '关闭浏览器',
};

// 2026-12-18: a small model sometimes emits a BARE tool marker with no body
// (e.g. `[[SEARCH]]` on its own line) instead of the wired `[[SEARCH:query]]`.
// parseToolCalls' body regex requires `:` so it never matched those, and the
// raw marker streamed straight into the answer bubble. Strip every bare
// marker form from user-visible text at the single choke point below. Wired
// markers with a body are still consumed by parseToolCalls / the tool loop.
function stripBareToolMarkers(raw) {
  return String(raw == null ? '' : raw)
    .replace(/\[\[(?:SEARCH|ACTION|SCRIPT|DOC|DOC_END|TOOL)\]\]/gi, '')
    .replace(/\[\[\/(?:SEARCH|ACTION|SCRIPT|DOC|DOC_END|TOOL)\]\]/gi, '')
    .replace(/\[\[(?:SEARCH|ACTION|SCRIPT|TOOL):?\s*\]\]/gi, '');
}

function parseToolCalls(raw) {
  const text = stripBareToolMarkers(raw);
  // Local copy: office-write-e2e.js extracts this function into a bare
  // `new Function(...)` scope where module-level constants are invisible.
  const manualKeys = new Set([
    'run_script', 'write_file', 'create_file', 'move_file', 'copy_file',
    'download_software', 'read_file', 'clipboard_read',
    // Browser mutations must never auto-fire from a model marker.
    'browser_click', 'browser_type', 'browser_screenshot', 'browser_read',
  ]);
  // [[DOC:path]]...[[/DOC]] carries the actual file body for write_file.
  // Extract it first so the content never leaks into the visible answer.
  const docRe = /\[\[DOC:([^\]\r\n]*)\]\]([\s\S]*?)\[\[\/DOC\]\]/g;
  const docs = new Map();
  let dm;
  while ((dm = docRe.exec(text))) {
    const p = dm[1].trim();
    docs.set(p, dm[2]);
    if (!docs.has('*')) docs.set('*', dm[2]); // fallback: single doc block
  }
  if (docs.size === 1) docs.set('*', [...docs.values()][0]);

  // Scan for tool markers ONLY outside DOC bodies. A model writing a document
  // that *documents* tool syntax (e.g. "[[SEARCH:...]]") must not trigger a
  // real search, nor push a real tool call past the 2-call limit.
  const scanText = text.replace(docRe, '');
  const re = /\[\[(SEARCH|ACTION|SCRIPT):([\s\S]*?)\]\]/g;
  const calls = [];
  const manualMarkers = [];
  let m;
  while ((m = re.exec(scanText))) {
    const kind = m[1].toLowerCase();
    const body = m[2].trim();
    if (kind === 'search' && body) {
      calls.push({ kind, query: body });
    } else if (kind === 'action') {
      const i = body.indexOf('|');
      const key = (i < 0 ? body : body.slice(0, i)).trim();
      const param = (i < 0 ? '' : body.slice(i + 1)).trim();
      if (!key) continue;
      const call = { kind, key, param };
      if (key === 'write_file' || key === 'create_file') {
        call.content = docs.get(param) || docs.get('*') || '';
      }
      if (manualKeys.has(key)) {
        // Sensitive actions never auto-run. Keep the marker (and any DOC body)
        // so renderAssistantContent can show an explicit "execute" card.
        call.manual = true;
        if ((key === 'write_file' || key === 'create_file') && docs.has(param)) {
          manualMarkers.push('[[DOC:' + param + ']]' + docs.get(param) + '[[/DOC]]');
        }
        manualMarkers.push(m[0]);
      }
      calls.push(call);
    } else if (kind === 'script' && body) {
      calls.push({ kind, script: body, manual: true });
      manualMarkers.push('[[ACTION:run_script|' + body + ']]');
    }
  }
  // Auto markers and DOC blocks disappear from the answer; deferred ones
  // survive as cards. No native dialog can appear until the user clicks one.
  const stripped = text.replace(docRe, '').replace(re, '').trim();
  const clean = manualMarkers.length
    ? stripped + (stripped ? '\n\n' : '') + manualMarkers.join('\n')
    : stripped;
  // The 2-call budget applies to auto-executed tools only; deferred cards
  // must survive regardless of how many safe tools the model also emitted.
  const autoCalls = calls.filter((c) => !c.manual).slice(0, 2);
  const manualCalls = calls.filter((c) => c.manual);
  return { calls: autoCalls.concat(manualCalls), clean };
}

// ---- Work panel: execution timeline + artifacts (Cherry-style workspace) ----
function workSession() {
  return currentSession();
}

function addWorkEvent(icon, label, detail, ok) {
  const s = workSession();
  if (!s) return;
  if (!Array.isArray(s.workLog)) s.workLog = [];
  s.workLog.push({ at: Date.now(), icon, label, detail: detail || '', ok: ok !== false });
  if (s.workLog.length > 200) s.workLog = s.workLog.slice(-200);
  renderWorkPanel();
  persistSessions(); // debounced: don't lose the timeline if the app exits mid-task
}

function addArtifact(label, resultText) {
  // Extract a saved-file path from an action result like "已写入：C:\x\y.md"
  // or "已移动：D:\自动点击器.lnk". Also accept UNC shares (\\nas\share\out.md).
  // Paths may contain spaces: terminate on a hint suffix "（…", end of line,
  // or punctuation — NOT on the first whitespace (that truncated
  // "my folder\file.md") and NOT after "（" (that glued "（跨磁盘" onto the path).
  const text = String(resultText || '');
  const quoted = /"((?:[A-Za-z]:[\\/]|\\\\)[^"\r\n]+)"/.exec(text);
  const m = quoted
    || /((?:[A-Za-z]:[\\/]|\\\\)[^\r\n]*?)(?=\s*（|[,;，；]|$)/.exec(text);
  if (!m) return;
  const p = m[1].trim().replace(/[.。…]+$/, '');
  const name = p.split(/[\\/]/).filter(Boolean).pop() || p;
  const s = workSession();
  if (!s) return;
  if (!Array.isArray(s.artifacts)) s.artifacts = [];
  if (s.artifacts.some((a) => a.path === p)) return;
  s.artifacts.push({ name, path: p, at: Date.now(), label });
  renderWorkPanel();
  persistSessions();
}

function renderWorkPanel() {
  const panel = document.getElementById('work-panel');
  if (!panel) return;
  const s = workSession();
  const timeline = document.getElementById('wp-timeline');
  const arts = document.getElementById('wp-artifacts');
  const cnt = document.getElementById('wp-artifact-count');
  const status = document.getElementById('wp-status');
  if (!timeline || !arts) return;
  const log = (s && s.workLog) || [];
  const files = (s && s.artifacts) || [];
  if (status) status.textContent = chatState.streaming ? '运行中…' : (log.length ? '就绪' : '');
  if (cnt) cnt.textContent = files.length ? '(' + files.length + ')' : '';

  timeline.innerHTML = '';
  if (!log.length) {
    timeline.innerHTML = '<div class="wp-empty">工具调用会显示在这里</div>';
  } else {
    log.slice(-40).forEach((e) => {
      const row = document.createElement('div');
      row.className = 'wp-event' + (e.ok === false ? ' is-error' : '');
      const time = new Date(e.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
      row.textContent = time + '  ' + (e.icon || '•') + ' ' + e.label + (e.detail ? ' · ' + String(e.detail).slice(0, 40) : '');
      timeline.appendChild(row);
    });
    timeline.scrollTop = timeline.scrollHeight;
  }

  arts.innerHTML = '';
  if (!files.length) {
    arts.innerHTML = '<div class="wp-empty">生成的文件会出现在这里</div>';
  } else {
    files.slice().reverse().forEach((f) => {
      const row = document.createElement('button');
      row.className = 'wp-artifact';
      row.title = f.path;
      const nm = document.createElement('span');
      nm.className = 'wp-artifact-name';
      nm.textContent = '📄 ' + f.name;
      row.appendChild(nm);
      row.addEventListener('click', async () => {
        // Use the guarded open-path channel (blocks .exe/.bat/.ps1/...), never
        // the raw assistantAction('open_path') which bypasses that blacklist.
        try {
          if (ML.openPath) await ML.openPath(f.path);
          else if (ML.assistantAction) await ML.assistantAction('open_path', f.path);
        } catch (e) { showToast(t('chat.error') + e.message); }
      });
      arts.appendChild(row);
    });
  }
  panel.classList.remove('hidden');
}

function appendToolLog(wrap, icon, label, detail, resultText, ok) {
  addWorkEvent(icon, label, detail, ok);
  let log = wrap.querySelector('.chat-tool-log');
  if (!log) {
    log = document.createElement('div');
    log.className = 'chat-tool-log';
    wrap.appendChild(log);
  }
  const row = document.createElement('div');
  row.className = 'chat-tool-row' + (ok === false ? ' is-error' : '');
  const head = document.createElement('div');
  head.className = 'chat-tool-row-head';
  head.textContent = icon + ' ' + label + (detail ? ' · ' + detail : '');
  const res = document.createElement('div');
  res.className = 'chat-tool-row-result';
  res.textContent = resultText || '执行中…';
  row.appendChild(head);
  row.appendChild(res);
  log.appendChild(row);
  el.chatMessages.scrollTop = el.chatMessages.scrollHeight;
  return res;
}

function describeTool(call) {
  if (call.kind === 'search') return { icon: '🔍', label: '联网搜索', detail: call.query };
  if (call.kind === 'script') {
    return { icon: '⌘', label: '运行脚本', detail: call.script.replace(/\s+/g, ' ').slice(0, 70) };
  }
  return { icon: '⚙', label: TOOL_LABELS[call.key] || call.key, detail: call.param };
}

// Privacy guard: refuse to send local file paths / attached-file content out
// to Bing. Search queries must be generic public keywords only.
function unsafeSearchQuery(q) {
  const s = String(q || '');
  if (/[a-z]:\\|\\\\|file:\/\//i.test(s)) return '搜索词包含本地路径';
  if (/\.{0,3}(txt|md|csv|docx|xlsx|pdf|gguf)\b/i.test(s) && /\b(user|users|desktop|documents|downloads|桌面|文档|下载)\b/i.test(s)) {
    return '搜索词包含本地文件名';
  }
  // If a query reproduces a long chunk of an attached file, block it.
  for (const f of (chatState.contextFiles || [])) {
    const content = String(f.content || '').replace(/\s+/g, ' ').trim();
    if (content.length >= 24 && content.slice(0, 200).includes(s.replace(/\s+/g, ' ').trim().slice(0, 24))) {
      return '搜索词疑似复制了附加文件的内容';
    }
  }
  return null;
}

async function executeToolCall(call, searchEnabled) {
  if (call.kind === 'search') {
    if (!searchEnabled || !ML.webSearch) {
      return { ok: false, result: '联网搜索未开启', history: '' };
    }
    const unsafe = unsafeSearchQuery(call.query);
    if (unsafe) {
      return { ok: false, result: '出于隐私保护，搜索被拒绝：' + unsafe + '。请改用不包含本地信息的通用关键词。', history: '' };
    }
    try {
      const sr = await ML.webSearch(call.query);
      if (!sr || !sr.ok || !sr.results || !sr.results.length) {
        return { ok: false, result: '没有搜到结果', history: '' };
      }
      const lines = sr.results.slice(0, 6).map((s, i) =>
        '[' + (i + 1) + '] ' + (s.title || s.url) + '\n' + (s.snippet || '') + '\n' + s.url
      );
      const history = '【工具结果：联网搜索 · 已自动检索】\n查询：' + call.query + '\n'
        + lines.join('\n')
        + '\n\n回答规则（必须遵守）：'
        + '\n1. 直接依据上面的资料回答用户问题，给出具体结论、型号、数字或事实，并用 [编号] 标注来源。'
        + '\n2. 即使资料不完整，也要先把资料里明确提到的信息整理出来告诉用户——不要一上来就说"没找到"或"建议访问官网"。'
        + '\n3. 只有资料真的完全没有相关信息时，才说没有找到，并指出缺的是什么。'
        + '\n4. 涉及最新产品/版本时以资料为准，不要用你记忆里的旧信息覆盖它。'
        + '\n5. 不要编造资料里没有的型号、参数或数字。';
      return { ok: true, result: '找到 ' + sr.results.length + ' 条结果', history, results: sr.results };
    } catch (e) {
      return { ok: false, result: '搜索失败：' + e.message, history: '' };
    }
  }
  try {
    const key = call.kind === 'script' ? 'run_script' : call.key;
    // Defense in depth: even if a call reaches here, confirm-gated actions
    // never auto-run. The chat card is the only way to start them.
    if (MANUAL_TOOL_KEYS.has(key)) {
      return { ok: true, result: '已生成操作，点下方「执行」后才会运行', history: '' };
    }
    const param = call.kind === 'script' ? '' : call.param;
    const opts = call.kind === 'script'
      ? { script: call.script }
      : (call.content !== undefined ? { content: call.content } : {});
    const r = await ML.assistantAction(key, param, opts);
    if (!r) return { ok: false, result: '工具无返回', history: '' };
    if (r.canceled) return { ok: false, result: '你取消了操作', history: '' };
    const out = String(r.message || r.error || '').trim();
    const short = out.length > 240 ? out.slice(0, 240) + '…' : out;
    const history = '【工具结果：' + (TOOL_LABELS[key] || key) + '】\n'
      + (r.ok ? '成功' : '失败') + '：\n' + out.slice(0, 8000)
      + '\n请基于这个真实结果继续回答，不要重复执行同一个操作。';
    return { ok: !!r.ok, result: (r.ok ? '✓ ' : '✗ ') + short, history };
  } catch (e) {
    return { ok: false, result: '执行失败：' + e.message, history: '' };
  }
}

// Transient "working on it" status shown while web retrieval + engine load
// happen (the screen used to sit completely empty for many seconds). Cleared
// on the first streamed token or when the turn finalizes/aborts.
let pendingStatusNode = null;
function setPendingStatus(text) {
  if (!pendingStatusNode) return;
  pendingStatusNode.textContent = text;
}
function clearPendingStatus() {
  if (pendingStatusNode) {
    if (pendingStatusNode.parentNode) pendingStatusNode.parentNode.removeChild(pendingStatusNode);
    pendingStatusNode = null;
  }
}

async function sendChatMessage() {
  const text = el.chatInput.value.trim();
  if (!text) return;
  if (chatState.streaming) { showToast(t('chat.busy')); return; }

  el.chatInput.value = '';
  appendChatMessage('user', text);
  chatState.history.push({ role: 'user', content: text });
  // Where OUR user turn sits: a stopped/superseded generation must insert its
  // partial assistant turn right after this index, never at the end (which
  // may already hold a newer send's messages).
  const userMsgIndex = chatState.history.length - 1;
  // A Stop clears `streaming` immediately, so the user can switch to another
  // session while this request is still aborting. Remember OUR session and
  // array: when the abort resolves, the assistant turn must go back to THIS
  // conversation — not into whichever chat happens to be on screen now.
  const sendSessionId = chatState.activeSessionId;
  const sendHistory = chatState.history;
  persistSessions();

  const bubble = appendChatMessage('assistant', '');
  const wrap = bubble.parentElement;
  // Deep-thinking mode: models stream `reasoning_content` before the answer.
  // Show it in a collapsible block above the bubble so the answer area is
  // never an empty spinning bubble.
  chatState.reasoningNode = null;
  if (el.chatThinking && el.chatThinking.checked) {
    const details = document.createElement('details');
    details.className = 'chat-thinking-block';
    const summary = document.createElement('summary');
    summary.textContent = t('chat.thinkingLabel') || '思考过程';
    const body = document.createElement('div');
    body.className = 'chat-thinking-body';
    details.appendChild(summary);
    details.appendChild(body);
    wrap.insertBefore(details, bubble);
    chatState.reasoningNode = body;
    details.open = true;
  }
  const webToggle = document.getElementById('chat-web-toggle');
  // 2026-12-18: let the retrieval brain DECIDE whether this question needs the
  // web (semantic entities / intent / explicit user words), not a product-model
  // regex. Fallback to the old regex if the IPC is unavailable (older preload).
  let wantsFacts = isTimeSensitiveQuestion(text);
  let webDecision = null;
  if (ML.decideWeb) {
    try {
      webDecision = await ML.decideWeb(text);
      if (webDecision && typeof webDecision.needsWeb === 'boolean') wantsFacts = webDecision.needsWeb;
    } catch (_) { /* keep regex fallback */ }
  }
  chatState.lastWebDecision = webDecision; // buildWorkContext reads semantic decision
  const autoWeb = wantsFacts && chatState.autoWebForFacts !== false;
  const searchEnabled = !!(webToggle && webToggle.checked) || autoWeb;

  // Show progress during the pre-token wait so the answer area is never blank.
  clearPendingStatus();
  pendingStatusNode = document.createElement('div');
  pendingStatusNode.className = 'chat-pending-status';
  pendingStatusNode.textContent = searchEnabled
    ? '正在联网检索并整理资料…' : '正在准备本地模型…';
  wrap.insertBefore(pendingStatusNode, bubble);

  const epoch = ++chatState.sendEpoch;
  streamBubble = null; // fresh request: re-bind on the first delta
  streamThinkCollapsed = false;
  chatState.streaming = true;
  chatState.pending = true;
  el.chatSend.disabled = true;
  el.chatStop.classList.remove('hidden');

  // 2026-12-10: model loading (weights into VRAM, often 20-30s) and web
  // retrieval used to run back-to-back — search 12s + engine 25s = ~1minute
  // before the first token. Start the engine NOW, in parallel with everything
  // below; both are awaited at their own points. If the user hits Stop during
  // the wait, the aborted generation simply drops the result.
  // engineReadyPromise is resolved/awaited inside the try block below.
  const engineReadyPromise = ensureModelReady();

  const sysParts = [];
  const latestUserText = [...chatState.history].reverse().find((m) => m && m.role === 'user');
  const questionText = String((latestUserText && latestUserText.content) || text);
  // Knowledge base retrieval: inject relevant local document chunks for the
  // user's latest question. Purely local, no external embedding service.
  if (ML.kbRetrieve) {
    try {
      const lastUser = [...chatState.history].reverse().find((m) => m.role === 'user');
      const question = lastUser ? String(lastUser.content || '') : '';
      const plainQuestion = question.replace(/\[\[(SEARCH|ACTION|SCRIPT):[\s\S]*?\]\]/g, '').trim();
      if (plainQuestion) {
        const kb = await ML.kbRetrieve(plainQuestion, 4);
        if (kb && kb.ok && kb.context) {
          sysParts.push('以下是从本地知识库检索到的资料，回答时优先参考并注明出处；若与问题无关请忽略：\n\n' + kb.context);
        }
      }
    } catch (_) { /* KB optional; never block chat */ }
  }
  // ---- Web search PREFETCH (2026-12-10 architecture fix) -------------------
  // Old design asked a 4B model to emit [[SEARCH:...]] and hope it both fired
  // the search AND cited the result. It repeatedly failed — searched, ignored
  // the sources, wrote a from-memory disclaimer + guess instead. Now CODE runs
  // the search before generation and injects the real context as a system
  // message; the model only has to summarise material already in front of it.
  // Privacy: query still passes unsafeSearchQuery (no local paths/files leak).
  // The [[SEARCH]] marker path is kept as a fallback for external providers.
  let prefetchedSources = [];
  let searchPrefetched = false;
  // Rebuilt pipeline: the brain returns a structured EvidencePack. The renderer
  // consumes pre-rendered strings (evidenceText + directive) because
  // contextIsolation blocks requiring Node modules here.
  let evidencePack = null;
  let mouthDriven = false;
  if (searchEnabled && ML.research) {
    const plainQ = questionText.replace(/\[\[(SEARCH|ACTION|SCRIPT):[\s\S]*?\]\]/g, '').trim();
    const unsafe = unsafeSearchQuery(plainQ);
    if (plainQ && !unsafe) {
      try {
        const pack = await ML.research(plainQ);
        if (pack) {
          evidencePack = pack;
          if (pack.ok && pack.evidenceText) {
            sysParts.push(pack.evidenceText);
            if (pack.directive) sysParts.push(pack.directive);
            searchPrefetched = true;
            mouthDriven = true;
          } else if (pack.directive) {
            // No usable evidence. Still inject the directive — for stable
            // concept questions it permits a knowledge-based answer instead of
            // the "没有具体提及/建议查官网" refusal. No evidence block and no
            // mouthDriven post-check, so this path cannot fabricate specs.
            sysParts.push(pack.directive);
            // Search already ran; mark it prefetched so buildWorkContext does
            // NOT also tell the model to call [[SEARCH]] — two conflicting
            // instructions ("answer from knowledge" vs "go search") made the
            // 4B model give up and emit the refusal.
            searchPrefetched = true;
          }
          // Sources box: verified facts are labelled so they are not disguised
          // as live search hits.
          const allSrc = (pack.sources || []).map((s) => ({
            id: s.id, // keep evidence id so [s3] chips match source [3]
            title: (s.kind === 'verified' ? '核验资料 · ' : '') + (s.title || s.url),
            url: s.url,
          }));
          if (allSrc.length) prefetchedSources = allSrc.slice(0, 12);
        }
      } catch (_) { /* search optional; fall through, never block chat */ }
    }
  } else if (searchEnabled && ML.webSearch) {
    // Legacy path kept for older/preload variants without the brain IPC.
    const plainQ = questionText.replace(/\[\[(SEARCH|ACTION|SCRIPT):[\s\S]*?\]\]/g, '').trim();
    const unsafe = unsafeSearchQuery(plainQ);
    if (plainQ && !unsafe) {
      try {
        const sr = await ML.webSearch(plainQ);
        if (sr && sr.ok && sr.context) {
          sysParts.push(sr.context);
          searchPrefetched = true;
          if (sr.results && sr.results.length) prefetchedSources = sr.results.slice(0, 8);
        }
      } catch (_) { /* search optional; fall through, never block chat */ }
    }
  }
  // System prompt assembled AFTER prefetch so it knows whether live data is attached.
  const workCtx = buildWorkContext(searchEnabled, questionText, searchPrefetched, mouthDriven);
  if (workCtx) sysParts.unshift(workCtx);
  let workingHistory = sysParts.length
    ? [{ role: 'system', content: sysParts.join('\n\n') }].concat(chatState.history)
    : chatState.history.slice();
  // History is passed through unchanged. Old code rewrote earlier assistant
  // turns with "invalid answer" markers for a time-sensitive question, which
  // silently altered the user's conversation and confused later turns.

  // Attach pending images to the last user turn in OpenAI multimodal format:
  // { role:'user', content:[{type:'text'},{type:'image_url',...}] }.
  // Only the actual request copy is modified — saved history stays text-only.
  // Snapshot the images consumed by THIS request, then clear the attachment
  // tray IMMEDIATELY. Previously the clear happened only in the isCurrent
  // branch at the end: a Stop followed by a new send bumped the epoch, so the
  // stale generation never cleared its images and the next (possibly cloud)
  // request silently re-sent the same private image. Clearing at send time
  // makes the race impossible; images attached while it streams start fresh
  // in pendingImages and belong to the next message.
  const sentImages = pendingImages.slice();
  if (sentImages.length) {
    pendingImages = [];
    renderPendingImages();
    for (let i = workingHistory.length - 1; i >= 0; i--) {
      if (workingHistory[i].role === 'user') {
        const parts = [{ type: 'text', text: String(workingHistory[i].content || '') }];
        for (const img of sentImages) {
          parts.push({ type: 'image_url', image_url: { url: img.url } });
        }
        workingHistory[i] = { role: 'user', content: parts };
        break;
      }
    }
  }

  let finalContent = '';
  let finalError = '';
  let aborted = false;
  let interrupted = false;
  let myReqId = ''; // last request id this generation issued (for stale guards)
  let trimNotified = false;
  // Prefetched search sources (code-driven) + any sources a model still
  // obtains via [[SEARCH]] markers — both feed the same "参考来源" box.
  const allSources = prefetchedSources.slice();

  try {
    // Reuse the engine load kicked off before the search — the two ran in
    // parallel, so cold-start weights no longer add ON TOP of web retrieval.
    setPendingStatus('正在加载本地模型并生成回答…');
    const ready = await engineReadyPromise;
    if (!ready) {
      finalError = t('chat.noBackend');
    } else {
      for (let round = 0; round <= MAX_TOOL_ROUNDS; round++) {
        // A stale generation (Stop + new send) must not continue into another
        // tool round: it would overwrite the new request's reqId and execute
        // tools the user already cancelled. Check the epoch BEFORE touching
        // any shared state or issuing a new request.
        if (epoch !== chatState.sendEpoch || !chatState.pending) { interrupted = true; break; }
        bubble.textContent = '';
        const reqId = 'req-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8);
        myReqId = reqId;
        if (epoch === chatState.sendEpoch) chatState.reqId = reqId;
        const opts = {
          temperature: Number(el.chatTemp.value),
          ctx: Number(el.chatCtx.value),
          // Document / file-generation turns need room to finish. The main
          // process further caps this against the remaining context budget.
          maxTokens: (function () {
            const u = String(text || '');
            if (/\[\[DOC:|报告|文档|论文|周报|方案|总结|简历|合同|代码|脚本/.test(u)) return 4096;
            return 2048;
          })(),
          thinking: !!(el.chatThinking && el.chatThinking.checked),
          reqId,
        };
        let r;
        try {
          // A selected local GGUF must always go through the built-in engine:
          // external backends have their own CUDA setup and bypass our driver
          // gate + OOM ladder (that caused bogus "显存不足" on old drivers).
          const isLocal = (chatState.localModels || []).some((m) => m.path === chatState.model);
          const backendSel = document.getElementById('chat-backend-pref');
          // Local GGUF wins over a stale provider selection in the dropdown —
          // otherwise a local model quietly routed to the cloud (privacy +
          // billing) even after the change handler reset chatState.backend.
          const backendVal = isLocal ? 'auto'
            : ((backendSel && backendSel.value) || chatState.backend || '');
          // Remember which transport is actually in flight so Stop can abort
          // the right request. Provider chats used to be wrongly aborted via
          // engineAbort (id not found there) and kept generating + billing.
          if (modelTransportOverride) {
            chatState.transport = 'override';
            r = await modelTransportOverride(workingHistory, opts);
          } else if (backendVal.indexOf('provider:') === 0 && ML.providerChat) {
            // Cloud / third-party provider: key stays in the main process.
            chatState.transport = 'provider';
            r = await ML.providerChat(backendVal.slice('provider:'.length), workingHistory, opts);
          } else if (isLocal) {
            chatState.transport = 'engine';
            r = await ML.engineChat(workingHistory, opts);
          } else if (chatState.backend) {
            chatState.transport = 'chat';
            r = await ML.chatSend(chatState.backend, chatState.model, workingHistory, opts);
          } else {
            chatState.transport = 'engine';
            r = await ML.engineChat(workingHistory, opts);
          }
        } catch (e) {
          r = { ok: false, error: e.message };
        }
        // A stopped request can resolve AFTER the user sent a new message.
        // Clearing reqId unconditionally here wiped the new request's id, so
        // every subsequent delta was dropped by the strict reqId guard and the
        // new bubble stayed blank. Only clear our own id.
        if (chatState.reqId === myReqId) chatState.reqId = '';
        if (r && r.trimmed && !trimNotified) {
          trimNotified = true;
          showToast('对话过长，已自动省略 ' + r.trimmed + ' 条较早消息');
        }
        if (!r.ok) { finalError = friendlyEngineError({ message: r.error || t('chat.unknown') }); break; }
        if (r.aborted) {
          aborted = true;
          // Engine/chat abort responses carry the full accumulated buffer.
          // Capture it here so the final render can flush the last delta that
          // arrived after Stop cleared `streaming`. Strip tool markers just
          // like the normal path — otherwise raw [[SEARCH:]]/[[SCRIPT:]] text
          // is saved to history and replayed to the model next turn.
          finalContent = parseToolCalls(String(r.content || '')).clean;
          break;
        }

        const raw = r.content || '';
        const parsed = parseToolCalls(raw);
        finalContent = parsed.clean;
        if (epoch !== chatState.sendEpoch || !chatState.pending) { interrupted = true; break; }
        if (!parsed.calls.length || round === MAX_TOOL_ROUNDS) {
          if (parsed.calls.length) {
            const pendingList = parsed.calls
              .map((c) => (describeTool(c).label || c.key || '操作') + (c.param ? '：' + String(c.param).slice(0, 80) : ''))
              .join('；');
            appendToolLog(wrap, '⏹', '达到工具调用上限', pendingList, '已停止继续调用工具，下面是当前回答', false);
            // parseToolCalls strips [[ACTION:…]] into .clean. Surface what was
            // dropped, or the answer text silently loses the action the model
            // just promised ("我会帮你打开… " with nothing after it).
            finalContent = (finalContent ? finalContent + '\n\n' : '')
              + '（以下操作因达到工具调用上限未执行：' + pendingList + '）';
          }
          break;
        }

        if (parsed.clean) appendToolLog(wrap, '💭', '模型正在调用工具', parsed.clean.slice(0, 140));
        const toolMessages = [{ role: 'assistant', content: raw }];
        for (const call of parsed.calls) {
          const d = describeTool(call);
          if (call.manual) {
            appendToolLog(wrap, '⏸', d.label, d.detail, '等待手动确认 · 点回答下方的「执行」才会运行');
            continue;
          }
          const resNode = appendToolLog(wrap, d.icon, d.label, d.detail, '执行中…');
          // If we already prefetched web context for this turn, don't hit Bing
          // a second time just because the model echoed a [[SEARCH]] marker.
          // Feed back the existing result so the model still sees "tool output".
          let res;
          if (call.kind === 'search' && searchPrefetched) {
            const existing = '【工具结果：联网搜索 · 已自动检索】\n'
              + '查询：' + String(call.query || questionText) + '\n'
              + (sysParts.find((p) => p.indexOf('【联网搜索结果') === 0) || '（搜索资料已附在上下文）')
              + '\n\n请直接依据上面的资料回答，用 [编号] 标注来源，不要凭记忆补全。';
            res = { ok: true, result: '复用已检索的资料', history: existing, results: prefetchedSources };
          } else {
            res = await executeToolCall(call, searchEnabled);
          }
          resNode.textContent = res.result;
          resNode.classList.toggle('is-error', !res.ok);
          // Successful file writes / moves become clickable artifacts in the work panel.
          if (res.ok && call && (call.key === 'write_file' || call.key === 'create_file'
            || call.key === 'move_file' || call.key === 'copy_file')) {
            addArtifact(TOOL_LABELS[call.key] || '写入文件', res.result || '');
          }
          if (res.results && res.results.length) allSources.push(...res.results);
          if (res.history) toolMessages.push({ role: 'user', content: res.history });
          if (epoch !== chatState.sendEpoch || !chatState.pending) { interrupted = true; break; }
        }
        workingHistory = workingHistory.concat(toolMessages);
        if (interrupted) break;
      }
    }
  } catch (e) {
    finalError = friendlyEngineError(e);
  }

  // A stopped request may resolve after the user already started a new send
  // OR switched to another session. Only touch shared UI state if both the
  // generation AND the conversation are still ours.
  const sameSession = chatState.activeSessionId === sendSessionId && chatState.history === sendHistory;
  const isCurrent = epoch === chatState.sendEpoch && sameSession;
  if (isCurrent) {
    chatState.pending = false;
    chatState.streaming = false;
    chatState.reqId = '';
    chatState.transport = '';
    // Images are cleared at send time now (see above); nothing to do here.
    // Anything currently in pendingImages was attached during this generation
    // and belongs to the next message, so it must be kept.
    el.chatSend.disabled = false;
    el.chatStop.classList.add('hidden');
  }

  // The guard is a MARKER, not a judge. composeLive() returns the streamed
  // text unchanged; a concrete conflict with trusted evidence is recorded in
  // the log and on the saved assistant turn, but the visible answer stays
  // exactly what the user watched being generated.
  let answerConflict = null;
  async function applyAnswerGuard(content) {
    const original = String(content || '');
    if (mouthDriven && evidencePack && ML.mouthCheck && original) {
      let check = null;
      try {
        const checked = await ML.mouthCheck(original, evidencePack, questionText);
        check = checked && checked.check;
      } catch (_) { /* check unavailable: keep model output */ }
      const c = check || {};
      if (c.conflict || (c.unsupported && c.unsupported.length) || c.staleToken) {
        answerConflict = {
          reason: String(c.reason || '').slice(0, 300),
          unsupported: (c.unsupported || []).slice(0, 12),
          staleToken: c.staleToken || '',
        };
        try { ML.log('warn', 'answer conflict marker (text unchanged): ' + answerConflict.reason); } catch (_) {}
      }
      return { content: original, degraded: false, check };
    }
    return { content: original, degraded: false };
  }
  const guarded = await applyAnswerGuard(finalContent);
  finalContent = guarded.content;

  const partial = (bubble.textContent || '').trim();
  if (finalError) {
    if (isCurrent) { bubble.textContent = finalError; bubble.classList.add('chat-error'); }
  } else if (aborted || interrupted) {
    // Abort returns authoritative content (engine/chat both return the full
    // buffer). Prefer it over the DOM text so the last flushed delta — which
    // arrived after `streaming` was cleared by Stop — is never lost.
    // Always leave an assistant turn behind after Stop. Otherwise history
    // ends with two consecutive user messages and the round cannot be
    // regenerated; the user had to start a new conversation.
    let keep = parseToolCalls(finalContent || partial).clean || '（已停止，可点「重新生成」）';
    const keptGuard = await applyAnswerGuard(keep);
    keep = keptGuard.content;
    // This generation's own bubble: always safe to render, even when stale.
    renderAssistantContent(bubble, keep);
    if (isCurrent) {
      chatState.history.push({ role: 'assistant', content: keep });
    } else if (sameSession && chatState.history[userMsgIndex] && chatState.history[userMsgIndex].role === 'user') {
      // Same conversation, superseded by a newer send before the abort
      // resolved. The partial answer still belongs right after OUR user turn —
      // skipping it left two consecutive user messages and broke 重新生成.
      chatState.history.splice(userMsgIndex + 1, 0, { role: 'assistant', content: keep });
      persistSessions();
    } else if (!sameSession && sendHistory[userMsgIndex] && sendHistory[userMsgIndex].role === 'user') {
      // User switched sessions during Stop. The partial belongs to the
      // ORIGINAL conversation — never splice it into the chat now on screen.
      if (!sendHistory[userMsgIndex + 1] || sendHistory[userMsgIndex + 1].role !== 'assistant') {
        sendHistory.splice(userMsgIndex + 1, 0, { role: 'assistant', content: keep });
      }
      persistSessions();
    }
  } else if (isCurrent) {
    renderAssistantContent(bubble, finalContent);
    if (finalContent) chatState.history.push({ role: 'assistant', content: finalContent });
  }
  // History, persistence and side effects are strictly current-generation only:
  // a stale request must never append text or overwrite the saved session.
  if (isCurrent) {
    clearPendingStatus(); // safety net: no leftover progress line on any exit path
    if (allSources.length) {
      attachSearchSources(bubble, allSources);
      // Persist sources on the assistant turn so history replay can rebuild
      // the "参考来源" box. Without this they vanished on session switch.
      const last = chatState.history[chatState.history.length - 1];
      if (last && last.role === 'assistant') {
        last.sources = allSources.map((s) => ({ id: s.id || '', title: s.title || '', url: s.url || '' }));
      }
    }
    if (answerConflict) {
      // Non-visible history marker for review; never rendered as a refusal
      // and never used to rewrite the answer text.
      for (let i = chatState.history.length - 1; i >= 0; i--) {
        if (chatState.history[i].role === 'assistant') {
          chatState.history[i].conflict = answerConflict;
          break;
        }
      }
    }
    persistSessions();
    renderChatSessions();
    el.chatMessages.scrollTop = el.chatMessages.scrollHeight;
  }
}

// 流式增量（正文）
// Main process batches tokens into ~60fps chunks; here we avoid two DOM
// queries and a forced layout read on every single delta.
// Clicking an in-answer [sN] chip scrolls to and flashes the matching source.
// Delegated on the container so it works for streamed and replayed answers.
if (el.chatMessages && !el.chatMessages.dataset.citeBound) {
  el.chatMessages.dataset.citeBound = '1';
  el.chatMessages.addEventListener('click', (ev) => {
    const chip = ev.target.closest && ev.target.closest('.md-cite');
    if (!chip) return;
    const id = String(chip.dataset.cite || '').toLowerCase();
    if (!id) return;
    const row = el.chatMessages.querySelector('.chat-source-link[data-cite-id="' + id + '"]');
    if (!row) return;
    ev.stopPropagation();
    row.scrollIntoView({ behavior: 'smooth', block: 'center' });
    row.classList.remove('cite-flash');
    void row.offsetWidth; // restart the animation
    row.classList.add('cite-flash');
  });
}

let streamBubble = null;
let streamThinkCollapsed = false;
let streamScrollQueued = false;
ML.onChatDelta(({ delta, reqId }) => {
  if (!delta) return;
  // Guard: a stopped/old request's buffered deltas may flush after the user
  // already started a new message. Bind each delta to its request id so stale
  // text can never leak into the new answer's bubble.
  if (!chatState.streaming) return;
  // Strict matching: an empty reqId means "no active request" (Stop cleared
  // it), so drop the delta. A stale request's final flush used to slip into
  // the next answer during the KB/engine await window.
  if (!chatState.reqId || reqId !== chatState.reqId) return;
  if (!streamBubble || !streamBubble.isConnected) {
    const bubbles = el.chatMessages.querySelectorAll('.chat-msg.assistant .chat-bubble');
    if (!bubbles.length) return;
    streamBubble = bubbles[bubbles.length - 1];
  }
  clearPendingStatus(); // first real token arrived — drop the progress line
  // Keep accumulated source in a data attribute: live markdown re-renders the
  // bubble, so textContent is no longer a safe accumulator.
  const streamRaw = (streamBubble.dataset.streamRaw || '') + delta;
  streamBubble.dataset.streamRaw = streamRaw;
  renderStreamingMarkdown(streamBubble, streamRaw);
  // Collapse the thinking block once real answer text starts arriving.
  if (!streamThinkCollapsed) {
    const blocks = el.chatMessages.querySelectorAll('.chat-thinking-block');
    if (blocks.length) blocks[blocks.length - 1].open = false;
    streamThinkCollapsed = true;
  }
  if (!streamScrollQueued) {
    streamScrollQueued = true;
    requestAnimationFrame(() => {
      streamScrollQueued = false;
      el.chatMessages.scrollTop = el.chatMessages.scrollHeight;
    });
  }
});

// 流式增量（思考过程）
ML.onChatReasoning(({ delta, reqId }) => {
  if (!delta || !chatState.streaming) return;
  if (!chatState.reqId || reqId !== chatState.reqId) return;
  clearPendingStatus(); // model is already reasoning — drop the progress line
  const node = chatState.reasoningNode;
  if (!node) return;
  node.textContent += delta;
  el.chatMessages.scrollTop = el.chatMessages.scrollHeight;
});

// 2026-12-18: capture the composer text on pointerdown, BEFORE any blur/IME
// commit can clear it. A click on 发送 sometimes only moved focus away and
// sent nothing (the value was already gone by the click handler); the snapshot
// makes the button reliable regardless of focus/IME race.
el.chatSend.addEventListener('pointerdown', () => {
  try { el.chatSend.dataset.pendingText = el.chatInput.value; } catch (_) {}
});
el.chatSend.addEventListener('click', () => {
  try {
    const snap = el.chatSend.dataset.pendingText;
    if (snap != null && !el.chatInput.value.trim() && snap.trim()) el.chatInput.value = snap;
    delete el.chatSend.dataset.pendingText;
  } catch (_) {}
  sendChatMessage();
});
el.chatInput.addEventListener('keydown', (e) => {
  // IME composition: Enter commits the candidate, it must NOT send the message.
  if (e.isComposing || e.keyCode === 229) return;
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    sendChatMessage();
  }
});
el.chatStop.addEventListener('click', async () => {
  if (!chatState.pending) return;
  // Release the input immediately. Previously only `pending` was cleared, so
  // `streaming` stayed true until the aborted request resolved — if abort hung,
  // the user could not send anything new ("正在生成中，请先停止").
  chatState.pending = false;
  chatState.streaming = false;
  // Do NOT bump sendEpoch here: the epoch exists to stop a STALE generation
  // from clobbering a NEWER one, and any new send bumps it itself. Bumping on
  // Stop made the aborted resolve see isCurrent === false, so the half-drawn
  // answer never entered history (two user turns in a row, 「重新生成」 broken).
  el.chatSend.disabled = false;
  el.chatStop.classList.add('hidden');
  clearPendingStatus();
  // Kill the actual HTTP request so the model stops generating on the GPU.
  // The in-flight sendChatMessage resolves with {aborted:true} shortly after.
  const reqId = chatState.reqId;
  const transport = chatState.transport;
  chatState.reqId = '';
  chatState.transport = '';
  if (reqId) {
    try {
      // Route by the transport that actually started this request. Provider
      // chats register in chat.js's request map (via chat-abort), not engine's.
      if (transport === 'engine') await ML.engineAbort(reqId);
      else if (transport === 'override') {
        // Custom transport owns its own cancellation; best-effort both maps.
        await ML.chatAbort(reqId).catch(() => {});
        await ML.engineAbort(reqId).catch(() => {});
      } else await ML.chatAbort(reqId);
    } catch (e) { /* request may already have finished */ }
  }
  showToast(t('chat.stopping'));
});
el.chatModelSelect.addEventListener('change', async () => {
  chatState.model = el.chatModelSelect.value;
  // Switching to an external backend model? keep backend selection consistent.
  const isLocal = chatState.localModels.some((m) => m.path === chatState.model);
  if (isLocal) {
    chatState.backend = null;
    // The backend <select> is read directly at send time and outranks
    // chatState.backend. If it still points at a cloud provider from an
    // earlier choice, picking a local GGUF silently sent the prompt to the
    // cloud and skipped the driver/OOM gates. Local must really mean local.
    const backendSel = document.getElementById('chat-backend-pref');
    if (backendSel && backendSel.value.indexOf('provider:') === 0) backendSel.value = 'auto';
  }
  else if (!chatState.backend && chatState.models.some((m) => m.name === chatState.model)) {
    chatState.backend = chatState.backends.find((b) => b.models.some((m) => m.name === chatState.model))?.key || null;
  }
  // Pre-warm a local GGUF on selection so the first message is instant.
  // Engine load takes ~4-5s; doing it here (while the user types) removes
  // that stall from the first send — this was a big cause of "4秒才开始".
  if (isLocal) {
    const m = chatState.localModels.find((x) => x.path === chatState.model);
    if (m) {
      const running = await ML.engineStatus().catch(() => null);
      if (!running || !running.status || running.status.model !== m.path) {
        // Fire and forget: don't block the UI; status bar updates on completion.
        launchEngineWith(m).catch(() => {});
      }
    }
  }
});
el.chatTemp.addEventListener('input', () => {
  el.chatTempVal.textContent = Number(el.chatTemp.value).toFixed(1);
});
if (el.chatBackendPref) el.chatBackendPref.addEventListener('change', async () => {
  // Mark as explicitly edited: without this flag the health-check profile
  // kept overwriting the user's backend choice on every launch.
  el.chatBackendPref.dataset.touched = '1';
  try { await ML.saveSettings({ backendPreference: el.chatBackendPref.value }); } catch (_) {}
  // Switching away from the built-in engine must release the local llama-server
  // (and its VRAM). Otherwise a 4B model keeps ~4GB locked while the user
  // chats through Ollama / a cloud provider.
  const v = el.chatBackendPref.value || '';
  if (v.indexOf('provider:') === 0 || v === 'ollama' || v === 'lmstudio') {
    if (chatState.engineRunning) {
      try { await ML.engineStop(); } catch (_) {}
      chatState.engineRunning = false;
      if (el.chatStatus) el.chatStatus.textContent = '本地引擎已释放，当前走外部后端';
      refreshVram();
    }
  }
  await refreshEngineStatus();
});
// GPU acceleration should be ON by default: CPU-only inference of a 4B model
// is painfully slow. Remember an explicit user opt-out across restarts.
if (el.chatGpu) el.chatGpu.addEventListener('change', async () => {
  try { await ML.saveSettings({ gpuEnabled: el.chatGpu.checked }); } catch (_) {}
});
if (el.chatThinking) el.chatThinking.addEventListener('change', async () => {
  try { await ML.saveSettings({ thinkingEnabled: el.chatThinking.checked }); } catch (_) {}
});
(async () => {
  try {
    const s = await ML.loadSettings();
    if (s && s.backendPreference && el.chatBackendPref) el.chatBackendPref.value = s.backendPreference;
    if (el.chatGpu) {
      // undefined (fresh install) => default ON; only an explicit false disables it.
      el.chatGpu.checked = !(s && s.gpuEnabled === false);
    }
    if (el.chatThinking) {
      // Deep thinking OFF by default for instant first token; only an explicit
      // true enables it (users who want deeper reasoning can turn it on).
      el.chatThinking.checked = !!(s && s.thinkingEnabled === true);
    }
  } catch (_) {
    if (el.chatGpu) el.chatGpu.checked = true;
    if (el.chatThinking) el.chatThinking.checked = false;
  }
})();
const importBtn = document.getElementById('btn-import-gguf');
if (importBtn) importBtn.addEventListener('click', importGgufFiles);
const attachBtn = document.getElementById('btn-chat-attach');
if (attachBtn) attachBtn.addEventListener('click', attachContextFiles);

// ---- Vision: attach images for multimodal models (needs mmproj configured) ----
let pendingImages = [];
function renderPendingImages() {
  const bar = document.getElementById('chat-context-bar');
  if (!bar) return;
  // Only render our chips here; document chips are handled by renderContextBar.
  let chipBox = document.getElementById('chat-image-chips');
  if (!pendingImages.length) { if (chipBox) chipBox.remove(); return; }
  if (!chipBox) {
    chipBox = document.createElement('div');
    chipBox.id = 'chat-image-chips';
    chipBox.className = 'chat-image-chips';
    bar.parentElement.insertBefore(chipBox, bar.nextSibling);
  }
  chipBox.innerHTML = '';
  pendingImages.forEach((img, i) => {
    const chip = document.createElement('span');
    chip.className = 'chat-image-chip';
    const thumb = document.createElement('img');
    thumb.src = img.url;
    thumb.alt = img.name;
    chip.appendChild(thumb);
    const label = document.createElement('span');
    label.textContent = img.name;
    chip.appendChild(label);
    const x = document.createElement('button');
    x.textContent = '×';
    x.title = '移除图片';
    x.addEventListener('click', () => { pendingImages.splice(i, 1); renderPendingImages(); });
    chip.appendChild(x);
    chipBox.appendChild(chip);
  });
}
const imageBtn = document.getElementById('btn-chat-image');
if (imageBtn) imageBtn.addEventListener('click', async () => {
  if (!ML.pickChatImages) { showToast('当前版本不支持图片输入'); return; }
  try {
    const r = await ML.pickChatImages();
    if (r && r.canceled) return;
    if (r && r.ok && r.images && r.images.length) {
      pendingImages = pendingImages.concat(r.images).slice(0, 6);
      renderPendingImages();
      showToast('已附加 ' + r.images.length + ' 张图片（发送时随消息一起提交）');
      el.chatInput.focus();
    } else if (r && r.error) showToast('读取图片失败：' + r.error);
  } catch (e) { showToast('读取图片失败：' + e.message); }
});
const exportBtn = document.getElementById('btn-chat-export');
const exportMenu = document.getElementById('export-menu');
if (exportBtn) exportBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  if (exportMenu) exportMenu.classList.toggle('hidden');
});
if (exportMenu) {
  exportMenu.querySelectorAll('button[data-format]').forEach((b) => {
    b.addEventListener('click', (e) => {
      e.stopPropagation();
      exportMenu.classList.add('hidden');
      exportChat(b.getAttribute('data-format'));
    });
  });
  document.addEventListener('click', () => exportMenu.classList.add('hidden'));
}

initNotesUI();

// ---- Work panel collapse ----
const wpToggle = document.getElementById('wp-toggle');
const workPanel = document.getElementById('work-panel');
if (wpToggle && workPanel) {
  wpToggle.addEventListener('click', () => {
    const body = document.getElementById('wp-body');
    const collapsed = workPanel.classList.toggle('collapsed');
    wpToggle.textContent = collapsed ? '‹' : '›';
    if (body) body.classList.toggle('hidden', collapsed);
  });
}
const modeSel = document.getElementById('chat-mode');
if (modeSel) modeSel.addEventListener('change', () => { chatState.mode = modeSel.value; });

// Delegation keeps welcome-screen buttons alive after the DOM is re-rendered
// when switching or creating a session.
if (el.chatMessages) {
  el.chatMessages.addEventListener('click', (e) => {
    const hit = e.target.closest('[data-wc-action]');
    if (hit) applyWelcomePrompt(hit.getAttribute('data-wc-action'));
  });
}

document.getElementById('btn-chat-new').addEventListener('click', () => {
  if (chatState.streaming) { showToast(t('chat.busy')); return; }
  persistSessions();
  createSession();
  chatState.contextFiles = [];
  renderContextBar();
  renderChatSessions();
  renderHistoryMessages();
  renderWorkPanel();
  persistSessions(true);
});

// Drop files straight onto the composer — the fastest way to work with a document.
const composer = document.querySelector('.chat-composer');
if (composer) {
  composer.addEventListener('dragover', (e) => {
    e.preventDefault();
    composer.classList.add('drag-over');
  });
  composer.addEventListener('dragleave', (e) => {
    if (!composer.contains(e.relatedTarget)) composer.classList.remove('drag-over');
  });
  composer.addEventListener('drop', async (e) => {
    e.preventDefault();
    composer.classList.remove('drag-over');
    const paths = Array.from(e.dataTransfer.files || []).map((f) => f.path).filter((p) => !!p);
    if (paths.length) await ingestContextPaths(paths);
  });
}

// 模型详情面板关闭按钮
const mdClose = document.getElementById('md-close');
if (mdClose) mdClose.addEventListener('click', () => {
  el.modelDetail.classList.add('hidden');
  el.detailEmpty.classList.remove('hidden');
  state.hfSelected = null;
  renderHfResults();
});

// 下载任务面板折叠
const btnCollapseQueue = document.getElementById('btn-collapse-queue');
if (btnCollapseQueue) {
  btnCollapseQueue.addEventListener('click', () => {
    const pane = btnCollapseQueue.closest('.download-queue-pane');
    pane.classList.toggle('collapsed');
    btnCollapseQueue.textContent = pane.classList.contains('collapsed') ? '▴' : '▾';
  });
}

// ============================================================
// 工作工具箱 —— 文档 / 电脑 / 搜索 / 软件
// ============================================================
let toolsInited = false;

function goToTools(anchorId) {
  const nav = document.querySelector('.nav-item[data-view="tools"]');
  if (nav) nav.click();
  if (anchorId) {
    setTimeout(() => {
      const target = document.getElementById(anchorId);
      if (target && target.scrollIntoView) target.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }, 150);
  }
}

// ---- Custom skills: user-defined, persisted prompt tools ------------------
const SKILLS_KEY = 'modellodge.customSkills';
const SKILL_ICON = '<path d="M12 2l2.2 6.3L20 10l-5.8 2.7L12 19l-2.2-6.3L4 10l5.8-1.7L12 2z"/><path d="M19 16l.8 2.2L22 19l-2.2.8L19 22l-.8-2.2L16 19l2.2-.8L19 16z"/>';

function loadCustomSkills() {
  try {
    const raw = localStorage.getItem(SKILLS_KEY);
    const arr = raw ? JSON.parse(raw) : [];
    // Tolerate hand-edited / corrupted storage: drop null, primitives and
    // objects missing the fields renderCustomSkills reads, so one bad entry
    // cannot break the whole toolbox init.
    return Array.isArray(arr)
      ? arr.filter((x) => x && typeof x === 'object' && typeof x.prompt === 'string')
      : [];
  } catch (_) { return []; }
}

function saveCustomSkills(list) {
  try { localStorage.setItem(SKILLS_KEY, JSON.stringify(list)); } catch (_) { return false; }
  // Mirror to the main process so the API server exposes skill:* models.
  try {
    if (ML && ML.skillsSync) {
      ML.skillsSync(list.map((s) => ({ name: s.name, desc: s.desc, prompt: s.prompt }))).catch(() => {});
    }
  } catch (_) {}
  // Keep the developer-page skill API list fresh if it is open.
  if (typeof renderDevSkills === 'function') renderDevSkills();
  return true;
}

function renderCustomSkills() {
  const grid = document.getElementById('skill-grid');
  const emptyEl = document.getElementById('skill-empty');
  if (!grid) return;
  const skills = loadCustomSkills();
  grid.innerHTML = '';
  if (emptyEl) emptyEl.classList.toggle('hidden', skills.length > 0);
  skills.forEach((sk, i) => {
    const btn = document.createElement('button');
    btn.className = 'tool-example ai-tool skill-card';
    btn.setAttribute('data-skill-index', String(i));
    btn.setAttribute('data-chat-prompt', sk.prompt || '');
    btn.setAttribute('data-chat-web', String(sk.web ? 1 : 0));
    btn.setAttribute('data-mode', 'general');
    const badge = document.createElement('span');
    badge.className = 'skill-badge' + (sk.source ? ' skill-badge-imported' : '');
    badge.textContent = sk.source ? t('skill.importedBadge') : t('skill.builtin');
    if (sk.source) badge.title = sk.source;
    const icon = document.createElement('span');
    icon.className = 'ai-tool-icon';
    icon.innerHTML = '<svg viewBox="0 0 24 24">' + SKILL_ICON + '</svg>';
    const name = document.createElement('span');
    name.className = 'ai-tool-name';
    name.textContent = sk.name || t('skill.builtin');
    const desc = document.createElement('span');
    desc.className = 'ai-tool-desc';
    desc.textContent = sk.desc || '';
    const share = document.createElement('button');
    share.className = 'ai-tool-share';
    share.textContent = '↗';
    share.title = '分享这个技能（复制成可转发的文本）';
    share.setAttribute('data-skill-share', String(i));
    const del = document.createElement('button');
    del.className = 'ai-tool-del';
    del.textContent = '×';
    del.title = t('skill.delete');
    del.setAttribute('data-skill-del', String(i));
    btn.appendChild(badge); btn.appendChild(icon); btn.appendChild(name); btn.appendChild(desc); btn.appendChild(share); btn.appendChild(del);
    if (sk.web) {
      const tag = document.createElement('span');
      tag.className = 'ai-tool-tag';
      tag.textContent = '联网';
      btn.appendChild(tag);
    }
    grid.appendChild(btn);
  });
}

function bindCustomSkills() {
  const addBtn = document.getElementById('skill-add-btn');
  const form = document.getElementById('skill-form');
  const cancelBtn = document.getElementById('skill-cancel');
  const saveBtn = document.getElementById('skill-save');
  const grid = document.getElementById('skill-grid');
  const importBtn = document.getElementById('skill-import-btn');
  const exportBtn = document.getElementById('skill-export-btn');
  if (importBtn) importBtn.addEventListener('click', importSkillPack);
  if (exportBtn) exportBtn.addEventListener('click', exportSkillPack);
  if (addBtn && form) addBtn.addEventListener('click', () => {
    form.classList.toggle('hidden');
    if (!form.classList.contains('hidden')) {
      const n = document.getElementById('skill-name'); if (n) n.focus();
    }
  });
  if (cancelBtn && form) cancelBtn.addEventListener('click', () => form.classList.add('hidden'));
  if (saveBtn) saveBtn.addEventListener('click', () => {
    const name = (document.getElementById('skill-name')?.value || '').trim();
    const desc = (document.getElementById('skill-desc')?.value || '').trim();
    const prompt = (document.getElementById('skill-prompt')?.value || '').trim();
    const web = !!(document.getElementById('skill-web')?.checked);
    if (!name || !prompt) { showToast(t('skill.needFields')); return; }
    const list = loadCustomSkills();
    list.unshift({ name, desc, prompt, web, at: Date.now() });
    if (!saveCustomSkills(list)) { showToast(t('skill.save') + ': storage error'); return; }
    ['skill-name', 'skill-desc', 'skill-prompt'].forEach((id) => { const e = document.getElementById(id); if (e) e.value = ''; });
    const w = document.getElementById('skill-web'); if (w) w.checked = false;
    if (form) form.classList.add('hidden');
    renderCustomSkills();
    showToast(t('skill.saved'));
  });
  // Delegated: card click -> chat, delete button -> remove (not bubbling to card).
  if (grid) {
    grid.addEventListener('click', (e) => {
      const del = e.target.closest('[data-skill-del]');
      if (del) {
        e.stopPropagation();
        const idx = Number(del.getAttribute('data-skill-del'));
        const list = loadCustomSkills();
        if (Number.isInteger(idx) && idx >= 0 && idx < list.length) {
          list.splice(idx, 1); saveCustomSkills(list); renderCustomSkills(); showToast(t('skill.deleted'));
        }
        return;
      }
      const share = e.target.closest('[data-skill-share]');
      if (share) {
        e.stopPropagation();
        const idx = Number(share.getAttribute('data-skill-share'));
        const sk = loadCustomSkills()[idx];
        if (sk) shareSkill(sk);
        return;
      }
      const card = e.target.closest('[data-skill-index]');
      if (card) {
        goToChatWithPrompt(card.getAttribute('data-chat-prompt') || '',
          card.getAttribute('data-chat-web') === '1', 'general');
      }
    });
  }
}

// Share one skill as a copy-paste SKILL.md block. Anyone can paste this to an
// AI assistant ("import this skill") or drop it into a .md file — no account,
// no marketplace, no upload. Keeps ModelLodge's local-first promise.
async function shareSkill(sk) {
  const text = '---\nname: ' + String(sk.name || '未命名技能').replace(/\n/g, ' ') +
    '\ndescription: ' + String(sk.desc || '').replace(/\n/g, ' ') + '\n---\n\n' +
    String(sk.prompt || '').trim() + '\n';
  try {
    if (devCopy) await devCopy(text);
    else if (navigator.clipboard) await navigator.clipboard.writeText(text);
    showToast('技能已复制，发给别人即可导入');
  } catch (_) {
    window.prompt('复制下面的文本发给别人：', text);
  }
}

// ---- Skill store: curated one-click installs ------------------------------
let skillStoreCat = '';
function renderSkillStore() {
  const grid = document.getElementById('skill-store-grid');
  const filters = document.getElementById('skill-store-filters');
  const C = window.SkillCatalog;
  if (!C || !grid) return;
  const installed = loadCustomSkills();
  const installedNames = new Set(installed.map((s) => String(s.name || '').trim().toLowerCase()));
  // Filters
  if (filters) {
    filters.innerHTML = '';
    const cats = [''].concat(C.categories());
    for (const cat of cats) {
      const b = document.createElement('button');
      b.className = 'skill-store-filter' + (skillStoreCat === cat ? ' active' : '');
      b.textContent = cat || '全部';
      b.addEventListener('click', () => { skillStoreCat = cat; renderSkillStore(); });
      filters.appendChild(b);
    }
  }
  // Cards
  grid.innerHTML = '';
  for (const item of C.byCategory(skillStoreCat)) {
    const card = document.createElement('div');
    card.className = 'skill-store-card';
    const has = installedNames.has(String(item.name).toLowerCase());
    const head = document.createElement('div');
    head.className = 'skill-store-card-head';
    const name = document.createElement('strong');
    name.textContent = item.name;
    const cat = document.createElement('span');
    cat.className = 'skill-store-cat';
    cat.textContent = item.tag + (item.web ? ' · 联网' : '');
    head.appendChild(name); head.appendChild(cat);
    const desc = document.createElement('p');
    desc.textContent = item.desc;
    const btn = document.createElement('button');
    btn.className = has ? 'secondary-btn small-btn' : 'primary-btn small-btn';
    btn.textContent = has ? '✓ 已安装' : '+ 安装';
    btn.disabled = has;
    btn.addEventListener('click', () => {
      const list = loadCustomSkills();
      const made = C.toSkill(item);
      if (!list.some((s) => String(s.name || '').trim().toLowerCase() === made.name.toLowerCase())) {
        list.push(made);
        saveCustomSkills(list);
        renderCustomSkills();
        renderSkillStore();
        showToast('已安装「' + item.name + '」');
      }
    });
    card.appendChild(head); card.appendChild(desc); card.appendChild(btn);
    grid.appendChild(card);
  }
}

(function bindSkillStore() {
  const toggle = document.getElementById('skill-store-toggle');
  const body = document.getElementById('skill-store-body');
  const chevron = document.getElementById('skill-store-chevron');
  if (toggle && body) toggle.addEventListener('click', () => {
    body.classList.toggle('hidden');
    if (chevron) chevron.textContent = body.classList.contains('hidden') ? '▾' : '▴';
    if (!body.classList.contains('hidden')) renderSkillStore();
  });
})();

// ---- Skill packages: import / export -------------------------------------
function skillNameKey(skill) {
  return String((skill && skill.name) || '').trim().toLowerCase();
}

function cleanImportedSkill(raw) {
  if (!raw || typeof raw !== 'object' || typeof raw.prompt !== 'string' || !raw.prompt.trim()) return null;
  const name = String(raw.name || '').trim().slice(0, 40) || 'Imported skill';
  return {
    name,
    desc: String(raw.desc || '').trim().slice(0, 120),
    prompt: raw.prompt.trim().slice(0, 20000),
    web: raw.web === true,
    source: String(raw.source || '').slice(0, 160),
    at: Date.now(),
  };
}

async function importSkillPack() {
  if (!ML || !ML.skillImport) { showToast(t('skill.importFail') + ': unsupported app build'); return; }
  let res;
  try { res = await ML.skillImport(); }
  catch (e) { showToast(t('skill.importFail') + ': ' + (e.message || e)); return; }
  if (!res || res.canceled) return;
  if (!res.ok) { showToast(t('skill.importFail') + ': ' + (res.error || 'unknown error')); return; }
  const incoming = (res.skills || []).map(cleanImportedSkill).filter(Boolean);
  if (!incoming.length) { showToast(t('skill.importFail') + ': no valid skills'); return; }
  const list = loadCustomSkills();
  let added = 0; let updated = 0; let unchanged = 0;
  incoming.forEach((item) => {
    const idx = list.findIndex((old) => skillNameKey(old) === skillNameKey(item));
    if (idx < 0) { list.unshift(item); added++; return; }
    const old = list[idx];
    if (old.prompt === item.prompt && (old.desc || '') === item.desc && !!old.web === item.web) { unchanged++; return; }
    list[idx] = Object.assign({}, old, item, { at: Date.now() });
    updated++;
  });
  if (!saveCustomSkills(list)) { showToast(t('skill.save') + ': storage error'); return; }
  renderCustomSkills();
  const msg = added || updated || unchanged
    ? t('skill.imported').replace('{n}', String(added)).replace('{u}', String(updated)).replace('{s}', String(unchanged))
    : t('skill.importFail');
  showToast(msg);
}

async function exportSkillPack() {
  if (!ML || !ML.skillExport) { showToast(t('skill.exportFail') + ': unsupported app build'); return; }
  const skills = loadCustomSkills();
  if (!skills.length) { showToast(t('skill.exportEmpty')); return; }
  let res;
  try { res = await ML.skillExport(skills); }
  catch (e) { showToast(t('skill.exportFail') + ': ' + (e.message || e)); return; }
  if (!res || res.canceled) return;
  if (!res.ok) { showToast(t('skill.exportFail') + ': ' + (res.error || 'unknown error')); return; }
  showToast(t('skill.exported').replace('{n}', String(res.count || skills.length)));
}

async function initToolsView() {
  if (!toolsInited) {
    toolsInited = true;
    renderAiToolbox(); // cards must exist before bindToolsEvents wires .tool-example
    bindToolsEvents();
    renderOfficePack();
    bindOfficePack();
    renderCustomSkills();
    bindCustomSkills();
  }
  await renderSoftwareGrid(document.getElementById('software-search')?.value || '');
}

function bindToolsEvents() {
  const search = document.getElementById('software-search');
  if (search) search.addEventListener('input', () => renderSoftwareGrid(search.value));

  const pick = document.getElementById('tool-pick-doc');
  if (pick) pick.addEventListener('click', attachContextFiles);

  const drop = document.getElementById('doc-drop');
  if (drop) {
    drop.addEventListener('dragover', (e) => { e.preventDefault(); drop.classList.add('drag-over'); });
    drop.addEventListener('dragleave', () => drop.classList.remove('drag-over'));
    drop.addEventListener('drop', async (e) => {
      e.preventDefault();
      drop.classList.remove('drag-over');
      const paths = Array.from(e.dataTransfer.files || []).map((f) => f.path).filter((p) => !!p);
      if (paths.length) await previewDocuments(paths);
    });
  }

  // Example prompts drop the user straight into the chat with the right tool
  // enabled. Search and computer control are no longer standalone buttons.
  document.querySelectorAll('.tool-example').forEach((btn) => {
    btn.addEventListener('click', () => {
      goToChatWithPrompt(btn.getAttribute('data-chat-prompt') || '',
        btn.getAttribute('data-chat-web') === '1',
        btn.getAttribute('data-mode'));
    });
  });

  if (ML.onSoftwareDownloadDone) {
    ML.onSoftwareDownloadDone((data) => {
      showToast(data && data.ok
        ? data.name + ' 下载完成：' + data.path
        : (data ? data.name + ' 下载失败：' + (data.error || '') : '下载失败'));
    });
  }
}

async function renderSoftwareGrid(query) {
  const grid = document.getElementById('software-grid');
  if (!grid || !ML.softwareList) return;
  const r = await ML.softwareList(query || '');
  const items = (r && r.items) || [];
  grid.innerHTML = '';
  if (!items.length) {
    const empty = document.createElement('div');
    empty.className = 'software-empty';
    empty.textContent = '没有匹配的软件';
    grid.appendChild(empty);
    return;
  }
  items.forEach((s) => {
    const card = document.createElement('div');
    card.className = 'software-card';

    const head = document.createElement('div');
    head.className = 'software-card-head';
    const name = document.createElement('strong');
    name.textContent = s.name;
    const cat = document.createElement('span');
    cat.className = 'software-cat';
    cat.textContent = s.category;
    head.appendChild(name);
    head.appendChild(cat);

    const desc = document.createElement('p');
    desc.textContent = s.desc;

    const actions = document.createElement('div');
    actions.className = 'software-actions';
    const dl = document.createElement('button');
    dl.className = 'software-dl';
    dl.textContent = '下载';
    dl.addEventListener('click', async () => {
      const res = await ML.assistantAction('download_software', s.id);
      if (res && res.ok) {
        dl.textContent = '已加入下载';
        showToast(res.message);
      } else {
        showToast(t('chat.error') + ((res && res.error) || t('chat.unknown')));
      }
    });
    const site = document.createElement('button');
    site.className = 'software-site';
    site.textContent = '官网';
    site.addEventListener('click', () => ML.openExternal(s.site));
    actions.appendChild(dl);
    actions.appendChild(site);

    card.appendChild(head);
    card.appendChild(desc);
    card.appendChild(actions);
    grid.appendChild(card);
  });
}

async function previewDocuments(paths) {
  const r = await ML.readContextFiles(paths);
  if (!r || !r.ok) return;
  const box = document.getElementById('doc-preview');
  if (!box) return;
  box.innerHTML = '';
  box.classList.remove('hidden');
  let added = 0;
  r.files.forEach((f) => {
    if (f.error) { showToast(f.name + '：' + f.error); return; }
    chatState.contextFiles = chatState.contextFiles.filter((x) => x.path !== f.path);
    chatState.contextFiles.push(f);
    added++;
    const card = document.createElement('div');
    card.className = 'doc-preview-card';
    const head = document.createElement('div');
    head.className = 'doc-preview-head';
    head.textContent = f.name + ' · ' + String(f.type || 'txt').toUpperCase() + ' · ' + f.content.length + ' 字' + (f.truncated ? '（已截断）' : '');
    const pre = document.createElement('pre');
    pre.textContent = f.content.slice(0, 1200) + (f.content.length > 1200 ? '\n…（剩余内容已加入对话上下文）' : '');
    card.appendChild(head);
    card.appendChild(pre);
    box.appendChild(card);
  });
  renderContextBar();
  if (added) showToast(t('chat.filesAdded') + added);
}

async function runToolSearch() {
  const input = document.getElementById('tool-search-input');
  const box = document.getElementById('tool-search-results');
  const q = (input && input.value || '').trim();
  if (!q || !box) return;
  box.textContent = t('chat.searching') || '正在搜索...';
  try {
    const r = await ML.webSearch(q);
    box.innerHTML = '';
    if (!r || !r.ok || !r.results || !r.results.length) {
      box.textContent = t('chat.searchFail') || '没有找到结果';
      return;
    }
    r.results.forEach((s, i) => {
      const row = document.createElement('div');
      row.className = 'tool-result';
      const title = document.createElement('a');
      title.className = 'tool-result-title';
      title.textContent = '[' + (i + 1) + '] ' + (s.title || s.url);
      title.setAttribute('href', '#');
      title.addEventListener('click', (e) => { e.preventDefault(); ML.openExternal(s.url); });
      const snip = document.createElement('p');
      snip.textContent = s.snippet || s.url;
      row.appendChild(title);
      row.appendChild(snip);
      box.appendChild(row);
    });
  } catch (e) {
    box.textContent = t('chat.error') + e.message;
  }
}

// ===== Product layer: update notice / feedback / opt-in telemetry / onboarding =====
(function initProductLayer() {
  // --- Update notice (non-intrusive push: chip + dismissible banner) -------
  // 2026-12-18: the old notice was a 2.2s toast buried in collapsed settings,
  // so users never saw it and it re-appeared on every launch. Now a persistent
  // (but small) corner chip + a thin banner with "view / later / skip version".
  // Nothing here downloads, installs, blocks the UI or forces a decision.
  const UPDATE_SKIP_KEY = 'ml.update.skipVersion';
  const updateStatus = document.getElementById('update-status');
  const updUnskip = document.getElementById('update-unskip-btn');
  let updateChip = null;
  let updateBanner = null;
  let lastUpdate = null;
  let updateDismissedThisRun = false;
  let updateDismissedFor = '';  // "later"/"close" only silences THIS version

  function skippedVersion() {
    try { return localStorage.getItem(UPDATE_SKIP_KEY) || ''; } catch (_) { return ''; }
  }
  function setSkippedVersion(v) {
    try { v ? localStorage.setItem(UPDATE_SKIP_KEY, v) : localStorage.removeItem(UPDATE_SKIP_KEY); } catch (_) {}
  }
  function isSkipped(r) {
    const s = skippedVersion();
    return !!(s && r && r.latest && s === r.latest);
  }

  function mountUpdateUI() {
    if (updateChip) return;
    const main = document.querySelector('#chat-view .chat-main');
    if (!main) return;
    // ui-overlay.js loads AFTER app.js, so .ui-top-tools may already exist by
    // the time this deferred mount runs. Fall back to our own equivalent.
    let tools = main.querySelector('.ui-top-tools');
    if (!tools) {
      tools = document.createElement('div');
      tools.className = 'ui-top-tools ui-update-tools';
      main.appendChild(tools);
    }
    updateChip = document.createElement('button');
    updateChip.type = 'button';
    updateChip.id = 'ui-update-chip';
    updateChip.className = 'ui-top-btn ui-update-chip hidden';
    updateChip.title = '有新版本可用（只提示，不强制更新）';
    updateChip.innerHTML = '<span class="ui-update-dot"></span>更新';
    tools.appendChild(updateChip);
    updateChip.addEventListener('click', () => {
      if (updateBanner) updateBanner.classList.remove('hidden');
    });

    updateBanner = document.createElement('div');
    updateBanner.id = 'update-banner';
    updateBanner.className = 'update-banner hidden';
    main.appendChild(updateBanner);
    updateBanner.addEventListener('click', (e) => {
      const act = e.target && e.target.closest && e.target.closest('[data-upd-act]');
      if (!act) return;
      const a = act.getAttribute('data-upd-act');
      if (a === 'open') { ML.updateOpenPage(); return; }
      if (a === 'later') {
        updateDismissedThisRun = true;
        updateDismissedFor = lastUpdate && lastUpdate.latest ? lastUpdate.latest : '';
        updateBanner.classList.add('hidden');
        return;
      }
      if (a === 'skip' || a === 'close') {
        if (a === 'skip' && lastUpdate && lastUpdate.latest) setSkippedVersion(lastUpdate.latest);
        updateDismissedThisRun = true;
        updateDismissedFor = lastUpdate && lastUpdate.latest ? lastUpdate.latest : '';
        updateBanner.classList.add('hidden');
        syncUnskip();
      }
    });
    renderBanner(lastUpdate);
  }

  function shouldShowUpdate(r) {
    if (!r || !r.hasUpdate || isSkipped(r)) return false;
    // "Later"/"close" silences only the version the user actually dismissed;
    // a genuinely newer release must still be able to show up.
    if (updateDismissedThisRun && r.latest === updateDismissedFor) return false;
    return true;
  }

  function renderBanner(r) {
    if (!updateBanner) return;
    if (!shouldShowUpdate(r)) {
      updateBanner.classList.add('hidden');
      if (updateChip) updateChip.classList.add('hidden');
      return;
    }
    const cur = esc(String(r.current || ''));
    const ver = esc(String(r.latest || ''));
    updateBanner.innerHTML =
      '<span class="update-banner-dot"></span>' +
      '<span class="update-banner-text">发现新版本 <b>v' + ver + '</b>（当前 v' + cur + '）· 只提示，不自动下载</span>' +
      '<button class="update-banner-btn primary" type="button" data-upd-act="open">查看更新</button>' +
      '<button class="update-banner-btn" type="button" data-upd-act="later">稍后再说</button>' +
      '<button class="update-banner-btn" type="button" data-upd-act="skip">忽略此版本</button>' +
      '<button class="update-banner-x" type="button" data-upd-act="close" title="关闭">×</button>';
    updateBanner.classList.remove('hidden');
    if (updateChip) updateChip.classList.remove('hidden');
  }

  function syncUnskip() {
    if (!updUnskip) return;
    const s = skippedVersion();
    updUnskip.classList.toggle('hidden', !s);
    if (s) updUnskip.textContent = '取消忽略 v' + s;
  }

  function renderUpdate(r) {
    lastUpdate = r || null;
    if (updateStatus) {
      if (!r || r.error && !r.current) updateStatus.textContent = '暂时无法检查更新（离线？），稍后再试即可。';
      else if (r.hasUpdate) updateStatus.innerHTML = '发现新版本 <b>v' + esc(r.latest || '') + '</b>（当前 v' + esc(r.current || '') + '）。只提示不强制，可点下方按钮查看。' + (isSkipped(r) ? ' 已忽略此版本的推送。' : '');
      else updateStatus.textContent = '当前已是最新版本 v' + esc(r.current || '') + '。';
    }
    syncUnskip();
    renderBanner(r);
  }

  async function checkUpdate(force) {
    if (updateStatus) updateStatus.textContent = '检查中...';
    try {
      // A manual check is the user's own action: clear this-run dismissal so
      // the result is always visible in the status line (banner still honours
      // an explicit "skip this version").
      if (force) { updateDismissedThisRun = false; updateDismissedFor = ''; }
      renderUpdate(await ML.updateCheck(force));
    }
    catch (e) { if (updateStatus) updateStatus.textContent = '检查失败：' + e.message; }
  }
  const updBtn = document.getElementById('update-check-btn');
  if (updBtn) updBtn.addEventListener('click', () => checkUpdate(true));
  const updOpen = document.getElementById('update-open-btn');
  if (updOpen) updOpen.addEventListener('click', () => ML.updateOpenPage());
  if (updUnskip) updUnskip.addEventListener('click', () => {
    setSkippedVersion('');
    updateDismissedThisRun = false;
    updateDismissedFor = '';
    syncUnskip();
    renderBanner(lastUpdate);
    if (updateStatus) checkUpdate(false);
  });
  if (ML.onUpdateAvailable) ML.onUpdateAvailable((r) => renderUpdate(r));
  // Defer until ui-overlay.js has built .ui-top-tools.
  setTimeout(mountUpdateUI, 0);
  syncUnskip();
  if (updateStatus) checkUpdate(false);

  // --- Feedback ----------------------------------------------------------
  const issueBtn = document.getElementById('feedback-issue-btn');
  if (issueBtn) issueBtn.addEventListener('click', () => ML.openExternal('https://github.com/i713650HX/modellodge/issues/new/choose'));
  const guideBtn = document.getElementById('feedback-guide-btn');
  if (guideBtn) guideBtn.addEventListener('click', () => { if (typeof openGuide === 'function') openGuide(); });
  const diagBtn = document.getElementById('feedback-diagnostics-btn');
  if (diagBtn) diagBtn.addEventListener('click', () => { if (btnDiagnostics) btnDiagnostics.click(); });

  // --- Opt-in telemetry --------------------------------------------------
  const telStatus = document.getElementById('telemetry-status');
  const telEnabled = document.getElementById('telemetry-enabled');
  async function refreshTelemetry() {
    try {
      const s = await ML.telemetryStatus();
      if (telEnabled) telEnabled.checked = !!s.enabled;
      if (telStatus) {
        const counts = Object.keys(s.counters || {}).length
          ? Object.entries(s.counters).map(([k, v]) => k + ': ' + v).join('  ')
          : '暂无记录';
        telStatus.textContent = (s.enabled ? '已开启' : '已关闭（默认）') + ' · ' + counts;
      }
    } catch (e) { if (telStatus) telStatus.textContent = '读取失败：' + e.message; }
  }
  const telSave = document.getElementById('telemetry-save-btn');
  if (telSave) telSave.addEventListener('click', async () => {
    try { await ML.telemetryConfigure({ enabled: !!(telEnabled && telEnabled.checked) }); showToast('遥测开关已保存'); }
    catch (e) { showToast('保存失败：' + e.message); }
    refreshTelemetry();
  });
  const telExport = document.getElementById('telemetry-export-btn');
  if (telExport) telExport.addEventListener('click', async () => {
    try {
      const r = await ML.telemetryExport();
      showToast(r.ok ? ('统计已保存到桌面：' + r.path) : ('失败：' + r.error));
    } catch (e) { showToast('失败：' + e.message); }
  });
  const telClear = document.getElementById('telemetry-clear-btn');
  if (telClear) telClear.addEventListener('click', async () => {
    if (!window.confirm('清空本机所有匿名失败计数？此操作不可撤销。')) return;
    await ML.telemetryClear(); refreshTelemetry(); showToast('计数已清空');
  });
  refreshTelemetry();

  // --- First-run onboarding (three steps) -------------------------------
  const onboardModal = document.getElementById('onboarding-modal');
  if (!onboardModal) return;
  let onboardStep = 1;
  function gotoStep(n) {
    onboardStep = n;
    for (let i = 1; i <= 3; i++) {
      const el = document.getElementById('onboarding-step-' + i);
      if (el) el.classList.toggle('hidden', i !== n);
      const dot = onboardModal.querySelector('.onboarding-dot[data-step="' + i + '"]');
      if (dot) dot.classList.toggle('active', i === n);
    }
    const prev = document.getElementById('onboarding-prev');
    const next = document.getElementById('onboarding-next');
    const done = document.getElementById('onboarding-done');
    if (prev) prev.classList.toggle('hidden', n === 1);
    if (next) next.classList.toggle('hidden', n === 3);
    if (done) done.classList.toggle('hidden', n !== 3);
    if (n === 2) loadOnboardingCurated();
  }
  async function finishOnboarding() {
    try {
      const settings = await ML.loadSettings();
      settings.onboardingDone = true;
      await ML.saveSettings(settings);
    } catch (_) {}
    onboardModal.classList.add('hidden');
  }
  async function loadOnboardingCurated() {
    const box = document.getElementById('onboarding-curated');
    if (!box) return;
    try {
      const r = await ML.curatedModels('小显存', 6);
      if (!r || !r.ok || !r.models || !r.models.length) { box.textContent = '暂无推荐，可到下载页搜索。'; return; }
      box.innerHTML = '';
      r.models.slice(0, 3).forEach((m) => {
        const btn = document.createElement('button');
        btn.className = 'secondary-btn small-btn curated-chip';
        btn.textContent = (m.label || m.id || '').slice(0, 40);
        btn.title = '点击查看详情并下载';
        btn.addEventListener('click', () => {
          finishOnboarding();
          const dv = document.querySelector('.nav-item[data-view="download"]');
          if (dv) dv.click();
          const repo = (m.hf && m.hf.repo) || (m.ms && m.ms.repo) || m.repo || '';
          if (!repo || typeof openModelDetail !== 'function') return;
          try { if (el.hfSearchInput) el.hfSearchInput.value = (m.name || '').split(' ')[0]; } catch (_) {}
          openModelDetail({ id: repo, name: repo.split('/').pop(), author: repo.split('/')[0], source: 'mirror' });
          showToast('推荐：' + m.name + '（进入后选 ' + m.quant + '）');
        });
        box.appendChild(btn);
      });
    } catch (e) { box.textContent = '加载失败：' + e.message; }
  }
  const obNext = document.getElementById('onboarding-next');
  if (obNext) obNext.addEventListener('click', () => gotoStep(Math.min(3, onboardStep + 1)));
  const obPrev = document.getElementById('onboarding-prev');
  if (obPrev) obPrev.addEventListener('click', () => gotoStep(Math.max(1, onboardStep - 1)));
  const obDone = document.getElementById('onboarding-done');
  if (obDone) obDone.addEventListener('click', finishOnboarding);
  const obSkip = document.getElementById('onboarding-skip');
  if (obSkip) {
    // 2026-12-18: hide the modal on pointerdown too — the first click on × was
    // reportedly a no-op (focus/animation race). pointerdown closes instantly;
    // finishOnboarding still persists the setting in the background.
    obSkip.addEventListener('pointerdown', () => onboardModal.classList.add('hidden'));
    obSkip.addEventListener('click', finishOnboarding);
  }
  // Clicking the backdrop also skips onboarding — one click always dismisses.
  onboardModal.addEventListener('click', (e) => {
    if (e.target === onboardModal) finishOnboarding();
  });
  const obAddFolder = document.getElementById('onboarding-add-folder');
  if (obAddFolder) obAddFolder.addEventListener('click', async () => {
    if (typeof addFolder === 'function') await addFolder();
    // Refresh immediately so the model list is ready when they hit "next" —
    // making the user hunt for a separate refresh button was a dead end.
    let count = null;
    try {
      if (typeof refreshModels === 'function') await refreshModels();
      count = (state && state.models && state.models.length) || 0;
    } catch (_) {}
    const res = document.getElementById('onboarding-folder-result');
    if (res) {
      res.textContent = count == null
        ? '文件夹已添加。'
        : (count > 0
          ? ('文件夹已添加，扫描到 ' + count + ' 个模型。')
          : '文件夹已添加，暂未扫描到模型文件（可稍后把 .gguf 放进该目录再刷新）。');
    }
  });
  const obGoDl = document.getElementById('onboarding-go-download');
  if (obGoDl) obGoDl.addEventListener('click', () => {
    finishOnboarding();
    const dv = document.querySelector('.nav-item[data-view="download"]');
    if (dv) dv.click();
  });
  const obCudaDl = document.getElementById('onboarding-cuda-download');
  if (obCudaDl) obCudaDl.addEventListener('click', async () => {
    const res = document.getElementById('onboarding-cuda-result');
    if (res) res.textContent = '已开始下载，完成后到 设置 → CUDA 组件 点「导入组件包」。';
    try { await ML.cudaPackDownload(); } catch (e) { if (res) res.textContent = '失败：' + e.message; }
  });
  const obCudaSet = document.getElementById('onboarding-cuda-settings');
  if (obCudaSet) obCudaSet.addEventListener('click', () => { finishOnboarding(); if (typeof openSettings === 'function') openSettings(); });

  // Show only on first run.
  ML.loadSettings().then((s) => {
    if (!s || !s.onboardingDone) { onboardModal.classList.remove('hidden'); gotoStep(1); }
  }).catch(() => { onboardModal.classList.remove('hidden'); gotoStep(1); });
})();

// ===== Crash reports: local records + user-consented send =====
(async function initCrashReports() {
  const box = document.getElementById('crash-status');
  async function refreshCrash() {
    try {
      const r = await ML.crashList();
      const list = (r && r.reports) || [];
      if (box) {
        if (!list.length) {
          box.textContent = '没有崩溃记录。';
        } else {
          const last = list[0];
          box.textContent = '本地有 ' + list.length + ' 条崩溃记录（最近：' +
            (last.type || 'error') + ' · ' + String(last.time || '').slice(0, 10) + '）。' +
            '发送前可在 Issue 草稿里检查全部内容。';
        }
      }
    } catch (e) { if (box) box.textContent = '读取失败：' + e.message; }
  }
  const sendBtn = document.getElementById('crash-send-btn');
  if (sendBtn) sendBtn.addEventListener('click', async () => {
    if (!window.confirm('将打开一个预填好的 GitHub Issue（内容已脱敏，不含对话/路径/模型名）。请你在浏览器里检查后自己点提交——不会自动发送。继续？')) return;
    try {
      const r = await ML.crashOpenIssue(null);
      if (r && r.ok) showToast('已在浏览器打开 Issue 草稿，请检查后提交');
      else showToast('打开失败：' + (r && r.error || '未知错误'));
    } catch (e) { showToast('失败：' + e.message); }
  });
  const clearBtn = document.getElementById('crash-clear-btn');
  if (clearBtn) clearBtn.addEventListener('click', async () => {
    if (!window.confirm('清空本机所有崩溃记录？未发送的报告也会一并删除。继续？')) return;
    await ML.crashClear(); refreshCrash(); showToast('崩溃记录已清空');
  });
  refreshCrash();

  // Auto-open toggle (default on): opening a pre-filled draft is NOT an upload.
  const autoOpen = document.getElementById('crash-auto-open');
  if (autoOpen) {
    try {
      const s = await ML.loadSettings();
      autoOpen.checked = s.autoCrashIssue !== false;
    } catch (_) {}
    autoOpen.addEventListener('change', async () => {
      try {
        const s = await ML.loadSettings();
        s.autoCrashIssue = autoOpen.checked;
        await ML.saveSettings(s);
        showToast(autoOpen.checked ? '已开启：崩溃后自动打开 Issue 草稿' : '已关闭：崩溃后仅提示，不自动打开');
      } catch (_) {}
    });
  }

  // A pre-filled draft was opened for a previous crash — the app uploaded
  // nothing; the user still has to press Submit in the browser.
  if (ML.onCrashDraftOpened) {
    ML.onCrashDraftOpened((info) => {
      showToast('已在浏览器打开崩溃报告草稿（' + ((info && info.count) || 1) + ' 条），请检查后自行提交');
      refreshCrash();
    });
  }
  // If auto-open is off (or it failed), offer — never force — to send.
  if (ML.onCrashFound) {
    ML.onCrashFound(() => {
      showToast('上次运行异常退出，已在本地生成崩溃报告（设置 → 崩溃报告 可查看/发送）');
      refreshCrash();
    });
  }
})();

// ===== In-app feedback window (POLISH v11) ================================
// Compose locally → sanitize in main → preview → user opens a pre-filled
// GitHub Issue draft. The app never posts anything on the user's behalf.
(function initFeedbackWindow() {
  const modal = document.getElementById('feedback-modal');
  if (!modal) return;
  const elTitle = document.getElementById('fb-title');
  const elDetail = document.getElementById('fb-detail');
  const elSteps = document.getElementById('fb-steps');
  const elEnv = document.getElementById('fb-env');
  const elCrash = document.getElementById('fb-crash');
  const elPreview = document.getElementById('fb-preview');
  const elStatus = document.getElementById('fb-status');
  const submitBtn = document.getElementById('fb-submit-btn');
  const tr = (key) => (typeof t === 'function' ? t(key) : key);
  let fbType = 'bug';
  let previewSeq = 0;
  let previewTimer = null;

  function currentPayload() {
    return {
      type: fbType,
      title: elTitle ? elTitle.value : '',
      detail: elDetail ? elDetail.value : '',
      steps: elSteps ? elSteps.value : '',
      includeEnv: !!(elEnv && elEnv.checked),
      includeCrashes: !!(elCrash && elCrash.checked),
    };
  }
  function setStatus(msg) { if (elStatus) elStatus.textContent = msg || ''; }
  function showIssue(issue) {
    if (elPreview) elPreview.textContent = (issue && issue.body) || tr('fb.emptyPreview');
  }
  async function refreshPreview() {
    const seq = ++previewSeq;
    try {
      const r = await ML.feedbackPreview(currentPayload());
      if (seq !== previewSeq || modal.classList.contains('hidden')) return;
      if (r && r.ok) { showIssue(r); setStatus(''); }
      else setStatus('预览失败：' + ((r && r.error) || '未知错误'));
    } catch (e) {
      if (seq === previewSeq) setStatus('预览失败：' + e.message);
    }
  }
  function schedulePreview() {
    clearTimeout(previewTimer);
    previewTimer = setTimeout(refreshPreview, 280);
  }
  function closeFeedback() { modal.classList.add('hidden'); }

  window.openFeedback = async function openFeedback() {
    modal.classList.remove('hidden');
    setStatus('');
    showIssue(null);
    if (elTitle) setTimeout(() => elTitle.focus(), 30);
    await refreshPreview();
  };

  const typeWrap = document.getElementById('fb-types');
  if (typeWrap) typeWrap.addEventListener('click', (e) => {
    const btn = e.target && e.target.closest && e.target.closest('.fb-type');
    if (!btn || !typeWrap.contains(btn)) return;
    fbType = btn.dataset.type || 'other';
    typeWrap.querySelectorAll('.fb-type').forEach((b) => b.classList.toggle('active', b === btn));
    schedulePreview();
  });
  [elTitle, elDetail, elSteps, elEnv, elCrash].forEach((el) => {
    if (el) el.addEventListener('input', schedulePreview);
    if (el) el.addEventListener('change', schedulePreview);
  });
  const refreshBtn = document.getElementById('fb-refresh');
  if (refreshBtn) refreshBtn.addEventListener('click', refreshPreview);
  const closeBtn = document.getElementById('feedback-close');
  if (closeBtn) closeBtn.addEventListener('click', closeFeedback);
  const cancelBtn = document.getElementById('fb-cancel-btn');
  if (cancelBtn) cancelBtn.addEventListener('click', closeFeedback);
  modal.addEventListener('click', (e) => { if (e.target === modal) closeFeedback(); });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !modal.classList.contains('hidden')) closeFeedback();
  });

  [document.getElementById('rail-feedback'), document.getElementById('feedback-open-btn')]
    .forEach((btn) => { if (btn) btn.addEventListener('click', () => window.openFeedback()); });

  const copyBtn = document.getElementById('fb-copy-btn');
  if (copyBtn) copyBtn.addEventListener('click', async () => {
    try {
      const r = await ML.feedbackPreview(currentPayload());
      if (!r || !r.ok) throw new Error((r && r.error) || '未知错误');
      await ML.copyText(r.body);
      showToast(tr('fb.copied'));
    } catch (e) { showToast('复制失败：' + e.message); }
  });
  const diagBtn = document.getElementById('fb-diag-btn');
  if (diagBtn) diagBtn.addEventListener('click', async () => {
    try {
      const r = await ML.exportDiagnostics();
      showToast(r && r.ok ? ('诊断包已保存到桌面：' + r.path) : ('失败：' + ((r && r.error) || '未知错误')));
    } catch (e) { showToast('失败：' + e.message); }
  });
  if (submitBtn) submitBtn.addEventListener('click', async () => {
    const payload = currentPayload();
    if (!String(payload.title || '').trim()) {
      showToast(tr('fb.needTitle'));
      if (elTitle) elTitle.focus();
      return;
    }
    submitBtn.disabled = true;
    try {
      const r = await ML.feedbackOpenIssue(payload);
      if (r && r.ok) { showToast(tr('fb.submitted')); closeFeedback(); }
      else showToast('打开失败：' + ((r && r.error) || '未知错误'));
    } catch (e) { showToast('失败：' + e.message); }
    finally { submitBtn.disabled = false; }
  });
})();

// ---- Local model disk inventory (POLISH v12) ----
(function initDiskInventory() {
  const modal = document.getElementById('inventory-modal');
  if (!modal) return;
  const summaryEl = document.getElementById('inv-summary');
  const groupsEl = document.getElementById('inv-groups');
  const dupEl = document.getElementById('inv-duplicates');
  const listEl = document.getElementById('inv-list');
  const refreshBtn = document.getElementById('inv-refresh');
  const linksEl = document.getElementById('inv-links');
  const linkManageBtn = document.getElementById('inv-link-manage');
  let lastResult = null;

  const ADVICE_TEXT = {
    fits: { label: '显存宽松', cls: 'ok' },
    tight: { label: '显存吃紧', cls: 'warn' },
    tooBig: { label: '超出显存', cls: 'bad' },
    unknown: { label: '未检测显卡', cls: 'muted' },
  };

  function closeInventory() { modal.classList.add('hidden'); }
  function openInventory() {
    modal.classList.remove('hidden');
    renderInventory();
    renderLinks();
  }

  // ---- Shared links (one file, many runners) ----
  async function renderLinks() {
    if (!linksEl) return;
    let r;
    try { r = await ML.modelLinkList(); } catch (e) { r = { ok: false }; }
    const links = (r && r.links) || [];
    if (!links.length) {
      linksEl.innerHTML = '<div class="inv-link-empty">还没有共用链接。点模型行右侧的「共用」把它链接到 Ollama / LM Studio 等运行器目录。</div>';
      return;
    }
    linksEl.innerHTML = links.map((l, i) =>
      '<div class="inv-link-row">' +
        '<code title="' + esc(l.src) + '">' + esc(pathBasename(l.src)) + '</code>' +
        '<span class="inv-link-arrow">→</span>' +
        '<code title="' + esc(l.linkPath) + '">' + esc(l.linkPath) + '</code>' +
        '<span class="inv-link-tag">' + esc(l.method || '') + (l.exists ? '' : ' · 失效') + '</span>' +
        '<button class="inv-link-undo" data-idx="' + i + '" title="撤销链接（不删除源模型）">撤销</button>' +
      '</div>').join('');
    linksEl.querySelectorAll('.inv-link-undo').forEach((b) => {
      b.addEventListener('click', () => undoLink(links[Number(b.getAttribute('data-idx'))].linkPath));
    });
  }
  function pathBasename(p) {
    return String(p || '').split(/[\\/]/).filter(Boolean).pop() || String(p || '');
  }
  async function undoLink(linkPath) {
    if (!window.confirm('撤销这条共用链接？\n\n' + linkPath + '\n\n源模型文件不会被删除。')) return;
    try {
      const r = await ML.modelLinkUndo(linkPath);
      if (r && r.ok) { showToast('已撤销链接，源模型保留'); renderLinks(); }
      else showToast('撤销失败：' + ((r && r.error) || '未知错误'));
    } catch (e) { showToast('失败：' + e.message); }
  }
  async function shareModel(idx) {
    const f = lastResult && lastResult.files && lastResult.files[idx];
    if (!f) return;
    let destDir = null;
    // Offer detected runner directories first, then a custom folder picker.
    let dirs = [];
    try { const rr = await ML.modelLinkRunners(); dirs = (rr && rr.dirs) || []; } catch (_) {}
    const choices = dirs.map((d) => d.runner + ': ' + d.dir);
    const picked = window.prompt(
      '把这份模型链接到哪个运行器目录？\n\n' +
      (choices.length ? '检测到：\n' + choices.map((c, i) => (i + 1) + '. ' + c).join('\n') + '\n\n' : '') +
      '输入上面的序号，或直接粘贴一个目标目录路径（也可以留空后自己选择文件夹）：',
      choices.length ? '1' : ''
    );
    if (picked === null) return;
    const n = Number(picked.trim());
    if (choices.length && Number.isInteger(n) && n >= 1 && n <= choices.length) {
      destDir = dirs[n - 1].dir;
    } else if (picked.trim()) {
      destDir = picked.trim();
    } else {
      destDir = await ML.modelLinkPickDir();
    }
    if (!destDir) return;
    try {
      const r = await ML.modelLinkCreate(f.path, destDir);
      if (r && r.ok) {
        showToast((r.already ? '链接已存在：' : (r.method === 'hardlink' ? '硬链接已创建（不额外占盘）：' : '符号链接已创建：')) + pathBasename(r.linkPath));
        renderLinks();
      } else showToast('共用失败：' + ((r && r.error) || '未知错误'));
    } catch (e) { showToast('失败：' + e.message); }
  }

  async function renderInventory() {
    if (!summaryEl) return;
    summaryEl.textContent = '扫描中...';
    if (groupsEl) groupsEl.innerHTML = '';
    if (dupEl) dupEl.innerHTML = '';
    if (listEl) listEl.innerHTML = '';
    const candidates = (state.models || []).map((m) => ({
      path: m.path, meta: m.meta, type: m.type, origin: m.origin,
    }));
    let r;
    try { r = await ML.inventoryBuild(candidates, state.gpus || []); }
    catch (e) { r = { ok: false, error: e.message }; }
    if (!r || !r.ok) {
      summaryEl.textContent = '扫描失败：' + ((r && r.error) || '未知错误');
      return;
    }
    lastResult = r;
    const t = r.totals || {};
    summaryEl.innerHTML = [
      '<span>共 <b>' + (t.count || 0) + '</b> 个模型文件</span>',
      '<span>占用 <b>' + formatSize(t.bytes) + '</b></span>',
      '<span>疑似重复可省 <b>' + formatSize(t.duplicateBytes) + '</b></span>',
      t.vramBytes ? '<span>最大显存 ' + formatSize(t.vramBytes) + '</span>' : '',
    ].filter(Boolean).join('<span class="inv-sep">·</span>');

    if (groupsEl) {
      groupsEl.innerHTML = (r.groups || []).map((g) =>
        '<div class="inv-group"><span class="inv-root">' + esc(g.root) + '</span>' +
        '<span>' + g.count + ' 个 · ' + formatSize(g.bytes) + '</span></div>'
      ).join('');
    }

    if (dupEl) {
      const dups = r.duplicates || [];
      dupEl.innerHTML = dups.length
        ? '<div class="inv-dup-title">疑似重复（同名同大小，删除前请自行核对内容）</div>' +
          dups.map((d) => '<div class="inv-dup-row">' +
            d.paths.map((p) => '<code title="' + esc(p) + '">' + esc(p) + '</code>').join('') +
            '</div>').join('')
        : '';
    }

    if (listEl) {
      const files = r.files || [];
      if (!files.length) {
        listEl.innerHTML = '<div class="inv-empty">配置目录里没有找到模型文件。请先在设置里添加模型文件夹。</div>';
      } else {
        listEl.innerHTML = files.map((f, i) => {
          const a = ADVICE_TEXT[f.advice] || ADVICE_TEXT.unknown;
          return '<div class="inv-row">' +
            '<div class="inv-row-main">' +
              '<div class="inv-name" title="' + esc(f.path) + '">' + esc(f.name) + '</div>' +
              '<div class="inv-meta">' + formatSize(f.size) + ' · ' + esc(f.root) +
                ' · ' + esc(f.dir) + ' · 修改于 ' + formatDate(f.modified) +
                (f.quantization ? ' · ' + esc(f.quantization) : '') + '</div>' +
            '</div>' +
            '<span class="inv-advice ' + a.cls + '">' + a.label + '</span>' +
            '<button class="inv-share" data-idx="' + i + '" title="链接到运行器目录（不复制文件）">共用</button>' +
            '<button class="inv-trash" data-idx="' + i + '" title="移入回收站（可恢复）">移入回收站</button>' +
          '</div>';
        }).join('');
        listEl.querySelectorAll('.inv-trash').forEach((btn) => {
          btn.addEventListener('click', () => onTrash(Number(btn.getAttribute('data-idx'))));
        });
        listEl.querySelectorAll('.inv-share').forEach((btn) => {
          btn.addEventListener('click', () => shareModel(Number(btn.getAttribute('data-idx'))));
        });
      }
    }
  }

  async function onTrash(idx) {
    const f = lastResult && lastResult.files && lastResult.files[idx];
    if (!f) return;
    if (!window.confirm('确定把下面的文件移入回收站吗？\n\n' + f.path + '\n\n此操作可从系统回收站恢复。')) return;
    try {
      const r = await ML.inventoryTrash(f.path);
      if (r && r.ok) { showToast('已移入回收站：' + f.name); renderInventory(); }
      else showToast('删除失败：' + ((r && r.error) || '未知错误'));
    } catch (e) { showToast('失败：' + e.message); }
  }

  const openBtn = document.getElementById('btn-inventory');
  if (openBtn) openBtn.addEventListener('click', openInventory);
  const closeBtn = document.getElementById('inventory-close');
  if (closeBtn) closeBtn.addEventListener('click', closeInventory);
  const doneBtn = document.getElementById('inventory-done');
  if (doneBtn) doneBtn.addEventListener('click', closeInventory);
  modal.addEventListener('click', (e) => { if (e.target === modal) closeInventory(); });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !modal.classList.contains('hidden')) closeInventory();
  });
  if (refreshBtn) refreshBtn.addEventListener('click', renderInventory);
  if (linkManageBtn) linkManageBtn.addEventListener('click', renderLinks);
  window.openInventory = openInventory;
})();

// ---- Local benchmark board (POLISH v13) ----
(function initBenchmark() {
  const modal = document.getElementById('benchmark-modal');
  if (!modal) return;
  const listEl = document.getElementById('bm-list');
  const vramEl = document.getElementById('bm-vram');
  let sortKey = 'tps';
  let rows = [];

  function openBoard() { modal.classList.remove('hidden'); renderBoard(); }
  function closeBoard() { modal.classList.add('hidden'); }

  async function renderVram() {
    if (!vramEl) return;
    try {
      const v = await ML.vramUsage();
      if (v && v.totalMB) {
        vramEl.innerHTML = '<span>显存 <b>' + Math.round(v.usedMB) + ' / ' + Math.round(v.totalMB) + ' MB</b></span>' +
          '<span class="inv-sep">·</span><span>空闲 <b>' + Math.round(v.freeMB) + ' MB</b></span>' +
          (typeof v.util === 'number' ? '<span class="inv-sep">·</span><span>占用 <b>' + Math.round(v.util) + '%</b></span>' : '') +
          '<span class="inv-sep">·</span><span>' + esc(v.name || 'GPU') + '</span>';
      } else vramEl.textContent = '未检测到支持 nvidia-smi 的显卡（跑分榜仍可查看 CPU / Vulkan 成绩）';
    } catch (_) { vramEl.textContent = '显存占用暂不可用'; }
  }

  async function renderBoard() {
    if (!listEl) return;
    listEl.innerHTML = '<div class="inv-empty">加载中...</div>';
    let r;
    try { r = await ML.modelProfileBoard(); } catch (e) { r = { ok: false }; }
    rows = (r && r.rows) || [];
    renderVram();
    if (!rows.length) {
      listEl.innerHTML = '<div class="inv-empty">还没有体检成绩。到模型库给任意模型点「模型体检」，跑完后成绩会出现在这里。</div>';
      return;
    }
    rows.sort((a, b) => sortKey === 'ttft'
      ? (a.ttftMs || Infinity) - (b.ttftMs || Infinity)
      : (b.tps || 0) - (a.tps || 0));
    listEl.innerHTML = rows.map((x, i) =>
      '<div class="bm-row">' +
        '<div class="bm-name" title="' + esc(x.modelPath) + '"><span class="bm-rank">' + (i + 1) + '</span>' + esc(x.name) + (x.exists ? '' : ' <span class="bm-missing">已移动</span>') + '</div>' +
        '<div class="bm-tps">' + (x.tps ? x.tps + ' <small>tok/s</small>' : '—') + '</div>' +
        '<div class="bm-ttft">' + (x.ttftMs ? Math.round(x.ttftMs) + ' <small>ms</small>' : '—') + '</div>' +
        '<div class="bm-tier">' + esc(x.gpuLayers + ' 层') + (x.ctx ? ' / ' + x.ctx : '') + '</div>' +
        '<div class="bm-time">' + (x.probedAt ? formatDate(x.probedAt) : '—') + '</div>' +
      '</div>').join('');
  }

  const openBtn = document.getElementById('btn-benchmark');
  if (openBtn) openBtn.addEventListener('click', openBoard);
  const closeBtn = document.getElementById('benchmark-close');
  if (closeBtn) closeBtn.addEventListener('click', closeBoard);
  const doneBtn = document.getElementById('benchmark-done');
  if (doneBtn) doneBtn.addEventListener('click', closeBoard);
  modal.addEventListener('click', (e) => { if (e.target === modal) closeBoard(); });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !modal.classList.contains('hidden')) closeBoard();
  });
  const sortTps = document.getElementById('bm-sort-tps');
  if (sortTps) sortTps.addEventListener('click', () => { sortKey = 'tps'; renderBoard(); });
  const sortTtft = document.getElementById('bm-sort-ttft');
  if (sortTtft) sortTtft.addEventListener('click', () => { sortKey = 'ttft'; renderBoard(); });
  window.openBenchmark = openBoard;
})();
