// telemetry.js — OPT-IN anonymous failure-step counters. Default OFF.
// Design constraints (privacy-first product):
//   * Stores ONLY a fixed vocabulary step name + integer count.
//   * NEVER stores file paths, model names, prompts, content, IPs, hardware IDs, tokens.
//   * Nothing ever leaves the machine unless the user explicitly enables BOTH
//     the switch AND configures their own endpoint URL. No built-in endpoint.
//   * Everything is inspectable/clearable from Settings.
const fs = require('fs');
const path = require('path');

// Fixed vocabulary — arbitrary strings can never be recorded.
const ALLOWED_STEPS = [
  'scan_fail', 'parse_fail', 'download_fail', 'engine_start_fail',
  'chat_fail', 'provider_fail', 'kb_fail', 'api_fail', 'check_fail',
];
const STEP_SET = new Set(ALLOWED_STEPS);

let dataFile = '';
let state = { enabled: false, endpoint: '' };
let counters = {};

function init(userDataDir) {
  dataFile = path.join(userDataDir, 'telemetry.json');
  try {
    if (fs.existsSync(dataFile)) {
      const j = JSON.parse(fs.readFileSync(dataFile, 'utf8')) || {};
      state = {
        enabled: !!j.enabled,
        endpoint: typeof j.endpoint === 'string' ? j.endpoint.trim() : '',
      };
      if (j.counters && typeof j.counters === 'object') {
        for (const k of Object.keys(j.counters)) {
          if (STEP_SET.has(k)) counters[k] = Math.max(0, Number(j.counters[k]) || 0);
        }
      }
    }
  } catch (e) { state = { enabled: false, endpoint: '' }; counters = {}; }
  return status();
}

function persist() {
  try {
    fs.writeFileSync(dataFile, JSON.stringify({ ...state, counters }, null, 2), 'utf8');
  } catch (e) { /* never crash the app over telemetry */ }
}

function configure(cfg) {
  if (!cfg || typeof cfg !== 'object') return status();
  if (typeof cfg.enabled === 'boolean') state.enabled = cfg.enabled;
  if (typeof cfg.endpoint === 'string') {
    const v = cfg.endpoint.trim();
    state.endpoint = /^https?:\/\//i.test(v) && v.length <= 500 ? v : '';
  }
  persist();
  return status();
}

// Record a failure step. Returns true only when opt-in is on and step is known.
function record(step) {
  if (!state.enabled) return false;
  const key = String(step || '');
  if (!STEP_SET.has(key)) return false;
  counters[key] = (counters[key] || 0) + 1;
  persist();
  // No automatic network upload: the user exports the bundle manually, or
  // configures their own endpoint and the exporter POSTs only the counters.
  return true;
}

function status() {
  return {
    enabled: !!state.enabled,
    endpoint: state.endpoint || '',
    counters: { ...counters },
    steps: ALLOWED_STEPS.slice(),
    note: '仅记录固定失败步骤名与次数，不含路径/内容/硬件信息；默认关闭，不上传。',
  };
}

function clear() { counters = {}; persist(); return status(); }

function exportBundle() {
  return {
    schema: 'modellodge.telemetry.v1',
    generatedAt: new Date().toISOString(),
    counters: { ...counters },
    steps: ALLOWED_STEPS.slice(),
  };
}

module.exports = { init, configure, record, status, clear, exportBundle, ALLOWED_STEPS };
