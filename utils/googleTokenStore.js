/**
 * Google OAuth tokens in the database (story 13.4a; AD-18): table google_oauth_tokens,
 * migration 0043. Nothing is kept on local disk, so a container can be replaced at any time.
 *
 *   const store = require('./googleTokenStore');
 *   await store.load('meet')       // { access_token, refresh_token, expiry_date, scope, token_type } or null
 *   await store.save('meet', { access_token, refresh_token, expiry_date })  // merged into the row
 *
 * Accounts: 'meet' (the Meet account, utils/meetLinkService.js) and 'calendar' (the calendar
 * account, utils/googleOAuthClient.js). Tokens use Google's own field names. A value left out
 * of save() keeps what the row has (Google sends a refresh token only the first time).
 * Errors are logged without any token and never thrown: a failed write only means the next
 * start refreshes again.
 */
const { supabaseAdmin } = require('../config/supabase');

const TABLE = 'google_oauth_tokens';
const FIELDS = ['access_token', 'refresh_token', 'expiry_date', 'scope', 'token_type'];
const ACCOUNTS = ['meet', 'calendar'];

function pick(tokens) {
  const out = {};
  FIELDS.forEach((f) => {
    const v = tokens && tokens[f];
    if (v !== undefined && v !== null && v !== '') out[f] = f === 'expiry_date' ? Number(v) : v;
  });
  return out;
}

async function load(account) {
  if (!ACCOUNTS.includes(account)) throw new Error(`googleTokenStore: unknown account ${account}`);
  try {
    const { data, error } = await supabaseAdmin.from(TABLE).select(FIELDS.join(', ')).eq('account', account).maybeSingle();
    if (error) {
      console.warn(`⚠️ Google ${account} tokens not read:`, error.code || error.message);
      return null;
    }
    return data ? pick(data) : null;
  } catch (err) {
    console.warn(`⚠️ Google ${account} tokens not read:`, err.message);
    return null;
  }
}

async function save(account, tokens) {
  if (!ACCOUNTS.includes(account)) throw new Error(`googleTokenStore: unknown account ${account}`);
  try {
    const prev = (await load(account)) || {};
    const row = { account, ...prev, ...pick(tokens), updated_at: new Date().toISOString() };
    const { error } = await supabaseAdmin.from(TABLE).upsert(row, { onConflict: 'account' });
    if (error) {
      console.warn(`⚠️ Google ${account} tokens not saved:`, error.code || error.message);
      return false;
    }
    return true;
  } catch (err) {
    console.warn(`⚠️ Google ${account} tokens not saved:`, err.message);
    return false;
  }
}

module.exports = { load, save, ACCOUNTS };
