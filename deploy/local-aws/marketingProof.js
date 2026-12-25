#!/usr/bin/env node
/**
 * Proves on a real Postgres, through the real API over HTTP, the marketing reports: the numbers of the
 * five that never answered (0083: Traffic over Time, Page Visits, Top Blog Posts; 0086: Button Clicks,
 * Traffic by Location), and that every report answers, with every option and every dimension there is.
 *
 *   node deploy/local-aws/marketingProof.js            a database made by the migrations alone
 *   node deploy/local-aws/marketingProof.js upgraded   production's structure, upgraded and migrated
 *   node deploy/local-aws/marketingProof.js supabase   the migrations on Supabase's image
 *
 * The numbers of parts 1 to 4, 8 and 9 were worked out by hand from VISITS before the first run. 30 August 2026 is
 * a Sunday, so a week begins on the 31st and a month on the day after.
 * Part 6 has 200,000 made-up events in 30 days, on more than 1,000 pages, and prints how long each question takes.
 *
 * A database of its own (ownRun.js), removed at the end, pass or fail. Everybody is made up.
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const jwt = require('jsonwebtoken');
const { Client } = require('pg');
const { ownRun } = require('./ownRun');
const standIns = require('./flowStandIns');
const { processes, running, koottSettings, startDatabase, removeDatabase } = require('./bookingFlow');

const WHICH = process.argv[2] || 'plain';
if (!['plain', 'upgraded', 'supabase'].includes(WHICH)) { console.error('Usage: node deploy/local-aws/marketingProof.js [upgraded | supabase]'); process.exit(1); }
const run = ownRun('koott-marketing', { ...(WHICH === 'supabase' ? { supabase: [55712, 55713] } : { plain: [55710, 55711] }), ports: { api: 55714, outside: 55715, nearby: 55716, tap: 55717, site: 55718 } });
if (WHICH === 'upgraded') run.plain.production = true;
const KIND = WHICH === 'supabase' ? 'supabase' : 'plain';
const PORTS = run.ports;
const MIGRATIONS = ['0083_marketing_page_reports', '0086_marketing_buttons_and_places'].map((f) => path.join(__dirname, `../../supabase/migrations/${f}.sql`));

let passed = 0;
let failed = 0;
function check(ok, what, detail) {
  if (ok) passed += 1; else failed += 1;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${WHICH} ${what}${!ok && detail !== undefined ? `\n       ${JSON.stringify(detail).slice(0, 1500)}` : ''}`);
}
const same = (what, got, expected) => check(JSON.stringify(got) === JSON.stringify(expected), what, { got, expected });

/** [visit, visitor, time in India, event, page, more] */
const VISITS = [
  // before and after the range: a thousandth of a second too early, and exactly too late
  ['s0', 'F', '2026-08-29 23:59:59.999', 'page_view', '/'],
  ['s0', 'F', '2026-09-02 00:00:00', 'page_view', '/'],
  // A, over midnight from Sunday to Monday: 22 minutes, three pages
  ['s1', 'A', '2026-08-30 23:50:00', 'page_view', '/'],
  ['s1', 'A', '2026-08-30 23:58:00', 'page_view', '/blog/one'],
  ['s1', 'A', '2026-08-31 00:10:00', 'page_view', '/blog/one'],
  ['s1', 'A', '2026-08-31 00:12:00', 'page_engaged', '/blog/one', { props: { seconds: 120 } }],
  // B, over the end of the month: one minute, two pages
  ['s2', 'B', '2026-08-31 23:59:00', 'page_view', '/blog/one'],
  ['s2', 'B', '2026-09-01 00:00:00', 'page_view', '/blog'],
  // A again: two minutes, one page
  ['s3', 'A', '2026-09-01 10:00:00', 'page_view', '/blog/one'],
  ['s3', 'A', '2026-09-01 10:01:00', 'ui_click', '/blog/one', { props: { element: 'book_now' } }],
  ['s3', 'A', '2026-09-01 10:02:00', 'page_engaged', '/blog/one', { props: { seconds: 30 } }],
  // C, a visit whose page view never arrived
  ['s4', 'C', '2026-09-01 12:00:00', 'contact_clicked', '/contact'],
  // not counted: a bot, and another environment
  ['s5', 'D', '2026-09-01 13:00:00', 'page_view', '/', { is_bot: true }],
  ['s6', 'E', '2026-09-01 13:00:00', 'page_view', '/', { environment: 'staging' }],
];
const PERSONAL = ['/profile/sessions/3f2b8c1e-7a4d-4e5f-9b6a-1c2d3e4f5a6b', '/blog/9876543210', '/service-page/someone@example.invalid', '/profile/made-up-name'];
/** Another environment, for the buttons and for one who reads two posts. */
const CLICKS = [
  ['b1', 'A', 'ui_click', '/', '/service-page/made-up-name'], ['b1', 'A', 'ui_click', '/', '/service-page/made-up-name'], ['b1', 'A', 'ui_click', '/', 'wa.me'],
  ['b2', 'B', 'ui_click', '/', PERSONAL[0]], ['b3', 'C', 'ui_click', '/', 'wa.me'], ['b4', 'D', 'ui_click', '/', PERSONAL[1]],
  ['b5', 'E', 'ui_click', '/', null], ['b5', 'E', 'ui_click', '/', PERSONAL[2]], ['b5', 'E', 'ui_click', '/', PERSONAL[3]],
  ['b1', 'A', 'page_view', '/blog/one'], ['b1', 'A', 'page_view', '/blog/two'], ['b2', 'B', 'page_view', '/blog/two'], ['b3', 'C', 'page_view', '/blog/not-published'],
];
const COUNTRY = { A: 'India', B: 'United Arab Emirates' }; // C's is not known
const RANGE = 'from=2026-08-30&to=2026-09-01';
const row = (period, pageViews, sessions, visitors, bounceRate, avgDuration) => ({ period, pageViews, sessions, visitors, bounceRate, avgDuration, pagesPerSession: pageViews / sessions });
const DAYS = [
  row('2026-09-01', 2, 3, 3, 1, 60), // B 1 page, 0 s; A 1 page, 120 s; C no page: a visit, but in neither rate
  row('2026-08-31', 2, 2, 2, 1, 60), // A 1 page, 120 s; B 1 page, 0 s
  row('2026-08-30', 2, 1, 1, 0, 480), // A 2 pages, 8 minutes
];
const EXPECTED = {
  day: DAYS,
  week: [row('2026-08-31', 4, 4, 3, 0.6667, 100), row('2026-08-24', 2, 1, 1, 0, 480)], // A 1 page 120 s, B 2 pages 60 s, A 1 page 120 s, C
  month: [row('2026-09-01', 2, 3, 3, 1, 60), row('2026-08-01', 4, 2, 2, 0.5, 660)], // A 3 pages 1,320 s, B 1 page 0 s
};
const TOTAL = { pageViews: 6, sessions: 4, visitors: 3, bounceRate: 0.3333, avgDuration: 500 }; // (1,320 + 60 + 120) / 3
const PAGES = [ // by sessions
  { path: '/blog/one', pageViews: 4, sessions: 3, visitors: 2 },
  { path: '/', pageViews: 1, sessions: 1, visitors: 1 },
  { path: '/blog', pageViews: 1, sessions: 1, visitors: 1 },
];
const POST = { path: '/blog/one', views: 4, visitors: 2, clicks: 1, avgReadSeconds: 75 };

