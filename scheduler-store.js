'use strict';

// Main-process data layer for scheduled tasks.
//
// Deliberately Electron-free: everything here runs in plain Node so the date
// math, input normalization and crash-safe persistence can be unit tested
// without launching the app. All timestamps are epoch ms; all user-facing
// date strings are LOCAL time (UTC+8 on the target machines).

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DATA_VERSION = 1;
const HISTORY_LIMIT = 500;
const GRACE_MS = 5 * 60 * 1000;          // missed-window for periodic tasks
const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_DELAY_MS = DAY_MS;             // one timer tick at most
const MIN_INTERVAL_MS = 60 * 1000;
const TASK_TYPES = ['once', 'daily', 'weekly', 'interval'];
const ACTION_KINDS = ['remind', 'chat', 'skill', 'tool'];
const HISTORY_STATUSES = ['success', 'failed', 'skipped', 'cancelled', 'missed'];
const DEFAULT_SETTINGS = Object.freeze({ enabled: true, trayKeepAlive: false, allowUnattendedTool: false });

function newId() {
  try { return crypto.randomUUID(); }
  catch (_) { return 'task-' + Date.now() + '-' + Math.random().toString(36).slice(2, 10); }
}

function isFiniteNumber(v) { return typeof v === 'number' && Number.isFinite(v); }
function str(v, max) {
  if (typeof v !== 'string') return '';
  return v.trim().slice(0, max);
}
function bool(v, fallback) { return typeof v === 'boolean' ? v : fallback; }
function enumOr(v, allowed, fallback) { return allowed.indexOf(v) >= 0 ? v : fallback; }

// Temp-file + rename: a power loss or a failed write never truncates the
// live config. The .tmp file is disposable; the live file is always complete.
function atomicWrite(file, text) {
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, String(text), 'utf8');
  fs.renameSync(tmp, file);
}

function atomicWriteJson(file, obj, pretty) {
  atomicWrite(file, JSON.stringify(obj, null, pretty ? 2 : 0));
}

function readJsonSafe(file, fallback) {
  try {
    if (!fs.existsSync(file)) return fallback;
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : fallback;
  } catch (_) {
    // A corrupt file must never take the scheduler down. Do NOT overwrite it
    // here: the next successful save replaces it atomically.
    return fallback;
  }
}

function isLocalDateTime(v) {
  if (typeof v !== 'string') return false;
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?$/.test(v)) return false;
  const d = new Date(v);
  if (!Number.isFinite(d.getTime())) return false;
  // Date.parse silently rolls 2026-02-30 into March. Read the parsed local
  // fields back and require an exact match so an impossible date is rejected
  // instead of firing the task on the wrong day.
  const p = (n) => String(n).padStart(2, '0');
  const readback = String(d.getFullYear()).padStart(4, '0') + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) +
    'T' + p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
  const input = v.length === 16 ? v + ':00' : v;
  return readback === input;
}

function normalizeLocalDateTime(v) {
  if (!isLocalDateTime(v)) return '';
  return v.length === 16 ? v + ':00' : v;
}

function isHHMM(v) {
  if (typeof v !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(v)) return false;
  return true;
}

function normalizeTimes(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw) {
    if (isHHMM(item) && out.indexOf(item) < 0) out.push(item);
  }
  return out.sort();
}

function normalizeTrigger(raw, type) {
  const src = raw && typeof raw === 'object' ? raw : {};
  if (type === 'once') {
    const at = normalizeLocalDateTime(src.at);
    return { trigger: at ? { at } : { at: '' }, invalid: !at };
  }
  if (type === 'daily') {
    const times = normalizeTimes(src.times);
    return { trigger: { times }, invalid: times.length === 0 };
  }
  if (type === 'weekly') {
    const days = [];
    if (Array.isArray(src.weekdays)) {
      for (const d of src.weekdays) {
        // 0 = Sunday, 6 = Saturday. Accept numeric strings from JSON imports.
        const n = typeof d === 'number' ? d : (typeof d === 'string' && /^\d$/.test(d) ? Number(d) : -1);
        if (Number.isInteger(n) && n >= 0 && n <= 6 && days.indexOf(n) < 0) days.push(n);
      }
    }
    const times = normalizeTimes(src.times);
    days.sort();
    return { trigger: { weekdays: days, times }, invalid: days.length === 0 || times.length === 0 };
  }
  if (type === 'interval') {
    const everyMs = isFiniteNumber(src.everyMs) ? Math.floor(src.everyMs) : 0;
    let startAt = '';
    if (isLocalDateTime(src.startAt)) startAt = normalizeLocalDateTime(src.startAt);
    else if (isFiniteNumber(src.startAt) && src.startAt > 0) startAt = src.startAt;
    const trigger = { everyMs: everyMs >= MIN_INTERVAL_MS ? everyMs : 0 };
    if (startAt) trigger.startAt = startAt;
    return { trigger, invalid: everyMs < MIN_INTERVAL_MS };
  }
  return { trigger: {}, invalid: true };
}

