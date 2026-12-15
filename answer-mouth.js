// answer-mouth.js — the answer "mouth" of ModelLodge web search.
//
// Evidence is REFERENCE MATERIAL, not the only truth and not a permission
// gate. The model answers from evidence + its own knowledge, marks what is
// unverified when needed, and is never told to refuse, defer, or swap out
// text the user has already seen streaming. verify() still records hard
// contradictions for logs/history, but never rewrites the answer.

const DISCLAIMER_RE = /无法实时获取|无法(?:访问|获取).{0,6}(?:实时|最新)|由于我无法|鉴于我无法|普遍预期|基于.{0,10}(?:推测|预期|传闻|趋势)|可能.{0,8}(?:尚未|还未)正式发布|传闻中的?产品|不构成购买建议|以.{0,6}官方.{0,6}为准/;
const CITE_RE = /\[[a-z]?\d+(?:-[a-z]?\d+)?\]/i;
// Known stale/fabricated hardware tokens. Kept as a LOG marker for a concrete
// conflict with trusted evidence — never as a trigger to replace an answer.
const STALE_HARDWARE_RE = /GDDR6X|DLSS\s?3(?:\.0)?|RTX\s?5000|Ada\s?Lovelace|GA103|CDNA\s?3|RTX\s?60\d{2}/i;

// ---- 1. The answer contract (shared by every directive mode) ---------------
// Short instruction set for a local 4B model: answer first, use references
// when they help, fall back to knowledge honestly, never hand the question
// back to the user. Reused verbatim in all branches below so there is one
// source of truth for the model's behaviour.
const CONTRACT_DOUBT_LINE = '5. 用户写的型号像是拼错或存疑时，讲清命名规则，向用户要链接或完整型号，不猜前缀，不要断言它不存在。';
const ANSWER_CONTRACT = [
  '【回答约定 · 每次都要遵守】',
  '1. 直接回答问题，先给结论再给理由，不要绕圈子，不要把问题推回给用户。',
  '2. 【参考资料】是帮你核实事实的材料，不是唯一真相，也不是枷锁：有具体事实就优先用资料里的说法并标 [sN]。',
  '3. 资料没覆盖或搜索结果无关的部分，用你自己的知识接着回答，并明确标注「以下为通用知识/未核实」。',
  '4. 不确定就说明哪里不确定，不要编造具体型号数字、参数或价格；也不要写长篇免责或让用户自己去查。',
  CONTRACT_DOUBT_LINE,
  '6. 可以有自己的观点：在资料和常识基础上给出判断、取舍和下一步建议。',
].join('\n');
// Once authoritative spec evidence confirms the "plus" token, even the
// CONDITIONAL "if it looks misspelled" clause contradicts the evidence and a
// 4B model copies it as an active instruction. Swap that one line only.
const CONFIRMED_MODEL_CONTRACT = ANSWER_CONTRACT.replace(
  CONTRACT_DOUBT_LINE,
  '5. 资料已确认这个型号：按资料里的写法和规格回答，不质疑写法，也不要求用户补充链接。'
);
// Injected ONLY when the question locks a concrete model token. Generic
// "Nth-gen HX/H/P/U series" pages must not be used to infer that model's
// generation, and no generation number is hardcoded here. The search-layer
// relevance gate is the primary fix; this is a prompt-level backstop.
const GENERATION_RULE_LINE = '7. 代际和系列以含完整型号的权威资料为准：不要用泛谈其他代际或后缀系列的文章推断具体型号，也不要自己套代数；资料明确写了就照资料说，没写就讲系列名称并以官方规格为准。';

