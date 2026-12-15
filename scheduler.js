'use strict';

const crypto = require('crypto');

// In-app scheduled tasks: one timer, serial execution, app-runtime only.
//
// The scheduler never starts an engine just for a task, never aborts a user
// request, and never writes into chat-sessions.json. Chat / skill runs use a
// detached messages array and are recorded only in task-history.json.
//
// main.js injects the few host capabilities it already owns (settings path,
// global memory, skill catalog, window access). Everything else is local.

const {
  DEFAULT_SETTINGS, GRACE_MS, MAX_DELAY_MS, DAY_MS,
  isFiniteNumber, normalizeTask, normalizeSettings,
  computeNextRun, initialNextRun, createStore,
} = require('./scheduler-store');

let started = false;
let stopping = false;
let timer = null;
let tasks = [];
let store = null;
let settings = normalizeSettings(DEFAULT_SETTINGS);
let userChatting = false;
let ipcRegistered = false;
let deps = {};

const activeRunKeys = new Set();
const retryTimers = new Map();   // taskId -> { timer, scheduledFor }
let activeScheduledReqId = '';
let activeEngineRunKey = '';     // only one scheduled generation at a time

const TEMPLATES = {
  'daily-remind': {
    name: '每日提醒',
    type: 'daily',
    trigger: { times: ['09:00'] },
    action: { kind: 'remind', message: '休息一下，喝杯水，活动 5 分钟。' },
    notify: true,
  },
  'daily-news': {
    name: '每日资讯速览',
    type: 'daily',
    trigger: { times: ['08:30'] },
    action: {
      kind: 'chat',
      prompt: '请整理今天的重点新闻与行业动态，给出 5 条以内带来源的简要摘要。',
      web: true,
      memory: false,
    },
    notify: true,
  },
};

function electron() {
  try { return require('electron'); }
  catch (_) { return {}; }
}

function requireLocal(name) {
  try { return require(name); }
  catch (e) { return null; }
}

function send(channel, data) {
  if (typeof deps.sendToMainWindow === 'function') {
    try { deps.sendToMainWindow(channel, data); } catch (_) {}
  }
  if (typeof deps.onSchedulerStateChange === 'function') {
    try { deps.onSchedulerStateChange(); } catch (_) {}
  }
}

function log(level, message) {
  const logger = deps.logger || requireLocal('./logger');
  if (logger && typeof logger[level] === 'function') {
    try { logger[level]('[scheduler] ' + message); } catch (_) {}
  }
}

function snapshotTasks() { return tasks.map((t) => Object.assign({}, t)); }
function snapshotSettings() { return Object.assign({}, settings); }
function findTask(id) { return tasks.find((t) => t.id === id) || null; }

// ---------------------------------------------------------------------------
// Settings: main.js owns settings.json. We only normalize / apply / ask it to
// persist, so the settings panel and scheduler IPC never diverge.
// ---------------------------------------------------------------------------
function applySettings(patch) {
  settings = normalizeSettings(Object.assign({}, settings, patch || {}));
  if (started) scheduleNext();
  return snapshotSettings();
}

function persistSettings(patch) {
  const merged = normalizeSettings(Object.assign({}, settings, patch || {}));
  if (typeof deps.persistSettings === 'function') {
    try { deps.persistSettings(merged); }
    catch (e) { log('error', 'persist settings failed: ' + (e && e.message)); }
  }
  return applySettings(merged);
}

// ---------------------------------------------------------------------------
// Persistence helpers. Every mutation rewrites the small JSON file atomically
// and pushes the canonical task to the renderer.
// ---------------------------------------------------------------------------
function commitTasks() {
  tasks = store.saveTasks(tasks);
}

function updateTask(id, mutate) {
  const i = tasks.findIndex((t) => t.id === id);
  if (i < 0) return null;
  const updated = normalizeTask(Object.assign({}, tasks[i], mutate(tasks[i])));
  tasks[i] = updated;
  commitTasks();
  send('scheduler-task-updated', Object.assign({}, updated));
  return updated;
}

function cancelRetry(taskId) {
  const state = retryTimers.get(taskId);
  if (!state) return;
  try { clearTimeout(state.timer); } catch (_) {}
  retryTimers.delete(taskId);
}

