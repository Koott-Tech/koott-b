/**
 * Accounts and leads from the booking flow's verified mobile number.
 *
 * After the WhatsApp code checks out (routes/phoneVerification.js):
 *   - a client whose account already has that number is signed straight in
 *     ("we found your account") — e.g. logged out, or on another device;
 *   - a signed-in client without a number gets it attached to their account;
 *   - anyone else is kept as a lead, and when they fill "About yourself" their
 *     client account is created from those details and they are signed in.
 * booking_leads (migration 0010) keeps every verified number — booked or not —
 * for Admin → Leads. Lead writes never block or fail the booking.
 */

const env = require('../config/env');
const { makePassword } = require('./makePassword');
const { parsePhoneNumberFromString } = require('libphonenumber-js');
const { supabaseAdmin } = require('../config/supabase');
const { generateToken, hashPassword } = require('./helpers');

const LEAD_ORDER = ['verified', 'details', 'account', 'booked'];
const now = () => new Date().toISOString();

/** The forms a number may be stored in: +919876543210, 919876543210, 9876543210, 09876543210, "+91 9876543210". */
function phoneVariants(e164) {
  const variants = new Set([e164, e164.replace(/\D/g, '')]);
  const parsed = parsePhoneNumberFromString(e164);
  if (parsed) {
    const national = parsed.nationalNumber;
    variants.add(national);
    variants.add(`0${national}`);
    variants.add(`+${parsed.countryCallingCode} ${national}`);
  }
  return [...variants];
}

const displayName = (client) => [client.first_name, client.last_name]
  .filter((s) => s && s !== 'Pending').join(' ').trim() || client.user?.name || '';

/** Active client account holding this number (newest first), or null. */
async function findClientByPhone(e164) {
  const { data, error } = await supabaseAdmin
    .from('clients')
    .select('*, user:users(id, email, name, role, is_active, profile_picture_url)')
    .in('phone_number', phoneVariants(e164))
    .order('created_at', { ascending: false })
    .limit(5);
  if (error) throw error;
  return (data || []).find((c) => c.user && c.user.role === 'client' && c.user.is_active !== false) || null;
}

/** Same session payload as POST /api/auth/login for a client. */
function signIn(client, site) {
  // A freshly inserted users row carries password_hash — never send it to the browser.
  const { user: { password_hash, ...user }, ...clientFields } = client;
  return {
    token: generateToken(user.id, 'client', { site }),
    user: {
      id: user.id,
      email: user.email,
      role: 'client',
      profile_picture_url: user.profile_picture_url || null,
      profile: { ...user, ...clientFields }
    }
  };
}

/** Insert or update the lead for a number. Status only moves forward. */
async function saveLead(phone, fields = {}) {
  try {
    const { data: existing, error } = await supabaseAdmin
      .from('booking_leads').select('id, status').eq('phone', phone).maybeSingle();
    if (error) throw error;

    const next = { ...fields, updated_at: now() };
    Object.keys(next).forEach((k) => { if (next[k] === undefined || next[k] === '') delete next[k]; });
    if (existing && next.status && LEAD_ORDER.indexOf(existing.status) > LEAD_ORDER.indexOf(next.status)) delete next.status;

    const { data: written, error: writeError } = existing
      ? await supabaseAdmin.from('booking_leads').update(next).eq('id', existing.id).select('id, name, email, client_id, psychologist_id, status').single()
      : await supabaseAdmin.from('booking_leads').insert({ phone, ...next }).select('id, name, email, client_id, psychologist_id, status').single();
    if (writeError) throw writeError;
    // Also in the Operations lead list (utils/leads.js), tagged as a booking-flow lead.
    require('./leads').upsertSourceLead({
      source: 'booking', sourceRef: written.id, name: written.name, phone, email: written.email,
      clientId: written.client_id, psychologistId: written.psychologist_id,
      converted: written.status === 'booked', meta: { booking_status: written.status },
    });
  } catch (e) {
    console.warn('⚠️ Booking lead not saved (is migration 0010 applied?):', e.message);
  }
}

/** A paid session for this client turns their lead into "booked". */
async function markLeadBooked(clientId) {
  if (!clientId) return;
  const { error } = await supabaseAdmin
    .from('booking_leads').update({ status: 'booked', updated_at: now() }).eq('client_id', clientId);
  if (error && error.code !== 'PGRST205') console.warn('⚠️ Could not mark lead booked:', error.message);
  require('./leads').markClientConverted(clientId);
}

