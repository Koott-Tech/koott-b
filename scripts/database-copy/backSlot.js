/**
 * The new side of the return feed (story 2.3), the same for every transport: a publication and a slot named
 * koott_back, from which the changes since the mark are read. The publication holds two rules of backRules.js
 * inside the database already: only the columns of SENT, and only users of SENT_ROWS (one whose role becomes
 * a known one arrives as a new row, whole). Rows the first copy brought are left out by whoever reads the slot
 * with origin 'none'. Until the slot is read, the new server keeps every change on its disk.
 */
const { BACK, TABLES, Say, q, pause, login, connect, leave } = require('./sides');
const { SENT, SENT_ROWS } = require('./backRules');

/** DATABASE_URL with the feed's own login: from here, not from the old database's server. */
function freshAsBack(env) {
  const { user, password } = login(env.BACK_LOGIN_URL);
  const u = new URL(env.DATABASE_URL);
  u.username = encodeURIComponent(user);
  u.password = encodeURIComponent(password);
  return u.toString();
}
/** Only this login may make, read and drop a slot. work(client) */
async function asBack({ env, Client }, work) {
  let client;
  try { client = await connect(freshAsBack(env), { Client }); } catch (err) {
    if (['28P01', '28000', '42501'].includes(err.code)) throw new Say(`the login ${BACK} could not sign in to the new database. Its admin runs once: node scripts/database-copy/backRights.js`);
    throw err;
  }
  try { return await work(client); } finally { await leave(client); }
}

const NEW_SQL = `select
  (select to_jsonb(s) from (select active, wal_status, invalidation_reason, confirmed_flush_lsn::text as confirmed,
     pg_wal_lsn_diff(pg_current_wal_lsn(), restart_lsn)::bigint as held from pg_replication_slots where slot_name = '${BACK}') s) as slot,
  (select count(*)::int from pg_publication where pubname = '${BACK}') as publication,
  (select setting::bigint * 1024 * 1024 from pg_settings where name = 'max_slot_wal_keep_size') as keep,
  pg_current_wal_insert_lsn()::text as inserted, pg_current_wal_lsn()::text as written`;
const readNew = async (fresh) => (await fresh.query(NEW_SQL)).rows[0];

async function publish(fresh) {
  await fresh.query(`drop publication if exists ${BACK}`);
  await fresh.query(`create publication ${BACK} for table ${TABLES.map((t) => `only public.${q(t)} (${SENT[t].map(q).join(', ')})${SENT_ROWS[t] ? ` where (${SENT_ROWS[t]})` : ''}`).join(', ')} with (publish = 'insert, update, delete')`);
}

/** The server gives up in time too, so that no slot comes into being after everybody has gone. */
const makeSlot = (ctx) => asBack(ctx, async (client) => {
  await client.query('set statement_timeout = 60000');
  try { await client.query("select pg_create_logical_replication_slot($1, 'pgoutput')", [BACK]); } catch (err) {
    if (err.code === '57014') throw new Say('somebody\'s long transaction on the new side did not end within 60 seconds, and the feed can only begin after it. Run mark again when it has ended');
    if (err.code === '42501') throw new Say(`the login ${BACK} may not stream changes. The new server's admin runs once: node scripts/database-copy/backRights.js`);
    if (err.code === '55000') throw new Say('the new database does not keep change records in the needed form (wal_level must be logical; on RDS the setting rds.logical_replication, which needs a restart)');
    throw err;
  }
});

/** Waits until nobody reads the slot. */
async function quiet(fresh, ms = 40000) {
  for (const end = Date.now() + ms; Date.now() < end; await pause(300)) if (!(await readNew(fresh)).slot?.active) return true;
  return false;
}

async function unpublish(ctx) {
  const { fresh } = ctx;
  if ((await readNew(fresh)).slot) {
    if (!(await quiet(fresh))) throw new Say('the slot is still in use, so it could not be removed. Until it is, the new side\'s disk fills up: stop the old server\'s subscription, then run this again');
    await asBack(ctx, (client) => client.query('select pg_drop_replication_slot(slot_name) from pg_replication_slots where slot_name = $1', [BACK]));
  }
  await fresh.query(`drop publication if exists ${BACK}`);
}

module.exports = { freshAsBack, readNew, publish, makeSlot, unpublish, quiet, asBack };
