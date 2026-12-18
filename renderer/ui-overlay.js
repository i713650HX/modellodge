/* ==========================================================================
   ModelLodge UI Overlay — behaviour layer (no dependency on app.js internals)
   Everything is defensive: a failure in one module never breaks the app.
   Remove the <script> tag in index.html to roll back completely.
   ========================================================================== */
(function () {
  'use strict';

  var PREFIX = 'modellodge.ui.';
  var drawer = null;

  function safe(label, fn) {
    try { return fn(); }
    catch (err) { console.warn('[ui-overlay] ' + label + ' skipped:', err); return null; }
  }

  function get(key, fallback) {
    try {
      var value = localStorage.getItem(PREFIX + key);
      return value === null ? fallback : value;
    } catch (err) { return fallback; }
  }

  function set(key, value) {
    try { localStorage.setItem(PREFIX + key, String(value)); }
    catch (err) { /* private mode / quota — non-fatal */ }
  }

  function one(selector, root) {
    try { return (root || document).querySelector(selector); }
    catch (err) { return null; }
  }

  function all(selector, root) {
    try { return Array.prototype.slice.call((root || document).querySelectorAll(selector)); }
    catch (err) { return []; }
  }

  function make(tag, className, text) {
    var el = document.createElement(tag);
    if (className) el.className = className;
    if (text !== undefined && text !== null) el.textContent = String(text);
    return el;
  }

  function domainOf(url) {
    try {
      var u = new URL(String(url || ''), location.href);
      return (u.hostname || '').replace(/^www\./i, '');
    } catch (err) { return ''; }
  }

  /* ---------------------------------------------------------------- FPS ---- */
  function hideFps() {
    all('[id*="fps" i], [class*="fps" i]').forEach(function (el) {
      el.setAttribute('data-ui-fps', '1');
    });
    // Some debug builds inject a plain text watermark with no id/class.
    all('div, span, p').forEach(function (el) {
      if (el.children.length) return;
      var text = (el.textContent || '').trim();
      if (/^\d{1,4}\s*fps$/i.test(text)) el.setAttribute('data-ui-fps', '1');
    });
  }

  /* -------------------------------------------------- Detailed settings -- */
  // One collapsed <details> owns every model / runtime control. The session
  // list keeps all remaining vertical space when it is closed.
  function setupDetailedSettings() {
    var side = one('#chat-view .chat-side');
    if (!side || one('#ui-detailed-settings', side)) return;

    var details = make('details', 'ui-detailed-settings ui-side-config');
    details.id = 'ui-detailed-settings';
    var summary = make('summary', 'ui-detail-summary');
    summary.appendChild(make('span', 'ui-detail-label', '\u8be6\u7ec6\u8bbe\u7f6e')); // 详细设置
    var caret = make('span', 'ui-detail-caret', '\u25b8'); // ▸
    caret.setAttribute('aria-hidden', 'true');
    summary.appendChild(caret);
    var body = make('div', 'ui-detail-body');
    details.appendChild(summary);
    details.appendChild(body);

    var history = one('#cs-title-history', side);
    var sessions = one('#chat-sessions', side);
    var actions = one('.chat-action-row', side);
    var anchor = actions || sessions || history;
    if (anchor) side.insertBefore(details, anchor.nextSibling);
    else side.appendChild(details);

    // Everything that is not part of the session list belongs in the fold.
    var configNodes = all(':scope > *', side).filter(function (el) {
      if (el === details || el === history || el === sessions || el === actions) return false;
      // Engine/model state (incl. CPU fallback and engine-missing warnings with
      // their retry handler) must stay visible even when the fold is closed.
      if (el.id === 'chat-status') return false;
      if (el.classList.contains('chat-web-row')) return false;
      return true;
    });
    configNodes.forEach(function (el) {
      el.classList.add('ui-side-config');
      body.appendChild(el);
    });
    if (!configNodes.length) return;

    // Keep the high-frequency switch and engine/model state beside the
    // session actions, never inside the fold.
    var webRow = one(':scope > .chat-web-row', side) ||
      all('.chat-web-row', side).filter(function (el) { return !body.contains(el); })[0];
    var status = one(':scope > #chat-status', side);
    if (status) status.classList.add('ui-engine-status');
    if (webRow || status || actions) {
      var tools = make('div', 'ui-session-tools');
      if (actions) side.insertBefore(tools, actions);
      else if (sessions) side.insertBefore(tools, sessions.nextSibling);
      if (webRow) tools.appendChild(webRow);
      if (status) tools.appendChild(status);
      if (actions) tools.appendChild(actions);
    }

    function paintCaret() {
      caret.textContent = details.open ? '\u25be' : '\u25b8'; // ▾ / ▸
    }

    if (get('detail-open', '0') === '1') details.open = true;
    paintCaret();
    details.addEventListener('toggle', function () {
      paintCaret();
      set('detail-open', details.open ? '1' : '0');
    });
  }

  /* ------------------------------------------------------- VRAM tooltip --- */
  function setupVramTooltip() {
    var box = one('#chat-vram');
    if (!box) return;
    box.classList.add('ui-vram-dot');

    function refresh() {
      try {
        var text = one('#chat-vram-text');
        var warn = one('#chat-vram-warn');
        var line = '显存占用' + (text && text.textContent.trim() ? '：' + text.textContent.trim() : '：读取中');
        if (warn && !warn.classList.contains('hidden') && warn.textContent.trim()) {
          line += '\n' + warn.textContent.trim();
        }
        box.title = line;
        var nums = (text ? text.textContent : '').match(/(\d+(?:\.\d+)?)\s*\/\s*(\d+(?:\.\d+)?)/);
        var high = false;
        if (nums && Number(nums[2]) > 0) high = Number(nums[1]) / Number(nums[2]) >= 0.85;
        box.classList.toggle('warn', high);
      } catch (err) { /* tooltip is cosmetic — never break VRAM updates */ }
    }

    refresh();
    [one('#chat-vram-text'), one('#chat-vram-warn')].forEach(function (node) {
      if (!node) return;
      try {
        var observer = new MutationObserver(refresh);
        observer.observe(node, { childList: true, characterData: true, subtree: true, attributes: true });
      } catch (err) { /* old Chromium — tooltip stays at its initial value */ }
    });
  }

  /* --------------------------------------------------------- Drawer core -- */
  function setupDrawers() {
    var scrim = make('div', 'ui-drawer-scrim');
    scrim.setAttribute('aria-hidden', 'true');
    document.body.appendChild(scrim);

    var panel = make('aside', 'ui-drawer ui-sources-drawer');
    panel.id = 'ui-sources-drawer';
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-label', '参考来源');
    panel.setAttribute('aria-hidden', 'true');

    var head = make('header', 'ui-drawer-head');
    var headText = make('div', 'ui-drawer-title');
    headText.appendChild(make('strong', '', '参考来源'));
    headText.appendChild(make('span', 'ui-drawer-sub', '点击引用可在正文中定位'));
    var closeBtn = make('button', 'ui-drawer-close', '×');
    closeBtn.type = 'button';
    closeBtn.title = '关闭';
    closeBtn.id = 'ui-sources-close';
    head.appendChild(headText);
    head.appendChild(closeBtn);
    panel.appendChild(head);

    var list = make('div', 'ui-sources-list');
    list.id = 'ui-sources-list';
    panel.appendChild(list);

    var foot = make('footer', 'ui-drawer-foot');
    var copy = make('button', '', '复制全部来源');
    copy.type = 'button';
    foot.appendChild(copy);
    panel.appendChild(foot);
    document.body.appendChild(panel);

    // Workbench close button (app.js keeps its own collapse button intact).
    var wpHead = one('#work-panel .wp-head');
    if (wpHead) {
      var wpClose = make('button', 'ui-drawer-close', '×');
      wpClose.type = 'button';
      wpClose.title = '关闭工作台';
      wpClose.id = 'ui-work-close';
      wpHead.appendChild(wpClose);
    }

    // Floating entries in the chat canvas.
    var chatMain = one('#chat-view .chat-main');
    if (chatMain) {
      var tools = make('div', 'ui-top-tools');
      var workBtn = make('button', 'ui-top-btn', '工作台');
      workBtn.type = 'button';
      workBtn.id = 'ui-open-work';
      workBtn.title = '打开工作台';
      var srcBtn = make('button', 'ui-top-btn');
      srcBtn.type = 'button';
      srcBtn.id = 'ui-open-sources';
      srcBtn.title = '查看参考来源';
      srcBtn.appendChild(document.createTextNode('来源'));
      var count = make('span', 'ui-top-count', '0');
      count.id = 'ui-source-count';
      srcBtn.appendChild(count);
      tools.appendChild(workBtn);
      tools.appendChild(srcBtn);
      chatMain.appendChild(tools);
    }

    var sourceSets = {};
    var currentKey = null;
    var latestKey = null;   // newest answer with sources — badge follows this
    var lastCount = 0;

    function markButtons(kind) {
      var wb = one('#ui-open-work');
      var sb = one('#ui-open-sources');
      if (wb) wb.classList.toggle('active', kind === 'work');
      if (sb) sb.classList.toggle('active', kind === 'sources');
    }

    function close() {
      if (document.body.classList.contains('ui-drawer-sources')) set('sources-open', '0');
      document.body.classList.remove('ui-drawer-work', 'ui-drawer-sources');
      panel.setAttribute('aria-hidden', 'true');
      markButtons(null);
    }

    function open(kind) {
      if (kind === 'work') {
        var wp = one('#work-panel');
        if (wp) {
          wp.classList.remove('hidden');
          wp.classList.remove('collapsed');
          var wpBody = one('#wp-body');
          if (wpBody) wpBody.classList.remove('hidden');
        }
      }
      document.body.classList.remove('ui-drawer-work', 'ui-drawer-sources');
      document.body.classList.add(kind === 'work' ? 'ui-drawer-work' : 'ui-drawer-sources');
      panel.setAttribute('aria-hidden', kind === 'sources' ? 'false' : 'true');
      markButtons(kind);
    }

    function renderList(key) {
      var host = one('#ui-sources-list');
      if (!host) return;
      host.innerHTML = '';
      var sources = sourceSets[key] || [];
      if (!sources.length) {
        host.appendChild(make('div', 'ui-sources-empty', '这条回答还没有联网来源。'));
        return;
      }
      sources.forEach(function (src) {
        var row = make('div', 'ui-src-row');
        row.setAttribute('role', 'button');
        row.title = src.url || src.title;
        row.appendChild(make('span', 'ui-src-num', src.num));
        var info = make('div', 'ui-src-info');
        info.appendChild(make('div', 'ui-src-title', src.title));
        var meta = (src.domain ? src.domain + ' · ' : '') + String(src.summary || '').slice(0, 110);
        info.appendChild(make('div', 'ui-src-meta', meta));
        row.appendChild(info);
        var openBtn = make('button', 'ui-src-open', '打开');
        openBtn.type = 'button';
        row.appendChild(openBtn);
        row.addEventListener('click', function (ev) {
          try {
            ev.preventDefault();
            // Reuse app.js's own handler on the hidden original link so external
            // URLs still go through the guarded openExternal channel.
            var original = all('.chat-source-link').filter(function (a) {
              return a.getAttribute('data-cite-id') === src.id;
            })[0];
            if (original) original.click();
            else if (window.ML && ML.openExternal) {
              var p = ML.openExternal(src.url);
              if (p && typeof p.catch === 'function') p.catch(function () {});
            }
          } catch (err) { console.warn('[ui-overlay] open source skipped:', err); }
        });
        host.appendChild(row);
      });
    }

    function showSources(key) {
      currentKey = key;
      // Badge follows whichever answer the user actually opened, so the
      // number on the button always equals the rows in the drawer.
      if (sourceSets[key] && sourceSets[key].length) {
        lastCount = sourceSets[key].length;
        var b = one('#ui-source-count');
        if (b) b.textContent = String(lastCount);
      }
      renderList(key);
      set('sources-open', '1');
      open('sources');
    }

    // Event delegation: survives message re-renders.
    document.addEventListener('click', function (ev) {
      try {
        if (!ev.target || !ev.target.closest) return;
        var hit = ev.target.closest('#ui-open-work, #ui-open-sources, #ui-sources-close, #ui-work-close, .ui-drawer-scrim');
        if (!hit) return;
        if (hit.id === 'ui-open-work') { open('work'); return; }
        if (hit.id === 'ui-open-sources') {
          // 2026-12-18: the badge, the drawer and the inline pill must all read
          // ONE key. Prefer the newest answer's key; never fall back to a stale
          // currentKey from a different (now empty) answer — that produced
          // "来源 12" on the badge while the drawer said "no sources".
          var target = currentKey && sourceSets[currentKey] ? currentKey : latestKey;
          if (target && sourceSets[target] && sourceSets[target].length) showSources(target);
          else { renderList(null); open('sources'); }
          return;
        }
        close();
      } catch (err) { console.warn('[ui-overlay] drawer click skipped:', err); }
    });

    document.addEventListener('keydown', function (ev) {
      if (ev.key === 'Escape') close();
    });

    // Copy-all delegates to the original control when available.
    copy.addEventListener('click', function () {
      try {
        var box = currentKey ? all('.chat-sources').filter(function (b) {
          return b.getAttribute('data-ui-key') === currentKey;
        })[0] : null;
        var originalCopy = box ? one('.chat-sources-copy', box) : null;
        if (originalCopy) { originalCopy.click(); return; }
        var sources = sourceSets[currentKey] || [];
        var lines = sources.map(function (s, i) {
          return '[' + (s.num || i + 1) + '] ' + s.title + '\n' + s.url;
        });
        if (window.ML && ML.copyText && lines.length) {
          var p = ML.copyText(lines.join('\n\n'));
          if (p && typeof p.catch === 'function') p.catch(function () {});
        }
      } catch (err) { console.warn('[ui-overlay] copy sources skipped:', err); }
    });

    drawer = {
      open: open,
      close: close,
      showSources: showSources,
      register: function (key, sources) {
        sourceSets[key] = sources;
        // 2026-12-18: badge must reflect THIS answer, not the largest count
        // ever seen in the session. Math.max made an old 12-source answer keep
        // showing "来源 12" on a later answer that had 7 (or zero) sources.
        // Track the newest non-empty set so badge + drawer + pill agree.
        if (sources && sources.length) {
          latestKey = key;
          lastCount = sources.length;
        }
        var badge = one('#ui-source-count');
        if (badge) badge.textContent = String(lastCount);
        if (get('sources-open', '0') === '1' && !document.body.classList.contains('ui-drawer-work')) {
          // Only auto-restore once: first source batch after a reload.
          if (!drawer.restored) {
            drawer.restored = true;
            showSources(key);
          }
        }
      },
      count: function () { return lastCount; },
      resetCount: function () {
        lastCount = 0;
        latestKey = null;
        currentKey = null;
      }
    };
  }

  /* -------------------------------------------------------- Sources fold --- */
  function setupSources() {
    var root = one('#chat-messages');
    if (!root) return;
    var seq = 0;
    var scheduled = false;

    function process(box) {
      if (!box || box.getAttribute('data-ui-done') === '1') return;
      var links = all('.chat-source-link', box);
      if (!links.length) return;
      box.setAttribute('data-ui-done', '1');
      var key = 's' + (++seq);
      box.setAttribute('data-ui-key', key);

      var sources = links.map(function (a, i) {
        var id = a.getAttribute('data-cite-id') || ('s' + (i + 1));
        var titleEl = one('.cite-title', a);
        var title = (titleEl && titleEl.textContent.trim()) || (a.title || '').split('\n')[0] || a.href || '来源 ' + (i + 1);
        return {
          id: id,
          num: id.replace(/^s/i, '') || String(i + 1),
          title: title,
          url: a.href || '',
          domain: domainOf(a.href),
          summary: a.title || title
        };
      });

      // One small capsule replaces the wall of source cards.
      var pill = make('button', 'ui-source-pill');
      pill.type = 'button';
      pill.setAttribute('aria-label', '查看 ' + sources.length + ' 个参考来源');
      var dots = make('span', 'ui-source-dots');
      sources.slice(0, 3).forEach(function (s) {
        var label = (s.domain || s.title || '?').trim().charAt(0).toUpperCase() || '?';
        dots.appendChild(make('span', 'ui-source-dot', label));
      });
      pill.appendChild(dots);
      pill.appendChild(make('span', '', ' ' + sources.length + ' 个来源'));
      pill.appendChild(make('span', 'ui-source-caret', '▾'));
      box.insertBefore(pill, box.firstChild);
      box.classList.add('ui-collapsed');

      // Give the inline [sN] chips a real, useful tooltip.
      var msg = box.closest ? box.closest('.chat-msg') : null;
      if (msg) {
        all('.md-cite', msg).forEach(function (chip) {
          var cid = (chip.getAttribute('data-cite') || '').toLowerCase();
          var match = sources.filter(function (s) { return s.id.toLowerCase() === cid; })[0];
          if (match) chip.title = '[' + match.num + '] ' + match.title + (match.domain ? ' · ' + match.domain : '');
        });
      }

      if (drawer) drawer.register(key, sources);
    }

    function scan() {
      try { all('.chat-sources', root).forEach(process); }
      catch (err) { console.warn('[ui-overlay] source scan skipped:', err); }
      // 2026-12-18: if the newest assistant turn has NO source box, the badge
      // must drop to 0 instead of showing a stale count from an older answer.
      try {
        var msgs = all('.chat-msg.assistant', root);
        var newest = msgs.length ? msgs[msgs.length - 1] : null;
        var newestHas = !!(newest && one('.chat-sources', newest));
        if (newest && !newestHas) {
          var badge = one('#ui-source-count');
          if (badge) badge.textContent = '0';
          if (drawer) drawer.resetCount();
        }
      } catch (err) { /* cosmetic */ }
    }

    function schedule() {
      if (scheduled) return;
      scheduled = true;
      requestAnimationFrame(function () {
        scheduled = false;
        scan();
      });
    }

    scan();
    try {
      var observer = new MutationObserver(schedule);
      observer.observe(root, { childList: true, subtree: true });
    } catch (err) { /* fallback: scan on chat clicks */ }

    document.addEventListener('click', function (ev) {
      try {
        if (!ev.target || !ev.target.closest) return;
        var pill = ev.target.closest('.ui-source-pill');
        if (!pill) return;
        ev.preventDefault();
        var box = pill.closest ? pill.closest('.chat-sources') : null;
        var key = box && box.getAttribute('data-ui-key');
        if (key && drawer) drawer.showSources(key);
      } catch (err) { console.warn('[ui-overlay] source pill skipped:', err); }
    });
  }

  /* ------------------------------------------------------------ Responsive */
  function setupResponsive() {
    function refresh() {
      try { document.body.classList.toggle('ui-compact', window.innerWidth < 1100); }
      catch (err) { /* purely cosmetic */ }
    }
    window.addEventListener('resize', refresh, { passive: true });
    refresh();
  }

  /* ------------------------------------------------------------------ Boot -- */
  if (!document.body) return;
  document.body.classList.add('ui-overlay-active');

  safe('fps', hideFps);
  safe('detailed-settings', setupDetailedSettings);
  safe('vram-tooltip', setupVramTooltip);
  safe('drawers', setupDrawers);
  safe('sources', setupSources);
  safe('responsive', setupResponsive);
})();
