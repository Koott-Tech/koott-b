/**
 * Story 5.9, criteria 2 and 6: no regular expression in what koott-b runs takes long on a long text.
 *
 * Every pattern in the running code is timed on the slowest text found for it, at 10,000 and at
 * 40,000 characters: under 10 ms, or this test names its file and line. All of them, not only those
 * known to read text from outside: where a text comes from changes more easily than a pattern.
 *
 * An exception needs an entry in BOUNDED or HIDDEN, with its reason. utils/linearText.js does what
 * some slow patterns did; the second half shows it gives the same results.
 */
const fs = require('fs');
const path = require('path');
const { regexLiterals, hiddenPatterns } = require('./support/regexScan.cjs');
const { runningFiles, worstText, openingOf, msAt, ROOT } = require('./support/slowPatterns.cjs');
const linear = require('../utils/linearText');

jest.setTimeout(120000);
const MAX_MS = 10;

/** Patterns that are slow on a long text and never get one: `max` is what the code cuts it to first, with `cut`. */
const BOUNDED = {
  "analytics/registry.js SEARCH_HOSTS": { max: 253, cut: 'HOST_MAX = 253;', reason: 'a host name; hostOf() gives none for a longer one (HOST_MAX)' },
  "analytics/registry.js deviceOf": { max: 1000, cut: 'UA_MAX = 1000;', reason: 'the browser\'s name for itself, cut to UA_MAX in the line before' },
};
/** Patterns built from a string, which cannot be read from the source. */
const HIDDEN = {
  'controllers/rescheduleRequestsController.js': 'a word of its own code, a colon and a date: no part repeats without an end',
  'utils/sessionReport.js': 'the headings of a report, built from its own three parts; timed below',
};
const nameOf = (file, line) => {
  const own = Object.keys(BOUNDED).filter((k) => k.startsWith(`${file} `)).map((k) => k.split(' ')[1]);
  const lines = fs.readFileSync(path.join(ROOT, file), 'utf8').split('\n');
  return own.find((name) => lines.slice(Math.max(0, line - 3), line).some((l) => new RegExp(`(const|function) ${name}\\b`).test(l)));
};

const slow = (pattern, max = Infinity) => {
  const worst = worstText(pattern);
  // Over 1 ms on 1,000 characters is over 100 ms on 10,000, or never ends there: not tried.
  if (max === Infinity && worst.ms > 1) return true;
  const re = new RegExp(pattern.pattern, pattern.flags);
  return [10000, 40000].some((n) => msAt(re, worst.make(Math.min(n, max)), { enough: MAX_MS / 2 }) > MAX_MS);
};

const READ = runningFiles().map((file) => ({ file, src: fs.readFileSync(path.join(ROOT, file), 'utf8') }));
const PLACES = READ.flatMap(({ file, src }) => regexLiterals(src).map((p) => ({ ...p, file })));

it('every pattern takes under 10 ms on 10,000 and 40,000 characters, or its text is cut first', () => {
  expect(PLACES.length).toBeGreaterThan(500);
  const same = new Map();
  PLACES.forEach((p) => { const key = `/${p.pattern}/${p.flags}`; same.set(key, [...(same.get(key) || []), p]); });
  const found = [];
  same.forEach((places) => {
    if (!slow(places[0])) return;
    places.forEach((p) => {
      const name = nameOf(p.file, p.line);
      const entry = BOUNDED[`${p.file} ${name}`];
      if (!entry || slow(p, entry.max)) found.push(`${p.file}:${p.line}`);
      else entry.used = true;
    });
  });
  expect(found).toEqual([]);
  const cutIn = (k) => READ.find((f) => f.file === k.split(' ')[0]).src.includes(BOUNDED[k].cut);
  expect(Object.keys(BOUNDED).filter((k) => !BOUNDED[k].used || !BOUNDED[k].reason || !cutIn(k))).toEqual([]);
});

it('a pattern made from a string is in the list, with its reason', () => {
  const hidden = READ.flatMap(({ file, src }) => hiddenPatterns(src).map((h) => ({ file, line: h.line })));
  expect(hidden.filter((h) => !HIDDEN[h.file]).map((h) => `${h.file}:${h.line}`)).toEqual([]);
  expect(Object.keys(HIDDEN).filter((file) => !hidden.some((h) => h.file === file))).toEqual([]);
});

it('the headings of a report are found quickly in a long text', () => {
  const { readReport } = require('../utils/sessionReport');
  const texts = ['-', '\u2014', ' ', '\u00a0\u2014', '- ', '--- message to operation', '--- message\n'].map((t) => t.repeat(40000 / t.length));
  texts.push(`--- message${' '.repeat(40000)}x`);
  readReport(texts[0]);
  const ms = texts.map((t) => Math.min(...[1, 2, 3].map(() => { const from = performance.now(); readReport(t); return performance.now() - from; })));
  expect(ms.filter((m) => m > MAX_MS)).toEqual([]);
});

