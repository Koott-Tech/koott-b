#!/usr/bin/env node
/**
 * Closing the old database for writing and opening it again (story 2.3). It never changes a right: it reads, and
 * prints the lines a person pastes into Supabase's SQL window. What closed means: scripts/database-copy/oldSide.js.
 *
 *   node scripts/switch/old-side.js look
 *        is it closed? It also tries: as each role of the old system's API a write in every table that names no
 *        row, rolled back. Then it lists what else could write, such as in auth and storage.
 *        Run it days before too: it then only reads (nothing is tried, in a transaction that can only read), names what
 *        will stand in the way on the night, and tells what the server lets us know about versions, owners and rights
 *   node scripts/switch/old-side.js lines --keep=<place> [--files-go-on]
 *        before the closing, the same night: makes both blocks from the rights as they are now, saves the
 *        one that opens again in a file, reads that back, and prints the one that closes, last and alone. It never
 *        writes over an earlier file. It refuses when one of the two locks is on already (that file would give back
 *        "closed"), and when something would keep the database open although the lines were pasted: it names all of it. --files-go-on: Supabase Storage still
 *        takes new files (STORAGE_MODE=both), because the first lock is put on two logins and not on the database
 *   node scripts/switch/old-side.js show close|open --keep=<place>
 *        prints one block of that file, to paste. For the opening the old database need not be reached
 *   node scripts/switch/old-side.js same --keep=<place>
 *        after the opening: are the rights what the file says they were?
 *
 *   --keep=s3:file-copy-reports/<name>   the private bucket of the new system: for the night, because it is there also
 *                                        when the laptop is gone. Or a folder on this disk
 *   --allow-production                   needed for production, by the rules of scripts/migrate.js
 *
 * Settings: OLD_DATABASE_URL, as sides.js describes it: with the login that will paste the lines (`postgres`). While
 * somebody is signed in as koott_sender, look also reads DATABASE_URL, the new side: does a way back run?
 *
 * Exit codes: look 0 closed, 1 not closed; lines and show 0 printed, 1 refused, nothing saved, no line printed; same
 * 0 the same, 1 not; any of them 2 when it could not look, so nothing is known.
 * Printed: names of tables, functions, roles and rights. Never a password or what a row says.
 */
const { Client: PgClient } = require('pg');
const { describeTarget } = require('../migrate');
const settings = require('../../config/env');
const { problems, connect, leave, safeError, Say } = require('../database-copy/sides');
const { API, STORAGE, command, neither, allowed, readState, linesOf, fileOf, readFile, stillOpen, lasting, openAgain } = require('../database-copy/oldSide');

const FILE = 'old-side-open-again.sql';
const USAGE = 'Usage: old-side.js look | lines --keep=<place> [--files-go-on] | show close|open --keep=<place> | same --keep=<place>   (production: --allow-production)';

function parseArgs(argv) {
  const [mode, ...rest] = argv;
  const args = { mode, keep: null, block: null, files: false, allowProduction: false };
  for (const a of rest) {
    if (a === '--allow-production') args.allowProduction = true;
    else if (a === '--files-go-on' && mode === 'lines') args.files = true;
    else if (/^--keep=./.test(a) && mode !== 'look') args.keep = a.slice('--keep='.length);
    else if (['close', 'open'].includes(a) && mode === 'show') args.block = a;
    else throw new Say(`unknown argument ${a}. ${USAGE}`);
  }
  if (!['look', 'lines', 'show', 'same'].includes(mode) || (mode !== 'look' && !args.keep) || (mode === 'show' && !args.block)) throw new Say(USAGE);
  if (args.keep?.startsWith('s3:') && !require('../file-copy/papers').IN_S3.test(args.keep)) throw new Say('in S3 the place is --keep=s3:file-copy-reports/<name>');
  return args;
}

