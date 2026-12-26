#!/usr/bin/env node
/**
 * Small things a release asks for from inside the network (story 9.2, deploy/release/steps.js):
 *
 *   node scripts/release-task.js knows payments.plan_id    does the database API know this column?
 *   node scripts/release-task.js knows 'redeem_coupon()'   or this function, or a table: payments
 *   node scripts/release-task.js refresh                   the site draws its pages again. In production it also
 *                                                          says the lines of `opened`, which stop nothing
 *   node scripts/release-task.js opened                    was the site ever opened to clients, and does the
 *                                                          database hold therapists and posts to list? Fixed lines
 *   node scripts/release-task.js shown                     does the site show therapists and posts? Reads only
 *
 * `knows` asks for PostgREST's own description, because it is made from what PostgREST has loaded.
 * A plain select of a new column would not do: that name goes to Postgres unread, so it is answered
 * although PostgREST has not loaded the change. It asks again for up to a minute.
 *
 * `opened` says "never" only in production, in a database that began as production's structure, that has no row of
 * an opening, knows of no return, and where nobody can have booked: its copied tables take no writes, or hold no
 * client, session or payment. "Returned": it was opened, and a return to the old system closed those tables
 * again. Everything else, and whatever cannot be read, counts as opened.
 *
 * `shown` is for the night of the switch, before `doors.js bookings open` and after the web addresses have moved:
 * a release may pass without therapists and posts until the opening (deploy/release/steps.js), this never does.
 * It asks the main site of SITE_ADDRESSES and its API as a visitor does, again and again for a minute; when they
 * answer slowly, the last look can take about two minutes more. First /health of both has to be koott's own: until
 * the addresses have moved, the old site answers there, with the same links.
 *
 * Exit 0: yes, or done; `opened`: it is known. Exit 1: not in time, or refused; `shown`: names what is missing.
 * Exit 2, `shown` only: it could not look, which is never good. Prints no address and no key.
 */
const env = require('../config/env');
const { LISTS, ROWS, HOME, SITEMAP, BLOG, rowsIn, slugsIn, pageLists } = require('../utils/siteLists');

const LIMIT_MS = 60 * 1000;
/** Whole lines, always the same, by which a release knows it (deploy/release/steps.js). */
const OPENED_SAYS = Object.freeze({
  never: 'NEVER OPENED. On this database the site was never opened to clients.',
  returned: 'RETURNED. The site was opened to clients on this database, and the old system leads again.',
  opened: 'OPENED. The site was opened to clients on this database.',
  unknown: 'NOT KNOWN whether the site was ever opened to clients. It counts as opened.',
});
const HOLDS_NO = Object.freeze({
  therapists: 'THE DATABASE HOLDS NO THERAPIST that the site should list.',
  posts: 'THE DATABASE HOLDS NO POST that the site should list.',
});
const wait = (ms) => new Promise((r) => { setTimeout(r, ms); });

function has(description, what) {
  if (what.endsWith('()')) return Boolean(description.paths?.[`/rpc/${what.slice(0, -2)}`]);
  const [table, column] = what.split('.');
  const found = description.definitions?.[table];
  return Boolean(found && (!column || found.properties?.[column]));
}

async function knows(what, { limitMs = LIMIT_MS, pauseMs = 1000 } = {}) {
  const { own, url, key } = env.serviceAddresses().database;
  const address = own ? `${url}/` : `${url}/rest/v1/`; // Supabase's own path
  const end = Date.now() + limitMs;
  let last;
  do {
    try {
      const res = await fetch(address, { headers: { apikey: key, authorization: `Bearer ${key}`, accept: 'application/openapi+json' }, signal: AbortSignal.timeout(10000) });
      last = `it answered ${res.status}`;
      if (res.ok && has(await res.json(), what)) return { ok: true, said: `The database API knows ${what}.` };
      if (res.ok) last = 'it answers, but has not loaded the change';
    } catch (_) { last = 'it does not answer'; }
    await wait(pauseMs);
  } while (Date.now() < end);
  return { ok: false, said: `The database API does not know ${what} after ${Math.round(limitMs / 1000)} s: ${last}.` };
}