// ---- 2. Pre-generation directive ------------------------------------------
// Stable concept questions ("AMD的HX后缀的特点是什么", "什么是光线追踪")
// never depend on a live scrape. A missing reference must never silence the
// model. Three modes: cited / partial / knowledge-only, all under the same
// contract above. gaps stay internal and are NEVER injected as a command to
// "say not mentioned" — that was the exact source of the HX refusal.
const CONCEPT_RE = /(?:是什么|什么是|特点|原理|什么意思|含义|作用|区别|如何工作|为什么|怎么理解|后缀|架构|机制|定义|工作流程)/;
const CONCRETE_CLAIM_Q_RE = /(?:多少|几\s?(?:GB|nm|核心|线程)|价格|多少钱|售价|发布(?:日期|时间)|哪年|今年|最新|参数|显存|频率|跑分|对比\s?\d)/i;
// "U9系列里面最强的是什么" LOOKS like a concept question because of 是什么,
// but "最强/旗舰/哪款" is a ranking request that needs a latest, checkable
// list. never treat it as a stable knowledge-only concept.
const RANKING_RE = /(最强|旗舰|排名|排行|哪款|最好|第一名|天梯图)/;
// "2024年发布的CPU排行" is a TIME-SENSITIVE question, not a bare family
// ranking: its answer changes by year, so it must keep the concrete/time
// branch (soft live-check caveat) instead of the series-positioning mode.
const HAS_YEAR_RE = /(?:(?:19|20)\d{2}\s*年?)|今年|去年|明年|最新|目前|现在|当前/;
// A digit-led token with "plus/-plus" etc. is a common typo shape. Detect it
// so the directive teaches naming rules instead of inventing a prefix.
const DOUBTFUL_MODEL_RE = /(?:[a-z]\s?\d{1,3}[-\s]?)?\d{2,5}[a-z]*(?:plus|puls|plius)\b/i;
function isStableConceptQuestion(question) {
  const q = String(question || '');
  return CONCEPT_RE.test(q) && !CONCRETE_CLAIM_Q_RE.test(q) && !RANKING_RE.test(q);
}

// A "plus" token LOOKS like a typo shape, but the search may have confirmed
// it as a real product (e.g. Ultra 9 290HX Plus: 36M Cache / 5.50 GHz from
// Intel, 24 cores from TechPowerUp, Arrow Lake-HX Refresh from 百度百科).
// Asking the user for a link in that case contradicts the "do not stop and
// ask" contract and pushes a 4B model back into refusal. Only give naming
// guidance when NO authoritative source gave this exact model a spec.
const SPEC_UNIT_RE = /\d+(?:\.\d+)?\s?(?:GB|MB|TB|bit|GHz|MHz|nm|W|TOPS|TFLOPS|核心|线程|核|cores?|threads?)|M\s?Cache/i;
// Whitelist only concrete domains / encyclopaedias. Bare words like 官网 or
// 官方 are trivially faked by spam pages and used to unlock "model confirmed"
// with two junk sources, silencing the naming-rule guidance.
const AUTHORITATIVE_RE = /(intel\.com|intel\.cn|amd\.com|nvidia\.(?:com|cn)|techpowerup\.com|anandtech\.com|tomshardware\.com|百度百科|baike\.)/i;
function normModel(s) { return String(s || '').replace(/[\s\-_.·]/g, '').toUpperCase(); }
function hasConfirmedModelSpec(evidence, question) {
  const m = String(question || '').match(DOUBTFUL_MODEL_RE);
  if (!m) return false;
  const token = normModel(m[0]);
  if (!token) return false;
  // Derive stems from BOTH raw and normalised forms. Matching only the
  // normalised "U9290HXPLUS" yields a false stem "9290HXP"; splitting the
  // raw "U9-290HXplus" on the hyphen yields the real "290HXP" shape.
  const stems = [token];
  const rawStem = String(m[0]).split(/[-\s]+/).find((p) => /^\d{3,5}[A-Z]{1,3}/i.test(p));
  const normStem = (token.match(/\d{3,5}[A-Z]{1,3}/) || [])[0];
  if (rawStem) stems.push(rawStem.toUpperCase());
  if (normStem) stems.push(normStem);
  const facts = (evidence && (evidence.keyFacts && evidence.keyFacts.length ? evidence.keyFacts : evidence.facts)) || [];
  const sources = (evidence && evidence.sources) || [];
  const bySource = new Map();
  for (const f of facts) {
    const text = normModel(f.text);
    // Accept the full token or any digits+letter stem (290HXPLUS / 290HXP).
    if (!stems.some((s) => text.includes(s))) continue;
    if (!SPEC_UNIT_RE.test(f.text || '')) continue;
    bySource.set(f.sourceId, (bySource.get(f.sourceId) || 0) + 1);
  }
  if (!bySource.size) return false;
  // One human-checked registry entry is enough; web sources need at least
  // two independent authoritative pages giving concrete specs.
  if (sources.some((s) => s.kind === 'verified' && bySource.has(s.id))) return true;
  const authoritative = sources.filter((s) => bySource.has(s.id) && AUTHORITATIVE_RE.test(
    String(s.title || '') + ' ' + String(s.url || '')
  )).length;
  return authoritative >= 2;
}

