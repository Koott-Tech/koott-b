/**
 * Story 5.9, criterion 11: a password koott-b makes reaches no log, no audit row, no other row and no
 * error report. Every path that makes one is taken here, on the real server.js, the failing ones
 * included; the person who adds the therapist or the colleague still sees it once, in the answer.
 */
jest.mock('dotenv', () => ({ config: () => ({ parsed: {} }) }));
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
const mockMade = [];
jest.mock('../utils/makePassword', () => {
  const real = jest.requireActual('../utils/makePassword');
  return { makePassword: (...a) => { const p = real.makePassword(...a); mockMade.push(p); return p; } };
});
const mockReports = [];
jest.mock('../utils/observability', () => {
  const real = jest.requireActual('../utils/observability');
  return { ...real, captureException: (...a) => { mockReports.push(a); return real.captureException(...a); } };
});

const util = require('util');
const request = require('supertest');
const bcrypt = require('bcryptjs');
const fake = require('./support/fakeSupabase.cjs');
const journey = require('./support/journeyApp.cjs');
const { loadServer, listen } = require('./support/serverApp.cjs');
const { validatePassword } = require('../utils/passwordPolicy');

const ADMIN = '05110000-0000-4000-8000-0000000000a1';
const LEAD = '05110000-0000-4000-8000-0000000000b1';
let srv; let written;
const note = (...a) => { written.push(a.map((x) => (typeof x === 'string' ? x : util.inspect(x, { depth: 10 }))).join(' ')); return true; };

beforeAll(async () => { srv = await listen(loadServer(require)); });
afterAll(() => new Promise((done) => { srv.close(done); }));
beforeEach(() => {
  written = []; mockMade.length = 0; mockReports.length = 0;
  fake.reset({
    ...journey.seedPeople(),
    users: [{ id: ADMIN, email: 'admin@example.test', role: 'admin', name: 'Asha Admin', is_active: true }],
    teams: [{ id: '05110000-0000-4000-8000-0000000000c1', name: 'HR' }],
    leads: [{ id: LEAD, name: 'Meera Test', email: 'meera@example.test', phone: '+919800000051', stage: 'contacted', updated_at: '2026-12-01T00:00:00.000Z', client_id: null, meta: {} }],
  });
  // What the code hands over, before the redactor: a password it hides there would be a leak too.
  ['log', 'info', 'warn', 'error', 'debug'].forEach((m) => jest.spyOn(console, m).mockImplementation(note));
  [process.stdout, process.stderr].forEach((s) => jest.spyOn(s, 'write').mockImplementation(note));
});
afterEach(() => jest.restoreAllMocks());

const asAdmin = (path, body) => request(srv).post(path).set('Origin', 'http://localhost:3000').set('Authorization', `Bearer ${journey.tokenFor(ADMIN, 'admin')}`).send(body);
const THERAPIST = { email: 'new@example.test', first_name: 'Nila', last_name: 'Test', phone: '+919800000052', price: 1500 };
const COLLEAGUE = { name: 'Nila Test', email: 'colleague@example.test', role: 'operations' };
const account = () => require('../utils/bookingAccounts').createAccount({ phone: '+919800000053', name: 'Nila Test', email: 'client@example.test', age: 30 });
const boom = { code: 'XX000', message: 'boom' };

const TABLES = ['users', 'psychologists', 'clients', 'packages', 'leads', 'tasks', 'audit_logs', 'security_logs', 'people_profiles', 'booking_leads', 'admin_notifications', 'notifications'];
/** One password was made, and it is nowhere but, hashed, in the row of its owner. */
const expectPrivate = async () => {
  await journey.settle();
  jest.restoreAllMocks();
  expect(mockMade).toHaveLength(1);
  const [password] = mockMade;
  expect(validatePassword(password).valid).toBe(true);
  const places = { log: written.join('\n'), errorReport: util.inspect(mockReports, { depth: 10 }), rows: JSON.stringify([...TABLES.map(fake.rows), fake.log]) };
  Object.entries(places).forEach(([place, text]) => { if (text.includes(password)) throw new Error(`the password is in: ${place}`); });
  return password;
};

it('a new therapist: the admin sees it once, and it opens the account', async () => {
  const res = await asAdmin('/api/admin/psychologists', THERAPIST);
  const password = await expectPrivate();
  expect(res.status).toBe(201);
  expect(res.body.data.tempPassword).toBe(password);
  const row = fake.rows('psychologists').find((p) => p.email === THERAPIST.email);
  expect(await bcrypt.compare(password, row.password_hash)).toBe(true);
  expect(written.length).toBeGreaterThan(0);
});

it('a new colleague: HR sees it once, and it opens the account', async () => {
  const res = await asAdmin('/api/people/onboard', COLLEAGUE);
  const password = await expectPrivate();
  expect(res.status).toBe(201);
  expect(JSON.stringify(res.body)).toContain(`"tempPassword":"${password}"`);
  expect(await bcrypt.compare(password, fake.rows('users').find((u) => u.email === COLLEAGUE.email).password_hash)).toBe(true);
});

it('a client account from a booking or a lead: nobody is shown it', async () => {
  const made = await account();
  expect(made.created).toBe(true);
  expect(JSON.stringify(made)).not.toContain(await expectPrivate());
});
it('a lead that becomes a client', async () => {
  const res = await asAdmin(`/api/leads/${LEAD}/convert`, {});
  const password = await expectPrivate();
  expect(res.status).toBe(200);
  expect(res.text).not.toContain(password);
  expect(fake.rows('users').some((u) => u.email === 'meera@example.test')).toBe(true);
});

it.each([
  ['therapist, not saved', 'rpc:make_login', () => asAdmin('/api/admin/psychologists', THERAPIST)],
  ['therapist, the price not saved', 'packages', () => asAdmin('/api/admin/psychologists', THERAPIST)],
  ['colleague, not saved', 'rpc:make_login', () => asAdmin('/api/people/onboard', COLLEAGUE)],
  ['colleague, the task not saved', 'tasks', () => asAdmin('/api/people/onboard', COLLEAGUE)],
  ['lead, the login not saved', 'rpc:make_login', () => asAdmin(`/api/leads/${LEAD}/convert`, {})],
  ['lead, the client not saved', 'clients', () => asAdmin(`/api/leads/${LEAD}/convert`, {})],
  ['booking, the login not saved', 'rpc:make_login', () => account().catch((e) => ({ status: 500, text: util.inspect(e) }))],
  ['booking, the client not saved', 'clients', () => account().catch((e) => ({ status: 500, text: util.inspect(e) }))],
])('%s: the error shows no password', async (_, table, run) => {
  fake.failNext(table, table.startsWith('rpc:') ? 'rpc' : 'insert', boom);
  const res = await run();
  const password = await expectPrivate();
  expect(res.status).toBe(500);
  expect(res.text).not.toContain(password);
  expect(written.join('\n') + res.text).toContain('boom'); // the failure asked for, and no other
});

it.each([
  ['therapist', () => asAdmin('/api/admin/psychologists', THERAPIST)],
  ['colleague', () => asAdmin('/api/people/onboard', COLLEAGUE)],
  ['lead', () => asAdmin(`/api/leads/${LEAD}/convert`, {})],
])('%s: the error of the hash itself shows no password', async (_, run) => {
  jest.spyOn(require('../utils/passwordHash'), 'hash').mockImplementation(async () => { throw new Error('hash failed'); });
  const res = await run();
  expect(res.text).not.toContain(await expectPrivate());
  expect(res.status).toBe(500);
});