/** Update a client row, retrying without columns a database may not have yet (migration 0010). */
async function updateClient(clientId, fields) {
  let { error } = await supabaseAdmin.from('clients').update(fields).eq('id', clientId);
  if (error?.code === 'PGRST204') {
    const { phone_verified_at, age, emergency_contact, ...rest } = fields;
    if (Object.keys(rest).length) ({ error } = await supabaseAdmin.from('clients').update(rest).eq('id', clientId));
    else error = null;
  }
  return error;
}

/**
 * The testing-phase code (PHONE_OTP_ANY_NUMBER) proves nothing about who holds a number, so
 * it opens no existing account (story 10.3, requirement 1; SB-09): no session, no account
 * details, only this answer. Reserved PHONE_OTP_TEST_NUMBERS and real codes are unchanged.
 */
const NEEDS_REAL_CODE = Object.freeze({
  ok: false,
  status: 409,
  code: 'PHONE_NEEDS_REAL_CODE',
  message: 'This number already has a Koott account. Please verify it with a real code to sign in, or log in with your email.',
});

/**
 * Right after a code is verified. Returns extra fields for the /verify response:
 *   { found: true, auth, name }  — signed in to the account holding the number
 *   { attached: true }            — number added to the signed-in client
 *   { found: false }              — new visitor, kept as a lead
 *   site: the address the session is for (utils/sites)
 *   { ok: false, status, message } on a conflict, or (dummy: the testing-phase code) when
 *                                  the number already has an account: NEEDS_REAL_CODE
 */
async function afterVerified(phone, { signedInUserId = null, psychologistId = null, dummy = false, site = null } = {}) {
  if (signedInUserId) {
    const { data: me } = await supabaseAdmin
      .from('clients').select('id, first_name, last_name').eq('user_id', signedInUserId).maybeSingle();
    if (me) {
      const holder = await findClientByPhone(phone);
      if (holder && holder.id !== me.id) {
        return {
          ok: false,
          status: 409,
          message: 'This number is linked to another Koott account. Log out and verify it again to sign in to that account.'
        };
      }
      const error = await updateClient(me.id, { phone_number: phone, phone_verified_at: now() });
      if (error) console.warn('⚠️ Could not attach verified phone:', error.message);
      saveLead(phone, {
        status: 'account', client_id: me.id, psychologist_id: psychologistId, verified_at: now(),
        existing_account: true, name: displayName(me)
      });
      return { attached: true };
    }
  }

  // An existing number signs straight in with a real code (or a reserved test number); the
  // testing-phase code opens no existing account (story 10.3).
  const client = await findClientByPhone(phone);
  if (client && dummy) return { ...NEEDS_REAL_CODE };
  if (client) {
    updateClient(client.id, { phone_verified_at: now() });
    const name = displayName(client);
    saveLead(phone, {
      status: 'account', client_id: client.id, psychologist_id: psychologistId, verified_at: now(),
      existing_account: true, name, email: client.user.email
    });
    return { found: true, auth: signIn(client, site), name };
  }

  saveLead(phone, { status: 'verified', psychologist_id: psychologistId, verified_at: now() });
  return { found: false };
}

const MIN_AGE = 16;
const MAX_AGE = 120;

/** Neither an age nor a year of birth was sent: booking asks for the name and email only (31 Dec 2026). */
const noAgeSent = ({ age, yearOfBirth } = {}) => age == null && yearOfBirth == null;

/**
 * Age from the About form: a year of birth (preferred) or an age. Returns
 * { age, birthYear } with age in MIN_AGE..MAX_AGE, or null when missing or out of range.
 */
function resolveAge({ age, yearOfBirth } = {}) {
  const thisYear = new Date().getFullYear();
  const year = Number(yearOfBirth);
  const birthYear = yearOfBirth != null && yearOfBirth !== '' && Number.isInteger(year) ? year : null;
  const given = age != null && age !== '' && Number.isInteger(Number(age)) ? Number(age) : null;
  const ageNum = birthYear != null ? thisYear - birthYear : given;
  if (ageNum == null || ageNum < MIN_AGE || ageNum > MAX_AGE) return null;
  return { age: ageNum, birthYear };
}

/**
 * Create the client account for a verified number from "About yourself" and sign
 * them in. Returns { auth, created }, { conflict: 'email' } or { invalid: 'age' }; with
 * dummy (a phone token from the testing-phase code) and a number that has an account
 * meanwhile, NEEDS_REAL_CODE instead of signing in (story 10.3).
 */
