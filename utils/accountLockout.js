/**
 * How many passwords may be tried (story 5.10). Counted in the database (migration 0065,
 * sign_in_limits), so the limits hold over every koott-b process and after a restart, and tries at
 * the same moment take turns.
 *
 *   per account   5 wrong ones, then 30 minutes of none; the count ends with a right password, a
 *                 new password, or 30 minutes without a try
 *   per address   30 wrong ones in 15 minutes, over all accounts (an IPv6 /64 counts as one)
 *
 * A try is counted before the password is looked at and given back when it was right. An email
 * without an account is counted the same way, so the answer does not say which emails have one. A
 * lock stops passwords only: a reset code or link and Google sign-in work during it, and a new
 * password ends it.
 *
 * The keys are hashes. Every way to write a Gmail address that opens the same account (dots) has
 * one key.
 */
const crypto = require('crypto');
const env = require('../config/env');
const { supabaseAdmin } = require('../config/supabase');
const logger = require('./logger');

const PER_ACCOUNT = Object.freeze({ max: 5, ms: 30 * 60 * 1000 });
const PER_ADDRESS = Object.freeze({ max: 30, ms: 15 * 60 * 1000 });

const hashed = (kind, value) => `${kind}:${crypto.createHmac('sha256', `${env.JWT_SECRET}:sign-in-limits`).update(value).digest('hex')}`;

function sameAccount(email) {
  const clean = String(email || '').trim().toLowerCase();
  const at = clean.lastIndexOf('@');
  return clean.slice(at) === '@gmail.com' ? `${clean.slice(0, at).replace(/\./g, '')}@gmail.com` : clean;
}
const accountKey = (email) => hashed('account', sameAccount(email));
const addressKey = (address) => hashed('address', String(address || 'unknown'));

/**
 * Count one try. Answers { blocked: null | 'account' | 'address', until: Date | null }. Throws when
 * it could not be counted: no password is checked then.
 */
async function begin(key, address = null) {
  const { data, error } = await supabaseAdmin.rpc('sign_in_try', {
    p_account: key,
    p_account_max: PER_ACCOUNT.max,
    p_account_ms: PER_ACCOUNT.ms,
    ...(address && { p_address: addressKey(address), p_address_max: PER_ADDRESS.max, p_address_ms: PER_ADDRESS.ms }),
  });
  if (error || !data) throw Object.assign(new Error('The sign-in limit could not be read (is migration 0065 applied?)'), { code: error && error.code });
  return { blocked: data.blocked || null, until: data.until ? new Date(data.until) : null };
}

/** The password was right, or a new one was set. Never throws: only the count stays. */
async function succeeded(key, address = null) {
  const { error } = await supabaseAdmin.rpc('sign_in_ok', { p_account: key, ...(address && { p_address: addressKey(address) }) });
  if (error) logger.warn({ event: 'auth.limit-not-cleared', code: error.code }, 'Sign-in limit not cleared');
}

/**
 * True for the first caller with this value, false for every later one until `ms` have passed, over
 * every koott-b process: the same count with room for one. Throws when it could not be counted.
 */
async function firstUse(kind, value, ms) {
  const { data, error } = await supabaseAdmin.rpc('sign_in_try', { p_account: hashed(kind, value), p_account_max: 1, p_account_ms: ms });
  if (error || !data) throw Object.assign(new Error('One-time use could not be checked (is migration 0065 applied?)'), { code: error && error.code });
  return !data.blocked;
}

const minutesUntil = (until) => Math.max(1, Math.ceil((until.getTime() - Date.now()) / 60000));

module.exports = { PER_ACCOUNT, PER_ADDRESS, accountKey, changeKey: (id) => hashed('change', String(id)), begin, succeeded, firstUse, minutesUntil };
