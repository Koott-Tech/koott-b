/**
 * The passwords of accounts (story 5.10): which row a sign-in reads, whether the password is right,
 * and every way to a new one. All writes are SQL functions of migration 0065, one transaction each
 * (setEmail: of 0074, on top of it).
 *
 *   findSignInAccount(email)          { table, row } the sign-in reads for this email, or null:
 *                                     psychologists, else users, else a client row from before
 *                                     that has no login of its own
 *   rowsWithEmail(table, email)       the rows whose stored email is this one (lower case), in any letter case
 *   accountOf(role, id)               { table, row } of a signed-in person
 *   checkPassword(account, typed)     { ok, known }. The same work for every account, with or
 *                                     without a password, and for none. known: the typed password
 *                                     follows a rule (utils/knownPasswords) and opened this
 *                                     account, or did until it was closed. ok is false then
 *   refusedKnownPassword(account)     closes the account's password, once, and sends the help email,
 *                                     once a day. Call it after the answer: afterAnswer(res, fn)
 *   newPasswordErrors(password, emails)  the policy's errors, and one for a password that follows a
 *                                     rule (it would be refused at the next sign-in)
 *   newPasswordErrorsFor(account, password, emails)  the same, with every email of the account
 *   madeByRule(account, password)     follows a rule with one of the account's emails
 *   setPassword({ account, link, code, ... }) the new password in every table, earlier sign-ins ended
 *   makeLogin(table, row, { ownWay }) a new login: { row }, { taken: table } or { error }. ownWay: a
 *                                     client's own (sign-up, booking, lead)
 *   setEmail({ account, email, roles })  a new email given by staff; the ways in from before it end, a
 *                                     connected Google account too (migration 0074)
 *   sendReset(account)                "Forgot password": a code, a link, or nothing (5 an hour)
 *   rightCode(email, code)            counts one try of an emailed code; its hash when it is right
 *   accountOfLink(token)              the account of a reset link that still works, or null
 *                                     `site`, last in these three and in setPassword: the address where
 *                                     it was asked for, the only one where it works (utils/sites)
 */
const crypto = require('crypto');
const env = require('../config/env');
const { supabaseAdmin } = require('../config/supabase');
const passwordHash = require('../utils/passwordHash');
const { withinEmailMax } = require('../utils/emailAddress');
const { validatePassword } = require('../utils/passwordPolicy');
const { followsRule, isClosed, closedHash, currentRules } = require('../utils/knownPasswords');
const tokenRevocation = require('../utils/tokenRevocation');
const emailCodes = require('../utils/emailVerificationService');
const limits = require('../utils/accountLockout');
const logger = require('../utils/logger');
const { tiedTo, linksSite } = require('../utils/sites');

const LINK_HOURS = 24;
const RESET_EMAILS_PER_HOUR = 5;
const CODE_MS = 15 * 60 * 1000;
const CODE_TRIES = 5;
const sameText = (a, b) => String(a || '').trim().toLowerCase() === b;

/** The ways a Gmail address may be stored (dots do not count there), the typed one first. */
function storedForms(email) {
  const at = email.lastIndexOf('@');
  if (email.slice(at) !== '@gmail.com') return [email];
  const plain = email.slice(0, at).replace(/\./g, '');
  const local = email.slice(0, at);
  return [...new Set([local, plain, `${local.charAt(0)}.${local.slice(1)}`, `${local.slice(0, -1)}.${local.slice(-1)}`])]
    .map((l) => `${l}@gmail.com`);
}

/**
 * The rows of `table` whose stored email is `email` (lower case), in any letter case. `ilike` finds any
 * letter case, and reads % _ and * as "anything". % and _ are escaped; for * PostgREST has no escape, so
 * it is asked for as any one letter. The answer is compared again here: only the email itself ever counts.
 */
async function rowsWithEmail(table, email) {
  const { data, error } = await supabaseAdmin.from(table).select('*')
    .ilike('email', email.replace(/[\\%_]/g, '\\$&').replace(/\*/g, '_')).limit(20);
  if (error) throw Object.assign(new Error(`Account lookup failed (${table})`), { code: error.code });
  return (data || []).filter((r) => sameText(r.email, email));
}

/** The rows that a sign-in reads, one list per form (storedForms). All forms are asked for at once, so an address without an account costs no more questions than one with. */
async function rowsByEmail(table, forms) {
  const found = await Promise.all(forms.map((form) => rowsWithEmail(table, form)));
  return found.map((rows) => rows.filter((r) => table !== 'clients' || (!r.user_id && r.password_hash)));
}

