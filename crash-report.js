// crash-report.js — user-consented crash reports (NOT covert telemetry).
//
// Principles:
//   1. Crashes are ALWAYS recorded locally (structured + sanitized) — local
//      logging is not a privacy issue and is needed to diagnose anything.
//   2. Nothing is ever uploaded automatically. The user must explicitly click
//      "send" — this opens a pre-filled GitHub Issue they review and submit.
//   3. Sanitization strips usernames, home paths, tokens, and any obvious
//      secrets before a report is stored, so even a hand-copied report is safe.
//   4. No prompts, model names, file contents, hardware IDs, or IPs are kept.
const fs = require('fs');
const path = require('path');
const os = require('os');

const ISSUE_URL = 'https://github.com/i713650HX/modellodge/issues/new';
const MAX_REPORTS = 12;

let crashDir = '';
let version = '';
let runningMarker = '';
let knownSecrets = [];

// Main process supplies the decrypted values of every stored credential.
// Exact-string redaction catches custom provider keys that no regex can know.
function setSecretValues(values) {
  knownSecrets = (Array.isArray(values) ? values : [])
    .map((v) => String(v || '').trim())
    .filter((v) => v.length >= 6);
}

function init(userDataDir, appVersion) {
  crashDir = path.join(userDataDir, 'crashes');
  version = String(appVersion || '');
  runningMarker = path.join(crashDir, '.running');
  try { fs.mkdirSync(crashDir, { recursive: true }); } catch (e) {}

  // Detect an abnormal exit from the previous session: the marker is written
  // on every start and removed on a clean quit. If it is still there, the last
  // run was killed (force-quit, OS crash, power loss).
  let abnormal = false;
  try { abnormal = fs.existsSync(runningMarker); } catch (e) {}
  try { fs.writeFileSync(runningMarker, String(Date.now()), 'utf8'); } catch (e) {}

  prune();
  if (abnormal) {
    record('abnormal-exit', { message: '上次运行非正常退出（进程被强制结束或系统崩溃）' });
  }
  return { abnormalExit: abnormal };
}

function cleanExit() {
  try { fs.unlinkSync(runningMarker); } catch (e) {}
}

