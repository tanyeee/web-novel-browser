/**
 * Web Novel Browser — Cloudflare Worker Proxy (Plan A)
 *
 * Compatible with the Plan B local Python proxy API:
 *   GET /api/health
 *   GET /api/fetch?url=<encoded_url>&page=<optional_int>&refresh=<0|1>
 *
 * Environment / Secrets (set in Cloudflare Dashboard or `wrangler secret put`):
 *   PROXY_TOKEN    (Secret) Shared token required in X-Proxy-Token or Authorization: Bearer
 *   ALLOWED_ORIGIN (Var)    CORS origin (default: "*" — lock to your GitHub Pages origin after deploy)
 */

const VERSION = '1.0.0-worker';
const HTTPS_PREFIX = 'https:' + '//';

const ALLOWED_HOSTS = new Set([
  'kakuyomu.jp',
  'ncode.syosetu.com',
  'novel18.syosetu.com',
]);

const USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) ' +
  'AppleWebKit/537.36 (KHTML, like Gecko) ' +
  'Chrome/131.0.0.0 Safari/537.36';

const MAX_REDIRECTS = 5;
const MAX_RESPONSE_BYTES = 5 * 1024 * 1024; // 5 MB safety cap
const CACHE_TTL_SEC = 60;

// ---------------------------------------------------------------------------
// Security & HTTP Helpers
// ---------------------------------------------------------------------------

function timingSafeEqual(a, b) {
  const enc = new TextEncoder();
  const bufA = enc.encode(String(a || ''));
  const bufB = enc.encode(String(b || ''));
  const len = Math.max(bufA.length, bufB.length);
  let diff = bufA.length ^ bufB.length;
  for (let i = 0; i < len; i++) {
    diff |= (bufA[i] || 0) ^ (bufB[i] || 0);
  }
  return diff === 0;
}

function checkAuth(request, env) {
  const secret = (env && env.PROXY_TOKEN ? String(env.PROXY_TOKEN) : '').trim();
  if (!secret) return true;

  const hdr = (request.headers.get('X-Proxy-Token') || '').trim();
  if (hdr && timingSafeEqual(hdr, secret)) return true;

  const auth = (request.headers.get('Authorization') || '').trim();
  if (auth.toLowerCase().startsWith('bearer ')) {
    const bearer = auth.slice(7).trim();
    if (bearer && timingSafeEqual(bearer, secret)) return true;
  }
  return false;
}

function corsHeaders(request, env) {
  const configured = (env && env.ALLOWED_ORIGIN ? String(env.ALLOWED_ORIGIN) : '*').trim();
  const reqOrigin = request.headers.get('Origin');
  const headers = {
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, X-Proxy-Token, Authorization',
    'Access-Control-Max-Age': '86400',
  };
  if (configured === '*' && reqOrigin) {
    headers['Access-Control-Allow-Origin'] = reqOrigin;
    headers['Vary'] = 'Origin';
  } else {
    headers['Access-Control-Allow-Origin'] = configured || '*';
  }
  return headers;
}

function jsonResponse(request, env, status, payload) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      ...corsHeaders(request, env),
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    },
  });
}

function normalizeTargetUrl(rawUrl, page) {
  let s = String(rawUrl || '').trim();
  if (!s) throw new Error('URL が空です。');
  if (!/^https?:\/\//i.test(s)) {
    s = HTTPS_PREFIX + s;
  }
  let parsed;
  try {
    parsed = new URL(s);
  } catch {
    throw new Error('URL の形式が正しくありません。');
  }

  const host = parsed.hostname.toLowerCase();
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('http または https の URL のみ対応しています。');
  }
  if (!ALLOWED_HOSTS.has(host)) {
    throw new Error(`未対応のドメインです: ${host}（対応: ${[...ALLOWED_HOSTS].join(', ')}）`);
  }

  parsed.protocol = 'https:';
  parsed.hash = '';
  if (page && page > 1 && (host === 'ncode.syosetu.com' || host === 'novel18.syosetu.com')) {
    parsed.searchParams.set('p', String(page));
  }
  return parsed.toString();
}

