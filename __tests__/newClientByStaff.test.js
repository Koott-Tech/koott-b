/**
 * Story 5.3, criterion 9: POST /api/admin/users, the new client of Add record and New booking.
 * No password: one is made and told to nobody. Somebody who is here already is offered, not made
 * again: by email always, by phone only when the form asks (families share a phone). Nobody hears of it.
 */
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
jest.mock('razorpay', () => jest.fn(() => ({ orders: { create: jest.fn() }, payments: { fetch: jest.fn() } })));
jest.mock('../utils/emailService', () => require('./support/staffApp.cjs').told('email'));
jest.mock('../utils/whatsapp', () => require('./support/staffApp.cjs').told('whatsapp'));
jest.mock('../utils/meetLinkService', () => require('./support/staffApp.cjs').told('meet'));
jest.mock('../services/sessionReminderService', () => require('./support/staffApp.cjs').told('reminder'));
jest.mock('../utils/auditLogger', () => ({ logAction: jest.fn(async () => {}), logRequest: jest.fn(async () => {}) }));
const mockMakePassword = jest.fn(() => 'Made-Up-Password-1234567');
jest.mock('../utils/makePassword', () => ({ ...jest.requireActual('../utils/makePassword'), makePassword: (...a) => mockMakePassword(...a) }));

const staff = require('./support/staffApp.cjs');
staff.start(require);
const { fake, IDS, post, sent, settle } = staff;

const NEW = { email: 'new.person@e2e.test', first_name: 'New', last_name: 'Person', phone_number: '+919800000001' };
const add = (over = {}) => post('/api/admin/users', { ...NEW, refuse_known_phone: true, ...over });
const kept = () => [fake.rows('users').length, fake.rows('clients').length];
const KNOWN = { id: IDS.client, first_name: 'Test', last_name: 'Client', email: 'client@e2e.test', phone_number: '+919999999999' };

beforeEach(() => { staff.seed(); mockMakePassword.mockClear(); });
afterEach(async () => { await settle(); expect(sent()).toEqual([]); });

it('makes the client, answers their own id, and tells the password to nobody', async () => {
  const before = kept();
  const res = await add();
  expect(res.status).toBe(201);
  expect(kept()).toEqual(before.map((n) => n + 1));
  const client = fake.rows('clients').at(-1);
  expect(res.body.data.user.profile.id).toBe(client.id);
  expect(client.id).not.toBe(client.user_id);
  expect(mockMakePassword).toHaveBeenCalledTimes(1);
  expect(res.text).not.toContain('Made-Up-Password');
  const login = fake.rows('users').at(-1);
  expect([login.role, login.password_hash.includes('Made-Up')]).toEqual(['client', false]);
  expect(res.text).not.toContain(login.password_hash);
});

it('the record then goes with that id, once', async () => {
  const { id } = (await add()).body.data.user.profile;
  const res = await post('/api/admin/bookings/record-only', { client_id: id, psychologist_id: IDS.therapist, session_type: 'individual', scheduled_date: '2026-11-02', scheduled_time: '11:00', status: 'completed', amount: 1500, payment_received_date: '2026-11-01', payment_method: 'cash', request_key: 'form-0123456789' });
  expect(res.status).toBe(201);
  expect(fake.rows('sessions').map((s) => s.client_id)).toEqual([id]);
  const again = await add(); // the form was closed and is filled in again
  expect([again.status, again.body.code, again.body.existing_clients.map((c) => c.id)]).toEqual([409, 'CLIENT_EXISTS', [id]]);
});

it.each(['client@e2e.test', '  CLIENT@E2E.test '.trim()])('a known email, %s: 409 with that client, with and without the phone check', async (email) => {
  const before = kept();
  for (const refuse of [true, undefined]) {
    const res = await add({ email, refuse_known_phone: refuse });
    expect([res.status, res.body.code, res.body.existing_clients]).toEqual([409, 'CLIENT_EXISTS', [KNOWN]]);
    expect(res.body.message).toMatch(/already exists/);
  }
  expect(kept()).toEqual(before);
});

