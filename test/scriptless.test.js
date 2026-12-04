'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { isPublicAddress, validateTarget, safeFetch } = require('../src/net');
const { cleanUrl } = require('../src/clean-url');
const { extract } = require('../src/extract');
const { createServer } = require('../src/server');

function listen(server) {
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port)));
}

test('public address check', () => {
  for (const a of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '192.168.1.1', '169.254.169.254', '0.0.0.0',
    '100.64.0.1', '::1', '::', 'fc00::1', 'fe80::1', '::ffff:127.0.0.1', '64:ff9b::a00:1', '2002:7f00:1::', '224.0.0.1', '255.255.255.255']) {
    assert.equal(isPublicAddress(a), false, a);
  }
  for (const a of ['93.184.215.14', '1.1.1.1', '2606:4700:4700::1111']) assert.equal(isPublicAddress(a), true, a);
  assert.equal(isPublicAddress('not-an-ip'), false);
});

test('target validation rejects internal and odd targets', () => {
  const bad = ['http://127.0.0.1/', 'http://2130706433/', 'http://0x7f.1/', 'http://[::1]/', 'http://[::ffff:7f00:1]/',
    'http://169.254.169.254/latest/meta-data', 'http://localhost/', 'http://foo.localhost/', 'http://printer.local/',
    'file:///etc/passwd', 'ftp://example.com/', 'gopher://example.com/', 'http://example.com:22/', 'javascript:alert(1)', 'nonsense'];
  for (const u of bad) assert.throws(() => validateTarget(u), u);
  assert.equal(validateTarget('https://example.com/a').href, 'https://example.com/a');
});

test('safeFetch refuses loopback even via a hostname that resolves there', async () => {
  await assert.rejects(safeFetch('http://localhost/'), /not allowed/);
  await assert.rejects(safeFetch('http://127.0.0.1/'), /not allowed/);
});

test('tracking parameters are stripped', () => {
  const u = cleanUrl('https://user:pw@news.example/a?id=7&utm_source=x&utm_medium=y&fbclid=abc&gclid=1&ref_src=t&_hsenc=q&page=2#xtor=RSS');
  assert.equal(u.href, 'https://news.example/a?id=7&page=2');
});

test('extraction drops scripts, frames, images, handlers and unsafe links', () => {
  const html = `<html><head><title>T</title><script>alert(1)</script><link rel=stylesheet href=//evil/x.css></head><body>
    <nav>menu</nav><article><h1>Hello world</h1>
    <p onclick="steal()">${'Real article text. '.repeat(30)}<a href="javascript:alert(1)">bad</a> <a href="/next?utm_source=z&x=1">next</a></p>
    <img src="https://tracker.example/pixel.gif" alt="A chart"><img src="https://t.example/1x1.gif">
    <iframe src="https://ads.example"></iframe><style>body{background:url(//evil)}</style>
    <p style="background:url(//evil)">${'More words here for the extractor. '.repeat(20)}</p>
    <svg><a href="https://x"><text>svg</text></a></svg><form action="https://phish"><input name=p></form>
    </article></body></html>`;
  const a = extract(html, 'https://site.example/story');
  const c = a.content;
  for (const bad of ['<script', 'alert', 'onclick', '<iframe', '<img', 'src=', 'style', 'tracker.example', 'javascript:', '<svg', '<form', '<input', 'phish']) {
    assert.ok(!c.toLowerCase().includes(bad), `content contains ${bad}`);
  }
  assert.ok(c.includes('[Image: A chart]'));
  assert.ok(c.includes('href="/read?url=https%3A%2F%2Fsite.example%2Fnext%3Fx%3D1"'), c);
  assert.ok(c.includes('Real article text.'));
});

