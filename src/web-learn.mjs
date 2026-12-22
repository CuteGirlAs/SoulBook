/**
 * src/web-learn.mjs — SoulBook zero-dependency knowledge fetcher
 * Node.js 22+ ESM. Built-in fetch + AbortSignal.timeout only.
 *
 * Exports:
 *   - learnTopic(query, { scope, maxChars, timeoutMs, proxyUrl })
 *   - fetchPublicUrl(url, { maxChars, timeoutMs, proxyUrl })
 *
 * Notes:
 *   - Node 22 built-in fetch does NOT honor HTTP_PROXY/HTTPS_PROXY.
 *     We therefore try a direct fetch first, then fall back to a tiny
 *     manual HTTP CONNECT tunnel built with node:http / node:https / node:tls.
 *   - All errors are caught; nothing throws unhandled.
 */

import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import dns from 'node:dns/promises';

const DEFAULT_MAX_BYTES = 512 * 1024;
const DEFAULT_MAX_REDIRECTS = 5;

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const DEFAULT_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36';

const REMINDER =
  '【以上为原始查得资料，未自动入书；请先消化提炼成 1-2 句干货再写入对应章节】';

// ---------------------------------------------------------------------------
// Small utilities
// ---------------------------------------------------------------------------

function stripHtml(input) {
  if (!input) return '';
  return String(input)
    .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript[^>]*>[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&hellip;/gi, '…')
    .replace(/\u00a0/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function truncate(str, max) {
  if (!str) return '';
  if (str.length <= max) return str;
  return str.slice(0, Math.max(0, max - 1)) + '…';
}

function clampTimeout(ms, fallback = 8000) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(Math.max(n, 500), 60000);
}

function detectProxy(explicit) {
  if (explicit && typeof explicit === 'string' && explicit.trim()) return explicit.trim();
  const env = process.env;
  return (
    env.HTTPS_PROXY ||
    env.https_proxy ||
    env.HTTP_PROXY ||
    env.http_proxy ||
    env.ALL_PROXY ||
    env.all_proxy ||
    null
  );
}

let _cachedLocalProxy = undefined;
let _cachedLocalProxyAt = 0;

function probeTcpPort(host, port, timeoutMs = 220) {
  return new Promise((resolve) => {
    const sock = net.createConnection({ host, port });
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      try { sock.destroy(); } catch {}
      resolve(ok);
    };
    sock.setTimeout(timeoutMs, () => finish(false));
    sock.on('connect', () => finish(true));
    sock.on('error', () => finish(false));
  });
}

async function resolveProxy(explicit) {
  const direct = detectProxy(explicit);
  if (direct) return direct;
  const now = Date.now();
  if (_cachedLocalProxy !== undefined && now - _cachedLocalProxyAt < 5 * 60_000) {
    return _cachedLocalProxy;
  }
  const commonPorts = [7897, 7890, 10809, 10808, 1080];
  for (const port of commonPorts) {
    if (await probeTcpPort('127.0.0.1', port, 200)) {
      _cachedLocalProxy = `http://127.0.0.1:${port}`;
      _cachedLocalProxyAt = now;
      return _cachedLocalProxy;
    }
  }
  _cachedLocalProxy = null;
  _cachedLocalProxyAt = now;
  return null;
}

function isGlobalLikelyBlocked(urlStr) {
  try {
    const h = new URL(urlStr).hostname.toLowerCase();
    return /(^|\.)(x\.com|twitter\.com|fxtwitter\.com|wikipedia\.org|reddit\.com|duckduckgo\.com|jina\.ai|github\.com|githubusercontent\.com|arxiv\.org|ycombinator\.com|algolia\.com|news\.ycombinator\.com)$/.test(h);
  } catch {
    return false;
  }
}

function normalizeQuery(raw) {
  const original = String(raw || '').trim();
  if (!original) return { clean: '', core: '' };
  const clean = original
    .replace(/^(请问|帮我查一下|查一下|搜一下|上网查一下|介绍一下|科普一下|解释一下|什么是|啥是|what\s+is|explain|define)\s*/i, '')
    .replace(/(是什么|是干嘛的|干嘛的|干什么的|什么意思|啥意思|怎么用|好用吗|怎么样|有哪些|了解一下|介绍一下|吗|呢|啊|？|\?)+$/g, '')
    .replace(/\s+/g, ' ')
    .trim() || original;
  const parts = clean.split(/[\s,，、/|]+/).filter(Boolean);
  const core = parts.length <= 2 ? clean : parts.slice(0, 2).join(' ');
  return { clean, core };
}

function normalizeHostname(hostname) {
  let h = String(hostname || '').trim().toLowerCase();
  if (h.startsWith('[') && h.endsWith(']')) h = h.slice(1, -1);
  // Strip ALL trailing DNS root dots (prevents `localhost.` / `127.0.0.1.` bypasses)
  h = h.replace(/\.+$/, '');
  return h;
}

function isPublicIpv4(ip) {
  const m = String(ip || '').match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return false;
  const octets = [m[1], m[2], m[3], m[4]].map(Number);
  if (octets.some((o) => !Number.isInteger(o) || o < 0 || o > 255)) return false;
  const [a, b, c] = octets;
  if (a === 0) return false;                         // 0.0.0.0/8
  if (a === 10) return false;                        // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return false; // 100.64.0.0/10 (CGNAT)
  if (a === 127) return false;                       // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return false;          // 169.254.0.0/16 (link-local / cloud metadata)
  if (a === 172 && b >= 16 && b <= 31) return false; // 172.16.0.0/12
  if (a === 192 && b === 0 && c === 0) return false; // 192.0.0.0/24
  if (a === 192 && b === 0 && c === 2) return false; // 192.0.2.0/24 (TEST-NET-1)
  if (a === 192 && b === 88 && c === 99) return false; // 192.88.99.0/24
  if (a === 192 && b === 168) return false;          // 192.168.0.0/16
  if (a === 198 && (b === 18 || b === 19)) return false; // 198.18.0.0/15
  if (a === 198 && b === 51 && c === 100) return false;  // 198.51.100.0/24 (TEST-NET-2)
  if (a === 203 && b === 0 && c === 113) return false;   // 203.0.113.0/24 (TEST-NET-3)
  if (a >= 224) return false;                        // multicast / reserved / broadcast
  return true;
}

function expandIpv6ToWords(ip) {
  let addr = String(ip || '').toLowerCase();
  const zoneIdx = addr.indexOf('%');
  if (zoneIdx >= 0) addr = addr.slice(0, zoneIdx);
  const v4Match = addr.match(/:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/);
  if (v4Match) {
    const parts = v4Match[1].split('.').map(Number);
    if (parts.some((p) => !Number.isInteger(p) || p < 0 || p > 255)) return null;
    const hi = ((parts[0] << 8) | parts[1]).toString(16);
    const lo = ((parts[2] << 8) | parts[3]).toString(16);
    addr = addr.slice(0, v4Match.index) + `:${hi}:${lo}`;
  }
  const halves = addr.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':').filter(Boolean) : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':').filter(Boolean) : [];
  const missing = 8 - (left.length + right.length);
  if (halves.length === 1 && missing !== 0) return null;
  if (halves.length === 2 && missing < 0) return null;
  const full = [...left, ...Array(Math.max(0, missing)).fill('0'), ...right];
  if (full.length !== 8) return null;
  const words = [];
  for (const seg of full) {
    if (!/^[0-9a-f]{1,4}$/i.test(seg)) return null;
    words.push(parseInt(seg, 16));
  }
  return words;
}

