// model-router.js — automatic complexity routing for the OpenAI-compatible API.
// Pure logic, no Electron / network dependency, so it is unit-testable directly.
//
// Goal: API callers (Cherry Studio / Continue / Cursor) configure ONE endpoint
// and never think about which model answers. Simple turns go to a fast/cheap
// target; complex turns go to a strong target. Switching is transparent.
//
// v2.6.6-deep additions:
//   - estimateTokens(): rough token count used for routing + dashboard hints
//   - routeDecision(): primary + fallback chain, header overrides, reason codes
//   - createHealth(): circuit breaker so a dead provider is skipped for 60s
//   - renderSkill(): {{input}} / {{args.x}} / {{date}} / {{skill:name}} templates

const ENGINE_TARGET = '__engine__';
const FAILOVER_COOLDOWN_MS = 60000;
const FAILOVER_THRESHOLD = 2;

// Strong-task signals. Counting is intentionally generous: it is cheaper to
// over-route a borderline prompt to the strong model than to under-serve it.
const STRONG_RE = /(分析|推理|逐步|一步步|证明|推导|对比|比较|权衡|架构|设计|规划|重构|调试|优化|为什么|如何实现|深入|详细|复杂|reason|step[ -]?by[ -]?step|analy[sz]e|compar(e|ison)|architect|refactor|debug|optimi[sz]e|prove|derive|trade-?off|explain in depth)/i;
const LIGHT_RE = /^(你好|您好|hi|hello|hey|thanks|thank you|谢谢|在吗|ping|ok|好的|翻译|translate|总结|summarize|几点|现在几点|天气)/i;
const CODE_RE = /(```|\bfunction\b|\bdef\b|\bclass\b|\bselect\b|\bimport\b|\bconst\b|\bpublic\b|<\/?[a-z]+>|;\s*$)/im;

function textOf(messages) {
  let out = '';
  let systemLen = 0;
  let turns = 0;
  for (const m of Array.isArray(messages) ? messages : []) {
    if (!m || typeof m !== 'object') continue;
    turns++;
    const c = typeof m.content === 'string' ? m.content
      : Array.isArray(m.content) ? m.content.map((p) => (p && typeof p.text === 'string' ? p.text : '')).join(' ')
        : '';
    if (!c) continue;
    if (m.role === 'system') systemLen += c.length;
    else out += c + '\n';
  }
  return { text: out, systemLen, turns };
}

// Rough token estimate: CJK characters ~1 token, other characters ~0.28.
// It only drives routing / dashboard hints, never billing or context limits.
function estimateTokens(text) {
  const s = String(text || '');
  const cjk = (s.match(/[\u3400-\u9fff\u3040-\u30ff]/g) || []).length;
  return Math.ceil(cjk + (s.length - cjk) * 0.28);
}

// classify(messages, threshold) -> { tier, score, signals, tokens, reason }
// tier is 'fast' or 'strong'. threshold defaults to 3 (score >= -> strong).
function classify(messages, threshold) {
  const { text, systemLen, turns } = textOf(messages);
  const len = text.length;
  const tokens = estimateTokens(text);
  let score = 0;
  const signals = [];
  if (len > 4000) { score += 3; signals.push('long'); }
  else if (len > 1500) { score += 2; signals.push('medium-long'); }
  else if (len > 600) { score += 1; signals.push('medium'); }
  // Count DISTINCT strong-signal hits so a prompt dense with reasoning verbs
  // scores higher than one that merely mentions a single keyword in passing.
  const strongHits = new Set();
  let sm;
  const strongScan = new RegExp(STRONG_RE.source, 'ig');
  while ((sm = strongScan.exec(text))) strongHits.add(sm[0].toLowerCase());
  if (strongHits.size) {
    score += Math.min(4, 1 + strongHits.size);
    signals.push('reasoning');
  }
  if (CODE_RE.test(text)) { score += 2; signals.push('code'); }
  if (turns > 6) { score += 1; signals.push('multi-turn'); }
  if (systemLen > 500) { score += 1; signals.push('system'); }
  if (LIGHT_RE.test(text.trim()) && len < 200) { score -= 2; signals.push('light'); }
  // Very long prompts are strong even when wording is simple.
  if (tokens > 3000) { score += 2; signals.push('tokens'); }
  if (score < 0) score = 0;
  const th = Number.isFinite(Number(threshold)) ? Number(threshold) : 3;
  return {
    tier: score >= th ? 'strong' : 'fast',
    score, signals, tokens,
    reason: signals.length ? signals.join('+') : 'default',
  };
}

// normalizeRouter(raw) -> a safe, validated config object.
// fast/strong target values are either '__engine__' or a provider id string.
// `fallback` is tried when the primary provider is unavailable; default is
// the local engine. `overrides` allows per-client forced targets.
function normalizeRouter(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const cleanTarget = (v) => {
    const s = String(v || '').trim();
    return s || ENGINE_TARGET;
  };
  let threshold = Number(r.threshold);
  if (!Number.isFinite(threshold)) threshold = 3;
  threshold = Math.max(1, Math.min(10, Math.round(threshold)));
  const overrides = Object.create(null);
  if (r.overrides && typeof r.overrides === 'object') {
    for (const k of Object.keys(r.overrides).slice(0, 30)) {
      const v = cleanTarget(r.overrides[k]);
      if (v) overrides[k.slice(0, 40)] = v;
    }
  }
  return {
    enabled: r.enabled === true,
    fast: cleanTarget(r.fast),
    strong: cleanTarget(r.strong),
    fallback: cleanTarget(r.fallback || ENGINE_TARGET),
    threshold,
    overrides,
  };
}

// resolveTarget(router, tier, providers) -> { kind, id, model, label }
// providers: array of configured provider objects {id, name, model}.
// Falls back to the built-in engine when config is missing/invalid.
function resolveTarget(router, tier, providers, health) {
  const cfg = normalizeRouter(router);
  const selected = tier === 'strong' ? cfg.strong : cfg.fast;
  return targetById(selected, providers, health);
}

function targetById(selected, providers, health) {
  if (!selected || selected === ENGINE_TARGET) {
    return { kind: 'engine', id: '', model: '', label: 'local engine' };
  }
  const list = Array.isArray(providers) ? providers : [];
  const p = list.find((x) => x && String(x.id) === selected);
  if (!p) {
    // Config points at a provider that no longer exists: degrade to engine
    // instead of failing the request outright.
    return { kind: 'engine', id: '', model: '', label: 'local engine' };
  }
  const degraded = health && typeof health.available === 'function' && !health.available(selected);
  return {
    kind: 'provider',
    id: String(p.id),
    model: String(p.model || 'local'),
    label: String(p.name || p.id) + (degraded ? ' (circuit open)' : ''),
    degraded: !!degraded,
  };
}

// routeDecision(messages, cfg, providers, opts) ->
//   { tier, score, signals, reason, primary, chain, override, tokens }
// opts: { forceTier: 'fast'|'strong', forceTarget: provider id|'__engine__',
//         client: string, health: health object }
// The chain always ends at the local engine, so a dead cloud provider can
// never take the endpoint down.
function routeDecision(messages, cfg, providers, opts) {
  const o = opts && typeof opts === 'object' ? opts : {};
  const c = classify(messages, cfg && cfg.threshold);
  let tier = c.tier;
  let override = '';
  if (o.forceTier === 'fast' || o.forceTier === 'strong') {
    tier = o.forceTier;
    override = 'tier:' + tier;
  }
  const list = Array.isArray(providers) ? providers : [];
  let primaryId = tier === 'strong' ? (cfg && cfg.strong) : (cfg && cfg.fast);
  const cfgNorm = normalizeRouter(cfg);
  if (o.client && cfgNorm.overrides[o.client]) {
    primaryId = cfgNorm.overrides[o.client];
    override = 'client:' + o.client;
  }
  if (o.forceTarget) {
    const ft = String(o.forceTarget).trim();
    if (ft === ENGINE_TARGET || list.some((p) => p && String(p.id) === ft)) {
      primaryId = ft;
      override = 'target:' + ft;
    }
  }
  const primary = targetById(primaryId, list, o.health);
  const chain = [primary];
  const seen = new Set([primary.kind === 'provider' ? primary.id : ENGINE_TARGET]);
  const fallbackId = cfgNorm.fallback || ENGINE_TARGET;
  for (const id of [fallbackId, ENGINE_TARGET]) {
    if (seen.has(id)) continue;
    seen.add(id);
    chain.push(targetById(id, list, o.health));
  }
  return {
    tier, score: c.score, signals: c.signals, reason: c.reason,
    tokens: c.tokens, primary, chain, override,
  };
}

// createHealth() — small circuit breaker. A provider with 2 consecutive
// transport failures is skipped for 60 seconds, then half-open automatically.
function createHealth() {
  const state = Object.create(null);
  return {
    record(id, ok) {
      const key = String(id || '');
      if (!key) return;
      const s = state[key] || { fails: 0, until: 0 };
      if (ok) { s.fails = 0; s.until = 0; }
      else {
        s.fails++;
        if (s.fails >= FAILOVER_THRESHOLD) s.until = Date.now() + FAILOVER_COOLDOWN_MS;
      }
      state[key] = s;
    },
    available(id) {
      const s = state[String(id || '')];
      return !s || !s.until || s.until <= Date.now();
    },
    snapshot() {
      const out = Object.create(null);
      for (const k of Object.keys(state)) out[k] = { fails: state[k].fails, until: state[k].until };
      return out;
    },
    reset() { Object.keys(state).forEach((k) => delete state[k]); },
  };
}

// skillModel(skill) -> virtual model id exposed via /v1/models.
function skillModel(skill) {
  const name = String((skill && skill.name) || '').trim() || 'skill';
  return 'skill:' + name;
}

// findSkill(skills, modelOrId) -> matching skill or null.
// Accepts 'skill:合同审查', '合同审查' or an explicit id.
function findSkill(skills, modelOrId) {
  const raw = String(modelOrId || '').trim();
  if (!raw) return null;
  const key = raw.toLowerCase();
  const list = Array.isArray(skills) ? skills : [];
  for (const s of list) {
    if (!s || typeof s !== 'object') continue;
    if (skillModel(s).toLowerCase() === key) return s;
    if (String(s.id || '').toLowerCase() === key && s.id) return s;
  }
  const name = key.startsWith('skill:') ? key.slice(6).trim() : key;
  for (const s of list) {
    if (s && String(s.name || '').trim().toLowerCase() === name) return s;
  }
  return null;
}

// renderSkill(prompt, ctx) — expand template variables in a skill prompt.
//   {{input}}          latest user text
//   {{args.name}}      caller-supplied argument (X-ModelLodge-Args JSON)
//   {{date}} {{time}}  local date / time
//   {{skill:名称}}      another skill's prompt (composable workflows, max 4 deep)
// Cycles are cut off with an empty string so a self-referencing skill cannot
// hang the API server.
function renderSkill(prompt, ctx) {
  const c = ctx && typeof ctx === 'object' ? ctx : {};
  const args = c.args && typeof c.args === 'object' ? c.args : {};
  const skills = Array.isArray(c.skills) ? c.skills : [];
  const depth = Number(c.depth) || 0;
  const visited = Array.isArray(c.visited) ? c.visited : [];
  let out = String((prompt && prompt.prompt) || prompt || '');
  const now = new Date();
  out = out.replace(/\{\{input\}\}/gi, () => String(c.input || ''));
  out = out.replace(/\{\{args\.([a-z0-9_\u4e00-\u9fa5]+)\}\}/gi, (all, key) => {
    const v = args[key];
    return v === undefined || v === null ? '' : String(v);
  });
  out = out.replace(/\{\{date\}\}/gi, now.toLocaleDateString('zh-CN'));
  out = out.replace(/\{\{time\}\}/gi, now.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' }));
  if (depth >= 4) return out;
  out = out.replace(/\{\{skill:([^}]+)\}\}/gi, (all, name) => {
    const nested = findSkill(skills, String(name).trim());
    if (!nested) return '';
    const key = skillModel(nested).toLowerCase();
    if (visited.includes(key)) return '';
    return renderSkill(nested.prompt, Object.assign({}, c, {
      depth: depth + 1, visited: visited.concat([key]),
    }));
  });
  return out;
}

// injectSkill(messages, skill, ctx) -> new messages array with the rendered
// skill prompt as the first system message. Caller's own messages stay intact.
function injectSkill(messages, skill, ctx) {
  const base = Array.isArray(messages) ? messages.slice() : [];
  const prompt = renderSkill(skill && skill.prompt, ctx);
  if (!prompt.trim()) return base;
  const systems = base.filter((m) => m && m.role === 'system');
  if (systems.some((m) => String(m.content || '').trim() === prompt.trim())) return base;
  return [{ role: 'system', content: prompt }].concat(base);
}

module.exports = {
  ENGINE_TARGET, FAILOVER_COOLDOWN_MS, FAILOVER_THRESHOLD,
  estimateTokens, classify, normalizeRouter, resolveTarget, routeDecision, createHealth,
  skillModel, findSkill, renderSkill, injectSkill,
};
