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
import tls from 'node:tls';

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

function isPublicHost(hostname) {
  if (!hostname) return false;
  const h = String(hostname).toLowerCase();

  if (h === 'localhost' || h.endsWith('.localhost') || h === 'localhost.localdomain') {
    return false;
  }

  // IPv4 literal
  const ipv4 = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4) {
    const octets = [ipv4[1], ipv4[2], ipv4[3], ipv4[4]].map(Number);
    if (octets.some((o) => o < 0 || o > 255)) return false;
    const [a, b] = octets;
    if (a === 0) return false;            // 0.0.0.0/8
    if (a === 10) return false;           // 10/8
    if (a === 127) return false;          // loopback
    if (a === 169 && b === 254) return false; // link-local + cloud metadata
    if (a === 172 && b >= 16 && b <= 31) return false; // 172.16/12
    if (a === 192 && b === 168) return false; // 192.168/16
    if (a === 100 && b >= 64 && b <= 127) return false; // CGNAT
    if (a >= 224) return false;           // multicast/reserved/broadcast
    return true;
  }

  // IPv6 literal-ish
  if (h.includes(':')) {
    if (h === '::1' || h === '0:0:0:0:0:0:0:1' || h === '::') return false;
    if (/^fe[89ab][0-9a-f]:/i.test(h)) return false; // link-local
    if (/^f[cd][0-9a-f]{2}:/i.test(h)) return false; // unique local
    // IPv4-mapped IPv6 like ::ffff:127.0.0.1
    const mapped = h.match(/^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/i);
    if (mapped) return isPublicHost(mapped[1]);
    return true;
  }

  return true;
}

// ---------------------------------------------------------------------------
// Minimal HTTP CONNECT tunnel (zero-dep proxy fallback for Node 22 fetch)
// ---------------------------------------------------------------------------

function fetchViaProxy(urlStr, proxyUrl, timeoutMs, extraHeaders = {}) {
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
              resp.on('data', (c) => chunks.push(c));
              resp.on('end', () => {
                finish({
                  ok: resp.statusCode >= 200 && resp.statusCode < 400,
                  status: resp.statusCode || 0,
                  text: Buffer.concat(chunks).toString('utf8'),
                });
              });
              resp.on('error', (e) =>
                finish({ ok: false, status: 0, text: '', error: `resp: ${e?.message || e}` })
              );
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

// ---------------------------------------------------------------------------
// fetchText — direct-first, optional proxy fallback
// ---------------------------------------------------------------------------

async function fetchText(url, { timeoutMs = 8000, headers = {} } = {}, proxyUrl = null) {
  const to = clampTimeout(timeoutMs);

  // Direct attempt first — Node 22 fetch will ignore HTTP_PROXY.
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': DEFAULT_UA, ...headers },
      signal: AbortSignal.timeout(to),
      redirect: 'follow',
    });
    const text = await res.text();
    return { ok: res.ok, status: res.status, text };
  } catch (directErr) {
    if (proxyUrl) {
      try {
        return await fetchViaProxy(url, proxyUrl, to, headers);
      } catch (e) {
        return { ok: false, status: 0, text: '', error: String(e?.message || e) };
      }
    }
    return {
      ok: false,
      status: 0,
      text: '',
      error: String(directErr?.message || directErr || 'direct fetch failed'),
    };
  }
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
  try {
    const title = encodeURIComponent(String(q).trim().replace(/\s+/g, '_'));
    if (!title) return null;
    const url = `https://${lang}.wikipedia.org/api/rest_v1/page/summary/${title}`;
    const res = await fetchText(url, {
      timeoutMs,
      headers: { Accept: 'application/json' },
    }, proxy);
    if (!res.ok || !res.text) return null;
    const data = JSON.parse(res.text);
    const extract = stripHtml(data?.extract || '');
    if (!extract) return null;
    return {
      source: `Wikipedia(${lang})`,
      text: `${data?.title || q}\n${extract}`,
    };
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
        const link = h?.url || h?.story_url || '';
        if (!title) return null;
        return link ? `- ${title} (${link})` : `- ${title}`;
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
      `?q=${encodeURIComponent(q)}&per_page=3`;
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
      const desc = truncate(stripHtml(it?.description || ''), 140);
      return desc ? `- ${name}: ${desc}` : `- ${name}`;
    });
    if (lines.length === 0) return null;
    return { source: 'GitHub', text: lines.join('\n') };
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
    if (!res.ok || !res.text) return null;
    const data = JSON.parse(res.text);
    const parts = [];
    if (data?.AbstractText) parts.push(stripHtml(data.AbstractText));
    const related = Array.isArray(data?.RelatedTopics) ? data.RelatedTopics : [];
    const relTexts = related
      .map((t) => (t && t.Text ? stripHtml(t.Text) : ''))
      .filter(Boolean)
      .slice(0, 3);
    if (relTexts.length) parts.push(relTexts.join('\n'));
    if (parts.length === 0) return null;
    return { source: 'DuckDuckGo', text: parts.join('\n') };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Scope helpers
