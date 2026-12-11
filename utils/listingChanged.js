/**
 * A therapist listing changed (the database trigger on `psychologists` says so — see
 * supabase/migrations/0037_listing_changed_webhook.sql). Two caches hold the list:
 *  1. koott-b's own public cache (utils/cache.js) — cleared here at once;
 *  2. the home page koott-f builds on its server (lib/homeTherapists.js) — told to
 *     rebuild through its /api/revalidate hook.
 * A bulk change (an import of 32 rows fires 32 statements) is folded into one call to
 * koott-f, sent once the changes have been quiet for DEBOUNCE_MS.
 */
const env = require('../config/env');
const { globalCache } = require('./cache');

const DEBOUNCE_MS = 1500;
let timer = null;

async function tellFrontend() {
  const url = env.FRONTEND_REVALIDATE_URL;
  const secret = env.FRONTEND_REVALIDATE_SECRET;
  if (!url || !secret) return { skipped: true };
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'x-revalidate-secret': secret },
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) console.error(`⚠️  listing refresh: koott-f answered ${res.status}`);
    return { status: res.status };
  } catch (e) {
    console.error('⚠️  listing refresh: koott-f unreachable:', e.message);
    return { error: e.message };
  }
}

function listingChanged(source = 'unknown') {
  globalCache.clearPrefix('public:');
  clearTimeout(timer);
  timer = setTimeout(() => {
    timer = null;
    console.log(`🔄 therapist listing changed (${source}) — refreshing the home page`);
    tellFrontend();
  }, DEBOUNCE_MS);
  if (timer.unref) timer.unref();
}

module.exports = { listingChanged, tellFrontend, DEBOUNCE_MS };