function nextRunFor(task, scheduledFor) {
  const now = Date.now();
  let next = computeNextRun(task, scheduledFor, now);
  // A delayed one-shot is consumed; a periodic task that is still overdue
  // after advancing from its old slot jumps to the next future slot instead
  // of replaying every missed occurrence.
  if (task.type !== 'once' && next != null && next <= now) next = computeNextRun(task, now, now);
  return next;
}

// ---------------------------------------------------------------------------
// Notifications. Clicking opens the corresponding history entry in the UI.
// ---------------------------------------------------------------------------
function notify(title, body, getHistoryId) {
  try {
    const mod = electron();
    if (!mod.Notification || typeof mod.Notification.isSupported !== 'function' || !mod.Notification.isSupported()) return;
    const n = new mod.Notification({
      title: String(title || 'ModelLodge').slice(0, 120),
      body: String(body || '').slice(0, 500),
    });
    n.on('click', () => {
      // Wake the app first: with tray keep-alive the window may be hidden or
      // minimized, so the highlight event alone would be invisible.
      try { if (typeof deps.openMainWindow === 'function') deps.openMainWindow(); } catch (_) {}
      let historyId = '';
      try { historyId = getHistoryId ? getHistoryId() : ''; } catch (_) {}
      send('scheduler-open-history', { historyId: String(historyId || '') });
    });
    n.show();
  } catch (e) { log('warn', 'notification failed: ' + (e && e.message)); }
}

// ---------------------------------------------------------------------------
// Engine gating. A user conversation always wins: never abort it, and skip a
// scheduled generation when the user is typing. A stopped engine is retried
// once after 60s; after that the run is skipped (no auto engine start).
// ---------------------------------------------------------------------------
function engineGate(task, scheduledFor, retryAttempts) {
  const engine = deps.engine || requireLocal('./engine');
  let st = null;
  try { st = engine && typeof engine.engineStatus === 'function' ? engine.engineStatus() : null; }
  catch (_) { st = null; }

  if (userChatting) return { skip: 'engine_busy' };
  // A manual "run now" can overlap the timer loop. Keep scheduled generation
  // strictly serial so two local-model requests never fight over the engine.
  if (activeEngineRunKey && activeEngineRunKey !== task.id) return { skip: 'engine_busy' };
  if (st && st.running) return { st };

  if (retryAttempts < 1) {
    cancelRetry(task.id);
    const state = {
      scheduledFor,
      timer: setTimeout(() => {
        retryTimers.delete(task.id);
        executeTaskById(task.id, state.scheduledFor, { retryAttempts: 1 })
          .catch((e) => log('error', 'retry failed: ' + (e && e.message)));
      }, 60000),
    };
    retryTimers.set(task.id, state);
    return { pending: true };
  }
  if (userChatting) return { skip: 'engine_busy' };
  return { skip: 'engine_not_ready' };
}

