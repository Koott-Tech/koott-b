/**
 * Point the database's listing trigger (migrations 0037 and 0059) at this environment's koott-b.
 *
 *   LISTING_WEBHOOK_URL=http://host.docker.internal:5001/api/internal/listing-changed \
 *     node scripts/setListingWebhook.js          # local Supabase (Docker) → this Mac
 *   node scripts/setListingWebhook.js --off      # stop calling anything
 *
 * Hosted Supabase: the URL must use a hostname, not a bare IP — pg_net's calls to an IP
 * time out without connecting. The demo uses http://16-4-192-245.sslip.io/api/internal/listing-changed
 * (sslip.io resolves to the IP in the name); nginx sends /api/internal/ on :80 to koott-b.
 *
 * Without pg_net (plain Postgres, RDS) koott-b's worker makes the call, so the URL is the API as
 * the worker reaches it (jobs/listingRefreshJob.js). In production that is the API's public address: the
 * call then goes to CloudFront's own name under it (utils/listingChanged.js), also before that name leads there.
 *
 * The secret is LISTING_WEBHOOK_SECRET from .env (the same value koott-b checks).
 */
require('dotenv').config();

(async () => {
  const { supabaseAdmin: sb } = require('../config/supabase');
  if (process.argv.includes('--off')) {
    const { error } = await sb.from('internal_webhooks').delete().eq('name', 'listing_changed');
    if (error) throw error;
    console.log('listing webhook removed');
    return;
  }
  const url = process.env.LISTING_WEBHOOK_URL;
  const secret = process.env.LISTING_WEBHOOK_SECRET;
  if (!url || !secret) {
    console.error('set LISTING_WEBHOOK_URL and LISTING_WEBHOOK_SECRET');
    process.exit(1);
  }
  const { data: is } = await sb.from('internal_webhooks').select('url, secret').eq('name', 'listing_changed').maybeSingle();
  if (is?.url === url && is.secret === secret) { console.log(`listing webhook → ${url}, as before`); return; }
  const { error } = await sb.from('internal_webhooks')
    .upsert({ name: 'listing_changed', url, secret, updated_at: new Date().toISOString() });
  if (error) throw error;
  console.log(`listing webhook → ${url}`);
})().catch((e) => { console.error(e.message || e); process.exit(1); });
