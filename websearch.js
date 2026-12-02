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
  { key: 'www', host: 'www.bing.com', kind: 'bing' },
  // Only reached when both Bing endpoints fail. DuckDuckGo's HTML endpoint
  // needs no key and often works where Bing's layout changed.
  { key: 'ddg', host: 'html.duckduckgo.com', kind: 'ddg' },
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

// Turn a conversational question into several concrete keyword queries.
// Design rules learned from real Bing-cn behaviour:
//   * NEVER strip brand words blindly — "英伟达" is exactly what disambiguates
//     "显卡" from generic content. (The old code produced "的消费级显卡 天梯图",
//     which Bing split into "消费" and returned economy-policy articles.)
//   * Strip Chinese sentence particles like 的/了/吗 so keywords stay clean.
//   * Avoid stuffing "天梯图" into every query — that template drags in news
//     portals. Use several DIFFERENT angles instead and let relevance filter pick.
//   * Drop pure question words but keep the actual subject nouns intact.
const STOP_TAIL = /(是什么|什么意思|是怎么样的|怎么样|如何|多少钱|多少钱一个|多少|什么时候|有哪些|哪个|哪款|吗|呢|[?？。！!])+$/;
const LEAD_POLITE = /^(请问|帮我|告诉(我|一下)?|我想知道|麻烦你?|那个|我想问|问一下)/;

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
  return out.slice(0, 4);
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
  if (/nvidia\.com|intel\.com|amd\.com|microsoft\.com|apple\.com/i.test(r.url)) sc -= 3;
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
const GENERIC_TOKENS = /^(最新|新品|最好|推荐|排行|排名|性价比|哪个|哪款|发布|上市|是什么|怎么样|如何|多少|时候|哪些|现在|目前|今年|查询|介绍|消息|信息|情况|请问|帮我|\d+(年|月|日|系列|代)?|[a-z]{1,2})$/i;
function questionKeywords(q) {
  const clean = normalizeKeywords(q)
    .replace(/(英伟达|nvidia|geforce)/gi, ' ')
    .replace(/\s+/g, ' ').trim();
  const out = [];
  // Chinese: split into 2-char shingles (显卡 -> 显卡, 消费级 -> 消费/费级).
  const cn = clean.match(/[\u4e00-\u9fa5]+/g) || [];
  for (const seg of cn) {
    if (seg.length <= 2) out.push(seg);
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
  let hits = 0;
  for (const k of keywords) if (text.indexOf(k.toLowerCase()) !== -1) hits++;
  return hits >= 1;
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
  // Discard pages that share no meaningful keyword with the question. This is
  // the hard gate that removes "十五五规划 / 扩大消费" from a "显卡" question.
  const keywords = questionKeywords(q);
  const relevant = all.filter((r) => isRelevant(r, keywords));
  const pool = relevant.length ? relevant : all;   // never return empty on a false gate
  pool.sort((a, b) => scoreResult(b) - scoreResult(a));
  // Drop brand home pages, stock quotes, policy articles and encyclopedia stubs.
  // Feeding those to the model is what produced nonsense "40 series" answers.
  const good = pool.filter((r) => scoreResult(r) > 0);
  const picked = (good.length >= 2 ? good : pool).slice(0, maxResults);
  return { ok: true, results: picked, source: usedSource, query: q };
}

// Build the system message that injects search results into the chat context.
// Hard rule: for time-sensitive questions the model must NOT fall back to its
// stale training data — that is exactly what produced "RTX 40 series" answers.
function buildContextMessage(results, query) {
  if (!results || !results.length) return '';
  const lines = results.map((r, i) => {
    const snip = r.snippet ? ' — ' + r.snippet : '';
    return '[' + (i + 1) + '] ' + r.title + '\n    URL: ' + r.url + '\n    摘要:' + snip;
  });
  return '【联网搜索结果 · 用户问题：' + query + '】\n'
    + '以下是刚刚实时检索到的网页资料。回答时必须严格遵守：\n'
    + '1. 只能依据下面的资料回答。凡涉及最新产品、型号、版本、价格、年份等时效性内容，绝对禁止使用你训练数据里的旧知识（你的知识早已过时）。\n'
    + '2. 引用资料时标注来源编号，例如 RTX 50 系列 [1]。\n'
    + '3. 如果资料没有给出明确答案，必须如实回答「搜索结果中没有找到明确答案」，并提示用户查看来源链接。严禁用常识推测或用旧知识补全。\n'
    + '4. 不要编造资料中不存在的型号、参数、数字或来源编号。\n\n'
    + lines.join('\n');
}

module.exports = { searchWeb, buildContextMessage, setProxy, parseRss, parseBingHtml, parseDdgHtml, rewriteQuery };