function normalizeAction(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const kind = enumOr(src.kind, ACTION_KINDS, 'remind');
  if (kind === 'chat') {
    return {
      kind,
      prompt: str(src.prompt, 20000),
      web: bool(src.web, false),
      memory: bool(src.memory, false),
    };
  }
  if (kind === 'skill') {
    return {
      kind,
      skillName: str(src.skillName, 40),
      prompt: str(src.prompt, 20000),
    };
  }
  if (kind === 'tool') {
    return {
      kind,
      actionKey: str(src.actionKey, 60),
      param: str(src.param, 4000),
      script: str(src.script, 20000),
    };
  }
  return { kind: 'remind', message: str(src.message, 1000) };
}

// One bad record must never take down the timer loop. Invalid triggers are
// disabled and tagged 'skipped' rather than dropped, so the user can still
// see and repair (or delete) the row.
function normalizeTask(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const now = Date.now();
  const type = enumOr(src.type, TASK_TYPES, 'daily');
  const norm = normalizeTrigger(src.trigger, type);
  const createdAt = isFiniteNumber(src.createdAt) && src.createdAt > 0 ? src.createdAt : now;
  const updatedAt = isFiniteNumber(src.updatedAt) && src.updatedAt > 0 ? src.updatedAt : createdAt;
  const task = {
    id: str(src.id, 80) || newId(),
    name: str(src.name, 120) || '未命名任务',
    enabled: bool(src.enabled, true),
    type,
    trigger: norm.trigger,
    action: normalizeAction(src.action),
    allowUnattendedTool: bool(src.allowUnattendedTool, false),
    notify: bool(src.notify, true),
    nextRunAt: isFiniteNumber(src.nextRunAt) ? src.nextRunAt : null,
    lastRunAt: isFiniteNumber(src.lastRunAt) ? src.lastRunAt : null,
    lastStatus: enumOr(src.lastStatus, HISTORY_STATUSES.concat([null]), null),
    createdAt,
    updatedAt,
  };
  if (norm.invalid) {
    task.enabled = false;
    task.nextRunAt = null;
    task.lastStatus = 'skipped';
  }
  return task;
}

function normalizeSettings(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  return {
    enabled: bool(src.enabled, DEFAULT_SETTINGS.enabled),
    trayKeepAlive: bool(src.trayKeepAlive, DEFAULT_SETTINGS.trayKeepAlive),
    allowUnattendedTool: bool(src.allowUnattendedTool, DEFAULT_SETTINGS.allowUnattendedTool),
  };
}

function normalizeHistoryEntry(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const startedAt = isFiniteNumber(src.startedAt) ? src.startedAt : Date.now();
  const finishedAt = isFiniteNumber(src.finishedAt) ? src.finishedAt : startedAt;
  return {
    id: str(src.id, 80) || newId(),
    taskId: str(src.taskId, 80),
    taskName: str(src.taskName, 120) || '未命名任务',
    scheduledFor: isFiniteNumber(src.scheduledFor) ? src.scheduledFor : null,
    startedAt,
    finishedAt,
    durationMs: isFiniteNumber(src.durationMs) ? Math.max(0, src.durationMs) : Math.max(0, finishedAt - startedAt),
    status: enumOr(src.status, HISTORY_STATUSES, 'failed'),
    actionKind: str(src.actionKind, 40) || 'remind',
    summary: str(src.summary, 500),
    error: str(src.error, 200),
  };
}

// ---------------------------------------------------------------------------
// Pure date math. `fromMs` is the scheduledFor that was just consumed, NOT the
// wall-clock execution time: a task delayed by an off-line app keeps its own
// cadence. `nowMs` is only consulted for the 'once' and 'interval' rules so a
// long-absent app cannot replay a burst of missed intervals.
// ---------------------------------------------------------------------------
function computeNextRun(task, fromMs, nowMs) {
  if (!task || typeof task !== 'object') return null;
  const from = isFiniteNumber(fromMs) ? fromMs : Date.now();
  const now = isFiniteNumber(nowMs) ? nowMs : Date.now();
  const t = task.trigger && typeof task.trigger === 'object' ? task.trigger : {};

  if (task.type === 'once') {
    const at = new Date(t.at).getTime();
    return Number.isFinite(at) && at > now ? at : null;
  }

  if (task.type === 'daily') {
    const times = normalizeTimes(t.times);
    if (!times.length) return null;
    const day = new Date(from);
    day.setHours(0, 0, 0, 0);
    for (let offset = 0; offset <= 1; offset++) {
      const d = new Date(day.getTime());
      d.setDate(day.getDate() + offset);
      const base = d.getTime();
      for (const time of times) {
        const [h, m] = time.split(':').map(Number);
        const candidate = base + h * 3600000 + m * 60000;
        if (candidate > from) return candidate;
      }
    }
    return null;
  }

  if (task.type === 'weekly') {
    const times = normalizeTimes(t.times);
    const days = Array.isArray(t.weekdays) ? t.weekdays.map(Number).filter((n) => Number.isInteger(n) && n >= 0 && n <= 6) : [];
    if (!times.length || !days.length) return null;
    const day = new Date(from);
    day.setHours(0, 0, 0, 0);
    for (let offset = 0; offset <= 7; offset++) {
      const d = new Date(day.getTime());
      d.setDate(day.getDate() + offset);
      if (days.indexOf(d.getDay()) < 0) continue;
      const base = d.getTime();
      for (const time of times) {
        const [h, m] = time.split(':').map(Number);
        const candidate = base + h * 3600000 + m * 60000;
        if (candidate > from) return candidate;
      }
    }
    return null;
  }

  if (task.type === 'interval') {
    const every = t.everyMs;
    if (!isFiniteNumber(every) || every < MIN_INTERVAL_MS) return null;
    let candidate = from + every;
    if (candidate <= now) {
      // Jump straight to the first slot after now. Missed slots are NOT run.
      const steps = Math.floor((now - candidate) / every) + 1;
      candidate += steps * every;
    }
    return candidate;
  }

  return null;
}

