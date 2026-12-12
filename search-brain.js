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
const LATEST_RE = /(最新|最近|今年|新品|发布|上市|现在|目前|排行|排名|最好|推荐)/i;
const SPEC_RE = /(参数|规格|显存|带宽|算力|多少|配置|性能)/i;
const MODEL_RE = /\b(\d{3,5}(?:[A-Za-z]\d?)*(?:\s*[vV]\d)?)\b/g;
const LEAD_RE = /^(?:给我介绍一下|帮我介绍一下|给我讲一下|给我讲讲|帮我讲讲|给我说说|介绍一下|讲一下|说说看|说说|聊一下|请问一下|请问|帮我|告诉我|我想知道|麻烦你?|那个|我想问|问一下|给我)/;
const TAIL_RE = /(?:是什么|什么意思|怎么样|有什么区别|有何区别|的区别|有什么不同|的不同|区别|差别|如何|多少钱|多少|什么时候|有哪些|哪个|哪款|吗|呢|[?？。！!])+$/;
const NOISE_RE = /(最新的?|新品|最好|推荐的?|性价比|哪个|哪款|有哪些|怎么样|是什么|现在|目前|今年|消息)/g;
const CATEGORY_RE = /(显卡|手机|电脑|笔记本|cpu|处理器|芯片|相机|耳机|电视|平板|机器人|软件|大模型|汽车|固态硬盘|内存|显示器|键盘|鼠标)/i;

