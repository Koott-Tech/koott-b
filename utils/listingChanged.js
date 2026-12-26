/**
 * A therapist listing changed (the database trigger on `psychologists` says so — see
 * supabase/migrations/0037_listing_changed_webhook.sql). Two caches hold the list:
 *  1. koott-b's own public cache (utils/cache.js) — cleared here at once;
 *  2. the home page koott-f builds on its server (lib/homeTherapists.js) — told to
 *     rebuild through its /api/revalidate hook (utils/revalidate.js, story 6.1).
 * A bulk change (an import of 32 rows fires 32 statements) is folded into one call to
 * koott-f, sent once the changes have been quiet for DEBOUNCE_MS.
 *
 * The call to koott-f is the one it has always been: no body, which koott-f reads as
 * "expire `therapists` and rebuild Home".
 *
 * Another process (the worker, a command) cannot empty the API's memory itself. callHook() asks the
 * API for it, at the address in `internal_webhooks`: every public answer is forgotten before the API
 * replies.
 *
 * Where that call goes, because it carries a secret: with API_FRONT (each release gives it) to CloudFront's own
 * name of the API, asked for under the name in the row (utils/siteFront.js). Without it only where this is surely
 * not production to the address as it stands: a public name can lead to nobody or to somebody else. The database
 * trigger calls the row's address itself only where pg_net exists (Supabase); on RDS the job listing-refresh calls.
 */
const env = require('../config/env');
const { globalCache } = require('./cache');
const logger = require('./logger');
const { revalidateTags } = require('./revalidate');
const { isFront, callFront } = require('./siteFront');

const DEBOUNCE_MS = 1500;
const HOOK_TIMEOUT_MS = 5000;
const NO_API_FRONT = "not sent, because this program does not know CloudFront's own name of the API (API_FRONT)";
let timer = null;

/** The listing's call to koott-f (no body). Never rejects. */
const tellFrontend = () => revalidateTags();

function listingChanged(source = 'unknown') {
  globalCache.clearPrefix('public:');
  clearTimeout(timer);
  timer = setTimeout(() => {
    timer = null;
    logger.info({ event: 'listing.changed', source }, 'Therapist listing changed: refreshing the home page');
    tellFrontend();
  }, DEBOUNCE_MS); // not unref()'d: an API that is stopping still makes this call
}

/** `hook`: the row { url, secret }. → null when the API took it, else the reason, without address or secret. */
async function callHook({ url, secret }, body) {
  const front = env.API_FRONT;
  if (front ? !isFront(front) : !env.surelyNotProduction()) return NO_API_FRONT;
  const call = { method: 'POST', headers: { 'content-type': 'application/json', 'x-webhook-secret': secret }, body: JSON.stringify(body) };
  try {
    const { status } = front
      ? await callFront({ ...call, front, address: url, timeoutMs: HOOK_TIMEOUT_MS })
      : await fetch(url, { ...call, redirect: 'manual', signal: AbortSignal.timeout(HOOK_TIMEOUT_MS) }); // the secret goes to this address only
    return status >= 200 && status < 300 ? null : `status ${status}`;
  } catch (_) {
    return 'unreachable';
  }
}

module.exports = { listingChanged, tellFrontend, callHook, DEBOUNCE_MS, HOOK_TIMEOUT_MS, NO_API_FRONT };