async function prove(open) {
  const db = await startDatabase(KIND, run);
  const main = await open(db.DATABASE_URL);
  const q = async (text, params) => (await main.query(text, params)).rows;
  const staff = crypto.randomUUID();
  await q("insert into public.users (id, email, role, password_hash) values ($1, 'marketing@example.invalid', 'marketing', 'x')", [staff]);
  await q("insert into public.blogs (slug, title, status) values ('one', 'Post one', 'published'), ('two', 'Post two', 'published')");
  const ids = {};
  const id = (name) => { ids[name] ||= crypto.randomUUID(); return ids[name]; };
  for (const [visit, visitor, at, event, page, more = {}] of VISITS) {
    await q(`insert into public.analytics_events (event_id, event_name, occurred_at, environment, anonymous_id, session_id, page_path, is_bot, props, region)
             values ($1, $2, $3::timestamp at time zone 'Asia/Kolkata', $4, $5, $6, $7, $8, $9, $10)`,
    [crypto.randomUUID(), event, at, more.environment || 'production', id(visitor), id(visit), page, !!more.is_bot, more.props || {}, COUNTRY[visitor] || null]);
  }
  for (const [visit, visitor, event, page, target] of CLICKS) {
    await q(`insert into public.analytics_events (event_id, event_name, occurred_at, environment, anonymous_id, session_id, page_path, props)
             values ($1, $2, '2026-08-31 12:00'::timestamp at time zone 'Asia/Kolkata', 'development', $3, $4, $5, $6)`,
    [crypto.randomUUID(), event, id(visitor), id(visit), page, event === 'ui_click' ? { element: 'book_now', ...(target && { target }) } : {}]);
  }

  const world = await standIns.start({ dir: run.folder, ports: PORTS, databaseApi: db.DATABASE_API_URL });
  const secret = () => crypto.randomBytes(18).toString('hex');
  const words = { storage: secret(), auth: secret(), jwt: secret(), listing: secret(), revalidate: secret(), google: secret(), code: '482915' };
  const at = run[KIND];
  const ports = [at.dbPort, at.restPort, PORTS.api, PORTS.outside, PORTS.nearby, PORTS.tap].filter(Boolean);
  const koott = processes({ settings: koottSettings({ db, razorpay: world.razorpay, certFile: world.certFile, ports: PORTS, guardPorts: ports, made: words }), ports, dir: run.folder, guardLog: path.join(run.folder, 'outside.log'), name: 'marketing' });
  try {
    await (await koott.api(PORTS.api)).ready;
    const token = jwt.sign({ userId: staff, role: 'marketing', iat_ms: Date.now(), jti: secret() }, words.jwt, { algorithm: 'HS256', expiresIn: '1h' });
    const ask = async (method, target, body) => {
      const from = Date.now();
      const res = await fetch(`http://127.0.0.1:${PORTS.api}${target}`, {
        method, body: body && JSON.stringify(body), signal: AbortSignal.timeout(30000),
        headers: { 'x-forwarded-for': '203.0.113.9', origin: `http://localhost:${PORTS.site}`, 'content-type': 'application/json', 'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36', authorization: `Bearer ${token}` },
      });
      const json = await res.json().catch(() => null);
      return { status: res.status, d: json?.data ?? json, ms: Date.now() - from };
    };
    const report = (name, query) => ask('GET', `/api/marketing/report/${name}?${query}`);

    // ── 1: Traffic over Time ──
    for (const grain of ['day', 'week', 'month']) {
      const { status, d } = await report('traffic-over-time', `${RANGE}&grain=${grain}`);
      same(`1: Traffic over Time by ${grain}`, [status, d?.summary, d?.rows], [200, TOTAL, EXPECTED[grain]]);
      check(d?.rows?.reduce((t, r) => t + r.pageViews, 0) === TOTAL.pageViews, `1: the page views by ${grain} add up to mkt_session_stats of the range`);
    }

    // ── 2: Page Visits ──
    const byPage = await report('page-visits', RANGE);
    const pages = [...(byPage.d?.rows || [])].sort((a, b) => b.sessions - a.sessions || (a.path < b.path ? -1 : 1));
    same('2: Page Visits by page', [byPage.status, byPage.d?.summary, pages], [200, { pageViews: 6, sessions: 4, visitors: 3, pagesPerSession: 2, avgDuration: 500, bounceRate: 0.3333 }, PAGES]);
    const byDay = await report('page-visits', `${RANGE}&group=day`);
    same('2: Page Visits by day', [byDay.status, byDay.d?.rows], [200, DAYS.map(({ period, sessions, visitors, pagesPerSession, avgDuration, bounceRate }) => ({ period, sessions, visitors, pagesPerSession, avgDuration, bounceRate }))]);

    // ── 3: Top Blog Posts ──
    const blog = await report('blog-posts', RANGE);
    const post = blog.d?.rows?.[0] || {};
    same('3: Top Blog Posts', [blog.status, blog.d?.rows?.length, post.title, Object.fromEntries(Object.keys(POST).map((k) => [k, post[k]]))], [200, 1, 'Post one', POST]);

    // ── 4: nothing in the range ──
    const none = 'from=2025-01-01&to=2025-01-31';
    const nothing = await Promise.all([report('traffic-over-time', none), report('page-visits', none), report('page-visits', `${none}&group=day`), report('blog-posts', none)]);
    check(nothing.every((r) => r.status === 200 && r.d.rows.length === 0 && Object.values(r.d.summary).every((v) => v === 0)), '4: an empty range answers no rows and zeros', nothing);

    // ── 5: one page, opened with and without a query string, as the site sends it ──
    const visit = crypto.randomUUID();
    const sent = await ask('POST', '/api/analytics/events', {
      context: { anonymousId: crypto.randomUUID(), sessionId: visit, consent: { analytics: true, advertising: false, version: 'v1' }, touch: {}, landingPath: '/faq', geo: { country: 'IN', city: 'Madeupcity' } },
      events: ['/faq', '/faq?utm_source=made-up&ref=1', '/faq#top'].map((p) => ({ id: crypto.randomUUID(), name: 'page_view', at: new Date().toISOString(), path: p, props: {} })),
    });
    const near = (n) => new Date(Date.now() + 330 * 60000 + n * 864e5).toISOString().slice(0, 10);
    const faq = await report('page-visits', `from=${near(-1)}&to=${near(1)}`);
    same('5: a page with and without a query string is one page', [sent.status, faq.d?.rows], [202, [{ path: '/faq', pageViews: 3, sessions: 1, visitors: 1 }]]);

    const [kept] = await q('select min(region) as region, bool_or(to_jsonb(e)::text ~* $2) as city from public.analytics_events e where session_id = $1', [visit, 'city']);
    same('5: the country is kept, the city that came with it is not', kept, { region: 'India', city: false });

    // ── 6: many events, in an environment of their own ──
    await q("delete from public.analytics_events where environment = 'staging'");
    await q(`insert into public.analytics_events (event_id, event_name, occurred_at, environment, anonymous_id, session_id, page_path, props)
             select 'many-' || i, (array['page_view','page_view','ui_click','page_engaged','scroll_depth'])[1 + i % 5],
                    '2026-06-01'::timestamp at time zone 'Asia/Kolkata' + (i / 5) * interval '64.8 seconds' + (i % 5) * interval '7 minutes', 'staging',
                    md5('visitor' || (i / 5) % 25000)::uuid, md5('visit' || i / 5)::uuid,
                    '/' || case when (i / 5) % 3 = 0 then 'blog/' else '' end || 'page-' || (i / 5 + i % 2) % 1205,
                    case when i % 5 = 3 then '{"seconds": 40}'::jsonb else '{}'::jsonb end
               from generate_series(0, 199999) i`);
    await q('analyze public.analytics_events');
    const JUNE = "'2026-06-01', '2026-06-30', 'staging'";
    const timed = async (label, sql) => {
      const [{ 'QUERY PLAN': [plan] }] = await q(`explain (analyze, format json) ${sql}`);
      console.log(`     ${label}: ${Math.round(plan['Execution Time'])} ms`);
      return plan['Execution Time'];
    };
    await timed('mkt_session_stats, there before', `select * from mkt_session_stats(${JUNE})`);
    const times = [];
    for (const grain of ['day', 'week', 'month']) times.push(await timed(`mkt_period_stats by ${grain}`, `select * from mkt_period_stats(${JUNE}, '${grain}')`));
    times.push(await timed('mkt_path_stats, every page', `select * from mkt_path_stats(${JUNE}, '')`));
    times.push(await timed('mkt_path_stats, the blog', `select * from mkt_path_stats(${JUNE}, '/blog/')`));
    check(times.every((ms) => ms < 8000), '6: with 200,000 events each is within the 8 s a question may take', times);
    const [{ wrong, n }] = await q(`
      select count(*)::int as n, count(*) filter (where (p.page_views, p.avg_duration_seconds, p.bounce_rate) is distinct from (s.page_views, s.avg_duration_seconds, s.bounce_rate)
                                                or (p.sessions, p.visitors) is distinct from (c.sessions, c.visitors))::int as wrong
        from mkt_period_stats(${JUNE}, 'day') p
        cross join lateral mkt_session_stats(p.period::date, p.period::date, 'staging') s
        cross join lateral mkt_event_counts(p.period::date, p.period::date, 'staging') c`);
    same('6: each of the 30 days is what mkt_session_stats and mkt_event_counts say of that day', [n, wrong], [30, 0]);
    const [truth] = await q("select count(*)::int as views, count(distinct page_path)::int as pages from public.analytics_events where environment = 'staging' and event_name = 'page_view' and occurred_at < '2026-07-01'::timestamp at time zone 'Asia/Kolkata'");
    const long = await report('page-visits', 'from=2026-06-01&to=2026-06-30&env=staging');
    check(long.status === 200 && truth.pages > 1000 && long.d.rows.length === truth.pages && long.d.rows.reduce((t, r) => t + r.pageViews, 0) === truth.views && long.d.summary.pageViews === truth.views, `6: Page Visits has all ${truth.pages} pages and every view`, [truth, long.status, long.d?.rows?.length, long.d?.summary]);
    const over = await report('traffic-over-time', 'from=2026-06-01&to=2026-06-30&env=staging');
    check(over.status === 200 && over.d.rows.length === 30, '6: Traffic over Time answers', [over.status, over.d]);
    console.log(`     over HTTP: Page Visits ${long.ms} ms, Traffic over Time ${over.ms} ms`);

    // ── 7: the file once more, and who may call them ──
    const made = "select p.oid::regprocedure::text as name, pg_get_functiondef(p.oid) as text, p.proacl::text as rights, p.prosecdef as definer, p.proconfig as config from pg_proc p where p.proname in ('mkt_event_counts', 'mkt_path_stats', 'mkt_path_visitors', 'mkt_period_stats') order by 1";
    const before = await q(made);
    for (const file of MIGRATIONS) await q(fs.readFileSync(file, 'utf8'));
    same('7: 0083 and 0086 once more change nothing', await q(made), before);
    const listed = require('./compare/schema.json').functions.filter((f) => ['mkt_event_counts', 'mkt_path_stats', 'mkt_path_visitors', 'mkt_period_stats'].includes(f.name)).map(({ name, args, returns }) => ({ name, args, returns }));
    same('7: compare/schema.json lists them as they are', listed, await q("select proname as name, pg_get_function_arguments(oid) as args, pg_get_function_result(oid) as returns from pg_proc where proname in ('mkt_event_counts', 'mkt_path_stats', 'mkt_path_visitors', 'mkt_period_stats') order by 1"));
    const may = await q("select has_function_privilege('anon', p.oid, 'execute') as anon, has_function_privilege('authenticated', p.oid, 'execute') as signed, has_function_privilege('service_role', p.oid, 'execute') as koott from pg_proc p where p.proname in ('mkt_event_counts', 'mkt_path_stats', 'mkt_path_visitors', 'mkt_period_stats')");
    same('7: only koott-b may call them', may, Array(4).fill({ anon: false, signed: false, koott: true }));

    // ── 8: Button Clicks and Traffic by Location ──
    const clicked = await report('button-clicks', `${RANGE}&env=development`);
    const line = (target, uniqueClicks, clicks) => ({ element: 'book_now', path: '/', target, visitors: 5, uniqueClicks, clicks });
    same('8: Button Clicks, and one who clicks a button in two places once for that button', [clicked.status, clicked.d?.summary, clicked.d?.buttons, [...(clicked.d?.rows || [])].sort((a, b) => b.clicks - a.clicks)],
      [200, { visitors: 5, uniqueClicks: 5, clicks: 9 }, [{ element: 'book_now', uniqueClicks: 5, clicks: 9 }], [line(null, 3, 5), line('wa.me', 2, 2), line('/service-page/made-up-name', 1, 2)]]);
    const asked = await report('custom', `${RANGE}&env=development&dims=target`);
    check(asked.status === 200 && [clicked, asked].every((r) => !PERSONAL.some((p) => JSON.stringify(r.d).includes(p))), '8: an address that could point to a person is counted and not shown, also in a custom report', asked);
    const places = await report('location', RANGE);
    const place = (country, pageViews, sessions, visitors) => ({ city: null, country, pageViews, sessions, visitors });
    same('8: Traffic by Location, by country', [places.status, places.d?.summary, [...(places.d?.rows || [])].sort((a, b) => (a.country < b.country ? -1 : 1)), places.d?.countries?.map((c) => c.country).sort()],
      [200, { pageViews: 6, sessions: 4, visitors: 3 }, [place('India', 4, 2, 1), place('United Arab Emirates', 2, 1, 1), place('Unknown', 0, 1, 1)], ['India', 'United Arab Emirates']]);

    // ── 9: one who read two posts ──
    const read = await report('blog-posts', `${RANGE}&env=development`);
    same('9: Top Blog Posts counts one who read two posts once', [read.status, read.d?.summary, read.d?.rows?.map((r) => [r.path, r.views, r.visitors])],
      [200, { views: 3, visitors: 2 }, [['/blog/two', 2, 2], ['/blog/one', 1, 1]]]);

    // ── 10: every report, with every option and dimension; the names are read from the code ──
    const names = (file, from, to, pattern) => { const code = fs.readFileSync(path.join(__dirname, '../../controllers', file), 'utf8').split(from)[1].split(to)[0]; return [...code.matchAll(pattern)].map((m) => m[1]); };
    const reports = names('marketingController.js', 'const REPORTS = {', 'async function report(', /^ {2}async '?([\w-]+)'?\(s/gm);
    const ops = names('marketingOpsController.js', 'const REPORTS = {', '};', /^ {2}'?([\w-]+)'?: reports\./gm);
    const offered = (await report('custom', RANGE)).d.available;
    const OPTIONS = {
      'traffic-over-time': ['grain=day', 'grain=week', 'grain=month'], 'page-visits': ['group=page', 'group=day', 'split=device'],
      'traffic-sources': ['last_non_direct', 'last_non_direct_facebook', 'last_non_direct_google', 'first', 'last'].flatMap((m) => [`model=${m}`, `model=${m}&split=device`]),
      'button-clicks': ['split=device'], 'blog-posts': ['split=device'], 'search-queries': ['split=device'],
      'booking-funnel': ['channel=direct&device=mobile', `therapist=${visit}`], journeys: ['stage=3&booked=yes&channel=direct&device=mobile', 'booked=no', `session=${id('s1')}`],
      technical: ['group=home'], realtime: [5, 15, 30, 60].map((m) => `minutes=${m}`),
      custom: [...offered.dimensions.map((d) => `dims=${d}`), ...offered.events.map((e) => `events=${e}`)],
    };
    const targets = [
      ...reports.flatMap((name) => ['', ...(OPTIONS[name] || [])].map((o) => `report/${name}?${RANGE}${o && `&${o}`}`)),
      ...['previous', 'year', 'none'].flatMap((c) => [`highlights?${RANGE}&compare=${c}`, `traffic?${RANGE}&compare=${c}`]),
      ...ops.flatMap((name) => ['all', 'team:ungrouped', `therapist:${visit}`].map((scope) => `ops/${name}?${RANGE}&scope=${scope}`)), 'ops/teams', 'ops/therapists', 'live', 'meta', 'saved',
    ];
    const refused = [];
    for (const target of targets) { const r = await ask('GET', `/api/marketing/${target}`); if (r.status !== 200) refused.push(`${r.status} ${target.replace(RANGE, '')}`); }
    check(reports.length === 15 && ops.length === 7 && !refused.length, `10: all ${targets.length} questions to ${reports.length} reports, ${ops.length} of operations and the other pages answer (${offered.dimensions.length} dimensions, ${offered.events.length} events)`, { reports, ops, refused });
  } finally {
    await koott.stop();
    await world.stop();
  }
}

async function main() {
  const started = Date.now();
  const clients = [];
  const open = async (connectionString) => { const c = new Client({ connectionString, statement_timeout: 60000 }); c.on('error', () => {}); await c.connect(); clients.push(c); return c; };
  run.atEnd(() => { for (const child of running) child.kill('SIGKILL'); });
  try {
    await prove(open);
  } catch (err) {
    check(false, `stopped: ${err.stack}`);
  } finally {
    await Promise.all(clients.map((c) => c.end().catch(() => {})));
    removeDatabase(KIND, run);
    fs.rmSync(run.folder, { recursive: true, force: true });
  }
  console.log(`${failed ? `${failed} FAILED, ` : 'All passed: '}${passed} checks in ${Math.round((Date.now() - started) / 1000)} s`);
  process.exit(failed ? 1 : 0);
}

main();
