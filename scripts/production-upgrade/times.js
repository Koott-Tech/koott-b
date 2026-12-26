#!/usr/bin/env node
/**
 * Is every time production keeps as text one that a time column keeps whole? (story 2.4)
 *
 *   node scripts/production-upgrade/times.js --old-side [--allow-production]
 *       looks at OLD_DATABASE_URL, by the rules of scripts/database-copy/sides.js: for a one-off task at Amazon, where
 *       DATABASE_URL is the new database. Without OLD_DATABASE_URL it refuses, and never looks at the other
 *   DATABASE_URL=<the copy's source> node scripts/production-upgrade/times.js [--allow-production]
 *       looks at DATABASE_URL and at nothing else: for a rehearsal
 *
 * Run it on the source: before the copy starts, and once more at the switch, after the old system
 * stopped writing and before the old data is let go. It reads only, in a read-only transaction, so it also
 * works while the old side is closed for writing. The first line says which side and database it looked at.
 *
 * 10:30 and 10:30:00 are kept whole. Postgres also takes 10:30-11:20, 10:30 IST,
 * 2026-03-04 10:30, 10:30:60 and now, without an error, and loses a part of each; the copy cannot
 * see that, because only the new database's column knows it wants a time. So any other form is
 * named here, by table, column and id, never by what it says, and the copy waits for its correction.
 *
 * Exit code: 0 all times are kept whole; 1 at least one is not, or the look failed.
 */
const { runCommand, start } = require('./command');
const { GROUPS } = require('./answers');

/** The columns answers.js says turn from text into a time: [table, column]. */
const TIME_COLUMNS = GROUPS.flatMap((g) => g.differences)
  .map((line) => /^type (\w+)\.(\w+): text -> time without time zone$/.exec(line)).filter(Boolean).map((m) => [m[1], m[2]]);
/** HH:MM or HH:MM:SS, a time of the day. */
const WHOLE_TIME = '^([01][0-9]|2[0-3]):[0-5][0-9](:[0-5][0-9])?$';

const OLD_SIDE = '--old-side';

/** `advice`: what to do when this is not the copy's source. */
async function look(client, out, advice = '') {
  await client.query('begin transaction isolation level repeatable read read only');
  let wrong = 0;
  let looked = 0;
  for (const [table, column] of TIME_COLUMNS) {
    const { rows: [kind] } = await client.query('select format_type(atttypid, atttypmod) as type from pg_attribute where attrelid = to_regclass($1) and attname = $2 and not attisdropped', [`public.${table}`, column]);
    if (kind?.type !== 'text') {
      out(`Refusing: ${table}.${column} is ${kind ? `a ${kind.type}` : 'missing'} here, not text. This look is for the copy's source, not for the new database.${advice}`);
      return 1;
    }
    const { rows: [{ n }] } = await client.query(`select count("${column}")::int as n from public."${table}"`);
    const { rows } = await client.query(`select id::text as id from public."${table}" where "${column}" !~ $1 order by 1`, [WHOLE_TIME]);
    looked += n;
    wrong += rows.length;
    if (rows.length) out(`${table}.${column}: ${rows.length} row(s) hold something else than HH:MM or HH:MM:SS: ${rows.slice(0, 100).map((r) => r.id).join(', ')}${rows.length > 100 ? ` and ${rows.length - 100} more` : ''}`);
  }
  await client.query('commit');
  out(wrong ? `Do not copy yet: ${wrong} of ${looked} times would lose something. Correct them in the source first.` : `All ${looked} times are kept whole.`);
  return wrong ? 1 : 0;
}

/** The old side of the copy, as every other command that asks it: address rules, connection and errors of sides.js. */
async function lookAtOld({ argv, env, out, Client }) {
  const { problems, connect, leave, safeError } = require('../database-copy/sides');
  const { describeTarget } = require('../migrate');
  const unknown = argv.find((a) => ![OLD_SIDE, '--allow-production'].includes(a));
  if (unknown) { out(`unknown argument ${unknown}`); return 1; }
  const refused = problems({ env, allowProduction: argv.includes('--allow-production'), needs: ['OLD_DATABASE_URL'] });
  if (refused.length) { refused.forEach((reason) => out(`Refusing: ${reason}`)); return 1; }
  out(`Old side (OLD_DATABASE_URL): ${describeTarget(env.OLD_DATABASE_URL)}, reading only`);
  let client;
  try {
    client = await connect(env.OLD_DATABASE_URL, { Client });
    await client.query('set default_transaction_read_only = on'); // of this session, for what runs outside the look
    return await look(client, out);
  } catch (err) {
    out(`Could not look, so nothing is known: ${safeError(err)}`);
    return 1;
  } finally {
    // After a refusal or an error the transaction is still open, and `discard all` works only outside one.
    await client?.query({ text: 'rollback', query_timeout: 3000 }).catch(() => {});
    if (client) await leave(client);
  }
}

const run = (options) => (options.argv.includes(OLD_SIDE) ? lookAtOld(options)
  : runCommand({ ...options, name: 'times' }, (client) => look(client, options.out, ` With ${OLD_SIDE} it looks at OLD_DATABASE_URL.`)));

module.exports = { run, TIME_COLUMNS, WHOLE_TIME };

if (require.main === module) start(run);