function buildDirective(evidence, question) {
  const q = String(question || (evidence && evidence.question) || '');
  const factual = !!(evidence && evidence.ok);
  const n = factual
    ? ((evidence.keyFacts && evidence.keyFacts.length) || (evidence.facts && evidence.facts.length) || 0)
    : 0;
  const s = (factual && evidence.sources && evidence.sources.length) || 0;
  const gaps = (evidence && evidence.gaps) || [];
  const doubtful = DOUBTFUL_MODEL_RE.test(q);
  const modelConfirmed = doubtful && hasConfirmedModelSpec(evidence, q);
  const parts = [modelConfirmed ? CONFIRMED_MODEL_CONTRACT : ANSWER_CONTRACT];

  if (!n) {
    // Internal status ONLY. Models copied the old status line into the answer
    // as a refusal; keep the wording factual and explicitly non-actionable.
    parts.push('内部状态：本轮检索没有取得可用证据；这是给你的状态说明，不要写进回答。');
    parts.push(RANKING_RE.test(q) && !HAS_YEAR_RE.test(q)
      ? '模式 · 系列定位：先给这个系列的定位与档次（面向谁、解决什么问题），再列判断维度（架构、核心/线程、缓存、功耗、持续性能、价格区间）；手头没有可核对的最新排名与具体型号，不报具体型号数字或跑分，不编造。以下为大致情况，按约定标注通用知识/未核实，不编造具体数字。'
      : isStableConceptQuestion(q)
        ? '模式 · 通用知识：这是一道稳定的概念/一般题。直接用你掌握的知识回答定义、原理和特点，先给结论；涉及具体型号数字时按约定标注未核实，不要编造。'
        : '模式 · 具体数值/时效题：先给出大致情况和已知范围，再说明「这个具体数值建议联网核实，以下是大致情况」；不要只回一句没有答案，也不要编造型号或参数。');
  } else {
    // A gap is a hint that this topic may need general knowledge. It is never
    // phrased as "资料未覆盖 X"/"unmentioned" — that made 4B models quote it.
    parts.push(gaps.length
      ? '模式 · 资料部分覆盖：资料里有的具体事实优先使用并标 [sN]；资料没讲到的部分按约定用通用知识接着答并标注未核实，不要停下来反问用户。'
      : '模式 · 资料覆盖：优先用【参考资料】里的事实作答，数字/型号/参数后标 [sN]；资料之外的补充按约定标注未核实。');
    parts.push('现有 ' + n + ' 条证据、' + s + ' 个来源。多型号对比时用表格逐项列出，再给一句总结；核验事实源按编号正常引用。');
  }
  // Only doubt the token when the search did NOT confirm it. With Intel /
  // TechPowerUp spec facts in hand, the normal answer contract above wins.
  if (doubtful && !modelConfirmed) {
    parts.push('这道题的型号写法存疑：先讲清这类后缀的命名规则，向用户要链接或完整型号；不猜前缀，不要断言这个型号不存在。');
  }
  // Bare generation questions ("14代HX和13代HX区别") carry no concrete model
  // and must NOT receive this rule — they are exactly about those families.
  if (/\d{3,5}[A-Za-z]{1,}/.test(q.replace(/[\s\-_.·]/g, ''))) {
    parts.push(GENERATION_RULE_LINE);
  }
  return parts.join('\n');
}

// ---- 2. Numeric / model claim extraction ----------------------------------
// Pull out hard claims (a number plus unit, or a product token). These are the
// only things worth checking — prose like "定位旗舰" cannot be hallucinated
// into a wrong spec and is left to the model's phrasing.
const CLAIM_RE = /(\d+(?:\.\d+)?\s?(?:GB|MB|TB|bit|GB\/s|Gbps|TOPS|TFLOPS|W|nm|核心|颗|系|代|年|月))/gi;

