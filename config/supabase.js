/**
 * koott-b's Supabase clients (AD-15, AD-17, AD-11).
 *
 *   const { supabaseAdmin } = require('../config/supabase');   // tables, rpc and files (service role)
 *   const supabase = require('../config/supabase');            // sign-in checks only (anon key)
 *
 * With only the SUPABASE_* settings, both are plain clients of that one project. The database,
 * file storage and sign-in can each have an address and key of their own instead (story 1.4;
 * DATABASE_API_URL, STORAGE_URL, AUTH_URL in config/env.js). Callers do not change:
 *   supabaseAdmin.from() / .rpc()  go to the database API
 *   supabaseAdmin's storage        goes to file storage (through utils/storage)
 *   supabase.auth                  goes to the sign-in service
 * Each client then holds only its own key and calls only its own API over HTTP: anything else
 * asked of it (a table read on the sign-in client, say) is refused here, before a request is made.
 * Realtime is not covered, and nothing in koott-b uses it: its socket does not go through this
 * fetch, and would open on the client's own address with the client's own key.
 *
 * No call follows a redirect: fetch would carry the `apikey` header to the new host.
 */
const env = require('../config/env');
const { createClient } = require('@supabase/supabase-js');
// Dev-only per-request database timing (DEBUG_DB_TIMING=1); a no-op otherwise.
const dbTiming = require('../utils/dbTiming');
const { refuseUnfiltered } = require('../utils/unfilteredWrite');
// Therapists' expertise, stored as text beside the old system, reads as a list (story 2.4).
const { readExpertiseAsList } = require('../utils/expertiseText');

// An address without its key, or a wrong one, stops here too: scripts/ do not run env.check().
const addressProblems = env.serviceAddressProblems();
if (addressProblems.length) throw new Error(env.describe(addressProblems));

// Prefers the shared NEXT_PUBLIC_* env vars so frontend and backend use the same Supabase
// project; falls back to the backend-only SUPABASE_* vars.
const { database, files, auth } = env.serviceAddresses();
const missing = [
  [database.url && files.url && auth.url, 'SUPABASE_URL'],
  [auth.key, 'SUPABASE_ANON_KEY'],
  [database.key && files.key, 'SUPABASE_SERVICE_ROLE_KEY'],
].filter(([value]) => !value).map(([, name]) => name);
if (missing.length) {
  throw new Error(`Missing Supabase environment variables: ${missing.join(', ')}`);
}

// Every Supabase call gives up after SUPABASE_TIMEOUT_MS (default 20 s; file storage 2 min):
// without it a slow database kept each request — and the browser — waiting indefinitely.
const TIMEOUT_MS = env.SUPABASE_TIMEOUT_MS;
const send = (input, init, { url, files: slow }) => {
  const ms = slow ? Math.max(TIMEOUT_MS, 120000) : TIMEOUT_MS;
  const signal = init.signal ? AbortSignal.any([init.signal, AbortSignal.timeout(ms)]) : AbortSignal.timeout(ms);
  const options = { ...init, signal, redirect: 'error' };
  if (!dbTiming.ENABLED) return fetch(input, options);
  const started = performance.now();
  const what = `${(init.method || 'GET').toUpperCase()} ${url.replace(/^https?:\/\/[^/]+\/(rest|storage|auth)\/v1\//, '$1:').slice(0, 160)}`;
  return fetch(input, options).finally(() => dbTiming.record(started, performance.now(), what));
};
const timedFetch = (input, init = {}) => {
  const url = typeof input === 'string' ? input : (input instanceof URL ? input.href : input?.url || '');
  const sent = send(input, init, { url, files: /\/storage\/v1\//.test(url) });
  return /\/rest\/v1\//.test(url) ? sent.then(readExpertiseAsList) : sent;
};

/**
 * The fetch of a client that serves one part. supabase-js always calls <address>/<api>/v1/...;
 * only those calls go through, to `root` when the part is served from somewhere else
 * (PostgREST answers at /, not at /rest/v1).
 */
const partFetch = (api, address, root) => {
  const prefix = new URL(`${api}/v1`, `${address.trim().replace(/(?<!\/)\/+$/, '')}/`).href;
  return async (input, init = {}) => {
    const url = String(input);
    const rest = url.slice(prefix.length);
    if (!url.startsWith(prefix) || !/^([/?]|$)/.test(rest)) {
      throw new Error(`config/supabase: this client only calls the ${api} API`);
    }
    // `root`: a database of its own, which has no safeupdate as Supabase has.
    const refused = root && refuseUnfiltered(init.method, rest);
    if (refused) return refused;
    const answer = await send(`${root || prefix}${rest}`, init, { url: `${api}:${rest.replace(/^\//, '')}`, files: api === 'storage' });
    return api === 'rest' ? readExpertiseAsList(answer) : answer;
  };
};

const ADMIN_AUTH = {
  autoRefreshToken: false,
  persistSession: false
};

let supabase;
let supabaseAdmin;
if (!database.own && !files.own && !auth.own) {
  // Create client with anonymous key for user operations
  supabase = createClient(auth.url, auth.key, { global: { fetch: timedFetch } });

  // Create client with service role key for admin operations (bypasses RLS)
  supabaseAdmin = createClient(database.url, database.key, { auth: ADMIN_AUTH, global: { fetch: timedFetch } });
} else {
  supabase = createClient(auth.url, auth.key, { global: { fetch: partFetch('auth', auth.url) } });
  supabaseAdmin = createClient(database.url, database.key, {
    auth: ADMIN_AUTH,
    global: { fetch: partFetch('rest', database.url, database.own ? database.url : undefined) }
  });
  // Files come from a client of their own, so they carry the storage address and key.
  const { storage } = createClient(files.url, files.key, { auth: ADMIN_AUTH, global: { fetch: partFetch('storage', files.url) } });
  Object.assign(supabaseAdmin, { storage });
}

// Export both for backward compatibility
module.exports = supabase;
module.exports.supabaseAdmin = supabaseAdmin;
