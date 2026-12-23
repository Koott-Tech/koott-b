/**
 * Is this new client already known (story 5.3, criterion 9)? Staff get the clients that hold the email
 * or the phone, so that they pick one and no second client is made.
 *
 *   knownByEmail(email)   { known, clients, unfinished }: known also when the email is somebody's who is no
 *                         client. unfinished: a client's login without a client, left by a program that stopped
 *   stillUnfinished(login)   that login, or null when its client came after all
 *   clientIdFor(login)    the id its client gets: the same for everybody who makes it, so it is made once
 *   knownByPhone(phone)   the clients with this number, however it is written; families share one, so
 *                         only a form that asks for it (`refuse_known_phone`) is refused
 */
const crypto = require('crypto');
const { supabaseAdmin } = require('../config/supabase');
const { findSignInAccount, rowsWithEmail } = require('./accountPasswords');
const { samePhone, phonePattern, digits } = require('../utils/samePhone');

const COLUMNS = 'id, first_name, last_name, email, phone_number, user:users(email)';
const shown = (c) => ({
  id: c.id, first_name: c.first_name, last_name: c.last_name,
  email: (Array.isArray(c.user) ? c.user[0] : c.user)?.email || c.email || null, phone_number: c.phone_number,
});
const read = async (query) => { const { data, error } = await query; if (error) throw error; return data || []; };

async function knownByEmail(email) {
  const account = await findSignInAccount(email);
  if (!account) return { known: false, clients: [], unfinished: null };
  const { table, row } = account;
  let ids = [row.id];
  // A therapist's email opens the therapist's account; the same person may be a client as well.
  if (table === 'psychologists') ids = (await rowsWithEmail('users', String(row.email).toLowerCase())).map((u) => u.id);
  const clients = ids.length ? await read(supabaseAdmin.from('clients').select(COLUMNS).in(table === 'clients' ? 'id' : 'user_id', ids).limit(5)) : [];
  const unfinished = table === 'users' && row.role === 'client' && !clients.length ? row : null;
  return { known: true, clients: clients.map(shown), unfinished };
}

/** A sign-up or another form may be between its two writes: a login this young is given a moment. */
const YOUNG_MS = 3000;
async function stillUnfinished(login) {
  const age = Date.now() - Date.parse(login.created_at);
  if (age < YOUNG_MS) await new Promise((resolve) => { setTimeout(resolve, YOUNG_MS - Math.max(age, 0)); });
  const theirs = await read(supabaseAdmin.from('clients').select('id').eq('user_id', login.id).limit(1));
  return theirs.length ? null : login;
}

function clientIdFor(login) {
  const h = crypto.createHash('sha256').update(`koott-client:${login.id}`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

async function knownByPhone(phone) {
  if (digits(phone).length < 7) return [];
  const rows = await read(supabaseAdmin.from('clients').select(COLUMNS).like('phone_number', phonePattern(phone)).order('created_at', { ascending: false }).limit(50));
  return rows.filter((c) => samePhone(c.phone_number, phone)).slice(0, 5).map(shown);
}

module.exports = { knownByEmail, stillUnfinished, clientIdFor, knownByPhone };