function analyse(question) {
  const q = String(question || '').trim();
  const core = (q.replace(LEAD_RE, '').replace(TAIL_RE, '').replace(/\s+/g, ' ').trim()) || q;
  const entities = [];
  let m;
  MODEL_RE.lastIndex = 0;
  while ((m = MODEL_RE.exec(core))) {
    const t = m[1].replace(/\s+/g, '').toUpperCase();
    if (/^(19|20)\d{2}$/.test(t) || t.length < 3 || entities.includes(t)) continue;
    entities.push(t);
  }
  const words = (core.match(/[A-Za-z][A-Za-z0-9+-]{1,}/g) || []).map((w) => w.toLowerCase());
  const cn = core.match(/[\u4e00-\u9fa5]{2,}/g) || [];
  let intent = 'general';
  if (COMPARE_RE.test(q) && entities.length >= 2) intent = 'compare';
  else if (LATEST_RE.test(q)) intent = 'latest';
  else if (SPEC_RE.test(q) || entities.length) intent = 'spec';

  return {
    question: q,
    core,
    intent,
    entities,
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
  const { core, entities, intent, category, year, words } = analysis;
  const brand = words.includes('nvidia') || /英伟达/.test(core) ? '英伟达 ' : '';

  if (intent === 'compare' && entities.length >= 2) {
    push(entities.join(' ') + ' 区别 参数');
    push(entities.join(' vs '));
    for (const e of entities.slice(0, 2)) push(e + ' 参数 显存 带宽');
  } else if (entities.length === 1) {
    push(entities[0] + ' 参数 规格');
    push(brand + entities[0] + ' ' + year);
  } else if (category) {
    const cleaned = core.replace(NOISE_RE, ' ').replace(/\s+/g, ' ').trim();
    if (cleaned) push(cleaned);
    push(brand + category + ' ' + year + (intent === 'latest' ? ' 排行 型号 参数' : ' 型号'));
  } else if (core !== analysis.question) {
    push(core);
    push(core + ' ' + year);
  }
  push(analysis.question); // colloquial original is ALWAYS last, never alone
  return out.slice(0, 5);
}

// ---- 3. Evidence compilation ----------------------------------------------
const JUNK_RE = /(字典|词典|汉典|汉语国学|爱给网|怎么读|拼音|组词|意思与解释|股价|股票|东方财富|雪球|十五五|扩大消费|国务院|发改委|登录|注册|优惠券|立即购买)/i;
const GOOD_RE = /(评测|对比|参数|规格|显存|带宽|算力|发布|上市|型号|排行|20\d{2})/i;
// Website chrome and mojibake that Bing snippets are full of. Feeding these to
// a 4B model wastes prompt tokens (slower first token) and invites it to copy
// literal navigation junk into the answer. 2026-12-10 9800X3D probe: half the
// "facts" were 无障碍声明 / CPU产品数据中心 / 乱码报价 strings.
const NAV_RE = /(跳至主要内容|无障碍声明|网站声明|产品中心|产品服务|数据中心|云和|主机托管|自适应|嵌入式|软件与|解决方案|关于我们|联系我们|网站地图|知识产权|隐私政策|版权所有|下载中心|支持与服务|汉典|百科)/i;
const MOJIBAKE_RE = /[ÃÂÐÑÒÓÔÕÖØÙÚÛÜÝãâåæçèéêëìíîïðñòóôõöøùúûüýþÿ]{2,}|&[a-z]+;|&#\d+;|[\uFFFD]{2,}/i;

// Structured relevance gate. A blacklist of junk words can never be complete
// (给字 dictionary sites kept mutating their titles). When the question names
// concrete entities, a page MUST mention one of them in its title/snippet.
// Questions with no entities fall back to the junk blacklist only.
function isRelevantSource(item, analysis) {
  const text = ((item.title || '') + ' ' + (item.snippet || '')).toLowerCase();
  if (JUNK_RE.test(text)) return false;
  const entities = analysis.entities || [];
  if (!entities.length) return true;
  const words = analysis.words || [];
  return entities.concat(words).some((k) => text.indexOf(String(k).toLowerCase()) !== -1);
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
  for (const part of parts) {
    const s = part.replace(/\s+/g, ' ').trim();
    if (s.length < 10 || s.length > 200) continue;
    if (JUNK_RE.test(s) || NAV_RE.test(s) || MOJIBAKE_RE.test(s)) continue;
    const hasNumber = /\d/.test(s);
    const hasEntity = strong.some((e) => s.toLowerCase().includes(e.toLowerCase()));
    if (!hasNumber && !hasEntity) continue;
    if (GOOD_RE.test(s) || hasEntity) facts.push(s);
    if (facts.length >= 5) break;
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

async function research(question, opts = {}) {
  const analysis = analyse(question);
  const queries = plan(analysis);
  // 2026-12-10: this used to be 26s with SERIAL queries + SERIAL page fetches.
  // On a slow link 3 x 10s + 3 x 3s stacked up before a single token appeared,
  // which is why "介绍一下 9800X3D" took ~1 minute to start answering. Run the
  // queries and the page fetches in parallel and cap the whole budget at 12s.
  const deadline = Date.now() + (opts.totalTimeout || 12000);
  const remaining = () => Math.max(1, deadline - Date.now());

  // Stage A: ALL planned queries in parallel, then merge unique sources.
  const batches = await Promise.all(queries.map((query) => (
    Date.now() >= deadline
      ? Promise.resolve({ ok: false, results: [] })
      : websearch.searchRaw(query, { timeout: 6000, totalTimeout: Math.min(8000, remaining()) })
  )));

  const sources = [];
  const facts = [];
  const warnings = [];
  const seenUrl = new Set();
  let anyOk = false;
  for (const r of batches) {
    if (r.ok) anyOk = true;
    for (const item of r.results || []) {
      const key = item.url.replace(/[?#].*$/, '').toLowerCase();
      if (seenUrl.has(key) || !isRelevantSource(item, analysis)) continue;
      seenUrl.add(key);
      const id = 's' + (sources.length + 1);
      sources.push({ id, title: item.title, url: item.url, kind: 'web', snippet: item.snippet || '' });
    }
  }
  if (batches.some((r) => /超时/.test(r.error || ''))) warnings.push('部分检索超时，已使用先返回的资料');

  // Stage B: enrich top pages in parallel (spec tables).
  await Promise.all(sources.slice(0, 3).map(async (src) => {
    if (Date.now() >= deadline) return;
    src.excerpt = await websearch.fetchPageFacts(src.url, analysis.entities.concat(analysis.words), {
      timeout: Math.min(2500, remaining()),
    });
  }));

  // Stage C: compile atomic, citable facts from the web sources.
  for (const src of sources) {
    const pageFacts = factsFromResult(src, analysis.entities, src.id);
    for (const f of pageFacts) facts.push(f);
  }

  // Stage D: verified registry is a SEPARATE, clearly-labelled source type.
  // It is NOT passed off as a live search result.
  const verifiedHits = verified.lookup(analysis.entities, { expandFamily: analysis.intent === 'compare' || analysis.intent === 'spec' });
  const usedVerifiedIds = [];
  for (const v of verifiedHits) {
    const id = 's' + (sources.length + 1);
    sources.push({
      id, title: '核验事实源 · ' + v.entity, url: v.source.url,
      kind: 'verified', checkedAt: v.checkedAt, entity: v.key,
    });
    usedVerifiedIds.push(id);
    v.facts.forEach((text, i) => facts.push({ id: 'v' + v.key + '-' + (i + 1), text, sourceId: id }));
  }

  const uniqueFacts = dedupeFacts(facts);

  // Stage E: gaps — only report an entity as uncovered when NO fact at all
  // mentions it. Old code compared raw "5090V2" against text saying
  // "5090 D v2", produced a false "资料未明确覆盖 5090V2", and the model
  // dutifully wrote that lie into the answer. Normalise before comparing.
  const gaps = [];
  for (const e of analysis.entities) {
    const ne = normEntity(e);
    // Match either the whole normalised token (5090V2) or its digits+family
    // stem (5090) against verified facts saying "5090 D v2". Without the stem
    // check, spelling variants produce a false "未覆盖 5090V2" that the model
    // then repeats as if it were fact.
    const stem = (ne.match(/\d{3,5}/) || [])[0] || '';
    const covered = uniqueFacts.some((f) => {
      const nf = normEntity(f.text);
      return nf.includes(ne) || (stem && nf.includes(stem));
    });
    if (!covered) gaps.push('资料未明确覆盖 ' + e);
  }
  if (!anyOk && !verifiedHits.length) warnings.push('网络检索失败，且没有可直接引用的核验资料');

  const pack = {
    ok: uniqueFacts.length > 0,
    question: String(question || ''),
    analysis,
    queries,
    sources,
    facts: uniqueFacts,
    gaps,
    warnings,
  };
  // Pre-select the facts that will actually be shown to the model. Keeping
  // this on the pack makes renderEvidence / directive / audits consistent —
  // nobody re-slices the raw list with different rules.
  pack.keyFacts = selectFacts(pack);
  // ok must reflect USABLE evidence, not raw scrape count. When every "fact"
  // was a bare title / government notice / shopping chrome, keyFacts is empty:
  // declaring ok=true here would tell the model "real evidence attached" while
  // renderEvidence returns '' and the fallback dumped the very junk we filtered.
  pack.ok = pack.keyFacts.length > 0;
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
  if (/^\d{4}年\d{1,2}月\d{1,2}日\s*[·•]/.test(s) && !/(GB|MB|TB|W|英寸|核心|线程|Hz|MHz|显存|处理器|显卡|屏幕|分辨率)/i.test(s)) return false;
  if (/(中关村在线提供|所有单品的型号|报价、配置、评测|图片、论坛|行情、图片)/.test(s)) return false;
  if (/(最新报价|参数_图片|论坛_|全部型号)/.test(s)) return false;
  // Must carry a real spec number or a descriptive verb, not just an entity name.
  const hasSpec = /\d+\s?(GB|MB|TB|W|nm|英寸|核心|线程|Hz|MHz|TOPS|TFLOPS)/i.test(s)
    || /(处理器|显卡|屏幕|分辨率|显存|刷新率|电池|重量|接口|散热)/.test(s);
  return hasSpec;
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

// Sources that are page titles / shopping portals / encyclopaedia stubs carry
// no answer value. Demote them in the roster shown to the model so it cannot
// cite "百度百科" or "报价及图片" as if they were evidence.
function isWeakSource(source) {
  if (!source) return true;
  if (source.kind === 'verified') return false;
  const text = ((source.title || '') + ' ' + (source.url || '')).toLowerCase();
  return /(百度百科|baike\.|wikipedia|_百度|报价|中关村在线|zol\.com|京东|jd\.com|淘宝|天猫|商城)/.test(text);
}

// Choose a balanced, high-signal fact set. Verified registry facts are always
// kept (they are human-checked spec cards); web facts are filtered for real
// substance and distributed round-robin across the question's entities so a
// three-way comparison gets all three, not twenty lines about the first card.
function selectFacts(evidence, opts = {}) {
  const facts = (evidence && evidence.facts) || [];
  const sources = (evidence && evidence.sources) || [];
  const srcById = new Map(sources.map((s) => [s.id, s]));
  const entities = ((evidence && evidence.analysis && evidence.analysis.entities) || [])
    .map(normEntity).filter(Boolean);
  const maxFacts = opts.maxFacts || 20;

  const verifiedFacts = [];
  const webFacts = [];
  for (const f of facts) {
    const s = srcById.get(f.sourceId);
    if (s && s.kind === 'verified') { verifiedFacts.push(f); continue; }
    if (isBareTitle(f.text, s)) continue;
    if (!isSubstantiveFact(f.text)) continue;
    webFacts.push(f);
  }

  // Round-robin by entity. A fact is attributed to the entity it names; facts
  // naming no entity go to a neutral bucket that fills leftover slots.
  const buckets = new Map(entities.map((e) => [e, []]));
  const neutral = [];
  for (const f of webFacts) {
    const nf = normEntity(f.text);
    const hit = entities.find((e) => nf.includes(e) || (e.length >= 4 && nf.includes(e.slice(0, 4))));
    if (hit) buckets.get(hit).push(f); else neutral.push(f);
  }
  const orderedWeb = [];
  let added = true;
  while (added && orderedWeb.length < maxFacts) {
    added = false;
    for (const arr of [...buckets.values(), neutral]) {
      if (arr.length && orderedWeb.length < maxFacts) { orderedWeb.push(arr.shift()); added = true; }
    }
  }

  // Verified first (always complete), then balanced web facts. Dedupe on the
  // normalised sentence so these same phrases are not repeated twice.
  const seen = new Set();
  const picked = [];
  for (const f of verifiedFacts.concat(orderedWeb)) {
    const key = String(f.text || '').replace(/\s|。|,|，/g, '').toLowerCase().slice(0, 40);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    picked.push(f);
    if (picked.length >= maxFacts) break;
  }
  return picked;
}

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
  const lines = ['【可用证据 · 仅限以下内容可用于回答】'];
  for (const s of roster) {
    const tag = s.kind === 'verified' ? '核验事实源（' + s.checkedAt + ' 核对，非实时搜索）' : '网页';
    lines.push('[' + s.id + '] ' + tag + ' · ' + s.title);
  }
  lines.push('证据条目：');
  for (const f of usedFacts) {
    const tagged = new RegExp('\\[' + f.sourceId + '\\]', 'i').test(f.text);
    lines.push('  · ' + f.text + (tagged ? '' : ' [' + f.sourceId + ']'));
  }
  if (evidence.gaps && evidence.gaps.length) {
    lines.push('未覆盖：' + evidence.gaps.slice(0, 4).join('；'));
  }
  return lines.join('\n');
}

module.exports = { analyse, plan, research, renderEvidence, selectFacts, factsFromResult, dedupeFacts, isRelevantSource, isSubstantiveFact };
