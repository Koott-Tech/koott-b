#!/usr/bin/env node
/**
 * The OLD SIDE of the copy trial (story 10.1): turns an empty Supabase project into one with production's structure and
 * made-up rows, so that the copy from Supabase to Amazon can be tried before the live database is ever touched. The
 * whole trial, step by step: TRIAL.md beside this file. Run by a person on a Mac; it is not in koott-b's image.
 *
 *   KOOTT_ENV=demo node scripts/copy-trial/old-side.js <command>
 *
 *   status                 what stands there, what the project allows, and what nobody can see from here. Of a
 *                          project that `fill` made it also tries whether changes can be streamed: one slot, for a moment
 *   fill [small|full]      production's 41 tables, and made-up rows in each. small (when nothing is said): about 500
 *                          rows. full: production's numbers of 22 December, about 56,000. All of it or nothing
 *   write [--minutes=5]    goes on writing: new, changed and deleted rows, a long transaction, updates of many rows.
 *                          Ctrl-C ends it properly. At its end it says how many of each
 *   empty                  shows what it would take away. `empty --yes` does it: the tables that `fill` made, by name,
 *                          and nothing else
 *
 * The address of the trial project is asked for and not shown, or read from TRIAL_DATABASE_URL. Never from .env, never
 * from OLD_DATABASE_URL, and never from the command line, where other programs can read it.
 *
 * It refuses, before it connects, what address.js names: every production project, Koott's demo, everything that is
 * not plainly a Supabase project. Then it only reads, and refuses a database that says it is something else, holds
 * anything that `fill` did not make, or holds an address that could receive mail; `write` and `empty` also one
 * without the mark that `fill` left there. No word switches any of this off.
 *
 * Exit code: 0 done; 1 not done, or only shown; 2 refused, nothing was changed. status: 1 when it is not for the trial,
 * or no copy can start there; its last line then says why.
 * Printed: numbers and names of tables. Never the address, a password, or what a row says.
 */
const { Client: PgClient } = require('pg');
const { Say, q, connect, leave, safeError } = require('../database-copy/sides');
const { loadProduction, readStructure, unlike, withAssumedDefaults } = require('../production-upgrade/structure');
const { statements } = require('../production-upgrade/rebuild');
const { where, theAddress } = require('./address');
const { MARK, SAYS, look, copyLeft, server, one, rowsOf } = require('./look');
const { SIZES, fillRows, writeRows } = require('./rows');

const USAGE = 'Say: status | fill [small|full] [--other-sort-order] | write [--minutes=5] | empty [--yes]';
const SORT_WORD = '--other-sort-order';
const API = ['anon', 'authenticated', 'service_role'];
const few = (list) => `${list.slice(0, 5).join(', ')}${list.length > 5 ? ` and ${list.length - 5} more` : ''}`;

/** What was typed, or null. It is never repeated: it could be the address. */
function readWords([command, ...rest]) {
  const words = { command };
  for (const w of rest) {
    if (command === 'fill' && Object.keys(SIZES).includes(w) && !words.size) words.size = w;
    else if (command === 'fill' && w === SORT_WORD) words.sort = true;
    else if (command === 'empty' && w === '--yes') words.yes = true;
    else if (command === 'write' && /^--minutes=([1-9]|[1-5][0-9]|60)$/.test(w)) words.minutes = Number(w.slice(10));
    else return null;
  }
  return Object.hasOwn(COMMANDS, command || '') ? words : null;
}

class Refused extends Say {}
const refuse = (why) => { throw new Refused(why); };

/** What the database itself says against this command. `needs`: 'empty' or 'made'. */
function check(is, needs) {
  if (is.mark && is.mark !== 'demo') refuse(`this database says that it is ${is.mark}`);
  if (needs === 'empty' && is.made) refuse('it is filled already. For another round: empty, then fill');
  if (needs === 'made' && !is.made) refuse('it does not have the mark that fill leaves, so it is not the database of the copy trial');
  if (is.things.length) refuse(`it holds what fill did not make: ${few(is.things)}`);
  if (is.people) refuse(`${is.people} address(es) in it do not end in .invalid, so they can belong to real people`);
  if (needs === 'empty' && is.elsewhere.length) refuse(`somebody uses this project: ${is.elsewhere.join(', ')}. The trial needs a new, empty one`);
}