function extractClaims(answer) {
  const text = String(answer || '');
  const out = new Set();
  let m;
  CLAIM_RE.lastIndex = 0;
  while ((m = CLAIM_RE.exec(text))) out.add(m[1].replace(/\s+/g, '').toLowerCase());
  for (const t of (text.match(/\b(?:RTX\s?)?\d{3,5}[A-Za-z]*(?:\s?[vV]\d)?\b/gi) || [])) {
    out.add(t.replace(/\s+/g, '').toLowerCase());
  }
  return Array.from(out).filter(Boolean);
}

function evidenceText(evidence) {
  return (evidence.facts || []).map((f) => f.text).join(' ').toLowerCase().replace(/\s+/g, '');
}

// Map of normalised unit -> Set of numeric values appearing in a text. Used to
// detect CONTRADICTIONS (evidence gave a different value for the same unit),
// NOT mere "snippet didn't mention it". Web snippets are incomplete: the
// 2026-12-10 "5070ti" case had the model answer 16GB correctly but get killed
// because no fact sentence happened to contain "16GB". Only a value that
// clearly conflicts with an evidence value in the same unit is a hallucination.
function unitValues(text) {
  const map = new Map();
  const src = String(text || '');
  const re = /(\d+(?:\.\d+)?)\s?(GB\/S|GB|MB|TB|BIT|GBPS|TOPS|TFLOPS|MHZ|NM|W|年|月|核心|颗)/gi;
  let m;
  while ((m = re.exec(src))) {
    const unit = m[2].toUpperCase();
    const val = parseFloat(m[1]);
    // 中文里 "3W" "花费3W" 的 W 是「万」的缩写，不是瓦特。2026-12-10 实测：
    // 证据里 "花费3W" 被当成 W=3，和正确答案的 120W 判为冲突，把正常的
    // 9800X3D 答案整段降级成网页标题罗列。CPU/GPU 功耗不会低于 15W，且
    // 金额缩写前面几乎总有 费/价/元/万/¥ 这类字，据此把金额 W 排除。
    if (unit === 'W') {
      const before = src.slice(Math.max(0, m.index - 8), m.index);
      if (val < 15 || /费|价|元|万|块|[¥$]/.test(before)) continue;
    }
    if (!map.has(unit)) map.set(unit, new Set());
    map.get(unit).add(val);
  }
  return map;
}

// Strip search-result noise off a raw fact so the deterministic answer reads
// like prose, not a pasted webpage title.
function cleanFact(text) {
  return String(text || '').trim()
    .replace(/^[【\[][^】\]]{1,80}[】\]]\s*/, '')
    .replace(/^\d+\s*(?:天|小时|分钟)前\s*·?\s*/, '')
    .replace(/^\d{4}年\d{1,2}月\d{1,2}日\s*·\s*/, '') // "2025年2月24日 · "
    .replace(/\s*\[\d+(?:-\d+)?(?:\s*[,，]\s*\d+(?:-\d+)?)*\]/g, '') // [1-2] [5] anywhere
    .replace(/\.{2,}|…+$/, '')
    .trim();
}
function isSubstantiveFact(text) {
  const t = String(text || '');
  if (t.length < 10) return false;
  // Search-engine chrome, encyclopedia titles and ZOL/JD marketing carry no
  // answer. A bare "X（Y 20xx年发布的显卡）_百度百科" is a page title, not a fact.
  if (/为您提供|报价及图片|经销商报价|图片大全|参数_图片|论坛|立即购买|优惠券/.test(t)) return false;
  if (/百度百科|_[百度百科]|（[^）]{0,20}发布的?[^）]{0,8}）/.test(t) && t.indexOf('搭载') === -1 && t.indexOf('首发') === -1) return false;
  if (/^[【\[]?[^】\]]{0,60}(报价|参数|图片|评测|详解|价格走势)[^】\]]{0,60}[】\]]?$/.test(t)) return false;
  return /\d/.test(t) || /(显存|带宽|算力|发布|上市|售价|核心|架构|支持)/.test(t);
}

