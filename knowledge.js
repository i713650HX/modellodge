// Local knowledge base: chunk documents, index them with TF-IDF, and retrieve
// the most relevant chunks for a question. Everything runs on this machine —
// no embeddings leave the app, no external service is contacted.
//
// Design:
//   - Chinese + English aware tokenizer (CJK bigrams + latin words/numbers).
//   - TF-IDF vectors with cosine similarity; good enough for local doc QA
//     without a heavy vector DB or a separate embedding model.
//   - Index persisted as JSON in userData/knowledge.json so it survives restart.
const fs = require('fs');
const path = require('path');

const CHUNK_CHARS = 700;
const CHUNK_OVERLAP = 120;
const MAX_CHUNKS_PER_DOC = 600;

function indexPath(userData) {
  return path.join(userData, 'knowledge.json');
}

function emptyIndex() {
  return { version: 1, docs: [], chunks: [], df: {} };
}

// Cache the parsed index in memory. Every chat message with the knowledge
// toggle on used to re-read and JSON.parse the whole file synchronously on
// the main process; with a few thousand chunks that is a visible stall.
const indexCache = new Map(); // userData -> { mtimeMs, size, idx }

function load(userData, forWrite) {
  const p = indexPath(userData);
  let st;
  try { st = fs.statSync(p); } catch (_) { indexCache.delete(userData); return emptyIndex(); }
  const hit = indexCache.get(userData);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) {
    // Writers MUST get a private copy: mutating the cached object in place
    // meant a failed save left un-persisted documents in memory, which then
    // looked present on the next read and got baked into a later successful
    // save. Read-only callers keep the shared reference (no clone cost).
    return forWrite ? JSON.parse(JSON.stringify(hit.idx)) : hit.idx;
  }
  try {
    const j = JSON.parse(fs.readFileSync(p, 'utf8'));
    if (!j || !Array.isArray(j.chunks)) { indexCache.delete(userData); return emptyIndex(); }
    indexCache.set(userData, { mtimeMs: st.mtimeMs, size: st.size, idx: j });
    return forWrite ? JSON.parse(JSON.stringify(j)) : j;
  } catch (_) { indexCache.delete(userData); return emptyIndex(); }
}

function save(userData, idx) {
  const p = indexPath(userData);
  // Atomic write: a crash mid-write must not destroy the whole knowledge base.
  const tmp = p + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(idx), 'utf8');
  fs.renameSync(tmp, p);
  try {
    const st = fs.statSync(p);
    indexCache.set(userData, { mtimeMs: st.mtimeMs, size: st.size, idx });
  } catch (_) {}
}

// Tokenizer: latin/digit runs + CJK bigrams (and single CJK chars as fallback).
function tokenize(text) {
  const s = String(text || '').toLowerCase();
  const tokens = [];
  const latin = s.match(/[a-z0-9_]{2,}/g);
  if (latin) tokens.push(...latin);
  const cjkRuns = s.match(/[\u4e00-\u9fff]+/g) || [];
  for (const run of cjkRuns) {
    if (run.length === 1) { tokens.push(run); continue; }
    for (let i = 0; i < run.length - 1; i++) tokens.push(run.slice(i, i + 2));
  }
  return tokens;
}