// Initial nextRunAt for a newly created / re-enabled / edited task.
function initialNextRun(task, nowMs) {
  const now = isFiniteNumber(nowMs) ? nowMs : Date.now();
  if (task.type === 'interval' && isLocalDateTime(task.trigger && task.trigger.startAt)) {
    const at = new Date(task.trigger.startAt).getTime();
    if (Number.isFinite(at) && at > now) return at;
  } else if (task.type === 'interval' && isFiniteNumber(task.trigger && task.trigger.startAt)) {
    const at = task.trigger.startAt;
    if (at > now) return at;
  }
  return computeNextRun(task, now, now);
}

// ---------------------------------------------------------------------------
// File-backed store. Every read re-parses the file; task counts are tiny and
// this keeps multiple callers (IPC + timer) from fighting over stale state.
// ---------------------------------------------------------------------------
function createStore(userDataDir) {
  const dir = String(userDataDir || '');
  const tasksPath = path.join(dir, 'scheduled-tasks.json');
  const historyPath = path.join(dir, 'task-history.json');

  function ensureDir() {
    if (dir && !fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  }

  function loadTasks() {
    const data = readJsonSafe(tasksPath, null);
    const list = data && Array.isArray(data.tasks) ? data.tasks : [];
    return list.slice(0, 500).map(normalizeTask);
  }

  function saveTasks(tasks) {
    ensureDir();
    const list = (Array.isArray(tasks) ? tasks : []).slice(0, 500).map(normalizeTask);
    atomicWriteJson(tasksPath, { version: DATA_VERSION, tasks: list }, true);
    return list;
  }

  function loadHistory() {
    const data = readJsonSafe(historyPath, null);
    const items = data && Array.isArray(data.items) ? data.items : [];
    return items.slice(-HISTORY_LIMIT).map(normalizeHistoryEntry);
  }

  function saveHistory(items) {
    ensureDir();
    const list = (Array.isArray(items) ? items : []).slice(-HISTORY_LIMIT).map(normalizeHistoryEntry);
    atomicWriteJson(historyPath, { version: DATA_VERSION, items: list }, true);
    return list;
  }

  function appendHistory(entry) {
    const item = normalizeHistoryEntry(entry);
    saveHistory(loadHistory().concat([item]));
    return item;
  }

  function clearHistory() {
    saveHistory([]);
  }

  function getHistory(filter) {
    const f = filter && typeof filter === 'object' ? filter : {};
    let items = loadHistory();
    if (typeof f.taskId === 'string' && f.taskId) items = items.filter((x) => x.taskId === f.taskId);
    const limit = isFiniteNumber(f.limit) ? Math.max(1, Math.min(500, Math.floor(f.limit))) : 100;
    return items.slice(-limit).reverse(); // newest first for the UI
  }

  return {
    tasksPath, historyPath,
    loadTasks, saveTasks, loadHistory, saveHistory,
    appendHistory, clearHistory, getHistory,
  };
}

module.exports = {
  DATA_VERSION, HISTORY_LIMIT, GRACE_MS, DAY_MS, MAX_DELAY_MS, MIN_INTERVAL_MS,
  TASK_TYPES, ACTION_KINDS, HISTORY_STATUSES, DEFAULT_SETTINGS,
  newId, isFiniteNumber, atomicWrite, atomicWriteJson, readJsonSafe,
  isLocalDateTime, normalizeLocalDateTime, isHHMM, normalizeTimes,
  normalizeTrigger, normalizeAction, normalizeTask, normalizeSettings,
  normalizeHistoryEntry, computeNextRun, initialNextRun, createStore,
};
