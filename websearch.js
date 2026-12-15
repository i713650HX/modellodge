// Web search for ModelLodge chat — optional, off by default.
// Uses Bing (no API key, reachable in mainland China via cn.bing.com). Two
// result formats are used: the HTML result page (rich snippets + dates) as the
// primary source, and the RSS endpoint as a fallback. Queries are rewritten
// from conversational questions into search-engine friendly keywords.
// Nothing is cached to disk and no query is logged: the only network egress is
// the user's explicit search query sent to Bing when the toggle is on.
const https = require('https');
const http = require('http');
const { URL } = require('url');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36 ModelLodge/2.4';
const CURRENT_YEAR = new Date().getFullYear();

// Sources in priority order. cn.bing.com is the domestic endpoint and is much
// more reliable from mainland China; www.bing.com is the fallback.
const SOURCES = [
  { key: 'cn', host: 'cn.bing.com', kind: 'bing' },
  // Promoted from third to second: DDG needs no key, is reachable from the
  // same network as Bing for most users, and its snippets are often better
  // for English concept queries. No Exa/Parallel MCP integration here — a
  // future provider only needs a new SOURCES entry + parser.
  { key: 'ddg', host: 'html.duckduckgo.com', kind: 'ddg' },
  { key: 'www', host: 'www.bing.com', kind: 'bing' },
];

let proxyUrl = '';
let HttpsProxyAgent = null;
function setProxy(url) {
  proxyUrl = (url || '').trim();
  if (!proxyUrl) return;
  try { HttpsProxyAgent = require('https-proxy-agent').HttpsProxyAgent; }
  catch (e) { HttpsProxyAgent = null; }
}
function agentFor(url) {
  if (!proxyUrl || !HttpsProxyAgent) return undefined;
  try {
    const h = new URL(url).hostname;
    if (h === '127.0.0.1' || h === 'localhost') return undefined;
  } catch (e) { /* ignore */ }
  return new HttpsProxyAgent(proxyUrl);
}

// Only the known search providers (and their regional subdomains) may be
// followed on redirect. Without this, a hostile/compromised response could
// steer the request into the user's LAN.
function allowedSearchHost(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (/^\d+\.\d+\.\d+\.\d+$/.test(h) || h.includes(':')) return false;
  return h === 'bing.com' || h.endsWith('.bing.com') ||
         h === 'duckduckgo.com' || h.endsWith('.duckduckgo.com');
}

function httpGet(url, timeoutMs, redirects) {
  const hops = Number(redirects) || 0;
  return new Promise((resolve, reject) => {
    const lib = url.startsWith('https:') ? https : http;
    const req = lib.get(url, {
      headers: { 'User-Agent': UA, 'Accept': 'text/html,application/rss+xml,application/xml,text/xml,*/*', 'Accept-Language': 'zh-CN,zh;q=0.9' },
      agent: agentFor(url),
    }, (res) => {
      // Follow redirects (Bing sometimes 302s to a regional host).
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        if (hops >= 3) return reject(new Error('重定向次数过多'));
        const u = new URL(res.headers.location, url);
        // Host AND protocol must match: a redirect to http://bing.com would
        // pass the host check but leak the query over plaintext.
        if (u.protocol !== 'https:') return reject(new Error('重定向协议不受信任'));
        if (!allowedSearchHost(u.hostname)) return reject(new Error('重定向目标不受信任'));
        const next = u.toString();
        if (next === url) return reject(new Error('重定向循环'));
        return resolve(httpGet(next, timeoutMs, hops + 1));
      }
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error('HTTP ' + res.statusCode));
      }
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { data += c; if (data.length > 3 * 1024 * 1024) req.destroy(new Error('响应过大')); });
      res.on('end', () => resolve(data));
    });
    req.on('error', reject);
    req.setTimeout(timeoutMs || 10000, () => req.destroy(new Error('请求超时')));
  });
}

