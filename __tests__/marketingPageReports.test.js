/**
 * Traffic over Time, Page Visits, Top Blog Posts, Button Clicks and Traffic by Location: what the
 * database is asked (0083, 0086), and what the page gets. The counting itself is proved on a real Postgres: deploy/local-aws/marketingProof.js.
 */
jest.mock('../config/supabase', () => require('./support/pagedDatabase.cjs').mockModule());

const fs = require('fs');
const path = require('path');
const db = require('./support/pagedDatabase.cjs');
const { call } = require('./support/manyRows.cjs');
const marketing = require('../controllers/marketingController');

beforeAll(() => ['log', 'warn', 'error'].forEach((l) => jest.spyOn(console, l).mockImplementation(() => {})));
afterAll(() => jest.restoreAllMocks());

const RANGE = { p_from: '2026-08-30', p_to: '2026-09-01', p_env: 'production' };
let asked;
const answers = (fn, make) => db.answersRows(fn, (args) => { asked.push([fn, args]); return make(args); });
const PATHS = [
  { page_path: '/', views: 9, sessions: 5, visitors: 4, clicks: 2, avg_seconds: 0 },
  { page_path: '/blog/one', views: 12, sessions: 3, visitors: 2, clicks: 1, avg_seconds: '75.5' },
  { page_path: '/blog/not-published', views: 3, sessions: 3, visitors: 3, clicks: 0, avg_seconds: 10 },
];
beforeEach(() => {
  asked = [];
  db.load({ blogs: [{ id: 'b1', slug: 'one', title: 'Post one', status: 'published', featured_image_url: null, published_at: '2026-08-01' }] });
  answers('mkt_event_counts', () => [{ dims: {}, events: 30, visitors: 6, sessions: 8, value: 0 }]);
  answers('mkt_session_stats', () => [{ sessions: 7, page_views: 21, avg_duration_seconds: 90, bounce_rate: 0.25 }]);
  answers('mkt_period_stats', () => [{ period: '2026-09-01', page_views: 6, sessions: 4, visitors: 3, bounce_rate: 0.5, avg_duration_seconds: 61.5 }]);
  answers('mkt_path_visitors', () => [{ visitors: 2 }]);
  answers('mkt_path_stats', ({ p_prefix }) => PATHS.filter((r) => r.page_path.startsWith(p_prefix)));
});
const report = async (name, more = {}) => {
  const res = await call(marketing.report, { params: { name }, query: { from: RANGE.p_from, to: RANGE.p_to, ...more } });
  expect(res.statusCode).toBe(200);
  return res.body.data;
};
const argsOf = (fn) => asked.filter(([name]) => name === fn).map(([, args]) => args);

test.each([['day', 'day'], ['week', 'week'], ['month', 'month'], ['year', 'day'], [undefined, 'day']])('Traffic over Time, grouped by %s, asks for %s', async (grain, p_grain) => {
  const d = await report('traffic-over-time', { grain });
  expect(argsOf('mkt_period_stats')).toEqual([{ ...RANGE, p_grain }]);
  expect(d.summary).toEqual({ pageViews: 21, sessions: 8, visitors: 6, bounceRate: 0.25, avgDuration: 90 });
  expect(d.rows).toEqual([{ period: '2026-09-01', pageViews: 6, sessions: 4, visitors: 3, bounceRate: 0.5, avgDuration: 61.5, pagesPerSession: 1.5 }]);
});

test('Page Visits by page, the most visited first, and by day', async () => {
  const byPage = await report('page-visits');
  expect(argsOf('mkt_path_stats')).toEqual([{ ...RANGE, p_prefix: '' }]);
  expect(byPage.rows.map((r) => r.path)).toEqual(['/', '/blog/one', '/blog/not-published']);
  expect(byPage.rows[0]).toEqual({ path: '/', pageViews: 9, sessions: 5, visitors: 4 });
  expect(byPage.top[0].path).toBe('/blog/one');
  expect(byPage.summary.pagesPerSession).toBe(3);
  const byDay = await report('page-visits', { group: 'day' });
  expect(byDay.rows).toEqual([{ period: '2026-09-01', sessions: 4, visitors: 3, pagesPerSession: 1.5, avgDuration: 61.5, bounceRate: 0.5 }]);
});

test('Page Visits of more than 1,000 pages has them all', async () => {
  answers('mkt_path_stats', () => Array.from({ length: 2400 }, (_, i) => ({ page_path: `/p${String(i).padStart(4, '0')}`, views: 1, sessions: 1, visitors: 1, clicks: 0, avg_seconds: 0 })));
  expect(new Set((await report('page-visits')).rows.map((r) => r.path)).size).toBe(2400);
});

test('Top Blog Posts has the published posts only', async () => {
  const d = await report('blog-posts');
  expect(argsOf('mkt_path_stats')).toEqual([{ ...RANGE, p_prefix: '/blog/' }]);
  expect(d.rows).toEqual([{ path: '/blog/one', title: 'Post one', image: null, publishedAt: '2026-08-01', views: 12, visitors: 2, clicks: 1, avgReadSeconds: 75.5 }]);
});

test('Top Blog Posts: one who read two posts is one visitor in the summary', async () => {
  db.load({ blogs: ['one', 'two'].map((slug) => ({ id: slug, slug, title: slug, status: 'published', featured_image_url: null, published_at: '2026-08-01' })) });
  answers('mkt_path_stats', () => ['/blog/one', '/blog/two', '/blog/draft'].map((page_path) => ({ page_path, views: 2, sessions: 2, visitors: 2, clicks: 0, avg_seconds: 0 })));
  answers('mkt_path_visitors', () => [{ visitors: 3 }]);
  expect((await report('blog-posts')).summary).toEqual({ views: 4, visitors: 3 });
  expect(argsOf('mkt_path_visitors').map((a) => ({ ...a, p_paths: [...a.p_paths].sort() }))).toEqual([{ ...RANGE, p_paths: ['/blog/one', '/blog/two'] }]);
});

