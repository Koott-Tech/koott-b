#!/usr/bin/env node
/**
 * Is every time production keeps as text one that a time column keeps whole? (story 2.4)
 *
 *   DATABASE_URL=<the copy's source> node scripts/production-upgrade/times.js [--allow-production]
 *
 * Run it on the source: before the copy starts, and once more at the switch, after the old system
 * stopped writing and before the old data is let go. It reads only, in a read-only transaction.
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

async function run(options) {
  const { out } = options;
  return runCommand({ ...options, name: 'times' }, async (client) => {
    await client.query('begin transaction isolation level repeatable read read only');
    let wrong = 0;
    let looked = 0;
    for (const [table, column] of TIME_COLUMNS) {
      const { rows: [kind] } = await client.query('select format_type(atttypid, atttypmod) as type from pg_attribute where attrelid = to_regclass($1) and attname = $2 and not attisdropped', [`public.${table}`, column]);
      if (kind?.type !== 'text') {
        out(`Refusing: ${table}.${column} is ${kind ? `a ${kind.type}` : 'missing'} here, not text. This look is for the copy's source, not for the new database.`);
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
  });
}

module.exports = { run, TIME_COLUMNS, WHOLE_TIME };

if (require.main === module) start(run);