async function runEngineAction(task, st) {
  const engine = deps.engine || requireLocal('./engine');
  const contextFit = deps.contextFit || requireLocal('./context-fit');
  const websearch = deps.websearch || requireLocal('./websearch');
  const action = task.action || {};
  const prompt = String(action.prompt || (action.kind === 'skill' ? '执行技能：' + action.skillName : '') || task.name);
  const systemParts = [];

  if (action.kind === 'skill') {
    const loadSkills = deps.loadApiSkills || (() => []);
    let skills = [];
    try { skills = loadSkills() || []; } catch (_) { skills = []; }
    const hit = skills.find((s) => s && s.name === action.skillName);
    if (!hit) return { status: 'failed', error: 'skill_not_found', summary: '' };
    systemParts.push(String(hit.prompt || '').slice(0, 20000));
  }

  if (action.web && websearch && typeof websearch.searchWeb === 'function') {
    try {
      const r = await websearch.searchWeb(prompt);
      if (r && r.ok && typeof websearch.buildContextMessage === 'function') {
        systemParts.push(String(websearch.buildContextMessage(r.results, prompt) || ''));
      }
    } catch (_) {
      return { status: 'failed', error: 'web_search_failed', summary: '' };
    }
  }

  if (action.memory && typeof deps.getMemoryPrompt === 'function') {
    try { systemParts.push(String(deps.getMemoryPrompt(prompt) || '')); }
    catch (_) { /* memory is best-effort */ }
  }

  const messages = [];
  const system = systemParts.filter(Boolean).join('\n\n');
  if (system) messages.push({ role: 'system', content: system });
  messages.push({ role: 'user', content: prompt });

  const ctx = isFiniteNumber(st.ctx) && st.ctx > 1024 ? st.ctx : 8192;
  let fitted;
  try {
    fitted = typeof contextFit.fitMessages === 'function'
      ? contextFit.fitMessages(messages, ctx, { extraTokens: 0 })
      : { messages, promptTokens: 0, ctx };
  } catch (_) {
    return { status: 'failed', error: 'context_fit_failed', summary: '' };
  }
  if (isFiniteNumber(fitted.promptTokens) && fitted.promptTokens >= fitted.ctx) {
    return { status: 'failed', error: 'context_overflow', summary: '' };
  }
  const budget = Math.max(64, Math.min(1024, fitted.ctx - (fitted.promptTokens || 0) - 32));

  let buffer = '';
  const reqId = 'scheduled-' + task.id + '-' + Date.now();
  activeScheduledReqId = reqId;
  activeEngineRunKey = task.id;
  let result;
  try {
    result = await engine.streamChat(st.port, fitted.messages, (delta) => {
      // Deltas are accumulated only. No renderer event, no chat session file.
      buffer += String(delta || '');
    }, { maxTokens: budget, thinking: false, reqId });
  } finally {
    if (activeScheduledReqId === reqId) activeScheduledReqId = '';
    if (activeEngineRunKey === task.id) activeEngineRunKey = '';
  }

  const summary = (buffer || (result && result.content) || '').slice(0, 500);
  if (result && result.aborted && userChatting) return { status: 'skipped', error: 'engine_busy', summary };
  if (!result || !result.ok) return { status: 'failed', error: 'engine_error', summary };
  return { status: 'success', error: '', summary };
}

async function runToolAction(task) {
  const actions = deps.actions || requireLocal('./actions');
  const action = task.action || {};
  const key = String(action.actionKey || '');
  if (!key || !actions || typeof actions.executeAction !== 'function') {
    return { status: 'failed', error: 'tool_unavailable', summary: '' };
  }
  // Double insurance: the blocklist is checked here and again inside
  // executeAction. Unattended mode can never bypass it.
  if (key === 'run_script') {
    const reason = typeof actions.scriptBlockReason === 'function'
      ? actions.scriptBlockReason(action.script || action.param)
      : '';
    if (reason) return { status: 'failed', error: 'script_blocked', summary: '' };
  }
  const needsConfirm = !!(actions.CONFIRM_KEYS && actions.CONFIRM_KEYS.has(key));
  const allowed = !!(task.allowUnattendedTool || settings.allowUnattendedTool);
  if (needsConfirm && !allowed) return { status: 'skipped', error: 'confirm_required', summary: '' };

  // One-shot token bound to THIS executeAction call. A concurrent user action
  // has no token (or a different one), so it still shows its own dialog.
  let gateToken = '';
  if (needsConfirm && allowed && typeof actions.setUnattendedGate === 'function') {
    try { gateToken = crypto.randomUUID(); }
    catch (_) { gateToken = 'sched-' + Date.now() + '-' + Math.random().toString(36).slice(2); }
    actions.setUnattendedGate(gateToken);
  }
  try {
    const mainWindow = typeof deps.getMainWindow === 'function' ? deps.getMainWindow() : null;
    const result = await actions.executeAction(key, action.param || '', mainWindow, {
      script: action.script || '',
      unattendedToken: gateToken || undefined,
    });
    if (result && result.canceled) return { status: 'skipped', error: 'confirm_required', summary: '' };
    if (!result || !result.ok) return { status: 'failed', error: 'action_failed', summary: '' };
    return { status: 'success', error: '', summary: String(result.output || result.message || '').slice(0, 500) };
  } catch (_) {
    return { status: 'failed', error: 'action_failed', summary: '' };
  } finally {
    if (gateToken) {
      try { actions.setUnattendedGate(null); } catch (_) {}
    }
  }
}

