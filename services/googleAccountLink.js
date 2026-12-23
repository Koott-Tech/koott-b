/**
 * Which account a verified Google identity signs in to (story 10.4; AD-11; SB-02).
 *
 *   const { findGoogleAccount, linkGoogleAccount } = require('../services/googleAccountLink');
 *   const match = await findGoogleAccount(db, identity);   // identity from utils/googleIdentity
 *   // { refused: reason, accountId }                       → the caller answers 401
 *   // { none: true }                                       → a new client account
 *   // { kind: 'psychologist' | 'user', row, clientRow, link } or { kind: 'old-client', clientRow, link }
 *   await linkGoogleAccount(db, match, identity);           // stores the subject where `link` says
 *
 * Accounts are linked by the Google subject stored in `google_id`, never by email alone:
 *   1. a psychologists, users or clients row whose google_id is the subject (a clients row
 *      stands for its users account): signed in, even if the Google email changed;
 *   2. a row whose google_id is the Supabase user id the identity check returned (the old
 *      auth fallback wrote Supabase ids on the clients rows it created), with the same
 *      confirmed email: relinked to the subject, once;
 *   3. otherwise the email finds today's account (a therapist, else a users row). An account
 *      whose google_id is anything else (another subject, or a Supabase id that is not this
 *      person's) is refused, never given a second account. One with no google_id is linked
 *      to the subject, once: the first link by the confirmed Google email.
 *   4. no account with that email: a new client.
 *
 * With GOOGLE_SIGN_IN=direct (parallel AWS story 4.1; the identity then says googleRunsEmail) step 2
 * cannot occur, and step 3 is stricter: the stored email may be in any letter case, two accounts with
 * it are refused, and so is a first link when Google does not run the address itself, because
 * somebody else may own it by now. That client links from inside the account instead:
 *
 *   const match = await matchForLink(db, userId, identity);   // the same shape: { refused } or a match
 *
 * Precedence, as the email login: psychologists, then users, then clients. Writes are
 * conditional (`google_id` still what was read), so a subject is stored once.
 */

const { rowsWithEmail } = require('./accountPasswords');

const norm = (e) => (typeof e === 'string' ? e.trim().toLowerCase() : '');

/** Rows of `table` whose `col` is `value` (at most 2: more than one is ambiguous). */
async function rowsWhere(db, table, col, value) {
  const { data, error } = await db.from(table).select('*').eq(col, value).limit(2);
  if (error) throw Object.assign(new Error(`google account lookup failed (${table})`), { code: error.code });
  return Array.isArray(data) ? data : [];
}

/** The users row a clients row belongs to (null for an old clients-only row). */
async function userOfClient(db, clientRow) {
  if (!clientRow.user_id) return null;
  const { data, error } = await db.from('users').select('*').eq('id', clientRow.user_id).maybeSingle();
  if (error) throw Object.assign(new Error('google account lookup failed (users)'), { code: error.code });
  return data || null;
}

/** The clients row of a client users row, or null. */
async function clientOfUser(db, userRow) {
  if ((userRow.role || 'client') !== 'client') return null;
  const { data } = await db.from('clients').select('*').eq('user_id', userRow.id).maybeSingle();
  return data || null;
}

/** The account a google_id value points at, in precedence order; or { refused } / null. */
async function byGoogleId(db, value, { sameEmail } = {}) {
  const [psychologists, users, clients] = await Promise.all([
    rowsWhere(db, 'psychologists', 'google_id', value),
    rowsWhere(db, 'users', 'google_id', value),
    rowsWhere(db, 'clients', 'google_id', value),
  ]);
  const ok = (email) => !sameEmail || norm(email) === sameEmail;
  if (psychologists.length > 1 || users.length > 1) return { refused: 'google-id-on-several-accounts' };
  const [psychologist] = psychologists.filter((p) => ok(p.email));
  if (psychologist) return { kind: 'psychologist', row: psychologist, clientRow: null };
  const [user] = users.filter((u) => ok(u.email));
  if (user) return { kind: 'user', row: user, clientRow: await clientOfUser(db, user) };
  for (const clientRow of clients) {
    const owner = await userOfClient(db, clientRow);
    if (owner && ok(owner.email)) return { kind: 'user', row: owner, clientRow };
    if (!owner && !clientRow.user_id && ok(clientRow.email)) {
      // An old clients-only row: adopted only if no users row has the email already
      // (that account is found by email instead, and the old row is left as it is).
      const email = norm(clientRow.email);
      const taken = email ? await rowsWhere(db, 'users', 'email', email) : [];
      if (!taken.length) return { kind: 'old-client', row: null, clientRow };
    }
  }
  return null;
}