/** Of rows that differ in letter case only, the one that was there first: a later one is no reason to keep its owner out. */
const firstMade = (rows) => [...rows].sort((a, b) => String(a.created_at || '9').localeCompare(String(b.created_at || '9')) || String(a.id).localeCompare(String(b.id)))[0];

/**
 * The account whose stored email is the one typed, in any letter case; another Gmail spelling counts
 * only when no table has that one. So a row that somebody made with another spelling of an email never
 * stands before the row with the email itself. Among equals: therapists, logins, old client rows.
 */
async function findSignInAccount(email) {
  const clean = String(email || '').trim().toLowerCase();
  if (!clean || !withinEmailMax(clean)) return null;
  const tables = ['psychologists', 'users', 'clients'];
  const forms = storedForms(clean);
  const found = await Promise.all(tables.map((t) => rowsByEmail(t, forms)));
  const pick = (wanted) => tables.flatMap((table, t) => wanted.flatMap((i) => (found[t][i].length ? [{ table, row: firstMade(found[t][i]) }] : [])))[0];
  return pick([0]) || pick(forms.map((_, i) => i).slice(1)) || null;
}

async function accountById(table, id) {
  const { data, error } = await supabaseAdmin.from(table).select('*').eq('id', id).maybeSingle();
  if (error) throw Object.assign(new Error(`Account lookup failed (${table})`), { code: error.code });
  return data ? { table, row: data } : null;
}

/** The row a signed-in person signs in with: usually their own, else the one their email opens. */
async function accountOf(role, id) {
  const own = role === 'psychologist'
    ? await accountById('psychologists', id) || await accountById('users', id)
    : await accountById('users', id) || await accountById('clients', id);
  return own && (await findSignInAccount(own.row.email) || own);
}

/** Every email Koott holds for this account: a rule may have been used with any of them. */
async function emailsOf({ table, row }) {
  const login = table === 'users' ? row.id : row.user_id || row.id;
  const found = await Promise.all([['users', 'id'], ['clients', 'user_id'], ['psychologists', 'user_id']]
    .map(([t, key]) => supabaseAdmin.from(t).select('email').eq(key, login).limit(20)));
  return [row.email, ...found.flatMap((f) => f.data || []).map((r) => r.email)];
}

/** place: this request's place in the line for passwords (utils/passwordHash.js), taken before its try was counted. */
async function checkPassword(account, typed, place, alsoEmails = []) {
  const hash = account && account.row.password_hash;
  const [same, emails] = await Promise.all([passwordHash.check(typed, hash, place), account ? emailsOf(account) : []]);
  const known = (same || isClosed(hash)) && followsRule(typed, [...emails, ...alsoEmails], currentRules());
  return { ok: same && !known, known };
}

/** Does the account still hold the password that was checked? Waits for one that is being stored. */
async function stillHolds({ table, row }) {
  const { data, error } = await supabaseAdmin.rpc('password_unchanged', { p_table: table, p_id: row.id, p_hash: row.password_hash });
  if (error) throw Object.assign(new Error('Password not checked again'), { code: error.code });
  return data === true;
}

function newPasswordErrors(password, emails = []) {
  const { errors } = validatePassword(password);
  if (!errors.length && followsRule(password, emails, currentRules())) return ['Password is too common. Please choose a more unique password'];
  return errors;
}
const newPasswordErrorsFor = async (account, password, emails = []) => newPasswordErrors(password, [...await emailsOf(account), ...emails]);
const madeByRule = async (account, password) => followsRule(password, await emailsOf(account), currentRules());

/** Run fn once the answer has left (or the caller has gone), so neither its time nor its outcome shows. */
function afterAnswer(res, fn) {
  const run = () => Promise.resolve().then(fn)
    .catch((err) => logger.error({ event: 'auth.after-answer-failed', code: err && err.code }, 'Work after a sign-in answer failed'));
  if (!res.writableFinished && typeof res.once === 'function') res.once('close', run);
  else setImmediate(run);
}

const linkHash = (token, site) => crypto.createHmac('sha256', `${env.JWT_SECRET}:password-link`).update(tiedTo(site, String(token))).digest('hex');

async function refusedKnownPassword({ table, row }) {
  // It changes the account: at the next try, when the bookings door is open again (story 2.3)
  if (!require('../utils/switchDoors').bookingsOpen()) return;
  if (!isClosed(row.password_hash)) {
    const cutoffMs = Date.now();
    const { data: closed, error } = await supabaseAdmin.rpc('close_known_password', {
      p_table: table, p_id: row.id, p_expected: row.password_hash, p_closed: closedHash(), p_cutoff: new Date(cutoffMs).toISOString(),
    });
    if (error) throw error;
    if (closed) {
      tokenRevocation.noteCutoff([row.id], cutoffMs);
      logger.info({ event: 'auth.known-password.closed', table }, 'A password on the list of those not accepted was closed at a sign-in');
    } else {
      const now = await accountById(table, row.id);
      if (!now || !isClosed(now.row.password_hash)) return; // the owner has a new password meanwhile
    }
  }
  if (row.is_active !== false) await sendHelp({ table, row });
}

