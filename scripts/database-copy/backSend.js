/**
 * The return feed (story 2.3) between hosted databases: carried by our own sender (sender.js), a program that runs
 * inside the new database's network and only connects outwards. What a transport must answer: backWay.js.
 *
 * These answers and the sender are two programs. They speak through one row in the new database,
 * production_upgrade.back_sender; the old side gets nothing but the rows:
 *
 *   wanted       back.js start and stop
 *   old_is       which old database it is, and since which restore. Another one: the sender stops
 *   done         everything up to here in the new side's list of changes is complete on the old side
 *   upto, xid    the last transaction given to the old side: where it ends here, and its number there. Written
 *                before it is completed there, so after a crash its number is asked for. xid null: passed over
 *   pass         the one transaction to pass over (back.js skip)
 *   sender       which running program may send. Only this one can write upto, and without that it completes nothing
 *   errors, says, heard_at     how often the old side refused, the last trouble in words, and when
 *   ended        it ended by itself or was told to. With `says`: a person must look first
 *
 * Whether it really runs, Postgres itself knows: it lets one program at a time read the slot, and lets go of one that
 * does not answer for a minute. Between two tries nobody reads it; then heard_at tells.
 */
const { BACK, Say, q, pause, safeError } = require('./sides');
const { lsnNumber } = require('./changes');
const { inOne } = require('./writes');
const { note } = require('./notes');

const TABLE = 'production_upgrade.back_sender';
const START = 'node scripts/database-copy/sender.js';
/** The sender tries again every 5 seconds, and waits 10 for a server that does not answer. After this long nobody is there. */
const HEARD_S = 30;
/** What Amazon's Postgres writes in an hour when nobody uses it: every 5 minutes a file of 64 MB is closed. */
const IDLE = 12 * 64 * 1024 * 1024;

/** Which old database this is. Another timeline: it was restored, and may lack what was completed there. */
const OLD_IS = `select system_identifier || '/' || (select oid from pg_database where datname = current_database()) || '/' || left(pg_walfile_name(pg_current_wal_lsn()), 8) as is from pg_control_system()`;
/**
 * How the sender's session on the old side is. No link and no trigger is set off there, as when Postgres's own copy
 * writes. A login of the sender's own may come with that and not be allowed to set it (tryRights.js, 2b). Supabase lets
 * `postgres` set it by this statement, and refuses set_config().
 */
const SESSION = `set default_transaction_read_only = off; set synchronous_commit = on;
  set lock_timeout = '60s'; set statement_timeout = '5min'`;
async function ready(old) {
  await old.query(SESSION);
  const off = async () => (await old.query("select current_setting('session_replication_role') as is")).rows[0]?.is === 'replica';
  if (await off()) return;
  await old.query('set session_replication_role = replica');
  if (!(await off())) throw new Say('links and triggers of the old side could not be switched off for the sender\'s session, so nothing is written');
}

/** The row, or null when there is no feed. */
async function read(fresh) {
  if (!(await fresh.query('select to_regclass($1) is not null as yes', [TABLE])).rows[0].yes) return null;
  return (await fresh.query(`select *, heard_at::timestamp(0)::text as moment, extract(epoch from clock_timestamp() - heard_at)::float8 as ago,
    exists (select 1 from pg_replication_slots where slot_name = '${BACK}' and active) as reading,
    (select safe_wal_size::float8 from pg_replication_slots where slot_name = '${BACK}') as room,
    (select pg_wal_lsn_diff(pg_current_wal_lsn(), confirmed_flush_lsn)::float8 from pg_replication_slots where slot_name = '${BACK}') as waits from ${TABLE}`)).rows[0] || null;
}

/** How long the new side still keeps the changes, at the pace since the last word and never slower than an idle server. */
function roomOf({ room, waits, ago }) {
  if (room === null || room === undefined) return 'The new side keeps every change meanwhile, without a limit: its disk fills up.';
  const hours = Math.floor(room / Math.max(IDLE, ago > 600 ? (waits / ago) * 3600 : 0));
  return `The new side keeps the changes for ${hours < 1 ? 'less than an hour' : `about ${hours} hour(s)`} more. After that the way back is LOST.`;
}
function saysOf(is) {
  const last = is.says ? `. ${is.says.replace(/\.$/, '')}` : '';
  if (is.reading) return null;
  if (is.ended && is.says) return `NO SENDER RUNS. The last one stopped by itself at ${is.moment} (UTC)${last}. ${roomOf(is)}`;
  if (!is.ended && is.ago !== null && is.ago < HEARD_S) return `The sender runs, and tries again every few seconds${last}. ${roomOf(is)}`;
  return `NO SENDER RUNS${is.moment ? `. The last one was heard of at ${is.moment} (UTC)${last}` : ', and none ever did'}. Start its task again (${START}). ${roomOf(is)}`;
}
async function state({ fresh }) {
  const is = await read(fresh);
  return is && { on: is.wanted, errors: is.errors, running: is.reading || (!is.ended && is.ago !== null && is.ago < HEARD_S), says: saysOf(is) };
}