export function isPublicIp(ip) {
  const clean = normalizeHostname(ip);
  const kind = net.isIP(clean);
  if (kind === 4) return isPublicIpv4(clean);
  if (kind === 6) {
    const w = expandIpv6ToWords(clean);
    if (!w) return false;
    if (w[0] === 0 && w[1] === 0 && w[2] === 0 && w[3] === 0 && w[4] === 0 && w[5] === 0 && w[6] === 0) {
      if (w[7] === 0 || w[7] === 1) return false;
    }
    if (w[0] === 0 && w[1] === 0 && w[2] === 0 && w[3] === 0 && w[4] === 0 && (w[5] === 0xffff || w[5] === 0)) {
      const a = (w[6] >> 8) & 0xff;
      const b = w[6] & 0xff;
      const c = (w[7] >> 8) & 0xff;
      const d = w[7] & 0xff;
      return isPublicIpv4(`${a}.${b}.${c}.${d}`);
    }
    if (w[0] === 0x0064 && w[1] === 0xff9b && w[2] === 0 && w[3] === 0 && w[4] === 0 && w[5] === 0) {
      const a = (w[6] >> 8) & 0xff;
      const b = w[6] & 0xff;
      const c = (w[7] >> 8) & 0xff;
      const d = w[7] & 0xff;
      return isPublicIpv4(`${a}.${b}.${c}.${d}`);
    }
    if ((w[0] & 0xfe00) === 0xfc00) return false; // fc00::/7 ULA
    if ((w[0] & 0xffc0) === 0xfe80) return false; // fe80::/10 link-local
    if ((w[0] & 0xff00) === 0xff00) return false; // ff00::/8 multicast
    if (w[0] === 0x2001 && w[1] === 0x0db8) return false; // 2001:db8::/32
    if (w[0] === 0x0100 && w[1] === 0 && w[2] === 0 && w[3] === 0) return false; // 100::/64
    return true;
  }
  return false;
}

export function isPublicHost(hostname) {
  const h = normalizeHostname(hostname);
  if (!h) return false;
  if (
    h === 'localhost' ||
    h.endsWith('.localhost') ||
    h === 'localhost.localdomain' ||
    h === 'ip6-localhost' ||
    h === 'ip6-loopback' ||
    h.endsWith('.local') ||
    h.endsWith('.internal')
  ) {
    return false;
  }
  if (net.isIP(h)) return isPublicIp(h);
  if (/^(0x[0-9a-f]+|\d+)$/i.test(h)) return false;
  if (/^(\d+|0x[0-9a-f]+)(\.(\d+|0x[0-9a-f]+)){1,3}$/i.test(h)) {
    return isPublicIpv4(h);
  }
  return true;
}

export async function resolveAndValidatePublicHost(hostname, { resolver } = {}) {
  const h = normalizeHostname(hostname);
  if (!isPublicHost(h)) {
    return { ok: false, host: h, error: `blocked private/loopback host: ${hostname}` };
  }
  const literalKind = net.isIP(h);
  if (literalKind) {
    return { ok: true, host: h, address: h, family: literalKind, addresses: [{ address: h, family: literalKind }] };
  }
  let records;
  try {
    if (typeof resolver === 'function') {
      const raw = await resolver(h);
      records = (Array.isArray(raw) ? raw : []).map((r) => {
        if (typeof r === 'string') return { address: r, family: net.isIP(r) || 4 };
        return { address: String(r?.address || ''), family: Number(r?.family) || net.isIP(String(r?.address || '')) || 4 };
      });
    } else {
      records = await dns.lookup(h, { all: true, verbatim: true });
    }
  } catch (e) {
    return { ok: false, host: h, error: `dns lookup failed: ${e?.message || e}` };
  }
  if (!Array.isArray(records) || records.length === 0) {
    return { ok: false, host: h, error: `dns lookup returned no addresses for ${h}` };
  }
  for (const rec of records) {
    if (!rec?.address || !isPublicIp(rec.address)) {
      return {
        ok: false,
        host: h,
        error: `blocked private/loopback resolved IP (${rec?.address || 'unknown'}) for ${h}`,
      };
    }
  }
  return {
    ok: true,
    host: h,
    address: records[0].address,
    family: records[0].family || net.isIP(records[0].address) || 4,
    addresses: records,
  };
}

// ---------------------------------------------------------------------------
// Minimal HTTP CONNECT tunnel (zero-dep proxy fallback for Node 22 fetch)
// ---------------------------------------------------------------------------

function fetchViaProxy(urlStr, proxyUrl, timeoutMs, extraHeaders = {}, maxBytes = DEFAULT_MAX_BYTES) {
  return new Promise((resolve) => {
    let target, proxy;
    try {
      target = new URL(urlStr);
      proxy = new URL(proxyUrl);
    } catch (e) {
      return resolve({ ok: false, status: 0, text: '', error: `bad url: ${e?.message || e}` });
    }

    const isHttps = target.protocol === 'https:';
    const targetPort = Number(target.port) || (isHttps ? 443 : 80);
    const proxyPort = Number(proxy.port) || (proxy.protocol === 'https:' ? 443 : 8080);

    let settled = false;
    let timer = null;
    let activeSocket = null;
    let connectReq = null;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      try { activeSocket?.destroy?.(); } catch {}
      try { connectReq?.destroy?.(); } catch {}
      resolve(result);
    };

    timer = setTimeout(() => finish({ ok: false, status: 0, text: '', error: 'proxy timeout' }), timeoutMs);

    try {
      connectReq = http.request({
        host: proxy.hostname,
        port: proxyPort,
        method: 'CONNECT',
        path: `${target.hostname}:${targetPort}`,
        headers: {
          Host: `${target.hostname}:${targetPort}`,
        },
      });
    } catch (e) {
      return finish({ ok: false, status: 0, text: '', error: `connect init: ${e?.message || e}` });
    }

    connectReq.on('connect', (res, socket, head) => {
      activeSocket = socket;

      if (res.statusCode !== 200) {
        socket.destroy();
        return finish({
          ok: false,
          status: res.statusCode || 0,
          text: '',
          error: `proxy CONNECT ${res.statusCode}`,
        });
      }

      const proceed = (conn) => {
        const mod = isHttps ? https : http;
        let req;
        try {
          req = mod.request(
            {
              host: target.hostname,
              port: targetPort,
              path: target.pathname + target.search,
              method: 'GET',
              headers: {
                Host: target.host,
                'User-Agent': DEFAULT_UA,
                Accept: '*/*',
                'Accept-Encoding': 'identity',
                Connection: 'close',
                ...extraHeaders,
              },
              agent: false,
              createConnection: () => conn,
            },
            (resp) => {
              const chunks = [];
              let received = 0;
              let truncatedBytes = false;
              resp.on('data', (c) => {
                const buf = Buffer.isBuffer(c) ? c : Buffer.from(c);
                const remaining = maxBytes - received;
                if (remaining <= 0) {
                  truncatedBytes = true;
                  try { resp.destroy(); } catch {}
                  return;
                }
                if (buf.length > remaining) {
                  chunks.push(buf.subarray(0, remaining));
                  received += remaining;
                  truncatedBytes = true;
                  try { resp.destroy(); } catch {}
                  finish({
                    ok: resp.statusCode >= 200 && resp.statusCode < 400,
                    status: resp.statusCode || 0,
                    headers: resp.headers || {},
                    text: Buffer.concat(chunks).toString('utf8'),
                    truncatedBytes,
                    bytesRead: received,
                  });
                  return;
                }
                chunks.push(buf);
                received += buf.length;
              });
              resp.on('end', () => {
                finish({
                  ok: resp.statusCode >= 200 && resp.statusCode < 400,
                  status: resp.statusCode || 0,
                  headers: resp.headers || {},
                  text: Buffer.concat(chunks).toString('utf8'),
                  truncatedBytes,
                  bytesRead: received,
                });
              });
              resp.on('error', (e) => {
                if (truncatedBytes) return;
                finish({ ok: false, status: 0, text: '', error: `resp: ${e?.message || e}` });
              });
            }
          );
        } catch (e) {
          return finish({ ok: false, status: 0, text: '', error: `req: ${e?.message || e}` });
        }
        req.on('error', (e) =>
          finish({ ok: false, status: 0, text: '', error: `req: ${e?.message || e}` })
        );
        try {
          req.end();
        } catch (e) {
          finish({ ok: false, status: 0, text: '', error: `end: ${e?.message || e}` });
        }
      };

      if (isHttps) {
        const tlsSocket = tls.connect(
          {
            socket,
            servername: target.hostname,
            // Let Node validate; if the proxy MITMs this fails safely.
            rejectUnauthorized: true,
          },
          () => proceed(tlsSocket)
        );
        activeSocket = tlsSocket;
        tlsSocket.on('error', (e) =>
          finish({ ok: false, status: 0, text: '', error: `tls: ${e?.message || e}` })
        );
      } else {
        proceed(socket);
      }

      // `head` may contain already-received TLS/HTTP bytes; ignore for simplicity.
    });

    connectReq.on('error', (e) =>
      finish({ ok: false, status: 0, text: '', error: `connect: ${e?.message || e}` })
    );

    try {
      connectReq.end();
    } catch (e) {
      finish({ ok: false, status: 0, text: '', error: `connect end: ${e?.message || e}` });
    }
  });
}

