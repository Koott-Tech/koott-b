/**
 * Every place that checks an email address, asked over HTTP on the real server.js (story 5.9,
 * criterion 1), and the addresses to ask with. emailCheckOnePlace.test.js compares the answers
 * with fixtures/emailAnswers.json, written by the code before the change.
 *
 *   PLACES     { name: { path, method, role, body(email), notValid } }
 *   ADDRESSES  up to 320 characters; TOO_LONG 321 and 40,000
 */
const crypto = require('crypto');
const jwt = require('jsonwebtoken');

const n = (count, letter = 'a') => letter.repeat(count);
const DOMAIN = 'example.com';
const ofLength = (length) => `${n(length - DOMAIN.length - 1)}@${DOMAIN}`;

const ADDRESSES = [
  'meera@example.com', 'Meera.K@Example.COM', ' meera.s@example.com ', 'meera.nair@example.com', 'meera+news@example.com',
  'meera_nair@example.co.in', 'meera-nair@mail.example.org', '1234567890@example.com', 'm@e.co', 'meera@123.45', "o'brien@example.com",
  'meera%nair@example.com', 'meera/nair@example.com', '"meera nair"@example.com', '"meera"@example.com', 'meera..nair@example.com',
  '.meera@example.com', 'meera.@example.com', 'meera@example', 'meera@.com', 'meera@example.', 'meera@example..com', 'meera@-example.com',
  'meera@exa_mple.com', 'meera@example.c', 'meera@[192.0.2.1]', 'meera@192.0.2.1', '@example.com', 'meera@', 'meera', '', ' ', '@', 'a@b@example.com',
  'meera@@example.com', 'meera nair@example.com', 'meera@exam ple.com', 'meera.n@example.com\n', 'mee\nra@example.com', 'meera\t@example.com',
  'മീര@example.com', 'meera@ഉദാഹരണം.com', 'mëera@example.com', 'meera@example.com,ravi@example.com', 'Meera <meera@example.com>',
  '<script>@example.com', 'meera@example.com.', 'mailto:meera@example.com', 'meera\u0000@example.com', '😀@example.com',
  `${n(64)}@example.com`, `${n(65)}@example.com`, `m@${n(63)}.com`, `m@${n(64)}.com`, `m@${`${n(61)}.`.repeat(4)}com`,
  ...[200, 201, 254, 255, 319, 320].map(ofLength),
  `m@${n(250)}.example.com`, // cut to 200 characters by two forms, before and after the change
];
const TOO_LONG = { 321: ofLength(321), 40000: ofLength(40000), '321, valid when cut': `m@example.com${n(308)}`, '40000, slow for the old pattern': `m@${'.'.repeat(39997)}@` };

let numbers = 0;
/** As utils/phoneVerification.js signs the token of a number it has checked. */
const phoneSecret = () => crypto.createHash('sha256').update(`${process.env.JWT_SECRET}:phone-verification`).digest('hex');
/** A number of its own for each request: a form takes three an hour for one number. */
const phone = () => String(9000000000 + (numbers += 1));
const phoneToken = () => jwt.sign({ phone: `+91${phone()}`, purpose: 'phone_verified' }, phoneSecret(), { expiresIn: '1h' });