// ---------------------------------------------------------------------------
// Single task execution. The next slot is persisted BEFORE the action runs,
// so a crash or a slow generation can never trigger the same slot twice.
// ---------------------------------------------------------------------------
async function executeTask(task, scheduledFor, opts) {
  const options = opts || {};
  if (activeRunKeys.has(task.id)) return null;
  activeRunKeys.add(task.id);

  const startedAt = Date.now();
  let status = 'success';
  let error = '';
  let summary = '';
  let pending = false;
  let entry = null;

  try {
    updateTask(task.id, () => ({ nextRunAt: nextRunFor(task, scheduledFor), updatedAt: Date.now() }));
    cancelRetry(task.id);

    const action = task.action || { kind: 'remind' };
    if (action.kind === 'remind') {
      summary = String(action.message || '').slice(0, 500);
      notify(task.name, summary || task.name, () => entry && entry.id);
    } else if (action.kind === 'chat' || action.kind === 'skill') {
      const gate = engineGate(task, scheduledFor, options.retryAttempts || 0);
      if (gate.pending) {
        pending = true;
      } else if (gate.skip) {
        status = 'skipped';
        error = gate.skip;
        summary = gate.skip;
      } else {
        const r = await runEngineAction(task, gate.st);
        status = r.status;
        error = r.error || '';
        summary = r.summary || '';
      }
    } else if (action.kind === 'tool') {
      const r = await runToolAction(task);
      status = r.status;
      error = r.error || '';
      summary = r.summary || '';
    } else {
      status = 'failed';
      error = 'action_unknown';
      summary = '';
    }
  } catch (e) {
    status = 'failed';
    error = 'internal_error';
    summary = '';
    log('error', 'task ' + task.id + ' failed: ' + (e && e.message));
  } finally {
    activeRunKeys.delete(task.id);
    if (!pending) {
      const finishedAt = Date.now();
      updateTask(task.id, () => ({
        lastRunAt: startedAt,
        lastStatus: status,
        updatedAt: finishedAt,
      }));
      entry = store.appendHistory({
        taskId: task.id,
        taskName: task.name,
        scheduledFor: isFiniteNumber(scheduledFor) ? scheduledFor : null,
        startedAt,
        finishedAt,
        durationMs: Math.max(0, finishedAt - startedAt),
        status,
        actionKind: (task.action && task.action.kind) || 'remind',
        summary,
        error,
      });
      send('scheduler-run-event', Object.assign({}, entry));
      if (task.notify && status !== 'skipped' && task.action && task.action.kind !== 'remind') {
        notify(task.name, status === 'success' ? (summary || '任务已完成') : ('任务失败：' + error), () => entry && entry.id);
      }
    }
    scheduleNext();
  }
  return entry;
}

async function executeTaskById(id, scheduledFor, opts) {
  const task = findTask(id);
  if (!task) return null;
  return executeTask(task, isFiniteNumber(scheduledFor) ? scheduledFor : Date.now(), opts);
}

// ---------------------------------------------------------------------------
// Timer loop. A single timer covers every task; due tasks run one by one.
// ---------------------------------------------------------------------------
function scheduleNext() {
  if (timer) { clearTimeout(timer); timer = null; }
  if (!started || stopping || !settings.enabled || !store) return;

  const now = Date.now();
  let due = Infinity;
  for (const t of tasks) {
    if (!t.enabled || !isFiniteNumber(t.nextRunAt)) continue;
    if (t.nextRunAt < due) due = t.nextRunAt;
  }
  if (!Number.isFinite(due)) return;

  const delay = Math.max(16, Math.min(due - now, MAX_DELAY_MS));
  timer = setTimeout(() => {
    timer = null;
    tick().catch((e) => log('error', 'tick failed: ' + (e && e.message)));
  }, delay);
}

async function tick() {
  if (!started || stopping || !settings.enabled) return;
  const now = Date.now();
  const due = tasks.filter((t) => t.enabled && isFiniteNumber(t.nextRunAt) && t.nextRunAt <= now && !activeRunKeys.has(t.id));
  for (const snapshot of due) {
    if (!started || stopping) break;
    const current = findTask(snapshot.id);
    if (!current || !current.enabled || !isFiniteNumber(current.nextRunAt) || current.nextRunAt > now) continue;
    await executeTask(current, current.nextRunAt);
  }
  scheduleNext();
}