async function inOne(client, how, work) {
  await client.query(`begin ${how}`);
  try { const answer = await work(); await client.query('commit'); return answer; } catch (err) { await client.query('rollback').catch(() => {}); throw err; }
}
const reading = (client, work) => inOne(client, 'read only', work);
/** One such command at a time; it waits 5 seconds at most for a table, and has no time limit of the server's. */
const writing = (client, work) => inOne(client, '', async () => {
  await client.query("set local lock_timeout = '5s'");
  await client.query('set local statement_timeout = 0');
  await client.query("select set_config('search_path', 'public, extensions', true)");
  if (!(await one(client, `select pg_try_advisory_xact_lock(hashtextextended('${MARK}', 0)) as yes`)).yes) throw new Say('another fill or empty is at work there');
  return work();
});

const sorts = (s) => `${s.provider === 'i' ? 'ICU ' : ''}${s.locale}, ${s.encoding}`;

async function fill({ client, words, out }) {
  const { production } = withAssumedDefaults(loadProduction());
  const size = words.size || 'small';
  const before = await reading(client, async () => { check(await look(client), 'empty'); return { ...await readStructure(client), ...await server(client) }; });
  if (before.sort_order.encoding !== 'UTF8') refuse(`it keeps text as ${before.sort_order.encoding}, production as UTF8`);
  if (sorts(before.sort_order) !== sorts(production.sort_order) && !words.sort) {
    refuse(`this project sorts text by ${sorts(before.sort_order)}, production by ${sorts(production.sort_order)}, and rebuild.js would refuse it. Supabase sets that when it makes a project, and it cannot be changed. The copy finds each row by its id, not by its place, so the trial can go on: the same command with ${SORT_WORD} behind it. Write this line down for the report`);
  }
  const started = Date.now();
  const n = await writing(client, async () => {
    check(await look(client), 'empty');
    const { had } = await one(client, "select exists (select 1 from pg_extension where extname = 'pg_trgm') as had");
    for (const sql of statements(production)) await client.query(sql);
    const wrong = unlike(production, await readStructure(client)).filter((line) => !/^(missing|not in production): sort order |^not in production: function rls_auto_enable\(\)$/.test(line));
    if (wrong.length) throw new Say(`the structure did not become production's: ${few(wrong)}`);
    const api = (await rowsOf(client, 'select rolname::text as r from pg_roles where rolname = any($1)', [API])).map((r) => r.r);
    // Supabase's usual rights, which a newer project no longer gives by itself. Closing the old side is tried on them.
    if (api.length) await client.query(`grant all on ${production.tables.map((t) => `public.${q(t.name)}`).join(', ')} to ${api.join(', ')}`);
    const rows = await fillRows(client, production, size);
    const tables = Object.fromEntries((await rowsOf(client, "select relname::text as t, oid::text as oid from pg_class where relnamespace = 'public'::regnamespace and relkind = 'r' and relname = any($1)", [production.tables.map((t) => t.name)])).map((r) => [r.t, r.oid]));
    await client.query(`create schema ${MARK}`);
    await client.query(`comment on schema ${MARK} is '${SAYS}'`);
    await client.query(`create table ${MARK}.made (one boolean primary key default true check (one), says jsonb not null)`);
    await client.query(`insert into ${MARK}.made (says) values ($1)`, [JSON.stringify({ tables, size, rows, extension: !had, next: 1 })]);
    check(await look(client), 'made');
    return rows;
  });
  await client.query(`analyze ${production.tables.map((t) => `public.${q(t.name)}`).join(', ')}`);
  out(`Filled: ${production.tables.length} tables, the same as production's, and ${n} made-up rows (${size}), in ${Math.round((Date.now() - started) / 1000)} seconds.`);
  if (before.wal !== 'logical') out(`BUT the copy cannot start here: wal_level is ${before.wal}, not logical.`);
  return 0;
}

async function write({ client, words, out, open, stopped, ms = (words.minutes || 5) * 60000 }) {
  const made = await reading(client, async () => { const is = await look(client); check(is, 'made'); return is.made; });
  const { rows: [{ run }] } = await client.query(`update ${MARK}.made set says = jsonb_set(says, '{next}', to_jsonb((says->>'next')::int + 1)) where one returning (says->>'next')::int - 1 as run`);
  const count = { added: 0, changed: 0, deleted: 0, givenUp: 0, staff: 0, long: null, many: [] };
  out(`Writing for ${Math.round(ms / 6000) / 10} minutes. Ctrl-C ends it properly.`);
  try {
    await writeRows({ open, size: made.size, from: run * 1000000, ms, count, stopped });
  } finally {
    out(`Written: ${count.added} rows new, ${count.changed} changed, ${count.deleted} deleted.`);
    out(`  as staff do, a therapist, a plan and a line of the price list, one new and one changed of each: ${count.staff === 6 ? 'done' : 'NOT DONE'}.`);
    out(`  among them a transaction of ${count.long ? `${count.long.rows} rows that was open for ${count.long.seconds} seconds` : 'many rows: NOT DONE'}; updates of many rows at once: ${count.many.join(', ') || 'NOT DONE'}. Given up again: ${count.givenUp} rows, which must not arrive.`);
  }
  return 0;
}