async function fetchHtmlSafely(initialUrl, refresh) {
  let currentUrl = initialUrl;

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const parsed = new URL(currentUrl);
    const host = parsed.hostname.toLowerCase();
    if (!ALLOWED_HOSTS.has(host)) {
      throw new Error(`許可ドメイン外への遷移をブロックしました: ${host}`);
    }

    const headers = {
      'User-Agent': USER_AGENT,
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
      'Accept-Language': 'ja-JP,ja;q=0.9,en-US;q=0.8,en;q=0.7',
      'Upgrade-Insecure-Requests': '1',
      'Sec-Fetch-Dest': 'document',
      'Sec-Fetch-Mode': 'navigate',
      'Sec-Fetch-Site': 'same-origin',
      'Sec-Fetch-User': '?1',
      'sec-ch-ua': '"Google Chrome";v="131", "Chromium";v="131", "Not_A Brand";v="24"',
      'sec-ch-ua-mobile': '?0',
      'sec-ch-ua-platform': '"macOS"',
    };

    // Set natural same-origin Referer for episode pages
    if (host === 'kakuyomu.jp') {
      const m = parsed.pathname.match(/^\/works\/(\d+)\/episodes\/\d+/);
      headers['Referer'] = m ? `${HTTPS_PREFIX}${host}/works/${m[1]}` : `${HTTPS_PREFIX}${host}/`;
    } else if (host === 'ncode.syosetu.com' || host === 'novel18.syosetu.com') {
      const m = parsed.pathname.match(/^\/([a-zA-Z0-9]+)\/\d+/);
      headers['Referer'] = m ? `${HTTPS_PREFIX}${host}/${m[1]}/` : `${HTTPS_PREFIX}${host}/`;
    }

    if (host === 'novel18.syosetu.com') {
      headers['Cookie'] = 'over18=yes';
    }

    const resp = await fetch(currentUrl, {
      method: 'GET',
      headers,
      redirect: 'manual',
      cf: refresh ? { cacheTtl: 0 } : { cacheTtl: CACHE_TTL_SEC, cacheEverything: false },
    });

    if (resp.status >= 300 && resp.status < 400) {
      const loc = resp.headers.get('Location');
      if (!loc) throw new Error(`リダイレクト先が不明です（HTTP ${resp.status}）。`);
      const nextUrl = new URL(loc, currentUrl);
      if (nextUrl.protocol !== 'http:' && nextUrl.protocol !== 'https:') {
        throw new Error('許可されていないプロトコルへのリダイレクトです。');
      }
      if (!ALLOWED_HOSTS.has(nextUrl.hostname.toLowerCase())) {
        throw new Error(`リダイレクト先が許可ドメイン外です: ${nextUrl.hostname}`);
      }
      nextUrl.protocol = 'https:';
      currentUrl = nextUrl.toString();
      continue;
    }

    if (!resp.ok) {
      if (resp.status === 403 && (resp.headers.get('cf-mitigated') || resp.headers.get('server')?.toLowerCase().includes('cloudflare'))) {
        throw new Error('対象サイトのボット対策（HTTP 403）により Cloudflare Worker からの取得がブロックされました。自宅 Mac プロキシ（案 B）への切替をお試しください。');
      }
      throw new Error(`対象サイトから HTTP ${resp.status} エラーが返りました。`);
    }

    const contentLength = Number(resp.headers.get('Content-Length') || 0);
    if (contentLength > MAX_RESPONSE_BYTES) {
      throw new Error('レスポンスサイズが上限を超えました。');
    }

    const buf = await resp.arrayBuffer();
    if (buf.byteLength > MAX_RESPONSE_BYTES) {
      throw new Error('レスポンスサイズが上限を超えました。');
    }

    const htmlText = new TextDecoder('utf-8', { fatal: false }).decode(buf);
    return { finalUrl: currentUrl, htmlText };
  }

  throw new Error('リダイレクト回数が上限を超えました。');
}

// ---------------------------------------------------------------------------
// HTML Entity & Sanitization Utilities
// ---------------------------------------------------------------------------