/**
 * A match found by a google_id value, checked: the account's own google_id (and its clients
 * row's) may only be empty, the subject or this person's old Supabase id. Anything else is
 * another Google account: refused, never overwritten.
 */
function settle(match, identity, from, previous) {
  const subject = String(identity.subject);
  const mine = (v) => v == null || v === '' || v === subject || (identity.supabaseUserId && v === String(identity.supabaseUserId));
  const own = match.row ? match.row.google_id : null;
  if (!mine(own)) return { refused: 'linked-to-another-google-account', accountId: match.row.id };
  const needs = match.kind === 'old-client'
    || (match.row && own !== subject)
    || (match.clientRow && match.clientRow.google_id !== subject && mine(match.clientRow.google_id));
  return { ...match, link: needs ? { from, previous } : null };
}

/** Step 3 of a direct sign-in: the account with this confirmed email, for its first link. */
async function byConfirmedEmail(db, identity, email) {
  const [psychologists, users, clients] = await Promise.all(['psychologists', 'users', 'clients'].map((t) => rowsWithEmail(t, email)));
  const found = psychologists.length ? psychologists : users;
  if (!found.length && !clients.length) return { none: true };
  const [row] = found;
  const accountId = (row || clients[0]).id;
  // Linked in the moment since step 1: the same person on another device.
  const linkedNow = row && row.google_id === String(identity.subject);
  if (!identity.googleRunsEmail && !linkedNow) return { refused: 'email-not-run-by-google', accountId };
  if (!row) return { none: true }; // only a contact holds it: a new account, as before (4.2 joins them)
  if (found.length > 1) return { refused: 'email-on-several-accounts', accountId };
  const kind = psychologists.length ? 'psychologist' : 'user';
  return settle({ kind, row, clientRow: kind === 'user' ? await clientOfUser(db, row) : null }, identity, 'email', null);
}

/** The signed-in client's own account, when this Google identity may be linked to it. */
async function matchForLink(db, userId, identity) {
  const refused = (reason) => ({ refused: reason, accountId: userId });
  const [row] = await rowsWhere(db, 'users', 'id', userId);
  if (!row || row.role !== 'client') return refused('link-not-a-client');
  const clients = await rowsWhere(db, 'clients', 'user_id', userId);
  if (row.google_id || clients.some((c) => c.google_id)) return refused('link-account-has-a-google-id');
  if (norm(row.email) !== identity.email) return refused('link-another-email');
  const holders = await Promise.all(['psychologists', 'users', 'clients'].map((t) => rowsWhere(db, t, 'google_id', String(identity.subject))));
  if (holders.some((rows) => rows.length)) return refused('link-google-id-on-another-account');
  return { kind: 'user', row, clientRow: clients[0] || null, link: { from: 'account', previous: null } };
}