async function createAccount({
  phone, name, email, age, emergency, gender, yearOfBirth, psychologistId, dummy = false, site = null,
}) {
  const cleanEmail = String(email).trim().toLowerCase();
  const cleanName = String(name).trim().slice(0, 120);
  // Optional; when sent, 16–120, from a year of birth (migration 0032) or an age.
  const resolved = noAgeSent({ age, yearOfBirth }) ? { age: null, birthYear: null } : resolveAge({ age, yearOfBirth });
  if (!resolved) return { invalid: 'age' };
  const { age: ageNum, birthYear } = resolved;
  const cleanGender = String(gender || '').trim().slice(0, 40) || null;
  const emergencyContact = String(emergency || '').trim().slice(0, 40) || null;
  const leadDetails = {
    name: cleanName, email: cleanEmail, age: ageNum ?? undefined, emergency_contact: emergencyContact ?? undefined, // not given: what the lead has stays
    psychologist_id: psychologistId
  };

  // Someone may have created the account for this number meanwhile — just sign in, unless
  // the number was "verified" with the testing-phase code.
  const holder = await findClientByPhone(phone);
  if (holder && dummy) return { refused: { ...NEEDS_REAL_CODE } };
  if (holder) {
    saveLead(phone, { ...leadDetails, status: 'account', client_id: holder.id, existing_account: true });
    return { auth: signIn(holder, site), created: false };
  }

  const { data: emailOwner } = await supabaseAdmin
    .from('users').select('id').eq('email', cleanEmail).maybeSingle();
  if (emailOwner) {
    saveLead(phone, { ...leadDetails, status: 'details' });
    return { conflict: 'email' };
  }

  // Random password: they sign in with their number (or "Forgot password") later.
  const password = makePassword();
  const { row: user, taken, error: userError } = await require('../services/accountPasswords').makeLogin('users', {
    email: cleanEmail,
    password_hash: await hashPassword(password),
    role: 'client',
    name: cleanName,
    phone_number: phone
  }, { ownWay: true });
  if (taken) {
    saveLead(phone, { ...leadDetails, status: 'details' });
    return { conflict: 'email' };
  }
  if (userError) throw new Error(`Failed to create user: ${userError.message}`);

  const row = {
    user_id: user.id,
    first_name: cleanName,
    last_name: '',
    email: cleanEmail,
    phone_number: phone,
    child_name: 'Pending',
    child_age: 1,
    phone_verified_at: now(),
    age: ageNum,
    emergency_contact: emergencyContact,
    gender: cleanGender,
    year_of_birth: birthYear
  };
  let { data: client, error: clientError } = await supabaseAdmin.from('clients').insert(row).select('*').single();
  // Before a migration has been run the account is still created, without its columns:
  // 0032 added gender and year_of_birth, 0010 the three before them.
  if (clientError?.code === 'PGRST204') {
    const { gender: _g, year_of_birth: _y, ...with0010 } = row;
    ({ data: client, error: clientError } = await supabaseAdmin.from('clients').insert(with0010).select('*').single());
    if (clientError?.code === 'PGRST204') {
      const { phone_verified_at, age: _a, emergency_contact, ...base } = with0010;
      ({ data: client, error: clientError } = await supabaseAdmin.from('clients').insert(base).select('*').single());
    }
  }
  if (clientError) {
    await supabaseAdmin.from('users').delete().eq('id', user.id);
    throw new Error(`Failed to create client: ${clientError.message}`);
  }

  console.log('✅ Client account created from the booking flow:', { userId: user.id, clientId: client.id });
  saveLead(phone, { ...leadDetails, status: 'account', client_id: client.id });

  // Same admin "new user" email as a normal sign-up.
  const adminRecipients = [env.COMPANY_ADMIN_EMAIL, 'meet.koott@gmail.com'].filter(Boolean).join(', ');
  if (adminRecipients) {
    const emailService = require('./emailService');
    emailService.sendNewUserRegistrationNotification({
      to: adminRecipients,
      email: cleanEmail,
      role: 'client',
      firstName: cleanName,
      lastName: '',
      phone,
      userId: user.id,
      clientId: client.id,
      createdAt: client.created_at
    }).catch((e) => console.warn('⚠️ New-user admin email failed:', e.message));
  }

  return { auth: signIn({ ...client, user }, site), created: true };
}

module.exports = { findClientByPhone, afterVerified, createAccount, saveLead, markLeadBooked, resolveAge, noAgeSent, MIN_AGE, MAX_AGE, NEEDS_REAL_CODE };
