'use strict';
// Builds the static GitHub Pages front door into ./_site.
// Usage: SCRIPTLESS_WORKER_URL=https://scriptless.<you>.workers.dev node scripts/build-site.js
//
// The pages are plain HTML with no JavaScript. Their forms post straight to the Worker,
// which fetches the article and returns the reading page itself.

const fs = require('node:fs');
const path = require('node:path');
const render = require('../src/render');

const raw = process.env.SCRIPTLESS_WORKER_URL;
if (!raw) {
  console.error('Set SCRIPTLESS_WORKER_URL to your Worker address, e.g. https://scriptless.example.workers.dev');
  process.exit(1);
}
const worker = new URL(raw);
const isLocal = worker.hostname === '127.0.0.1' || worker.hostname === 'localhost';
if (worker.protocol !== 'https:' && !isLocal) {
  console.error('SCRIPTLESS_WORKER_URL must be an https address.');
  process.exit(1);
}
const origin = worker.origin;

// An anonymous visit count for these two front-door pages only: a 1-pixel image from GoatCounter (no script,
// no cookies, nothing about the visitor). Reading pages, served by the Worker, are never counted.
const counter = (page) =>
  `\n<img class="sr" src="https://patmendus.goatcounter.com/count?p=${encodeURIComponent(page)}" alt="" width="1" height="1">`;

// GitHub Pages cannot set response headers, so the policy goes in a meta tag.
// (frame-ancestors and sandbox are ignored in meta; the Worker's own pages send them as headers.)
const csp = [
  "default-src 'none'", "style-src 'self'", "img-src https://patmendus.goatcounter.com", "script-src 'none'", "connect-src 'none'",
  "font-src 'none'", "object-src 'none'", "base-uri 'none'", `form-action ${origin}`,
].join('; ');

const links = {
  home: './',
  about: './about.html',
  css: './style.css',
  read: `${origin}/read`,
  cspMeta: `\n<meta http-equiv="Content-Security-Policy" content="${csp}">`,
};

const out = path.join(__dirname, '..', '_site');
fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(out);
// The front door is meant to be found, so unlike reading pages it may be indexed.
const indexable = (html) => html.replace('<meta name="robots" content="noindex, nofollow">\n', '');
// The front door also gets a description and link-preview tags (shown when it is shared).
const preview = `<meta name="description" content="A privacy-first reader: paste a link and get only the article&#39;s words, with no scripts, ads, trackers or cookies from the original site.">
<meta property="og:type" content="website">
<meta property="og:title" content="Scriptless">
<meta property="og:description" content="A privacy-first reader: paste a link and get only the article&#39;s words, with no scripts, ads, trackers or cookies from the original site.">
<meta property="og:url" content="https://patmendus.com/Scriptless/">
<meta property="og:image" content="https://patmendus.com/assets/screenshots/scriptless.jpg">
<meta property="og:image:width" content="1280">
<meta property="og:image:height" content="800">
<meta name="twitter:card" content="summary_large_image">
`;
const withPreview = (html) => html.replace('</title>\n', `</title>\n${preview}`);
fs.writeFileSync(path.join(out, 'index.html'), withPreview(indexable(render.home({ ...links, counter: counter('/Scriptless/') }))));
fs.writeFileSync(path.join(out, 'about.html'), indexable(render.about({ ...links, counter: counter('/Scriptless/about.html') })));
fs.copyFileSync(path.join(__dirname, '..', 'public', 'style.css'), path.join(out, 'style.css'));
fs.writeFileSync(path.join(out, '.nojekyll'), '');
console.log(`Built _site with forms posting to ${origin}/read`);
