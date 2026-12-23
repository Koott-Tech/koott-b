/**
 * "Does this table / column exist yet?" — remembered, so a request doesn't pay a database round
 * trip (~300 ms) just to find out. Used by features whose SQL may not have been run yet.
 * A yes is kept for the life of the process (tables don't disappear); a no is re-checked after a
 * minute, so running the SQL takes effect without a restart.
 *
 * { strict: true }: "no" only when the database says the table or column is missing. Any other
 * failure throws and is not remembered. Finance asks this way: a total without its depreciation
 * or deposits, because the check itself failed, would look right and be wrong.
 */
const { supabaseAdmin } = require('../config/supabase');

const cache = new Map(); // key -> { ok, at } | Promise
const RETRY_MS = 60 * 1000;

const isMissing = (error) => ['42P01', 'PGRST205', '42703', 'PGRST204'].includes(error?.code)
  || /does not exist|could not find the/i.test(String(error?.message || ''));

function schemaReady(table, columns = 'id', { strict = false } = {}) {
  if (strict) return strictly(table, columns);
  const key = `${table}:${columns}`;
  const hit = cache.get(key);
  if (hit instanceof Promise) return hit;
  if (hit && (hit.ok || Date.now() - hit.at < RETRY_MS)) return Promise.resolve(hit.ok);
  const p = supabaseAdmin.from(table).select(columns).limit(1)
    .then(({ error }) => !error, () => false)
    .then((ok) => { cache.set(key, { ok, at: Date.now() }); return ok; });
  cache.set(key, p);
  return p;
}

async function strictly(table, columns) {
  const key = `${table}:${columns}`;
  const hit = await cache.get(key);
  if (hit === true || hit?.ok) return true;
  const { error } = await supabaseAdmin.from(table).select(columns).limit(1);
  if (error && !isMissing(error)) throw error;
  cache.set(key, { ok: !error, at: Date.now() });
  return !error;
}

module.exports = { schemaReady, isMissing };