function fetchPinnedSingleHop(parsedUrl, pinned, { timeoutMs = 8000, headers = {}, maxBytes = DEFAULT_MAX_BYTES } = {}) {
  return new Promise((resolve) => {
    const isHttps = parsedUrl.protocol === 'https:';
    const mod = isHttps ? https : http;
    const port = Number(parsedUrl.port) || (isHttps ? 443 : 80);
    const sniHost = normalizeHostname(parsedUrl.hostname);

    let settled = false;
    let timer = null;
    let req = null;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(result);
    };

    timer = setTimeout(() => {
      try { req?.destroy(); } catch {}
      finish({ ok: false, status: 0, text: '', error: 'request timeout' });
    }, timeoutMs);

    try {
      req = mod.request(
        {
          host: pinned.address,
          port,
          family: pinned.family || 4,
          path: parsedUrl.pathname + parsedUrl.search,
          method: 'GET',
          servername: isHttps ? sniHost : undefined,
          headers: {
            Host: parsedUrl.host,
            'User-Agent': DEFAULT_UA,
            Accept: '*/*',
            'Accept-Encoding': 'identity',
            Connection: 'close',
            ...headers,
          },
          agent: false,
        },
        (resp) => {
          const status = resp.statusCode || 0;
          const respHeaders = resp.headers || {};
          // For redirects, drain/destroy immediately without buffering body
          if ([301, 302, 303, 307, 308].includes(status) && respHeaders.location) {
            try { resp.destroy(); } catch {}
            finish({ ok: false, status, headers: respHeaders, text: '', redirect: String(respHeaders.location) });
            return;
          }
          const chunks = [];
          let received = 0;
          let truncatedBytes = false;
          resp.on('data', (c) => {
            const buf = Buffer.isBuffer(c) ? c : Buffer.from(c);
            const remaining = maxBytes - received;
            if (remaining <= 0) {
              truncatedBytes = true;
              try { resp.destroy(); } catch {}
              return;
            }
            if (buf.length > remaining) {
              chunks.push(buf.subarray(0, remaining));
              received += remaining;
              truncatedBytes = true;
              try { resp.destroy(); } catch {}
              finish({
                ok: status >= 200 && status < 300,
                status,
                headers: respHeaders,
                text: Buffer.concat(chunks).toString('utf8'),
                truncatedBytes,
                bytesRead: received,
              });
              return;
            }
            chunks.push(buf);
            received += buf.length;
          });
          resp.on('end', () => {
            finish({
              ok: status >= 200 && status < 300,
              status,
              headers: respHeaders,
              text: Buffer.concat(chunks).toString('utf8'),
              truncatedBytes,
              bytesRead: received,
            });
          });
          resp.on('error', (e) => {
            if (truncatedBytes) return;
            finish({ ok: false, status: 0, text: '', error: `resp: ${e?.message || e}` });
          });
        }
      );
      req.on('error', (e) => finish({ ok: false, status: 0, text: '', error: `req: ${e?.message || e}` }));
      req.end();
    } catch (e) {
      finish({ ok: false, status: 0, text: '', error: `init: ${e?.message || e}` });
    }
  });
}

async function fetchPublicSafe(
  rawUrl,
  {
    timeoutMs = 8000,
    headers = {},
    maxBytes = DEFAULT_MAX_BYTES,
    maxRedirects = DEFAULT_MAX_REDIRECTS,
    resolver,
    httpHop,
  } = {},
  proxyUrl = null
) {
  const to = clampTimeout(timeoutMs);
  let currentUrl = String(rawUrl || '').trim();

  for (let hop = 0; hop <= maxRedirects; hop++) {
    let parsed;
    try {
      parsed = new URL(currentUrl);
    } catch {
      return { ok: false, status: 0, text: '', error: 'invalid url' };
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return { ok: false, status: 0, text: '', error: 'unsupported protocol' };
    }
    const resolved = await resolveAndValidatePublicHost(parsed.hostname, { resolver });
    if (!resolved.ok) {
      return { ok: false, status: 0, text: '', error: resolved.error };
    }

    let res;
    if (typeof httpHop === 'function') {
      res = await httpHop(parsed, resolved, { timeoutMs: to, headers, maxBytes });
    } else if (proxyUrl && isGlobalLikelyBlocked(currentUrl)) {
      res = await fetchViaProxy(currentUrl, proxyUrl, Math.min(to, 6500), headers, maxBytes);
      if (!res.ok && !res.status) {
        res = await fetchPinnedSingleHop(parsed, resolved, { timeoutMs: to, headers, maxBytes });
      }
    } else {
      res = await fetchPinnedSingleHop(parsed, resolved, { timeoutMs: to, headers, maxBytes });
      if (!res.ok && !res.status && proxyUrl) {
        res = await fetchViaProxy(currentUrl, proxyUrl, to, headers, maxBytes);
      }
    }

    const loc = res?.redirect || (res?.status && [301, 302, 303, 307, 308].includes(res.status) ? res?.headers?.location : '');
    if (loc) {
      if (hop === maxRedirects) {
        return { ok: false, status: res.status || 0, text: '', error: `too many redirects (>${maxRedirects})` };
      }
      try {
        currentUrl = new URL(String(loc), parsed).toString();
      } catch {
        return { ok: false, status: res.status || 0, text: '', error: 'invalid redirect location' };
      }
      continue;
    }

    return { ...res, finalUrl: currentUrl };
  }

  return { ok: false, status: 0, text: '', error: `too many redirects (>${maxRedirects})` };
}

async function fetchText(url, { timeoutMs = 8000, headers = {}, maxBytes = DEFAULT_MAX_BYTES, maxRedirects = DEFAULT_MAX_REDIRECTS, resolver, httpHop } = {}, proxyUrl = null) {
  return fetchPublicSafe(url, { timeoutMs, headers, maxBytes, maxRedirects, resolver, httpHop }, proxyUrl);
}

// ---------------------------------------------------------------------------
// Per-source fetchers (each returns { source, text } | null, never throws)
// ---------------------------------------------------------------------------

async function srcBaiduBaike(q, timeoutMs, proxy) {
  try {
    const url =
      'https://baike.baidu.com/api/openapi/BaikeLemmaCardApi' +
      `?scope=103&format=json&appid=379020` +
      `&bk_key=${encodeURIComponent(q)}&bk_length=300`;
    const res = await fetchText(url, {
      timeoutMs,
      headers: { Accept: 'application/json', Referer: 'https://baike.baidu.com/' },
    }, proxy);
    if (!res.ok || !res.text) return null;
    const data = JSON.parse(res.text);
    const title = stripHtml(data?.title || q);
    const abstract = stripHtml(data?.abstract || '');
    if (!abstract) return null;
    return { source: 'BaiduBaike', text: `${title}\n${abstract}` };
  } catch {
    return null;
  }
}

async function srcBilibili(q, timeoutMs, proxy) {
  try {
    const url =
      'https://api.bilibili.com/x/web-interface/search/type' +
      `?search_type=video&keyword=${encodeURIComponent(q)}&page_size=5`;
    const res = await fetchText(url, {
      timeoutMs,
      headers: {
        Accept: 'application/json',
        Referer: 'https://www.bilibili.com/',
        Origin: 'https://www.bilibili.com',
      },
    }, proxy);
    if (!res.ok || !res.text) return null;
    const data = JSON.parse(res.text);
    const items = Array.isArray(data?.data?.result) ? data.data.result : [];
    const titles = items
      .slice(0, 4)
      .map((it) => stripHtml(it?.title || ''))
      .filter((t) => t && t.length > 0);
    if (titles.length === 0) return null;
    return {
      source: 'Bilibili',
      text: titles.map((t, i) => `${i + 1}. ${t}`).join('\n'),
    };
  } catch {
    return null;
  }
}