async function empty({ client, words, out }) {
  const takes = async () => {
    const is = await look(client);
    check(is, 'made');
    const left = await copyLeft(client);
    if (left.length) refuse(`something of a copy still stands here: ${few(left)}. First, on the beta: copy remove --next, and what TRIAL.md says for the way back`);
    return is.made;
  };
  const seen = await reading(client, async () => {
    const made = await takes();
    let rows = 0;
    for (const t of Object.keys(made.tables)) rows += (await one(client, `select count(*)::int as n from public.${q(t)}`)).n;
    return { made, rows };
  });
  const tables = Object.keys(seen.made.tables).sort();
  if (!words.yes) {
    out(`Would take away ${tables.length} tables with ${seen.rows} made-up rows: ${tables.join(', ')}.`);
    out(`And the mark of this command${seen.made.extension ? ', and the extension pg_trgm, which fill added' : ''}. Nothing was changed. To do it: the same command with --yes`);
    return 1;
  }
  await writing(client, async () => {
    const made = await takes(); // as they are now, with this transaction's eyes
    // Without cascade: whatever else hangs on one of them stops it all, and nothing is gone.
    await client.query(`drop table ${Object.keys(made.tables).map((t) => `public.${q(t)}`).join(', ')} restrict`);
    if (made.extension) await client.query('drop extension pg_trgm restrict');
    await client.query(`drop table ${MARK}.made restrict`);
    await client.query(`drop schema ${MARK} restrict`);
  });
  const is = await reading(client, () => look(client));
  if (is.made || is.things.length) throw new Say(`it is not empty: ${few(is.things)}`);
  out(`Emptied, and looked at again: ${tables.length} tables with ${seen.rows} rows are gone, and nothing of fill is left.`);
  return 0;
}

/** Whether changes can be streamed at all: a slot for a moment, which would go with this session in any case. */
async function trySlot(client) {
  const name = 'koott_trial_try';
  await client.query("set statement_timeout = '10s'");
  try {
    await client.query('select pg_create_logical_replication_slot($1, \'pgoutput\', true)', [name]);
    await client.query('select pg_drop_replication_slot($1)', [name]);
    return { says: 'WORKS: a slot was made, and taken away at once' };
  } catch (err) {
    if (err.code === '57014') return { says: 'not told: another transaction was open for more than 10 seconds. Ask again when write has ended' };
    return { says: `REFUSED (${safeError(err)})`, refused: true };
  } finally { await client.query('reset statement_timeout').catch(() => {}); }
}

/** Which kinds of address the direct name has: { four, six }, each true, false or null for not told. */
async function lookUp(host, dns = require('dns').promises) {
  const has = (ask) => ask.then((all) => all.length > 0, (err) => (['ENODATA', 'ENOTFOUND'].includes(err.code) ? false : null));
  const [four, six] = await Promise.all([has(dns.resolve4(host)), has(dns.resolve6(host))]);
  return { four, six };
}