// ---------------------------------------------------------------------------
// Startup reconciliation: missed periodic slots are archived, an overdue
// one-shot younger than 24h gets exactly one catch-up run.
// ---------------------------------------------------------------------------
function reconcileOnLaunch() {
  const now = Date.now();
  const missed = [];
  const catchUps = [];

  for (const task of tasks) {
    if (!task.enabled || !isFiniteNumber(task.nextRunAt)) continue;
    const due = task.nextRunAt;
    if (task.type === 'once') {
      if (due > now) continue;
      if (!task.lastRunAt && now - due < DAY_MS) {
        catchUps.push({ id: task.id, due });
      } else {
        missed.push({ task, due });
      }
      task.nextRunAt = null;
      task.updatedAt = now;
      continue;
    }
    if (due < now - GRACE_MS) {
      missed.push({ task, due });
      task.nextRunAt = computeNextRun(task, now, now);
      task.updatedAt = now;
    }
  }

  commitTasks();
  for (const item of missed) {
    store.appendHistory({
      taskId: item.task.id,
      taskName: item.task.name,
      scheduledFor: item.due,
      startedAt: now,
      finishedAt: now,
      durationMs: 0,
      status: 'missed',
      actionKind: (item.task.action && item.task.action.kind) || 'remind',
      summary: 'scheduled slot missed while the app was closed',
      error: 'missed_window',
    });
    send('scheduler-task-updated', Object.assign({}, item.task));
  }
  for (const item of catchUps) {
    setTimeout(() => {
      executeTaskById(item.id, item.due, { catchUp: true })
        .catch((e) => log('error', 'catch-up failed: ' + (e && e.message)));
    }, 200);
  }
}

function sendReady() {
  send('scheduler-ready', {
    tasks: snapshotTasks(),
    settings: snapshotSettings(),
    history: store ? store.getHistory({ limit: 100 }) : [],
  });
}

// ---------------------------------------------------------------------------
// IPC contract — renderer calls exactly these channels.
// ---------------------------------------------------------------------------
function registerIpc() {
  if (ipcRegistered) return;
  const { ipcMain } = electron();
  if (!ipcMain || typeof ipcMain.handle !== 'function') return;
  ipcRegistered = true;

  ipcMain.handle('scheduler-list', async () => ({
    ok: true,
    tasks: snapshotTasks(),
    settings: snapshotSettings(),
  }));

  ipcMain.handle('scheduler-create', async (event, draft) => {
    try {
      const created = normalizeTask(Object.assign({}, draft || {}, {
        id: '', // never trust a renderer-supplied id
        createdAt: Date.now(),
        updatedAt: Date.now(),
      }));
      created.nextRunAt = initialNextRun(created, Date.now());
      tasks.push(created);
      commitTasks();
      send('scheduler-task-updated', Object.assign({}, created));
      scheduleNext();
      return { ok: true, task: Object.assign({}, created) };
    } catch (e) {
      log('error', 'create failed: ' + (e && e.message));
      return { ok: false, error: 'create_failed' };
    }
  });

  ipcMain.handle('scheduler-save', async (event, raw) => {
    try {
      const source = raw && typeof raw === 'object' ? raw : {};
      const old = findTask(String(source.id || ''));
      if (!old) return { ok: false, error: 'task_not_found' };
      const saved = normalizeTask(Object.assign({}, source, {
        id: old.id,
        createdAt: old.createdAt,
        updatedAt: Date.now(),
      }));
      saved.nextRunAt = saved.enabled ? initialNextRun(saved, Date.now()) : null;
      const i = tasks.findIndex((t) => t.id === old.id);
      tasks[i] = saved;
      commitTasks();
      cancelRetry(saved.id);
      send('scheduler-task-updated', Object.assign({}, saved));
      scheduleNext();
      return { ok: true, task: Object.assign({}, saved) };
    } catch (e) {
      log('error', 'save failed: ' + (e && e.message));
      return { ok: false, error: 'save_failed' };
    }
  });

  ipcMain.handle('scheduler-delete', async (event, id) => {
    try {
      const key = String(id || '');
      const before = tasks.length;
      tasks = tasks.filter((t) => t.id !== key);
      cancelRetry(key);
      if (tasks.length !== before) {
        commitTasks();
        scheduleNext();
      }
      return { ok: true };
    } catch (e) {
      return { ok: false, error: 'delete_failed' };
    }
  });

  ipcMain.handle('scheduler-set-enabled', async (event, id, enabled) => {
    try {
      const key = String(id || '');
      const current = findTask(key);
      if (!current) return { ok: false, error: 'task_not_found' };
      const on = !!enabled;
      const updated = updateTask(key, () => ({
        enabled: on,
        nextRunAt: on ? initialNextRun(current, Date.now()) : null,
        updatedAt: Date.now(),
      }));
      if (!on) cancelRetry(key);
      scheduleNext();
      return { ok: true, task: Object.assign({}, updated) };
    } catch (e) {
      return { ok: false, error: 'set_enabled_failed' };
    }
  });

  ipcMain.handle('scheduler-run-now', async (event, id) => {
    const key = String(id || '');
    if (!findTask(key)) return { ok: false, error: 'task_not_found' };
    if (activeRunKeys.has(key)) return { ok: false, error: 'task_busy' };
    try {
      await executeTaskById(key, Date.now(), { manual: true });
      return { ok: true };
    } catch (e) {
      return { ok: false, error: 'run_failed' };
    }
  });

  ipcMain.handle('scheduler-history', async (event, filter) => {
    try {
      return { ok: true, items: store.getHistory(filter || {}) };
    } catch (e) {
      return { ok: false, items: [] };
    }
  });

  ipcMain.handle('scheduler-clear-history', async () => {
    try { store.clearHistory(); return { ok: true }; }
    catch (e) { return { ok: false, error: 'clear_history_failed' }; }
  });

  ipcMain.handle('scheduler-settings', async (event, patch) => {
    return { ok: true, settings: persistSettings(patch) };
  });

  ipcMain.handle('scheduler-template', async (event, templateId) => {
    const draft = TEMPLATES[String(templateId || '')];
    if (!draft) return { ok: false, error: 'template_not_found' };
    return { ok: true, task: normalizeTask(Object.assign({}, draft)) };
  });
}

