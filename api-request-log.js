// api-request-log.js — in-memory ring buffer of API requests for the live
// request dashboard. Pure logic, unit-testable. Nothing is uploaded or sent
// off this machine; the optional CSV export is the only way data leaves it.
//
// v2.6.6-deep: filters, latency percentiles, timeline buckets, per-model /
// per-skill counts, error reasons and CSV export.

const MAX_ENTRIES = 500;

let entries = [];
let seq = 0;

function clientFromUA(ua) {
  const s = String(ua || '');
  if (/cherry\s?studio/i.test(s)) return 'Cherry Studio';
  if (/continue/i.test(s)) return 'Continue';
  if (/cursor/i.test(s)) return 'Cursor';
  if (/cline|roo\s?code/i.test(s)) return 'Cline';
  if (/lm\s?studio/i.test(s)) return 'LM Studio';
  if (/postman/i.test(s)) return 'Postman';
  if (/^curl/i.test(s)) return 'curl';
  if (/python-requests|python-httpx|openai|node-fetch|undici/i.test(s)) return 'SDK';
  if (/mozilla|chrome|edg|safari/i.test(s)) return 'Browser';
  return s ? 'Other' : 'Unknown';
}

function shortPrompt(messages) {
  for (let i = (messages || []).length - 1; i >= 0; i--) {
    const m = messages[i];
    if (!m || m.role !== 'user') continue;
    const c = typeof m.content === 'string' ? m.content
      : Array.isArray(m.content) ? m.content.map((p) => (p && p.text) || '').join(' ') : '';
    const one = String(c || '').replace(/\s+/g, ' ').trim();
    if (one) return one.slice(0, 120);
  }
  return '';
}

// start(rec) -> entry with an id + start time. `rec` carries request metadata.
function start(rec) {
  const r = rec && typeof rec === 'object' ? rec : {};
  seq++;
  const entry = {
    id: seq,
    at: Date.now(),
    method: String(r.method || 'POST'),
    path: String(r.path || ''),
    client: clientFromUA(r.userAgent),
    ip: String(r.ip || ''),
    model: String(r.model || ''),
    prompt: shortPrompt(r.messages),
    tier: String(r.tier || ''),
    route: String(r.route || ''),
    routeKind: String(r.routeKind || ''),
    reason: String(r.reason || ''),
    score: Number(r.score) || 0,
    tokensEstimated: Number(r.tokensEstimated) || 0,
    skill: String(r.skill || ''),
    attempt: Math.max(1, Number(r.attempt) || 1),
    status: 0,
    ok: false,
    ms: 0,
    promptTokens: 0,
    completionTokens: 0,
    error: '',
    finished: false,
  };
  entries.unshift(entry);
  if (entries.length > MAX_ENTRIES) entries.length = MAX_ENTRIES;
  return entry;
}

// Sanitize error text before it ever reaches the UI/CSV: API keys and bearer
// tokens must never be persisted in a request log.
function safeError(text) {
  return String(text || '')
    .replace(/Bearer\s+[A-Za-z0-9._\-]+/gi, 'Bearer <redacted>')
    .replace(/sk-[A-Za-z0-9._\-]{8,}/g, 'sk-<redacted>')
    .replace(/[\r\n]+/g, ' ')
    .slice(0, 180);
}

// finish(entry, result) -> mutate the entry with the response outcome.
function finish(entry, result) {
  if (!entry) return;
  const r = result && typeof result === 'object' ? result : {};
  entry.status = Number(r.status) || 0;
  entry.ok = !!r.ok;
  entry.ms = Math.max(0, Number(r.ms) || 0);
  entry.promptTokens = Math.max(0, Number(r.promptTokens) || 0);
  entry.completionTokens = Math.max(0, Number(r.completionTokens) || 0);
  entry.attempt = Math.max(1, Number(r.attempt) || entry.attempt);
  entry.error = safeError(r.error);
  entry.finished = true;
}

