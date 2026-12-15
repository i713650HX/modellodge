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
  // ---- Series existence + positioning ONLY ------------------------------
  // These counter "U9 并非官方命名" when search is empty. They deliberately
  // do NOT say which model is "最强" — that changes every generation.
  'ULTRA9': {
    entity: 'Intel Core Ultra 9 系列',
    checkedAt: '2026-12-15',
    source: {
      title: 'Intel 酷睿 Ultra 处理器产品页 / 媒体系列综述',
      url: 'https://www.intel.cn/content/www/cn/zh/processors/core-ultra.html',
    },
    facts: [
      'Intel Core Ultra 9 是英特尔酷睿 Ultra 品牌中的高端系列，定位旗舰级处理器，面向高性能游戏与内容创作。',
      'Core Ultra 9 与 Ultra 7 / Ultra 5 构成英特尔酷睿 Ultra 家族的高低档次划分。',
    ],
  },
  'ULTRA7': {
    entity: 'Intel Core Ultra 7 系列',
    checkedAt: '2026-12-15',
    source: {
      title: 'Intel 酷睿 Ultra 处理器产品页 / 媒体系列综述',
      url: 'https://www.intel.cn/content/www/cn/zh/processors/core-ultra.html',
    },
    facts: [
      'Intel Core Ultra 7 是英特尔酷睿 Ultra 品牌中的中高端系列，定位次于 Ultra 9、高于 Ultra 5。',
      'Core Ultra 7 属于酷睿 Ultra 家族，是移动端与桌面端常见的主流高性能档位。',
    ],
  },
  'COREI9': {
    entity: 'Intel Core i9 系列',
    checkedAt: '2026-12-15',
    source: {
      title: 'Intel 酷睿 i9 处理器产品页 / 媒体系列综述',
      url: 'https://www.intel.cn/content/www/cn/zh/processors/core-i9.html',
    },
    facts: [
      'Intel Core i9 是英特尔酷睿品牌中的高端系列，定位旗舰级桌面与移动处理器。',
      'Core i9 与 Core i7 / Core i5 构成酷睿家族的高低档次划分；i9 是系列代号，不是单一型号。',
    ],
  },
  'RYZEN9': {
    entity: 'AMD Ryzen 9 系列',
    checkedAt: '2026-12-15',
    source: {
      title: 'AMD 锐龙处理器产品页 / 媒体系列综述',
      url: 'https://www.amd.com/zh-cn/processors/ryzen.html',
    },
    facts: [
      'AMD Ryzen 9 是锐龙品牌中的高端系列，定位旗舰级桌面与移动处理器。',
      'Ryzen 9 与 Ryzen 7 / Ryzen 5 构成锐龙家族的高低档次划分；Ryzen 9 是系列代号，不是单一型号。',
    ],
  },
  'RTX50': {
    entity: 'NVIDIA GeForce RTX 50 系列',
    checkedAt: '2026-12-15',
    source: {
      title: 'NVIDIA GeForce 显卡规格对比页 / 媒体系列综述',
      url: 'https://www.nvidia.cn/geforce/graphics-cards/compare/',
    },
    facts: [
      'NVIDIA GeForce RTX 50 系列是英伟达面向游戏与内容创作的消费级显卡系列，覆盖旗舰到主流档次。',
      'RTX 50 系列包括 RTX 5090、RTX 5090 D、RTX 5080 等型号；该系列是代号，具体型号要看完整命名。',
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
        // Only the 5090 family expands; series-positioning entries (ULTRA9,
        // RTX50, ...) are hit by their own canonical token, never as a bonus.
        if (/^5090/.test(k) && !seen.has(k)) { hits.push({ key: k, ...REGISTRY[k] }); seen.add(k); }
      }
    }
  }
  return hits;
}

module.exports = { lookup, normalise, REGISTRY };