/** 'never', 'returned', 'opened' or 'unknown', from the new database itself. */
async function openedIn(client) {
  const { rows: [is] } = await client.query(`select to_regclass('public.old_system_handover') is not null as handover,
    to_regclass('production_upgrade.state') is not null and to_regclass('production_upgrade.copy_notes') is not null as upgraded`);
  if (!is.handover) return 'unknown';
  const { rows: [row] } = await client.query('select opened_at as at from public.old_system_handover');
  if (!is.upgraded) return row ? 'opened' : 'unknown';
  const notes = await require('./database-copy/notes').noted(client);
  const { off } = await require('./database-copy/writes').gate(client);
  // A return leaves one of these notes (database-copy/back.js and start.js). back.js writes its own also when Koott
  // stays on the new system and only ends the feed. But each return begins with copy.js close, and nobody can work on
  // the new system while its tables are closed. Both together, and no opening since: the old system leads.
  const ends = [notes.was_opened, notes.returned].filter(Boolean);
  if (ends.length && !off.length && (!row || ends.some((n) => n.at > row.at))) return 'returned';
  if (row || ends.length) return 'opened';
  // Opened in another way than with copy.js open: then people can have booked here.
  if (!off.length) return 'never';
  const { rows: [{ used }] } = await client.query('select exists (select 1 from public.clients) or exists (select 1 from public.sessions) or exists (select 1 from public.payments) as used');
  return used ? 'unknown' : 'never';
}
/** Whether the database holds a row that the site should list: 'therapists' or 'posts' (utils/siteLists.js, ROWS). */
async function holds(client, list) {
  const { table, is, not } = ROWS[list];
  const values = [...Object.values(is), ...Object.values(not())];
  const where = [...Object.keys(is).map((c) => [c, '=']), ...Object.keys(not()).map((c) => [c, '<>'])].map(([c, how], i) => `${c} ${how} $${i + 1}`);
  return (await client.query(`select exists (select 1 from public.${table} where ${where.join(' and ')}) as yes`, values)).rows[0].yes;
}
/** → { is, said }: the line of OPENED_SAYS, and one of HOLDS_NO for each list that the database has nothing for. */
async function openedSays({ Client = require('pg').Client } = {}) {
  const unknown = { is: 'unknown', said: OPENED_SAYS.unknown };
  if (env.koottEnv() !== 'production' || !env.DATABASE_URL) return unknown;
  // Short, because a release's `refresh` waits for it.
  const client = new Client({ connectionString: env.DATABASE_URL, application_name: 'koott-release', connectionTimeoutMillis: 5000, statement_timeout: 4000, query_timeout: 5000 });
  client.on('error', () => {});
  try {
    await client.connect();
    const is = await openedIn(client);
    const lines = [OPENED_SAYS[is]];
    for (const list of Object.keys(HOLDS_NO)) if (!(await holds(client, list))) lines.push(HOLDS_NO[list]);
    return { is, said: lines.join('\n') };
  } catch (_) { return unknown; } finally { await client.end().catch(() => {}); }
}
async function opened() {
  const { is, said } = await openedSays();
  return { ok: is !== 'unknown', said };
}

async function refresh() {
  const { revalidateTags, TAGS, NO_FRONT } = require('../utils/revalidate');
  const [r, is] = await Promise.all([revalidateTags([...TAGS]), env.koottEnv() === 'production' ? openedSays() : null]);
  if (r.status === 200) return { ok: true, said: `The site draws its pages again.${is ? `\n${is.said}` : ''}` };
  if (r.reason === NO_FRONT) return { ok: false, said: `The site was not told to draw its pages again: ${NO_FRONT}. Store the output SiteAddress of the stack front as release/site-front, and release again (infra/README.md).` };
  return { ok: false, said: `The site did not take the call to draw its pages again: ${r.status || r.reason || r.error}.` };
}

