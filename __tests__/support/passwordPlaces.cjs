/**
 * Every request that makes koott-b hash or check a password (story 5.9), for the real server.js on the
 * in-memory database: passwordHash.test.js asks each while the line is full, healthMeanwhile.test.js
 * asks /health meanwhile. The account's password is PASSWORD, stored at the real cost of 12.
 *
 *   PLACES  { name: { path, method, as, body(i), checks } }   `checks`: it only compares, with this function
 */
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const journey = require('./journeyApp.cjs');

const PASSWORD = 'Made-up-Pass-509';
const NEW = 'Another-Made-up-510';
const HASH = bcrypt.hashSync(PASSWORD, 12);
const id = (n) => `05110000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const WHO = { client: id(1), admin: id(2), superadmin: id(3), psychologist: id(4) };
const LEAD = id(5);
const email = (role) => `${role}@password.test`;

/** 30 clients and therapists more: five passwords at once are the most for one account (story 5.10), and a code works once. */
const many = Array.from({ length: 30 }, (_, i) => i);
const code = (address) => ({
  email: address, verification_type: 'password_reset', is_verified: false, attempts: 0, expires_at: new Date(Date.now() + 600000).toISOString(),
  otp_hash: require('../../utils/emailVerificationService').hashOTP(address, '123456'),
});
const LINK = 'L'.repeat(43);
const seed = (place = {}) => ({
  password_links: [{ token_hash: crypto.createHmac('sha256', `${process.env.JWT_SECRET}:password-link`).update(LINK).digest('hex'), account_table: 'users', account_id: id(100), expires_at: new Date(Date.now() + 600000).toISOString() }],
  users: [...many.map((i) => ({ id: id(100 + i), email: email(`client${i}`), role: 'client', name: 'Test', password_hash: HASH, is_active: true })), ...['client', 'admin', 'superadmin'].map((role) => ({ id: WHO[role], email: email(role), role, name: `Test ${role}`, password_hash: HASH, is_active: true }))],
  clients: [{ id: id(6), user_id: WHO.client, first_name: 'Test', email: email('client') }],
  psychologists: [...many.map((i) => ({ id: id(200 + i), email: email(`psychologist${i}`), first_name: 'Test', last_name: 'T', password_hash: HASH, is_active: true })), { id: WHO.psychologist, email: email('psychologist'), first_name: 'Test', last_name: 'T', password_hash: HASH, private_note_password_hash: place.first ? null : HASH, is_active: true }],
  leads: [{ id: LEAD, name: 'Test', email: 'lead@password.test', phone: '+919800000071', stage: 'contacted', updated_at: '2026-12-01T00:00:00.000Z', client_id: null, meta: {} }],
  teams: [{ id: id(7), name: 'HR' }],
  email_verifications: many.map((i) => ({ id: id(300 + i), ...code(email(`client${i}`)) })),
});

const phoneToken = (i) => jwt.sign(
  { phone: `+9198100${String(i).padStart(5, '0')}`, purpose: 'phone_verified' },
  crypto.createHash('sha256').update(`${process.env.JWT_SECRET}:phone-verification`).digest('hex'), { expiresIn: '1h' },
);
const login = (role, password = PASSWORD) => ({ path: '/api/auth/login', checks: 'check', body: (i) => ({ email: email(`${role}${i}`), password }) });
const notes = (what, body, checks) => ({ path: `/api/psychologists/private-notes/${what}`, as: 'psychologist', checks, body: () => body });

const PLACES = {
  'sign-in of a client': login('client'),
  'sign-in of a therapist': login('psychologist'),
  'sign-in with a wrong password': login('client', 'Not-the-1-password'),
  'sign-up': { path: '/api/auth/register/client', body: (i) => ({ email: `new${i}@password.test`, password: NEW, first_name: 'Test', phone_number: '+919800000072' }) },
  'password reset with a code': { path: '/api/auth/reset-password', body: (i) => ({ email: email(`client${i}`), otp: '123456', newPassword: PASSWORD }) },
  'password reset with a link': { path: '/api/auth/reset-password', body: () => ({ token: LINK, newPassword: PASSWORD }) },
  'staff: new password for a therapist': { path: `/api/admin/psychologists/${WHO.psychologist}/new-password`, as: 'admin', body: () => ({}) },
  'staff: new password for a client': { path: `/api/admin/users/${id(100)}/new-password`, as: 'admin', body: () => ({}) },
  'staff: new password for a colleague': { path: `/api/people/psychologist/${WHO.psychologist}/new-password`, as: 'admin', body: () => ({}) },
  'password change': { method: 'put', path: '/api/auth/change-password', as: 'client', body: () => ({ currentPassword: PASSWORD, newPassword: NEW }) },
  'account after a verified phone': { path: '/api/phone-verification/create-account', body: (i) => ({ phoneToken: phoneToken(i), name: 'Test Person', email: `phone${i}@password.test`, age: 30 }) },
  'notes password: open the notes': notes('verify', { password: PASSWORD }, 'compare'),
  'notes password: set': { ...notes('setup', { password: PASSWORD }), first: true },
  'notes password: change': notes('change', { currentPassword: PASSWORD, newPassword: PASSWORD }),
  'notes password: reset': notes('reset', { loginPassword: PASSWORD, newPassword: PASSWORD }),
  'staff: new therapist': { path: '/api/admin/psychologists', as: 'admin', body: (i) => ({ first_name: 'Test', email: `therapist${i}@password.test`, phone: '+919800000073' }) },
  'staff: a therapist\'s password': { method: 'put', path: `/api/admin/psychologists/${WHO.psychologist}`, as: 'admin', body: () => ({ password: NEW }) },
  'staff: new user': { path: '/api/admin/users', as: 'admin', body: (i) => ({ email: `user${i}@password.test`, password: NEW, role: 'client', first_name: 'Test', last_name: 'T' }) },
  'staff: new colleague': { path: '/api/people/onboard', as: 'admin', body: (i) => ({ name: 'Test Person', email: `colleague${i}@password.test`, role: 'operations' }) },
  'staff: a lead becomes a client': { path: `/api/leads/${LEAD}/convert`, as: 'admin', body: () => ({}) },
  'staff: new admin': { path: '/api/superadmin/create-admin', as: 'superadmin', body: (i) => ({ email: `admin${i}@password.test`, password: NEW, first_name: 'Test', last_name: 'T' }) },
};

/** One request; each from an address of its own, so the limits per hour are not what is met. */
let asked = 0;
const ask = (request, srv, place, i = 0) => {
  asked += 1;
  const req = request(srv)[place.method || 'post'](place.path).set('Origin', 'http://localhost:3000').set('X-Forwarded-For', `198.51.${100 + (asked >> 8)}.${asked & 255}`);
  if (place.as) req.set('Authorization', `Bearer ${journey.tokenFor(WHO[place.as], place.as)}`);
  return req.send(place.body(i));
};

module.exports = { PLACES, PASSWORD, HASH, WHO, seed, ask };
