// Scheduled tasks panel (renderer side). Loaded after app.js so showToast()
// and the i18n dictionary are available. All comments and identifiers are
// English; user-facing strings come from t() or the HTML data-i18n anchors.
(function () {
  'use strict';

  var REQUIRED_API = [
    'schedulerList', 'schedulerCreate', 'schedulerSave', 'schedulerDelete',
    'schedulerSetEnabled', 'schedulerRunNow', 'schedulerHistory',
    'schedulerClearHistory', 'schedulerSettings', 'schedulerTemplate'
  ];
  var TRIGGER_TYPES = ['once', 'daily', 'weekly', 'interval'];
  var ACTION_KINDS = ['remind', 'chat', 'skill', 'tool'];
  var ERROR_IDS = ['sch-err-name', 'sch-err-trigger', 'sch-err-remind', 'sch-err-chat', 'sch-err-skill', 'sch-err-tool'];
  var TOOL_ACTIONS = [
    ['open_app', '打开应用'], ['open_url', '打开网页'], ['open_path', '打开文件或文件夹'],
    ['move_file', '移动文件或文件夹'], ['copy_file', '复制文件或文件夹'],
    ['create_file', '创建文本文件'], ['write_file', '写入文件'], ['list_dir', '列出目录'],
    ['read_file', '读取文件'], ['system_info', '查看电脑配置'],
    ['run_script', '运行 PowerShell 脚本'], ['clipboard_write', '写入剪贴板'],
    ['clipboard_read', '读取剪贴板'], ['browser_open', '打开网页（应用内浏览器）'],
    ['browser_read', '读取网页正文'], ['browser_click', '点击网页元素'],
    ['browser_type', '填写网页输入框'], ['browser_screenshot', '网页截图'],
    ['browser_scroll', '滚动网页'], ['browser_close', '关闭浏览器窗口']
  ];

  var state = {
    staticBound: false,
    pushBound: false,
    supported: false,
    tasks: [],
    settings: {},
    history: [],
    editingTask: null,
    triggerType: 'once',
    actionKind: 'remind',
    weekdays: [],
    refreshSeq: 0,
    historySeq: 0
  };

  function $(id) { return document.getElementById(id); }

  function tr(key) {
    try { return typeof t === 'function' ? t(key) : key; } catch (_) { return key; }
  }

  function toast(message) {
    try { if (typeof showToast === 'function') showToast(message); } catch (_) {}
  }

  function make(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== null && text !== undefined) node.textContent = String(text);
    return node;
  }

  function hasApi() {
    var api = window.api;
    if (!api) return false;
    return REQUIRED_API.every(function (name) { return typeof api[name] === 'function'; });
  }

  async function invoke(name) {
    var args = Array.prototype.slice.call(arguments, 1);
    try {
      var api = window.api;
      if (!api || typeof api[name] !== 'function') return null;
      var result = await api[name].apply(api, args);
      return result && typeof result === 'object' ? result : null;
    } catch (_) {
      // A failed IPC must never take the renderer down.
      return null;
    }
  }

  function safeCallback(fn) {
    return function (payload) { try { fn(payload); } catch (_) {} };
  }

  function numeric(value) {
    if (typeof value === 'number' && isFinite(value)) return value;
    if (typeof value === 'string' && value.trim()) {
      var parsed = Date.parse(value);
      if (isFinite(parsed)) return parsed;
    }
    return 0;
  }

  function formatLocal(value) {
    if (value === null || value === undefined || value === '') return '—';
    var ms = numeric(value);
    if (!ms) return String(value);
    try { return new Date(ms).toLocaleString('zh-CN', { hour12: false }); }
    catch (_) { return String(value); }
  }

  function weekdayLabel(day) {
    var names = ['日', '一', '二', '三', '四', '五', '六'];
    var index = Number(day);
    return names[index] !== undefined ? names[index] : String(day);
  }

  function formatInterval(ms) {
    if (!isFinite(ms) || ms <= 0) return '—';
    if (ms % 3600000 === 0) return Math.round(ms / 3600000) + ' ' + tr('sch.form.hour');
    return Math.max(1, Math.round(ms / 60000)) + ' ' + tr('sch.form.minute');
  }

  function describeTrigger(task) {
    var trigger = task.trigger || {};
    if (task.type === 'once') return tr('sch.form.once') + ' ' + formatLocal(trigger.at);
    if (task.type === 'daily') return tr('sch.form.daily') + ' ' + (trigger.times || []).join('、');
    if (task.type === 'weekly') {
      var days = (trigger.weekdays || []).map(weekdayLabel).join('、');
      return tr('sch.form.weekly') + ' ' + days + ' ' + (trigger.times || []).join('、');
    }
    if (task.type === 'interval') return tr('sch.form.interval') + ' ' + formatInterval(trigger.everyMs);
    return '—';
  }

  function describeAction(action) {
    if (!action || !action.kind) return '—';
    if (action.kind === 'remind') return tr('sch.kind.remind') + '：' + (action.message || '');
    if (action.kind === 'chat') return tr('sch.kind.chat') + '：' + (action.prompt || '');
    if (action.kind === 'skill') return tr('sch.kind.skill') + '：' + (action.skillName || '') + (action.prompt ? ' · ' + action.prompt : '');
    if (action.kind === 'tool') return tr('sch.kind.tool') + '：' + (action.actionKey || '');
    return String(action.kind);
  }

  function formatDuration(ms) {
    var n = Number(ms);
    if (!isFinite(n) || n < 0) return '—';
    if (n < 1000) return Math.round(n) + ' ms';
    if (n < 60000) return (n / 1000).toFixed(1) + ' s';
    return Math.round(n / 60000) + ' min';
  }

  // ---- Settings -----------------------------------------------------------
  function applySettingsToControls() {
    var enabled = $('sch-enabled');
    var tray = $('sch-tray');
    if (enabled) enabled.checked = state.settings.enabled !== false;
    if (tray) tray.checked = !!state.settings.trayKeepAlive;
  }

  async function patchSettings(patch) {
    var previous = Object.assign({}, state.settings);
    state.settings = Object.assign({}, previous, patch);
    applySettingsToControls();
    var result = await invoke('schedulerSettings', patch);
    if (!result || result.ok === false) {
      state.settings = previous;
      applySettingsToControls();
      toast(tr('sch.saveFail'));
      return;
    }
    if (result.settings && typeof result.settings === 'object') {
      state.settings = result.settings;
      applySettingsToControls();
    }
  }

  // ---- Task list ----------------------------------------------------------
  function renderTaskList() {
    var box = $('sch-task-list');
    if (!box) return;
    var tasks = Array.isArray(state.tasks) ? state.tasks : [];
    var count = $('sch-task-count');
    if (count) count.textContent = String(tasks.length);
    var empty = $('sch-empty');
    var formOpen = $('sch-form') && !$('sch-form').classList.contains('hidden');
    if (empty) empty.classList.toggle('hidden', tasks.length > 0 || !!formOpen);
    box.innerHTML = '';

    tasks.forEach(function (task) {
      var card = make('div', 'sch-task-card' + (task.enabled === false ? ' sch-task-off' : ''));
      card.setAttribute('data-task-id', String(task.id));

      var top = make('div', 'sch-task-top');
      top.appendChild(make('span', 'sch-task-name', task.name || '（未命名任务）'));
      var typeBadge = make('span', 'sch-badge', tr('sch.type.' + task.type));
      typeBadge.setAttribute('data-type', String(task.type || ''));
      top.appendChild(typeBadge);
      if (task.lastStatus) {
        var status = make('span', 'sch-status', tr('sch.status.' + task.lastStatus));
        status.setAttribute('data-status', String(task.lastStatus));
        top.appendChild(status);
      }
      var expired = task.enabled !== false && task.type === 'once' && !task.nextRunAt;
      if (expired) top.appendChild(make('span', 'sch-badge sch-badge-expired', tr('sch.status.expired')));
      card.appendChild(top);

      var details = make('div', 'sch-task-details');
      details.appendChild(make('span', '', describeTrigger(task)));
      details.appendChild(make('span', '', describeAction(task.action)));
      card.appendChild(details);

      var meta = make('div', 'sch-task-meta');
      var next = make('span', '', tr('sch.next') + '：' + (task.nextRunAt ? formatLocal(task.nextRunAt) : expired ? tr('sch.status.expired') : tr('sch.never')));
      var last = make('span', '', tr('sch.last') + '：' + (task.lastRunAt ? formatLocal(task.lastRunAt) : tr('sch.never')));
      meta.appendChild(next);
      meta.appendChild(last);
      card.appendChild(meta);

      var actions = make('div', 'sch-task-actions');
      var label = make('label', 'sch-switch-label');
      var toggle = make('input', 'sch-switch sch-switch-sm');
      toggle.type = 'checkbox';
      toggle.checked = task.enabled !== false;
      toggle.setAttribute('data-act', 'toggle');
      toggle.setAttribute('data-id', String(task.id));
      label.appendChild(toggle);
      label.appendChild(make('span', '', task.enabled === false ? '已暂停' : '已启用'));
      actions.appendChild(label);

      [
        ['run', tr('sch.runNow'), ''],
        ['edit', tr('sch.edit'), ''],
        ['delete', tr('sch.delete'), ' danger']
      ].forEach(function (spec) {
        var btn = make('button', 'sch-mini-btn' + spec[2], spec[1]);
        btn.type = 'button';
        btn.setAttribute('data-act', spec[0]);
        btn.setAttribute('data-id', String(task.id));
        actions.appendChild(btn);
      });
      card.appendChild(actions);
      box.appendChild(card);
    });
  }

  // ---- History ------------------------------------------------------------
  function renderHistoryFilter() {
    var select = $('sch-history-filter');
    if (!select) return;
    var previous = select.value;
    select.innerHTML = '';
    var all = make('option', '', tr('sch.history.all'));
    all.value = '';
    select.appendChild(all);
    (state.tasks || []).forEach(function (task) {
      var option = make('option', '', task.name || task.id || '');
      option.value = String(task.id);
      select.appendChild(option);
    });
    var stillThere = (state.tasks || []).some(function (task) { return String(task.id) === String(previous); });
    select.value = stillThere ? previous : '';
  }

  function renderHistory() {
    var box = $('sch-history-list');
    if (!box) return;
    var filter = $('sch-history-filter') ? $('sch-history-filter').value : '';
    var items = (Array.isArray(state.history) ? state.history : []).slice();
    if (filter) items = items.filter(function (item) { return String(item.taskId) === String(filter); });
    items.sort(function (a, b) {
      return numeric(b.startedAt || b.scheduledFor) - numeric(a.startedAt || a.scheduledFor);
    });
    box.innerHTML = '';
    if (!items.length) {
      box.appendChild(make('div', 'sch-history-empty', tr('sch.history.empty')));
      return;
    }
    items.forEach(function (item) {
      var row = make('div', 'sch-history-row');
      row.setAttribute('data-history-id', String(item.id));

      var top = make('div', 'sch-history-top');
      top.appendChild(make('span', 'sch-history-name', item.taskName || '—'));
      var status = make('span', 'sch-status', tr('sch.status.' + item.status));
      status.setAttribute('data-status', String(item.status || ''));
      top.appendChild(status);
      top.appendChild(make('span', 'sch-history-time', formatLocal(item.startedAt || item.scheduledFor)));
      row.appendChild(top);

      var meta = make('div', 'sch-history-meta');
      meta.appendChild(make('span', '', tr('sch.kind.' + item.actionKind) + ' · ' + formatDuration(item.durationMs)));
      row.appendChild(meta);

      if (item.summary) {
        var summary = make('div', 'sch-history-summary', String(item.summary).replace(/\s+/g, ' ').slice(0, 220));
        summary.title = String(item.summary);
        row.appendChild(summary);
      }
      if (item.error) row.appendChild(make('div', 'sch-history-error', String(item.error)));
      box.appendChild(row);
    });
  }

  function upsertHistory(entry) {
    if (!entry || entry.id === undefined) return;
    var replaced = false;
    state.history = (state.history || []).map(function (item) {
      if (String(item.id) === String(entry.id)) { replaced = true; return entry; }
      return item;
    });
    if (!replaced) state.history.unshift(entry);
    if (state.history.length > 400) state.history.length = 400;
  }

  async function refreshHistory() {
    var seq = ++state.historySeq;
    var filter = $('sch-history-filter') ? $('sch-history-filter').value : '';
    var result = await invoke('schedulerHistory', filter ? { taskId: filter, limit: 200 } : { limit: 200 });
    if (seq !== state.historySeq) return;
    if (!result || result.ok === false || !Array.isArray(result.items)) return;
    state.history = result.items;
    renderHistory();
  }

  function highlightHistory(historyId) {
    var box = $('sch-history-list');
    var filter = $('sch-history-filter');
    if (!box || !historyId) return;
    if (filter && filter.value) {
      var entry = state.history.find(function (x) { return String(x.id) === String(historyId); });
      if (!entry || String(entry.taskId) !== String(filter.value)) {
        filter.value = '';
        renderHistory();
      }
    }
    function mark() {
      var rows = Array.prototype.slice.call(box.children);
      var row = rows.find(function (node) { return String(node.getAttribute('data-history-id')) === String(historyId); });
      if (!row) return false;
      row.classList.add('sch-history-hit');
      try { row.scrollIntoView({ block: 'nearest' }); } catch (_) {}
      setTimeout(function () { row.classList.remove('sch-history-hit'); }, 4000);
      return true;
    }
    if (!mark()) refreshHistory().then(mark);
  }

  async function refreshAll() {
    var seq = ++state.refreshSeq;
    var result = await invoke('schedulerList');
    if (seq !== state.refreshSeq) return;
    if (!result || result.ok === false) {
      toast(tr('sch.loadFail'));
      // Still paint the empty state/templates instead of a blank panel.
      renderTaskList();
      renderHistoryFilter();
      renderHistory();
      return;
    }
    state.tasks = Array.isArray(result.tasks) ? result.tasks : [];
    if (result.settings && typeof result.settings === 'object') state.settings = result.settings;
    applySettingsToControls();
    renderTaskList();
    renderHistoryFilter();
    await refreshHistory();
  }

  // ---- Create / edit form -------------------------------------------------
  function clearErrors() {
    ERROR_IDS.forEach(function (id) {
      var node = $(id);
      if (!node) return;
      node.textContent = '';
      node.classList.add('hidden');
    });
  }

  function showError(id, message) {
    var node = $(id);
    if (!node) return;
    node.textContent = message;
    node.classList.remove('hidden');
  }

  function selectSegment(containerId, attribute, value) {
    var root = $(containerId);
    if (!root) return;
    Array.prototype.slice.call(root.querySelectorAll('.sch-seg-btn')).forEach(function (button) {
      button.classList.toggle('active', button.getAttribute(attribute) === value);
    });
  }

  function setTriggerPane(type) {
    TRIGGER_TYPES.forEach(function (name) {
      var pane = $('sch-trigger-' + name);
      if (pane) pane.classList.toggle('hidden', name !== type);
    });
  }

  function setActionPane(kind) {
    ACTION_KINDS.forEach(function (name) {
      var pane = $('sch-action-' + name);
      if (pane) pane.classList.toggle('hidden', name !== kind);
    });
  }

  function renderTimeRows(containerId, times) {
    var container = $(containerId);
    if (!container) return;
    container.innerHTML = '';
    var values = Array.isArray(times) && times.length ? times.slice() : ['09:30'];
    values.forEach(function (value) {
      var row = make('div', 'sch-time-row');
      var input = make('input', 'detail-input');
      input.type = 'time';
      input.value = value || '';
      var remove = make('button', 'sch-icon-btn', '×');
      remove.type = 'button';
      remove.title = '删除时间点';
      remove.addEventListener('click', function () {
        if (container.querySelectorAll('.sch-time-row').length <= 1) {
          input.value = '';
        } else {
          row.remove();
        }
      });
      row.appendChild(input);
      row.appendChild(remove);
      container.appendChild(row);
    });
  }

  function readTimeRows(containerId) {
    var container = $(containerId);
    if (!container) return [];
    return Array.prototype.slice.call(container.querySelectorAll('input[type="time"]'))
      .map(function (input) { return input.value; })
      .filter(function (value) { return !!value; });
  }

  function appendTimeRow(containerId) {
    var container = $(containerId);
    if (!container) return;
    renderTimeRows(containerId, readTimeRows(containerId).concat(''));
    var inputs = container.querySelectorAll('input[type="time"]');
    var last = inputs[inputs.length - 1];
    if (last) last.focus();
  }

  function renderWeekdays() {
    var root = $('sch-weekdays');
    if (!root) return;
    Array.prototype.slice.call(root.querySelectorAll('.sch-weekday')).forEach(function (button) {
      var day = Number(button.getAttribute('data-weekday'));
      button.classList.toggle('active', state.weekdays.indexOf(day) >= 0);
    });
  }

  function updateOnceMin() {
    var input = $('sch-once-at');
    if (!input) return;
    var nextMinute = new Date(Date.now() + 60000);
    var pad = function (n) { return String(n).padStart(2, '0'); };
    input.min = nextMinute.getFullYear() + '-' + pad(nextMinute.getMonth() + 1) + '-' +
      pad(nextMinute.getDate()) + 'T' + pad(nextMinute.getHours()) + ':' + pad(nextMinute.getMinutes());
  }

  function loadSkills() {
    var select = $('sch-skill-name');
    if (!select) return;
    var names = [];
    try {
      if (typeof CATALOG !== 'undefined' && Array.isArray(CATALOG)) {
        CATALOG.forEach(function (skill) { if (skill && skill.name) names.push(String(skill.name)); });
      }
    } catch (_) {}
    try {
      var custom = JSON.parse(localStorage.getItem('modellodge.customSkills') || '[]');
      if (Array.isArray(custom)) {
        custom.forEach(function (skill) { if (skill && skill.name) names.push(String(skill.name)); });
      }
    } catch (_) {}
    var unique = [];
    names.forEach(function (name) { if (unique.indexOf(name) < 0) unique.push(name); });

    var previous = select.value;
    select.innerHTML = '';
    var placeholder = make('option', '', tr('sch.form.skillSelect'));
    placeholder.value = '';
    select.appendChild(placeholder);
    unique.forEach(function (name) {
      var option = make('option', '', name);
      option.value = name;
      select.appendChild(option);
    });
    if (unique.indexOf(previous) >= 0) select.value = previous;
  }

  function loadToolKeys() {
    var select = $('sch-tool-key');
    if (!select || select.options.length) return;
    var placeholder = make('option', '', tr('sch.form.toolSelect'));
    placeholder.value = '';
    select.appendChild(placeholder);
    TOOL_ACTIONS.forEach(function (pair) {
      var option = make('option', '', pair[1] + '（' + pair[0] + '）');
      option.value = pair[0];
      select.appendChild(option);
    });
  }

  function closeForm() {
    var form = $('sch-form');
    if (form) form.classList.add('hidden');
    state.editingTask = null;
    renderTaskList();
  }

  function openForm(task) {
    state.editingTask = task || null;
    var name = $('sch-name');
    if (name) name.value = task ? (task.name || '') : '';
    clearErrors();

    state.triggerType = task && TRIGGER_TYPES.indexOf(task.type) >= 0 ? task.type : 'once';
    var action = task ? task.action : null;
    state.actionKind = action && ACTION_KINDS.indexOf(action.kind) >= 0 ? action.kind : 'remind';
    var trigger = task ? (task.trigger || {}) : {};

    selectSegment('sch-trigger-types', 'data-trigger', state.triggerType);
    setTriggerPane(state.triggerType);
    selectSegment('sch-action-types', 'data-action', state.actionKind);
    setActionPane(state.actionKind);

    state.weekdays = state.triggerType === 'weekly' && Array.isArray(trigger.weekdays) ? trigger.weekdays.slice() : [];
    renderWeekdays();

    if ($('sch-once-at')) $('sch-once-at').value = trigger.at ? String(trigger.at).slice(0, 16) : '';
    updateOnceMin();
    renderTimeRows('sch-daily-times', trigger.times);
    renderTimeRows('sch-weekly-times', trigger.times);
    var everyMs = Number(trigger.everyMs);
    if (isFinite(everyMs) && everyMs > 0 && everyMs % 3600000 === 0) {
      $('sch-interval-n').value = String(everyMs / 3600000);
      $('sch-interval-unit').value = 'hour';
    } else {
      $('sch-interval-n').value = String(isFinite(everyMs) && everyMs > 0 ? Math.round(everyMs / 60000) : 30);
      $('sch-interval-unit').value = 'minute';
    }

    if ($('sch-remind-message')) $('sch-remind-message').value = action && action.kind === 'remind' ? (action.message || '') : '';
    if ($('sch-chat-prompt')) $('sch-chat-prompt').value = action && action.kind === 'chat' ? (action.prompt || '') : '';
    if ($('sch-chat-web')) $('sch-chat-web').checked = !!(action && action.web);
    if ($('sch-chat-memory')) $('sch-chat-memory').checked = !!(action && action.memory);
    if (state.actionKind === 'skill') loadSkills();
    if ($('sch-skill-name')) $('sch-skill-name').value = action && action.skillName ? action.skillName : '';
    if ($('sch-skill-prompt')) $('sch-skill-prompt').value = action && action.kind === 'skill' ? (action.prompt || '') : '';
    loadToolKeys();
    if ($('sch-tool-key')) $('sch-tool-key').value = action && action.actionKey ? action.actionKey : '';
    if ($('sch-tool-param')) $('sch-tool-param').value = action && action.param !== undefined ? String(action.param) : '';
    if ($('sch-unattended')) {
      $('sch-unattended').checked = task ? !!task.allowUnattendedTool : !!state.settings.allowUnattendedTool;
    }
    if ($('sch-notify')) $('sch-notify').checked = task ? task.notify !== false : true;

    var title = $('sch-form-title');
    if (title) title.textContent = tr(task ? 'sch.form.edit' : 'sch.form.new');
    var form = $('sch-form');
    if (form) form.classList.remove('hidden');
    var empty = $('sch-empty');
    if (empty) empty.classList.add('hidden');
    try { if (name) name.focus(); } catch (_) {}
  }

  function validateDraft() {
    clearErrors();
    var ok = true;
    var name = $('sch-name') ? $('sch-name').value.trim() : '';
    if (!name) { showError('sch-err-name', tr('sch.err.name')); ok = false; }

    var trigger = null;
    if (state.triggerType === 'once') {
      var raw = $('sch-once-at') ? $('sch-once-at').value.trim() : '';
      if (!raw) { showError('sch-err-trigger', tr('sch.err.trigger')); ok = false; }
      else {
        var at = raw.length === 16 ? raw + ':00' : raw;
        var atMs = Date.parse(at);
        if (!isFinite(atMs)) { showError('sch-err-trigger', tr('sch.err.trigger')); ok = false; }
        else if (atMs <= Date.now()) { showError('sch-err-trigger', tr('sch.err.past')); ok = false; }
        else trigger = { at: at };
      }
    } else if (state.triggerType === 'daily') {
      var dailyTimes = readTimeRows('sch-daily-times');
      if (!dailyTimes.length) { showError('sch-err-trigger', tr('sch.err.trigger')); ok = false; }
      else trigger = { times: dailyTimes };
    } else if (state.triggerType === 'weekly') {
      var weeklyTimes = readTimeRows('sch-weekly-times');
      if (!weeklyTimes.length || !state.weekdays.length) { showError('sch-err-trigger', tr('sch.err.trigger')); ok = false; }
      else trigger = { weekdays: state.weekdays.slice().sort(function (a, b) { return a - b; }), times: weeklyTimes };
    } else {
      var amount = Number($('sch-interval-n') ? $('sch-interval-n').value : 0);
      var unit = $('sch-interval-unit') ? $('sch-interval-unit').value : 'minute';
      if (!isFinite(amount) || amount < 1) { showError('sch-err-trigger', tr('sch.err.trigger')); ok = false; }
      else trigger = { everyMs: Math.round(amount * (unit === 'hour' ? 3600000 : 60000)) };
    }

    var action = null;
    if (state.actionKind === 'remind') {
      var message = $('sch-remind-message') ? $('sch-remind-message').value.trim() : '';
      if (!message) { showError('sch-err-remind', tr('sch.err.message')); ok = false; }
      else action = { kind: 'remind', message: message };
    } else if (state.actionKind === 'chat') {
      var prompt = $('sch-chat-prompt') ? $('sch-chat-prompt').value.trim() : '';
      if (!prompt) { showError('sch-err-chat', tr('sch.err.prompt')); ok = false; }
      else action = {
        kind: 'chat', prompt: prompt,
        web: !!($('sch-chat-web') && $('sch-chat-web').checked),
        memory: !!($('sch-chat-memory') && $('sch-chat-memory').checked)
      };
    } else if (state.actionKind === 'skill') {
      var skillName = $('sch-skill-name') ? $('sch-skill-name').value : '';
      if (!skillName) { showError('sch-err-skill', tr('sch.err.skill')); ok = false; }
      else {
        action = { kind: 'skill', skillName: skillName };
        var skillPrompt = $('sch-skill-prompt') ? $('sch-skill-prompt').value.trim() : '';
        if (skillPrompt) action.prompt = skillPrompt;
      }
    } else {
      var actionKey = $('sch-tool-key') ? $('sch-tool-key').value : '';
      var param = $('sch-tool-param') ? $('sch-tool-param').value.trim() : '';
      if (!actionKey || !param) { showError('sch-err-tool', tr('sch.err.tool')); ok = false; }
      else action = { kind: 'tool', actionKey: actionKey, param: param };
    }

    if (!ok || !trigger || !action) return null;
    var draft = {
      name: name,
      type: state.triggerType,
      trigger: trigger,
      action: action,
      enabled: state.editingTask ? !!state.editingTask.enabled : true,
      notify: !!($('sch-notify') && $('sch-notify').checked),
      allowUnattendedTool: state.actionKind === 'tool' && !!($('sch-unattended') && $('sch-unattended').checked)
    };
    if (state.editingTask) draft.id = state.editingTask.id;
    return draft;
  }

  async function saveDraft() {
    var draft = validateDraft();
    if (!draft) return;
    var payload = state.editingTask ? Object.assign({}, state.editingTask, draft) : draft;
    var result = state.editingTask
      ? await invoke('schedulerSave', payload)
      : await invoke('schedulerCreate', payload);
    if (!result || result.ok === false) {
      toast(tr('sch.saveFail'));
      return;
    }
    closeForm();
    toast(tr('sch.saved'));
    await refreshAll();
  }

  async function createTemplate(templateId) {
    var result = await invoke('schedulerTemplate', templateId);
    if (!result || result.ok === false || !result.task) {
      toast(tr('sch.templateFail'));
      return;
    }
    // schedulerTemplate returns a normalized draft; persist it through create.
    var created = await invoke('schedulerCreate', result.task);
    if (!created || created.ok === false) {
      toast(tr('sch.templateFail'));
      return;
    }
    toast(tr('sch.templateDone'));
    await refreshAll();
  }

  // ---- Push events --------------------------------------------------------
  function bindPushEvents() {
    if (state.pushBound) return;
    state.pushBound = true;
    var api = window.api || {};
    function listen(name, handler) {
      if (typeof api[name] !== 'function') return;
      try { api[name](safeCallback(handler)); } catch (_) {}
    }

    listen('onSchedulerReady', function (payload) {
      if (!payload || typeof payload !== 'object') return;
      if (Array.isArray(payload.tasks)) state.tasks = payload.tasks;
      if (payload.settings && typeof payload.settings === 'object') state.settings = payload.settings;
      if (Array.isArray(payload.history)) state.history = payload.history;
      applySettingsToControls();
      renderTaskList();
      renderHistoryFilter();
      renderHistory();
    });

    listen('onSchedulerTaskUpdated', function (task) {
      if (!task || !task.id) { refreshAll(); return; }
      var found = false;
      state.tasks = (state.tasks || []).map(function (item) {
        if (String(item.id) === String(task.id)) { found = true; return task; }
        return item;
      });
      if (!found) state.tasks.push(task);
      renderTaskList();
      renderHistoryFilter();
    });

    listen('onSchedulerRunEvent', function (entry) {
      if (!entry) return;
      upsertHistory(entry);
      if (entry.taskId) {
        var task = state.tasks.find(function (item) { return String(item.id) === String(entry.taskId); });
        if (task) {
          task.lastRunAt = entry.finishedAt || entry.startedAt || task.lastRunAt;
          task.lastStatus = entry.status || task.lastStatus;
        }
      }
      renderTaskList();
      renderHistory();
    });

    listen('onSchedulerOpenHistory', function (payload) {
      if (payload && payload.historyId) highlightHistory(payload.historyId);
    });
  }

  // ---- Static event bindings (once) --------------------------------------
  function bindStaticEvents() {
    if (state.staticBound) return;
    state.staticBound = true;

    if ($('sch-refresh')) $('sch-refresh').addEventListener('click', function () {
      if (state.supported) refreshAll();
      else toast(tr('sch.unsupported.title'));
    });
    if ($('sch-new')) $('sch-new').addEventListener('click', function () { openForm(null); });
    if ($('sch-enabled')) $('sch-enabled').addEventListener('change', function (event) {
      patchSettings({ enabled: !!event.target.checked });
    });
    if ($('sch-tray')) $('sch-tray').addEventListener('change', function (event) {
      patchSettings({ trayKeepAlive: !!event.target.checked });
    });

    if ($('sch-form-close')) $('sch-form-close').addEventListener('click', closeForm);
    if ($('sch-cancel')) $('sch-cancel').addEventListener('click', closeForm);
    if ($('sch-save')) $('sch-save').addEventListener('click', saveDraft);

    if ($('sch-trigger-types')) $('sch-trigger-types').addEventListener('click', function (event) {
      var button = event.target.closest('[data-trigger]');
      if (!button) return;
      state.triggerType = button.getAttribute('data-trigger');
      selectSegment('sch-trigger-types', 'data-trigger', state.triggerType);
      setTriggerPane(state.triggerType);
      if (state.triggerType === 'once') updateOnceMin();
      clearErrors();
    });
    if ($('sch-action-types')) $('sch-action-types').addEventListener('click', function (event) {
      var button = event.target.closest('[data-action]');
      if (!button) return;
      state.actionKind = button.getAttribute('data-action');
      selectSegment('sch-action-types', 'data-action', state.actionKind);
      setActionPane(state.actionKind);
      if (state.actionKind === 'skill') loadSkills();
      if (state.actionKind === 'tool') loadToolKeys();
      clearErrors();
    });
    if ($('sch-daily-add')) $('sch-daily-add').addEventListener('click', function () { appendTimeRow('sch-daily-times'); });
    if ($('sch-weekly-add')) $('sch-weekly-add').addEventListener('click', function () { appendTimeRow('sch-weekly-times'); });
    if ($('sch-weekdays')) $('sch-weekdays').addEventListener('click', function (event) {
      var button = event.target.closest('[data-weekday]');
      if (!button) return;
      var day = Number(button.getAttribute('data-weekday'));
      var index = state.weekdays.indexOf(day);
      if (index >= 0) state.weekdays.splice(index, 1);
      else state.weekdays.push(day);
      renderWeekdays();
    });

    if ($('sch-history-filter')) $('sch-history-filter').addEventListener('change', function () { refreshHistory(); });
    if ($('sch-history-clear')) $('sch-history-clear').addEventListener('click', async function () {
      var result = await invoke('schedulerClearHistory');
      if (!result || result.ok === false) { toast(tr('sch.saveFail')); return; }
      state.history = [];
      renderHistory();
      toast(tr('sch.cleared'));
    });

    if ($('sch-task-list')) {
      var list = $('sch-task-list');
      list.addEventListener('click', async function (event) {
        var button = event.target.closest('[data-act]');
        if (!button || button.tagName === 'INPUT') return;
        var id = button.getAttribute('data-id');
        var task = state.tasks.find(function (item) { return String(item.id) === String(id); });
        if (!task) return;
        var action = button.getAttribute('data-act');
        if (action === 'edit') { openForm(task); return; }
        if (action === 'delete') {
          if (!confirm(tr('sch.confirmDelete'))) return;
          var deleted = await invoke('schedulerDelete', id);
          if (!deleted || deleted.ok === false) return;
          state.tasks = state.tasks.filter(function (item) { return String(item.id) !== String(id); });
          renderTaskList();
          renderHistoryFilter();
          toast(tr('sch.deleted'));
          return;
        }
        if (action === 'run') {
          var run = await invoke('schedulerRunNow', id);
          if (run && run.ok !== false) toast(tr('sch.running'));
        }
      });
      list.addEventListener('change', async function (event) {
        var input = event.target;
        if (!input || input.getAttribute('data-act') !== 'toggle') return;
        var id = input.getAttribute('data-id');
        var task = state.tasks.find(function (item) { return String(item.id) === String(id); });
        if (!task) return;
        var enabled = !!input.checked;
        var previous = task.enabled;
        task.enabled = enabled;
        renderTaskList();
        var result = await invoke('schedulerSetEnabled', id, enabled);
        if (!result || result.ok === false) {
          task.enabled = previous;
          renderTaskList();
          toast(tr('sch.saveFail'));
        } else if (result.task && typeof result.task === 'object') {
          var index = state.tasks.indexOf(task);
          if (index >= 0) state.tasks[index] = result.task;
          renderTaskList();
        }
      });
    }

    Array.prototype.slice.call(document.querySelectorAll('[data-template]')).forEach(function (button) {
      button.addEventListener('click', function () { createTemplate(button.getAttribute('data-template')); });
    });
  }

  // Entry point used by app.js nav switching. Safe when the backend IPC has
  // not landed yet: shows a friendly card instead of throwing.
  window.initSchedulerView = function initSchedulerView() {
    var root = $('scheduler-view');
    if (!root) return;
    if (!state.staticBound) bindStaticEvents();

    if (!hasApi()) {
      var unsupported = $('sch-unsupported');
      var body = $('sch-body');
      if (unsupported) unsupported.classList.remove('hidden');
      if (body) body.classList.add('hidden');
      return;
    }

    var unsupported = $('sch-unsupported');
    var body = $('sch-body');
    if (unsupported) unsupported.classList.add('hidden');
    if (body) body.classList.remove('hidden');

    if (!state.supported) {
      state.supported = true;
      bindPushEvents();
    }
    loadSkills();
    loadToolKeys();
    refreshAll();
  };
})();
