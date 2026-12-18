// search-brain.js — the retrieval "brain" of ModelLodge web search.
//
// Responsibility: turn a natural-language question into a STRUCTURED evidence
// pack that the answer layer (answer-mouth.js) can both write from and verify
// against. It deliberately does NOT produce prose for the user.
//
// Old design (websearch.js rewriteQuery + scoreResult + ad-hoc buildContext)
// mixed query planning, ranking and answer instructions in one blob. Every new
// failure mode needed another regex. This module rebuilds that layer around a
// single contract:
//
//   EvidencePack = {
//     ok, question, intent, entities[], queries[],
//     sources: [{ id, title, url, kind: 'web'|'verified', checkedAt }],
//     facts:   [{ id, text, sourceId }],   // atomic, citable claims
//     gaps:    [],                          // what the evidence did not cover
//     warnings: []
//   }
//
// Transport (proxy / SSRF guard / Bing+DDG parsers) is reused unchanged from
// websearch.js raw primitives. No data is cached to disk; no query is logged.

const websearch = require('./websearch');
const verified = require('./verified-facts');

const CURRENT_YEAR = new Date().getFullYear();

// ---- 1. Intent + entity analysis ------------------------------------------
const COMPARE_RE = /(区别|不同|对比|差别|vs|versus|哪个好|哪款好|相比)/i;
const LATEST_RE = /(最新|最近|今年|新品|发布|上市|现在|目前|排行|排名|最好|推荐|最强|旗舰|哪款)/i;
// Bare series codes ("U9", "i9", "RTX 50") are NOT SKUs: MODEL_RE needs 3-5
// digits and proper[] needs 3+ chars, so they used to extract ZERO entities.
// Keep them in DEDICATED fields — entities[] itself stays untouched so the
// existing SKU gate / gap-fill / primaryCovered / round-robin paths do not move.
const SERIES_RE = /(\b(?:core\s+)?ultra\s*[79]\b|\bi\s?9\b|\bryzen\s*9\b|锐龙\s*9|\brtx\s*50\b|\bu9\b)/gi;
const SPEC_RE = /(参数|规格|显存|带宽|算力|多少|配置|性能)/i;
// A bare model number (5090 / 9800X3D) OR a short prefix + hyphen + token
// (U9-290HXplus). The latter used to be scanned as words only, so the gate
// never saw the compact entity that publishers write as "290HX Plus".
const MODEL_RE = /\b(\d{3,5}(?:[A-Za-z]\d?)*(?:\s*[vV]\d)?)\b|\b([A-Za-z]\d{1,2}-[A-Za-z0-9]{3,})\b/g;
// Suffix/naming concepts ("HX后缀", "290HXplus") are entities in their own
// right. Without this, words[] carried "hx" but entities[] did not, so the
// relevance gate and fact scoring both under-weighted the actual question.
const SUFFIX_RE = /(HX|HXPlus|标压|后缀|命名|缩写)/gi;
const LEAD_RE = /^(?:给我介绍一下|帮我介绍一下|给我讲一下|给我讲讲|帮我讲讲|给我说说|介绍一下|讲一下|说说看|说说|聊一下|请问一下|请问|帮我|告诉我|我想知道|麻烦你?|那个|我想问|问一下|给我)/;
const TAIL_RE = /(?:是什么|什么意思|怎么样|有什么区别|有何区别|的区别|有什么不同|的不同|区别|差别|如何|多少钱|多少|什么时候|有哪些|哪个|哪款|吗|呢|[?？。！!])+$/;
const NOISE_RE = /(最新的?|新品|最好|推荐的?|最强|旗舰|排名|性价比|哪个|哪款|有哪些|怎么样|是什么|现在|目前|今年|消息)/g;
const CATEGORY_RE = /(显卡|手机|电脑|笔记本|cpu|处理器|芯片|相机|耳机|电视|平板|机器人|软件|大模型|汽车|固态硬盘|内存|显示器|键盘|鼠标)/i;