test('end to end: privacy headers, no cookies, nothing forwarded to the target', async () => {
  let seen;
  const target = http.createServer((req, res) => {
    seen = req.headers;
    if (req.url === '/hop') { res.writeHead(302, { Location: '/article?utm_campaign=x' }); return res.end(); }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Set-Cookie': 'track=1' });
    res.end(`<html><head><title>Story</title></head><body><article><h1>Story</h1><p>${'Words worth reading. '.repeat(40)}</p></article></body></html>`);
  });
  const tport = await listen(target);
  const app = createServer({ fetchOpts: { allowPrivate: true, allowedPorts: new Set(['', '80', '443', String(tport)]) } });
  const aport = await listen(app);
  try {
    const res = await fetch(`http://127.0.0.1:${aport}/read`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: 'mine=secret', Referer: 'https://me.example/' },
      body: new URLSearchParams({ url: `http://127.0.0.1:${tport}/hop` }),
    });
    const body = await res.text();
    assert.equal(res.status, 200, body);
    assert.ok(body.includes('Words worth reading.'));
    assert.ok(!/<script/i.test(body));
    assert.equal(res.headers.get('set-cookie'), null);
    assert.match(res.headers.get('content-security-policy'), /default-src 'none'/);
    assert.match(res.headers.get('content-security-policy'), /script-src 'none'/);
    assert.equal(res.headers.get('referrer-policy'), 'no-referrer');
    assert.equal(res.headers.get('cache-control'), 'no-store');
    // Target saw neither the user's cookie, referrer, nor any forwarding header.
    for (const h of ['cookie', 'referer', 'x-forwarded-for', 'forwarded', 'x-real-ip']) assert.equal(seen[h], undefined, h);
    assert.match(seen['user-agent'], /Firefox/);
    // Redirect target had its tracking param removed before fetch.
    assert.ok(body.includes(`127.0.0.1:${tport}/article<`) || body.includes(`/article"`), 'final url shown without utm');
    assert.ok(!body.includes('utm_campaign'));

    // Non-HTML is refused.
    const bad = await fetch(`http://127.0.0.1:${aport}/read?url=` + encodeURIComponent('file:///etc/passwd'));
    assert.equal(bad.status, 400);
  } finally {
    app.close();
    target.close();
  }
});

test('production defaults block a redirect to an internal address', async () => {
  // Public-looking first hop is impossible offline, so check the redirect validator directly.
  assert.throws(() => validateTarget(new URL('http://169.254.169.254/', 'https://example.com/').href), /not allowed/);
});

test('connect-time DNS check rejects names that resolve to internal addresses', async () => {
  const { makeLookup, DEFAULTS } = require('../src/net');
  const err = await new Promise((r) => makeLookup(DEFAULTS)('localhost', {}, (e) => r(e)));
  assert.match(String(err && err.message), /not allowed/);
});

test('static Pages build points forms at the Worker and ships no scripts', () => {
  const { execFileSync } = require('node:child_process');
  const fs = require('node:fs');
  const path = require('node:path');
  execFileSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'build-site.js')], {
    env: { ...process.env, SCRIPTLESS_WORKER_URL: 'https://reader.example.workers.dev' },
  });
  const site = path.join(__dirname, '..', '_site');
  for (const f of ['index.html', 'about.html']) {
    const html = fs.readFileSync(path.join(site, f), 'utf8');
    assert.ok(!/<script/i.test(html), f);
    assert.match(html, /form-action https:\/\/reader\.example\.workers\.dev/);
    assert.match(html, /http-equiv="Content-Security-Policy"/);
  }
  assert.match(fs.readFileSync(path.join(site, 'index.html'), 'utf8'), /action="https:\/\/reader\.example\.workers\.dev\/read"/);
  assert.throws(() => execFileSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'build-site.js')], {
    env: { ...process.env, SCRIPTLESS_WORKER_URL: 'http://insecure.example' }, stdio: 'pipe',
  }));
});

