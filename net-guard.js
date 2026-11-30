// net-guard.js — SSRF / DNS-rebinding guard for outbound provider requests.
//
// The old flow resolved a hostname only to CHECK it, then handed the original
// hostname to http.request, which resolved it AGAIN. An attacker-controlled
// domain could pass validation with a public IP and then rebind to 169.254.169.254
// before the request, leaking the stored Bearer key to cloud metadata / LAN.
//
// Fix: resolve once here, reject any private address, and give the caller a
// custom `lookup` callback that pins every connection to the VALIDATED IPs.
// Node still receives the original hostname for TLS SNI / Host header, so
// certificate validation and virtual-host routing keep working.

const dns = require('dns');
const net = require('net');

// Expand an IPv6 literal to eight 16-bit groups. Returns null for non-IPs.
// Handles :: compression, mixed dotted-IPv4 tails and uppercase.
function expandIPv6(input) {
  let s = String(input || '').toLowerCase().trim();
  if (s.startsWith('[') && s.endsWith(']')) s = s.slice(1, -1);
  // A bare IPv4 address has no colon — never treat it as IPv6.
  if (!s.includes(':')) return null;
  // Convert an embedded dotted IPv4 tail (e.g. ::ffff:169.254.169.254) into
  // hex groups so the same expansion logic covers both notations.
  const tail = s.match(/(\d{1,3}(?:\.\d{1,3}){3})$/);
  if (tail) {
    const parts = tail[1].split('.').map(Number);
    if (parts.length === 4 && parts.every((n) => n >= 0 && n <= 255)) {
      const hex = ((parts[0] << 8) | parts[1]).toString(16) + ':' + ((parts[2] << 8) | parts[3]).toString(16);
      s = s.slice(0, tail.index) + hex;
    }
  }
  if (!s.includes(':')) return null;
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const toGroups = (part) => (part ? part.split(':').filter(Boolean).map((g) => parseInt(g, 16) & 0xffff) : []);
  const left = toGroups(halves[0]);
  const right = halves.length === 2 ? toGroups(halves[1]) : [];
  if ([...left, ...right].some((g) => !Number.isFinite(g))) return null;
  const missing = 8 - left.length - right.length;
  if (missing < 0 || (halves.length === 2 && missing === 0)) return null;
  return [...left, ...Array(Math.max(0, missing)).fill(0), ...right];
}

// LAN and cloud-metadata ranges are blocked; loopback is allowed (local
// inference servers / LM Studio are legitimate providers on this machine).
function isBlockedIp(addr) {
  const a = String(addr || '').toLowerCase().trim();
  // IPv6: normalize fully so IPv4-mapped / compressed / expanded / uppercase
  // spellings can't slip past the IPv4 checks (the old code only matched the
  // literal "::ffff:a.b.c.d" form, so "::ffff:a9fe:a9fe" leaked the Bearer key).
  const groups = expandIPv6(a);
  if (groups) {
    // Check loopback / unspecified FIRST: ::1 and :: are not IPv4-mapped.
    if (groups.every((g) => g === 0)) return true; // :: unspecified
    if (groups.slice(0, 7).every((g) => g === 0) && groups[7] === 1) return false; // ::1 loopback
    // IPv4-mapped (::ffff:x.x.x.x) and IPv4-compatible (::x.x.x.x): decode the
    // low 32 bits and run the same IPv4 blacklist below.
    const mapped = groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff;
    const compatible = groups.slice(0, 6).every((g) => g === 0) && (groups[6] > 0 || groups[7] > 0);
    if (mapped || compatible) {
      const hi = groups[6], lo = groups[7];
      const ipv4 = ((hi >> 8) & 0xff) + '.' + (hi & 0xff) + '.' + ((lo >> 8) & 0xff) + '.' + (lo & 0xff);
      return isBlockedIp(ipv4);
    }
    // fe80::/10 link-local: first group 0xfe80..0xfebf.
    if (groups[0] >= 0xfe80 && groups[0] <= 0xfebf) return true;
    // fc00::/7 unique-local: first group 0xfc00..0xfdff.
    if (groups[0] >= 0xfc00 && groups[0] <= 0xfdff) return true;
    return false;
  }
  if (/^127\./.test(a)) return false;
  if (/^10\./.test(a) || /^192\.168\./.test(a) || /^169\.254\./.test(a) || /^0\./.test(a)) return true;
  const m = a.match(/^172\.(\d+)\./);
  if (m && Number(m[1]) >= 16 && Number(m[1]) <= 31) return true;
  return false; // a hostname, not an IP — resolved by resolveSafeHost below
}

// Resolve a host exactly once and validate EVERY answer. Mixed answers (one
// public + one private) are rejected: pinning to a randomly chosen public one
// would still be correct, but rejecting is safer and simpler to reason about.
function resolveSafeHost(host) {
  const h = String(host || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (isBlockedIp(h)) return Promise.resolve({ ok: false, error: '该地址指向内网或云元数据，已拒绝' });
  // A literal IP needs no DNS round-trip; keep it as the single pinned address.
  if (net.isIP(h)) return Promise.resolve({ ok: true, addresses: [{ address: h, family: net.isIP(h) }] });
  return new Promise((resolve) => {
    dns.lookup(h, { all: true }, (err, addrs) => {
      if (err || !Array.isArray(addrs) || !addrs.length) {
        return resolve({ ok: false, error: '服务商地址无法解析' });
      }
      if (addrs.some((a) => isBlockedIp(a.address))) {
        return resolve({ ok: false, error: '该地址解析到内网或云元数据，已拒绝' });
      }
      resolve({ ok: true, addresses: addrs.map((a) => ({ address: a.address, family: a.family })) });
    });
  });
}

// Build the `lookup` option for http.request / https.request. Node calls it
// instead of dns.lookup, so there is no second resolution to rebind against.
// Signature matches Node's: (hostname, options, callback), with the legacy
// (hostname, callback) form accepted too.
function pinnedLookup(addresses) {
  const addrs = Array.isArray(addresses) ? addresses.filter((a) => a && a.address) : [];
  if (!addrs.length) {
    return (hostname, options, callback) => {
      if (typeof options === 'function') { callback = options; options = {}; }
      try { callback(new Error('no validated address for host')); } catch (_) {}
    };
  }
  return function lookup(hostname, options, callback) {
    if (typeof options === 'function') { callback = options; options = {}; }
    options = options || {};
    let pool = addrs;
    if (options.all) {
      return callback(null, pool.map((a) => ({ address: a.address, family: a.family })));
    }
    if (options.family === 4 || options.family === 6) {
      const match = pool.filter((a) => a.family === options.family);
      if (match.length) pool = match;
    }
    const chosen = pool[0];
    callback(null, chosen.address, chosen.family);
  };
}

module.exports = { isBlockedIp, resolveSafeHost, pinnedLookup };
