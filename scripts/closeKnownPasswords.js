#!/usr/bin/env node
/**
 * Closes the password of accounts that use one koott-b does not accept (story 5.10).
 * The list is the secret setting KNOWN_PASSWORD_RULES (utils/knownPasswords), as for the sign-in.
 *
 *   node scripts/closeKnownPasswords.js                      dry run: counts, changes nothing
 *   node scripts/closeKnownPasswords.js --apply              closes them
 *     --workers <n>          threads for the slow checks (default: this machine's cores less one, 8 at most)
 *     --restart              from the beginning, not from where a stopped run came to
 *     --allow-production     needed with KOOTT_ENV=production; the user's own act (AD-22)
 *
 * It prints counts per kind of account and nothing about anybody: no email, name, id, hash or
 * password. It first says how many checks there are and how long they take: each is slow on purpose.
 *
 * A closed account keeps everything but its password: its sign-ins so far, reset codes and reset
 * links end; Google sign-in, "Forgot password" and a new password from staff work. Only a hash that
 * is still the one that was checked is closed (close_known_password, migration 0065), so a password
 * its owner changes meanwhile stays.
 *
 * It works through every row in the order of its id, STEP at a time. Ctrl+C ends it after the step
 * at hand; the next --apply goes on from there. Run it again after a rule was added: with other
 * rules it starts from the beginning, and what is closed stays closed.
 *
 * It refuses production Supabase, whatever KOOTT_ENV says: it is for the new system's database. On the new
 * production three settings may name the old one, because nothing is written there (NOT_ITS_DATABASE). There the
 * database itself has to say that it is production's new one, before anything is read (utils/databaseMark.js).
 */
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { Worker } = require('worker_threads');
const settings = require('../config/env');
const { throughApi } = require('../utils/databaseMark');
const { KINDS, parseRules, madeBy, isClosed, closedHash } = require('../utils/knownPasswords');

const STEP = 50;
const HASH = /^\$2[aby]\$\d\d\$[./A-Za-z0-9]{53}$/;

/** Each table a sign-in reads, in this order. `emails`: every address Koott holds for the row. */
const TABLES = Object.freeze([
  { table: 'psychologists', columns: 'id, email, password_hash, login:users(email)', kind: () => 'therapists', emails: (r) => [r.email, r.login && r.login.email] },
  {
    table: 'users',
    columns: 'id, email, role, password_hash, clients(email), psychologists(email)',
    kind: (r) => ({ client: 'clients', psychologist: 'therapists' }[r.role] || 'staff'),
    emails: (r) => [r.email, ...(r.clients || []).map((c) => c.email), ...(r.psychologists || []).map((p) => p.email)],
  },
  { table: 'clients', columns: 'id, email, password_hash, login:users(email)', kind: () => 'clients', old: true, emails: (r) => [r.email, r.login && r.login.email] },
]);
const LABELS = { psychologists: 'therapists', clients: 'old client rows' };
const labelOf = (t, row) => LABELS[t.table] || { clients: 'clients (login)', therapists: 'therapists (login)', staff: 'staff' }[t.kind(row)];

/**
 * The one client of this script is the database at DATABASE_API_URL (config/supabase.js); with that one set
 * these are only the file store and the sign-in, which it never asks. Without it SUPABASE_URL is the database.
 */
const NOT_ITS_DATABASE = Object.freeze(['SUPABASE_URL', 'STORAGE_URL', 'AUTH_URL']);

/** Why this must not run here, or null. Names only, never a value. */
function refusal(env = process.env, { allowProduction = false } = {}) {
  const { KNOWN_PRODUCTION_SUPABASE_REFS: known, DATA_SETTINGS } = settings;
  const environment = settings.koottEnv(env);
  const set = DATA_SETTINGS.filter((name) => String(env[name] || '').trim());
  const ownDatabase = settings.serviceAddresses(env).database.own;
  const named = (names) => `${names.join(', ')} names a production Supabase project. This script is for the new system's own database.${ownDatabase ? '' : ' DATABASE_API_URL has to say where that is: without it the passwords would be closed in the old one.'}`;
  const looked = environment === 'production' && ownDatabase ? set.filter((name) => !NOT_ITS_DATABASE.includes(name)) : set;
  const old = looked.filter((name) => settings.productionRefIn(env[name], known)
    || (name === 'DATABASE_URL' && settings.productionRefIn(env.PGOPTIONS, known))
    || (settings.isSupabase(env[name]) && (environment === 'production' || settings.atProduction(env).includes(name))));
  // An address can hide whose it is; a key of the old project cannot.
  if (settings.productionRefInKey(env.DATABASE_API_KEY, settings.productionSupabaseRefs(env))) old.push('DATABASE_API_KEY');
  if (old.length) return named(old);
  const problems = settings.dataProblems(env);
  if (problems.length) return settings.describe(problems).replace('koott-b cannot start; fix', 'fix');
  if (!environment && set.some((name) => !settings.isThisMachine(env[name]))) return 'KOOTT_ENV is not set, and the database is not on this machine.';
  if (environment === 'production' && !allowProduction) return 'KOOTT_ENV is production. Only the user runs this there, with --allow-production.';
  if (!String(env.KNOWN_PASSWORD_RULES || '').trim()) return 'KNOWN_PASSWORD_RULES is not set.';
  const { problem } = parseRules(env.KNOWN_PASSWORD_RULES);
  return problem ? `KNOWN_PASSWORD_RULES: ${problem}.` : null;
}