test('Traffic by Location is by country, and no report asks for a city', async () => {
  const groups = { '': [[null, 30, 6, 8]], region: [['India', 20, 4, 5], ['United States of America', 6, 1, 2], [null, 4, 1, 1]] };
  const rpc = jest.spyOn(require('../config/supabase').supabaseAdmin, 'rpc').mockImplementation(async (fn, { p_dims }) => { // the stand-in keeps one answer per function, and these are asked at once
    asked.push([fn, { p_dims }]);
    return { data: (groups[p_dims.join()] || []).map(([region, events, visitors, sessions]) => ({ dims: p_dims.length ? { region } : {}, events, visitors, sessions, value: 0 })), error: null };
  });
  const d = await report('location');
  expect(d.rows).toEqual([
    { city: null, country: 'India', pageViews: 20, sessions: 5, visitors: 4 },
    { city: null, country: 'United States', pageViews: 6, sessions: 2, visitors: 1 },
    { city: null, country: 'Unknown', pageViews: 4, sessions: 1, visitors: 1 },
  ]);
  expect(d.countries.map((c) => c.country)).toEqual(['India', 'United States of America']);
  expect((await report('custom', { dims: 'city' })).available.dimensions).not.toContain('city');
  expect(argsOf('mkt_event_counts').flatMap((a) => a.p_dims)).not.toContain('city');
  rpc.mockRestore();
});

test('nothing in the range: no rows and zeros', async () => {
  ['mkt_event_counts', 'mkt_session_stats', 'mkt_period_stats', 'mkt_path_stats'].forEach((fn) => answers(fn, () => []));
  for (const name of ['traffic-over-time', 'page-visits', 'blog-posts']) {
    const d = await report(name);
    expect(d.rows).toEqual([]);
    expect(Object.values(d.summary).every((v) => v === 0)).toBe(true);
  }
});

test('Button Clicks: one who clicks the same button on two pages is one person for that button', async () => {
  const row = (dims, visitors, events) => ({ dims, visitors, events, sessions: visitors, value: 0 });
  answers('mkt_event_counts', ({ p_dims }) => ({
    'element,page_path,target': [row({ element: 'book_now', page_path: '/', target: null }, 2, 3), row({ element: 'book_now', page_path: '/blog/one', target: null }, 1, 1)],
    element: [row({ element: 'call_us' }, 1, 1), row({ element: 'book_now' }, 2, 4)],
  }[p_dims.join()] || [row({}, 2, 5)]));
  const d = await report('button-clicks');
  expect(d.buttons).toEqual([{ element: 'book_now', uniqueClicks: 2, clicks: 4 }, { element: 'call_us', uniqueClicks: 1, clicks: 1 }]);
  expect(d.rows.map((r) => [r.path, r.uniqueClicks])).toEqual([['/', 2], ['/blog/one', 1]]);
});

test('every reporting function the marketing pages call is made by a migration, with those parameters', () => {
  const root = path.join(__dirname, '..');
  const folder = path.join(root, 'supabase/migrations');
  const sql = fs.readdirSync(folder).sort().map((f) => fs.readFileSync(path.join(folder, f), 'utf8').replace(/--.*$/gm, '')).join('\n');
  const made = {};
  for (const [, name, params] of sql.matchAll(/create (?:or replace )?function (?:public\.)?(mkt_\w+)\s*\(([^)]*)\)/gi)) made[name] = params.match(/\bp_\w+/g) || [];
  const code = fs.readFileSync(path.join(root, 'controllers/marketingController.js'), 'utf8');
  const calls = [...code.matchAll(/rpc(?:All)?\('(mkt_\w+)', \{([^}]*)\}/g)];
  expect(calls.map(([, name]) => name)).toEqual(expect.arrayContaining(['mkt_period_stats', 'mkt_path_stats', 'mkt_session_stats']));
  for (const [, name, args] of calls) expect([name, args.match(/\bp_\w+/g).filter((p) => !(made[name] || []).includes(p))]).toEqual([name, []]);
});

test('mkt_event_counts knows every dimension the controller can ask for', () => {
  const root = path.join(__dirname, '..');
  const folder = path.join(root, 'supabase/migrations');
  const last = fs.readdirSync(folder).sort().map((f) => fs.readFileSync(path.join(folder, f), 'utf8')).filter((sql) => /create or replace function mkt_event_counts/.test(sql)).pop();
  const known = [...last.matchAll(/^\s+when '(\w+)'\s+then/gm)].map((m) => m[1]);
  const code = fs.readFileSync(path.join(root, 'controllers/marketingController.js'), 'utf8');
  const words = (text) => [...text.matchAll(/'(\w+)'/g)].map((m) => m[1]);
  const asked = [
    ...words(/const DIMENSIONS = \[([^\]]*)\]/.exec(code)[1]),
    ...words(/const dims = \[([^\]]*)\]/.exec(code)[1]),
    ...[...code.matchAll(/counts\(s, (?:null|\[[^\]]*\]), \[([^\]]*)\]/g)].flatMap((m) => words(m[1])),
  ];
  expect(asked).toEqual(expect.arrayContaining(['target', 'region', 'page_path', 'code', 'landing_group']));
  expect([...new Set(asked)].filter((d) => !known.includes(d))).toEqual([]);
});