function decodeEntities(str) {
  if (!str) return '';
  return str
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => {
      const code = parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : '';
    })
    .replace(/&#(\d+);/g, (_, dec) => {
      const code = parseInt(dec, 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : '';
    })
    .replace(/&nbsp;/g, ' ')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function escapeHtml(str) {
  return String(str || '').replace(/[&<>"']/g, c => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[c]));
}

function stripAllTags(htmlStr) {
  if (!htmlStr) return '';
  const cleaned = htmlStr
    .replace(/<(script|style|noscript)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, '');
  return decodeEntities(cleaned).replace(/\s+/g, ' ').trim();
}

const ALLOWED_INLINE_TAGS = new Set(['ruby', 'rb', 'rt', 'rp', 'em', 'br', 'span']);

function sanitizeInlineHtml(fragment) {
  if (!fragment) return '';
  // Remove script/style/noscript blocks completely
  const noScript = fragment.replace(/<(script|style|noscript)\b[^>]*>[\s\S]*?<\/\1>/gi, '');

  // Tokenize into tags and text
  let out = '';
  const tokenRe = /(<\/?([a-zA-Z0-9]+)(?:\s[^>]*)?\/?>)|([^<]+)/g;
  let m;
  while ((m = tokenRe.exec(noScript)) !== null) {
    if (m[3] !== undefined) {
      // Text node: decode then re-escape safely
      out += escapeHtml(decodeEntities(m[3]));
    } else if (m[1] && m[2]) {
      const rawTag = m[1];
      const tagName = m[2].toLowerCase();
      if (!ALLOWED_INLINE_TAGS.has(tagName)) continue;
      if (tagName === 'br') {
        out += '<br>';
      } else if (rawTag.startsWith('</')) {
        out += `</${tagName}>`;
      } else {
        out += `<${tagName}>`;
      }
    }
  }
  return out.trim();
}

function extractBalancedElement(htmlStr, startTagRegex) {
  const match = startTagRegex.exec(htmlStr);
  if (!match) return null;
  const openTagMatch = match[0].match(/^<([a-zA-Z0-9]+)/);
  if (!openTagMatch) return null;
  const tagName = openTagMatch[1].toLowerCase();
  const contentStart = match.index + match[0].length;

  const tagRe = new RegExp(`<(\\/?)${tagName}\\b[^>]*>`, 'gi');
  tagRe.lastIndex = contentStart;
  let depth = 1;
  let m;
  while ((m = tagRe.exec(htmlStr)) !== null) {
    if (m[1] === '/') {
      depth--;
      if (depth === 0) {
        return htmlStr.slice(contentStart, m.index);
      }
    } else if (!m[0].endsWith('/>')) {
      depth++;
    }
  }
  return null;
}

function extractParagraphsFromHtml(containerHtml) {
  if (!containerHtml) return { plain: [], safeHtml: [] };

  const pMatches = [...containerHtml.matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/gi)];
  const plain = [];
  const safeHtml = [];

  if (pMatches.length > 0) {
    for (const pm of pMatches) {
      const inner = pm[1];
      const safe = sanitizeInlineHtml(inner);
      const txt = decodeEntities(
        inner
          .replace(/<(script|style|noscript)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
          .replace(/<br\s*\/?>/gi, '\n')
          .replace(/<[^>]+>/g, '')
      ).replace(/[\r\n]+$/, '');

      const isBlank = !txt.trim() && (!safe || /^(?:<br>\s*)+$/i.test(safe));
      if (isBlank) {
        if (safeHtml.length > 0 && safeHtml[safeHtml.length - 1] !== '') {
          safeHtml.push('');
          plain.push('');
        }
        continue;
      }
      safeHtml.push(safe);
      plain.push(txt);
    }
  } else {
    const safeAll = sanitizeInlineHtml(containerHtml);
    for (const part of safeAll.split(/<br>/i)) {
      const line = part.trim();
      const txt = stripAllTags(line);
      safeHtml.push(line);
      plain.push(txt);
    }
  }

  while (safeHtml.length && safeHtml[0] === '') {
    safeHtml.shift();
    plain.shift();
  }
  while (safeHtml.length && safeHtml[safeHtml.length - 1] === '') {
    safeHtml.pop();
    plain.pop();
  }
  return { plain, safeHtml };
}

// ---------------------------------------------------------------------------
// Kakuyomu Parser
// ---------------------------------------------------------------------------

function stripTrailingDate(text) {
  const s = String(text || '')
    .replace(/\s*\d{4}年\d{1,2}月\d{1,2}日(?:\s*\d{1,2}:\d{2})?\s*$/, '')
    .replace(/\s*\d{4}\/\d{1,2}\/\d{1,2}(?:\s*\d{1,2}:\d{2})?\s*$/, '')
    .trim();
  return s || String(text || '').trim();
}

function parseKakuyomuWork(url, htmlText, workId) {
  const origin = HTTPS_PREFIX + 'kakuyomu.jp';
  const workUrl = `${origin}/works/${workId}`;
  let title = '';
  let author = '';
  let synopsis = '';
  const episodes = [];

  // 1) Primary: __NEXT_DATA__ Apollo State (handles tableOfContents, tableOfContentsV2, parameterized keys)
  const nextDataMatch = htmlText.match(/<script\b[^>]*id=["']__NEXT_DATA__["'][^>]*>([\s\S]*?)<\/script>/i);
  if (nextDataMatch && nextDataMatch[1]) {
    try {
      const data = JSON.parse(nextDataMatch[1]);
      const apollo = data?.props?.pageProps?.__APOLLO_STATE__ || {};
      const workObj = apollo[`Work:${workId}`];
      if (workObj && typeof workObj === 'object') {
        title = workObj.title || '';
        synopsis = workObj.introduction || workObj.catchphrase || '';
        const authorRef = workObj.author?.__ref;
        if (authorRef && apollo[authorRef]) {
          author = apollo[authorRef].activityName || apollo[authorRef].name || '';
        }

        let tocRefs = [];
        for (const [k, v] of Object.entries(workObj)) {
          if (k.startsWith('tableOfContents') && Array.isArray(v) && v.length > 0) {
            tocRefs = v;
            break;
          }
        }

        const seenEpIds = new Set();
        const collectFromTocObj = tocObj => {
          const chapRef = tocObj.chapter?.__ref;
          const chapterTitle = (chapRef && apollo[chapRef]?.title) || '';
          const epRefs = Array.isArray(tocObj.episodeUnions)
            ? tocObj.episodeUnions
            : (Array.isArray(tocObj.episodes) ? tocObj.episodes : []);
          for (const epRef of epRefs) {
            const epObj = epRef?.__ref ? apollo[epRef.__ref] : null;
            const epId = epObj?.id ? String(epObj.id) : '';
            if (epId && epObj?.title && !seenEpIds.has(epId)) {
              seenEpIds.add(epId);
              episodes.push({
                title: epObj.title,
                url: `${origin}/works/${workId}/episodes/${epId}`,
                chapter: chapterTitle,
                publishedAt: epObj.publishedAt || '',
              });
            }
          }
        };

        for (const tocRef of tocRefs) {
          const tocObj = tocRef?.__ref ? apollo[tocRef.__ref] : null;
          if (tocObj && typeof tocObj === 'object') collectFromTocObj(tocObj);
        }

        if (episodes.length === 0) {
          for (const [k, v] of Object.entries(apollo)) {
            if (k.startsWith('TableOfContentsChapter:') && v && typeof v === 'object') {
              collectFromTocObj(v);
            }
          }
        }

        if (episodes.length === 0) {
          const rawEps = Object.entries(apollo)
            .filter(([k, v]) => k.startsWith('Episode:') && v && v.id && v.title)
            .map(([, v]) => v)
            .sort((a, b) => String(a.publishedAt || '').localeCompare(String(b.publishedAt || '')));
          for (const epObj of rawEps) {
            const epId = String(epObj.id);
            if (!seenEpIds.has(epId)) {
              seenEpIds.add(epId);
              episodes.push({
                title: epObj.title,
                url: `${origin}/works/${workId}/episodes/${epId}`,
                chapter: '',
                publishedAt: epObj.publishedAt || '',
              });
            }
          }
        }
      }
    } catch {
      // Fall through to DOM fallback
    }
  }

  // 2) Fallback: HTML regex extraction (strip <time> so publish date is not mixed into title)
  if (!title) {
    const h1 = extractBalancedElement(htmlText, /<h1\b[^>]*>/i);
    title = stripAllTags(h1) || '無題';
  }
  if (!author) {
    const aMatch = htmlText.match(/<a\b[^>]*href=["']\/users\/[^"']+["'][^>]*>([\s\S]*?)<\/a>/i);
    if (aMatch) author = stripAllTags(aMatch[1]);
  }
  if (episodes.length === 0) {
    const seen = new Set();
    const epRe = new RegExp(
      `<a\\b[^>]*href=["'](\\/works\\/${workId}\\/episodes\\/\\d+)[^"']*["'][^>]*>([\\s\\S]*?)<\\/a>`,
      'gi'
    );
    let m;
    while ((m = epRe.exec(htmlText)) !== null) {
      const epUrl = `${origin}${m[1]}`;
      if (seen.has(epUrl)) continue;
      seen.add(epUrl);
      const withoutTime = m[2].replace(/<time\b[^>]*>[\s\S]*?<\/time>/gi, '');
      const epTitle = stripTrailingDate(stripAllTags(withoutTime)) || '無題';
      episodes.push({ title: epTitle, url: epUrl, chapter: '', publishedAt: '' });
    }
  }

  return {
    type: 'work',
    site: 'kakuyomu',
    workId: `kakuyomu:${workId}`,
    workUrl,
    title,
    author,
    synopsis,
    episodes,
    tocPage: 1,
    tocTotalPages: 1,
    nextTocPage: null,
  };
}

function parseKakuyomuEpisode(url, htmlText, workId) {
  const origin = HTTPS_PREFIX + 'kakuyomu.jp';
  const workUrl = `${origin}/works/${workId}`;

  const epTitleEl =
    extractBalancedElement(htmlText, /<[a-z0-9]+\b[^>]*class=["'][^"']*widget-episodeTitle[^"']*["'][^>]*>/i) ||
    extractBalancedElement(htmlText, /<h1\b[^>]*>/i);
  const epTitle = stripAllTags(epTitleEl) || '無題';

  const chapEl = extractBalancedElement(
    htmlText,
    /<[a-z0-9]+\b[^>]*class=["'][^"']*(?:chapterTitle|widget-episodeTitle-chapter)[^"']*["'][^>]*>/i
  );
  const chapterTitle = stripAllTags(chapEl);

  let workTitle = '';
  const wtEl = extractBalancedElement(htmlText, /<[a-z0-9]+\b[^>]*id=["']contentMain-header-workTitle["'][^>]*>/i);
  if (wtEl) workTitle = stripAllTags(wtEl);
  if (!workTitle) {
    const ogMatch = htmlText.match(/<meta\b[^>]*property=["']og:title["'][^>]*content=["']([^"']+)["']/i);
    if (ogMatch) workTitle = decodeEntities(ogMatch[1]).split(' - ')[0].trim();
  }

  let author = '';
  const authEl = extractBalancedElement(htmlText, /<[a-z0-9]+\b[^>]*id=["']contentMain-header-author["'][^>]*>/i);
  if (authEl) author = stripAllTags(authEl);

  const bodyEl = extractBalancedElement(
    htmlText,
    /<div\b[^>]*class=["'][^"']*widget-episodeBody[^"']*["'][^>]*>/i
  );
  const { plain: body, safeHtml: bodyHtml } = extractParagraphsFromHtml(bodyEl);

  let prevUrl = null;
  const prevBox = extractBalancedElement(htmlText, /<[a-z0-9]+\b[^>]*id=["']contentMain-previousEpisode["'][^>]*>/i);
  const prevHref = prevBox && prevBox.match(/href=["']([^"']+)["']/i);
  if (prevHref) prevUrl = new URL(prevHref[1], origin).toString();

  let nextUrl = null;
  const nextBox = extractBalancedElement(htmlText, /<[a-z0-9]+\b[^>]*id=["']contentMain-readNextEpisode["'][^>]*>/i);
  const nextHref = nextBox && nextBox.match(/href=["']([^"']+)["']/i);
  if (nextHref) nextUrl = new URL(nextHref[1], origin).toString();

  return {
    type: 'episode',
    site: 'kakuyomu',
    workId: `kakuyomu:${workId}`,
    workUrl,
    workTitle: workTitle || 'カクヨム作品',
    author,
    episodeUrl: url,
    episodeTitle: epTitle,
    chapterTitle,
    body,
    bodyHtml,
    preface: [],
    prefaceHtml: [],
    afterword: [],
    afterwordHtml: [],
    prevUrl,
    nextUrl,
    episodeNumber: null,
  };
}

function parseKakuyomu(url, htmlText) {
  const parsed = new URL(url);
  const epMatch = parsed.pathname.match(/^\/works\/(\d+)\/episodes\/(\d+)/);
  if (epMatch) return parseKakuyomuEpisode(url, htmlText, epMatch[1]);

  const workMatch = parsed.pathname.match(/^\/works\/(\d+)/);
  if (workMatch) return parseKakuyomuWork(url, htmlText, workMatch[1]);

  throw new Error('カクヨムの作品トップまたはエピソードの URL を指定してください。');
}

// ---------------------------------------------------------------------------
// Syosetu / Nocturne Parser
// ---------------------------------------------------------------------------

function parseSyosetuEpisode(url, htmlText, site, baseOrigin, ncode, epNum) {
  const workUrl = `${baseOrigin}/${ncode}/`;

  const epTitleEl =
    extractBalancedElement(htmlText, /<[a-z0-9]+\b[^>]*class=["'][^"']*p-novel__title[^"']*["'][^>]*>/i) ||
    extractBalancedElement(htmlText, /<[a-z0-9]+\b[^>]*class=["'][^"']*novel_subtitle[^"']*["'][^>]*>/i);
  const epTitle = stripAllTags(epTitleEl);

  let workTitle = '';
  const workLinkRe = new RegExp(`<a\\b[^>]*href=["']\\/${ncode}\\/["'][^>]*>([\\s\\S]*?)<\\/a>`, 'i');
  const workLinkMatch = htmlText.match(workLinkRe);
  if (workLinkMatch) workTitle = stripAllTags(workLinkMatch[1]);
  if (!workTitle) workTitle = epTitle || ncode;

  const authorEl =
    extractBalancedElement(htmlText, /<[a-z0-9]+\b[^>]*class=["'][^"']*p-novel__author[^"']*["'][^>]*>/i) ||
    extractBalancedElement(htmlText, /<[a-z0-9]+\b[^>]*class=["'][^"']*novel_writername[^"']*["'][^>]*>/i);
  const author = stripAllTags(authorEl).replace(/^作者[：:]\s*/, '');

  const chapEl = extractBalancedElement(
    htmlText,
    /<[a-z0-9]+\b[^>]*class=["'][^"']*(?:p-novel__chapter-title|chapter_title)[^"']*["'][^>]*>/i
  );
  const chapterTitle = stripAllTags(chapEl);

  const prefaceEl =
    extractBalancedElement(htmlText, /<div\b[^>]*class=["'][^"']*p-novel__text--preface[^"']*["'][^>]*>/i) ||
    extractBalancedElement(htmlText, /<div\b[^>]*id=["']novel_p["'][^>]*>/i);
  const afterwordEl =
    extractBalancedElement(htmlText, /<div\b[^>]*class=["'][^"']*p-novel__text--afterword[^"']*["'][^>]*>/i) ||
    extractBalancedElement(htmlText, /<div\b[^>]*id=["']novel_a["'][^>]*>/i);

  // Find main body (.p-novel__text without --preface / --afterword)
  let bodyEl = null;
  const textBlockRe = /<div\b[^>]*class=["']([^"']*p-novel__text[^"']*)["'][^>]*>/gi;
  let tm;
  while ((tm = textBlockRe.exec(htmlText)) !== null) {
    const cls = tm[1];
    if (!cls.includes('p-novel__text--preface') && !cls.includes('p-novel__text--afterword')) {
      bodyEl = extractBalancedElement(htmlText.slice(tm.index), /<div\b[^>]*>/i);
      break;
    }
  }
  if (!bodyEl) {
    bodyEl =
      extractBalancedElement(htmlText, /<div\b[^>]*class=["'][^"']*p-novel__body[^"']*["'][^>]*>/i) ||
      extractBalancedElement(htmlText, /<div\b[^>]*id=["']novel_honbun["'][^>]*>/i);
  }

  const preface = extractParagraphsFromHtml(prefaceEl);
  const body = extractParagraphsFromHtml(bodyEl);
  const afterword = extractParagraphsFromHtml(afterwordEl);

  let prevUrl = null;
  let nextUrl = null;
  const prevMatch = htmlText.match(/<a\b[^>]*class=["'][^"']*c-pager__item--prev[^"']*["'][^>]*href=["']([^"']+)["']/i) ||
    htmlText.match(/<a\b[^>]*href=["']([^"']+)["'][^>]*class=["'][^"']*c-pager__item--prev[^"']*["']/i);
  const nextMatch = htmlText.match(/<a\b[^>]*class=["'][^"']*c-pager__item--next[^"']*["'][^>]*href=["']([^"']+)["']/i) ||
    htmlText.match(/<a\b[^>]*href=["']([^"']+)["'][^>]*class=["'][^"']*c-pager__item--next[^"']*["']/i);
  if (prevMatch) prevUrl = new URL(decodeEntities(prevMatch[1]), baseOrigin).toString();
  if (nextMatch) nextUrl = new URL(decodeEntities(nextMatch[1]), baseOrigin).toString();

  if (!prevUrl || !nextUrl) {
    const bnEl = extractBalancedElement(htmlText, /<div\b[^>]*class=["'][^"']*novel_bn[^"']*["'][^>]*>/i);
    if (bnEl) {
      for (const am of bnEl.matchAll(/<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)) {
        const txt = stripAllTags(am[2]);
        if (txt.includes('前へ') && !prevUrl) prevUrl = new URL(decodeEntities(am[1]), baseOrigin).toString();
        if (txt.includes('次へ') && !nextUrl) nextUrl = new URL(decodeEntities(am[1]), baseOrigin).toString();
      }
    }
  }

  return {
    type: 'episode',
    site,
    workId: `${site}:${ncode}`,
    workUrl,
    workTitle,
    author,
    episodeUrl: url,
    episodeTitle: epTitle || workTitle,
    chapterTitle,
    body: body.plain,
    bodyHtml: body.safeHtml,
    preface: preface.plain,
    prefaceHtml: preface.safeHtml,
    afterword: afterword.plain,
    afterwordHtml: afterword.safeHtml,
    prevUrl,
    nextUrl,
    episodeNumber: epNum,
  };
}

function parseSyosetuWork(url, htmlText, site, baseOrigin, ncode) {
  const workUrl = `${baseOrigin}/${ncode}/`;

  const titleEl =
    extractBalancedElement(htmlText, /<[a-z0-9]+\b[^>]*class=["'][^"']*p-novel__title[^"']*["'][^>]*>/i) ||
    extractBalancedElement(htmlText, /<[a-z0-9]+\b[^>]*class=["'][^"']*novel_title[^"']*["'][^>]*>/i);
  const title = stripAllTags(titleEl) || ncode;

  const authorEl =
    extractBalancedElement(htmlText, /<[a-z0-9]+\b[^>]*class=["'][^"']*p-novel__author[^"']*["'][^>]*>/i) ||
    extractBalancedElement(htmlText, /<[a-z0-9]+\b[^>]*class=["'][^"']*novel_writername[^"']*["'][^>]*>/i);
  const author = stripAllTags(authorEl).replace(/^作者[：:]\s*/, '');

  const synEl =
    extractBalancedElement(htmlText, /<div\b[^>]*id=["']novel_ex["'][^>]*>/i) ||
    extractBalancedElement(htmlText, /<div\b[^>]*class=["'][^"']*p-novel__summary[^"']*["'][^>]*>/i);
  const synopsis = stripAllTags(synEl);

  const episodes = [];
  let currentChapter = '';

  const eplistHtml = extractBalancedElement(htmlText, /<div\b[^>]*class=["'][^"']*p-eplist["'][^>]*>/i);
  if (eplistHtml) {
    const tokenRe = /<div\b[^>]*class=["']([^"']*(?:p-eplist__chapter-title|p-eplist__sublist)[^"']*)["'][^>]*>/gi;
    let m;
    while ((m = tokenRe.exec(eplistHtml)) !== null) {
      const cls = m[1];
      const block = extractBalancedElement(eplistHtml.slice(m.index), /<div\b[^>]*>/i) || '';
      if (cls.includes('p-eplist__chapter-title')) {
        currentChapter = stripAllTags(block);
      } else {
        const aMatch = block.match(/<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/i);
        if (!aMatch) continue;
        const pubEl = extractBalancedElement(block, /<div\b[^>]*class=["'][^"']*p-eplist__update[^"']*["'][^>]*>/i);
        episodes.push({
          title: stripAllTags(aMatch[2]) || '無題',
          url: new URL(decodeEntities(aMatch[1]), baseOrigin).toString(),
          chapter: currentChapter,
          publishedAt: stripAllTags(pubEl),
        });
      }
    }
  } else {
    const indexBoxHtml = extractBalancedElement(htmlText, /<div\b[^>]*class=["'][^"']*index_box["'][^>]*>/i);
    if (indexBoxHtml) {
      const tokenRe = /<(?:div|dl)\b[^>]*class=["']([^"']*(?:chapter_title|novel_sublist2)[^"']*)["'][^>]*>/gi;
      let m;
      while ((m = tokenRe.exec(indexBoxHtml)) !== null) {
        const cls = m[1];
        const block = extractBalancedElement(indexBoxHtml.slice(m.index), /<(?:div|dl)\b[^>]*>/i) || '';
        if (cls.includes('chapter_title')) {
          currentChapter = stripAllTags(block);
        } else {
          const aMatch = block.match(/<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/i);
          if (!aMatch) continue;
          episodes.push({
            title: stripAllTags(aMatch[2]) || '無題',
            url: new URL(decodeEntities(aMatch[1]), baseOrigin).toString(),
            chapter: currentChapter,
            publishedAt: '',
          });
        }
      }
    }
  }

  const parsed = new URL(url);
  const tocPage = Math.max(1, parseInt(parsed.searchParams.get('p') || '1', 10) || 1);
  let tocTotalPages = tocPage;
  let nextTocPage = null;

  const nextMatch = htmlText.match(/<a\b[^>]*class=["'][^"']*c-pager__item--next[^"']*["'][^>]*href=["']([^"']+)["']/i) ||
    htmlText.match(/<a\b[^>]*href=["']([^"']+)["'][^>]*class=["'][^"']*c-pager__item--next[^"']*["']/i);
  if (nextMatch) {
    const pm = nextMatch[1].match(/[?&]p=(\d+)/);
    if (pm) {
      nextTocPage = parseInt(pm[1], 10);
      tocTotalPages = Math.max(tocTotalPages, nextTocPage);
    }
  }

  const lastMatch = htmlText.match(/<a\b[^>]*class=["'][^"']*c-pager__item--last[^"']*["'][^>]*href=["']([^"']+)["']/i) ||
    htmlText.match(/<a\b[^>]*href=["']([^"']+)["'][^>]*class=["'][^"']*c-pager__item--last[^"']*["']/i);
  if (lastMatch) {
    const lm = lastMatch[1].match(/[?&]p=(\d+)/);
    if (lm) tocTotalPages = Math.max(tocTotalPages, parseInt(lm[1], 10));
  }

  return {
    type: 'work',
    site,
    workId: `${site}:${ncode}`,
    workUrl,
    title,
    author,
    synopsis,
    episodes,
    tocPage,
    tocTotalPages,
    nextTocPage,
  };
}

function parseSyosetu(url, htmlText) {
  const parsed = new URL(url);
  const host = parsed.hostname.toLowerCase();
  const site = host === 'novel18.syosetu.com' ? 'nocturne' : 'syosetu';
  const baseOrigin = HTTPS_PREFIX + host;

  const titleMatch = htmlText.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  if (
    /class=["'][^"']*p-age-check[^"']*["']|id=["']age_check["']/i.test(htmlText) ||
    (titleMatch && titleMatch[1].includes('年齢確認'))
  ) {
    throw new Error('年齢確認ページが返されました（Cookie: over18=yes の付与を確認してください）。');
  }

  const epMatch = parsed.pathname.match(/^\/([a-zA-Z0-9]+)\/(\d+)\/?$/);
  if (epMatch) {
    return parseSyosetuEpisode(url, htmlText, site, baseOrigin, epMatch[1].toLowerCase(), parseInt(epMatch[2], 10));
  }

  const workMatch = parsed.pathname.match(/^\/([a-zA-Z0-9]+)\/?$/);
  if (workMatch) {
    const ncode = workMatch[1].toLowerCase();
    const hasEplist = /class=["'][^"']*(?:p-eplist|index_box)[^"']*["']/i.test(htmlText);
    const hasBody = /class=["'][^"']*(?:p-novel__body|p-novel__text)[^"']*["']|id=["']novel_honbun["']/i.test(htmlText);
    if (hasBody && !hasEplist) {
      return parseSyosetuEpisode(url, htmlText, site, baseOrigin, ncode, 1);
    }
    return parseSyosetuWork(url, htmlText, site, baseOrigin, ncode);
  }

  throw new Error('なろう／ノクターンの作品トップまたはエピソードの URL を指定してください。');
}

// ---------------------------------------------------------------------------
// Worker Fetch Entrypoint
// ---------------------------------------------------------------------------

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders(request, env) });
    }
    if (request.method !== 'GET') {
      return jsonResponse(request, env, 405, { ok: false, error: 'Method not allowed' });
    }

    const reqUrl = new URL(request.url);
    const path = reqUrl.pathname.replace(/\/+$/, '') || '/';

    if (path === '/') {
      return jsonResponse(request, env, 200, {
        ok: true,
        service: 'web-novel-browser-worker',
        version: VERSION,
      });
    }

    if (!checkAuth(request, env)) {
      return jsonResponse(request, env, 401, {
        ok: false,
        error: '認証トークンが一致しません。設定画面のトークンを確認してください。',
      });
    }

    if (path === '/api/health') {
      return jsonResponse(request, env, 200, {
        ok: true,
        version: VERSION,
        sites: [...ALLOWED_HOSTS].sort(),
        authRequired: Boolean(env && env.PROXY_TOKEN && String(env.PROXY_TOKEN).trim()),
      });
    }

    if (path === '/api/fetch') {
      const rawUrl = reqUrl.searchParams.get('url') || '';
      const pageParam = reqUrl.searchParams.get('page');
      const refresh = ['1', 'true', 'yes'].includes(reqUrl.searchParams.get('refresh') || '');
      let page = null;
      if (pageParam) {
        const parsedPage = parseInt(pageParam, 10);
        if (!Number.isFinite(parsedPage) || parsedPage < 1) {
          return jsonResponse(request, env, 400, { ok: false, error: 'page パラメータは正の整数で指定してください。' });
        }
        page = parsedPage;
      }

      try {
        const targetUrl = normalizeTargetUrl(rawUrl, page);
        const { finalUrl, htmlText } = await fetchHtmlSafely(targetUrl, refresh);
        const host = new URL(finalUrl).hostname.toLowerCase();

        let data;
        if (host === 'kakuyomu.jp') {
          data = parseKakuyomu(finalUrl, htmlText);
        } else if (host === 'ncode.syosetu.com' || host === 'novel18.syosetu.com') {
          data = parseSyosetu(finalUrl, htmlText);
        } else {
          return jsonResponse(request, env, 400, { ok: false, error: `未対応のドメインです: ${host}` });
        }

        return jsonResponse(request, env, 200, { ok: true, data });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const isClientErr = msg.includes('URL') || msg.includes('未対応') || msg.includes('指定してください');
        return jsonResponse(request, env, isClientErr ? 400 : 502, { ok: false, error: msg });
      }
    }

    return jsonResponse(request, env, 404, { ok: false, error: 'Not found' });
  },
};