it.each([
  ['an email address', '^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$', ''],
  ['spaces at the end', '\\s+$', ''],
  ['tags', '<[^>]*>', 'g'],
  ['one thing somewhere after another', 'column .* does not exist', 'i'],
  ['repeats inside repeats', '^(a+)+$', ''],
  ['an attachment line, which needs its opening and a line separator', '^-\\s*\\[(.*?)\\]:\\s*(\\S.*)$', ''],
  ['the same behind a choice', '^(?:-|\\*)\\s*\\[(.*?)\\]:\\s*(\\S.*)$', ''],
])('a slow one is found: %s', (_, pattern, flags) => {
  expect(slow({ pattern, flags })).toBe(true);
});

it.each([
  ['^-\\s*\\[(.*?)\\]:', '-['],
  ['^https?:\\/\\/[^/]+\\/', 'http://a/'],
  ['^(?:Bearer )(\\S+)$', 'Bearer a'],
  ['^\\d{4}-\\d{2}', '1111-11'],
  ['^(?=a)b', ''],
  ['column .*x', 'column '],
  ['^(?:-|\\*)\\s*\\[(.*?)\\]', '-['],
  ['^(a|[)|]|(b|c)\\))d.*', 'ad'],
  ['^ab|cd', 'ab'],
])('the opening of %s is %j', (pattern, opening) => {
  expect(openingOf(pattern)).toBe(opening);
});

describe('utils/linearText.js finds what the pattern before it found', () => {
  // Texts from the pieces that matter to the pattern, the same ones at every run.
  let seed = 509;
  const next = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor((seed / 2147483648) * n); };
  const texts = (pieces) => Array.from({ length: 20000 }, () => Array.from({ length: next(14) }, () => pieces[next(pieces.length)]).join(''));
  const BLOCKS = ['<p', '</p>', '>', '<a', '</a>', '</A>', '<H1', '</h1>', '</h2>', '<ul>', '</ul>', '\n', '\u2028', 'x', 'İ', '<img', '</img>', '<', 'p>'];

  it.each([
    ['withoutTags', ['<', '>', 'a', '<b>', '\n', '</b>'], (s) => s.replace(/<[^>]*>/g, ''), (s) => linear.withoutTags(s)],
    ['withoutElement', ['<script', '</script>', '<SCRIPT', '</Script>', '>', ' ', 'x', '<', '</', '<scripted', 'İ', '\n'],
      (s) => s.replace(/<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gi, ''), (s) => linear.withoutElement(s, 'script')],
    ['elementsOnOneLine', BLOCKS, (s) => s.match(/<(h[1-6]|p|ul|ol|blockquote|img|a)[^>]*>.*?<\/\1>/gi) || [],
      (s) => linear.elementsOnOneLine(s, /<(h[1-6]|p|ul|ol|blockquote|img|a)/g)],
    ['saysInOrder', ['column', ' ', 'column ', ' does not exist', 'email_sent_at', '\n', 'x', 'COLUMN '],
      (s) => /column .*email_sent_at.* does not exist/i.test(s), (s) => linear.saysInOrder(s, 'column ', 'email_sent_at', ' does not exist')],
    ['withoutEndSlashes', ['/', '//', 'a', ' ', '\n', 'https://x'], (s) => s.trim().replace(/\/+$/, ''), (s) => linear.withoutEndSlashes(s)],
  ])('%s', (_, pieces, before, now) => {
    const all = texts(pieces);
    expect(all.filter((s) => JSON.stringify(before(s)) !== JSON.stringify(now(s)))).toEqual([]);
    const found = all.filter((s) => { const r = before(s); return Array.isArray(r) ? r.length : r === true || (typeof r === 'string' && r !== s); });
    expect(found.length).toBeGreaterThan(20);
  });

  it.each([
    ['withoutTags', '<', (s) => linear.withoutTags(s)],
    ['withoutElement', '<script', (s) => linear.withoutElement(s, 'script')],
    ['elementsOnOneLine', '<p>', (s) => linear.elementsOnOneLine(s, /<(h[1-6]|p)/g)],
    ['saysInOrder', 'column ', (s) => linear.saysInOrder(s, 'column ', ' does not exist')],
    ['withoutEndSlashes', '/', (s) => linear.withoutEndSlashes(`${s}x`)],
  ])('%s takes under 10 ms on 40,000 characters', (_, unit, run) => {
    const text = unit.repeat(Math.ceil(40000 / unit.length));
    let best = Infinity;
    for (let i = 0; i < 5; i += 1) { const from = performance.now(); run(text); best = Math.min(best, performance.now() - from); }
    expect(best).toBeLessThan(MAX_MS);
  });
});