/**
 * The one help email of the day. The day is used up before the mail is handed over: a mail server
 * that fails must not turn many tries into many emails. "Forgot password" does not depend on it.
 * The link's secret stands after the #, which browsers send to no server.
 */
async function sendHelp({ table, row }) {
  const link = newLink(linksSite());
  const { data: mine, error } = await supabaseAdmin.rpc('claim_password_help', { p_table: table, p_id: row.id, p_link: link.hash, p_expires: link.expires });
  if (error) throw error;
  if (!mine) return;
  await sendLink(row, link.url, 'help');
}

function newLink(site) {
  const token = crypto.randomBytes(32).toString('base64url');
  return {
    hash: linkHash(token, site),
    url: new URL(`/login#reset=${token}`, site || env.FRONTEND_URL).href,
    expires: new Date(Date.now() + LINK_HOURS * 60 * 60 * 1000).toISOString(),
  };
}

/** What an email with a link for a new password says. 'help': we ask for a new one; 'reset': they did. */
const LINK_WORDS = {
  help: (url) => ['Please choose a new password - Koott', [
    'Your Koott password has to be changed before you can sign in with it again. Your account and everything in it are as you left them.',
    'Choose a new password here:',
    url,
    `The link works once, for ${LINK_HOURS} hours. After that, use "Forgot password" on the sign-in page.`,
  ]],
  reset: (url) => ['Reset Your Password - Koott', [
    'Somebody, hopefully you, asked for a new password for your Koott account. This time you get a link instead of a code.',
    'Choose a new password here:',
    url,
    `The link works once, for ${LINK_HOURS} hours. If you did not ask for it, you can ignore this email: your password stays as it is.`,
  ]],
};
function linkMail(url, why) {
  const [subject, text] = LINK_WORDS[why](url);
  const lines = ['Hello,', ...text, 'Koott never asks for your password by email or phone. If you need help, please contact us.', 'The Koott Team'];
  return {
    subject,
    text: lines.join('\n\n'),
    html: lines.map((l) => (l === url ? `<p><a href="${url}">Choose a new password</a></p>` : `<p>${l}</p>`)).join('\n'),
  };
}

async function sendLink(row, url, why) {
  try {
    await require('../utils/emailService').sendEmail({
      to: row.email,
      ...linkMail(url, why),
      about: { kind: 'Link for a new password (nobody can send it again; "Forgot password" makes a new one)', id: row.id },
    });
  } catch (err) {
    logger.error({ event: 'auth.password-link.not-sent', code: err && err.code }, 'Email with a password link not sent');
  }
}

/** "Forgot password". What is sent, if anything, is decided in the database (claim_reset_email). */
async function sendReset({ table, row }, site = null) {
  const code = emailCodes.generateOTP();
  const link = newLink(site);
  const role = table === 'psychologists' ? 'psychologist' : table === 'clients' ? 'client' : row.role;
  const { data: kind, error } = await supabaseAdmin.rpc('claim_reset_email', {
    p_table: table, p_id: row.id, p_email: row.email, p_role: role,
    p_code: emailCodes.hashOTP(row.email, tiedTo(site, code)), p_code_ms: CODE_MS, p_max_tries: CODE_TRIES,
    p_link: link.hash, p_link_expires: link.expires, p_max_emails: RESET_EMAILS_PER_HOUR,
  });
  if (error) throw error;
  if (kind === 'code') await emailCodes.sendOTPEmail(row.email, code, 'password_reset', role);
  if (kind === 'link') {
    await sendLink(row, link.url, 'reset');
  }
  if (!kind) logger.info({ event: 'auth.forgot-password.enough' }, 'No further reset email for this account within the hour');
}

async function rightCode(email, code, site = null) {
  const hash = emailCodes.hashOTP(email, tiedTo(site, String(code || '').trim()));
  const { data, error } = await supabaseAdmin.rpc('use_reset_code', { p_email: email, p_code: hash, p_max_tries: CODE_TRIES });
  if (error) throw Object.assign(new Error('Reset code not checked'), { code: error.code });
  return data === true ? hash : null;
}

async function accountOfLink(token, site = null) {
  if (typeof token !== 'string' || !/^[\w-]{43}$/.test(token)) return null;
  const { data, error } = await supabaseAdmin.from('password_links').select('account_table, account_id')
    .eq('token_hash', linkHash(token, site)).gt('expires_at', new Date().toISOString()).maybeSingle();
  if (error) throw Object.assign(new Error('Reset link lookup failed'), { code: error.code });
  return data ? accountById(data.account_table, data.account_id) : null;
}

