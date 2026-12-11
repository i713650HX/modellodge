// crash-followup.js — next-launch handling for locally recorded crash reports.
//
// The app never uploads anything. On a launch following an abnormal exit it
// opens a pre-filled GitHub Issue draft in the user's browser, and only the
// user's own click on Submit sends data.
//
// All side effects are injected on purpose: this module is exercised by
// crash-draft-e2e.js in plain node (no Electron binary required).
//
// Two rules that used to be violated:
//   1. `shell.openExternal` is async — a failed open must NOT be marked as
//      drafted, or the report is silently lost forever.
//   2. One report per URL — a combined body with Chinese text blows past the
//      OS/browser URL limit after percent-encoding.

const MAX_DRAFTS = 3;

async function runCrashFollowup(opts) {
  const o = opts || {};
  const crashReport = o.crashReport;
  const shell = o.shell;
  const logger = o.logger || { warn() {}, error() {} };
  const getWindows = typeof o.getWindows === 'function' ? o.getWindows : () => [];
  const settings = o.settings || {};

  const notify = (channel, payload) => {
    for (const w of getWindows()) {
      try { w.webContents.send(channel, payload); } catch (_) {}
    }
  };

  if (settings.autoCrashIssue !== false && crashReport && shell) {
    // Only reports that actually carry diagnostic value get a browser draft.
    // A forced kill / abnormal-exit with no stack (e.g. the app was stopped
    // during a silent update) produces a half-empty draft that is pure noise —
    // keep it in the LOCAL log but never harass the user with it on launch.
    // Real crashes (uncaughtException, renderer/gpu gone, any report with a
    // stack) still open a draft exactly as before.
    const worthDrafting = (r) => {
      if (!r || r.draftOpened || r.reported) return false;
      if (r.type === 'abnormal-exit' && !(r.stack && String(r.stack).trim())) return false;
      return true;
    };
    const pending = crashReport.list()
      .filter(worthDrafting)
      .slice(0, MAX_DRAFTS);
    const opened = [];
    for (const r of pending) {
      try {
        await shell.openExternal(crashReport.issueUrl([r]));
        opened.push(r.id);
      } catch (e) {
        // Keep draftOpened=false: the next launch retries, and the renderer
        // still gets the ordinary "found a crash report" notice.
        try { logger.warn('auto crash draft open failed for ' + r.id, e); } catch (_) {}
      }
    }
    if (opened.length) {
      crashReport.markDraftOpened(opened);
      notify('crash-draft-opened', { count: opened.length });
      return { opened, fallback: false };
    }
  }

  notify('crash-found');
  return { opened: [], fallback: true };
}

module.exports = { runCrashFollowup, MAX_DRAFTS };
