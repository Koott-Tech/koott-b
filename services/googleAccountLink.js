/**
 * Which account a verified Google identity signs in to (story 10.4; AD-11; SB-02; parallel AWS 4.2).
 *
 *   const { googleAccount, connectGoogle } = require('../services/googleAccountLink');
 *   const found = await googleAccount(db, identity, { picture });   // identity from utils/googleIdentity
 *   const found = await connectGoogle(db, { userId, signedInAtMs, identity });
 *   // { refused: reason, accounts: [ids] }       → the caller answers 401
 *   // { row, clientRow, how }                    → a session for `row`, a client's login
 *   //    how: 'stored' | 'supabase-id' | 'new' | 'account' (just connected from inside)
 *
 * An email that Google confirms never opens an account that is there already: koott-b never checked that
 * the address on it is really that person's. Only a stored Google id opens one:
 *   1. a users or clients row whose google_id is the Google subject (a clients row stands for its users
 *      account), even if the Google email changed;
 *   2. a row whose google_id is the Supabase user id the identity check returned (the old auth fallback
 *      wrote Supabase ids on the clients rows it created), with the same confirmed email: it gets the
 *      subject in its place, once;
 *   3. otherwise the person is new, and gets a login and a client row, unless any therapist, login or
 *      client row has the address, in any letter case or Gmail spelling. Then they are refused. A client
 *      signs in the usual way and connects Google from inside: connectGoogle.
 *
 * Staff and therapists keep their password: Google opens no account of theirs, stored id or not.
 *
 * 3 and connectGoogle are functions of migration 0074, one transaction each, under the same lock as every
 * new login, password and email change (0065).
 */
const { makeLogin } = require('./accountPasswords');

const norm = (e) => (typeof e === 'string' ? e.trim().toLowerCase() : '');
const refused = (reason, ...accounts) => ({ refused: reason, accounts });
/** Something changed between the look and the write, perhaps by the same person on another device. */
const changed = (reason, id) => ({ ...refused(reason, id), again: true });
const broken = (what, error) => Object.assign(new Error(what), { code: error && error.code });

/** Rows of `table` whose `col` is `value` (at most 2: more than one is ambiguous). */
async function rowsWhere(db, table, col, value) {
  const { data, error } = await db.from(table).select('*').eq(col, value).limit(2);
  if (error) throw broken(`google account lookup failed (${table})`, error);
  return Array.isArray(data) ? data : [];
}

/** The account a google_id value points at: { row, clientRow }, { refused } or null. */
async function byGoogleId(db, value, { sameEmail } = {}) {
  const [psychologists, users, clients] = await Promise.all(
    ['psychologists', 'users', 'clients'].map((t) => rowsWhere(db, t, 'google_id', value)),
  );
  const ok = (row) => !sameEmail || norm(row.email) === sameEmail;
  if (psychologists.length > 1 || users.length > 1) return refused('google-id-on-several-accounts', ...[...psychologists, ...users].map((r) => r.id));
  const [psychologist] = psychologists.filter(ok);
  if (psychologist) return refused('staff-use-their-password', psychologist.id);
  const [user] = users.filter(ok);
  if (user) return { row: user, clientRow: (await rowsWhere(db, 'clients', 'user_id', user.id))[0] || null };
  for (const clientRow of clients) {
    const [owner] = clientRow.user_id ? await rowsWhere(db, 'users', 'id', clientRow.user_id) : [];
    if (owner && ok(owner)) return { row: owner, clientRow };
    if (!clientRow.user_id && ok(clientRow)) return { row: null, clientRow }; // from before logins: it gets one
  }
  return null;
}

/**
 * The account of a stored id, ready for a session. Its own google_id may only be empty, the subject or
 * this person's old Supabase id, which the subject replaces. Anything else is another Google account:
 * refused, never overwritten. The write is conditional: the same google_id and email as were read. So
 * an email that staff change in this very moment leaves nothing stored under the old one.
 */
