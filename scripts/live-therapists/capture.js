#!/usr/bin/env node
/**
 * Capture the therapist profiles koott.in publishes (story 15.1 follow-up), so the people
 * they describe can be matched to, or added to, our psychologists table (load.js).
 *
 * Reads the 36 live https://www.koott.in/service-page/<slug> URLs (the "therapist" kind
 * in koott-f e2e/seo/baseline.json). koottukaari and koottukaari-1 are the peer-listener
 * plans, not people: skipped. GET only, at most 4 at a time, a generic user agent,
 * transient failures (network, 429, 5xx) retried with back-off. Nothing on koott.in changes.
 *
 * Output: data/live-therapists-<date>.json, sorted by slug, no run timestamp, so a second
 * capture of unchanged pages gives the same file. Prints slugs and counts only.
 *
 *   node scripts/live-therapists/capture.js                       -> data/live-therapists-2026-12-09.json
 *   node scripts/live-therapists/capture.js --out data/x.json     another file
 */
const fs = require('fs');
const path = require('path');
const { parseServicePage } = require('./parse');

const LIVE_SLUGS = [
  'adheeba-beevi-bk', 'akash-mohan', 'aswathy-sampath', 'athulya-o', 'ayisha-nejili',
  'dr-aswathi-usha-raman', 'dr-aswathy-balan', 'dr-athullya-nair', 'dr-gayathri-vijayalakshmi',
  'dr-sangeetha-o-s-1', 'dr-thaniya-k-leela', 'fathima-hiba', 'fathima-liana', 'irene-mariam',
  'jalita-james', 'jerin-abraham-k', 'koottukaari', 'koottukaari-1', 'midhun-ramesh',
  'neeraja-s-mahesh', 'nikita-elizabeth-roy', 'nisha-p-joy', 'pameela-ajithkumar', 'prijitha',
  'r-arun', 'ranina-najeeb', 'renima-k-prema-1', 'shuhaima-katti', 'sonu-joseph', 'soumyata-pc',
  'sreelakshmi-n', 'sreerag-babu', 'swathi-t-o', 'thejaswini-m-r', 'thresiamma-g', 'zuhana-r-iqbal',
];
const NOT_PEOPLE = new Set(['koottukaari', 'koottukaari-1']);
const CAPTURED_ON = '2026-12-09';
const UA = 'Mozilla/5.0 (compatible; site-migration-check/1.0)';
const CONCURRENCY = 4;
const ATTEMPTS = 4;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fetchPage(slug) {
  const url = `https://www.koott.in/service-page/${slug}`;
  let last;
  for (let i = 1; i <= ATTEMPTS; i += 1) {
    try {
      const res = await fetch(url, { method: 'GET', headers: { 'User-Agent': UA, Accept: 'text/html' }, redirect: 'follow', signal: AbortSignal.timeout(30000) });
      if (res.status === 429 || res.status >= 500) throw Object.assign(new Error(`HTTP ${res.status}`), { transient: true });
      const html = await res.text();
      return { status: res.status, finalUrl: res.url, html };
    } catch (e) {
      last = e;
      const transient = e.transient || e.name === 'TimeoutError' || e.name === 'AbortError' || /fetch failed|ECONN|ETIMEDOUT|socket/i.test(e.message || '');
      if (!transient || i === ATTEMPTS) break;
      await sleep(1000 * 2 ** (i - 1));
    }
  }
  throw last;
}

async function pool(items, n, fn) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (next < items.length) {
      const i = next; next += 1;
      out[i] = await fn(items[i]);
    }
  }));
  return out;
}

(async () => {
  const outArg = process.argv.indexOf('--out');
  const out = outArg > -1 ? path.resolve(process.argv[outArg + 1])
    : path.join(__dirname, '..', '..', 'data', `live-therapists-${CAPTURED_ON}.json`);
  const slugs = LIVE_SLUGS.filter((s) => !NOT_PEOPLE.has(s)).sort();

  const failed = [];
  const records = (await pool(slugs, CONCURRENCY, async (slug) => {
    try {
      const { status, finalUrl, html } = await fetchPage(slug);
      const rec = parseServicePage(html, slug);
      rec.status = status;
      if (finalUrl && finalUrl !== rec.url) rec.final_url = finalUrl;
      console.log(`${status} ${slug}`);
      return rec;
    } catch (e) {
      failed.push(slug);
      console.error(`FAILED ${slug}: ${e.message}`);
      return null;
    }
  })).filter(Boolean).sort((a, b) => a.slug.localeCompare(b.slug));

  const missing = {};
  records.forEach((r) => Object.entries(r).forEach(([k, v]) => {
    if (v == null || (Array.isArray(v) && !v.length)) (missing[k] = missing[k] || []).push(r.slug);
  }));

  const bundle = {
    source: 'https://www.koott.in/service-page/<slug>',
    captured_on: CAPTURED_ON,
    skipped: [...NOT_PEOPLE].sort(),
    count: records.length,
    therapists: records,
  };
  fs.writeFileSync(out, `${JSON.stringify(bundle, null, 2)}\n`);
  console.log(`\nwrote ${records.length} profile(s) to ${path.relative(process.cwd(), out)}; skipped ${bundle.skipped.join(', ')}`);
  Object.keys(missing).sort().forEach((k) => console.log(`  empty ${k}: ${missing[k].length} (${missing[k].join(', ')})`));
  if (failed.length) { console.error(`failed: ${failed.join(', ')}`); process.exit(1); }
})();