/** The old side as the sender needs it, tried before anything is made: { is }. */
async function fits(old) {
  try { await ready(old); } catch (err) {
    if (err.code !== '42501') throw err;
    throw new Say('this login of the old database may not switch off links and triggers for its own session (session_replication_role). With them on, a row could be refused because it points at an account that is held back, or be changed on arrival. Use the login `postgres` of Supabase, or let its admin run once: grant set on parameter session_replication_role to <the login>');
  } finally { await old.query('set session_replication_role = origin').catch(() => {}); }
  try {
    const { rows: [is] } = await old.query(OLD_IS);
    await old.query(`select pg_logical_emit_message(false, '${BACK}', '', true)`);
    return is;
  } catch (err) {
    throw new Say(`the old database does not say which one it is, or does not write down a transaction's number at once (Postgres 17 does): ${safeError(err)}. Without that nobody could know after a crash whether a change was completed there`);
  }
}

async function begin({ old, fresh }) {
  const { is } = await fits(old);
  await note(fresh, 'back_sent'); // before the first row: copy.js resume goes by it
  await inOne(fresh, async () => {
    await fresh.query(`create table ${TABLE} (one boolean primary key default true check (one), wanted boolean not null, old_is text not null, done pg_lsn, upto pg_lsn, xid text, pass pg_lsn, sender uuid,
      errors integer not null default 0, says text, ended boolean not null default false, heard_at timestamptz)`);
    await fresh.query(`alter table ${TABLE} enable row level security`);
    await fresh.query(`insert into ${TABLE} (wanted, old_is) values (true, $1)`, [is]);
  });
}

const goOn = ({ fresh }) => fresh.query(`update ${TABLE} set wanted = true`);
/** After this no sender can complete anything more on the old side. */
async function hold({ old, fresh }) {
  await fresh.query(`update ${TABLE} set wanted = false`);
  for (const end = Date.now() + 40000; ; await pause(300)) {
    const is = await read(fresh);
    if (!is) return;
    // One that was cut off can have a transaction under way that was noted before.
    if (!is.reading && (!old || !is.xid || await outcome(old, is.xid) !== 'in progress')) return;
    if (Date.now() > end) throw new Say('the sender was told to stand still, and after 40 seconds it is still at work. Look with back.js status, then the same command again');
  }
}
async function pass({ fresh }, lsn) {
  lsnNumber(lsn);
  await fresh.query(`update ${TABLE} set pass = $1`, [lsn]);
}
async function remove(ctx) {
  if (!(await read(ctx.fresh))) return false;
  await hold(ctx);
  await ctx.fresh.query(`drop table ${TABLE}`);
  return true;
}

/** What became of a transaction of the old side: 'committed', 'aborted', 'in progress', or null when it cannot say. */
async function outcome(old, xid) {
  try { return (await old.query('select pg_xact_status($1::xid8) as is', [xid])).rows[0].is; } catch (err) {
    if (err.code === '22023') return null; // a number it has not given out yet
    throw err;
  }
}

const words = {
  left: 'something of an earlier feed is left on the new side',
  gone: 'GONE. The feed was started, and the new side has nothing of its sender any more. ANSWERS.md, 21',
  goneStart: 'the feed was started, and what its sender noted is gone. Begun again, it could bring rows twice',
  stopped: 'STOPPED. The sender was told to stand still. To go on: back.js start',
  notYet: `the feed is set up, and no sender has taken it up within 40 seconds. Is its task running (${START})? Look with back.js status`,
  only: 'the old side gets the rows and nothing else',
};
module.exports = { called: 'the sender\'s table on the new side', needs: ['BACK_LOGIN_URL'], onNewSide: true, words, state, begin, goOn, hold, pass, remove, read, outcome, ready, TABLE: TABLE.split('.').map(q).join('.'), OLD_IS };