async function open(db, found, identity, how, picture) {
  if (!found || found.refused) return found;
  const subject = String(identity.subject);
  if (!found.row) return giveLogin(db, found.clientRow, identity, how, picture);
  const { row, clientRow } = found;
  if (row.role && row.role !== 'client') return refused('staff-use-their-password', row.id);
  const own = row.google_id || null;
  if (own === subject) return { row, clientRow, how };
  if (own && own !== String(identity.supabaseUserId)) return refused('linked-to-another-google-account', row.id);
  if (row.is_active === false) return { row, clientRow, how }; // the caller refuses it: nothing is stored
  const q = db.from('users').update({ google_id: subject }).eq('id', row.id).eq('email', row.email);
  const { data, error } = await (own ? q.eq('google_id', own) : q.is('google_id', null)).select('id');
  if (error) throw broken('google id not stored', error);
  return Array.isArray(data) && data.length === 1
    ? { row: { ...row, google_id: subject }, clientRow, how }
    : changed('link-changed', row.id);
}

/** A client row from before that holds this person's id and has no login: it gets one. */
async function giveLogin(db, clientRow, identity, how, picture) {
  const subject = String(identity.subject);
  const { row, taken, error } = await makeLogin('users', {
    email: norm(clientRow.email) || norm(identity.email), role: 'client', google_id: subject, profile_picture_url: picture || null, created_at: new Date().toISOString(),
  });
  if (taken) return changed('email-has-a-login', clientRow.id);
  if (error || !row) throw broken('google account link failed (users)', error);
  const { data: joined, error: joinError } = await db.from('clients').update({ user_id: row.id, google_id: subject })
    .eq('id', clientRow.id).is('user_id', null).eq('google_id', clientRow.google_id)
    .select();
  if (joinError || !Array.isArray(joined) || joined.length !== 1) {
    await db.from('users').delete().eq('id', row.id);
    return changed('link-changed', clientRow.id);
  }
  return { row, clientRow: joined[0], how };
}

/** Who somebody without a stored id is: a new client, or nobody we may let in. */
async function newClient(db, identity, picture) {
  const words = String(identity.profile.name || '').split(' ');
  const { data, error } = await db.rpc('google_new_client', {
    p_subject: String(identity.subject), p_email: norm(identity.email), p_first_name: words[0], p_last_name: words.slice(1).join(' '), p_picture: picture || null,
  });
  if (error && error.code === '23505') return { again: true }; // the same person, stored by another way in this moment
  if (error || !data) throw broken('new google client not made', error);
  if (data.ok) return { row: data.user, clientRow: data.client, how: 'new' };
  return data.stored ? { again: true } : refused(data.reason, ...(data.accounts || []));
}

async function look(db, identity, picture) {
  const stored = await open(db, await byGoogleId(db, String(identity.subject)), identity, 'stored', picture);
  if (stored) return stored;
  // Only as the identity check returned it, and with the same email.
  const old = identity.supabaseUserId
    ? await open(db, await byGoogleId(db, String(identity.supabaseUserId), { sameEmail: norm(identity.email) }), identity, 'supabase-id', picture)
    : null;
  return old || newClient(db, identity, picture);
}

async function googleAccount(db, identity, { picture } = {}) {
  const first = await look(db, identity, picture);
  const { again, ...found } = first.again ? await look(db, identity, picture) : first; // once more, not for ever
  return found.row || found.refused ? found : refused('link-changed');
}

/** Store the Google id on the signed-in client's own account; 0074 says when. */
async function connectGoogle(db, { userId, signedInAtMs, identity }) {
  const { data, error } = await db.rpc('google_connect', {
    p_user: userId, p_subject: String(identity.subject), p_email: norm(identity.email),
    p_runs: identity.googleRunsEmail === true, p_signed_in_at: new Date(signedInAtMs || 0).toISOString(),
  });
  if (error && error.code === '23505') return refused('link-google-id-on-another-account', userId);
  if (error || !data) throw broken('google id not stored on the account', error);
  return data.ok ? { row: data.user, clientRow: data.client, how: 'account' } : refused(data.reason, userId);
}

module.exports = { googleAccount, connectGoogle };