/**
 * The new password, or nothing at all. Answers { ok, cutoffMs, reason }; reason: link, not_found,
 * changed, code, role (the SQL function's), or failed (the database gave no answer).
 *   checked      only while the account still holds the password that was just checked
 *   code         only with this emailed code (its hash, from rightCode), which is used up
 *   place        in the line for passwords, taken before a code was tried or anything stored
 *   roles        given by staff: only when every login that changes has one of these roles
 */
async function setPassword({ account, link = null, code = null, password, reason, checked = false, roles = null, place, site = null }) {
  const hash = await passwordHash.hash(password, place);
  const { data, error } = await supabaseAdmin.rpc('set_account_password', {
    p_table: account.table,
    p_id: account.row.id,
    p_hash: hash,
    p_reason: reason,
    p_cutoff: new Date().toISOString(),
    p_check: checked,
    p_expected: checked ? account.row.password_hash : null,
    p_link: link ? linkHash(link, site) : null,
    p_code: code,
    p_roles: roles,
  });
  if (error || !data) {
    logger.error({ event: 'auth.password-not-set', reason, code: error && error.code }, 'New password not stored');
    return { ok: false, reason: 'failed' };
  }
  if (!data.ok) return { ok: false, reason: data.reason };
  tokenRevocation.noteCutoff(data.ids, data.cutoff);
  await limits.succeeded(limits.accountKey(account.row.email));
  return { ok: true, cutoffMs: data.cutoff };
}

/**
 * A new row in users or psychologists, unless its email opens a login already, in any letter case or
 * Gmail spelling. Looked at and stored in one step, so of two at the same moment one is made.
 * With ownWay a therapist may have a client login with exactly their email, as always: the sign-in
 * reads the therapist's row first, so it keeps nobody out. Another spelling of it is refused.
 */
async function makeLogin(table, row, { ownWay = false } = {}) {
  const { data, error } = await supabaseAdmin.rpc('make_login', { p_table: table, p_row: row, p_own_way: ownWay });
  if (error && error.code === '23505') return { taken: table }; // a sign-up of the same email got in between
  if (error || !data) return { error: error || new Error('No answer to make_login') };
  return data.ok ? { row: data.row } : { taken: data.taken };
}

/** A new email by staff, or nothing at all: { ok, reason: not_found | taken | role | failed }. */
async function setEmail({ account, email, roles }) {
  const { data, error } = await supabaseAdmin.rpc('change_account_email', {
    p_table: account.table, p_id: account.row.id, p_email: email, p_roles: roles, p_cutoff: new Date().toISOString(),
  });
  if (error || !data) {
    logger.error({ event: 'auth.email-not-set', code: error && error.code }, 'New email not stored');
    return { ok: false, reason: 'failed' };
  }
  if (data.ok) tokenRevocation.noteCutoff(data.ids, data.cutoff);
  return { ok: data.ok, reason: data.reason };
}

/** Would staff with these roles in reach change a login beyond it? Asked before anything is saved. */
async function beyondReach({ table, row }, roles) {
  const { data, error } = await supabaseAdmin.rpc('sign_in_rows', { p_table: table, p_id: row.id, p_all: true });
  if (error) throw Object.assign(new Error('Logins not looked up'), { code: error.code });
  return (data || []).some((r) => !roles.includes(r.role));
}

/** Said once at the start (server.js): what is missing for the sign-in. */
async function reportSetup() {
  if (env.koottEnv() === 'demo' && !env.KNOWN_PASSWORD_RULES) {
    logger.warn({ event: 'auth.setup.no-known-password-rules' }, 'KNOWN_PASSWORD_RULES is not set: the passwords it lists are not refused here');
  }
  if (!(await require('../utils/schemaReady').schemaReady('password_reset_sent', 'account'))) {
    logger.error({ event: 'auth.setup.migration-missing' }, 'Migration 0065 is not applied (or the database does not answer): nobody can sign in with a password');
  }
}

module.exports = {
  findSignInAccount,
  rowsWithEmail,
  accountById,
  accountOf,
  checkPassword,
  stillHolds,
  refusedKnownPassword,
  newPasswordErrors,
  newPasswordErrorsFor,
  madeByRule,
  setPassword,
  makeLogin,
  linkMail,
  LINK_WORDS,
  setEmail,
  beyondReach,
  sendReset,
  rightCode,
  accountOfLink,
  reportSetup,
  afterAnswer,
  LINK_HOURS,
  RESET_EMAILS_PER_HOUR,
};