const PLACES = {
  'workshop sign-up': { path: '/api/events/workshop-register', body: (email) => ({ fullName: 'Test Person', email, countryCode: '+91', phone: phone(), eventSlug: 'test-workshop' }), notValid: 'Please enter a valid email address.' },
  'account after a verified phone': { path: '/api/phone-verification/create-account', body: (email) => ({ phoneToken: phoneToken(), name: 'Test Person', email }), notValid: 'Please enter a valid email address.' },
  newsletter: { path: '/api/newsletter/subscribe', body: (email) => ({ email, consent: true }), notValid: 'Invalid email' },
  'application for a job': { path: '/api/careers/slug/no-such-job/apply', body: (email) => ({ name: 'Test Person', email }), notValid: 'Your name and a valid email are needed.' },
  'general application': { path: '/api/careers/apply', body: (email) => ({ name: 'Test Person', email }), notValid: 'Your name and a valid email are needed.' },
  'contact form': { path: '/api/leads/inbound', body: (email) => ({ name: 'Test Person', phone: phone(), email }), notValid: 'That email does not look right.' },
  'sign-up': { path: '/api/auth/register/client', body: (email) => ({ email, password: 'short' }), notValid: 'Please provide a valid email address' },
  'sign-in': { path: '/api/auth/login', body: (email) => ({ email, password: 'Not-the-1-password' }), notValid: 'Please provide a valid email address' },
  'send an email code': { path: '/api/email-verification/send-otp', body: (email) => ({ email }), notValid: 'Valid email is required' },
  'check an email code': { path: '/api/email-verification/verify-otp', body: (email) => ({ email, otp: '000000' }), notValid: 'Valid email is required' },
  'send an email code again': { path: '/api/email-verification/resend-otp', body: (email) => ({ email }), notValid: 'Valid email is required' },
  'staff: new therapist': { path: '/api/admin/psychologists', role: 'admin', body: (email) => ({ first_name: 'Test', email, password: 'Made-up-Pass-509' }), notValid: 'A first name and a valid email are needed.' },
  'staff: a workshop registration': { path: '/api/admin/event-registrations/reg-1', method: 'put', role: 'admin', body: (email) => ({ email }), notValid: 'Please provide a valid email.' },
  'staff: salary employee': { path: '/api/finance/settings/salary-employees', role: 'admin', body: (email) => ({ employeeId: 'T1', name: 'Test Person', email }), notValid: 'Valid employee email is required.' },
  'staff: a receipt by email': { path: '/api/finance/receipts/send-email', role: 'admin', body: (email) => ({ to: email, template: 'payoutReceipt' }), notValid: 'Valid recipient email is required.' },
  'staff: new admin': { path: '/api/superadmin/create-admin', role: 'superadmin', body: (email) => ({ email, password: 'short', first_name: 'Test', last_name: 'Person' }), notValid: 'Valid email address is required' },
  'staff: new employee': { path: '/api/people/onboard', role: 'admin', body: (email) => ({ name: 'Test Person', email, role: 'none' }), notValid: 'Name and a valid email are needed.' },
};

const STAFF = { admin: '0e2e0000-0000-4000-8000-0000000000d1', superadmin: '0e2e0000-0000-4000-8000-0000000000d2' };
const seed = () => ({
  users: Object.entries(STAFF).map(([role, id]) => ({ id, email: `${role}@e2e.test`, role, is_active: true, name: `Test ${role}` })),
  event_pages: [], event_registrations: [{ id: 'reg-1', name: 'Test Person', email: 'before@example.com', event_slug: 'x', metadata: {} }],
});

let visitor = 0;
/** [status, message]: the answer as a person sees it. Each request is a visitor of its own. */
async function answer(request, srv, place, email) {
  const { path, method = 'post', role, body } = PLACES[place];
  visitor += 1;
  let req = request(srv)[method](path).set('Origin', 'http://localhost:3000').set('User-Agent', `test-${visitor}`)
    .set('X-Forwarded-For', `198.${18 + (visitor >> 16)}.${(visitor >> 8) & 255}.${visitor & 255}`);
  if (role) req = req.set('Cookie', `koott_session=${jwt.sign({ userId: STAFF[role], role, iat_ms: Date.now(), jti: `t-${visitor}` }, process.env.JWT_SECRET, { algorithm: 'HS256', expiresIn: '1h' })}`);
  const res = await req.send(body(email));
  const listed = [res.body.details, res.body.error, res.body.errors].find(Array.isArray);
  return [res.status, ...(listed ? listed.map((e) => e.msg || e) : [res.body.message || res.body.error || 'accepted'])];
}

module.exports = { PLACES, ADDRESSES, TOO_LONG, seed, answer };