function parseArgs(argv) {
  const args = { apply: false, restart: false, allowProduction: false, workers: Math.min(8, Math.max(1, os.cpus().length - 1)) };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--apply') args.apply = true;
    else if (argv[i] === '--restart') args.restart = true;
    else if (argv[i] === '--allow-production') args.allowProduction = true;
    else if (argv[i] === '--workers' && /^[1-9]\d?$/.test(argv[i + 1] || '')) args.workers = Number(argv[i += 1]);
    else return { problem: `Unknown or incomplete option: ${argv[i]}` };
  }
  return args;
}

/**
 * The slow checks, over n of the threads the sign-in uses two of (utils/passwordWorker.js). check()
 * answers true, false, or null (a hash it cannot read).
 */
function pool(n) {
  const idle = Array.from({ length: n }, () => new Worker(path.join(__dirname, '..', 'utils', 'passwordWorker.js')));
  const all = [...idle];
  const waiting = [];
  const next = () => {
    if (!idle.length || !waiting.length) return;
    const worker = idle.pop();
    const { job, done, failed } = waiting.shift();
    const over = (turn, value) => { worker.off('message', ok); worker.off('error', bad); turn(value); };
    const ok = ({ value, error }) => { over(done, error ? null : value); idle.push(worker); next(); };
    const bad = (err) => over(failed, err);
    worker.on('message', ok);
    worker.on('error', bad);
    worker.postMessage(job);
  };
  const one = (stored, password) => new Promise((done, failed) => { waiting.push({ job: { password, stored, compare: true }, done, failed }); next(); });
  return {
    check: async (stored, candidates) => {
      for (const candidate of candidates) {
        const match = await one(stored, candidate); // eslint-disable-line no-await-in-loop
        if (match !== false) return match;
      }
      return false;
    },
    end: () => Promise.all(all.map((w) => w.terminate())),
  };
}

const must = ({ data, error, count }, what) => {
  if (error) throw Object.assign(new Error(`Could not ${what}`), { code: error.code });
  return { data, count };
};
/** clients.password_hash: only a database copied from the old system may have it. */
const noSuchColumn = (error) => Boolean(error && (error.code === '42703' || error.code === 'PGRST204'));

/** In production: throws unless the database itself says that it is production's new one. The old one has no such word. */
async function mustBeTheNewOne(db, env) {
  if (settings.koottEnv(env) !== 'production') return;
  const no = (why) => Object.assign(new Error(`${why}.`), { refused: true });
  const says = await throughApi(db).mark().catch((err) => { throw no(err.message); });
  if (says !== 'production') throw no(`this database ${says ? `says that it is ${says}` : 'does not say what it is'}, and KOOTT_ENV is production`);
}