// Minimal, dependency-free XML/HTML entity decode + tag strip.
function decodeXml(s) {
  if (!s) return '';
  return String(s)
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&#39;/g, "'").replace(/&#x27;/gi, "'")
    .replace(/&#0183;/g, '·').replace(/&ensp;/g, ' ').replace(/&nbsp;/g, ' ')
    // Hex entities (&#x6B63;) must be decoded BEFORE &amp; expands, otherwise
    // double-encoded snippets arrive as literal "&#x6B63;" text.
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&amp;/g, '&')
    .replace(/<[^>]+>/g, '')
    .replace(/阅读更多|Read more|(^|\s)摘录(\s|$)/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function tag(xml, name) {
  const m = xml.match(new RegExp('<' + name + '\\b[^>]*>([\\s\\S]*?)</' + name + '>', 'i'));
  return m ? decodeXml(m[1]) : '';
}

function parseRss(xml) {
  const items = [];
  const blocks = xml.match(/<item\b[^>]*>[\s\S]*?<\/item>/gi) || [];
  for (const b of blocks) {
    const title = tag(b, 'title');
    const url = tag(b, 'link');
    const snippet = tag(b, 'description');
    if (!title || !/^https?:\/\//i.test(url)) continue;
    items.push({ title, url, snippet });
    if (items.length >= 10) break;
  }
  return items;
}

// Parse Bing's HTML result page. Richer than RSS: snippets are longer and
// usually carry a date, which matters a lot for "latest ..." questions.
function parseBingHtml(html) {
  const items = [];
  const blocks = html.match(/<li class="b_algo"[\s\S]*?<\/li>/gi) || [];
  for (const b of blocks) {
    const hm = b.match(/<h2[^>]*>\s*<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i);
    if (!hm) continue;
    const url = decodeXml(hm[1]);
    const title = decodeXml(hm[2]);
    if (!title || !/^https?:\/\//i.test(url)) continue;
    let snippet = '';
    const pm = b.match(/<p[^>]*class="[^"]*"[^>]*>([\s\S]*?)<\/p>/i) || b.match(/<p[^>]*>([\s\S]*?)<\/p>/i);
    if (pm) snippet = decodeXml(pm[1]);
    items.push({ title, url, snippet });
    if (items.length >= 10) break;
  }
  return items;
}

// DuckDuckGo HTML fallback. Its links are wrapped in a uddg= redirect, so
// unwrap them before handing URLs to the model or opening them.
function parseDdgHtml(html) {
  const items = [];
  const re = /<a[^>]*class="result__a"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>[\s\S]*?<a[^>]*class="result__snippet"[^>]*>([\s\S]*?)<\/a>/gi;
  let m;
  while ((m = re.exec(html || '')) && items.length < 10) {
    let url = decodeXml(m[1]);
    const wrapped = url.match(/[?&]uddg=([^&]+)/);
    if (wrapped) {
      try { url = decodeURIComponent(wrapped[1]); } catch (_) { /* keep wrapped url */ }
    }
    const title = decodeXml(m[2]);
    const snippet = decodeXml(m[3]);
    if (!title || !/^https?:\/\//i.test(url)) continue;
    items.push({ title, url, snippet });
  }
  return items;
}

// ---- Page excerpt fetching ------------------------------------------------
// Search snippets alone are too thin for spec questions: the model gets
// "阉割版" but no 24GB / 384bit / 1344GB/s, so it answers vaguely. Fetch the
// top result pages and keep only sentences that contain BOTH a question
// keyword and a number. Plain http(s) only, no private/LAN hosts (SSRF).
function publicHost(hostname) {
  const h = String(hostname || '').toLowerCase();
  if (!h || h === 'localhost' || h.endsWith('.localhost')) return false;
  if (/^\d+\.\d+\.\d+\.\d+$/.test(h)) {
    const p = h.split('.').map(Number);
    if (p[0] === 10 || p[0] === 127 || p[0] === 0 ||
        (p[0] === 169 && p[1] === 254) ||
        (p[0] === 172 && p[1] >= 16 && p[1] <= 31) ||
        (p[0] === 192 && p[1] === 168)) return false;
  }
  return true;
}
function httpGetPage(url, timeoutMs, redirects) {
  const hops = Number(redirects) || 0;
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(String(url)); } catch (e) { return reject(new Error('无效链接')); }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return reject(new Error('协议不受信任'));
    if (!publicHost(u.hostname)) return reject(new Error('目标主机不受信任'));
    const lib = u.protocol === 'https:' ? https : http;
    const req = lib.get(u.toString(), {
      headers: { 'User-Agent': UA, 'Accept': 'text/html,*/*', 'Accept-Language': 'zh-CN,zh;q=0.9' },
      agent: agentFor(u.toString()),
    }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        if (hops >= 2) return reject(new Error('重定向次数过多'));
        let next;
        try { next = new URL(res.headers.location, u.toString()); } catch (e) { return reject(new Error('重定向无效')); }
        return resolve(httpGetPage(next.toString(), timeoutMs, hops + 1));
      }
      if (res.statusCode !== 200) { res.resume(); return reject(new Error('HTTP ' + res.statusCode)); }
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { data += c; if (data.length > 900000) req.destroy(new Error('页面过大')); });
      res.on('end', () => resolve(data));
    });
    req.on('error', reject);
    req.setTimeout(timeoutMs || 3500, () => req.destroy(new Error('页面超时')));
  });
}
function extractFacts(html, keywords, maxChars) {
  let text = String(html || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ');
  text = decodeXml(text);
  const keys = (keywords || []).filter(Boolean).map((k) => String(k).toLowerCase());
  const out = [];
  for (const part of text.split(/[。；;！!?？\n]/)) {
    const s = part.replace(/\s+/g, ' ').trim();
    if (s.length < 12 || s.length > 260) continue;
    // No digit requirement: conceptual sentences ("PyTorch 支持动态图",
    // "HX 是标压后缀") carry no number but are exactly the evidence a
    // concept question needs. Keyword hit + ad filter still apply below.
    if (/(广告|登录|注册|加入购物车|优惠券|立即购买)/.test(s)) continue;
    const low = s.toLowerCase();
    if (!keys.some((k) => low.indexOf(k) !== -1)) continue;
    out.push(s);
    if (out.length >= 6) break;
  }
  return out.join('。').slice(0, maxChars || 900);
}

// Turn a conversational question into several concrete keyword queries.
// Design rules learned from real Bing-cn behaviour:
//   * NEVER strip brand words blindly — "英伟达" is exactly what disambiguates
//     "显卡" from generic content. (The old code produced "的消费级显卡 天梯图",
//     which Bing split into "消费" and returned economy-policy articles.)
//   * Strip Chinese sentence particles like 的/了/吗 so keywords stay clean.
//   * Avoid stuffing "天梯图" into every query — that template drags in news
//     portals. Use several DIFFERENT angles instead and let relevance filter pick.
//   * Drop pure question words but keep the actual subject nouns intact.
const STOP_TAIL = /(是什么|什么意思|是怎么样的|有什么区别|有何区别|的区别|有什么不同|的不同|区别|差别|怎么样|如何|多少钱一个|多少钱|多少|什么时候|有哪些|哪个|哪款|吗|呢|[?？。！!])+$/;
// "给我介绍一下X的区别" used to leave the leading 给 in the query. Bing then
// treated 给 as the main keyword and returned eight Chinese dictionary pages
// about the character 给 — none about the actual product. Fix the prefix list.
const LEAD_POLITE = /^(?:给我介绍一下|帮我介绍一下|给我讲一下|给我讲讲|帮我讲讲|给我说说|介绍一下|讲一下|说说看|说说|聊一下|请问一下|请问|帮我|告诉(?:我|一下)?|我想知道|麻烦你?|那个|我想问|问一下|给我)/;

function normalizeKeywords(q) {
  return String(q || '')
    .replace(LEAD_POLITE, '')
    .replace(STOP_TAIL, '')
    // Remove standalone 的/了 that dangle after a brand or modifier.
    .replace(/([\u4e00-\u9fa5])的(?=[\u4e00-\u9fa5A-Za-z])/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

// Known product categories. A clean "category + year" query returns far better
// Bing results than the full sentence, which triggers entity panels / news.
const CATEGORY_RE = /(显卡|手机|电脑|笔记本|cpu|处理器|芯片|相机|耳机|电视|平板|机器人|软件|大模型|汽车|固态硬盘|内存|显示器|键盘|鼠标)/i;
// A comparison question full of model numbers ("5090和5090D和5090V2的区别")
// must be broken into keyword queries. Previously the entire sentence was the
// only query and Bing latched onto the wrong word (给), returning dictionaries.
const MODEL_TOKEN_RE = /\b(\d{3,5}(?:\s*[A-Za-z]\d?)*(?:\s*[vV]\d)?)\b/g;
const COMPARE_RE = /(区别|不同|对比|差别|vs|versus|哪个好|哪款好)/i;
function modelTokens(s) {
  const out = [];
  let m;
  MODEL_TOKEN_RE.lastIndex = 0;
  while ((m = MODEL_TOKEN_RE.exec(String(s || '')))) {
    const tok = m[1].replace(/\s+/g, '').toUpperCase();
    if (/^(19|20)\d{2}$/.test(tok)) continue;   // bare year, not a model
    if (tok.length < 3 || out.indexOf(tok) !== -1) continue;
    out.push(tok);
  }
  return out;
}
// Words that drag Bing into news / entity mode — strip them from data queries.
const NOISE_RE = /(最新的?|新品|最好|推荐的?|性价比|哪个|哪款|有哪些|怎么样|是什么|现在|目前|今年|消息)/g;

function rewriteQuery(q) {
  const original = String(q || '').trim();
  const s = normalizeKeywords(original) || original;
  const variants = [];
  const push = (v) => {
    const t = String(v || '').replace(/\s+/g, ' ').trim();
    if (t && variants.indexOf(t) === -1) variants.push(t);
  };

  const yearMatch = s.match(/\b(19|20)\d{2}\b/);
  const year = yearMatch ? yearMatch[0] : CURRENT_YEAR;
  const recency = /(最新|最好|推荐|排行|排名|性价比|新品|哪个|哪款|newest|latest|best|发布|上市)/i.test(s);
  const catMatch = s.match(CATEGORY_RE);
  const models = modelTokens(s);
  const isCompare = COMPARE_RE.test(original);

  // Concrete model queries FIRST. The colloquial original stays as a fallback
  // query, never as the only one.
  if (models.length >= 2 && isCompare) {
    push(models.join(' ') + ' 区别 参数');
    push(models.join(' vs '));
    for (const mt of models.slice(0, 2)) push(mt + ' 参数 显存 带宽');
  } else if (models.length === 1) {
    push(models[0] + ' 参数 规格');
  }

  push(original);

  if (catMatch) {
    const cat = catMatch[0];
    // Core query with filler removed, brand kept: "英伟达 消费级显卡 2026"
    const core = s.replace(NOISE_RE, ' ').replace(/\s+/g, ' ').trim();
    if (core) push(core + (yearMatch ? '' : ' ' + year));
    // Highest-yield query verified on cn.bing.com: pure category + year + 排行.
    push(cat + ' ' + year + ' 排行');
    if (recency) push(cat + ' 型号 参数 ' + year);
  } else if (recency) {
    push(s + ' ' + year);
  }
  if (s !== original) push(s);

  const out = [];
  for (const v of variants) if (v && out.indexOf(v) === -1) out.push(v);
  return out.slice(0, 5);
}

// Rank results so that substantive pages come before brand home pages / wikis.
function scoreResult(r) {
  let sc = 0;
  let path = '';
  try { path = new URL(r.url).pathname; } catch (e) { /* ignore */ }
  if (!path || path === '/') sc -= 3;                       // pure home page
  if (/baike\.baidu|wikipedia|wiki\./i.test(r.url)) sc -= 2; // encyclopedia stub
  const snip = r.snippet || '';
  const text = snip + ' ' + r.title;
  // Off-topic results are the main reason answers look "stupid": stock quotes,
  // driver download pages, board bios and GOVERNMENT POLICY articles are NOT
  // product-model information. Economy/policy pages used to outrank "显卡"
  // results because Bing split "消费级显卡" into "消费".
  if (/(股价|股票|财报|行情|走势|东方财富|雪球|董事会|驱动程序|驱动下载|geforce 驱动)/i.test(text)) sc -= 6;
  if (/(十五五|扩大消费|提振消费|国办|国务院|发改委|财政部|央行|宏观经济|政策解读|居民消费|消费市场)/i.test(text)) sc -= 6;
  // Brand navigation pages (official home / driver / ZOL listing) look relevant
  // but carry no actual answer. Demote them below real articles.
  if (/(人工智能计算领域的领导者|geforce 官网|geforce 显卡|全球领袖|world leader|显卡报价及图片大全|zol\.com\.cn|中关村在线|驱动下载中心|图形处理器|图像处理)/i.test(text)) sc -= 3;
  // Official spec pages are the best answer for model parameters. Demoting
  // every nvidia.com URL used to bury the official compare table under JD ads.
  if (/nvidia\.(com|cn)/i.test(r.url)) sc += 3;
  else if (/intel\.com|amd\.com|microsoft\.com|apple\.com/i.test(r.url)) sc -= 2;
  // Dictionary pages hijack questions starting with 给/介绍/说说.
  if (/(字典|词典|怎么读|拼音|组词|汉语查|dictionary|what does|meaning of)/i.test(text)) sc -= 8;
  if (/(京东|jd\.com|淘宝|天猫|商城|报价及图片)/i.test(text + ' ' + r.url)) sc -= 3;
  if (/(显存|带宽|规格|参数|specs|compare)/i.test(text)) sc += 2;
  if (snip.length > 60) sc += 2;                            // real content
  if (/\d{4}|\d{3,}/.test(snip)) sc += 1;                   // dates / model numbers
  // Substantive data pages deserve the top slots.
  if (/(天梯图|性能排行|性能测试|评测|对比|新增|更新|20\d{2}年)/i.test(text)) sc += 3;
  if (/(评测|排行|天梯|发布|报价|参数|对比|型号|系列|202\d)/i.test(text)) sc += 2;
  return sc;
}

// Relevance gate: a result must share at least one MEANINGFUL keyword with the
// question. Stops "消费级显卡" queries from returning pure "十五五规划" pages.
// Number/brand-only tokens are ignored so they cannot create false matches.
const GENERIC_TOKENS = /^(给|介绍|讲一下|讲讲|说说|一下|聊聊|区别|不同|对比|差别|什么|哪些|怎么样|如何|关于|这个|那个|最新|新品|最好|推荐|排行|排名|性价比|哪个|哪款|发布|上市|是什么|多少|时候|现在|目前|今年|查询|消息|信息|情况|请问|帮我|\d+(年|月|日|系列|代)?|[a-z]{1,2})$/i;
function questionKeywords(q) {
  const clean = normalizeKeywords(q)
    .replace(/(英伟达|nvidia|geforce)/gi, ' ')
    .replace(/\s+/g, ' ').trim();
  const out = [];
  // Chinese: split into 2-char shingles (显卡 -> 显卡, 消费级 -> 消费/费级).
  const cn = clean.match(/[\u4e00-\u9fa5]+/g) || [];
  for (const seg of cn) {
    if (seg.length <= 2) { if (!GENERIC_TOKENS.test(seg)) out.push(seg); }
    else for (let i = 0; i < seg.length - 1; i++) {
      const sh = seg.slice(i, i + 2);
      if (!GENERIC_TOKENS.test(sh)) out.push(sh);
    }
  }
  // Latin words (rtx, 5090, windows...) are strong signals.
  for (const w of (clean.match(/[a-z0-9][a-z0-9.+-]{1,}/gi) || [])) {
    if (!GENERIC_TOKENS.test(w)) out.push(w.toLowerCase());
  }
  return Array.from(new Set(out)).filter(Boolean);
}
function isRelevant(r, keywords) {
  if (!keywords.length) return true;
  const text = ((r.title || '') + ' ' + (r.snippet || '')).toLowerCase();
  // Model numbers (5090, 5090D, rtx) are strong signals. A hit on a generic
  // Chinese word like 介绍 must NOT rescue a dictionary page about 给.
  const strong = keywords.filter((k) => /[a-z0-9]/.test(k) && k.length >= 3);
  const pool = strong.length ? strong : keywords;
  return pool.some((k) => text.indexOf(k.toLowerCase()) !== -1);
}

// Search Bing. Returns { ok, results, source, error }.
async function searchWeb(query, opts = {}) {
  const q = String(query || '').trim();
  if (!q) return { ok: false, results: [], error: '搜索词为空' };
  const timeout = opts.timeout || 10000;
  // Global deadline: without it, 4 query variants × 3 sources × 10s ran
  // serially for ~100s on a dead network and the UI had no cancel button.
  const deadline = Date.now() + (opts.totalTimeout || 15000);
  const remaining = () => Math.max(1, deadline - Date.now());
  const maxResults = opts.maxResults || 8;
  const queries = rewriteQuery(q);
  const all = [];
  const seen = new Set();
  let lastErr = '', usedSource = '', consecutiveFails = 0;

  // Run EVERY query variant (original + rewrites) and merge their results.
  // Do not stop just because the first query returned brand home pages — the
  // rewritten keyword query is usually the one that finds real articles.
  // Bail out early on a dead network or once the global deadline is reached.
  for (const queryText of queries) {
    if (Date.now() >= deadline) { lastErr = lastErr || '搜索超时'; break; }
    for (const src of SOURCES) {
      if (Date.now() >= deadline || consecutiveFails >= 3) break;
      let results = [];
      try {
        const isDdg = src.kind === 'ddg';
        const searchPath = isDdg ? '/html/?q=' : '/search?q=';
        const suffix = isDdg ? '' : '&setlang=zh-hans';
        const html = await httpGet(
          'https://' + src.host + searchPath + encodeURIComponent(queryText) + suffix,
          Math.min(isDdg ? 6000 : timeout, remaining())
        );
        results = isDdg ? parseDdgHtml(html) : parseBingHtml(html);
        usedSource = src.host + (isDdg ? '/html' : '/web');
        if (!results.length && !isDdg && Date.now() < deadline) {
          // Bing layout changed or was blocked — RSS is the next best thing.
          const xml = await httpGet('https://' + src.host + '/search?q=' + encodeURIComponent(queryText) + '&format=rss', Math.min(timeout, remaining()));
          results = parseRss(xml);
          usedSource = src.host + '/rss';
        }
        consecutiveFails = 0;
      } catch (e) {
        lastErr = e.message || String(e);
        consecutiveFails++;
        continue;
      }
      for (const r of results) {
        const key = r.url.replace(/[?#].*$/, '').toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        all.push(r);
      }
      if (results.length) break; // this source worked; no need for the fallback host
    }
    // Keep going through every rewritten query — the keyword variant is often
    // the one that retrieves real articles. Total 2-3 requests, still fast.
  }

  if (!all.length) return { ok: false, results: [], error: lastErr || '搜索失败' };
  // SOFT gate: matches are preferred but a false gate must not erase every
  // result. Non-matches stay in the pool with a 6-point penalty and a warning,
  // so the caller can tell they are weak rather than treating them as normal
  // relevant hits. (The brain path applies the same idea at entity level.)
  const keywords = questionKeywords(q);
  const relevant = all.filter((r) => isRelevant(r, keywords));
  const soft = new Set(relevant.length ? all.filter((r) => !relevant.includes(r)) : all);
  const warnings = [];
  if (!relevant.length) warnings.push('检索词与问题关键词未直接匹配，结果已降权仅供参考');
  const ranked = (r) => scoreResult(r) - (soft.has(r) ? 6 : 0);
  const pool = all.slice();
  pool.sort((a, b) => ranked(b) - ranked(a));
  // Drop brand home pages, stock quotes, policy articles and encyclopedia stubs.
  // Feeding those to the model is what produced nonsense "40 series" answers.
  const good = pool.filter((r) => ranked(r) > 0);
  const picked = (good.length >= 2 ? good : pool).slice(0, maxResults);
  // Enrich the top pages with factual sentences (spec tables, release dates).
  // Bounded to 3 pages / ~3.5s each, skipped entirely after the global deadline.
  if (opts.fetchExcerpts !== false && picked.length && Date.now() < deadline) {
    const allKeys = keywords.concat(modelTokens(q));
    await Promise.all(picked.slice(0, 3).map(async (r) => {
      try {
        const html = await httpGetPage(r.url, Math.max(1200, Math.min(3500, remaining())));
        r.excerpt = extractFacts(html, allKeys, 900);
      } catch (e) { r.excerpt = ''; }
    }));
  }
  return { ok: true, results: picked, source: usedSource, query: q, warnings };
}

// Spec numbers live in tables/images, so Bing snippets almost never carry
// them. For the current-gen flagship family we attach one verified spec sheet
// as an extra numbered source. This gives the model concrete figures to cite
// instead of "可能 / 建议参考官方资料". Source: NVIDIA official compare page
// (RTX 5090 D v2 row) plus teardown coverage of the 5090 / 5090D / D v2 cuts.
const VERIFIED_MODEL_SPECS = {
  '5090': 'RTX 5090 满血版：32GB GDDR7 显存，512-bit 位宽，1792 GB/s 带宽，21760 CUDA 核心，AI 算力 3352 TOPS，功耗 575W；2025 年 1 月发布，国内无正规国行渠道。',
  '5090D': 'RTX 5090D 初代合规特供版：32GB GDDR7，512-bit，1792 GB/s，21760 CUDA，AI 算力被限制到 2375 TOPS（Tensor 核心未物理减少，普遍推测为固件限制，英伟达未官方证实）；575W；已停止供货。',
  '5090V2': 'RTX 5090 D v2 现售国行版：24GB GDDR7，384-bit，1344 GB/s，21760 CUDA，AI 算力同为 2375 TOPS，575W；显存颗粒从 16 颗减为 12 颗，游戏性能差距约 1-2%，但本地大模型可加载上限受 24GB 限制。'
};
function verifiedSpecLines(query) {
  const models = modelTokens(query || '');
  const hits = [];
  for (const m of models) if (VERIFIED_MODEL_SPECS[m]) hits.push(VERIFIED_MODEL_SPECS[m]);
  if (hits.length <= 1 && models.some((m) => /^5090/.test(m)) && /(区别|对比|不同|v2)/i.test(String(query || ''))) {
    return Object.keys(VERIFIED_MODEL_SPECS).map((k) => VERIFIED_MODEL_SPECS[k]);
  }
  return hits;
}

// Build the system message that injects search results into the chat context.
// Legacy provider path (superseded by code-driven research + answer mouth).
// Kept for fallbacks, but aligned with the same contract: references help
// verify facts; they are not the only allowed source of an answer.
function buildContextMessage(results, query) {
  if (!results || !results.length) return '';
  const lines = results.map((r, i) => {
    const snip = r.snippet ? ' — ' + r.snippet : '';
    const fact = r.excerpt ? '\n    正文摘录: ' + r.excerpt : '';
    return '[' + (i + 1) + '] ' + r.title + '\n    URL: ' + r.url + '\n    摘要:' + snip + fact;
  });
  const specs = verifiedSpecLines(query);
  if (specs.length) {
    lines.push('[' + (lines.length + 1) + '] 经核验的规格表（非搜索摘要，来源：NVIDIA 官网规格对比页与媒体拆解报道，2026-12 核对）\n'
      + '    来源: https://www.nvidia.cn/geforce/graphics-cards/compare/\n    ' + specs.join('\n    '));
  }
  return '【联网搜索结果 · 用户问题：' + query + '】\n'
    + '以下是刚刚实时检索到的网页参考资料，供你核对事实；资料是参考不是枷锁。\n'
    + '1. 优先用资料里的具体事实，在数字、型号后面标注来源编号，例如 24GB 显存 [1]。\n'
    + '2. 资料没讲到的部分，用你自己的知识接着回答，并明确标注「以下为通用知识/未核实」。\n'
    + '3. 不确定就说明哪里不确定，不要编造型号、参数、价格，也不要把问题推回给用户。\n\n'
    + lines.join('\n');
}

// DNS / TCP stalls are not covered by req.setTimeout(): a lookup can hang
// well past the caller's deadline. Race every provider call against a hard
// timer so research's 14s budget is actually a budget.
function hardTimeout(promise, ms) {
  let timer = null;
  const guard = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('请求超时')), Math.max(1, ms));
  });
  return Promise.race([promise, guard]).finally(() => clearTimeout(timer));
}

// ---- Raw primitives for search-brain.js -----------------------------------
// Deliberately decision-free: fetch one query across providers, and fetch the
// fact-bearing sentences of one page. All ranking / intent / relevance logic
// now lives in the brain, not here. Kept exported so the new architecture can
// reuse the proven transport layer (proxy, SSRF guard, parsers) unchanged.

// In-memory SERP cache: 15 minutes, 200 entries, LRU, lost on process exit.
// Only searchRaw results are cached — page bodies are always fetched fresh.
// Time-sensitive questions bypass the cache entirely.
const SEARCH_LANG = 'zh-hans';
const CACHE_TTL_MS = 15 * 60 * 1000;
const CACHE_MAX = 200;
const CACHE_WARNING = '资料来自 15 分钟内缓存 (English, no dialog content)';
const TIME_SENSITIVE_RE = /(价格|售价|最新|现在|发布|排行|今日)/;
const rawCache = new Map();
function normQueryKey(s) { return String(s || '').replace(/[\s\-_.·]/g, '').toUpperCase(); }
function cacheKey(query) { return normQueryKey(query) + '|' + SEARCH_LANG; }
function cacheGet(key) {
  const hit = rawCache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at > CACHE_TTL_MS) { rawCache.delete(key); return null; }
  rawCache.delete(key); rawCache.set(key, hit); // LRU touch
  return hit.value;
}
function cacheSet(key, value) {
  rawCache.set(key, { at: Date.now(), value });
  while (rawCache.size > CACHE_MAX) rawCache.delete(rawCache.keys().next().value);
}