// ---- 3. Post-generation verification --------------------------------------
function verify(answer, evidence, question) {
  const text = String(answer || '');
  // Tokens the user themselves wrote can never be hallucinations. Normalise
  // brand prefixes and spacing so "RTX5090V2" matches the user's "5090V2".
  const canon = (s) => String(s || '').toLowerCase().replace(/(?:rtx|geforce|nvidia)/g, '').replace(/[\s\-_.]/g, '');
  const userTokens = (String(question || '').match(/\b\d{3,5}[A-Za-z]*(?:[vV]\d)?\b/g) || []).map(canon);
  if (!evidence || !evidence.ok) {
    // No evidence: flag the known disclaimer-then-guess pattern for logging.
    // Nothing here replaces the answer the user already saw.
    const disclaimer = DISCLAIMER_RE.test(text) && !CITE_RE.test(text);
    return { ok: !disclaimer, reason: disclaimer ? '无证据且含免责推测话术' : '', unsupported: [], conflict: false };
  }
  const hay = evidenceText(evidence);
  const claims = extractClaims(text);
  const evUnits = unitValues(evidence.facts.map((f) => f.text).join(' '));
  const anUnits = unitValues(text);
  // Only a value that CONTRADICTS an evidence value of the same unit is a
  // hallucination. A number absent from the snippets but present in the model
  // answer (e.g. 16GB, when no fact sentence happened to include it) is NOT
  // fabrication — that false positive used to nuke correct answers into the
  // source-title dump the user complained about.
  const unsupported = [];
  for (const [unit, values] of anUnits) {
    const evVals = evUnits.get(unit);
    if (!evVals || !evVals.size) continue; // evidence silent on this unit -> trust model
    for (const v of values) {
      // Calendar years/months are exact facts, not measurements: the 12%
      // tolerance would accept 1999 or 1800 against evidence "2025年"
      // (~240 years off), letting a wrong date wear a citation badge.
      const exact = unit === '年' || unit === '月';
      const supported = Array.from(evVals).some((e) => (
        exact ? e === v : Math.abs(e - v) / Math.max(e, v) <= 0.12
      ));
      if (!supported) unsupported.push(v + unit);
    }
  }
  // Bare product-model tokens: only block when the token is neither in the
  // evidence nor written by the user themselves. Spelling variants (RTX5090V2
  // vs 5090V2) must never be called fabrication.
  for (const c of claims) {
    if (/^[a-z0-9]{3,}$/i.test(c) && !/(gb|mb|tb|bit|tops|w|hz|年|月|核心|颗)$/i.test(c)) {
      if (hay.indexOf(c) !== -1 || userTokens.indexOf(canon(c)) !== -1) continue;
      // A digit-led token not in evidence and not from the user could be a
      // fabricated model number — but only block the clearly stale families.
      if (STALE_HARDWARE_RE.test(c)) unsupported.push(c);
    }
  }
  const staleToken = (text.match(STALE_HARDWARE_RE) || [])[0] || '';
  const staleInEvidence = staleToken && hay.indexOf(staleToken.toLowerCase().replace(/\s+/g, '')) !== -1;
  const hasDisclaimer = DISCLAIMER_RE.test(text) && !CITE_RE.test(text);
  const hasCitations = CITE_RE.test(text);
  const reasons = [];
  if (unsupported.length) reasons.push('答案含证据里没有的数字/型号：' + unsupported.join('、'));
  if (staleToken && !staleInEvidence) reasons.push('答案含证据里没有的过时硬件型号：' + staleToken);
  if (hasDisclaimer) reasons.push('答案含免责推测话术且未引用证据');
  // conflict = a concrete value/model directly contradicts trusted evidence.
  // It is a log/history marker only; the renderer never swaps the answer.
  const conflict = unsupported.length > 0 || !!(staleToken && !staleInEvidence);
  return { ok: reasons.length === 0, reason: reasons.join('；'), unsupported, staleToken, hasCitations, claims, conflict };
}

