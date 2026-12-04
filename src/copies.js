'use strict';
// When a publisher blocks Scriptless, look for the same article published elsewhere
// for free (many columns and wire stories are syndicated to other outlets).
// The search engine sees only the headline, asked for by the Scriptless server;
// it never sees the reader. Nothing is read until the reader picks a result.

const { parseHTML } = require('linkedom');
const { cleanUrl } = require('./clean-url');

const SEARCH_TIMEOUT_MS = 8_000;
const MAX_RESULTS = 5;

// Never suggest services whose purpose is getting around paywalls, or pages that are
// only search, social or aggregation noise.
const SKIP_HOSTS = [
  'archive.ph', 'archive.today', 'archive.is', 'archive.li', 'archive.md', 'archive.vn', 'archive.fo',
  '12ft.io', 'removepaywall.com', 'removepaywalls.com', 'smry.ai', 'paywallbuster.com', 'bypass-paywalls',
  'web.archive.org', 'archive.org',
  'duckduckgo.com', 'mojeek.com', 'google.com', 'bing.com',
  'twitter.com', 'x.com', 'facebook.com', 'reddit.com', 'linkedin.com', 'threads.net', 'bsky.app',
  'youtube.com', 'news.google.com', 'msn.com', 'flipboard.com', 'newsbreak.com', 'ground.news', 'muckrack.com',
];

const STOP = new Set(['the', 'and', 'for', 'with', 'that', 'this', 'from', 'how', 'what', 'why', 'who', 'are',
  'was', 'its', 'his', 'her', 'their', 'has', 'have', 'will', 'into', 'about', 'than', 'just', 'not', 'you', 'your']);

const baseHost = (h) => h.toLowerCase().replace(/^www\./, '');

function skipHost(host, originalHost) {
  const h = baseHost(host);
  const o = baseHost(originalHost);
  if (h === o || h.endsWith('.' + o)) return true;
  return SKIP_HOSTS.some((s) => (s.includes('.') ? h === s || h.endsWith('.' + s) : h.includes(s)));
}

/** A headline guessed from the address, e.g. /opinion/articles/2026-11-25/some-title-here. */
function headlineFromUrl(url) {
  const segs = new URL(url).pathname.split('/').filter(Boolean).map((s) => decodeURIComponent(s));
  // The longest hyphenated segment is almost always the slug.
  const slug = segs.filter((s) => /[a-z]-[a-z]/i.test(s)).sort((a, b) => b.length - a.length)[0] || '';
  return slug
    .replace(/\.(html?|php|aspx?)$/i, '')
    .replace(/-?[a-z]*\d{5,}[a-z0-9]*$/i, '') // trailing article ids
    .replace(/[-_]+/g, ' ')
    .trim();
}

function words(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter((w) => w.length > 2 && !STOP.has(w));
}

/** Share of the headline's meaningful words that also appear in the result. */
function overlap(headline, text) {
  const want = [...new Set(words(headline))];
  if (!want.length) return 0;
  const have = new Set(words(text));
  return want.filter((w) => have.has(w)).length / want.length;
}

function searchUrls(query) {
  const q = encodeURIComponent(query);
  return [
    { url: `https://html.duckduckgo.com/html/?q=${q}`, parse: parseDuckDuckGo },
    { url: `https://www.mojeek.com/search?q=${q}`, parse: parseMojeek },
  ];
}

function parseDuckDuckGo(html) {
  const doc = parseHTML(html).document;
  return [...doc.querySelectorAll('a.result__a')].map((a) => {
    let href = a.getAttribute('href') || '';
    // Results go through a redirect: //duckduckgo.com/l/?uddg=<real url>
    try {
      const u = new URL(href, 'https://duckduckgo.com');
      if (u.searchParams.get('uddg')) href = u.searchParams.get('uddg');
    } catch {
      return null;
    }
    return { url: href, title: a.textContent };
  }).filter(Boolean);
}

function parseMojeek(html) {
  const doc = parseHTML(html).document;
  return [...doc.querySelectorAll('ul.results-standard li a.title, .results li h2 a')].map((a) => ({
    url: a.getAttribute('href') || '',
    title: a.textContent,
  }));
}

/**
 * fetchPage(url, { timeoutMs }) -> { url, html }.
 * Returns up to MAX_RESULTS of { url, title, host } that look like the same article on
 * another site. Never throws: a failed search simply finds nothing.
 */
async function findCopies(fetchPage, originalUrl, { headline = null } = {}) {
  let original;
  try {
    original = new URL(originalUrl);
  } catch {
    return [];
  }
  const title = (headline || headlineFromUrl(original.href)).trim();
  if (words(title).length < 3) return [];

  for (const engine of searchUrls(title)) {
    let results;
    try {
      const r = await fetchPage(engine.url, { timeoutMs: SEARCH_TIMEOUT_MS });
      results = engine.parse(r.html);
    } catch {
      continue;
    }
    const seen = new Set();
    const out = [];
    for (const res of results) {
      let u;
      try {
        u = cleanUrl(res.url);
      } catch {
        continue;
      }
      if (u.protocol !== 'https:' && u.protocol !== 'http:') continue;
      if (skipHost(u.hostname, original.hostname)) continue;
      const t = String(res.title || '').replace(/\s+/g, ' ').trim();
      if (overlap(title, `${t} ${u.pathname}`) < 0.6) continue;
      if (seen.has(u.href)) continue;
      seen.add(u.href);
      out.push({ url: u.href, title: t || u.href, host: baseHost(u.hostname) });
      if (out.length >= MAX_RESULTS) break;
    }
    if (out.length) return out;
  }
  return [];
}

module.exports = { findCopies, headlineFromUrl, overlap, skipHost, parseDuckDuckGo, parseMojeek };
