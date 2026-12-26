/**
 * The return feed (story 2.3) carried by Postgres's own copy: a subscription in the old database, named koott_back,
 * reads the slot of backSlot.js. For databases on this Mac only (backWay.js). What a transport must answer is said there.
 *
 * The old side only takes: the subscription loads nothing (copy_data = false) and begins where the slot
 * began, at the mark. Rows the first copy brought to the new side are marked there as another's, and
 * origin = none leaves them out. The old database may be closed for writing (default_transaction_read_only):
 * what the subscription writes passes that, and every other session is still refused.
 */
const { BACK, Say, connectionText } = require('./sides');
const { sendRows } = require('./start');
const { inOne } = require('./writes');

const OLD_SQL = `select s.oid::int as oid, s.subenabled as on,
  (select apply_error_count from pg_stat_subscription_stats t where t.subid = s.oid)::int as errors
  from pg_subscription s where s.subname = '${BACK}' and s.subdbid = (select oid from pg_database where datname = current_database())`;
const state = async ({ old }) => (await old.query(OLD_SQL)).rows[0] || null;

/** The address holds a password, so it goes in as start.js's does: as data, which no log has. */
const SUBSCRIBE = `do $$ begin
  execute format('create subscription ${BACK} connection %L publication ${BACK} with (create_slot = false, slot_name = ${BACK}, copy_data = false, enabled = true, disable_on_error = false, streaming = off, origin = none)', (select address from pg_temp.koott_back_address));
exception when others then
  raise exception using errcode = sqlstate, message = 'the subscription could not be made';
end $$`;
async function begin({ old, env }) {
  const { rows: [may] } = await old.query("select pg_has_role(current_user, 'pg_create_subscription', 'usage') as yes, has_database_privilege(current_database(), 'create') as here");
  if (!may.yes || !may.here) throw new Say('this login of the old database may not make a subscription. Its admin gives it once: grant pg_create_subscription to <the login>');
  try {
    await inOne(old, async () => {
      await old.query('create temp table koott_back_address (address text) on commit drop');
      await sendRows(old, 'copy pg_temp.koott_back_address from stdin', connectionText(env.BACK_LOGIN_URL, BACK));
      await old.query(SUBSCRIBE);
    });
  } catch (err) {
    if (['08006', '08001'].includes(err.code)) throw new Say('the old database\'s server could not reach the new one at BACK_LOGIN_URL. Nothing was changed there. The new side goes on keeping every change since the mark');
    throw err;
  }
}

const goOn = ({ old }) => old.query(`alter subscription ${BACK} enable`);
const hold = ({ old }) => old.query(`alter subscription ${BACK} disable`);
/** Postgres takes this only for the transaction that comes next, and forgets it when another one does. */
async function pass({ old }, lsn) {
  if (!/^[0-9A-F]+\/[0-9A-F]+$/.test(lsn)) throw new Error('not a position');
  await old.query(`alter subscription ${BACK} skip (lsn = '${lsn}')`);
}

/** Takes the subscription away; what it wrote stays. */
async function remove({ old }) {
  if (!(await state({ old }))) return false;
  await old.query(`alter subscription ${BACK} disable`);
  await old.query(`alter subscription ${BACK} set (slot_name = none)`); // the slot is taken away on its own side, and checked
  await old.query(`drop subscription ${BACK}`);
  return true;
}
module.exports = { called: 'the subscription on the old side', needs: ['BACK_LOGIN_URL'], state, begin, goOn, hold, pass, remove };