function sanitize(value) {
  let s = value == null ? '' : String(value);
  // Windows / macOS / Linux user profile paths -> placeholder.
  // Accept mixed/repeated slashes too: escaped text pasted from logs often
  // arrives as "C://Users//name" and must not leak the account name.
  s = s.replace(/[A-Za-z]:[\\/]+Users[\\/]+[^\\/"'\s]+/gi, '<USER>');
  s = s.replace(/[\\/]+Users[\\/]+[^\\/"'\s]+/g, '<USER>');
  s = s.replace(/[\\/]+home[\\/]+[^\\/"'\s]+/g, '<HOME>');
  // Any other drive-absolute path (D:\models\Qwen...gguf) — keep only the
  // final file name so the report stays diagnosable without leaking the
  // user's folder layout. Matches the header promise of "no file contents".
  s = s.replace(/([A-Za-z]:[\\/](?:[^\\/"'\s:*?<>|]+[\\/])+)([^\\/"'\s:*?<>|]+)/g,
    (_m, _dir, base) => '<PATH>/' + base);
  // IPv4 / IPv6 — the header promises IPs are never kept. IPv6 only when it
  // has a '::' collapse or 4+ hex: groups, so "12:34:56" timestamps survive.
  s = s.replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, '<IP>');
  s = s.replace(/\b(?:[0-9a-f]{1,4}:){1,7}:(?:[0-9a-f]{1,4})?(?::[0-9a-f]{1,4})*\b/gi, '<IP6>');
  s = s.replace(/\b(?:[0-9a-f]{1,4}:){7}[0-9a-f]{1,4}\b/gi, '<IP6>');
  // Exact stored credentials (any shape), then a long high-entropy fallback.
  for (const sec of knownSecrets) {
    if (sec && s.indexOf(sec) >= 0) s = s.split(sec).join('<REDACTED>');
  }
  s = s.replace(/\b[A-Za-z0-9_\-]{32,}\b/g, '<REDACTED>');
  // Tokens / keys of common shapes.
  s = s.replace(/\bhf_[A-Za-z0-9]{8,}/g, '<TOKEN>');
  s = s.replace(/\bsk-[A-Za-z0-9]{8,}/g, '<TOKEN>');
  s = s.replace(/\bBearer\s+[A-Za-z0-9._\-]{8,}/gi, 'Bearer <TOKEN>');
  s = s.replace(/(api[_-]?key|token|password)\s*[:=]\s*["']?[A-Za-z0-9._\-]{6,}/gi, '$1=<REDACTED>');
  // Cap size so a runaway stack cannot bloat the bundle.
  return s.slice(0, 8000);
}

function record(type, info) {
  try {
    const err = info && (info.error || info.err);
    const message = sanitize(
      (info && info.message) || (err && err.message) || (typeof info === 'string' ? info : '')
    );
    const stack = sanitize((err && (err.stack || String(err))) || (info && info.stack) || '');
    const report = {
      id: 'crash-' + Date.now() + '-' + Math.random().toString(36).slice(2, 7),
      time: new Date().toISOString(),
      type: sanitize(type || 'error').slice(0, 40),
      version,
      platform: os.platform(),
      arch: os.arch(),
      message: message.slice(0, 1000),
      stack: stack.slice(0, 6000),
      reported: false,
      draftOpened: false,
    };
    fs.writeFileSync(path.join(crashDir, report.id + '.json'), JSON.stringify(report, null, 2), 'utf8');
    prune();
    return report;
  } catch (e) { return null; }
}

function prune() {
  try {
    const files = fs.readdirSync(crashDir)
      .filter((f) => /^crash-.*\.json$/.test(f))
      .map((f) => ({ name: f, mtime: fs.statSync(path.join(crashDir, f)).mtimeMs }))
      .sort((a, b) => b.mtime - a.mtime);
    for (const f of files.slice(MAX_REPORTS)) {
      try { fs.unlinkSync(path.join(crashDir, f.name)); } catch (e) {}
    }
  } catch (e) {}
}

function list() {
  try {
    return fs.readdirSync(crashDir)
      .filter((f) => /^crash-.*\.json$/.test(f))
      .map((f) => {
        try { return JSON.parse(fs.readFileSync(path.join(crashDir, f), 'utf8')); }
        catch (e) { return null; }
      })
      .filter(Boolean)
      .sort((a, b) => (b.time || '').localeCompare(a.time || ''));
  } catch (e) { return []; }
}

function markReported(ids) {
  try {
    const set = new Set(Array.isArray(ids) ? ids : []);
    for (const r of list()) {
      if (!set.has(r.id)) continue;
      const p = path.join(crashDir, r.id + '.json');
      const j = JSON.parse(fs.readFileSync(p, 'utf8'));
      j.reported = true;
      j.draftOpened = true;
      fs.writeFileSync(p, JSON.stringify(j, null, 2), 'utf8');
    }
  } catch (e) {}
}

// Mark that a pre-filled Issue draft was auto-opened on startup. Kept separate
// from `reported` (which means the user actually clicked Submit in the browser):
// this flag only prevents the browser from being opened again next launch.
function markDraftOpened(ids) {
  try {
    const set = new Set(Array.isArray(ids) ? ids : []);
    for (const r of list()) {
      if (!set.has(r.id)) continue;
      const p = path.join(crashDir, r.id + '.json');
      const j = JSON.parse(fs.readFileSync(p, 'utf8'));
      j.draftOpened = true;
      fs.writeFileSync(p, JSON.stringify(j, null, 2), 'utf8');
    }
  } catch (e) {}
}

function clear() {
  try {
    for (const f of fs.readdirSync(crashDir)) {
      if (/^crash-.*\.json$/.test(f)) fs.unlinkSync(path.join(crashDir, f));
    }
  } catch (e) {}
  return { ok: true };
}

// Cap a string by its ENCODED length. One Chinese character becomes 9 chars
// after percent-encoding (%E4%B8%AD), not 3 — a raw char cap still produced a
// 30k URL that Windows ShellExecute silently fails to launch.
function encodeCapped(s, maxEncoded) {
  let out = '';
  for (const ch of String(s || '')) {
    const piece = encodeURIComponent(ch);
    if (out.length + piece.length > maxEncoded) break;
    out += piece;
  }
  return out;
}

// Build a pre-filled GitHub Issue URL. The user reviews and submits it —
// this is explicit consent, not an automatic upload.
function issueUrl(reports) {
  const arr = Array.isArray(reports) ? reports : list();
  const body = [
    '### 崩溃报告（自动生成，已脱敏）',
    '',
    '请在提交前确认下面没有你的私人信息。',
    '',
    '```text',
    arr.map((r) => [
      '时间: ' + (r.time || ''),
      '类型: ' + (r.type || ''),
      '版本: ' + (r.version || ''),
      '系统: ' + (r.platform || '') + ' ' + (r.arch || ''),
      '信息: ' + (r.message || ''),
      '堆栈:\n' + (r.stack || '(无)'),
    ].join('\n')).join('\n\n---\n\n'),
    '```',
    '',
    '复现步骤（请补充）:',
    '1.',
  ].join('\n');
  const title = '[Crash] ' + ((arr[0] && arr[0].type) || '异常退出');
  return ISSUE_URL + '?title=' + encodeCapped(title, 500) + '&body=' + encodeCapped(body, 12000);
}

// ---- In-app feedback window ---------------------------------------------
// The renderer sends only plain text. Everything is re-sanitized here (the
// renderer is untrusted), capped in length, and wrapped in a fixed GitHub
// URL. Nothing is posted by the app: the user reviews and submits in browser.
const FEEDBACK_TYPES = {
  bug: '问题 / Bug',
  idea: '功能建议',
  other: '其他',
};
const FB_LIMITS = { title: 120, detail: 4000, steps: 2000 };

function feedbackIssue(payload, context) {
  const p = payload && typeof payload === 'object' ? payload : {};
  const c = context && typeof context === 'object' ? context : {};
  const kind = Object.prototype.hasOwnProperty.call(FEEDBACK_TYPES, p.type) ? p.type : 'other';
  const plain = (v, max) => sanitize(v == null ? '' : String(v)).slice(0, max);
  const title = plain(p.title, FB_LIMITS.title) || '未命名反馈';
  const detail = plain(p.detail, FB_LIMITS.detail) || '（未填写详细描述）';
  const steps = plain(p.steps, FB_LIMITS.steps);
  const lines = [
    '### 用户反馈（应用内窗口生成）',
    '',
    '提交前请检查下面的内容，删除任何你不希望公开的信息。',
    '',
    '**类型**: ' + FEEDBACK_TYPES[kind],
    '',
    '**详细描述**:',
    '',
    detail,
  ];
  if (steps) lines.push('', '**复现步骤**:', '', steps);
  if (p.includeEnv !== false) {
    lines.push('', '**运行环境**（仅版本/系统，不含路径、模型名、Token 或对话）:', '', '```text');
    for (const key of ['version', 'electron', 'node', 'chrome', 'platform', 'arch']) {
      lines.push(key + ': ' + (c[key] == null ? '-' : plain(c[key], 80)));
    }
    lines.push('```');
  }
  if (p.includeCrashes === true && Array.isArray(c.crashes) && c.crashes.length) {
    lines.push('', '**本机崩溃记录摘要**（仅类型与时间，已脱敏）:', '', '```text');
    for (const r of c.crashes.slice(0, 3)) {
      lines.push(
        '- ' + plain(r && r.time, 40) + ' | ' + plain(r && r.type, 40) + ' | v' + plain(r && r.version, 30)
      );
    }
    lines.push('```');
  }
  lines.push('', '---', '', '作者回复与后续沟通请直接在本 Issue 下进行，谢谢。');
  // Same encoded-length cap as issueUrl(): a 4000-char Chinese detail becomes
  // a 36k URL with a plain slice cap, and shell.openExternal then fails.
  // Keep `body` (the in-app preview) in sync with what actually gets submitted.
  const titleFull = '[' + FEEDBACK_TYPES[kind] + '] ' + title;
  const titleEnc = encodeCapped(titleFull, 500);
  const bodyEnc = encodeCapped(lines.join('\n'), 12000);
  const body = decodeURIComponent(bodyEnc);
  return {
    type: kind,
    title: titleFull,
    body,
    url: ISSUE_URL + '?title=' + titleEnc + '&body=' + bodyEnc,
  };
}

module.exports = {
  init, cleanExit, record, list, markReported, markDraftOpened, clear, issueUrl, sanitize, setSecretValues, ISSUE_URL,
  feedbackIssue, FEEDBACK_TYPES, FB_LIMITS,
};
