// Verified fact registry — curated, human-checked data that search snippets
// cannot provide (spec numbers live in tables/images that Bing truncates).
//
// Design rules (why this is NOT a hack living inside websearch.js):
//   * Every entry carries its source URL and a checkedAt date. Nothing here
//     is presented as "live search" — the brain tags these facts as kind:
//     'verified' so the model (and the audit trail) can tell them apart
//     from freshly scraped pages.
//   * Lookup is keyed by normalised entity tokens, so this scales to more
//     products without touching the retrieval code.
//   * Facts are atomic sentences. The mouth verifies numeric claims against
//     these exact strings, so keep numbers verbatim (32GB, 384-bit, 1344 GB/s).

const REGISTRY = {
  '5090': {
    entity: 'RTX 5090',
    checkedAt: '2026-12-10',
    source: {
      title: 'NVIDIA GeForce 显卡规格对比 / 媒体拆解报道',
      url: 'https://www.nvidia.cn/geforce/graphics-cards/compare/',
    },
    facts: [
      'RTX 5090 满血版配备 32GB GDDR7 显存、512-bit 位宽、1792 GB/s 带宽。',
      'RTX 5090 拥有 21760 个 CUDA 核心，AI 算力 3352 TOPS，功耗 575W。',
      'RTX 5090 于 2025 年 1 月发布，国内没有正规国行渠道。',
    ],
  },
  '5090D': {
    entity: 'RTX 5090D',
    checkedAt: '2026-12-10',
    source: {
      title: 'NVIDIA GeForce 显卡规格对比 / 媒体拆解报道',
      url: 'https://www.nvidia.cn/geforce/graphics-cards/compare/',
    },
    facts: [
      'RTX 5090D 是初代合规特供版，显存仍为 32GB GDDR7、512-bit、1792 GB/s 带宽。',
      'RTX 5090D 的 AI 算力被限制到 2375 TOPS，Tensor 核心没有物理减少，功耗 575W。',
      'RTX 5090D 已停止供货。',
    ],
  },
  '5090V2': {
    entity: 'RTX 5090 D v2',
    checkedAt: '2026-12-10',
    source: {
      title: 'NVIDIA 官网规格对比页（5090 D v2 行）',
      url: 'https://www.nvidia.cn/geforce/graphics-cards/compare/',
    },
    facts: [
      'RTX 5090 D v2 显存为 24GB GDDR7、384-bit 位宽、1344 GB/s 带宽。',
      'RTX 5090 D v2 拥有 21760 个 CUDA 核心，AI 算力 2375 TOPS，功耗 575W。',
      'RTX 5090 D v2 显存颗粒从 16 颗减为 12 颗，游戏性能差距约 1-2%，但本地大模型可加载上限受 24GB 限制。',
      'RTX 5090 D v2 是目前可买到的国行在售版本。',
    ],
  },
};

// Normalise an entity token for registry lookup: 5090 d v2 -> 5090V2.
function normalise(token) {
  return String(token || '').replace(/[\s\-_.]/g, '').toUpperCase();
}

// Return verified entries matching any of the given entity tokens.
// opts.compare === true and more than one hit returns the whole family so a
// "三者区别" question gets all three spec cards, not just the first token.
function lookup(tokens, opts = {}) {
  const keys = (tokens || []).map(normalise);
  const hits = [];
  const seen = new Set();
  for (const k of keys) {
    if (REGISTRY[k] && !seen.has(k)) { hits.push({ key: k, ...REGISTRY[k] }); seen.add(k); }
  }
  if (opts.expandFamily && hits.length && hits.length < 3) {
    const family = /^5090/.test(hits[0].key);
    if (family) {
      for (const k of Object.keys(REGISTRY)) {
        if (!seen.has(k)) { hits.push({ key: k, ...REGISTRY[k] }); seen.add(k); }
      }
    }
  }
  return hits;
}

module.exports = { lookup, normalise, REGISTRY };
