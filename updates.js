// updates.js — non-intrusive update check against GitHub Releases.
// Never forces, never auto-downloads, never blocks startup. Fails silently offline.
const https = require('https');
const pkg = require('./package.json');

const RELEASES_API = 'https://api.github.com/repos/i713650HX/modellodge/releases/latest';
const RELEASES_PAGE = 'https://github.com/i713650HX/modellodge/releases';
const CACHE_MS = 6 * 60 * 60 * 1000; // check at most once per 6 hours

let cached = null;

function versionCompare(a, b) {
  // Semver-ish: "1.2.3-beta.1" < "1.2.3" < "1.2.4". Build metadata (+build.5)
  // is ignored. The old split-on-[.-+] treated beta/build segments as 0 and
  // compared their trailing numbers, so prereleases looked like NEWER versions.
  const parse = (v) => {
    const s = String(v || '').replace(/^v/i, '').trim();
    const plus = s.indexOf('+');
    const withoutBuild = plus >= 0 ? s.slice(0, plus) : s;
    const dash = withoutBuild.indexOf('-');
    const core = dash >= 0 ? withoutBuild.slice(0, dash) : withoutBuild;
    const pre = dash >= 0 ? withoutBuild.slice(dash + 1) : '';
    const nums = core.split('.').map((x) => (Number(x) || 0));
    return { nums, pre: pre ? pre.split('.') : [] };
  };
  const pa = parse(a), pb = parse(b);
  const n = Math.max(pa.nums.length, pb.nums.length, 3);
  for (let i = 0; i < n; i++) {
    const x = pa.nums[i] || 0, y = pb.nums[i] || 0;
    if (x > y) return 1;
    if (x < y) return -1;
  }
  const paPre = pa.pre.length > 0, pbPre = pb.pre.length > 0;
  if (!paPre && !pbPre) return 0;
  if (!paPre) return 1; // release > prerelease
  if (!pbPre) return -1;
  const m = Math.max(pa.pre.length, pb.pre.length);
  for (let i = 0; i < m; i++) {
    const x = pa.pre[i], y = pb.pre[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    if (x === y) continue;
    const xn = /^\d+$/.test(x), yn = /^\d+$/.test(y);
    if (xn && yn) return Number(x) > Number(y) ? 1 : -1;
    if (xn) return -1; // numeric identifiers rank below non-numeric
    if (yn) return 1;
    return x > y ? 1 : -1;
  }
  return 0;
}

function fetchJson(url, timeout, redirectsLeft) {
  const redirects = Number.isInteger(redirectsLeft) ? redirectsLeft : 5;
  return new Promise((resolve, reject) => {
    if (redirects < 0) return reject(new Error('too many redirects'));
    let done = false;
    const finish = (err, val) => { if (done) return; done = true; err ? reject(err) : resolve(val); };
    const req = https.get(url, {
      headers: { 'User-Agent': 'ModelLodge-update-check', Accept: 'application/vnd.github+json' },
    }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        // Resolve relative Location against the current URL and cap redirects,
        // otherwise a redirect loop hung "check for updates" forever.
        let next;
        try { next = new URL(res.headers.location, url).href; }
        catch (e) { return finish(new Error('invalid redirect')); }
        return fetchJson(next, timeout, redirects - 1).then((v) => finish(null, v), finish);
      }
      if (res.statusCode !== 200) { res.resume(); return finish(new Error('HTTP ' + res.statusCode)); }
      let body = '';
      let bytes = 0;
      res.setEncoding('utf8');
      res.on('data', (c) => {
        bytes += Buffer.byteLength(c);
        if (bytes > 2e6 || body.length > 2e6) {
          // Settle first, then tear down the stream: a continuously-pushing
          // chunked response would never hit the inactivity timeout, leaving
          // the socket open. finish()'s `done` guard makes destroy() safe.
          finish(new Error('response too large'));
          try { res.destroy(); } catch (_) {}
          return;
        }
        body += c;
      });
      res.on('end', () => { try { finish(null, JSON.parse(body)); } catch (e) { finish(e); } });
      res.on('error', (e) => finish(e));
    });
    req.setTimeout(timeout || 8000, () => req.destroy(new Error('timeout')));
    req.on('error', (e) => finish(e));
  });
}

async function check(force) {
  const now = Date.now();
  if (!force && cached && now - cached.checkedAt < CACHE_MS) return cached;
  try {
    const data = await fetchJson(RELEASES_API, 8000);
    const latest = String(data.tag_name || '').replace(/^v/i, '');
    cached = {
      checkedAt: now,
      current: pkg.version,
      latest,
      url: data.html_url || RELEASES_PAGE,
      hasUpdate: !!latest && versionCompare(latest, pkg.version) > 0,
      error: '',
    };
  } catch (e) {
    cached = {
      checkedAt: now, current: pkg.version, latest: '', url: RELEASES_PAGE,
      hasUpdate: false, error: e.message || 'offline',
    };
  }
  return cached;
}

function state() { return cached; }

module.exports = { check, state, versionCompare, RELEASES_PAGE };