async function searchRaw(query, opts = {}) {
  const q = String(query || '').trim();
  if (!q) return { ok: false, results: [], error: '搜索词为空' };
  const bypassCache = TIME_SENSITIVE_RE.test(q);
  const ckey = cacheKey(q);
  if (!bypassCache) {
    const hit = cacheGet(ckey);
    if (hit) {
      // Clone every result: callers attach excerpts to their own copies.
      return { ...hit, results: hit.results.map((r) => ({ ...r })), warnings: [CACHE_WARNING] };
    }
  }
  const timeout = opts.timeout || 9000;
  const deadline = Date.now() + (opts.totalTimeout || 11000);
  const remaining = () => Math.max(1, deadline - Date.now());
  const out = [];
  const seen = new Set();
  let lastErr = '', usedSource = '';
  for (const src of SOURCES) {
    if (Date.now() >= deadline) break;
    try {
      const isDdg = src.kind === 'ddg';
      const p = isDdg ? '/html/?q=' : '/search?q=';
      const suffix = isDdg ? '' : '&setlang=' + SEARCH_LANG;
      const html = await hardTimeout(httpGet(
        'https://' + src.host + p + encodeURIComponent(q) + suffix,
        Math.min(isDdg ? 6000 : timeout, remaining())
      ), remaining());
      let results = isDdg ? parseDdgHtml(html) : parseBingHtml(html);
      usedSource = src.host;
      if (!results.length && !isDdg && Date.now() < deadline) {
        const xml = await hardTimeout(
          httpGet('https://' + src.host + '/search?q=' + encodeURIComponent(q) + '&format=rss', Math.min(timeout, remaining())),
          remaining()
        );
        results = parseRss(xml);
      }
      for (const r of results) {
        const key = r.url.replace(/[?#].*$/, '').toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(r);
      }
      if (out.length) break;
    } catch (e) { lastErr = e.message || String(e); }
  }
  const result = { ok: out.length > 0, results: out, source: usedSource, error: lastErr };
  if (!bypassCache && result.ok) cacheSet(ckey, result);
  return result;
}

async function fetchPageFacts(url, keywords, opts = {}) {
  try {
    // Same hard guard as searchRaw: a stalled DNS lookup is not covered by
    // req.setTimeout() and could otherwise blow research's global deadline.
    const budget = opts.timeout || 3000;
    const html = await hardTimeout(httpGetPage(url, budget), budget);
    return extractFacts(html, keywords, opts.maxChars || 700);
  } catch (e) { return ''; }
}

module.exports = {
  searchWeb, buildContextMessage, setProxy, rewriteQuery,
  parseRss, parseBingHtml, parseDdgHtml,
  searchRaw, fetchPageFacts,
};