// ---- 4. Deterministic fallback (non-live path only) -----------------------
// Kept for offline/e2e composition. It never says "can't answer": it gives a
// concrete next step and labels the limits. The live path never calls this.
function fallback(evidence, question) {
  if (!evidence || !evidence.ok) {
    return '本轮没有找到可靠资料可以做逐条核对；以下是大致情况（未联网核实）。给一个链接或完整型号后，我可以再核对具体参数。';
  }
  // Turn atomic facts into a readable paragraph, NOT a pasted list of webpage
  // titles. The old format ("【..报价_参数_图片 s1】- .. s1") made users feel
  // they were being shown search results instead of an answer (2026-12-10).
  // CRITICAL (2026-12-12): prefer keyFacts — the brain has already filtered
  // out bare titles, kept every verified spec card, and balanced entities.
  // Iterating raw evidence.facts here used to ship the SAME title garbage the
  // prompt no longer contained, so a degraded answer looked worse than the
  // streamed one and failed the E2E "citable fallback" assertion.
  const srcById = new Map((evidence.sources || []).map((s) => [s.id, s]));
  const verifiedFirst = (arr) => arr.slice().sort((a, b) => {
    const av = srcById.get(a.sourceId) && srcById.get(a.sourceId).kind === 'verified' ? 0 : 1;
    const bv = srcById.get(b.sourceId) && srcById.get(b.sourceId).kind === 'verified' ? 0 : 1;
    return av - bv;
  });
  const pool = evidence.keyFacts && evidence.keyFacts.length
    ? evidence.keyFacts
    : verifiedFirst(evidence.facts || []);
  const seen = new Set();
  const items = [];
  for (const f of verifiedFirst(pool)) {
    const clean = cleanFact(f.text);
    if (!isSubstantiveFact(clean)) continue;
    const key = clean.replace(/[\s。,,，]/g, '').toLowerCase().slice(0, 30);
    if (seen.has(key)) continue;
    seen.add(key);
    items.push({ text: clean, id: f.sourceId });
    if (items.length >= 10) break;
  }
  if (!items.length) {
    // No substantive fact survived filtering. Never dump raw title/HTML
    // chrome here. State the limit, then hand the user a concrete next step.
    return '这次搜到的网页没有能直接回答「' + String(question || '') + '」的可用内容（多是标题、导航页或无关公告）。以下是基于通用知识的大致情况（未联网核实）；给一个链接或完整型号后可以再核对。';
  }
  let body = items.map((it) => it.text.replace(/[。.]$/, '') + ' [' + it.id + ']').join('；');
  if (!/[。！？]$/.test(body)) body += '。';
  const lines = ['联网检索到的资料显示：' + body];
  if (evidence.gaps && evidence.gaps.length) {
    lines.push('资料还没覆盖：' + evidence.gaps.map((g) => g.replace(/^资料未明确覆盖\s*/, '')).join('、') + '。');
  }
  return lines.join('\n');
}

// Compose (non-live/e2e only): run the answer through verification and build
// a citable fallback when the check fails. Live chat uses composeLive instead
// so text already streamed to the user is never replaced.
// The question's own entities are always "allowed" — if the USER wrote 5090V2,
// the model is free to repeat that spelling even when the evidence says
// "5090 D v2". Otherwise a correct answer gets destroyed over spelling.
function compose(answer, evidence, question) {
  const check = verify(answer, evidence, question);
  if (check.ok) {
    let content = String(answer || '');
    // Small models frequently forget the inline [n] markers even when every
    // claim IS grounded. Rather than nag the model, append the source list
    // deterministically so factual answers remain traceable.
    if (!CITE_RE.test(content) && evidence && evidence.sources && evidence.sources.length) {
      const verified = evidence.sources.filter((s) => s.kind === 'verified').slice(0, 4);
      const others = evidence.sources.filter((s) => s.kind !== 'verified').slice(0, 3);
      const picking = verified.length ? verified : others;
      if (picking.length) {
        const label = (s) => {
          if (s.kind === 'verified') return '核验资料（' + s.checkedAt + ' 核对）';
          const t = cleanFact(s.title);
          return t.length > 34 ? t.slice(0, 34) + '…' : t;
        };
        content += '\n\n参考来源：' + picking.map((s) => '[' + s.id + '] ' + label(s)).join('；');
      }
    }
    return { content, degraded: false, check };
  }
  return { content: fallback(evidence, question), degraded: true, check };
}

// Live path for answers the user has ALREADY watched stream in. PASS-THROUGH:
// verify() still records conflicts for logs/history markers, but no failed
// check may replace visible text. No three-way client does post-generation
// replacement; it only makes the answer "change face" when scrolling back.
function composeLive(answer, evidence, question) {
  const text = String(answer || '');
  const check = verify(text, evidence, question);
  return { content: text, degraded: false, check };
}

module.exports = { ANSWER_CONTRACT, buildDirective, verify, fallback, compose, composeLive, extractClaims };