async function srcMoegirl(q, timeoutMs, proxy) {
  // Moegirl opensearch API
  try {
    const url =
      'https://zh.moegirl.org.cn/api.php' +
      `?action=query&list=opensearch&search=${encodeURIComponent(q)}&limit=3&format=json`;
    const res = await fetchText(url, {
      timeoutMs,
      headers: { Accept: 'application/json' },
    }, proxy);
    if (res.ok && res.text) {
      const data = JSON.parse(res.text);
      const titles = Array.isArray(data?.[1]) ? data[1] : [];
      const descs = Array.isArray(data?.[2]) ? data[2] : [];
      const entries = titles
        .slice(0, 3)
        .map((t, i) => {
          const d = stripHtml(descs[i] || '');
          return d ? `${t}: ${d}` : t;
        })
        .filter(Boolean);
      if (entries.length > 0) {
        return { source: 'Moegirl', text: entries.join('\n') };
      }
    }
  } catch {
    /* fallthrough to Tieba */
  }

  // Tieba mobile fallback (gracefully skip on non-200)
  try {
    const url = `https://tieba.baidu.com/mo/q/m?word=${encodeURIComponent(q)}`;
    const res = await fetchText(url, {
      timeoutMs,
      headers: { Accept: 'text/html', Referer: 'https://tieba.baidu.com/' },
    }, proxy);
    if (!res.ok || !res.text) return null;
    const text = stripHtml(res.text);
    if (!text || text.length < 20) return null;
    return { source: 'TiebaMobile', text: truncate(text, 400) };
  } catch {
    return null;
  }
}

async function srcWikipedia(q, lang, timeoutMs, proxy) {
  const { clean, core } = normalizeQuery(q);
  // 1) Exact summary lookup
  for (const candidate of Array.from(new Set([clean, core].filter(Boolean)))) {
    try {
      const title = encodeURIComponent(candidate.replace(/\s+/g, '_'));
      const url = `https://${lang}.wikipedia.org/api/rest_v1/page/summary/${title}`;
      const res = await fetchText(url, { timeoutMs, headers: { Accept: 'application/json' } }, proxy);
      if (res.ok && res.text) {
        const data = JSON.parse(res.text);
        const extract = stripHtml(data?.extract || '');
        if (extract && data?.type !== 'disambiguation') {
          return {
            source: `Wikipedia(${lang})`,
            text: `${data?.title || candidate}\n${truncate(extract, 320)}`,
          };
        }
      }
    } catch {}
  }
  // 2) Full-text search fallback (never misses natural-language queries)
  try {
    const url =
      `https://${lang}.wikipedia.org/w/api.php` +
      `?action=query&list=search&srsearch=${encodeURIComponent(clean)}&srlimit=3&utf8=1&format=json`;
    const res = await fetchText(url, { timeoutMs, headers: { Accept: 'application/json' } }, proxy);
    if (!res.ok || !res.text) return null;
    const data = JSON.parse(res.text);
    const hits = Array.isArray(data?.query?.search) ? data.query.search : [];
    const lines = hits
      .slice(0, 3)
      .map((h) => {
        const t = stripHtml(h?.title || '');
        const s = truncate(stripHtml(h?.snippet || ''), 140);
        return t ? (s ? `- ${t}: ${s}` : `- ${t}`) : '';
      })
      .filter(Boolean);
    if (!lines.length) return null;
    return { source: `Wikipedia(${lang})`, text: lines.join('\n') };
  } catch {
    return null;
  }
}

async function srcBingCn(q, timeoutMs, proxy) {
  try {
    const url = `https://cn.bing.com/search?q=${encodeURIComponent(q)}&count=5&ensearch=0`;
    const res = await fetchText(
      url,
      {
        timeoutMs,
        headers: {
          Accept: 'text/html,application/xhtml+xml',
          'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
        },
      },
      proxy
    );
    if (!res.ok || !res.text) return null;
    const blocks = res.text.match(/<li class="b_algo"[\s\S]*?<\/li>/gi) || [];
    const lines = [];
    for (const blk of blocks.slice(0, 4)) {
      const h2 = blk.match(/<h2[^>]*>([\s\S]*?)<\/h2>/i)?.[1] || '';
      const p = blk.match(/<p[^>]*>([\s\S]*?)<\/p>/i)?.[1] || '';
      const title = stripHtml(h2);
      const desc = truncate(stripHtml(p), 130);
      if (title) lines.push(desc ? `- ${title}: ${desc}` : `- ${title}`);
    }
    if (!lines.length) return null;
    return { source: 'BingCN', text: lines.join('\n') };
  } catch {
    return null;
  }
}

async function srcHackerNews(q, timeoutMs, proxy) {
  try {
    const url =
      'https://hn.algolia.com/api/v1/search' +
      `?query=${encodeURIComponent(q)}&hitsPerPage=4`;
    const res = await fetchText(url, {
      timeoutMs,
      headers: { Accept: 'application/json' },
    }, proxy);
    if (!res.ok || !res.text) return null;
    const data = JSON.parse(res.text);
    const hits = Array.isArray(data?.hits) ? data.hits : [];
    const lines = hits
      .slice(0, 4)
      .map((h) => {
        const title = h?.title || h?.story_title || '';
        const pts = h?.points ? ` [${h.points}pts]` : '';
        if (!title) return null;
        return `- ${title}${pts}`;
      })
      .filter(Boolean);
    if (lines.length === 0) return null;
    return { source: 'HackerNews', text: lines.join('\n') };
  } catch {
    return null;
  }
}

async function srcGitHub(q, timeoutMs, proxy) {
  try {
    const url =
      'https://api.github.com/search/repositories' +
      `?q=${encodeURIComponent(q)}&sort=stars&per_page=3`;
    const res = await fetchText(url, {
      timeoutMs,
      headers: {
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
      },
    }, proxy);
    if (!res.ok || !res.text) return null;
    const data = JSON.parse(res.text);
    const items = Array.isArray(data?.items) ? data.items : [];
    const lines = items.slice(0, 3).map((it) => {
      const name = it?.full_name || it?.name || '';
      const stars = it?.stargazers_count ? ` (★${it.stargazers_count})` : '';
      const desc = truncate(stripHtml(it?.description || ''), 130);
      return desc ? `- ${name}${stars}: ${desc}` : `- ${name}${stars}`;
    });
    if (lines.length === 0) return null;
    return { source: 'GitHub', text: lines.join('\n') };
  } catch {
    return null;
  }
}

async function srcArxiv(q, timeoutMs, proxy) {
  try {
    const url =
      'https://export.arxiv.org/api/query' +
      `?search_query=all:${encodeURIComponent(q)}&start=0&max_results=3&sortBy=relevance`;
    const res = await fetchText(url, { timeoutMs, headers: { Accept: 'application/atom+xml' } }, proxy);
    if (!res.ok || !res.text) return null;
    const entries = res.text.match(/<entry>[\s\S]*?<\/entry>/gi) || [];
    const lines = [];
    for (const ent of entries.slice(0, 3)) {
      const title = stripHtml(ent.match(/<title>([\s\S]*?)<\/title>/i)?.[1] || '');
      const summary = truncate(stripHtml(ent.match(/<summary>([\s\S]*?)<\/summary>/i)?.[1] || ''), 140);
      if (title) lines.push(summary ? `- ${title}: ${summary}` : `- ${title}`);
    }
    if (!lines.length) return null;
    return { source: 'arXiv', text: lines.join('\n') };
  } catch {
    return null;
  }
}

async function srcReddit(q, timeoutMs, proxy) {
  try {
    const url =
      'https://www.reddit.com/search.json' +
      `?q=${encodeURIComponent(q)}&sort=relevance&t=year&limit=4`;
    const res = await fetchText(url, { timeoutMs, headers: { Accept: 'application/json' } }, proxy);
    if (!res.ok || !res.text) return null;
    const data = JSON.parse(res.text);
    const children = Array.isArray(data?.data?.children) ? data.data.children : [];
    const lines = [];
    for (const ch of children.slice(0, 4)) {
      const d = ch?.data;
      if (!d || d.over_18) continue;
      const sub = d.subreddit ? `[r/${d.subreddit}] ` : '';
      const title = stripHtml(d.title || '');
      const body = truncate(stripHtml(d.selftext || ''), 100);
      if (title) lines.push(body ? `- ${sub}${title} — ${body}` : `- ${sub}${title}`);
    }
    if (!lines.length) return null;
    return { source: 'Reddit', text: lines.join('\n') };
  } catch {
    return null;
  }
}