// ---------------------------------------------------------------------------

function analyzeQuery(q) {
  const s = String(q || '');
  if (!s) return { ascii: false, tech: false };
  let asciiCount = 0;
  for (let i = 0; i < s.length; i++) {
    if (s.charCodeAt(i) < 128) asciiCount++;
  }
  const ascii = asciiCount / s.length > 0.5;
  const tech = /(twitter|x\.com|github|\bai\b|\bpaper\b|\bglobal\b|\bllm\b|\bgpt\b|\bapi\b|\bcode\b|\brepo\b|\bsdk\b)/i.test(s);
  return { ascii, tech };
}

// ---------------------------------------------------------------------------
// Public API: learnTopic
// ---------------------------------------------------------------------------

export async function learnTopic(
  query,
  { scope = 'auto', maxChars = 1200, timeoutMs = 8000, proxyUrl } = {}
) {
  const start = Date.now();
  const q = String(query ?? '').trim();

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
  const proxy = detectProxy(proxyUrl);
  const scopeNorm = ['cn', 'global', 'auto'].includes(scope) ? scope : 'auto';

  let runCn = false;
  let runGlobalAll = false;
  let runWikipedia = false;

  if (scopeNorm === 'cn') {
    runCn = true;
  } else if (scopeNorm === 'global') {
    runGlobalAll = true;
  } else {
    // auto
    const { ascii, tech } = analyzeQuery(q);
    runCn = true;
    if (ascii || tech) {
      runGlobalAll = true;
    } else {
      runWikipedia = true;
    }
  }

  /** @type {Promise<{source:string,text:string}|null>[]} */
  const tasks = [];

  if (runCn) {
    tasks.push(srcBaiduBaike(q, to, proxy));
    tasks.push(srcBilibili(q, to, proxy));
    tasks.push(srcMoegirl(q, to, proxy));
  }

  if (runGlobalAll) {
    tasks.push(srcWikipedia(q, 'zh', to, proxy));
    tasks.push(srcWikipedia(q, 'en', to, proxy));
    tasks.push(srcHackerNews(q, to, proxy));
    tasks.push(srcGitHub(q, to, proxy));
    tasks.push(srcDuckDuckGo(q, to, proxy));
  } else if (runWikipedia) {
    tasks.push(srcWikipedia(q, 'zh', to, proxy));
    tasks.push(srcWikipedia(q, 'en', to, proxy));
  }

  const settled = await Promise.allSettled(tasks);

  const sourcesUsed = [];
  const pieces = [];

  for (const r of settled) {
    if (r.status === 'fulfilled' && r.value && r.value.text) {
      const src = r.value.source || 'Unknown';
      sourcesUsed.push(src);
      pieces.push(`【${src}】\n${r.value.text}`);
    }
  }

  let combined = pieces.join('\n\n');
  combined = truncate(combined, Math.max(50, Number(maxChars) || 1200));

  return {
    ok: combined.length > 0,
    query: q,
    sourcesUsed,
    text: combined,
    elapsedMs: Date.now() - start,
  };
}

// ---------------------------------------------------------------------------
// Public API: fetchPublicUrl
// ---------------------------------------------------------------------------

export async function fetchPublicUrl(
  url,
  { maxChars = 1500, timeoutMs = 10000, proxyUrl } = {}
) {
  const start = Date.now();
  const to = clampTimeout(timeoutMs, 10000);
  const proxy = detectProxy(proxyUrl);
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

  if (!isPublicHost(parsed.hostname)) {
    return {
      ok: false,
      url: rawUrl,
      text: '',
      error: 'blocked private/loopback host',
      elapsedMs: Date.now() - start,
    };
  }

  const hostLower = parsed.hostname.toLowerCase();
  const jsHeavy = /(^|\.)(x\.com|twitter\.com|instagram\.com|facebook\.com|linkedin\.com|tiktok\.com|reddit\.com)$/.test(
    hostLower
  );

  let content = '';

  // 1) Jina Reader first for JS-heavy sites (zero key)
  if (jsHeavy) {
    try {
      const jinaUrl = `https://r.jina.ai/${rawUrl}`;
      const res = await fetchText(
        jinaUrl,
        { timeoutMs: to, headers: { Accept: 'text/plain' } },
        proxy
      );
      if (res.ok && res.text && res.text.trim()) {
        content = res.text.replace(/\r/g, '').replace(/[ \t]+/g, ' ').trim();
      }
    } catch {
      /* fall through to direct */
    }
  }

  // 2) Direct fetch fallback
  if (!content) {
    try {
      const res = await fetchText(
        rawUrl,
        { timeoutMs: to, headers: { Accept: 'text/html,*/*' } },
        proxy
      );
      if (res.ok && res.text) {
        content = stripHtml(res.text);
      }
    } catch {
      /* leave content empty */
    }
  }

  if (!content) {
    return {
      ok: false,
      url: rawUrl,
      text: '',
      error: 'empty or unreachable',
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
// Default export (convenience)
// ---------------------------------------------------------------------------

export default { learnTopic, fetchPublicUrl };