async function run({ db, rules, args, print, stopped, fingerprint, env = process.env }) {
  await mustBeTheNewOne(db, env);
  const candidatesFor = (t, row) => [...new Set([...rules[t.kind(row)], ...rules.everyone]
    .flatMap((rule) => t.emails(row).filter(Boolean).flatMap((email) => madeBy(rule, email))
      .concat(rule.some((p) => p.part) ? [] : madeBy(rule, ''))))];

  // Which tables, and how much work.
  const tables = [];
  let rows = 0;
  for (const t of TABLES) {
    const answer = await db.from(t.table).select('id', { count: 'exact' }).not('password_hash', 'is', null).not('password_hash', 'like', '!closed:%').limit(1);
    if (t.old && noSuchColumn(answer.error)) continue;
    rows += must(answer, `count ${t.table}`).count;
    tables.push(t);
  }
  const sample = Math.max(...KINDS.slice(0, 3).map((k) => [...rules[k], ...rules.everyone]
    .reduce((sum, rule) => sum + madeBy(rule, 'aB3@example.invalid').length, 0)));
  const passwordHash = require('../utils/passwordHash');
  await passwordHash.compare('warm', ''); // the thread is up
  const startedAt = Date.now();
  await passwordHash.hash('timing');
  const seconds = Math.ceil((rows * sample * (Date.now() - startedAt)) / args.workers / 1000);
  print(`${args.apply ? 'Closing known passwords.' : 'Dry run: nothing is changed.'} ${rows} accounts with a password, up to ${sample} checks each, ${args.workers} at a time: ${seconds < 60 ? 'less than a minute' : `about ${Math.ceil(seconds / 60)} minutes`} of checking.`);

  // Where a stopped --apply came to. Another list of rules starts from the beginning.
  let from = null;
  if (args.apply && !args.restart) {
    const { data } = must(await db.from('known_password_progress').select('rules, kind, last_id').maybeSingle(), 'read the progress');
    if (data && data.rules === fingerprint && tables.some((t) => t.table === data.kind)) from = data;
    if (from) print('Going on from where the last run stopped; the counts below are of the rest.');
  }

  const counts = {};
  const add = (label, what) => {
    counts[label] = counts[label] || { accounts: 0, known: 0, own: 0, none: 0, closed: 0, changed: 0, unreadable: 0 };
    counts[label][what] += 1;
  };
  const checks = pool(args.workers);
  let ended = false;
  try {
    for (const t of tables.slice(from ? tables.findIndex((x) => x.table === from.kind) : 0)) {
      let last = from && from.kind === t.table ? from.last_id : null;
      for (;;) {
        let query = db.from(t.table).select(t.columns).order('id', { ascending: true }).limit(STEP);
        if (last) query = query.gt('id', last);
        const { data } = must(await query, `read ${t.table}`);
        if (!data.length) break;
        await Promise.all(data.map(async (row) => {
          const label = labelOf(t, row);
          add(label, 'accounts');
          if (!row.password_hash) return add(label, 'none');
          if (isClosed(row.password_hash)) return add(label, 'closed');
          if (!HASH.test(row.password_hash)) return add(label, 'unreadable');
          const match = await checks.check(row.password_hash, candidatesFor(t, row));
          if (match === null) return add(label, 'unreadable');
          if (!match) return add(label, 'own');
          if (!args.apply) return add(label, 'known');
          const { data: closed } = must(await db.rpc('close_known_password', {
            p_table: t.table, p_id: row.id, p_expected: row.password_hash, p_closed: closedHash(), p_cutoff: new Date().toISOString(),
          }), 'close a password');
          return add(label, closed ? 'known' : 'changed');
        }));
        last = data[data.length - 1].id;
        if (args.apply) {
          must(await db.from('known_password_progress').upsert({ id: true, rules: fingerprint, kind: t.table, last_id: last, updated_at: new Date().toISOString() }), 'keep the progress');
        }
        if (stopped()) { ended = true; break; }
      }
      if (ended) break;
    }
    if (args.apply && !ended) must(await db.from('known_password_progress').delete().eq('id', true), 'end the progress');
  } finally {
    await checks.end();
  }

  const heads = { accounts: 'accounts', known: args.apply ? 'closed now' : 'known password', own: 'own password', none: 'no password', closed: 'closed before', changed: 'changed meanwhile', unreadable: 'unreadable' };
  const labels = Object.keys(counts).sort();
  const line = (cells) => cells.map((c, i) => (i ? String(c).padStart(Object.values(heads)[i - 1].length + 2) : String(c).padEnd(20))).join('');
  print(line(['', ...Object.values(heads)]));
  labels.forEach((label) => print(line([label, ...Object.keys(heads).map((h) => counts[label][h])])));
  print(ended
    ? `Stopped.${args.apply ? ' Run it again with --apply to go on.' : ''}`
    : `Done.${args.apply ? '' : ' Nothing was changed; --apply closes them.'}`);
  return { counts, ended };
}

module.exports = { refusal, parseArgs, run, STEP, pool };

if (require.main === module) {
  require('dotenv').config({ path: path.join(__dirname, '..', '.env'), quiet: true });
  const args = parseArgs(process.argv.slice(2));
  const no = args.problem || refusal(process.env, args);
  if (no) {
    console.error(`Refusing to run: ${no} Nothing done.`);
    process.exit(1);
  }
  let stop = false;
  ['SIGINT', 'SIGTERM'].forEach((signal) => process.on(signal, () => {
    if (stop) process.exit(130);
    stop = true;
    console.log('Stopping after this step. Once more to stop at once.');
  }));
  const { rules } = parseRules(process.env.KNOWN_PASSWORD_RULES);
  // Says only whether the rules are the same as last time.
  const fingerprint = crypto.createHmac('sha256', `${process.env.JWT_SECRET}:known-password-rules`).update(JSON.stringify(rules)).digest('hex');
  run({ db: require('../config/supabase').supabaseAdmin, rules, args, print: (l) => console.log(l), stopped: () => stop, fingerprint })
    .then(({ ended }) => process.exit(ended ? 3 : 0))
    .catch((err) => {
      if (err.refused) {
        console.error(`Refusing to run: ${err.message} Nothing done.`);
        process.exit(1);
      }
      // The message is this script's own and the code Postgres's; a database error's text could name a row.
      console.error(`Stopped on an error: ${/^Could not /.test(err.message) ? err.message : 'unexpected'}${err.code ? ` (${err.code})` : ''}. What was closed stays closed; run it again to go on.`);
      process.exit(1);
    });
}