/** What the rights do not say: for a person, and no reason to call the database open. */
async function alsoWrites(old, out, whole) {
  const list = async (sql) => (await old.query(sql)).rows.map((r) => r.is);
  const print = (what, rows, none) => out(rows.length ? `${what}: ${rows.join('; ')}` : none);
  print('Outside public the API\'s roles may write in', await list(`select n.nspname || ' (' || count(distinct c.oid) || ' tables)' as is from pg_class c join pg_namespace n on n.oid = c.relnamespace join pg_roles r on r.rolname in (${API.map((r) => `'${r}'`).join(', ')})
    where c.relkind in ('r', 'p') and n.nspname not in ('public', 'pg_catalog', 'information_schema') and n.nspname !~ '^pg_' and has_schema_privilege(r.oid, n.oid, 'USAGE') and has_table_privilege(r.oid, c.oid, 'INSERT, UPDATE, DELETE') group by n.nspname order by 1`),
  'Outside public the API\'s roles may write in no table.');
  out('  Only the first lock on the whole database holds those. No booking stands there: files (storage) and sign-ins with Google (auth).');
  if ((await list(`select rolname::text as is from pg_roles where rolname = '${STORAGE}'`)).length) out(`New files (Supabase Storage): ${whole ? 'REFUSED by the first lock, which is on the whole database, once Storage connects anew' : 'still taken'}.`);
  print('Triggers outside public that write with their owner\'s rights', await list(`select distinct t.tgrelid::regclass || ' calls ' || p.oid::regprocedure as is from pg_trigger t join pg_proc p on p.oid = t.tgfoid join pg_class c on c.oid = t.tgrelid
    where not t.tgisinternal and p.prosecdef and c.relnamespace not in ('public'::regnamespace, 'pg_catalog'::regnamespace) order by 1`), 'No trigger outside public writes with its owner\'s rights.');
}

/** The file: { read, write }. */
function placeOf(keep, env) {
  const store = require('../file-copy/papers').openStore({ dir: keep, inImage: ['staging', 'production'].includes(settings.koottEnv(env)) });
  const plain = async (work) => { try { return await work(); } catch (err) { throw new Say(err.message); } }; // its own words, without a secret
  return { read: () => plain(() => store.read(FILE)), write: (text) => plain(async () => { await store.ready(); return store.write(FILE, text); }) };
}

const numbered = (list) => list.map((l, i) => `(${i + 1}) ${l}`).join('; ');