async function findGoogleAccount(db, identity) {
  const email = norm(identity.email);

  // 1. By the stored Google subject.
  const bySubject = await byGoogleId(db, String(identity.subject));
  if (bySubject && bySubject.refused) return bySubject;
  if (bySubject) return settle(bySubject, identity, 'subject', null);

  // 2. By the old Supabase user id, only as the identity check returned it, same email.
  if (identity.supabaseUserId) {
    const old = await byGoogleId(db, String(identity.supabaseUserId), { sameEmail: email });
    if (old && !old.refused) return settle(old, identity, 'supabase-id', String(identity.supabaseUserId));
  }

  // 3. By email: today's account (a therapist, else a users row).
  if (typeof identity.googleRunsEmail === 'boolean') return byConfirmedEmail(db, identity, email);
  const [psychologist] = await rowsWhere(db, 'psychologists', 'email', email);
  let found = psychologist ? { kind: 'psychologist', row: psychologist, clientRow: null } : null;
  if (!found) {
    const [user] = await rowsWhere(db, 'users', 'email', email);
    if (user) found = { kind: 'user', row: user, clientRow: await clientOfUser(db, user) };
  }
  if (!found) return { none: true };
  // Its google_id is not this subject (1) nor this person's Supabase id (2): another account.
  if (found.row.google_id) return { refused: 'linked-to-another-google-account', accountId: found.row.id };
  // No Google id stored: the first link, once, by the confirmed Google email (story 10.4,
  // Assumed). Without it no existing account could sign in with Google. AD-11's "never by
  // email alone" is kept by needing a Google sign-in with a confirmed email (utils/
  // googleIdentity) and by never relinking an account that holds another Google id (above).
  // Revert this commit to refuse it instead (reason no-google-link).
  return settle(found, identity, 'email', null);
}

class LinkChanged extends Error {
  constructor() { super('the account changed while it was being linked'); this.name = 'LinkChanged'; }
}

/**
 * Store the subject on the matched account where `match.link` says (google_id still the
 * value that was read, so it is written once). An old clients-only row gets a users row
 * (role client) and is joined to it. Returns the account row the session is for.
 */
async function linkGoogleAccount(db, match, identity, { picture } = {}) {
  const subject = String(identity.subject);
  const { link } = match;
  const stillWas = (q, previous) => (previous == null ? q.is('google_id', null) : q.eq('google_id', previous));
  // Chosen by its email (always so with the direct sign-in): staff may give the account another one
  // between the read and the write, and the old mailbox must not open it then.
  const sameEmail = (q) => (typeof identity.googleRunsEmail === 'boolean' ? q.eq('email', match.row.email) : q);

  if (match.kind === 'old-client') {
    const { clientRow } = match;
    const { data: newUser, error } = await db.from('users').insert({
      email: norm(clientRow.email),
      role: 'client',
      google_id: subject,
      profile_picture_url: picture || null,
      created_at: new Date().toISOString(),
    }).select().single();
    if (error || !newUser) throw Object.assign(new Error('google account link failed (users)'), { code: error && error.code });
    const previous = clientRow.google_id || null;
    const { data: joined, error: joinError } = await stillWas(
      db.from('clients').update({ user_id: newUser.id, google_id: subject }).eq('id', clientRow.id).is('user_id', null),
      previous,
    ).select();
    if (joinError || !Array.isArray(joined) || joined.length !== 1) {
      await db.from('users').delete().eq('id', newUser.id);
      throw new LinkChanged();
    }
    return { row: newUser, clientRow: { ...clientRow, user_id: newUser.id, google_id: subject } };
  }

  const table = match.kind === 'psychologist' ? 'psychologists' : 'users';
  const own = match.row.google_id || null;
  if (link && own !== subject) {
    const { data: written, error } = await stillWas(
      sameEmail(db.from(table).update({ google_id: subject }).eq('id', match.row.id)), own,
    ).select('id');
    // Someone else linked it between the read and the write: not this person's to take.
    if (error || !Array.isArray(written) || written.length !== 1) throw new LinkChanged();
  }
  let { clientRow } = match;
  if (link && clientRow && clientRow.google_id !== subject) {
    const previous = clientRow.google_id || null;
    // A clients row holding another Google id is left alone; only empty or this person's old id.
    if (previous == null || previous === (identity.supabaseUserId && String(identity.supabaseUserId))) {
      await stillWas(db.from('clients').update({ google_id: subject }).eq('id', clientRow.id), previous);
      clientRow = { ...clientRow, google_id: subject };
    }
  }
  return { row: { ...match.row, google_id: subject }, clientRow };
}

module.exports = { findGoogleAccount, matchForLink, linkGoogleAccount, LinkChanged };