function list(opts) {
  const o = opts && typeof opts === 'object' ? opts : {};
  let out = entries;
  if (o.client) out = out.filter((e) => e.client === o.client);
  if (o.ok === true) out = out.filter((e) => e.ok);
  if (o.ok === false) out = out.filter((e) => !e.ok);
  if (o.tier) out = out.filter((e) => e.tier === o.tier);
  if (o.route) out = out.filter((e) => e.route === o.route);
  if (o.skill) out = out.filter((e) => e.skill === o.skill);
  if (o.q) {
    const q = String(o.q).toLowerCase();
    out = out.filter((e) => [e.client, e.model, e.route, e.prompt, e.tier, e.error]
      .some((v) => String(v || '').toLowerCase().includes(q)));
  }
  const limit = Math.max(1, Math.min(MAX_ENTRIES, Number(o.limit) || 60));
  return out.slice(0, limit).map((e) => Object.assign({}, e));
}

function percentile(nums, p) {
  if (!nums.length) return 0;
  const arr = nums.slice().sort((a, b) => a - b);
  const idx = Math.min(arr.length - 1, Math.max(0, Math.ceil(arr.length * p) - 1));
  return arr[idx];
}

function stats() {
  const total = entries.length;
  const done = entries.filter((e) => e.finished);
  const ok = done.filter((e) => e.ok).length;
  const fail = done.length - ok;
  const inTok = done.reduce((a, e) => a + e.promptTokens, 0);
  const outTok = done.reduce((a, e) => a + e.completionTokens, 0);
  const msList = done.map((e) => e.ms);
  const ms = msList.length ? Math.round(msList.reduce((a, b) => a + b, 0) / msList.length) : 0;
  const byClient = Object.create(null);
  const byRoute = Object.create(null);
  const byModel = Object.create(null);
  const byTier = Object.create(null);
  const bySkill = Object.create(null);
  for (const e of done) {
    byClient[e.client] = (byClient[e.client] || 0) + 1;
    byRoute[e.route || 'default'] = (byRoute[e.route || 'default'] || 0) + 1;
    byModel[e.model || 'unknown'] = (byModel[e.model || 'unknown'] || 0) + 1;
    if (e.tier) byTier[e.tier] = (byTier[e.tier] || 0) + 1;
    if (e.skill) bySkill[e.skill] = (bySkill[e.skill] || 0) + 1;
  }
  // 12 buckets × 5 minutes = last hour, oldest first.
  const now = Date.now();
  const bucketMs = 5 * 60 * 1000;
  const timeline = Array.from({ length: 12 }, (unused, i) => ({
    at: now - (11 - i) * bucketMs,
    count: 0,
    fail: 0,
  }));
  for (const e of done) {
    const slot = Math.floor((now - e.at) / bucketMs);
    if (slot >= 0 && slot < 12) {
      timeline[11 - slot].count++;
      if (!e.ok) timeline[11 - slot].fail++;
    }
  }
  return {
    total, ok, fail,
    successRate: done.length ? Math.round((ok / done.length) * 100) : 0,
    promptTokens: inTok, completionTokens: outTok,
    totalTokens: inTok + outTok,
    avgMs: ms, p50Ms: percentile(msList, 0.5), p95Ms: percentile(msList, 0.95),
    byClient, byRoute, byModel, byTier, bySkill,
    timeline,
    capacity: MAX_ENTRIES,
  };
}

// CSV export with UTF-8 BOM so Excel opens Chinese text correctly.
function exportCsv(items) {
  const head = ['时间', '调用方', '请求模型', '技能', '路由', '分层', '判定', 'Token入', 'Token出', '耗时ms', '结果', '状态', '错误', '提示词摘要'];
  const cell = (v) => '"' + String(v == null ? '' : v).replace(/"/g, '""') + '"';
  const rows = (Array.isArray(items) ? items : list({ limit: MAX_ENTRIES })).map((e) => [
    new Date(e.at).toLocaleString('zh-CN'), e.client, e.model, e.skill, e.route, e.tier,
    e.reason, e.promptTokens, e.completionTokens, e.ms, e.ok ? 'ok' : 'fail',
    e.status, e.error, e.prompt,
  ].map(cell).join(','));
  return '\ufeff' + head.map(cell).join(',') + '\r\n' + rows.join('\r\n');
}

function clear() {
  entries = [];
  return { ok: true };
}

module.exports = {
  MAX_ENTRIES, clientFromUA, safeError, start, finish, list, stats, exportCsv, clear,
};
