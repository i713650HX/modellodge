'use strict';

// Global memory: a small set of stable facts that persist across every chat
// session. Unlike the knowledge base (systematic documents, retrieved on
// demand), memory is for the few things that are always true about the user:
// name, role, preferences, standing constraints. Budget-capped injection keeps
// it from eating a small local model's context window.

const MAX_FACTS = 200;
const MAX_TEXT = 500;        // per fact
const DEFAULT_BUDGET = 800;  // chars injected per turn

function normalizeMemory(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  let facts = Array.isArray(src.facts) ? src.facts : [];
  const seen = new Set();
  facts = facts
    .filter((f) => f && typeof f.text === 'string' && f.text.trim())
    .map((f) => ({
      id: typeof f.id === 'string' && f.id ? f.id : 'm-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6),
      text: String(f.text).trim().slice(0, MAX_TEXT),
      tag: typeof f.tag === 'string' ? f.tag.trim().slice(0, 24) : '',
      pinned: !!f.pinned,
      enabled: f.enabled !== false,
      hits: Number.isFinite(f.hits) && f.hits > 0 ? Math.floor(f.hits) : 0,
      createdAt: Number.isFinite(f.createdAt) ? f.createdAt : Date.now(),
      updatedAt: Number.isFinite(f.updatedAt) ? f.updatedAt : Date.now(),
    }))
    .filter((f) => {
      const key = f.text.toLowerCase();
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .slice(0, MAX_FACTS);
  const budget = Number.isFinite(src.budget) && src.budget >= 100
    ? Math.min(4000, Math.floor(src.budget))
    : DEFAULT_BUDGET;
  return {
    facts,
    budget,
    enabled: src.enabled !== false,
  };
}

function emptyMemory() {
  return normalizeMemory({ facts: [], budget: DEFAULT_BUDGET, enabled: true });
}

// Relevance: pinned first, then facts whose words overlap the question, then
// hit count, then recency. Pure lexical scoring — no embedding model needed.
function scoreFact(fact, question) {
  let score = fact.pinned ? 1000 : 0;
  if (question) {
    const q = String(question).toLowerCase();
    const words = new Set(q.split(/[^\p{L}\p{N}]+/u).filter((w) => w.length >= 2));
    const text = fact.text.toLowerCase();
    for (const w of words) if (text.includes(w)) score += 10;
  }
  score += Math.min(50, fact.hits);
  return score;
}

function selectFacts(memory, question, budgetOverride) {
  const m = normalizeMemory(memory);
  if (!m.enabled) return [];
  const budget = Number.isFinite(budgetOverride) ? budgetOverride : m.budget;
  const ranked = m.facts
    .filter((f) => f.enabled)
    .map((f) => ({ f, score: scoreFact(f, question) }))
    .sort((a, b) => b.score - a.score || b.f.updatedAt - a.f.updatedAt);
  const out = [];
  let used = 0;
  for (const { f } of ranked) {
    const remain = budget - used;
    if (remain <= 8) break;
    const cost = f.text.length + 8;
    if (cost <= remain) {
      out.push(f);
      used += cost;
    } else {
      // A single pinned/long fact can exceed the whole budget. Truncate it to
      // what fits rather than blowing the cap — a giant memory defeats the
      // purpose of a budget on a small local model.
      const slice = f.text.slice(0, Math.max(1, remain - 8));
      out.push({ ...f, text: slice, truncated: true });
      used = budget;
      break;
    }
    if (used >= budget) break;
  }
  return out;
}

// Renders the system-prompt block. Kept terse: small local models follow short
// instruction blocks far better than long ones.
function renderMemory(memory, question) {
  const facts = selectFacts(memory, question);
  if (!facts.length) return '';
  const lines = facts.map((f) => '- ' + f.text);
  return '【长期记忆 · 这些是关于用户的稳定事实，回答时自然采纳，除非与当前对话冲突】\n' + lines.join('\n');
}

function addFact(memory, text, opts) {
  const m = normalizeMemory(memory);
  const clean = String(text || '').trim().slice(0, MAX_TEXT);
  if (!clean) return { ok: false, error: 'empty', memory: m };
  const o = opts || {};
  const dup = m.facts.find((f) => f.text.toLowerCase() === clean.toLowerCase());
  if (dup) {
    dup.text = clean;
    dup.enabled = true;
    dup.updatedAt = Date.now();
    if (o.tag) dup.tag = String(o.tag).trim().slice(0, 24);
    if (typeof o.pinned === 'boolean') dup.pinned = o.pinned;
    return { ok: true, memory: normalizeMemory(m), id: dup.id, updated: true };
  }
  if (m.facts.length >= MAX_FACTS) return { ok: false, error: 'limit', memory: m };
  const id = 'm-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6);
  m.facts.unshift({
    id, text: clean,
    tag: o.tag ? String(o.tag).trim().slice(0, 24) : '',
    pinned: !!o.pinned, enabled: true, hits: 0,
    createdAt: Date.now(), updatedAt: Date.now(),
  });
  return { ok: true, memory: normalizeMemory(m), id, updated: false };
}

function updateFact(memory, id, patch) {
  const m = normalizeMemory(memory);
  const f = m.facts.find((x) => x.id === id);
  if (!f) return { ok: false, error: 'not_found', memory: m };
  const p = patch || {};
  if (typeof p.text === 'string' && p.text.trim()) f.text = p.text.trim().slice(0, MAX_TEXT);
  if (typeof p.tag === 'string') f.tag = p.tag.trim().slice(0, 24);
  if (typeof p.pinned === 'boolean') f.pinned = p.pinned;
  if (typeof p.enabled === 'boolean') f.enabled = p.enabled;
  f.updatedAt = Date.now();
  return { ok: true, memory: normalizeMemory(m) };
}

function deleteFact(memory, id) {
  const m = normalizeMemory(memory);
  m.facts = m.facts.filter((f) => f.id !== id);
  return { ok: true, memory: normalizeMemory(m) };
}

function bumpHits(memory, ids) {
  const m = normalizeMemory(memory);
  const set = new Set(ids || []);
  for (const f of m.facts) if (set.has(f.id)) f.hits += 1;
  return m;
}

function exportMemory(memory) {
  const m = normalizeMemory(memory);
  return JSON.stringify({ format: 'modellodge-memory', version: 1, ...m }, null, 2);
}

function importMemory(text) {
  let parsed;
  try { parsed = JSON.parse(String(text || '')); }
  catch (_) { return { ok: false, error: 'invalid_json' }; }
  const raw = parsed && parsed.facts ? parsed.facts : (Array.isArray(parsed) ? parsed : null);
  if (!raw) return { ok: false, error: 'no_facts' };
  const merged = normalizeMemory(emptyMemory());
  const seen = new Set();
  for (const item of raw) {
    if (!item || typeof item.text !== 'string' || !item.text.trim()) continue;
    const key = item.text.trim().toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const r = addFact(merged, item.text, { tag: item.tag, pinned: item.pinned });
    if (r.ok) merged.facts = r.memory.facts;
    if (merged.facts.length >= MAX_FACTS) break;
  }
  return { ok: true, memory: normalizeMemory(merged), count: merged.facts.length };
}

const MemoryStore = {
  MAX_FACTS, MAX_TEXT, DEFAULT_BUDGET,
  normalizeMemory, emptyMemory, scoreFact, selectFacts, renderMemory,
  addFact, updateFact, deleteFact, bumpHits, exportMemory, importMemory,
};

if (typeof module !== 'undefined' && module.exports) module.exports = MemoryStore;
// Browser (renderer) context: expose the same pure helpers for the memory UI
// and for budget-capped prompt injection, without duplicating the logic.
if (typeof window !== 'undefined') window.MemoryStore = MemoryStore;
