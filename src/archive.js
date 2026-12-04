'use strict';
// Fallback for sites that refuse to talk to Scriptless's servers (common with large
// publishers that block data-center or Cloudflare addresses). When the site says no,
// read the Internet Archive's most recent copy instead. The Archive sees the address
// being read, but, like the original site, never the reader.

const { FetchError } = require('./target');
const { cleanUrl } = require('./clean-url');
const { botWall } = require('./walls');

// Responses that mean "not you" rather than "no such page".
const BLOCKED = new Set([401, 403, 429, 451, 503]);
// The Archive is often slow; give it longer than a normal site.
const ARCHIVE_TIMEOUT_MS = 25_000;

function stamp(now = new Date()) {
  return now.toISOString().replace(/\D/g, '').slice(0, 14);
}

function archiveUrl(url, ts = stamp()) {
  // id_ asks for the page exactly as captured, without the Archive's toolbar.
  return `https://web.archive.org/web/${ts}id_/${url}`;
}

function lookupUrl(url) {
  return `https://archive.org/wayback/available?url=${encodeURIComponent(url)}`;
}

// The CDX index knows about captures the availability API often misses.
function cdxUrl(url) {
  return `https://web.archive.org/cdx/search/cdx?url=${encodeURIComponent(url)}&output=json&fl=timestamp&filter=statuscode:200&limit=-1`;
}

// Save Page Now: asks the Archive to capture the page, so a later read can use it.
function saveUrl(url) {
  return `https://web.archive.org/save/${url}`;
}

function snapshotDate(finalUrl) {
  const m = /web\.archive\.org\/web\/(\d{4})(\d{2})(\d{2})/.exec(finalUrl);
  return m ? `${m[1]}-${m[2]}-${m[3]}` : null;
}

function reason(e) {
  if (e instanceof FetchError) return e.upstreamStatus ? `error ${e.upstreamStatus}` : e.message.replace(/\.$/, '').toLowerCase();
  return 'unreachable';
}

/**
 * fetchPage(url, { json, timeoutMs }) -> { url, html }.
 * Returns { url, html, archived } where archived is the snapshot date (YYYY-MM-DD)
 * when the Archive copy was used, otherwise null.
 */
async function fetchWithFallback(fetchPage, input, now = new Date(), { background = (p) => p.catch(() => {}) } = {}) {
  let why;
  try {
    const r = await fetchPage(input);
    // Some sites (Bloomberg, for one) answer "200 OK" with a robot check instead of the article.
    if (!botWall(r.url, r.html)) return { ...r, archived: null };
    why = 'answered Scriptless with a robot check instead of the article';
  } catch (e) {
    if (!(e instanceof FetchError) || !BLOCKED.has(e.upstreamStatus)) throw e;
    why = `refused to let Scriptless read this page (error ${e.upstreamStatus})`;
  }
  const original = cleanUrl(input).href;
  const host = new URL(original).hostname.replace(/^www\./, '');
  const refused = `${host} ${why}`;
  const fail = (msg) => Object.assign(new FetchError(msg, 502), { original });

  // 1. Ask the Archive which snapshot is newest. If the lookup itself fails,
  //    fall through and ask for the snapshot closest to now directly.
  let ts = null;
  let lookedUp = false;
  try {
    const r = await fetchPage(lookupUrl(original), { json: true, timeoutMs: ARCHIVE_TIMEOUT_MS });
    const closest = JSON.parse(r.html)?.archived_snapshots?.closest;
    lookedUp = true;
    if (closest && closest.available && /^\d{14}$/.test(closest.timestamp)) ts = closest.timestamp;
  } catch {
    lookedUp = false;
  }
  if (!ts) {
    // The availability API regularly answers "nothing" for pages the Archive does have.
    try {
      const r = await fetchPage(cdxUrl(original), { json: true, timeoutMs: ARCHIVE_TIMEOUT_MS });
      const rows = JSON.parse(r.html || '[]');
      const last = Array.isArray(rows) && rows.length > 1 ? rows[rows.length - 1] : null;
      lookedUp = true;
      if (last && /^\d{14}$/.test(last[0])) ts = last[0];
    } catch {
      // Keep whatever the availability API told us.
    }
  }
  if (lookedUp && !ts) {
    // Ask the Archive to capture it now, without making the reader wait for that.
    // The Archive learns the address (it already did from the lookup), never the reader.
    background(fetchPage(saveUrl(original), { timeoutMs: ARCHIVE_TIMEOUT_MS }));
    throw fail(`${refused}, and the Internet Archive has no copy of it yet. Scriptless has asked the Archive to save one, so try again in a few minutes. If ${host} blocks the Archive too, this page cannot be read here.`);
  }

  // 2. Read that snapshot (or the one closest to now, if the lookup failed).
  let r;
  try {
    r = await fetchPage(archiveUrl(original, ts || stamp(now)), { timeoutMs: ARCHIVE_TIMEOUT_MS });
  } catch (archiveErr) {
    throw fail(`${refused}, and the Internet Archive copy could not be loaded either (${reason(archiveErr)}). Some publishers block reader services like this one.`);
  }
  // The Archive's crawler gets the same robot check sometimes; that copy is no use either.
  if (botWall(r.url, r.html)) {
    throw fail(`${refused}, and the Internet Archive only saved that same robot check. Some publishers block reader services like this one.`);
  }
  return { url: original, html: r.html, archived: snapshotDate(r.url) || 'an unknown date' };
}

module.exports = { fetchWithFallback, archiveUrl, lookupUrl, cdxUrl, saveUrl, snapshotDate, BLOCKED };
