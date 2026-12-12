// answer-mouth.js — the answer "mouth" of ModelLodge web search.
//
// Responsibility: (1) tell the model exactly how to write from an evidence
// pack; (2) after generation, CHECK the answer against that pack and refuse to
// ship claims the evidence cannot support. Unlike the old approach
// ("detect a hallucination pattern -> replace the whole answer with 'enable
// web search'"), a failed check here degrades to a deterministic answer built
// out of the very facts we retrieved. The user still gets real information.

const DISCLAIMER_RE = /无法实时获取|无法(?:访问|获取).{0,6}(?:实时|最新)|由于我无法|鉴于我无法|普遍预期|基于.{0,10}(?:推测|预期|传闻|趋势)|可能.{0,8}(?:尚未|还未)正式发布|传闻中的?产品|不构成购买建议|以.{0,6}官方.{0,6}为准/;
const CITE_RE = /\[[a-z]?\d+(?:-[a-z]?\d+)?\]/i;
// Known stale/fabricated hardware tokens from the old training cutoff. If the
// evidence never mentions one, its appearance in the answer is a hallucination
// and triggers the deterministic fallback — no regex needed in app.js.
const STALE_HARDWARE_RE = /GDDR6X|DLSS\s?3(?:\.0)?|RTX\s?5000|Ada\s?Lovelace|GA103|CDNA\s?3|RTX\s?60\d{2}/i;

// ---- 1. Pre-generation directive ------------------------------------------
function buildDirective(evidence) {
  if (!evidence || !evidence.ok) {
    return '联网检索没有取得可用证据。涉及最新产品/型号/价格/年份时，直接回答「没有搜到可靠资料」，不要凭记忆编造具体型号、参数或数字。';
  }
  // Count the facts actually injected (keyFacts), not the raw scrape. Saying
  // "现有 44 条证据" while only 14 reach the prompt made a 4B model hedge and
  // invent "other" data it never received.
  const n = (evidence.keyFacts && evidence.keyFacts.length) || evidence.facts.length;
  const s = evidence.sources.length;
  const gaps = evidence.gaps && evidence.gaps.length ? '\n资料未覆盖：' + evidence.gaps.join('；') + '。' : '';
  return [
    '联网检索已经由系统执行完毕，真实证据附在下面的【可用证据】里。回答规则：',
    '1. 只依据证据条目作答，每一条数字/型号/参数后面用它的 [来源编号] 标注，例如「24GB 显存 [s1]」。',
    '2. 证据里写了什么就肯定地复述什么，不要说「可能」「或许」「建议参考官网」；证据没写的直接说资料未提及。',
    '3. 严禁凭记忆补充证据里没有的型号、参数、数字、年份，也不要写「无法实时获取/基于普遍预期推测」这类话术。',
    '4. 用户问多个型号的区别时，用表格按型号逐项列出证据里的参数，再给一句总结。',
    '5. 标为「核验事实源」的内容是人工核对过的缓存数据（带核对日期），不是刚才网页抓来的，引用时照常用其编号即可。',
    '现有 ' + n + ' 条证据、' + s + ' 个来源。' + gaps,
  ].join('\n');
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
    // No evidence at all: only reject the known-disclaimer-then-guess pattern.
    const disclaimer = DISCLAIMER_RE.test(text) && !CITE_RE.test(text);
    return { ok: !disclaimer, reason: disclaimer ? '无证据且含免责推测话术' : '', unsupported: [] };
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
  return { ok: reasons.length === 0, reason: reasons.join('；'), unsupported, staleToken, hasCitations, claims };
}

// ---- 4. Deterministic fallback --------------------------------------------
// Build a real, citable answer from the evidence itself. This is the key
// difference from the old destructive refusal: the user is never left empty.
function fallback(evidence, question) {
  if (!evidence || !evidence.ok) {
    return '联网检索没有找到可靠资料，无法回答「' + String(question || '') + '」。可以换个更具体的关键词重试，或点「重新生成」。';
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
    // No substantive fact survived filtering. Never dump the raw title/HTML
    // chrome here — that is the "搜出来一堆政府网站/百度百科标题" the user
    // sees as a broken answer. Be honest instead, with a concrete next step.
    return '这次联网搜到的网页没有能直接回答「' + String(question || '') + '」的可靠内容（搜到的多是导航页、百科或无关公告），所以没有拿它们拼凑答案。可以换个更具体的关键词再问一次，或点「重新生成」重试。';
  }
  let body = items.map((it) => it.text.replace(/[。.]$/, '') + ' [' + it.id + ']').join('；');
  if (!/[。！？]$/.test(body)) body += '。';
  const lines = ['联网检索到的资料显示：' + body];
  if (evidence.gaps && evidence.gaps.length) {
    lines.push('资料还没覆盖：' + evidence.gaps.map((g) => g.replace(/^资料未明确覆盖\s*/, '')).join('、') + '。');
  }
  return lines.join('\n');
}

// Compose: run the model's answer through verification, degrade if needed.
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

// Live path for web-driven answers the user has ALREADY watched stream in.
// Replacing that visible text with a different fallback after generation made
// the answer "change" when scrolling back (2026-12-10 report). Only a CONCRETE
// contradiction — a number that conflicts with an evidence value, or a known
// stale hardware token — justifies a replacement; a missing citation is not a
// reason to throw away the answer the user just read.
function composeLive(answer, evidence, question) {
  const text = String(answer || '');
  const check = verify(text, evidence, question);
  if (check.ok) return { content: text, degraded: false, check };
  const hard = check.unsupported.length > 0 || !!check.staleToken;
  if (!hard) return { content: text, degraded: false, check };
  return { content: fallback(evidence, question), degraded: true, check };
}

module.exports = { buildDirective, verify, fallback, compose, composeLive, extractClaims };