const RUN = {
  async look({ old, out, args, runs }) {
    if (await neither(old)) await old.query('begin read only'); // its end: leave()
    const { why, how, whole, locks, sender } = await stillOpen(old, runs);
    out(how);
    await alsoWrites(old, out, whole);
    if (why && !locks[0] && !locks[1]) {
      const state = await readState(old, { files: true });
      (await allowed(old, state)).forEach((l) => out(l));
      const inTheWay = await lasting(old, state);
      out(inTheWay.length ? `WILL STAND IN THE WAY of the closing. Settle it before that night (ANSWERS.md, 22): ${numbered(inTheWay)}.` : 'Nothing will stand in the way of the closing, as things are now.');
      out('NOT CLOSED: neither of the two locks is on, as on every day before the closing.');
      return 1;
    }
    if (why && locks[0] !== locks[1]) out(`ONLY ONE OF THE TWO LOCKS IS ON: ${locks[0] ? 'new sessions only read, but the API\'s roles still have the right to write' : 'the rights are gone, but new sessions are not read-only'}. The block CLOSE does both or nothing: paste it again, all of it, and run ${command('look', { production: args.allowProduction })}. Still the same: call the builder. A table that Supabase itself made after the closing brings its own rights, and no pasting takes those away.`);
    out(why ? `NOT CLOSED: ${why}.` : `CLOSED: both locks are on. Only this login${sender ? ', koott_sender' : ''} and Supabase itself can write in the tables.`);
    return why ? 1 : 0;
  },
  async lines({ old, out, args, place }) {
    const state = await readState(old, { files: args.files, run: { keep: args.keep, production: args.allowProduction } });
    const tables = new Set(state.rights.filter((r) => ['table', 'column'].includes(r.kind)).map((r) => r.name)).size;
    if (await place.read() !== null) throw new Say(`there is a file already: ${FILE}. It says what the rights were before an earlier closing, so it is never written over. To open again: ${command('show open', { keep: args.keep, production: args.allowProduction })}. If that night is over and the database is open again: another name for --keep`);
    if (Object.values(state.readOnly).some((v) => /^(on|true|yes|1)$/i.test(v || ''))) throw new Say('the first lock is on already, so this is not the state to give back. Nothing was saved');
    const { rows: [api] } = await old.query(`select count(*)::int as n from pg_roles where rolname in (${API.map((r) => `'${r}'`).join(', ')})`);
    if (api.n && !state.rights.some((r) => r.kind === 'table' && API.includes(r.to))) throw new Say('the API\'s roles have no right to write in any table, so the second lock seems to be on already, and this is not the state to give back. Nothing was saved');
    const inTheWay = await lasting(old, state);
    if (inTheWay.length) throw new Say(`the lines alone would not close it, because of ${numbered(inTheWay)}. Settle that first (ANSWERS.md, 22). Nothing was saved, and no line is printed`);
    const { close, later } = linesOf(state);
    const at = await place.write(fileOf(state));
    const saved = await place.read();
    if (saved !== fileOf(state)) throw new Say('the file does not read back as it was written. Do not close anything');
    out(`Saved: ${at}: what opens it again. ${state.rights.length} rights in ${tables} tables. Before you close: ${command('show open', state.run)}, and keep that block in Supabase's SQL window too, as a snippet of its own. After that, to close: ${command('show close', state.run)}, so that the block that closes is the last one on the screen.`);
    later.forEach((l) => out(`Not in the lines, because ${state.user} may not change it: tables made later by somebody else come with: ${l} look finds such a table.`));
    out('To close, paste everything below this line, all of it, and run it once. Success in the window proves nothing, only look does. Without its last two lines it changes nothing and still says success.\n');
    out(close);
    return 0;
  },
  async show({ out, args, saved }) { out(saved[args.block]); return 0; },
  async same({ old, out, saved }) {
    const { why, without } = await openAgain(old, saved.state);
    if (without.length) out(`GONE since then, so nothing could be given back there: ${without.join(', ')}.`);
    out(why ? `NOT THE SAME: ${why}.` : `THE SAME: ${without.length ? 'but for that, ' : ''}all ${saved.state.rights.length} rights and settings are as they were on ${saved.state.at} (UTC).`);
    return why ? 1 : 0;
  },
};

/** Whether a way back runs, as the new database says it; null when it is not set or does not answer. Only read. */
async function askNew(env, Client) {
  if (!env.DATABASE_URL) return null;
  let fresh;
  try {
    fresh = await connect(env.DATABASE_URL, { Client, limitMs: 20e3 });
    return await require('../database-copy/waiting').wayBackRuns(fresh);
  } catch { return null; } finally { if (fresh) await leave(fresh); }
}

async function run({ argv, env, out, Client = PgClient }) {
  let old;
  try {
    const args = parseArgs(argv);
    const place = args.keep && placeOf(args.keep, env);
    let saved = null;
    if (['show', 'same'].includes(args.mode)) {
      const text = await place.read();
      if (text === null) throw new Say(`there is no ${FILE} in that place`);
      saved = readFile(text);
    }
    if (args.mode !== 'show') {
      const refused = problems({ env, allowProduction: args.allowProduction, needs: ['OLD_DATABASE_URL'] });
      if (refused.length) { refused.forEach((r) => out(`Refusing: ${r}`)); return 2; }
      out(`Old side: ${describeTarget(env.OLD_DATABASE_URL)}. Nothing is changed here.`);
      old = await connect(env.OLD_DATABASE_URL, { Client, limitMs: 120e3 });
    }
    return await RUN[args.mode]({ old, out, args, place, saved, runs: () => askNew(env, Client) });
  } catch (err) {
    if (err instanceof Say && argv[0] === 'lines' && old) { out(`REFUSED: ${err.message}.`); return 1; }
    out(`Could not look, so nothing is known: ${safeError(err)}`);
    return 2;
  } finally { if (old) await leave(old); }
}

module.exports = { run, parseArgs, FILE };

if (require.main === module) {
  require('dotenv').config({ path: require('path').join(__dirname, '..', '..', '.env'), quiet: true });
  run({ argv: process.argv.slice(2), env: process.env, out: (line) => console.log(line) }).then((code) => { process.stdout.write('', () => process.exit(code)); });
}