function analyse(question) {
  const q = String(question || '').trim();
  const core = (q.replace(LEAD_RE, '').replace(TAIL_RE, '').replace(/\s+/g, ' ').trim()) || q;
  // "290 HX Plus" / "U9-290 HXPlus" are the same SKU as "290HXPLUS".
  // MODEL_RE only sees adjacent digits+letters, so collapse the spaced
  // spelling for ENTITY EXTRACTION only. `core` itself stays unchanged for
  // query planning — searches still use the user's natural wording.
  const modelCore = core.replace(
    /\b((?:[A-Za-z]\d{1,2}-)?\d{3,5})\s+([A-Za-z]{1,3})\s+(plus)\b|\b((?:[A-Za-z]\d{1,2}-)?\d{3,5})\s+([A-Za-z]{1,3}plus)\b/gi,
    (full, d1, l1, p1, d2, l2) => (d1 ? d1 + l1 + p1 : d2 + l2)
  );
  const entities = [];
  let m;
  MODEL_RE.lastIndex = 0;
  while ((m = MODEL_RE.exec(modelCore))) {
    const raw = m[1] || m[2];
    const t = raw.replace(/\s+/g, '').toUpperCase();
    if (/^(19|20)\d{2}$/.test(t) || t.length < 3) continue;
    if (!entities.includes(t)) entities.push(t);
    if (m[2]) {
      // Keep the full form, the token after the hyphen, the de-hyphenated
      // variant and the short prefix. Norm/gate matching then works whether
      // a page writes "U9-290HXplus", "290HX Plus" or just "290HX".
      const prefix = (m[2].match(/^([A-Za-z]\d{1,2})-/) || [])[1].toUpperCase();
      const body = m[2].slice(prefix.length + 1).toUpperCase();
      for (const v of [body, prefix + body, prefix]) {
        if (v.length >= 2 && !entities.includes(v)) entities.push(v);
      }
    }
  }
  const words = (core.match(/[A-Za-z][A-Za-z0-9+-]{1,}/g) || []).map((w) => w.toLowerCase());
  // 2026-12-14: English proper nouns / tech terms are entities too. Without
  // this "PyTorch 和 TensorFlow 的区别" extracted ZERO entities, fell into the
  // generic branch and searched the raw colloquial sentence — garbage results,
  // then "no evidence" refusal. Capitalised words OR 4+ char lowercase tech
  // tokens (pytorch, tensorflow, redis, kubernetes) become entities.
  const STOP_WORDS = /^(the|and|for|with|what|how|why|which|that|this|from|about|into|uses|using|best|new|are|was|how)$/i;
  const proper = (core.match(/\b[A-Z][A-Za-z0-9+#.]{2,}\b/g) || [])
    .concat((core.match(/\b[a-z][a-z0-9+#.]{3,}\b/g) || []).filter((w) => !STOP_WORDS.test(w)))
    .map((w) => w.toLowerCase());
  for (const w of proper) {
    if (w.length >= 3 && !entities.includes(w)) entities.push(w);
  }
  SUFFIX_RE.lastIndex = 0;
  while ((m = SUFFIX_RE.exec(core))) {
    const t = m[0].toLowerCase();
    if (t && !entities.includes(t)) entities.push(t);
  }
  const cn = core.match(/[\u4e00-\u9fa5]{2,}/g) || [];
  // Series codes are a SEPARATE signal, never appended to entities[]. A
  // concrete SKU ("U9-290HXplus", "RTX 5090") keeps the existing product path
  // unchanged; only family-level questions get these two fields.
  const seriesEntities = [];
  const seriesCanonical = [];
  if (!/\d{3,5}/.test(core.replace(/\s+/g, ''))) {
    const intelContext = /(intel|英特尔|酷睿|cpu|处理器)/i.test(q);
    const carErpContext = /(仰望|用友)/.test(q);
    SERIES_RE.lastIndex = 0;
    while ((m = SERIES_RE.exec(core))) {
      const flat = m[0].replace(/\s+/g, '').toLowerCase();
      let display, canonical;
      if (flat === 'u9') {
        // Bare U9 is ambiguous: only a CPU/Intel context makes it Core Ultra 9.
        if (!intelContext || carErpContext) continue;
        display = 'U9'; canonical = 'ULTRA9';
      } else if (/^(?:core)?ultra9$/.test(flat)) {
        display = 'Ultra 9'; canonical = 'ULTRA9';
      } else if (/^ultra7$/.test(flat)) {
        display = 'Ultra 7'; canonical = 'ULTRA7';
      } else if (/^i9$/.test(flat)) {
        display = 'i9'; canonical = 'COREI9';
      } else if (/^(?:ryzen9|锐龙9)$/.test(flat)) {
        display = 'Ryzen 9'; canonical = 'RYZEN9';
      } else if (/^rtx50$/.test(flat)) {
        display = 'RTX 50'; canonical = 'RTX50';
      } else {
        continue;
      }
      if (!seriesEntities.includes(display)) seriesEntities.push(display);
      if (!seriesCanonical.includes(canonical)) seriesCanonical.push(canonical);
    }
  }
  let intent = 'general';
  if (COMPARE_RE.test(q) && entities.length >= 2) intent = 'compare';
  else if (LATEST_RE.test(q)) intent = 'latest';
  else if (SPEC_RE.test(q) || entities.length) intent = 'spec';

  return {
    question: q,
    core,
    intent,
    entities,
    seriesEntities,
    seriesCanonical,
    words: Array.from(new Set(words)),
    cn,
    category: (core.match(CATEGORY_RE) || [])[0] || '',
    year: (core.match(/\b(?:19|20)\d{2}\b/) || [])[0] || String(CURRENT_YEAR),
  };
}

// ---- 2. Query planning -----------------------------------------------------
// Multiple DIFFERENT angles, never the colloquial sentence alone. This is the
// single highest-impact fix: one colloquial query used to return 给 dictionaries.
function plan(analysis) {
  const out = [];
  const push = (v) => {
    const t = String(v || '').replace(/\s+/g, ' ').trim();
    if (t && !out.includes(t)) out.push(t);
  };
  const { core, entities, intent, category, year, words, seriesEntities } = analysis;
  const brand = words.includes('nvidia') || /英伟达/.test(core) ? '英伟达 ' : '';

  // Three entity classes, three query families. Product tokens carry a real
  // model number (5090 / 290HXPLUS); suffix tokens are naming concepts
  // (hx / 后缀); everything else (pytorch, tensorflow, rtx) is a general
  // concept. "pytorch 参数 显存 带宽" is nonsense and must never be planned.
  const isProduct = (e) => /\d{3,5}/.test(e) || /^(?:RTX|GTX|RX|Radeon|Ultra|Core|Ryzen)[-\s]?\d/i.test(e);
  // Exact match only: "290HXPLUS" is a PRODUCT, not a naming concept.
  const SUFFIX_ENTITY_RE = /^(?:hx|hxplus|后缀|命名|含义|标识|缩写|标压|plus)$/i;
  const BRAND_ENTITY_RE = /^(?:rtx|gtx|rx|nvidia|amd|intel|geforce|ultra|core|ryzen)$/i;
  const productEntities = entities.filter(isProduct);
  const suffixEntities = entities.filter((e) => SUFFIX_ENTITY_RE.test(e));
  // Distinct product tokens only: "U9-290HXPLUS" and "290HXPLUS" are the same
  // product and must not be fired as two identical spec queries.
  const specTokens = productEntities.filter(
    (e, i, arr) => arr.findIndex((x) => normEntity(x) === normEntity(e)) === i
  ).slice(0, 2);
  const suffixQuery = () => {
    const extra = ['后缀', '命名', '含义'].filter((w) => !suffixEntities.some((e) => e.includes(w)));
    return suffixEntities.join(' ') + (extra.length ? ' ' + extra.join(' ') : '');
  };

  // A family-level series code carries no 3-5 digit SKU, so none of the
  // product/suffix families above can anchor a query. Fire CATEGORY-anchored
  // ladder queries first: on cn.bing the FIRST token decides recall, and a
  // brand-led or colloquial shape returns dictionaries / car pages instead
  // of CPU spec tables. Original question still goes last (never alone).
  const hasConcreteSku = productEntities.some((e) => /\d{3,5}/.test(e));
  if (!hasConcreteSku && !suffixEntities.length && seriesEntities && seriesEntities.length) {
    const series = seriesEntities[0];
    if (/^RTX\s*\d/i.test(series) || /显卡|GPU/i.test(core)) {
      push('显卡 性能天梯图 ' + series + ' 系列 ' + year);
      push('显卡 性能天梯图 ' + year + ' ' + series);
      push('显卡 ' + series + ' 旗舰 型号 参数');
    } else {
      push('CPU 天梯图 ' + series + ' ' + year);
      push('CPU 天梯图 ' + year + ' ' + series);
      push('CPU ' + series + ' 旗舰 型号 参数');
      push('CPU ' + series + ' 排行 ' + year);
    }
    push(analysis.question);
    return out.slice(0, 5);
  }

  if (intent === 'compare' && entities.length >= 2) {
    push(entities.join(' ') + ' 区别 对比');
    push(entities.join(' vs '));
    if (productEntities.length >= 2) {
      for (const e of productEntities.slice(0, 2)) push(e + ' 参数 显存 带宽');
    } else {
      if (suffixEntities.length) push(suffixQuery());
      push(entities[0] + ' ' + entities[1] + ' 特点 区别');
    }
  } else {
    // Four angles for any non-compare question: (1) definition, (2) suffix /
    // naming / meaning, (3) specs, (4) comparison. A question with 2+ entities
    // used to fall straight into the core fallback and search nothing but the
    // colloquial sentence — that was the HX / U9 blind spot.
    const focus = productEntities[0] || suffixEntities[0] || entities[0];
    if (focus) {
      push(focus + ' 是什么 特点');
      if (entities.length === 1 && !suffixEntities.length) push(focus + ' 原理 介绍');
    }
    if (suffixEntities.length) push(suffixQuery());
    for (const e of specTokens) push(e + ' 参数 规格');
    const comparable = entities.filter((e) => !BRAND_ENTITY_RE.test(e));
    if (comparable.length >= 2 && !suffixEntities.length) {
      const [a, b] = comparable;
      const na = normEntity(a), nb = normEntity(b);
      // "U9-290HXPLUS" vs "290HXPLUS" are spelling variants, not a comparison.
      if (!na.includes(nb) && !nb.includes(na)) push(a + ' ' + b + ' 区别 对比');
    }
    if (category) {
      const cleaned = core.replace(NOISE_RE, ' ').replace(/\s+/g, ' ').trim();
      if (cleaned) push(cleaned);
      push(brand + category + ' ' + year + (intent === 'latest' ? ' 排行 型号 参数' : ' 型号'));
    } else if (core !== analysis.question && entities.length <= 1) {
      push(core);
      push(core + ' ' + year);
    }
  }
  push(analysis.question); // colloquial original is ALWAYS last, never alone
  return out.slice(0, 5);
}

// ---- 3. Evidence compilation ----------------------------------------------
const JUNK_RE = /(字典|词典|汉典|汉语国学|爱给网|怎么读|拼音|组词|意思与解释|股价|股票|东方财富|雪球|十五五|扩大消费|国务院|发改委|登录|注册|优惠券|立即购买)/i;
// Source-level junk: a page can mention the right token and still be useless
// (AMD driver download pages, CSDN snippets, U9 car/ERP sites). Applied only
// to result gating, never to the shared fact filter.
const SOURCE_JUNK_RE = /(驱动程序|驱动下载|驱动及支持|downloadcenter|HBuilderX|CSDN|仰望U9|用友U9|飞书文档|游久网)/i;
const GOOD_RE = /(评测|对比|参数|规格|显存|带宽|算力|发布|上市|型号|排行|20\d{2})/i;
// Website chrome and mojibake that Bing snippets are full of. Feeding these to
// a 4B model wastes prompt tokens (slower first token) and invites it to copy
// literal navigation junk into the answer. 2026-12-10 9800X3D probe: half the
// "facts" were 无障碍声明 / CPU产品数据中心 / 乱码报价 strings.
const NAV_RE = /(跳至主要内容|无障碍声明|网站声明|产品中心|产品服务|数据中心|云和|主机托管|自适应|嵌入式|软件与|解决方案|关于我们|联系我们|网站地图|知识产权|隐私政策|版权所有|下载中心|支持与服务|汉典|百科)/i;
const MOJIBAKE_RE = /[ÃÂÐÑÒÓÔÕÖØÙÚÛÜÝãâåæçèéêëìíîïðñòóôõöøùúûüýþÿ]{2,}|&[a-z]+;|&#\d+;|[\uFFFD]{2,}/i;

// A concrete model token (290HXPLUS / 13980HX / 5090D) locks the question to
// ONE product. Generic "Nth-gen HX/H/P/U series" pages talk about a family,
// not that product. Without this guard they pass the bare "hx" concept gate
// and poison keyFacts with a wrong generation. Bare suffix questions
// ("14代HX和13代HX区别") have NO concrete model and must stay fully open.
function concreteModelStems(entities) {
  const out = [];
  for (const raw of entities || []) {
    const e = normEntity(raw);
    // Prefix-glued forms ("U9290HXPLUS") are skipped: their real model token
    // is already present as a separate entity ("290HXPLUS").
    const m = e.match(/^(\d{3,5})([A-Z]+)/);
    if (!m) continue;
    const digits = m[1];
    const letters = m[2];
    // Full token plus short digit+letter stems. Pages spell the same SKU
    // "290HX Plus", "290HXPLUS" or "290HX"; all three must match.
    for (const stem of [digits + letters, digits + letters.slice(0, 3),
      digits + letters.slice(0, 2), digits + letters.slice(0, 1)]) {
      if (stem.length >= 4 && !out.includes(stem)) out.push(stem);
    }
  }
  return out;
}

// True only for broad generation/suffix-series prose. A generation number
// AND a series/suffix concept must both be present; a single "14代" or a
// single "HX" in an otherwise on-model page must not trigger the filter.
function isGenericGenerationTalk(s) {
  const text = String(s || '');
  const gen = /(?:第\s*\d{1,2}\s*代|\d{1,2}\s*代|\d{1,2}(?:th|st|nd|rd)\s*gen)/i.test(text);
  const series = /(?:HX|H\s*系列|P\s*系列|U\s*系列|各个系列|后缀|标压|移动端)/i.test(text);
  return gen && series;
}

// Structured relevance gate. A blacklist of junk words can never be complete
// (给字 dictionary sites kept mutating their titles). When the question names
// concrete entities, a page MUST mention one of them in its title/snippet.
// Questions with no entities fall back to the junk blacklist only.
function isRelevantSource(item, analysis) {
  const raw = ((item.title || '') + ' ' + (item.snippet || '')).toLowerCase();
  if (JUNK_RE.test(raw) || SOURCE_JUNK_RE.test(raw)) return false;
  const entities = analysis.entities || [];
  if (!entities.length) return true;
  const words = analysis.words || [];
  // Generation consistency: a page about the wrong generation's HX/H/P/U
  // family is NOT evidence for a locked model, even though it contains "hx".
  // Only fires when the question actually locked a concrete model.
  const modelStems = concreteModelStems(entities);
  if (modelStems.length && !modelStems.some((k) => normEntity(raw).includes(k))
      && isGenericGenerationTalk(raw)) return false;
  // Publishers write "290HX Plus" / "U9-290HX" while the planner produces
  // compact tokens ("290HXPLUS"). Normalise BOTH ends before matching; a
  // digit+letter stem ("290HX") is the fallback when the page omits Plus.
  // Old raw lowercase matching passed only 1/10 U9 results; this passes 9/10.
  const text = normEntity(raw);
  const keys = entities.concat(words).map(normEntity).filter(Boolean);
  const stemMatch = (k) => {
    if (text.includes(k)) return true;
    const stem = (k.match(/^\d{3,5}[A-Z]{1,3}/) || [])[0] || '';
    return stem.length >= 4 && text.includes(stem);
  };
  // Naming questions (HX / 后缀) must mention the naming concept itself, and
  // short prefixes (U9) must not drag in car/ERP pages about a different U9.
  // Generic brand tokens never qualify as evidence on their own.
  const conceptKeys = keys.filter((k) => /^(HX|HXPLUS|后缀|命名|缩写|标压|含义|标识)$/i.test(k));
  if (conceptKeys.length) {
    const medium = keys.filter((k) => k.length >= 3 && !/^(AMD|INTEL|NVIDIA|RTX|GTX|RX|GEFORCE)$/i.test(k));
    return medium.concat(conceptKeys).some(stemMatch);
  }
  const strongKeys = keys.filter((k) => k.length >= 4);
  return (strongKeys.length ? strongKeys : keys).some(stemMatch);
}

// Series-only off-topic guard. A family question ("i9最强") has NO entities[],
// so the shared relevance gate cannot tell a CPU i9 from a car "理想i9". This
// runs ONLY for series questions; concrete-SKU questions (U9-290HXplus) and
// bare-suffix questions keep the existing gate path byte-for-byte unchanged.
function isSeriesOffTopic(item, analysis) {
  if (!(analysis.seriesEntities || []).length) return false;
  const raw = String(item.title || '') + ' ' + String(item.snippet || '');
  if (!/(理想汽车|汽车之家|仰望|用友)/.test(raw)) return false;
  return !/(?:cpu|处理器|intel|英特尔|酷睿|core\s?i9|ultra|ryzen|锐龙|显卡|geforce|rtx)/i.test(raw);
}

function statementId(prefix, n) { return prefix + (n + 1); }

// Turn one page result into atomic facts. Only sentences carrying a number or
// a product token survive — adjectives like "阉割版" alone tell the model
// nothing and invite vague answers.
function factsFromResult(result, entities, sourceId) {
  const text = ((result.title || '') + '。' + (result.snippet || '') + '。' + (result.excerpt || '')).trim();
  const parts = text.split(/[。；;！!?？\n]/);
  const facts = [];
  const strong = entities.slice();
  const modelStems = concreteModelStems(entities);
  for (const part of parts) {
    const s = part.replace(/\s+/g, ' ').trim();
    if (s.length < 10 || s.length > 200) continue;
    if (JUNK_RE.test(s) || NAV_RE.test(s) || MOJIBAKE_RE.test(s)) continue;
    // Second line of defence: even if an off-generation page survived the
    // source gate (cached snippet, late fetch), its family-level intro must
    // not become a citable fact for a locked model.
    if (modelStems.length && !modelStems.some((k) => normEntity(s).includes(k))
        && isGenericGenerationTalk(s)) continue;
    const hasNumber = /\d/.test(s);
    const hasEntity = strong.some((e) => s.toLowerCase().includes(e.toLowerCase()));
    if (!hasNumber && !hasEntity) continue;
    if (GOOD_RE.test(s) || hasEntity) facts.push(s);
    if (facts.length >= 6) break;
  }
  return facts.map((text, i) => ({ id: statementId('f' + sourceId.slice(1) + '-', i), text, sourceId }));
}

function dedupeFacts(facts) {
  const seen = new Set();
  return facts.filter((f) => {
    const key = f.text.replace(/\s|。|,|，/g, '').toLowerCase();
    if (seen.has(key) || key.length < 10) return false;
    seen.add(key);
    return true;
  });
}

// Page-fetch priority: enrichment budget (3 pages) must go to the pages that
// actually answer the question, not to whichever query returned first. This
// was why U9 spent all three fetches on car/ERP pages and PyTorch fetched
// homepages instead of the comparison articles.
function sourceFetchPriority(src, analysis) {
  if (!src || src.kind === 'verified') return -100;
  const text = (String(src.title || '') + ' ' + String(src.snippet || '')).toLowerCase();
  let score = 0;
  for (const e of analysis.entities || []) if (text.includes(String(e).toLowerCase())) score += 2;
  if (/(区别|对比|不同|参数|规格|评测|后缀|命名|含义|specs|vs\b)/i.test(text)) score += 6;
  if ((src.snippet || '').length > 80) score += 2;
  return score;
}

// A product question is NOT successfully answered when none of its model
// tokens appears in any fact — a pool of generic "HX 后缀" articles must not
// be reported as ok=true. Match on the digits+letters stem so "290HX Plus"
// covers the compact "290HXPLUS" entity and its variants.
function primaryCovered(entities, factList) {
  const products = (entities || []).filter((e) => /\d{3,5}/.test(e));
  if (!products.length) return true;
  return products.some((e) => {
    const stem = (normEntity(e).match(/\d{3,5}[A-Z]{0,3}/) || [])[0] || '';
    return stem && (factList || []).some((f) => normEntity(f.text).includes(stem));
  });
}

async function research(question, opts = {}) {
  const analysis = analyse(question);
  const queries = plan(analysis);
  // 2026-12-10: this used to be 26s with SERIAL queries + SERIAL page fetches.
  // On a slow link 3 x 10s + 3 x 3s stacked up before a single token appeared,
  // which is why "介绍一下 9800X3D" took ~1 minute to start answering. Run the
  // queries and the page fetches in parallel. Old budget was
  // opts.totalTimeout || 12000; +2s funds ONE bounded gap-fill round below.
  const deadline = Date.now() + (opts.totalTimeout || 14000);
  const remaining = () => Math.max(1, deadline - Date.now());
  let rounds = 1;

  // Stage A: ALL planned queries in parallel, then merge unique sources.
  const batches = await Promise.all(queries.map((query) => {
    if (Date.now() >= deadline) return Promise.resolve({ ok: false, results: [] });
    // Spec queries are the ones that find "290HX Plus 参数" tables. Give
    // them a SHORT independent budget: one hung provider must not consume
    // the whole 8s window and leave only generic HX-suffix articles.
    const specQuery = /参数|规格|specs|显存|带宽/.test(query);
    return websearch.searchRaw(query, {
      timeout: specQuery ? 3500 : 6000,
      totalTimeout: Math.min(specQuery ? 4500 : 8000, remaining()),
    });
  }));

  const sources = [];
  const facts = [];
  const warnings = [];
  const seenUrl = new Set();
  let anyOk = false;
  const collect = (batch) => {
    if (!batch) return [];
    if (batch.ok) anyOk = true;
    // Cache hits from websearch.searchRaw surface as warnings; forward them
    // to the pack so the UI can label stale-but-fresh-enough material.
    for (const w of batch.warnings || []) if (!warnings.includes(w)) warnings.push(w);
    const added = [];
    for (const item of batch.results || []) {
      const key = item.url.replace(/[?#].*$/, '').toLowerCase();
      if (seenUrl.has(key) || !isRelevantSource(item, analysis) || isSeriesOffTopic(item, analysis)) continue;
      seenUrl.add(key);
      const id = 's' + (sources.length + 1);
      const src = { id, title: item.title, url: item.url, kind: 'web', snippet: item.snippet || '' };
      sources.push(src);
      added.push(src);
    }
    return added;
  };
  collectAll(batches);
  function collectAll(list) {
    const added = [];
    for (const b of list) added.push(...collect(b));
    return added;
  }
  if (batches.some((r) => /超时/.test(r.error || ''))) warnings.push('部分检索超时，已使用先返回的资料');

  // Stage B: enrich top pages in parallel (spec tables). Hard cap of 4 page
  // fetches across BOTH rounds so the gap-fill cannot blow the time budget.
  // Rank first: the "top 3" must be the most informative pages, not the ones
  // that happened to arrive first in Stage A.
  sources.sort((a, b) => sourceFetchPriority(b, analysis) - sourceFetchPriority(a, analysis));
  let fetchedPages = 0;
  await Promise.all(sources.slice(0, 3).map(async (src) => {
    // Do not start a fetch that cannot finish before the global deadline.
    if (Date.now() + 1800 >= deadline) return;
    fetchedPages++;
    src.excerpt = await websearch.fetchPageFacts(src.url, analysis.entities.concat(analysis.words), {
      timeout: Math.min(1600, remaining()),
    });
  }));

  // Stage C: compile atomic, citable facts from the web sources.
  for (const src of sources) {
    const pageFacts = factsFromResult(src, analysis.entities, src.id);
    for (const f of pageFacts) facts.push(f);
  }

  // Stage D: verified registry is a SEPARATE, clearly-labelled source type.
  // It is NOT passed off as a live search result.
  const verifiedHits = verified.lookup(
    analysis.entities.concat(analysis.seriesCanonical || []),
    { expandFamily: analysis.intent === 'compare' || analysis.intent === 'spec' }
  );
  for (const v of verifiedHits) {
    const id = 's' + (sources.length + 1);
    sources.push({
      id, title: '核验事实源 · ' + v.entity, url: v.source.url,
      kind: 'verified', checkedAt: v.checkedAt, entity: v.key,
    });
    v.facts.forEach((text, i) => facts.push({ id: 'v' + v.key + '-' + (i + 1), text, sourceId: id }));
  }

  // Stage E: gaps — only report an entity as uncovered when NO fact at all
  // mentions it. Old code compared raw "5090V2" against text saying
  // "5090 D v2", produced a false "资料未明确覆盖 5090V2", and the model
  // dutifully wrote that lie into the answer. Normalise before comparing.
  const gapsFor = (factList) => {
    const gaps = [];
    const missing = [];
    for (const e of analysis.entities) {
      const ne = normEntity(e);
      // Match either the whole normalised token (5090V2) or its digits+family
      // stem (5090) against verified facts saying "5090 D v2". Without the stem
      // check, spelling variants produce a false "未覆盖 5090V2" that the model
      // then repeats as if it were fact.
      const stem = (ne.match(/\d{3,5}/) || [])[0] || '';
      const covered = factList.some((f) => {
        const nf = normEntity(f.text);
        return nf.includes(ne) || (stem && nf.includes(stem));
      });
      if (covered) continue;
      gaps.push('资料未明确覆盖 ' + e);
      missing.push(e);
    }
    return { gaps, missing };
  };
  let uniqueFacts = dedupeFacts(facts);
  let gapState = gapsFor(uniqueFacts);
  if (!anyOk && !verifiedHits.length) warnings.push('网络检索失败，且没有可直接引用的核验资料');

  // P1: ONE supplementary round, ≤2 new queries, only when evidence is thin.
  // Reuses the SAME deadline and the SAME relevance gate; no new mechanism.
  const interim = {
    ok: uniqueFacts.length > 0, question: String(question || ''), analysis,
    queries, sources, facts: uniqueFacts, gaps: gapState.gaps, warnings,
  };
  const interimKeyFacts = selectFacts(interim);
  // A missing MAIN PRODUCT token forces the fill even when generic articles
  // produced five keyFacts — that was the 1-in-5 "ok=true but zero 290HX"
  // delivery. Still one round, still ≤2 queries, still the same deadline.
  const needsFill = interimKeyFacts.length === 0
    || (gapState.missing.length > 0 && interimKeyFacts.length < 3 && batches.some((r) => r.ok))
    || (!primaryCovered(analysis.entities, uniqueFacts) && batches.some((r) => r.ok));
  if (needsFill && gapState.missing.length && remaining() >= 3500) {
    const ordered = gapState.missing.slice().sort((a, b) => {
      const rank = (x) => (/\d{3,5}/.test(x) ? 0 : 1);
      return rank(a) - rank(b) || String(a).length - String(b).length;
    });
    const fillQueries = [];
    const addFill = (v) => {
      const t = String(v || '').replace(/\s+/g, ' ').trim();
      if (t && fillQueries.length < 2 && !fillQueries.includes(t) && !queries.includes(t)) fillQueries.push(t);
    };
    for (const e of ordered) {
      if (fillQueries.length >= 2) break;
      addFill(e + ' 后缀 命名 参数');
      // De-spaced English variant: "290HXPLUS" -> "290 HXPLUS 参数" /
      // "290HXPLUS specs" (the exact shape the search backend indexes).
      const compact = String(e).replace(/[\s\-_.·]/g, '');
      const parts = compact.match(/^([A-Za-z]+)?(\d{2,5})([A-Za-z]+)$/i);
      if (parts) {
        addFill((parts[1] ? parts[1] + ' ' : '') + parts[2] + ' ' + parts[3] + ' 参数');
        addFill(compact + ' specs');
      }
    }
    if (fillQueries.length) {
      const fillBatches = await Promise.all(fillQueries.map((query) => (
        Date.now() >= deadline
          ? { ok: false, results: [] }
          : websearch.searchRaw(query, { timeout: 2200, totalTimeout: Math.min(3000, remaining()) })
      )));
      const newSources = collectAll(fillBatches);
      // Leave a hard margin: the supplementary page fetch must never push
      // research past the caller's 14s deadline.
      if (newSources.length && fetchedPages < 4 && remaining() >= 2200) {
        const target = newSources[0];
        fetchedPages++;
        target.excerpt = await websearch.fetchPageFacts(target.url, analysis.entities.concat(analysis.words), {
          timeout: Math.min(700, remaining() - 1300),
        });
      }
      for (const src of newSources) {
        for (const f of factsFromResult(src, analysis.entities, src.id)) facts.push(f);
      }
      uniqueFacts = dedupeFacts(facts);
      gapState = gapsFor(uniqueFacts);
      queries.push(...fillQueries);
      rounds = 2;
      warnings.push('证据偏少，已追加一轮定向检索');
    }
  }

  const primaryOk = primaryCovered(analysis.entities, uniqueFacts);
  if (!primaryOk) warnings.push('主力型号未取得具体规格证据，回答时按未核实处理');
  const pack = {
    ok: uniqueFacts.length > 0,
    question: String(question || ''),
    analysis,
    queries,
    sources,
    facts: uniqueFacts,
    gaps: gapState.gaps,
    warnings,
  };
  pack.rounds = rounds;
  // Pre-select the facts that will actually be shown to the model. Keeping
  // this on the pack makes renderEvidence / directive / audits consistent —
  // nobody re-slices the raw list with different rules.
  pack.keyFacts = selectFacts(pack);
  // ok means "this pack carries usable REFERENCE MATERIAL", not "the question
  // can/cannot be answered". When every candidate was a bare title / shopping
  // chrome, keyFacts is empty and ok=false — but the renderer still injects
  // pack.directive in its else-if branch, and the directive answers from
  // general knowledge instead of refusing. Many call sites depend on ok, so
  // the computation itself stays unchanged.
  pack.ok = pack.keyFacts.length > 0;
  // Do not dress an off-topic pool up as a successful retrieval. The pack
  // still carries its facts + explicit gaps, and the directive answers from
  // general knowledge with naming guidance instead of pretending success.
  if (!primaryOk) pack.ok = false;
  return pack;
}

// Render the pack into a compact block for the model prompt. Unlike the old
// buildContextMessage this carries no answer instructions at all — those now
// belong solely to answer-mouth.js. One source of truth, one place to change.
// A fact that is just a page title plus a crawl date carries no answer value,
// but it used to eat ~40% of the prompt and invite "可能/建议参考官网" hedging.
// Keep only lines with real substance: a number paired with an attribute word,
// or a genuinely descriptive sentence. Pure "【XX参数】" / "2025年X月X日 · 型号…
// " shells are dropped so the 4B model prefills far fewer tokens and answers
// from actual data instead of restating titles.
function isSubstantiveFact(text) {
  const s = String(text || '');
  if (s.length < 14 || s.length > 160) return false;
  // Title shells: bracketed headings or a bare "date · 型号/报价/参数" list.
  if (/^[【\[]/.test(s) && !/\d+\s?(GB|MB|TB|W|nm|nm|英寸|核心|线程|Hz|MHz)/i.test(s)) return false;
  // A bare /W/i used to match the W in "TensorFlow" and let every dated
  // crawl shell through. Only reject a dated line when what follows is
  // SHOPPING CHROME or a short label — a dated 2-sentence comparison is
  // real evidence and must survive.
  const dated = /^\d{4}年\d{1,2}月\d{1,2}日\s*[·•]\s*([\s\S]*)$/.exec(s);
  if (dated && (dated[1].length < 24
      || /(中关村在线|所有单品的型号|报价、配置|图片、论坛|行情|最新报价|参数_图片|商城)/.test(dated[1]))) return false;
  // Soft-ad shells ("2025年8月4日 · 这里分别来了解下N代酷睿移动端CPU各个
  // 系列的配置，主要分为…") carry a hardware noun and a date, so the hasSpec
  // fallback below used to promote them into keyFacts. They assert nothing.
  const datedBody = dated ? dated[1] : s;
  if (/^(?:这里|下面|本文|小编|我们)(?:分别)?(?:来)?(?:了解下|了解一下|了解|介绍|看看|讲讲)/.test(datedBody)
      || /(?:各个系列的配置|各个系列的区别)，主要分为/.test(datedBody)) return false;
  if (/(中关村在线提供|所有单品的型号|报价、配置、评测|图片、论坛|行情、图片)/.test(s)) return false;
  if (/(最新报价|参数_图片|论坛_|全部型号)/.test(s)) return false;
  // An interrogative title ("A和B的区别是什么？") is a question, not an
  // assertion. It used to pass on the bare word 区别 and crowd out the real
  // difference sentences in PyTorch answers.
  if (/(?:是什么|什么意思|是啥|啥意思|怎么样|有哪些|哪个好|哪个更好|[?？])\s*$/.test(s)) return false;
  // Must carry a real spec number OR a genuine subject+predicate assertion.
  // 2026-12-14: the old version only accepted hardware words, so "PyTorch
  // 支持动态计算图，TensorFlow 更适合生产部署" was dropped → refusal. The
  // 2026-12-15 tightening rejects title shells that merely mention a concept.
  const hasSpec = /\d+\s?(GB|MB|TB|W|nm|英寸|核心|线程|Hz|MHz|GHz|TOPS|TFLOPS|cores?|threads?)/i.test(s)
    || /(处理器|显卡|屏幕|分辨率|显存|刷新率|电池|重量|接口|散热|Cache)/i.test(s);
  // English predicates matter: TechPowerUp snippets say "is a mobile
  // processor with 24 cores" and used to be rejected as non-substantive.
  const hasConcept = /^(?:[\p{L}\p{N}（）()·、，：:%—\s+\-.]{2,64}?)(?:是|指|表示|意味着|支持|采用|基于|相比|对比|剖析|阐述|指出|适合|更适合|擅长|适用于|用于|提供|允许|使用|具有|不同于|区别于|配备|包括|分为|代表|领先|优于|is\b|are\b|has\b|supports?\b|uses\b|offers?\b|provides?\b)/iu.test(s)
    && s.length >= 16 && /[\u4e00-\u9fa5]{2,}|[A-Za-z]{3,}/.test(s);
  return hasSpec || hasConcept;
}

// ---- 4. Fact selection: WHAT actually reaches the model -------------------
// The raw facts[] list is deliberately broad (every page contributes candidate
// sentences). Deciding which of them reach the prompt needs POLICY, not array
// position. The old code took facts.slice(0, 14) after a loose filter, so a
// wall of page titles ("【RTX 5090】报价_参数_图片", "百度百科") pushed the
// verified spec cards past the cut — the model never saw V2's 24GB and wrote
// "资料未明确覆盖 5090V2" even though the data was right there. This is the
// single fix for that whole class of "明明搜到了却说没搜到" complaints.
function normEntity(s) { return String(s || '').replace(/[\s\-_.·]/g, '').toUpperCase(); }

// A "fact" that is really just a search-result title or site chrome. Feeding
// these to a 4B model wastes prefill and invites it to copy "报价_参数_图片".
function isBareTitle(text, source) {
  const t = String(text || '').trim().replace(/[。.]$/, '');
  if (source && t === String(source.title || '').trim()) return true;
  const CHROME_RE = /(报价[__]|报价及图片|参数_图片|图片大全|_百度百科|论坛|Graphics Cards|GPU Database|显卡科普|产品中心|产品数据中心|报价走势|首发评测|深度对比：|行情)/i;
  const HAS_SPEC = /\d+\s?(GB|MB|TB|W|nm|核心|线程|Hz|MHz|TOPS|TFLOPS)/i.test(t);
  return CHROME_RE.test(t) && !HAS_SPEC;
}

// Bing snippets are frequently cut mid-sentence. These fragments still carry
// entity words, so a hard filter would drop evidence that is all we have on
// a thin topic; factRelevance demotes them by 6 instead.
function isTruncatedFact(text) {
  return /…|\.\.\.(?:\s|$)/.test(String(text || ''));
}

// Sources that are page titles / shopping portals / encyclopaedia stubs carry
// no answer value. Demote them in the roster shown to the model so it cannot
// cite "百度百科" or "报价及图片" as if they were evidence.
// Forum rant / "is it garbage?" threads carry a lot of entity tokens, so
// they used to outrank TechPowerUp and Intel spec pages. Demote, do not ban.
const RANT_RE = /(吐槽|又贵又垃圾|垃圾吗|值不值|值得买吗|翻车|水帖|抱怨|论坛|贴吧)/i;
function isWeakSource(source) {
  if (!source) return true;
  if (source.kind === 'verified') return false;
  const text = ((source.title || '') + ' ' + (source.url || '')).toLowerCase();
  return RANT_RE.test(text)
    || /(百度百科|baike\.|wikipedia|_百度|报价|中关村在线|zol\.com|京东|jd\.com|淘宝|天猫|商城)/.test(text);
}

// Choose a balanced, high-signal fact set, ranked by RELEVANCE TO THE QUESTION.
// 2026-12-14 rewrite: the old version pushed verified registry facts to the top
// unconditionally, so asking "PyTorch 区别" still injected 5090 spec cards —
// the model then parrots irrelevant numbers and the user calls the search garbage.
// Now every fact (verified or web) competes on one relevance score; verified
// facts get a modest trust bonus but only surface when actually relevant.
function factRelevance(fact, srcById, entities, question, analysis) {
  const text = normEntity(fact.text);
  const src = srcById.get(fact.sourceId);
  let score = 0;

  // (1) Question tokens (2+ chars) that appear in the fact = direct relevance.
  const q = String(question || '').toLowerCase();
  const qTokens = (q.match(/[\p{L}\p{N}]{2,}/gu) || []).filter((w) => !/^(的|了|吗|呢|啊|什么|怎么|如何|哪些|一个|请问)$/.test(w));
  for (const tok of qTokens) if (text.includes(normEntity(tok))) score += 3;

  // (2) Named entities of the question — heavier, and require real match.
  for (const e of entities) {
    if (text.includes(e)) score += 8;
    else if (e.length >= 4 && text.includes(e.slice(0, 4))) score += 4;
  }

  // (3) Attribute words the user asked about (显存/价格/发布/区别...) align.
  // Derived from the question directly since analysis has no attributes field.
  const ATTR_WORDS = ['显存', '价格', '售价', '发布', '性能', '参数', '带宽', '算力', '功耗', '架构', '核心', '线程', '区别', '对比', '特点', '原理', '后缀', '命名', '含义', '标识', '缩写'];
  for (const a of ATTR_WORDS) {
    if (q.includes(a) && text.includes(a)) score += 5;
  }

  // (4) Trust bonus: human-checked source, but never overrides relevance.
  if (src && src.kind === 'verified') score += 2;

  // (5) Substance: a concrete number/spec is worth more than vague prose.
  if (/\d+\s?(GB|MB|TB|bit|nm|W|TOPS|核心|线程|Hz)/i.test(fact.text)) score += 2;

  // (6) Weak sources (encyclopaedia/shopping/forum rants) are demoted, not
  // banned. A separate rant penalty keeps a "吐槽/垃圾吗" thread behind real
  // spec pages even when the encyclopaedia penalty alone was not enough.
  if (src && isWeakSource(src)) score -= 6;
  if (src && RANT_RE.test(String(src.title || '') + ' ' + String(src.url || ''))) score -= 4;

  // (7) Title shells and truncated "..." snippets contain the entity words
  // that inflated their score above real assertions. Demote by 6 rather than
  // dropping them: a thin evidence round may only have partial sentences.
  if (isBareTitle(fact.text, src) || isTruncatedFact(fact.text)) score -= 6;

  // (8) Vendor marketing ("800+ games", "world leader") reads well but is
  // not a spec or a review. Push it behind concrete figures.
  if (/(超过\s?\d+\s?款游戏|借助\s?DLSS|逼真的图形效果|超乎想象|打开新局面|人工智能计算领域的领导者|全球领袖|world leader|立即购买|优惠券)/i.test(fact.text)) score -= 14;

  // (9) A comparison answer needs sentences mentioning BOTH subjects. A
  // one-sided product announcement is not a difference statement.
  if (analysis && analysis.intent === 'compare' && entities.length >= 2) {
    const hits = entities.slice(0, 3).filter((e) => text.includes(e)).length;
    if (hits < 2) score -= 5;
    else if (/(区别|对比|不同|差异|vs\b|动态计算图|静态计算图|计算图|部署|生态)/i.test(fact.text)) score += 8;
  }
  return score;
}

function selectFacts(evidence, opts = {}) {
  const facts = (evidence && evidence.facts) || [];
  const sources = (evidence && evidence.sources) || [];
  const srcById = new Map(sources.map((s) => [s.id, s]));
  const analysis = (evidence && evidence.analysis) || {};
  // ONE-RULE CHANGE: family codes are deliberately absent from entities[] so
  // the relevance gate / gap-fill / round-robin stay byte-for-byte intact.
  // They must still count here, otherwise minScore drops to -Infinity and
  // generic or car-page facts flood keyFacts on "U9 最强" questions.
  const entities = (analysis.entities || [])
    .concat(analysis.seriesCanonical || []).map(normEntity).filter(Boolean);
  const question = evidence && evidence.question || '';
  const maxFacts = opts.maxFacts || 20;

  const candidates = [];
  for (const f of facts) {
    const s = srcById.get(f.sourceId);
    if (isBareTitle(f.text, s)) continue;
    if (!isSubstantiveFact(f.text)) continue;
    candidates.push({ f, score: factRelevance(f, srcById, entities, question, analysis) });
  }

  const modelStems = concreteModelStems(entities);
  // Keep the multi-entity round-robin so a 3-way comparison gets all three,
  // but WITHIN each entity bucket sort by relevance, not by page position.
  // Bare brand tokens (RTX / AMD) are NOT buckets: they would steal a slot
  // from the actual model every round and push spec cards out of the top 5.
  // A bare suffix ("hx") is likewise NOT a bucket once a concrete model
  // locked the question: giving it a guaranteed round-robin seat used to
  // promote an off-generation family article into keyFacts. Bare-suffix
  // questions (no concrete model) keep the bucket and all their pages.
  const bareSuffix = /^(?:HX|HXPLUS|后缀|命名|缩写|标压|含义|标识|PLUS)$/;
  const bucketing = entities.filter((e) =>
    !/^(RTX|GTX|RX|NVIDIA|AMD|INTEL|GEFORCE|ULTRA|CORE|RYZEN)$/.test(e)
    && !(modelStems.length && bareSuffix.test(e)));
  const bucketList = bucketing.length ? bucketing : entities;
  const buckets = new Map(bucketList.map((e) => [e, []]));
  const neutral = [];
  const oneSided = [];
  const offModel = [];
  for (const { f, score } of candidates) {
    const nf = normEntity(f.text);
    const hit = bucketList.find((e) => nf.includes(e) || (e.length >= 4 && nf.includes(e.slice(0, 4))));
    const item = { f, score };
    // Family-level generation prose that never names the locked model gets
    // NO guaranteed seat. It is appended last, after on-model evidence.
    if (modelStems.length && !modelStems.some((k) => nf.includes(k))
        && isGenericGenerationTalk(f.text)) { offModel.push(item); continue; }
    // In a comparison, a sentence about ONE product must not occupy the
    // first slot of its entity's bucket ahead of real A-vs-B sentences.
    const hits = entities.slice(0, 3).filter((e) => nf.includes(e)).length;
    if (analysis.intent === 'compare' && entities.length >= 2 && hits < 2) oneSided.push(item);
    else if (hit) buckets.get(hit).push(item);
    else neutral.push(item);
  }
  for (const arr of [...buckets.values(), neutral, oneSided, offModel]) arr.sort((a, b) => b.score - a.score);

  const ordered = [];
  let added = true;
  while (added && ordered.length < maxFacts) {
    added = false;
    for (const arr of [...buckets.values(), neutral]) {
      if (arr.length && ordered.length < maxFacts) { ordered.push(arr.shift()); added = true; }
    }
  }
  // One-sided facts are appended only AFTER every balanced A-vs-B fact has
  // been used. Otherwise round-robin gives them a top-3 slot in round 1.
  for (const item of oneSided) {
    if (ordered.length >= maxFacts) break;
    ordered.push(item);
  }
  // Off-generation family prose is last of all: usable as a distant fallback
  // for thin topics, never ahead of evidence naming the actual model.
  for (const item of offModel) {
    if (ordered.length >= maxFacts) break;
    ordered.push(item);
  }

  // Drop facts with no relevance at all when the question was specific —
  // a negative/zero score means "about something else". For vague questions
  // (no entities) keep neutral facts so we still answer something.
  const minScore = entities.length ? 3 : -Infinity;
  const seen = new Set();
  const picked = [];
  for (const { f, score } of ordered) {
    if (score < minScore) continue;
    const key = String(f.text || '').replace(/\s|。|,|，/g, '').toLowerCase().slice(0, 40);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    picked.push(f);
    if (picked.length >= maxFacts) break;
  }
  return picked;
}

// 2026-12-14: external content (web titles/snippets) is UNTRUSTED DATA. Adapted
// from OpenClaw (MIT) src/security/external-content.ts: scrub model special
// tokens and forged untrusted-content markers before anything reaches the
// system prompt, so a hostile page cannot inject instructions via the evidence.
let externalGuard = null;
try { externalGuard = require('./external-content'); } catch (_) { /* optional */ }
const safeExternal = (s) => (externalGuard ? externalGuard.sanitize(s) : String(s || ''));

function renderEvidence(evidence) {
  if (!evidence || !evidence.facts || !evidence.facts.length) return '';
  const usedFacts = (evidence.keyFacts && evidence.keyFacts.length
    ? evidence.keyFacts : selectFacts(evidence)).slice(0, 20);
  if (!usedFacts.length) return ''; // no usable evidence — do not emit an empty shell
  const usedIds = new Set(usedFacts.map((f) => f.sourceId));
  const usedSources = (evidence.sources || []).filter((s) => usedIds.has(s.id));
  const strong = usedSources.filter((s) => !isWeakSource(s));
  const weak = usedSources.filter(isWeakSource);
  const roster = strong.concat(weak).slice(0, 14);
  // Reference material only. No "only evidence / must obey" framing: that
  // used to outrank the answer contract in a 4B model and revived refusals.
  const lines = ['【参考资料 · 用于核对事实，资料之外按回答约定补充通用知识】'];
  for (const s of roster) {
    const tag = s.kind === 'verified' ? '核验事实源（' + s.checkedAt + ' 核对，非实时搜索）' : '网页';
    lines.push('[' + s.id + '] ' + tag + ' · ' + safeExternal(s.title));
  }
  lines.push('资料条目：');
  for (const f of usedFacts) {
    const clean = safeExternal(f.text);
    const tagged = new RegExp('\\[' + f.sourceId + '\\]', 'i').test(clean);
    lines.push('  · ' + clean + (tagged ? '' : ' [' + f.sourceId + ']'));
  }
  // gaps stay internal (they drive the partial-coverage mode in the directive).
  // Rendering them here made small models copy "未覆盖 X" straight into the
  // answer as a refusal, so they must never reach the prompt.
  return lines.join('\n');
}

// ---- 7. Web-need decision (2026-12-18) ------------------------------------
// The renderer used to decide "should I search?" with a product-model REGEX.
// It matched stray tokens like "285HX" in creative writing and missed real
// questions, so users kept seeing either pointless searches or stale guesses.
// This is a SEMANTIC decision built on analyse()'s structured output — the
// same layer that plans real searches. It runs locally with zero network and
// zero model call, so it adds no latency to the first token. The renderer asks
// for it via IPC before generation and auto-enables web when needsWeb is true.
const WEB_YES_RE = /(最新|最近|当前|目前|现在|今年|去年|明年|今日|今天|价格|售价|多少钱|报价|发布|上市|出货|排行|排名|榜单|销量|最好|最强|最快|新款|现款|在售|下一代|取代|停产| latest|newest|current|price|release|launch|best|ranking|vs\b|对比|区别|评测|口碑|值得买|怎么选|推荐)/i;
// Tasks that are purely local: no external fact can improve them. Explicitly
// listed so a stray model number in a translation/essay never triggers a search.
const WEB_NO_RE = /^(?:请|帮我|给我)?(?:翻译|润色|改写|续写|总结|缩写|扩写|写(?:一|篇|段|首|个)?(?:文章|作文|诗|故事|文案|邮件|周报|总结|报告|代码|函数|脚本|标题|摘要)|生成|算命|讲个笑话|说句话|闲聊|陪我聊|你好|Hi\b|Hello\b)/i;
const CODE_RE = /(?:写|生成|改|优化|解释|调试)[^\n]{0,12}(?:代码|函数|脚本|程序|正则|SQL|CSS|HTML|Python|JavaScript|Java\b|C\+\+|Go\b|Rust)/i;

function decideWeb(question) {
  const q = String(question || '').trim();
  if (!q) return { needsWeb: false, confidence: 'high', reason: 'empty', intent: 'general' };
  // Explicit user instruction always wins (both directions). Opt-out is
  // checked FIRST: "别联网，帮我查一下 X" contains a search verb too, but the
  // negation must not be swallowed by the positive rule.
  if (/(?:不要|不用|别|无需|不需要)(?:再)?(?:联网|上网|搜索|检索)/i.test(q)) {
    return { needsWeb: false, confidence: 'high', reason: 'explicit-opt-out', intent: 'general' };
  }
  if (/(?:请|帮我|麻烦)?(?:联网|上网|搜索|搜一下|查一下|查查|搜搜|检索|百度|google)/i.test(q)) {
    return { needsWeb: true, confidence: 'high', reason: 'explicit-request', intent: 'general' };
  }
  if (WEB_NO_RE.test(q) || CODE_RE.test(q)) {
    return { needsWeb: false, confidence: 'high', reason: 'local-task', intent: 'general' };
  }
  const a = analyse(q);
  // A concrete SKU / series / spec-or-compare question is cutoff-sensitive:
  // a 4B model will bluff a spec sheet from memory. This is exactly the case
  // the old regex tried (and failed) to catch — now it falls out of the
  // semantic entity analysis instead of a brittle token pattern.
  const hasSku = a.entities.some((e) => /\d{3,5}/.test(e));
  const hasSeries = !!(a.seriesEntities && a.seriesEntities.length);
  if (WEB_YES_RE.test(q)) {
    return { needsWeb: true, confidence: 'high', reason: 'time-sensitive', intent: a.intent };
  }
  if (hasSku || hasSeries) {
    return { needsWeb: true, confidence: 'high', reason: 'product-entity', intent: a.intent };
  }
  // A bare "spec" intent with no SKU/series is usually a concept question
  // ("解释一下 TCP 三次握手" → entities=[TCP] from a word, not a product).
  // Only trust compare/spec when there is a real product entity to look up.
  if ((a.intent === 'compare' || a.intent === 'spec') && (hasSku || hasSeries || a.category)) {
    return { needsWeb: true, confidence: 'medium', reason: 'compare-or-spec', intent: a.intent };
  }
  return { needsWeb: false, confidence: 'medium', reason: 'concept-or-general', intent: a.intent };
}

module.exports = { analyse, plan, research, decideWeb, renderEvidence, selectFacts, factsFromResult, dedupeFacts, isRelevantSource, isSubstantiveFact };