function chunkText(text) {
  const clean = String(text || '').replace(/\r\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  if (!clean) return [];
  const out = [];
  let start = 0;
  while (start < clean.length && out.length < MAX_CHUNKS_PER_DOC) {
    let end = Math.min(start + CHUNK_CHARS, clean.length);
    if (end < clean.length) {
      // Prefer a paragraph / sentence boundary near the target.
      const window = clean.slice(start, end);
      const split = Math.max(window.lastIndexOf('\n\n'), window.lastIndexOf('。'), window.lastIndexOf('. '));
      if (split > CHUNK_CHARS * 0.5) end = start + split + 1;
    }
    const piece = clean.slice(start, end).trim();
    if (piece) out.push(piece);
    if (end >= clean.length) break;
    start = Math.max(start + 1, end - CHUNK_OVERLAP);
  }
  return out;
}

function rebuildVectors(idx) {
  // Recompute document frequency from all chunk token sets.
  const df = {};
  for (const c of idx.chunks) {
    const seen = new Set(c.tokens || []);
    for (const t of seen) df[t] = (df[t] || 0) + 1;
  }
  idx.df = df;
  const N = Math.max(1, idx.chunks.length);
  for (const c of idx.chunks) {
    const tf = {};
    for (const t of (c.tokens || [])) tf[t] = (tf[t] || 0) + 1;
    const vec = {};
    let norm = 0;
    for (const t of Object.keys(tf)) {
      const idf = Math.log((N + 1) / ((df[t] || 0) + 1)) + 1;
      const w = (1 + Math.log(tf[t])) * idf;
      vec[t] = w;
      norm += w * w;
    }
    norm = Math.sqrt(norm) || 1;
    for (const t of Object.keys(vec)) vec[t] /= norm;
    c.vec = vec;
  }
}

function addDocument(userData, doc) {
  // doc = { name, text, source }
  const idx = load(userData, true);
  const pieces = chunkText(doc.text);
  if (!pieces.length) return { ok: false, error: '文档没有可索引的文字' };
  const docId = 'doc-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8);
  idx.docs.push({
    id: docId,
    name: String(doc.name || '未命名'),
    source: String(doc.source || ''),
    chunks: pieces.length,
    addedAt: Date.now(),
  });
  for (let i = 0; i < pieces.length; i++) {
    idx.chunks.push({
      id: docId + '-' + i,
      docId,
      docName: String(doc.name || '未命名'),
      index: i,
      text: pieces[i],
      tokens: tokenize(pieces[i]),
    });
  }
  if (idx.chunks.length > 20000) {
    // Hard cap to keep the index file small and startup fast.
    const keepIds = new Set(idx.docs.slice(-200).map((d) => d.id));
    idx.chunks = idx.chunks.filter((c) => keepIds.has(c.docId)).slice(-20000);
    idx.docs = idx.docs.filter((d) => keepIds.has(d.id));
  }
  rebuildVectors(idx);
  save(userData, idx);
  return { ok: true, docId, chunks: pieces.length, stats: stats(idx) };
}

function removeDocument(userData, docId) {
  const idx = load(userData, true);
  idx.docs = idx.docs.filter((d) => d.id !== docId);
  idx.chunks = idx.chunks.filter((c) => c.docId !== docId);
  rebuildVectors(idx);
  save(userData, idx);
  return { ok: true, stats: stats(idx) };
}

function clear(userData) {
  const idx = emptyIndex();
  save(userData, idx);
  return { ok: true, stats: stats(idx) };
}

function stats(idx) {
  return {
    docs: (idx.docs || []).length,
    chunks: (idx.chunks || []).length,
    // Full list (newest first). The UI used to silently slice(-20), which made
    // older documents invisible and undeletable. Keep every entry here and let
    // the renderer decide how much to show at once.
    documents: (idx.docs || []).slice().reverse().map((d) => ({
      id: d.id, name: d.name, chunks: d.chunks, addedAt: d.addedAt,
    })),
  };
}

function getStats(userData) {
  return { ok: true, stats: stats(load(userData)) };
}

function queryVectors(idx, question) {
  const qt = tokenize(question);
  if (!qt.length) return [];
  const N = Math.max(1, idx.chunks.length);
  const tf = {};
  for (const t of qt) tf[t] = (tf[t] || 0) + 1;
  const qv = {};
  let qnorm = 0;
  for (const t of Object.keys(tf)) {
    const idf = Math.log((N + 1) / ((idx.df[t] || 0) + 1)) + 1;
    const w = (1 + Math.log(tf[t])) * idf;
    qv[t] = w;
    qnorm += w * w;
  }
  qnorm = Math.sqrt(qnorm) || 1;
  for (const t of Object.keys(qv)) qv[t] /= qnorm;

  const scored = [];
  for (const c of idx.chunks) {
    let dot = 0;
    const vec = c.vec || {};
    for (const t of Object.keys(qv)) {
      if (vec[t]) dot += qv[t] * vec[t];
    }
    if (dot > 0) scored.push({ score: dot, chunk: c });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored;
}

// Retrieve top-k relevant chunks and build a prompt-ready context block.
function retrieve(userData, question, topK) {
  const k = Math.max(1, Math.min(12, Number(topK) || 4));
  const idx = load(userData);
  if (!idx.chunks.length) return { ok: true, context: '', matches: [] };
  const scored = queryVectors(idx, question);
  const top = scored.slice(0, k);
  if (!top.length) return { ok: true, context: '', matches: [] };
  const best = top[0].score || 0;
  // Drop weak matches so unrelated documents don't pollute the prompt.
  const kept = top.filter((s) => s.score >= best * 0.35 && s.score > 0.02);
  const parts = kept.map((s, i) =>
    '【知识库片段 ' + (i + 1) + '｜' + s.chunk.docName + '】\n' + s.chunk.text
  );
  return {
    ok: true,
    context: parts.join('\n\n'),
    matches: kept.map((s) => ({
      name: s.chunk.docName,
      score: Math.round(s.score * 100) / 100,
      // Enough for the UI to show *why* a chunk matched — without this the
      // "检索测试" panel is useless for debugging RAG quality.
      docId: s.chunk.docId,
      index: s.chunk.index,
      text: String(s.chunk.text || '').slice(0, 240),
    })),
  };
}

// Return the stored chunks for one document (for the "inspect segments" UI).
function inspectDocument(userData, docId) {
  const idx = load(userData);
  const chunks = (idx.chunks || [])
    .filter((c) => c.docId === docId)
    .map((c) => ({ index: c.index, text: c.text }));
  const doc = (idx.docs || []).find((d) => d.id === docId);
  return { ok: true, name: doc ? doc.name : '', chunks };
}

module.exports = {
  addDocument, removeDocument, clear, getStats, retrieve, inspectDocument,
  chunkText, tokenize, indexPath,
};
