// Model health check: probe a GGUF across -ngl / context tiers, record which
// combination actually loads and generates, then save the winner as a
// per-model profile that the chat view auto-applies on next load.
//
// The engine already retries CUDA OOM down a ladder. We let startEngine do the
// heavy lifting per tier and record the FINAL settings it reports, so the
// report reflects reality on THIS machine (not nominal VRAM).
const fs = require('fs');
const path = require('path');
const engine = require('./engine');
let logger;
try { logger = require('./logger'); }
catch (_) { logger = { info() {}, error() {}, warn() {}, debug() {} }; }

// Per-run cancellation. A single module-level boolean used to make two
// concurrent checks stomp on each other: starting run B cleared run A's flag.
let checkSeq = 0;
let cancelAll = false;
const activeRuns = new Set();
const cancelledRuns = new Set();
function cancelCheck(id) {
  if (id == null) {
    // Legacy callers (audit scripts) cancel every in-flight run.
    cancelAll = true;
    for (const r of activeRuns) cancelledRuns.add(r);
  } else {
    cancelledRuns.add(Number(id));
  }
}

function profilesPath(userData) {
  return path.join(userData, 'model-profiles.json');
}
function loadProfiles(userData) {
  try {
    const p = profilesPath(userData);
    return fs.existsSync(p) ? (JSON.parse(fs.readFileSync(p, 'utf8')) || {}) : {};
  } catch (_) { return {}; }
}
function saveProfiles(userData, obj) {
  const p = profilesPath(userData);
  fs.writeFileSync(p, JSON.stringify(obj, null, 2), 'utf8');
}
function getProfile(userData, modelPath) {
  return loadProfiles(userData)[modelPath] || null;
}
function putProfile(userData, modelPath, profile) {
  const all = loadProfiles(userData);
  all[modelPath] = Object.assign({ updatedAt: Date.now() }, profile);
  saveProfiles(userData, all);
  return all[modelPath];
}
function removeProfile(userData, modelPath) {
  const all = loadProfiles(userData);
  delete all[modelPath];
  saveProfiles(userData, all);
}

const NGL_TIERS = [99, 75, 50, 35, 20, 8, 0];

// Probe tiers from high to low. For each we ask the engine to start with that
// -ngl and a modest context; if CUDA OOM happens the engine internally steps
// down and reports the actual settings, which we record and then verify with
// a tiny chat. Short-circuit once two consecutive tiers yield the same actual
// configuration (nothing more to learn).
async function runCheck(modelPath, opts, onProgress, runId) {
  const id = runId == null ? ++checkSeq : Number(runId);
  // Do NOT clear a cancellation here: callers may cancel by id before the
  // probe reaches its first tier. finally() removes the id when the run ends.
  if (cancelAll) { cancelledRuns.add(id); cancelAll = false; }
  activeRuns.add(id);
  const isCancelled = () => cancelledRuns.has(id);
  const report = {
    ok: false, model: modelPath, name: String(modelPath || '').split(/[\\/]/).pop(),
    tiers: [], best: null, message: '', runId: id,
  };
  const emit = (phase, extra) => {
    if (onProgress) { try { onProgress(Object.assign({ phase }, extra || {})); } catch (_) {} }
  };
  try {
    if (!modelPath || !fs.existsSync(modelPath)) {
      report.message = '模型文件不存在';
      return report;
    }
    const bytes = fs.statSync(modelPath).size;
    const preference = ['auto', 'cuda', 'vulkan', 'cpu'].includes(opts && opts.backendPreference)
      ? opts.backendPreference : 'auto';
    const requestedMax = opts && opts.maxNgl != null ? Number(opts.maxNgl) : 99;
    const maxNgl = Math.max(0, Math.min(99, isFinite(requestedMax) ? requestedMax : 99));
    const ctx = Number(opts && opts.ctx) || 4096;
    const tiers = NGL_TIERS.filter((n) => n <= maxNgl);
    if (!tiers.includes(0)) tiers.push(0);

    emit('start', { total: tiers.length, bytes });
    let previousActual = null;
    let repeated = 0;

    for (let i = 0; i < tiers.length; i++) {
      if (isCancelled()) { report.message = '已取消'; emit('cancelled'); break; }
      const want = tiers[i];
      emit('tier', { index: i + 1, total: tiers.length, ngl: want, ctx });
      let r = null;
      try {
        r = await engine.startEngine(modelPath, {
          ctx, gpuLayers: want, backendPreference: preference, timeout: 240000,
        });
      } catch (e) {
        r = { ok: false, error: e.message };
      }
      if (!r || !r.ok) {
        report.tiers.push({ requested: want, ok: false, error: (r && r.error || 'unknown').slice(0, 300) });
        emit('tier-done', { ngl: want, ok: false });
        engine.stopEngine();
        continue;
      }
      const actual = { gpuLayers: r.gpuLayers || 0, ctx: r.ctx || ctx, backend: r.backend || preference };

      // Confirm it can actually generate, not just /health.
      let tps = null, genError = null;
      try {
        const t0 = Date.now();
        const c = await engine.streamChat(r.port, [{ role: 'user', content: 'Reply with OK only.' }], null, {
          maxTokens: 16, temperature: 0,
        });
        const ms = Math.max(1, Date.now() - t0);
        if (c && c.ok) {
          const approxTokens = Math.max(1, Math.round(String(c.content || '').length / 4));
          tps = Math.round((approxTokens / ms) * 1000 * 10) / 10;
        } else genError = (c && c.error) || 'generation failed';
      } catch (e) { genError = e.message; }

      const tier = {
        requested: want, ok: !genError, actual, tps,
        degraded: actual.gpuLayers < want ? true : false,
        message: r.message || '',
      };
      report.tiers.push(tier);
      emit('tier-done', { ngl: want, ok: !genError, actual, tps });

      if (!genError) {
        // Pick the fastest stable tier. Degraded tiers with the same actual
        // config are equivalent; prefer the higher tps.
        if (!report.best || (tps || 0) > (report.best.tps || 0)) {
          report.best = Object.assign({}, actual, { tps, probedAt: Date.now() });
        }
      }
      engine.stopEngine();

      const key = actual.gpuLayers + '/' + actual.ctx + '/' + actual.backend;
      if (previousActual === key) repeated++;
      else { previousActual = key; repeated = 0; }
      if (repeated >= 1) break; // engine already normalized -> lower tiers can't improve
    }

    // Don't overwrite the "已取消" message set when the tier loop broke out.
    if (!isCancelled()) {
      if (report.best) {
        report.ok = true;
        report.profile = {
          gpuLayers: report.best.gpuLayers,
          ctx: report.best.ctx,
          backendPreference: report.best.backend,
          tps: report.best.tps,
          bytes,
          autoApplied: true,
        };
        report.message = '最佳配置：' + report.best.gpuLayers + ' 层 / 上下文 ' + report.best.ctx
          + ' / ' + report.best.backend
          + (report.best.tps ? '（约 ' + report.best.tps + ' tok/s）' : '');
      } else {
        report.message = '所有档位均无法完成生成，建议换更小的量化版本';
      }
    }
    emit('done', { ok: report.ok });
  } catch (e) {
    report.message = e.message || String(e);
    logger.error('model-check failed', e);
    emit('error', { error: report.message });
  } finally {
    activeRuns.delete(id);
    cancelledRuns.delete(id);
    try { engine.stopEngine(); } catch (_) {}
  }
  return report;
}

module.exports = {
  runCheck, cancelCheck, getProfile, putProfile, removeProfile,
  loadProfiles, saveProfiles,
};