async function status({ client, place, out, names = lookUp }) {
  const { is, may, left, rows, sort } = await reading(client, async () => {
    const found = await look(client);
    let sum = 0;
    for (const t of Object.keys(found.made?.tables || {})) if (!found.things.includes(`table ${t}`)) sum += (await one(client, 'select case when to_regclass($1) is null then 0 else (xpath(\'/row/n/text()\', query_to_xml(format(\'select count(*) as n from %s\', to_regclass($1)), false, true, \'\')))[1]::text::int end as n', [`public.${q(t)}`])).n;
    return { is: found, may: await server(client), left: await copyLeft(client), rows: sum, sort: sorts((await readStructure(client)).sort_order) };
  });
  const wrong = (needs) => { try { check(is, needs); return null; } catch (err) { return err.message; } };
  const bad = wrong(is.made ? 'made' : 'empty');
  const stops = []; // why no copy can start here
  if (bad) out(`NOT FOR THE TRIAL: ${bad}.`);
  else out(is.made ? `Filled (${is.made.size}): ${Object.keys(is.made.tables).length} tables, ${rows} rows. Everything in it was made up here.` : 'Empty: it can be filled.');
  out(`Of a copy: ${left.length ? few(left) : 'nothing stands here'}.`);
  out('What this project allows:');
  out(`  Postgres ${may.version}, sorts text by ${sort}, holds ${may.size}`);
  out(`  change records (wal_level): ${may.wal}${may.wal === 'logical' ? '' : '. The copy needs logical'}`);
  if (may.wal !== 'logical') stops.push(`wal_level is ${may.wal}, not logical`);
  out(`  slots: ${may.slots - may.used} of ${may.slots} free; senders: ${may.senders - may.sending} of ${may.senders} free. The first load needs 4 of each`);
  // While a copy stands, some of them are its own.
  if (!left.length && (may.slots - may.used < 4 || may.senders - may.sending < 4)) stops.push('fewer than 4 slots or senders are free');
  out(`  kept for a copy that stands still: ${may.keeps === '-1' ? 'without a limit' : may.keeps}`);
  out(`  the login ${may.login}: ${may.may || may.super ? 'may make the login of the copy' : 'MAY NOT make the login of the copy (it needs CREATEROLE, REPLICATION and BYPASSRLS)'}`);
  if (!may.may && !may.super) stops.push(`the login ${may.login} may not make the login of the copy`);
  let stream = { says: 'not tried. Ask again after fill' };
  if (is.made && !bad) stream = left.some((l) => l.startsWith('the slot')) ? { says: 'a slot of the copy stands, so it works' } : await trySlot(client);
  out(`  streaming changes: ${stream.says}`);
  if (stream.refused) stops.push('it refuses to stream changes');
  if (place.direct) {
    const { four, six } = await names(place.direct);
    const word = (yes) => (yes === null ? 'not told' : yes ? 'yes' : 'no');
    out(`  its direct address: IPv6 ${word(six)}, IPv4 ${word(four)}${six && four === false ? '. So Amazon\'s database reaches it only with databaseCopyWayOut on' : ''}`);
  }
  out('What nobody can see from here: whether Amazon\'s database gets to that direct address (copy start says it), and in Supabase\'s window: the plan, the limit of its disk, and whether the project is put to sleep when nobody uses it.');
  if (stops.length) out(`NO COPY CAN START HERE: ${stops.join('; ')}.`);
  return bad || stops.length ? 1 : 0;
}

const COMMANDS = { status, fill, write, empty };

/** `ask`, `Client`, `names`, `ms` are given by the tests and the proof. */
async function run({ argv, env, out, ask, Client = PgClient, names, ms, onStop = () => {} }) {
  const words = readWords(argv);
  if (!words) { out(`${USAGE}. Nothing was done. (What was typed is not repeated; an address never belongs into the command.)`); return 2; }
  let client = null;
  try {
    // Asked before the address is, so that nobody types it into the wrong window.
    const early = where({ env, address: 'postgresql://x' });
    if (/^KOOTT_ENV/.test(early.refusal)) refuse(early.refusal);
    const { refusal, url, place } = where({ env, address: await theAddress({ env, ask }) });
    if (refusal) refuse(refusal);
    out(`${words.command}: ${place.name}`);
    client = await connect(url, { Client });
    let told = false;
    onStop(() => { told = true; });
    const open = async () => { const c = await connect(url, { Client }); return { client: c, close: () => leave(c) }; };
    return await COMMANDS[words.command]({ client, words, out, place, open, stopped: () => told, ...(names && { names }), ...(ms && { ms }) });
  } catch (err) {
    if (err instanceof Refused) { out(`REFUSED: ${err.message}. Nothing was changed.`); return 2; }
    out(`Not done: ${err instanceof Broken ? err.message : safeError(err)}. ${words.command === 'write' ? 'What was written before stays.' : 'It is all or nothing: status says what stands there.'}`);
    return 1;
  } finally { if (client) await leave(client); }
}

/** The keyboard was left, or there is none. */
class Broken extends Error {}
const atKeyboard = (question) => require('../beta/settings').typed(question).catch(() => { throw new Broken('the address was not typed. This needs a person at a keyboard, or TRIAL_DATABASE_URL'); });

module.exports = { run, readWords, check, lookUp, USAGE };

if (require.main === module) {
  // No .env: what stands there may belong to another database.
  run({ argv: process.argv.slice(2), env: process.env, out: (line) => console.log(line), ask: atKeyboard, onStop: (stop) => ['SIGINT', 'SIGTERM'].forEach((s) => process.on(s, stop)) }).then((code) => process.exit(code));
}