// ---------------------------------------------------------------------------
// Public lifecycle. main.js calls start() once from app.whenReady() and stop()
// from will-quit.
// ---------------------------------------------------------------------------
function start(options) {
  if (started) return;
  deps = Object.assign({}, options || {});
  stopping = false;
  started = true;

  const mod = electron();
  const userDataDir = deps.userDataDir || (mod.app && typeof mod.app.getPath === 'function'
    ? mod.app.getPath('userData') : '');
  store = createStore(userDataDir);
  if (typeof deps.getSettings === 'function') {
    try { settings = normalizeSettings(deps.getSettings()); }
    catch (_) { settings = normalizeSettings(DEFAULT_SETTINGS); }
  }
  tasks = store.loadTasks();
  commitTasks(); // persist normalization of any legacy / damaged record
  registerIpc();
  reconcileOnLaunch();
  sendReady();
  scheduleNext();
  log('info', 'started with ' + tasks.length + ' task(s)');
}

function stop() {
  stopping = true;
  started = false;
  if (timer) { clearTimeout(timer); timer = null; }
  for (const [id, state] of retryTimers) {
    try { clearTimeout(state.timer); } catch (_) {}
    retryTimers.delete(id);
  }
  if (activeScheduledReqId) {
    const engine = deps.engine || requireLocal('./engine');
    try { if (engine) engine.abortChat(activeScheduledReqId); } catch (_) {}
    activeScheduledReqId = '';
  }
}

function markUserChat(active) {
  userChatting = !!active;
  if (userChatting && activeScheduledReqId) {
    // Yield the engine to the user immediately. The scheduled run records
    // 'engine_busy'; the user's request is never touched or aborted.
    const engine = deps.engine || requireLocal('./engine');
    try { if (engine) engine.abortChat(activeScheduledReqId); } catch (_) {}
  }
}

function hasPendingTasks() {
  return tasks.some((t) => t.enabled && isFiniteNumber(t.nextRunAt));
}

module.exports = {
  start, stop, markUserChat, hasPendingTasks,
  applySettings, persistSettings, snapshotTasks, snapshotSettings,
  normalizeSettings, computeNextRun, initialNextRun,
  TEMPLATES,
};