it.each(['ops@e2e.test', 'therapist@e2e.test'])('the email of somebody who is no client, %s: an empty list', async (email) => {
  const res = await add({ email });
  expect([res.status, res.body.code, res.body.existing_clients]).toEqual([409, 'CLIENT_EXISTS', []]);
});

describe('a program that stopped between the login and the client', () => {
  const left = (over = {}) => fake.table('users').push({ id: '0e2e0000-0000-4000-8000-000000005901', email: NEW.email, role: 'client', password_hash: 'theirs', created_at: '2026-12-01T00:00:00Z', ...over });

  it('the same form again finishes it, with the login and password that are there', async () => {
    left();
    const [users, clients] = kept();
    const res = await add();
    expect(res.status).toBe(201);
    expect(kept()).toEqual([users, clients + 1]);
    expect(fake.rows('clients').at(-1)).toMatchObject({ user_id: fake.rows('users').at(-1).id, first_name: 'New', phone_number: NEW.phone_number });
    expect(fake.rows('users').at(-1).password_hash).toBe('theirs');
    expect((await add()).body).toMatchObject({ code: 'CLIENT_EXISTS', existing_clients: [{ first_name: 'New' }] });
  });

  it('its client comes a moment later (another form, a sign-up): that one is offered, no second is made', async () => {
    left({ created_at: new Date().toISOString() });
    const login = fake.rows('users').at(-1).id;
    const [, clients] = kept();
    setTimeout(() => fake.table('clients').push({ id: '0e2e0000-0000-4000-8000-000000005902', user_id: login, first_name: 'Own' }), 300);
    const res = await add();
    expect([res.status, res.body.existing_clients.map((c) => c.first_name)]).toEqual([409, ['Own']]);
    expect(kept()[1]).toBe(clients + 1);
  });

  it('two finish it at the same moment: one id, so one client', () => {
    const { clientIdFor } = require('../services/newClientCheck');
    expect(clientIdFor({ id: 'a' })).toBe(clientIdFor({ id: 'a' }));
    expect(clientIdFor({ id: 'a' })).not.toBe(clientIdFor({ id: 'b' }));
    expect(clientIdFor({ id: 'a' })).toMatch(/^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-8[\da-f]{3}-[\da-f]{12}$/);
  });

  it('a client that cannot be made: a login that was there stays', async () => {
    left();
    fake.failNext('clients', 'insert', { code: '57014', message: 'timeout' });
    expect((await add()).status).toBe(500);
    expect(fake.rows('users').at(-1).password_hash).toBe('theirs');
  });
});

it('a therapist who is a client as well: the client is offered', async () => {
  fake.table('users').push({ id: 'their-login', email: 'therapist@e2e.test', role: 'client' });
  fake.table('clients').push({ id: 'their-client', user_id: 'their-login', first_name: 'Both', last_name: 'Roles', phone_number: null });
  expect((await add({ email: 'therapist@e2e.test' })).body.existing_clients.map((c) => c.id)).toEqual(['their-client']);
});

it.each(['+919999999999', '9999999999', '99999 99999', '09999999999'])('a known phone, %s: offered when the form asks', async (phone_number) => {
  const res = await add({ phone_number });
  expect([res.status, res.body.code, res.body.existing_clients]).toEqual([409, 'CLIENT_EXISTS', [KNOWN]]);
});

it('a known phone without the flag: a family shares it', async () => {
  expect((await add({ phone_number: '+919999999999', refuse_known_phone: undefined })).status).toBe(201);
});

it('New booking still sends its password; a weak one is refused, and so is an address that is none', async () => {
  expect((await add({ password: 'Correct-Horse-Battery-9' })).status).toBe(201);
  expect(mockMakePassword).not.toHaveBeenCalled();
  expect((await add({ email: 'b@e2e.test', phone_number: '+919800000002', password: '123' })).status).toBe(400);
  expect((await add({ email: 'b@e2e.test', phone_number: '+919800000002', password: '' })).status).toBe(400);
  expect((await add({ email: 'not an address' })).status).toBe(400);
});
