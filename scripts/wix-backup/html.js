/**
 * Small HTML helpers for reading the published koott.in (Wix) pages (story 15.2). Pure, no
 * dependencies: koott-b has no HTML parser and versions are frozen (AD-23), and the pages are
 * React server output (well-formed), so a tokenizer is enough.
 */

const NAMED = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'", hellip: '…', mdash: '—', ndash: '–',
  rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“', copy: '©', reg: '®', trade: '™', bull: '•', middot: '·', zwj: '‍', zwnj: '‌',
};

/** HTML entities -> text. */
function decode(s) {
  return String(s ?? '')
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&([a-z0-9]+);/gi, (m, n) => (n.toLowerCase() in NAMED ? NAMED[n.toLowerCase()] : m));
}

/** Text -> HTML-safe text. */
const escapeHtml = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** Collapse whitespace (incl. NBSP and zero-width marks), trim; '' stays ''. */
const squash = (s) => String(s ?? '').replace(/[​⁠﻿]/g, '').replace(/[\s ]+/g, ' ').trim();

/** Text of an HTML fragment: tags dropped, <br> as a line break, entities decoded. */
const textOf = (html) => decode(String(html ?? '')
  .replace(/<(script|style|svg)\b[\s\S]*?<\/\1>/gi, '')
  .replace(/<br\s*\/?>/gi, '\n')
  .replace(/<[^>]+>/g, ''));

const ATTR = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;

/** Attributes of a start tag's attribute string, values decoded. */
function attrsOf(s) {
  const out = {};
  let m;
  ATTR.lastIndex = 0;
  while ((m = ATTR.exec(s || ''))) out[m[1].toLowerCase()] = decode(m[2] ?? m[3] ?? m[4] ?? '');
  return out;
}

const TOKEN = /<!--[\s\S]*?-->|<(\/?)([a-zA-Z][a-zA-Z0-9-]*)((?:[^>"']|"[^"]*"|'[^']*')*)>|([^<]+)|</g;

/** Tokens: {type:'open'|'close'|'text', name, attrs, raw, selfClosing}. Comments dropped. */
function tokens(html) {
  const out = [];
  let m;
  TOKEN.lastIndex = 0;
  while ((m = TOKEN.exec(html || ''))) {
    if (m[0].startsWith('<!--')) continue;
    if (m[4] !== undefined) { out.push({ type: 'text', raw: m[4] }); continue; }
    if (m[2] === undefined) { out.push({ type: 'text', raw: '&lt;' }); continue; }
    const name = m[2].toLowerCase();
    if (m[1]) out.push({ type: 'close', name });
    else out.push({ type: 'open', name, attrs: attrsOf(m[3]), selfClosing: /\/\s*$/.test(m[3] || '') });
  }
  return out;
}

/** content of <meta name|property="key" content="..."> */
function meta(html, key) {
  const re = new RegExp(`<meta\\s+(?:name|property)="${key.replace(/[:.]/g, '\\$&')}"\\s+content="([^"]*)"`, 'i');
  const m = String(html || '').match(re);
  return m ? decode(m[1]) : null;
}

/** <title> text. */
function titleOf(html) {
  const m = String(html || '').match(/<title>([\s\S]*?)<\/title>/i);
  return m ? squash(decode(m[1])) : null;
}

function canonicalOf(html) {
  const m = String(html || '').match(/<link\s+rel="canonical"\s+href="([^"]*)"/i);
  return m ? decode(m[1]) : null;
}

/** Text of every <h1> on the page. */
function h1s(html) {
  return [...String(html || '').matchAll(/<h1\b[^>]*>([\s\S]*?)<\/h1>/gi)].map((m) => squash(textOf(m[1]))).filter(Boolean);
}

/** Parsed JSON-LD blocks (unparseable ones skipped). */
function jsonLd(html) {
  const out = [];
  for (const m of String(html || '').matchAll(/<script type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/g)) {
    try { out.push(JSON.parse(m[1])); } catch { /* not JSON */ }
  }
  return out;
}

/** Every @type in the JSON-LD blocks (and their @graph), sorted and unique. */
function ldTypes(blocks) {
  const types = new Set();
  const visit = (o) => {
    if (Array.isArray(o)) { o.forEach(visit); return; }
    if (!o || typeof o !== 'object') return;
    if (o['@type']) [].concat(o['@type']).forEach((t) => types.add(t));
    if (o['@graph']) visit(o['@graph']);
  };
  blocks.forEach(visit);
  return [...types].sort();
}

/** The page's wix-warmup-data JSON (Wix's server state), or {}. */
function warmup(html) {
  const m = String(html || '').match(/<script type="application\/json" id="wix-warmup-data"[^>]*>([\s\S]*?)<\/script>/);
  if (!m) return {};
  try { return JSON.parse(m[1]); } catch { return {}; }
}

/** The SEO fields the 15.1 check compares, as the published page states them. */
function seoOf(html) {
  return {
    title: titleOf(html),
    description: meta(html, 'description'),
    canonical: canonicalOf(html),
    robots: meta(html, 'robots'),
    h1: h1s(html),
    og_image: meta(html, 'og:image'),
    ld_types: ldTypes(jsonLd(html)),
  };
}

module.exports = {
  decode, escapeHtml, squash, textOf, attrsOf, tokens, meta, titleOf, canonicalOf, h1s, jsonLd, ldTypes, warmup, seoOf,
};