async function srcXPublic(q, timeoutMs, proxy) {
  // Public X/Twitter discussion snippets without requiring API keys or login
  try {
    const xQuery = `site:x.com ${q}`;
    const url = `https://cn.bing.com/search?q=${encodeURIComponent(xQuery)}&count=4`;
    const res = await fetchText(
      url,
      {
        timeoutMs,
        headers: { Accept: 'text/html,application/xhtml+xml', 'Accept-Language': 'en-US,en;q=0.9,zh-CN;q=0.8' },
      },
      proxy
    );
    if (res.ok && res.text) {
      const blocks = res.text.match(/<li class="b_algo"[\s\S]*?<\/li>/gi) || [];
      const lines = [];
      for (const blk of blocks.slice(0, 3)) {
        const h2 = blk.match(/<h2[^>]*>([\s\S]*?)<\/h2>/i)?.[1] || '';
        const p = blk.match(/<p[^>]*>([\s\S]*?)<\/p>/i)?.[1] || '';
        const title = stripHtml(h2).replace(/\s*\/\s*X\s*$/i, '');
        const desc = truncate(stripHtml(p), 130);
        if (title) lines.push(desc ? `- ${title}: ${desc}` : `- ${title}`);
      }
      if (lines.length) return { source: 'X(Public)', text: lines.join('\n') };
    }
  } catch {}
  // Fallback: DuckDuckGo lite HTML search on x.com
  try {
    const url = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(`site:x.com ${q}`)}`;
    const res = await fetchText(url, { timeoutMs, headers: { Accept: 'text/html' } }, proxy);
    if (!res.ok || !res.text) return null;
    const snippets = res.text.match(/class="result__snippet"[^>]*>([\s\S]*?)<\/a>/gi) || [];
    const lines = snippets
      .slice(0, 3)
      .map((s) => `- ${truncate(stripHtml(s.replace(/^[^>]*>/, '')), 140)}`)
      .filter((l) => l.length > 10);
    if (!lines.length) return null;
    return { source: 'X(Public)', text: lines.join('\n') };
  } catch {
    return null;
  }
}

async function srcDuckDuckGo(q, timeoutMs, proxy) {
  try {
    const url =
      'https://api.duckduckgo.com/' +
      `?q=${encodeURIComponent(q)}&format=json&no_html=1&skip_disambig=1`;
    const res = await fetchText(url, {
      timeoutMs,
      headers: { Accept: 'application/json' },
    }, proxy);
    if (res.ok && res.text) {
      const data = JSON.parse(res.text);
      const parts = [];
      if (data?.AbstractText) parts.push(stripHtml(data.AbstractText));
      const related = Array.isArray(data?.RelatedTopics) ? data.RelatedTopics : [];
      const relTexts = related
        .map((t) => (t && t.Text ? stripHtml(t.Text) : ''))
        .filter(Boolean)
        .slice(0, 3);
      if (relTexts.length) parts.push(relTexts.join('\n'));
      if (parts.length > 0) return { source: 'DuckDuckGo', text: parts.join('\n') };
    }
  } catch {}
  // HTML lite fallback
  try {
    const url = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(q)}`;
    const res = await fetchText(url, { timeoutMs, headers: { Accept: 'text/html' } }, proxy);
    if (!res.ok || !res.text) return null;
    const snippets = res.text.match(/class="result__snippet"[^>]*>([\s\S]*?)<\/a>/gi) || [];
    const lines = snippets
      .slice(0, 3)
      .map((s) => `- ${truncate(stripHtml(s.replace(/^[^>]*>/, '')), 140)}`)
      .filter((l) => l.length > 10);
    if (!lines.length) return null;
    return { source: 'DuckDuckGo', text: lines.join('\n') };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Scope helpers
// ---------------------------------------------------------------------------

function analyzeQuery(q) {
  const s = String(q || '');
  if (!s) return { ascii: false, tech: false, xWanted: false };
  let asciiCount = 0;
  for (let i = 0; i < s.length; i++) {
    if (s.charCodeAt(i) < 128) asciiCount++;
  }
  const ascii = asciiCount / s.length > 0.45;
  const tech = /(twitter|x\.com|github|arxiv|\bai\b|\bpaper\b|\bglobal\b|\bllm\b|\bgpt\b|\bapi\b|\bcode\b|\brepo\b|\bsdk\b|\bmcp\b|\bagent\b|\brag\b|模型|协议|架构|算法|芯片|开源|论文|框架)/i.test(s);
  const xWanted = /(twitter|x\.com|推特|x上|热议|爆料)/i.test(s);
  return { ascii, tech, xWanted };
}

// ---------------------------------------------------------------------------
// Public API: learnTopic
// ---------------------------------------------------------------------------

export async function learnTopic(
  query,
  { scope = 'auto', maxChars = 1000, timeoutMs = 8000, proxyUrl } = {}
) {
  const start = Date.now();
  const raw = String(query ?? '').trim();
  const { clean: q, core } = normalizeQuery(raw);

  if (!q) {
    return {
      ok: false,
      query: q,
      sourcesUsed: [],
      text: '',
      elapsedMs: Date.now() - start,
      error: 'empty query',
    };
  }

  const to = clampTimeout(timeoutMs);
  const proxy = await resolveProxy(proxyUrl);
  const scopeNorm = ['cn', 'global', 'auto'].includes(scope) ? scope : 'auto';

  let runCn = false;
  let runGlobalAll = false;
  let runWikipedia = false;
  let runX = false;

  if (scopeNorm === 'cn') {
    runCn = true;
  } else if (scopeNorm === 'global') {
    runGlobalAll = true;
    runX = true;
  } else {
    const { ascii, tech, xWanted } = analyzeQuery(q);
    runCn = true;
    if (ascii || tech) {
      runGlobalAll = true;
      runX = true;
    } else {
      runWikipedia = true;
      runX = xWanted;
    }
  }

  /** @type {Promise<{source:string,text:string}|null>[]} */
  const tasks = [];

  if (runCn) {
    tasks.push(srcBaiduBaike(core || q, to, proxy));
    tasks.push(srcBilibili(q, to, proxy));
    tasks.push(srcMoegirl(core || q, to, proxy));
    tasks.push(srcBingCn(q, to, proxy));
  }

  if (runGlobalAll) {
    tasks.push(srcWikipedia(q, 'zh', to, proxy));
    tasks.push(srcWikipedia(q, 'en', to, proxy));
    tasks.push(srcHackerNews(q, to, proxy));
    tasks.push(srcGitHub(q, to, proxy));
    tasks.push(srcArxiv(q, to, proxy));
    tasks.push(srcReddit(q, to, proxy));
    tasks.push(srcDuckDuckGo(q, to, proxy));
  } else if (runWikipedia) {
    tasks.push(srcWikipedia(q, 'zh', to, proxy));
    tasks.push(srcWikipedia(q, 'en', to, proxy));
  }

  if (runX) {
    tasks.push(srcXPublic(q, to, proxy));
  }

  const settled = await Promise.allSettled(tasks);

  const sourcesUsed = [];
  const pieces = [];
  const budget = Math.max(200, Number(maxChars) || 1000);
  const perSourceCap = Math.min(340, Math.floor(budget / 2.5));

  for (const r of settled) {
    if (r.status === 'fulfilled' && r.value && r.value.text) {
      const src = r.value.source || 'Unknown';
      if (sourcesUsed.includes(src)) continue;
      sourcesUsed.push(src);
      pieces.push(`【${src}】\n${truncate(r.value.text, perSourceCap)}`);
    }
  }

  let combined = pieces.join('\n\n');
  combined = truncate(combined, budget);

  return {
    ok: combined.length > 0,
    query: q,
    sourcesUsed,
    text: combined,
    elapsedMs: Date.now() - start,
  };
}

// ---------------------------------------------------------------------------
// Public API: discoverTopics (Zero-Token Autonomous Topic Discovery)
// ---------------------------------------------------------------------------

function normExcludeSet(list) {
  const s = new Set();
  for (const item of Array.isArray(list) ? list : []) {
    const n = String(item || '')
      .toLowerCase()
      .replace(/[\s\-_.,!?;:'"()（）【】《》「」、。，！？：；/\\]+/g, '')
      .trim();
    if (n) s.add(n);
  }
  return s;
}

function isExcludedTopic(topic, excludeSet) {
  const n = String(topic || '')
    .toLowerCase()
    .replace(/[\s\-_.,!?;:'"()（）【】《》「」、。，！？：；/\\]+/g, '')
    .trim();
  if (!n || n.length < 2) return true;
  if (excludeSet.has(n)) return true;
  for (const ex of excludeSet) {
    if (ex.length >= 4 && (n.includes(ex) || ex.includes(n))) return true;
  }
  return false;
}

async function discoverTech(to, proxy) {
  const out = [];
  const [hn, gh, ax, rd] = await Promise.allSettled([
    fetchText('https://hn.algolia.com/api/v1/search?tags=front_page&hitsPerPage=8', { timeoutMs: to, headers: { Accept: 'application/json' } }, proxy),
    (() => {
      const d = new Date(Date.now() - 14 * 86400000).toISOString().slice(0, 10);
      return fetchText(
        `https://api.github.com/search/repositories?q=stars:>150+pushed:>${d}&sort=stars&per_page=6`,
        { timeoutMs: to, headers: { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' } },
        proxy
      );
    })(),
    fetchText(
      'https://export.arxiv.org/api/query?search_query=cat:cs.AI+OR+cat:cs.CL&sortBy=submittedDate&sortOrder=descending&max_results=5',
      { timeoutMs: to, headers: { Accept: 'application/atom+xml' } },
      proxy
    ),
    fetchText(
      'https://www.reddit.com/r/LocalLLaMA/hot.json?limit=6',
      { timeoutMs: to, headers: { Accept: 'application/json' } },
      proxy
    ),
  ]);

  if (hn.status === 'fulfilled' && hn.value?.ok) {
    try {
      const hits = JSON.parse(hn.value.text)?.hits || [];
      for (const h of hits.slice(0, 6)) {
        const title = stripHtml(h?.title || '');
        if (title && title.length >= 8) {
          out.push({ topic: truncate(title, 65), category: 'tech', scope: 'global', source: 'HackerNews', hint: `HN热议 (${h.points || 0}pts)`, url: h.url || '' });
        }
      }
    } catch {}
  }
  if (gh.status === 'fulfilled' && gh.value?.ok) {
    try {
      const items = JSON.parse(gh.value.text)?.items || [];
      for (const it of items.slice(0, 4)) {
        const name = it?.name || '';
        const desc = stripHtml(it?.description || '');
        if (name && desc) {
          out.push({ topic: `${name} ${truncate(desc, 40)}`, category: 'tech', scope: 'global', source: 'GitHub', hint: `GitHub热门 ★${it.stargazers_count || 0}`, url: it.html_url || '' });
        }
      }
    } catch {}
  }
  if (ax.status === 'fulfilled' && ax.value?.ok) {
    try {
      const entries = ax.value.text.match(/<entry>[\s\S]*?<\/entry>/gi) || [];
      for (const ent of entries.slice(0, 3)) {
        const title = stripHtml(ent.match(/<title>([\s\S]*?)<\/title>/i)?.[1] || '');
        if (title) {
          out.push({ topic: truncate(title, 65), category: 'tech', scope: 'global', source: 'arXiv', hint: '前沿AI论文', url: '' });
        }
      }
    } catch {}
  }
  if (rd.status === 'fulfilled' && rd.value?.ok) {
    try {
      const ch = JSON.parse(rd.value.text)?.data?.children || [];
      for (const c of ch.slice(0, 4)) {
        const d = c?.data;
        if (!d || d.stickied || d.over_18) continue;
        const title = stripHtml(d.title || '');
        if (title) {
          out.push({ topic: truncate(title, 65), category: 'tech', scope: 'global', source: 'Reddit(LocalLLaMA)', hint: '开源AI社区热议', url: '' });
        }
      }
    } catch {}
  }
  return out;
}

async function discoverMemes(to, proxy) {
  const out = [];
  const [biliHot, biliPop] = await Promise.allSettled([
    fetchText('https://s.search.bilibili.com/main/hotword', { timeoutMs: to, headers: { Accept: 'application/json', Referer: 'https://www.bilibili.com/' } }, proxy),
    fetchText('https://api.bilibili.com/x/web-interface/popular?ps=8', { timeoutMs: to, headers: { Accept: 'application/json', Referer: 'https://www.bilibili.com/' } }, proxy),
  ]);

  if (biliHot.status === 'fulfilled' && biliHot.value?.ok) {
    try {
      const list = JSON.parse(biliHot.value.text)?.list || [];
      for (const it of list.slice(0, 8)) {
        const kw = stripHtml(it?.show_name || it?.keyword || '');
        if (kw && kw.length >= 2 && kw.length <= 28) {
          out.push({ topic: kw, category: 'meme', scope: 'cn', source: 'B站热搜', hint: 'B站实时热梗/热搜', url: '' });
        }
      }
    } catch {}
  }
  if (biliPop.status === 'fulfilled' && biliPop.value?.ok) {
    try {
      const list = JSON.parse(biliPop.value.text)?.data?.list || [];
      for (const it of list.slice(0, 5)) {
        const title = stripHtml(it?.title || '');
        if (title && title.length >= 4) {
          out.push({ topic: truncate(title, 36), category: 'meme', scope: 'cn', source: 'B站热门', hint: 'B站热门视频话题', url: '' });
        }
      }
    } catch {}
  }
  return out;
}

async function discoverNews(to, proxy) {
  const out = [];
  const [baidu, til, xBuzz] = await Promise.allSettled([
    fetchText('https://top.baidu.com/api/board?platform=wise&tab=realtime', { timeoutMs: to, headers: { Accept: 'application/json', Referer: 'https://top.baidu.com/' } }, proxy),
    fetchText('https://www.reddit.com/r/todayilearned/hot.json?limit=6', { timeoutMs: to, headers: { Accept: 'application/json' } }, proxy),
    srcXPublic('AI OR tech OR breaking interesting', to, proxy),
  ]);

  if (baidu.status === 'fulfilled' && baidu.value?.ok) {
    try {
      const cards = JSON.parse(baidu.value.text)?.data?.cards || [];
      const content = cards[0]?.content || [];
      for (const it of content.slice(0, 8)) {
        const word = stripHtml(it?.word || it?.query || '');
        const desc = truncate(stripHtml(it?.desc || ''), 60);
        if (word && word.length >= 3 && !it?.isTop) {
          out.push({ topic: word, category: 'news', scope: 'cn', source: '百度热搜', hint: desc || '今日实时热点', url: '' });
        }
      }
    } catch {}
  }
  if (til.status === 'fulfilled' && til.value?.ok) {
    try {
      const ch = JSON.parse(til.value.text)?.data?.children || [];
      for (const c of ch.slice(0, 5)) {
        const d = c?.data;
        if (!d || d.stickied || d.over_18) continue;
        const title = stripHtml(d.title || '').replace(/^TIL\s+(that\s+)?/i, '');
        if (title) {
          out.push({ topic: truncate(title, 65), category: 'news', scope: 'global', source: 'Reddit(TIL)', hint: '海外冷知识/趣事', url: '' });
        }
      }
    } catch {}
  }
  if (xBuzz.status === 'fulfilled' && xBuzz.value?.text) {
    const firstLine = xBuzz.value.text.split('\n').map((l) => l.replace(/^-\s*/, '').trim()).find((l) => l.length > 8);
    if (firstLine) {
      out.push({ topic: truncate(firstLine.split(':')[0] || firstLine, 55), category: 'tech', scope: 'global', source: 'X(Public)', hint: 'X平台公开热议', url: '' });
    }
  }
  return out;
}

export async function discoverTopics({
  categories = ['tech', 'meme', 'news'],
  excludeTopics = [],
  limit = 6,
  timeoutMs = 8000,
  proxyUrl,
} = {}) {
  const start = Date.now();
  const to = clampTimeout(timeoutMs);
  const proxy = await resolveProxy(proxyUrl);
  const cats = Array.isArray(categories) && categories.length ? categories : ['tech', 'meme', 'news'];
  const excludeSet = normExcludeSet(excludeTopics);

  const tasks = [];
  if (cats.includes('tech')) tasks.push(discoverTech(to, proxy));
  if (cats.includes('meme')) tasks.push(discoverMemes(to, proxy));
  if (cats.includes('news')) tasks.push(discoverNews(to, proxy));

  const settled = await Promise.allSettled(tasks);
  const all = [];
  const sourcesUsed = new Set();
  for (const r of settled) {
    if (r.status === 'fulfilled' && Array.isArray(r.value)) {
      for (const item of r.value) {
        if (!isExcludedTopic(item.topic, excludeSet)) {
          all.push(item);
          sourcesUsed.add(item.source);
        }
      }
    }
  }

  // Interleave categories so tech/meme/news all get fair representation
  const byCat = new Map();
  for (const item of all) {
    if (!byCat.has(item.category)) byCat.set(item.category, []);
    byCat.get(item.category).push(item);
  }
  const mixed = [];
  const catOrder = [...cats];
  let idx = 0;
  while (mixed.length < Math.max(1, limit) && idx < 12) {
    let added = false;
    for (const c of catOrder) {
      const arr = byCat.get(c);
      if (arr && arr[idx]) {
        mixed.push(arr[idx]);
        added = true;
        if (mixed.length >= limit) break;
      }
    }
    if (!added) break;
    idx++;
  }

  // Pick one randomly among top candidates for natural variety
  const picked = mixed.length ? mixed[Math.floor(Math.random() * Math.min(mixed.length, 4))] : null;

  return {
    ok: mixed.length > 0,
    candidates: mixed,
    picked,
    sourcesUsed: Array.from(sourcesUsed),
    elapsedMs: Date.now() - start,
  };
}

// ---------------------------------------------------------------------------
// Public API: fetchPublicUrl
// ---------------------------------------------------------------------------

export async function fetchPublicUrl(
  url,
  {
    maxChars = 1500,
    timeoutMs = 10000,
    proxyUrl,
    maxBytes = DEFAULT_MAX_BYTES,
    maxRedirects = DEFAULT_MAX_REDIRECTS,
    resolver,
    httpHop,
  } = {}
) {
  const start = Date.now();
  const to = clampTimeout(timeoutMs, 10000);
  const proxy = typeof httpHop === 'function' ? null : await resolveProxy(proxyUrl);
  const rawUrl = String(url ?? '').trim();

  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return {
      ok: false,
      url: rawUrl,
      text: '',
      error: 'invalid url',
      elapsedMs: Date.now() - start,
    };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return {
      ok: false,
      url: rawUrl,
      text: '',
      error: 'unsupported protocol',
      elapsedMs: Date.now() - start,
    };
  }

  const resolvedInitial = await resolveAndValidatePublicHost(parsed.hostname, { resolver });
  if (!resolvedInitial.ok) {
    return {
      ok: false,
      url: rawUrl,
      text: '',
      error: resolvedInitial.error,
      elapsedMs: Date.now() - start,
    };
  }

  const hostLower = resolvedInitial.host;
  let content = '';
  let lastError = '';
  let truncatedBytes = false;

  // 0) Direct X / Twitter status via FxTwitter public API (crisp JSON, zero noise)
  const xMatch =
    /(^|\.)(x\.com|twitter\.com)$/.test(hostLower) &&
    parsed.pathname.match(/^\/([^/]+)\/status\/(\d+)/i);
  if (xMatch && typeof httpHop !== 'function') {
    try {
      const fxUrl = `https://api.fxtwitter.com/${xMatch[1]}/status/${xMatch[2]}`;
      const res = await fetchText(fxUrl, { timeoutMs: to, headers: { Accept: 'application/json' }, maxBytes, maxRedirects, resolver }, proxy);
      if (res.ok && res.text) {
        const tw = JSON.parse(res.text)?.tweet;
        if (tw?.text) {
          const author = tw.author?.name ? `${tw.author.name} (@${tw.author.screen_name})` : `@${xMatch[1]}`;
          const qt = tw.quote?.text ? `\n[引用 @${tw.quote.author?.screen_name || ''}]: ${tw.quote.text}` : '';
          content = `【X 帖子 · ${author}】\n${tw.text}${qt}`;
        }
      }
    } catch {}
  }

  const jsHeavy = /(^|\.)(x\.com|twitter\.com|instagram\.com|facebook\.com|linkedin\.com|tiktok\.com|reddit\.com|zhihu\.com|mp\.weixin\.qq\.com|medium\.com|substack\.com)$/.test(
    hostLower
  );

  // 1) Jina Reader first for JS-heavy sites (zero key)
  if (!content && jsHeavy && typeof httpHop !== 'function') {
    try {
      const jinaUrl = `https://r.jina.ai/${rawUrl}`;
      const res = await fetchText(
        jinaUrl,
        { timeoutMs: to, headers: { Accept: 'text/plain' }, maxBytes, maxRedirects, resolver },
        proxy
      );
      if (res.ok && res.text && res.text.trim()) {
        content = res.text.replace(/\r/g, '').replace(/[ \t]+/g, ' ').trim();
        truncatedBytes = Boolean(res.truncatedBytes);
      }
    } catch {
      /* fall through to direct */
    }
  }

  // 2) Direct pinned fetch with per-hop redirect validation & streaming byte cap
  if (!content) {
    try {
      const res = await fetchText(
        rawUrl,
        { timeoutMs: to, headers: { Accept: 'text/html,*/*' }, maxBytes, maxRedirects, resolver, httpHop },
        proxy
      );
      if (res.ok && res.text) {
        content = stripHtml(res.text);
        truncatedBytes = Boolean(res.truncatedBytes);
      } else if (res.error) {
        lastError = res.error;
      }
    } catch (e) {
      lastError = String(e?.message || e);
    }
  }

  if (!content) {
    return {
      ok: false,
      url: rawUrl,
      text: '',
      error: lastError || 'empty or unreachable',
      elapsedMs: Date.now() - start,
    };
  }

  // Hard-cap including reminder suffix.
  const suffix = '\n\n' + REMINDER;
  const budget = Math.max(100, Number(maxChars) || 1500);
  const contentLimit = Math.max(60, budget - suffix.length);
  const capped = truncate(content, contentLimit);
  const finalText = capped + suffix;

  return {
    ok: true,
    url: rawUrl,
    text: finalText,
    elapsedMs: Date.now() - start,
  };
}

// ---------------------------------------------------------------------------
// Public API: deepLearnTopic (Two-hop technical study fetcher, 0 LLM tokens)
// ---------------------------------------------------------------------------

function cleanMarkdownForStudy(md) {
  if (!md) return '';
  let s = String(md)
    .replace(/\r/g, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/\[!\[[^\]]*\]\([^)]*\)\]\([^)]*\)/g, '')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/<img[^>]*>/gi, '')
    .replace(/<a[^>]*>\s*<\/a>/gi, '')
    .replace(/<\/?(div|p|span|center|picture|source|table|thead|tbody|tr|td|th|br|hr|details|summary|sup|sub)[^>]*>/gi, '\n')
    .replace(/\[([^\]]{1,80})\]\((https?:\/\/[^)]+)\)/g, '$1');

  const stopIdx = s.search(/^#{1,3}\s*(License|Contributing|Contributors|Acknowledgements|Star History|Citation|Sponsors)\b/im);
  if (stopIdx > 400) s = s.slice(0, stopIdx);

  return s
    .split('\n')
    .map((line) => line.replace(/[ \t]+/g, ' ').trimEnd())
    .filter((line) => !/^(\|\s*-+\s*)+\|?$/.test(line.trim()))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

async function fetchGitHubReadme(fullName, defaultBranch, timeoutMs, proxy) {
  const branches = Array.from(new Set([defaultBranch || 'main', 'main', 'master']));
  for (const br of branches) {
    for (const fname of ['README.md', 'readme.md']) {
      const url = `https://raw.githubusercontent.com/${fullName}/${br}/${fname}`;
      const res = await fetchText(url, { timeoutMs, headers: { Accept: 'text/plain' } }, proxy);
      if (res.ok && res.text && res.text.length > 120) {
        return { url, text: cleanMarkdownForStudy(res.text) };
      }
    }
  }
  return null;
}

async function fetchDeepGitHub(q, timeoutMs, proxy) {
  try {
    const url = `https://api.github.com/search/repositories?q=${encodeURIComponent(q)}&sort=stars&per_page=3`;
    const res = await fetchText(
      url,
      {
        timeoutMs,
        headers: {
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
        },
      },
      proxy
    );
    if (!res.ok || !res.text) return null;
    const parsed = JSON.parse(res.text);
    const items = Array.isArray(parsed?.items) ? parsed.items : [];
    if (!items.length) return null;

    const top = items[0];
    const headerLines = items.slice(0, 3).map((it) => {
      const stars = it.stargazers_count ? ` ★${it.stargazers_count}` : '';
      const lang = it.language ? ` [${it.language}]` : '';
      return `- ${it.full_name}${stars}${lang}: ${truncate(stripHtml(it.description || ''), 120)}`;
    });

    const readme = await fetchGitHubReadme(top.full_name, top.default_branch, timeoutMs, proxy);
    if (readme?.text) {
      return {
        source: `GitHub(${top.full_name})`,
        url: top.html_url || readme.url,
        text: `相关高星项目：\n${headerLines.join('\n')}\n\n核心 README 摘录（${top.full_name}）：\n${truncate(readme.text, 1500)}`,
      };
    }
    return {
      source: 'GitHub',
      url: top.html_url || '',
      text: headerLines.join('\n'),
    };
  } catch {
    return null;
  }
}

async function fetchDeepArxiv(q, timeoutMs, proxy) {
  try {
    const url =
      'https://export.arxiv.org/api/query' +
      `?search_query=all:${encodeURIComponent(q)}&start=0&max_results=2&sortBy=relevance`;
    const res = await fetchText(url, { timeoutMs, headers: { Accept: 'application/atom+xml' } }, proxy);
    if (!res.ok || !res.text) return null;
    const entries = res.text.match(/<entry>[\s\S]*?<\/entry>/gi) || [];
    const blocks = [];
    let firstUrl = '';
    for (const ent of entries.slice(0, 2)) {
      const title = stripHtml(ent.match(/<title>([\s\S]*?)<\/title>/i)?.[1] || '');
      const summary = truncate(stripHtml(ent.match(/<summary>([\s\S]*?)<\/summary>/i)?.[1] || ''), 550);
      const idUrl = stripHtml(ent.match(/<id>([\s\S]*?)<\/id>/i)?.[1] || '');
      if (!firstUrl && idUrl) firstUrl = idUrl;
      if (title && summary) blocks.push(`论文《${title}》\n核心摘要：${summary}`);
    }
    if (!blocks.length) return null;
    return { source: 'arXiv(Deep)', url: firstUrl, text: blocks.join('\n\n') };
  } catch {
    return null;
  }
}

async function fetchDeepHnArticle(q, timeoutMs, proxy) {
  try {
    const url = `https://hn.algolia.com/api/v1/search?query=${encodeURIComponent(q)}&hitsPerPage=5`;
    const res = await fetchText(url, { timeoutMs, headers: { Accept: 'application/json' } }, proxy);
    if (!res.ok || !res.text) return null;
    const hits = Array.isArray(JSON.parse(res.text)?.hits) ? JSON.parse(res.text).hits : [];
    const usable = hits.filter((h) => {
      const u = String(h?.url || '');
      return u.startsWith('http') && !/\.pdf($|\?)/i.test(u) && !/(youtube\.com|youtu\.be|twitter\.com|x\.com)/i.test(u);
    });
    const pick = usable[0];
    if (!pick) return null;

    let body = '';
    try {
      const jinaRes = await fetchText(`https://r.jina.ai/${pick.url}`, { timeoutMs: Math.min(timeoutMs, 7500), headers: { Accept: 'text/plain' } }, proxy);
      if (jinaRes.ok && jinaRes.text && jinaRes.text.length > 200) {
        body = cleanMarkdownForStudy(jinaRes.text.replace(/^Title:[\s\S]*?Markdown Content:\s*/i, ''));
      }
    } catch {}
    if (!body) {
      const rawRes = await fetchText(pick.url, { timeoutMs: Math.min(timeoutMs, 6500), headers: { Accept: 'text/html,*/*' } }, proxy);
      if (rawRes.ok && rawRes.text) body = stripHtml(rawRes.text);
    }
    if (!body || body.length < 120) return null;
    return {
      source: 'HN技术长文',
      url: pick.url,
      text: `文章《${pick.title}》(${pick.points || 0}pts)\n${truncate(body, 1100)}`,
    };
  } catch {
    return null;
  }
}

async function fetchDeepWiki(q, timeoutMs, proxy) {
  for (const lang of ['en', 'zh']) {
    try {
      const { clean, core } = normalizeQuery(q);
      const searchUrl =
        `https://${lang}.wikipedia.org/w/api.php` +
        `?action=query&list=search&srsearch=${encodeURIComponent(clean || core)}&srlimit=1&utf8=1&format=json`;
      const sRes = await fetchText(searchUrl, { timeoutMs, headers: { Accept: 'application/json' } }, proxy);
      if (!sRes.ok || !sRes.text) continue;
      const title = JSON.parse(sRes.text)?.query?.search?.[0]?.title;
      if (!title) continue;
      const extUrl =
        `https://${lang}.wikipedia.org/w/api.php` +
        `?action=query&prop=extracts&exintro=1&explaintext=1&titles=${encodeURIComponent(title)}&format=json`;
      const eRes = await fetchText(extUrl, { timeoutMs, headers: { Accept: 'application/json' } }, proxy);
      if (!eRes.ok || !eRes.text) continue;
      const pages = JSON.parse(eRes.text)?.query?.pages || {};
      const page = Object.values(pages)[0];
      const extract = String(page?.extract || '').trim();
      if (extract.length > 100) {
        return {
          source: `Wikipedia(${lang})`,
          url: `https://${lang}.wikipedia.org/wiki/${encodeURIComponent(title.replace(/\s+/g, '_'))}`,
          text: `${title}\n${truncate(extract, 700)}`,
        };
      }
    } catch {}
  }
  return null;
}

export async function deepLearnTopic(
  query,
  { scope = 'auto', maxChars = 3200, timeoutMs = 10000, proxyUrl, extraUrl = '' } = {}
) {
  const start = Date.now();
  const raw = String(query ?? '').trim();
  const { clean: q, core } = normalizeQuery(raw);
  if (!q) {
    return { ok: false, query: q, sourcesUsed: [], urls: [], text: '', elapsedMs: Date.now() - start, error: 'empty query' };
  }

  const to = clampTimeout(timeoutMs, 10000);
  const proxy = await resolveProxy(proxyUrl);

  const tasks = [
    fetchDeepGitHub(q, to, proxy),
    fetchDeepHnArticle(q, to, proxy),
    fetchDeepArxiv(q, to, proxy),
    fetchDeepWiki(q, to, proxy),
    srcXPublic(q, to, proxy),
    srcBingCn(q, to, proxy),
  ];

  if (extraUrl && /^https?:\/\//i.test(extraUrl)) {
    tasks.unshift(
      (async () => {
        const uRes = await fetchPublicUrl(extraUrl, { maxChars: 1400, timeoutMs: to, proxyUrl: proxy });
        if (!uRes.ok || !uRes.text) return null;
        return {
          source: '原始技术链接',
          url: extraUrl,
          text: uRes.text.replace(REMINDER, '').trim(),
        };
      })()
    );
  }

  const settled = await Promise.allSettled(tasks);
  const sourcesUsed = [];
  const urls = [];
  const pieces = [];
  const budget = Math.max(1200, Number(maxChars) || 3200);

  let usedChars = 0;
  for (const r of settled) {
    if (r.status === 'fulfilled' && r.value && r.value.text) {
      const src = r.value.source || 'Unknown';
      if (sourcesUsed.includes(src)) continue;
      const remaining = budget - usedChars;
      if (remaining < 180) break;
      const chunkCap = Math.min(remaining - 20, src.startsWith('GitHub(') ? 1600 : src.startsWith('HN') || src === '原始技术链接' ? 1150 : 750);
      const block = `【${src}】\n${truncate(r.value.text, chunkCap)}`;
      sourcesUsed.push(src);
      if (r.value.url) urls.push(r.value.url);
      pieces.push(block);
      usedChars += block.length + 2;
    }
  }

  if (!pieces.length) {
    const fb = await learnTopic(core || q, { scope, maxChars: Math.min(budget, 1400), timeoutMs: to, proxyUrl: proxy });
    return {
      ok: fb.ok,
      query: q,
      sourcesUsed: fb.sourcesUsed,
      urls: [],
      text: fb.text,
      elapsedMs: Date.now() - start,
    };
  }

  return {
    ok: true,
    query: q,
    sourcesUsed,
    urls,
    text: truncate(pieces.join('\n\n'), budget),
    elapsedMs: Date.now() - start,
  };
}

// ---------------------------------------------------------------------------
// Default export (convenience)
// ---------------------------------------------------------------------------

export default { learnTopic, deepLearnTopic, fetchPublicUrl, discoverTopics };
