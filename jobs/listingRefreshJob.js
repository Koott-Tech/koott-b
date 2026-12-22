/**
 * listing-refresh (story 1.2; AD-15, AD-19): where the database cannot call koott-b itself (no
 * pg_net: RDS, stock Postgres), the trigger on `psychologists` adds a row to `listing_changes`
 * for each change (migration 0059). Every 20 seconds this job makes ONE call for all waiting
 * rows to the address in `internal_webhooks`, POST /api/internal/listing-changed, the call pg_net
 * makes on Supabase. There the outbox stays empty and this job finds nothing.
 *
 * It deletes only the rows it read, by id: a change saved while the call is out has its own row
 * and gets the next run. When the call fails the rows stay for the next run, but none longer than a
 * day: older ones are deleted as long as a newer one is kept, so the refresh is still owed.
 *
 * Resolves { idle: true } | { success: true, changes } | { success: false, reason }. The address
 * and its secret are never logged or returned.
 */
const { supabaseAdmin } = require('../config/supabase');
const { fetchAll } = require('../utils/fetchAll');

const TIMEOUT_MS = 5000;
/** Ids in one delete, so the request's address stays short. */
const DELETE_CHUNK = 200;
/** One waiting row says as much as a thousand, so old ones go. */
const KEEP_MS = 24 * 60 * 60 * 1000;
/** The outbox is not there yet: koott-b was deployed before migration 0059. */
const NO_TABLE = ['42P01', 'PGRST205'];

async function waitingRows() {
  try {
    return await fetchAll(() => supabaseAdmin.from('listing_changes').select('id, changed_at').order('id'));
  } catch (err) {
    if (NO_TABLE.includes(err.code)) return [];
    throw err;
  }
}

/** The rows waiting for more than a day, but never all of them: the last one stays. */
const tooOld = (rows) => rows.slice(0, -1).filter((r) => Date.now() - Date.parse(r.changed_at) > KEEP_MS).map((r) => r.id);

async function clear(ids) {
  for (let i = 0; i < ids.length; i += DELETE_CHUNK) {
    const { error } = await supabaseAdmin.from('listing_changes').delete().in('id', ids.slice(i, i + DELETE_CHUNK));
    if (error) throw error;
  }
}

async function call({ url, secret }, changes) {
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-webhook-secret': secret },
      body: JSON.stringify({ table: 'psychologists', op: `${changes} change(s)` }),
      redirect: 'manual', // the secret goes to this address only
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    return res.ok ? null : `status ${res.status}`;
  } catch (_) {
    return 'unreachable';
  }
}

async function runListingRefresh() {
  const rows = await waitingRows();
  if (!rows.length) return { idle: true };

  const { data: hook, error } = await supabaseAdmin
    .from('internal_webhooks').select('url, secret').eq('name', 'listing_changed').maybeSingle();
  if (error) throw error;
  // Turned off (scripts/setListingWebhook.js --off) after the rows were written: nobody to tell.
  if (hook) {
    const reason = await call(hook, rows.length);
    if (reason) {
      await clear(tooOld(rows));
      return { success: false, reason };
    }
  }
  await clear(rows.map((r) => r.id));
  return { success: true, changes: rows.length };
}

module.exports = { runListingRefresh, TIMEOUT_MS, DELETE_CHUNK, KEEP_MS };