/** A visitor's question. { status: 0 } when nobody answers. */
async function visit(address) {
  try {
    const res = await fetch(address, { redirect: 'manual', signal: AbortSignal.timeout(15000) });
    return { status: res.status, text: await res.text() };
  } catch (_) { return { status: 0, text: '' }; }
}
const answered = ({ status }) => (status ? `answered ${status}` : 'did not answer');
/** koott-b and koott-f name their commit there. Wix and the old programs do not in this way. */
const isOurs = ({ status, text }) => { try { const b = JSON.parse(text); return status === 200 && b.status === 'ok' && /^([0-9a-f]{7}|unknown)$/.test(b.commit); } catch (_) { return false; } };

/** One look at both lists. { missing, blind }: what is not there, and what could not be looked at. */
async function lookAtLists(at) {
  const ask = (app, where) => visit(`${at[app]}${where}`);
  const [missing, blind] = [[], []];
  for (const [app, name] of [['site', 'the site'], ['api', 'the API']]) {
    if (!isOurs(await ask(app, '/health'))) blind.push(`${name}: its address does not lead to the new one, or that is not healthy`);
  }
  if (blind.length) return { missing, blind };
  const look = async (list, page, drawn) => {
    const answer = await ask('api', list.api);
    if (answer.status !== 200 || !rowsIn(answer.text, list.key)) { blind.push(`the API's list of ${list.one}s could not be read (it ${answered(answer)})`); return; }
    const slugs = slugsIn(answer.text, list.key);
    if (!slugs.length) { missing.push(`the API lists no ${list.one}`); return; }
    const seen = drawn || await ask('site', page.path);
    if (seen.status !== 200) blind.push(`${page.name} could not be read (it ${answered(seen)})`);
    else if (!pageLists(seen, slugs, list.link)) missing.push(`${page.name} lists no ${list.one}`);
  };
  await look(LISTS.therapists, HOME);
  // Empty on purpose while search engines may not list the site: then the blog page has to show the posts.
  const sitemap = await ask('site', SITEMAP.path);
  if (sitemap.status === 200 && /<urlset[\s/>]/.test(sitemap.text) && !sitemap.text.includes('<loc>')) await look(LISTS.posts, BLOG);
  else await look(LISTS.posts, SITEMAP, sitemap);
  return { missing, blind };
}

/** → { code, said }. Asked again for a while: the site draws a page anew only after somebody asked for it. */
async function shown({ limitMs = LIMIT_MS, pauseMs = 3000 } = {}) {
  let at = null;
  try { at = require('../utils/sites').parseSites(env.SITE_ADDRESSES).find((s) => s.role === 'main'); } catch (_) { /* said below */ }
  if (!at) return { code: 2, said: 'COULD NOT LOOK: the settings do not say where the site and its API are (SITE_ADDRESSES).' };
  const end = Date.now() + limitMs;
  for (;;) {
    const { missing, blind } = await lookAtLists(at);
    if (!missing.length && !blind.length) return { code: 0, said: 'The site shows therapists and posts.' };
    if (Date.now() >= end) return { code: blind.length ? 2 : 1, said: [...blind.map((b) => `COULD NOT LOOK: ${b}.`), ...missing.map((m) => `MISSING: ${m}.`)].join('\n') };
    await wait(pauseMs);
  }
}

async function main([what, arg]) {
  const does = { knows: () => arg && knows(arg), refresh, opened, shown }[what];
  const run = async () => {
    // Never 1 for `shown`: that says somebody looked and something is missing.
    try { return await does(); } catch (err) { return { code: what === 'shown' ? 2 : 1, said: `${what === 'shown' ? 'COULD NOT LOOK: ' : ''}something unexpected happened (${err.name}).` }; }
  };
  const r = (does && await run()) || { ok: false, said: "Usage: node scripts/release-task.js knows <table.column | table | 'function()'> | refresh | opened | shown" };
  console.log(r.said);
  process.exitCode = r.code ?? (r.ok ? 0 : 1);
}

if (require.main === module) main(process.argv.slice(2));

module.exports = { has, knows, refresh, opened, openedIn, openedSays, shown, OPENED_SAYS, HOLDS_NO, main };