test('blocked sites fall back to the Internet Archive copy', async () => {
  const { fetchWithFallback, archiveUrl, lookupUrl } = require('../src/archive');
  const { FetchError } = require('../src/target');
  const now = new Date('2026-11-25T07:30:00Z');
  const snap = 'https://web.archive.org/web/20261117083000id_/https://news.example/story';
  const blockedSite = (u) => { if (/^https:\/\/(www\.)?news\.example\//.test(u)) throw new FetchError('blocked', 502, 403); };

  // Lookup finds a snapshot, which is then read.
  let asked = [];
  let r = await fetchWithFallback(async (u, o = {}) => {
    asked.push([u, !!o.json]);
    blockedSite(u);
    if (u === lookupUrl('https://news.example/story')) {
      return { url: u, html: JSON.stringify({ archived_snapshots: { closest: { available: true, timestamp: '20261117083000' } } }) };
    }
    return { url: u, html: '<p>archived</p>' };
  }, 'https://news.example/story?utm_source=x', now);
  assert.equal(r.archived, '2026-11-17');
  assert.equal(r.url, 'https://news.example/story');
  assert.equal(r.html, '<p>archived</p>');
  assert.deepEqual(asked, [
    ['https://news.example/story?utm_source=x', false],
    [lookupUrl('https://news.example/story'), true],
    [snap, false],
  ]);

  // Lookup itself fails: try the snapshot closest to now directly.
  asked = [];
  r = await fetchWithFallback(async (u) => {
    asked.push(u);
    blockedSite(u);
    if (u.startsWith('https://archive.org/')) throw new FetchError('slow', 504);
    return { url: snap, html: '<p>archived</p>' };
  }, 'https://news.example/story', now);
  assert.equal(asked[3], archiveUrl('https://news.example/story', '20261125073000'));
  assert.equal(r.archived, '2026-11-17');

  // Archive has no copy.
  await assert.rejects(fetchWithFallback(async (u) => {
    blockedSite(u);
    return { url: u, html: '{"archived_snapshots":{}}' };
  }, 'https://www.news.example/x'), /news\.example refused .*no copy of it yet/);

  // Archive copy exists but cannot be loaded: say why.
  await assert.rejects(fetchWithFallback(async (u) => {
    blockedSite(u);
    if (u.startsWith('https://archive.org/')) return { url: u, html: '{"archived_snapshots":{"closest":{"available":true,"timestamp":"20261117083000"}}}' };
    throw new FetchError('x', 502, 403);
  }, 'https://news.example/story'), /Internet Archive copy could not be loaded either \(error 403\)/);

  // A page that simply does not exist is not retried through the Archive.
  await assert.rejects(fetchWithFallback(async () => { throw new FetchError('missing', 502, 404); }, 'https://news.example/x'), /missing/);
});

test('archived pages say so', () => {
  const render = require('../src/render');
  const html = render.article({ title: 'T', content: '<p>x</p>', textLength: 500 }, 'https://news.example/a', { archived: '2026-11-17' });
  assert.match(html, /Internet Archive's copy from 2026-11-17/);
  assert.doesNotMatch(render.article({ title: 'T', content: '<p>x</p>', textLength: 500 }, 'https://news.example/a'), /Internet Archive/);
});

test('robot-check pages are recognised', () => {
  const { botWall } = require('../src/walls');
  assert.ok(botWall('https://www.bloomberg.com/tosv2.html?vid=&uuid=x&url=L29waW5pb24=', '<html></html>'));
  assert.ok(botWall('https://x.example/a', '<html><head><title>Are you a robot?</title></head><body>Please click</body></html>'));
  assert.ok(botWall('https://x.example/a', '<html><head><title>Just a moment...</title></head></html>'));
  assert.ok(botWall('https://x.example/a', '<div id="px-captcha"></div>'));
  assert.equal(botWall('https://x.example/a', '<html><head><title>Why robots are coming for your job</title></head><body>text</body></html>'), null);
});

test('a 200 robot check falls back to the Archive, and a captured robot check is an error', async () => {
  const { fetchWithFallback, lookupUrl } = require('../src/archive');
  const wall = '<html><head><title>Are you a robot?</title></head><body>We\'ve detected unusual activity</body></html>';
  const lookup = { url: '', html: '{"archived_snapshots":{"closest":{"available":true,"timestamp":"20261125120000"}}}' };
  const page = 'https://www.bloomberg.com/opinion/articles/x';
  const site = (u) => (u === page ? { url: 'https://www.bloomberg.com/tosv2.html?vid=&url=x', html: wall } : null);

  const r = await fetchWithFallback(async (u) => site(u) || (u === lookupUrl(page) ? lookup
    : { url: `https://web.archive.org/web/20261125120000id_/${page}`, html: '<p>archived</p>' }), page);
  assert.equal(r.archived, '2026-11-25');
  assert.equal(r.html, '<p>archived</p>');

  await assert.rejects(fetchWithFallback(async (u) => site(u) || (u === lookupUrl(page) ? lookup
    : { url: `https://web.archive.org/web/20261125120000id_/${page}`, html: wall }), page),
  /bloomberg\.com answered Scriptless with a robot check .*Internet Archive only saved that same robot check/);
});

test('subscriber-only articles say so, and free JSON-LD articleBody fills in JS-rendered pages', () => {
  const render = require('../src/render');
  const ld = (o) => `<script type="application/ld+json">${JSON.stringify(o).replace(/</g, "\\u003c")}</script>`;
  const body = 'Full paragraph of the real story that only lives in structured data. '.repeat(12);

  const paid = extract(`<html><head><title>P</title>${ld({ '@type': 'NewsArticle', isAccessibleForFree: 'False', articleBody: body })}</head><body><p>Teaser.</p></body></html>`, 'https://news.example/p');
  assert.equal(paid.paywalled, true);
  assert.ok(!paid.content.includes('only lives in structured data'), 'paywalled articleBody must not be used');
  assert.match(render.article(paid, 'https://news.example/p'), /subscriber-only article/);

  const js = extract(`<html><head><title>J</title>${ld({ '@graph': [{ '@type': 'NewsArticle', articleBody: body + '<script>x()</script>' }] })}</head><body><div id="root"></div></body></html>`, 'https://news.example/j');
  assert.equal(js.paywalled, false);
  assert.ok(js.content.includes('only lives in structured data'));
  assert.ok(!/<script|x\(\)/.test(js.content));
  assert.doesNotMatch(render.article(js, 'https://news.example/j'), /subscriber-only/);
});

test('when the availability API has nothing, the CDX index is asked, then the Archive is asked to save it', async () => {
  const { fetchWithFallback, lookupUrl, cdxUrl, saveUrl } = require('../src/archive');
  const { FetchError } = require('../src/target');
  const render = require('../src/render');
  const page = 'https://www.bloomberg.com/opinion/articles/x';
  const empty = '{"url":"x","archived_snapshots":{}}';

  // CDX knows a capture the availability API missed.
  let r = await fetchWithFallback(async (u) => {
    if (u === page) throw new FetchError('no', 502, 403);
    if (u === lookupUrl(page)) return { url: u, html: empty };
    if (u === cdxUrl(page)) return { url: u, html: '[["timestamp"],["20261120010101"],["20261126020202"]]' };
    return { url: `https://web.archive.org/web/20261126020202id_/${page}`, html: '<p>archived</p>' };
  }, page);
  assert.equal(r.archived, '2026-11-26');

  // Neither knows one: ask Save Page Now in the background, and say so.
  const asked = [];
  const bg = [];
  const err = await fetchWithFallback(async (u) => {
    asked.push(u);
    if (u === page) throw new FetchError('no', 502, 403);
    if (u === cdxUrl(page)) return { url: u, html: '[]' };
    return { url: u, html: empty };
  }, page, new Date(), { background: (p) => bg.push(p) }).catch((e) => e);
  assert.match(err.message, /no copy of it yet\. Scriptless has asked the Archive to save one/);
  assert.equal(err.original, page);
  assert.equal(bg.length, 1);
  assert.ok(asked.includes(saveUrl(page)));
  assert.match(render.error(err.message, { original: err.original }), /Original: <a href="https:\/\/www\.bloomberg\.com\/opinion\/articles\/x"/);
});

test('blocked articles: search for free copies elsewhere, skipping the blocker and paywall bypassers', async () => {
  const { findCopies, headlineFromUrl } = require('../src/copies');
  const render = require('../src/render');
  const page = 'https://www.bloomberg.com/opinion/articles/2026-11-25/elissa-slotkin-shows-how-to-deal-with-trump-s-doj-stand-up-to-it';
  assert.equal(headlineFromUrl(page), 'elissa slotkin shows how to deal with trump s doj stand up to it');
  assert.equal(headlineFromUrl('https://news.example/world/some-big-story-headline-1234567.html'), 'some big story headline');

  const ddg = (links) => `<html><body>${links.map(([u, t]) =>
    `<div class="result"><a class="result__a" href="//duckduckgo.com/l/?uddg=${encodeURIComponent(u)}&rut=x">${t}</a></div>`).join('')}</body></html>`;
  const asked = [];
  const copies = await findCopies(async (u) => {
    asked.push(u);
    return { url: u, html: ddg([
      [page, 'Elissa Slotkin Shows How to Deal With Trump’s DOJ - Bloomberg'],
      ['https://archive.ph/abcd', 'Elissa Slotkin Shows How to Deal With Trump’s DOJ: Stand Up to It'],
      ['https://www.bnnbloomberg.ca/opinion/slotkin-doj?utm_source=x', 'Elissa Slotkin shows how to deal with Trump’s DOJ: Stand up to it'],
      ['https://cooking.example/pie', 'Best pumpkin pie recipe'],
      ['javascript:alert(1)', 'Elissa Slotkin Shows How to Deal With Trump DOJ stand up'],
    ]) };
  }, page);
  assert.equal(asked.length, 1);
  assert.match(asked[0], /^https:\/\/html\.duckduckgo\.com\/html\/\?q=elissa%20slotkin/);
  assert.deepEqual(copies.map((c) => c.url), ['https://www.bnnbloomberg.ca/opinion/slotkin-doj']);

  // First engine fails: fall back to the second. Nothing found: empty, never throws.
  const mojeek = '<ul class="results-standard"><li><a class="title" href="https://news.example/slotkin">Elissa Slotkin shows how to deal with Trump DOJ: stand up to it</a></li></ul>';
  const r2 = await findCopies(async (u) => { if (u.includes('duckduckgo')) throw new Error('blocked'); return { url: u, html: mojeek }; }, page);
  assert.deepEqual(r2.map((c) => c.host), ['news.example']);
  assert.deepEqual(await findCopies(async () => { throw new Error('down'); }, page), []);

  const html = render.error('blocked', { original: page, copies: r2 });
  assert.match(html, /The same article elsewhere/);
  assert.match(html, /href="\/read\?url=https%3A%2F%2Fnews\.example%2Fslotkin"/);
  assert.ok(!/<script/i.test(html));
});
