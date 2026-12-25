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
 */
const { globalCache } = require('./cache');
const logger = require('./logger');
const { revalidateTags } = require('./revalidate');

const DEBOUNCE_MS = 1500;
const HOOK_TIMEOUT_MS = 5000;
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
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-webhook-secret': secret },
      body: JSON.stringify(body),
      redirect: 'manual', // the secret goes to this address only
      signal: AbortSignal.timeout(HOOK_TIMEOUT_MS),
    });
    return res.ok ? null : `status ${res.status}`;
  } catch (_) {
    return 'unreachable';
  }
}

module.exports = { listingChanged, tellFrontend, callHook, DEBOUNCE_MS, HOOK_TIMEOUT_MS };
