/**
 * A therapist's plans when staff save the therapist (story 5.8), through the real server.js: a couple's plan
 * is never made one person's or the other way round, and the plan for a single session follows the therapist's
 * price. By Admin, whose change counts at once; HR's is a suggestion first (priceSuggestions.test.js). What it must not touch is compared whole. On real Postgres, two at once: deploy/local-aws/guardsPlans.js.
 */
jest.mock('dotenv', () => ({ config: () => ({ parsed: {} }) }));
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
const stub = () => require('./support/fakeSupabase.cjs').stubModule();
jest.mock('../utils/emailService', () => stub());
jest.mock('../utils/whatsapp', () => stub());
jest.mock('../utils/meetLinkService', () => stub());

const request = require('supertest');
const jwt = require('jsonwebtoken');
const fake = require('./support/fakeSupabase.cjs');
const { loadServer, listen, close } = require('./support/serverApp.cjs');

const app = loadServer(require);
let srv;
beforeAll(async () => { ['log', 'warn', 'error'].forEach((l) => jest.spyOn(console, l).mockImplementation(() => {})); srv = await listen(app); });
afterAll(async () => { await close(srv); jest.restoreAllMocks(); });

const id = (n) => `0e2f0000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const [ADMIN, T, OTHER, CLIENT] = [id(1), id(2), id(3), id(4)];
const [SINGLE, COUPLE, COUPLE3, PACK3, THEIRS, OFF] = [10, 11, 12, 13, 14, 15].map(id);
const plan = (pid, package_type, session_count, price, more = {}) => ({ id: pid, psychologist_id: T, name: 'Single Session', package_type, session_count, price, is_active: true, ...more });
const TOUCH_NOT = ['sessions', 'payments', 'client_packages', 'commission_history'];
function seed({ price = 1500, single = 1500, plans = [] } = {}) {
  fake.reset({
    users: [{ id: ADMIN, email: 'admin@e2e.test', role: 'admin', is_active: true, name: 'Test Admin', password_hash: 'x' }],
    psychologists: [{ id: T, first_name: 'Tara', last_name: 'T', email: 't@e2e.test', is_active: true, individual_session_price: price }, { id: OTHER, first_name: 'Uma', last_name: 'U', email: 'u@e2e.test', is_active: true, individual_session_price: 1500 }],
    packages: [plan(SINGLE, 'individual', 1, single), plan(COUPLE, 'couple', 1, 2500, { name: 'Couple Session' }), plan(COUPLE3, 'couple_package_3', 3, 6900, { name: 'Couple 3' }), plan(PACK3, 'package_3', 3, 4200, { name: '3 sessions' }),
      plan(THEIRS, 'individual', 1, 1500, { psychologist_id: OTHER }), plan(OFF, 'individual', 1, 1500, { is_active: false, name: 'An old one' }), ...plans],
    sessions: [['booked', 1500], ['completed', 1500]].map(([status, p], i) => ({ id: id(20 + i), client_id: CLIENT, psychologist_id: T, package_id: SINGLE, status, price: p, session_type: 'Individual Session', scheduled_date: '2031-01-06', scheduled_time: '10:00:00' })),
    payments: [['success', 1500], ['pending', 1500]].map(([status, amount], i) => ({ id: id(30 + i), client_id: CLIENT, psychologist_id: T, package_id: SINGLE, status, amount })),
    client_packages: [{ id: id(40), client_id: CLIENT, psychologist_id: T, package_id: PACK3, total_amount: 4200, amount_paid: 4200, session_count: 3, remaining_sessions: 2, status: 'active' }],
    commission_history: [{ id: id(50), session_id: id(21), psychologist_id: T, session_amount: 1500, commission_amount: 900, payment_status: 'paid' }],
  });
}
let ip = 0;
const send = (method, url, body) => request(srv)[method](url).send(body).set('Origin', 'http://localhost:3000').set('X-Forwarded-For', `203.0.114.${(ip += 1) % 250}`)
  .set('Authorization', `Bearer ${jwt.sign({ userId: ADMIN, role: 'admin', iat_ms: Date.now(), jti: `p-${ip}` }, process.env.JWT_SECRET, { algorithm: 'HS256', expiresIn: '1h' })}`);
const put = (body) => send('put', `/api/admin/psychologists/${T}`, body);
const of = (pid) => fake.rows('packages').find((p) => p.id === pid);
const priceOf = () => fake.rows('psychologists').find((p) => p.id === T).individual_session_price;
const made = () => fake.rows('packages').filter((p) => ![SINGLE, COUPLE, COUPLE3, PACK3, THEIRS, OFF].includes(p.id));
const all = () => JSON.stringify(['packages', 'psychologists', ...TOUCH_NOT].map((t) => fake.rows(t)));
beforeEach(() => seed());

describe('a couple’s plan stays a couple’s, one person’s stays one person’s', () => {
  test.each([
    ['one session', { name: 'Two of you', package_type: 'couple', sessions: 1, price: 2600 }, 'couple'],
    ['a package', { name: 'Two of you', package_type: 'couple_package_4', sessions: 4, price: 8800 }, 'couple_package_4'],
    ['a package only called couple', { name: 'Two of you', package_type: 'couple', sessions: 4, price: 8800 }, 'couple_package_4'],
    ['one person’s', { name: 'One session', package_type: 'individual', sessions: 1, price: 1500 }, 'individual'],
    ['one person’s without a type, as today', { name: '6 sessions', sessions: 6, price: 8000 }, 'package_6'],
  ])('a new plan: %s', async (_n, pkg, type) => {
    expect((await put({ packages: [pkg] })).status).toBe(200);
    expect(made().map((p) => [p.package_type, p.session_count, p.price])).toEqual([[type, pkg.sessions, pkg.price]]);
  });

  test('the same for a new therapist', async () => {
    const packages = [{ name: 'Two of you', package_type: 'couple', session_count: 1, price: 2600 }, { name: 'More', package_type: 'couple', session_count: 3, price: 6900 }, { session_count: 3, price: 4200 }];
    expect((await send('post', '/api/admin/psychologists', { first_name: 'New', last_name: 'N', email: 'n@e2e.test', phone: '+12025550100', price: 1500, packages })).status).toBe(201);
    expect(made().map((p) => [p.package_type, p.price])).toEqual([['individual', 1500], ['couple', 2600], ['couple_package_3', 6900], ['package_3', 4200]]);
  });

  const UNCLEAR = 'Is this plan for a couple or for one person? Please choose its type. Nothing was saved.';
  const OTHER_KIND = 'A plan for a couple can’t become a plan for one person, or the other way round. Nothing was saved. Please add a new plan instead.';
  test.each([
    ['a new one called a couple’s, without a type', { name: 'Couple Session', sessions: 1, price: 2600 }, UNCLEAR, 'PLAN_KIND_UNCLEAR'],
    ['a couple’s to one person’s', { id: COUPLE, name: 'Couple Session', package_type: 'individual', sessions: 1, price: 2600 }, OTHER_KIND, 'PLAN_KIND_CHANGED'],
    ['one person’s to a couple’s', { id: PACK3, name: '3 sessions', package_type: 'couple_package_3', sessions: 3, price: 4200 }, OTHER_KIND, 'PLAN_KIND_CHANGED'],
  ])('refused, and nothing at all is saved: %s', async (_n, pkg, message, code) => {
    const before = all();
    const r = await put({ first_name: 'Changed', price: 1800, packages: [{ name: 'fine', sessions: 2, price: 2000 }, pkg] });
    expect([r.status, r.body.message, r.body.code]).toEqual([400, message, code]);
    expect(all()).toBe(before);
  });

  test('a new therapist’s plan that is not clear: no login is made', async () => {
    const r = await send('post', '/api/admin/psychologists', { first_name: 'New', last_name: 'N', email: 'n@e2e.test', phone: '+12025550100', packages: [{ name: 'Couple pack', session_count: 3, price: 6900 }] });
    expect([r.status, r.body.message]).toEqual([400, UNCLEAR]);
    expect(fake.rows('psychologists')).toHaveLength(2);
  });

  test('sent back as it was read, with its type or without: every type stays', async () => {
    const types = () => fake.rows('packages').map((p) => [p.id, p.package_type]);
    const before = types();
    const list = fake.rows('packages').filter((p) => p.psychologist_id === T);
    for (const withType of [true, false]) {
      expect((await put({ packages: list.map((p) => ({ id: p.id, name: p.name, price: p.price, sessions: p.session_count, ...(withType && { package_type: p.package_type }) })) })).status).toBe(200);
      expect(types()).toEqual(before);
    }
  });

  test('a plan stored without a type and called a couple’s is not made one person’s', async () => {
    seed({ plans: [plan(id(16), null, 1, 2500, { name: 'Couple Session' })] });
    expect((await put({ packages: [{ id: id(16), name: 'Couple Session', price: 2600, sessions: 1 }] })).status).toBe(200);
    expect(of(id(16))).toMatchObject({ package_type: null, price: 2600 });
  });

  test('the plans cannot be read: nothing is saved', async () => {
    const before = all();
    fake.failNext('packages', 'select', { code: '57014', message: 'made up' });
    const r = await put({ first_name: 'Changed', packages: [{ id: COUPLE, name: 'Couple Session', price: 2600, sessions: 1 }] });
    expect([r.status, r.body.message]).toEqual([500, 'The plans could not be read, so nothing was saved. Please try again.']);
    expect(all()).toBe(before);
  });
});

describe('the therapist’s price and the plan for a single session', () => {
  const rest = () => JSON.stringify([...TOUCH_NOT.map((t) => fake.rows(t)), fake.rows('packages').filter((p) => p.id !== SINGLE)]);
  const SAVED = 'Saved. The plan for a single session now costs ₹1,800 too.';

  test.each([['price'], ['individual_session_price']])('changed (%s): the plan follows; nothing sold, owned or switched off, and no other plan', async (field) => {
    const before = rest();
    const r = await put({ [field]: 1800 });
    expect([r.status, r.body.message]).toEqual([200, SAVED]);
    expect([priceOf(), of(SINGLE).price]).toEqual([1800, 1800]);
    expect(rest()).toBe(before);
    expect(r.body.data).toMatchObject({ individual_session_price: 1800, single_session_plans: [{ id: SINGLE, price: 1800, changed: true }] });
  });

  test('a therapist added without a price, then given one: the plan of ₹0 follows', async () => {
    seed({ price: null, single: 0 });
    expect((await put({ price: '1800' })).body.message).toBe(SAVED);
    expect([priceOf(), of(SINGLE).price]).toEqual([1800, 1800]);
  });

  test('a therapist added with a price has it, as their plan does', async () => {
    expect((await send('post', '/api/admin/psychologists', { first_name: 'New', last_name: 'N', email: 'n@e2e.test', phone: '+12025550100', price: 1500 })).status).toBe(201);
    expect([fake.rows('psychologists').at(-1).individual_session_price, made()[0].price]).toEqual([1500, 1500]);
  });

  test('a price that is not the old one may be meant: it stays, and staff are told', async () => {
    seed({ plans: [plan(id(16), 'individual', 1, 1200, { name: 'Evening session' })] });
    const r = await put({ price: 1800 });
    expect(r.body.message).toBe(`${SAVED} Not changed: “Evening session” at ₹1,200. It was not at the old price, so it may be meant. Please check it.`);
    expect([of(SINGLE).price, of(id(16)).price]).toEqual([1800, 1200]);
  });

  test('no old price to compare with: the plan stays, and staff are told', async () => {
    seed({ price: null, single: 1500 });
    const r = await put({ price: 1800 });
    expect(r.body.message).toBe('Saved. Not changed: “Single Session” at ₹1,500. It was not at the old price, so it may be meant. Please check it.');
    expect([priceOf(), of(SINGLE).price]).toEqual([1800, 1500]);
  });

  test('a plan in another currency is left alone', async () => {
    seed({ plans: [plan(id(16), 'individual', 1, 1500, { name: 'Abroad', currency: 'USD' })] });
    const r = await put({ price: 1800 });
    expect(r.body.message).toBe(`${SAVED} Not changed: “Abroad” at USD 1,500. It is not in rupees.`);
    expect(of(id(16)).price).toBe(1500);
  });

  test('a plan of ₹0 is only shown when the price is not changed, and nothing is said when no price is sent', async () => {
    seed({ single: 0 });
    const r = await put({ price: 1500 });
    expect(r.body.message).toBe('Saved. Not changed: “Single Session” at ₹0. Nobody can book it like this. Please give it a price.');
    expect(of(SINGLE).price).toBe(0);
    expect((await put({ card_intro: 'Hello' })).body.message).toBe('Psychologist updated successfully');
    expect(of(SINGLE).price).toBe(0);
  });

  test.each([
    ['another price typed for the plan: that one counts', { price: 1700 }, 1700, 'Saved.'],
    ['without a name', { name: undefined, price: 1700 }, 1700, 'Saved.'],
    ['the plan at the new price too', { price: 1800 }, 1800, 'Saved.'],
    ['sent back at the old price, as a form does that shows it', { price: 1500 }, 1800, SAVED],
    ['the same as text', { price: '1500.00' }, 1800, SAVED],
    ['only its number', { name: undefined, sessions: undefined, price: undefined }, 1800, SAVED],
  ])('the plan in the same save: %s', async (_n, more, planPrice, message) => {
    const r = await put({ price: 1800, packages: [{ id: SINGLE, name: 'Single Session', sessions: 1, ...more }] });
    expect([r.status, r.body.message, priceOf(), of(SINGLE).price]).toEqual([200, message, 1800, planPrice]);
    expect(of(SINGLE)).toMatchObject({ name: 'Single Session', package_type: 'individual', session_count: 1 });
  });

  test('a plan that is called a couple’s never gets one person’s price', async () => {
    seed({ plans: [plan(id(16), 'individual', 1, 0, { name: 'Couple Session' })] });
    const r = await put({ price: 1800 });
    expect(r.body.message).toBe(`${SAVED} Not changed: “Couple Session” at ₹0. Its name says that it is for a couple, but its type is for one person. Please check it.`);
    expect(of(id(16)).price).toBe(0);
  });

  test('the price taken away: the plan is not made free', async () => {
    const r = await put({ price: '' });
    expect(r.body.message).toBe('Saved. Not changed: “Single Session” at ₹1,500. The therapist has no price now, but this plan can still be booked.');
    expect([priceOf(), of(SINGLE).price]).toEqual([null, 1500]);
  });

  test.each([['abc'], ['1,800'], ['1800.50'], [{}]])('%j is no price: nothing is saved', async (price) => {
    const before = all();
    const r = await put({ first_name: 'Changed', price });
    expect([r.status, r.body.message, r.body.code]).toEqual([400, 'The price must be in whole rupees, such as 1500. Nothing was saved.', 'PRICE_NOT_A_NUMBER']);
    expect(all()).toBe(before);
  });

  test('paise from the old system, sent back as they are, stop nobody', async () => {
    seed({ price: 1500.5, single: 1500.5 });
    const r = await put({ first_name: 'Changed', price: '1500.50', packages: [{ id: SINGLE, name: 'Single Session', sessions: 1, price: 1500.5 }] });
    expect([r.status, r.body.message, priceOf(), of(SINGLE).price]).toEqual([200, 'Saved.', 1500.5, 1500.5]);
  });
});

describe('one reader for every price: whole rupees, or refused before anything is saved', () => {
  const NO_PRICE = [400, 'The price must be in whole rupees, such as 1500. Nothing was saved.', 'PRICE_NOT_A_NUMBER'];
  const add = (more) => send('post', '/api/admin/psychologists', { first_name: 'New', last_name: 'N', email: 'n@e2e.test', phone: '+12025550100', ...more });
  test.each([['1,500'], [1500.5], ['₹1500'], ['abc'], ['15 00']])('%j', async (price) => {
    const before = all();
    for (const r of [
      await add({ price }), await add({ price: 1500, packages: [{ session_count: 3, price }] }),
      await put({ first_name: 'Changed', price }), await put({ first_name: 'Changed', price: 1800, packages: [{ id: SINGLE, name: 'Single Session', sessions: 1, price }] }),
      await put({ first_name: 'Changed', packages: [{ name: 'New', sessions: 1, price }] }),
    ]) expect([r.status, r.body.message, r.body.code]).toEqual(NO_PRICE);
    expect(all()).toBe(before);
  });
  test.each([['1500', 1500], ['', 0], [null, 0], ['0', 0], ['1500.00', 1500]])('a new therapist with %j', async (price, saved) => {
    expect((await add({ price })).status).toBe(201);
    expect(made()[0].price).toBe(saved);
  });
});

describe('a plan that was stored without a type gets the one staff give it', () => {
  test.each([['For two', 'couple', 1, 'couple'], ['For two', 'couple', 3, 'couple_package_3'], ['Couple Session', 'individual', 1, 'individual'], ['Couple Session', undefined, 1, null], ['One session', undefined, 1, 'individual']])('%s, %s', async (name, said, sessions, type) => {
    for (const none of [null, '']) {
      seed({ plans: [plan(id(16), none, sessions, 2500, { name })] });
      expect((await put({ packages: [{ id: id(16), name, package_type: said, price: 2600, sessions }] })).status).toBe(200);
      expect(of(id(16))).toMatchObject({ package_type: type ?? none, price: 2600 });
    }
  });
});

describe('what was not saved is said', () => {
  const ERR = { code: '57014', message: 'made up' };
  const BODY = { first_name: 'Changed', price: 1800, packages: [{ id: PACK3, name: '3 sessions', sessions: 3, price: 4500 }] };
  const fails = (error) => fake.failNext('rpc:save_therapist_plans', 'rpc', error);

  test.each([
    ['the database refuses', ERR, 'The price and the plans could not be saved. Nothing was saved. Please try again.', 'PLANS_NOT_SAVED'],
    ['no answer came', { code: '', message: 'fetch failed' }, 'It is not certain that the price and the plans were saved. Nothing else was saved. Please reload the page and look.', 'PLANS_NOT_CERTAIN'],
    ['a database without 0094', { code: 'PGRST202', message: 'made up' }, 'The price and the plans can’t be saved yet, because an update of the database is missing. Nothing was saved. Please tell the technical team.', 'DATABASE_UPDATE_NEEDED'],
  ])('%s: nothing else is saved either', async (_n, error, message, code) => {
    const before = all();
    console.error.mockClear();
    fails(error);
    const r = await put(BODY);
    expect([r.status, r.body.message, r.body.code]).toEqual([code === 'DATABASE_UPDATE_NEEDED' ? 503 : 500, message, code]);
    expect(all()).toBe(before);
    expect(JSON.stringify(console.error.mock.calls).includes('lacks migration 0094_price_and_plans_together')).toBe(code === 'DATABASE_UPDATE_NEEDED');
  });

  test('somebody else changed the price, or deleted a plan, since it was read', async () => {
    const db = require('../config/supabase').supabaseAdmin;
    const real = db.rpc;
    const meanwhile = async (change) => {
      const spy = jest.spyOn(db, 'rpc').mockImplementation((...a) => { if (a[0] === 'save_therapist_plans') change(); return real(...a); });
      const r = await put(BODY);
      spy.mockRestore();
      expect([fake.rows('psychologists')[0].first_name, of(SINGLE).price]).toEqual(['Tara', 1500]);
      return [r.status, r.body.message, r.body.code];
    };
    expect(await meanwhile(() => { fake.table('psychologists')[0].individual_session_price = 1650; })).toEqual([409, 'Someone else changed this price just now. Nothing was saved. Please reload the page.', 'PRICE_CHANGED']);
    seed();
    const GONE = [409, 'One of these plans is no longer there. Nothing was saved. Please reload the page.', 'PLAN_GONE'];
    expect(await meanwhile(() => { fake.table('packages').splice(3, 1); })).toEqual(GONE);
    const r = await put({ packages: [{ id: THEIRS, name: 'x', sessions: 1, price: 10 }] }); // another therapist's
    expect([r.status, r.body.message, r.body.code]).toEqual(GONE);
    expect(of(THEIRS).price).toBe(1500);
  });

  test('the details fail after it: what was saved before is said', async () => {
    fake.failNext('psychologists', 'update', ERR);
    const r = await put(BODY);
    expect([r.status, r.body.message]).toEqual([500, 'Failed to update psychologist profile. Saved before that: the price and the plans.']);
    expect([priceOf(), of(PACK3).price]).toEqual([1800, 4500]);
  });

  // Until now “the price and the plans” stood there whatever was sent.
  test.each([
    ['only a new plan that cannot be used: nothing', { packages: [{ name: 'Half', sessions: 2 }] }, ''],
    ['the price as it was: nothing', { price: 1500 }, ''],
    ['a price that no plan follows', { price: 1800 }, ' Saved before that: the price.', 1650],
    ['a price that a plan follows', { price: 1800 }, ' Saved before that: the price and the plans.'],
    ['a plan', { packages: [{ id: PACK3, name: '3 sessions', sessions: 3, price: 4500 }] }, ' Saved before that: the plans.'],
    ['plans taken away', { deletePackages: true, packages: [] }, ' Saved before that: the plans.'],
  ])('only what was saved is named: %s', async (_n, body, said, single = 1500) => {
    seed({ single });
    const before = all();
    fake.failNext('psychologists', 'update', ERR);
    const r = await put({ first_name: 'Changed', ...body });
    expect([r.status, r.body.message]).toEqual([500, `Failed to update psychologist profile${said && `.${said}`}`]);
    expect(all() === before).toBe(!said);
  });

  test('nothing of the price or the plans to save: the database is not asked, also without 0094', async () => {
    fails({ code: 'PGRST202', message: 'made up' });
    const r = await put({ first_name: 'Changed', packages: [{ name: 'Half', sessions: 2 }] });
    expect([r.status, r.body.message]).toEqual([200, 'Psychologist updated successfully. Not saved: “Half”. A new plan needs a name, a price and a number of sessions.']);
    expect((await put(BODY)).status).toBe(503); // the failure was still waiting
  });

  // Asked before anything is saved. Only when the login's role changes in between does the later answer say no.
  test.each([['email', { email: 'new@e2e.test' }, 'change_account_email'], ['password', { password: 'Str0ng!Passw0rd77' }, 'set_account_password']])('a login of a higher role (%s): refused before, and after the price it says that the price was saved', async (_n, more, name) => {
    const HIGHER = 'This person has a login with a higher role than you may change. Please ask Admin or the superadmin.';
    const db = require('../config/supabase').supabaseAdmin;
    const real = db.rpc;
    const put2 = async (rows) => {
      const spy = jest.spyOn(db, 'rpc').mockImplementation((...a) => (rows[a[0]] ? Promise.resolve({ data: rows[a[0]], error: null }) : real(...a)));
      const r = await put({ price: 1800, ...more });
      spy.mockRestore();
      return [r.status, r.body.code, r.body.message, priceOf()];
    };
    expect(await put2({ sign_in_rows: [{ role: 'superadmin' }] })).toEqual([403, 'HIGHER_ROLE', HIGHER, 1500]);
    expect(await put2({ sign_in_rows: [{ role: 'psychologist' }], [name]: { ok: false, reason: 'role' } })).toEqual([403, 'HIGHER_ROLE', `${HIGHER} Saved before that: the price and the plans.`, 1800]);
  });

  // A lost connection: perhaps it was lost after the save. PostgREST answers that without a code, tried in guardsPlans.js.
  test.each([
    ...['PGRST001', '08006', '08007', '57P01', '40003', 'EPIPE'].map((code) => [code, 'PLANS_NOT_CERTAIN']),
    ...['23514', '55P03', '57014', '40P01', 'PGRST003'].map((code) => [code, 'PLANS_NOT_SAVED']),
  ])('the database’s code %s: %s', async (code, said) => {
    fails({ code, message: 'made up' });
    const r = await put(BODY);
    expect([r.status, r.body.code]).toEqual([500, said]);
    expect(r.body.message.includes('Nothing was saved')).toBe(said === 'PLANS_NOT_SAVED');
  });

  test('a plan that is not complete, and a plan set to ₹0', async () => {
    const r = await put({ packages: [{ name: 'Half', sessions: 2 }, { id: PACK3, name: '3 sessions', sessions: 3, price: 0 }] });
    expect(r.body.message).toBe('Psychologist updated successfully. Not saved: “Half”. A new plan needs a name, a price and a number of sessions. Not saved: ₹0 for “3 sessions”. A plan needs a price.');
    expect([made(), of(PACK3).price]).toEqual([[], 4200]);
  });

  test('the public page shows the new price at once, also when a later part failed', async () => {
    fake.table('psychologists')[0].shown_on_site = true;
    const shown = async () => { const r = await request(srv).get(`/api/public/psychologists/${T}/packages`).set('X-Forwarded-For', `203.0.114.${(ip += 1) % 250}`); return [r.headers['x-cache'], r.body.data.packages.find((p) => p.id === PACK3).price]; };
    require('../utils/cache').globalCache.clear();
    expect([await shown(), await shown()]).toEqual([['MISS', 4200], ['HIT', 4200]]);
    fake.failNext('psychologists', 'update', ERR);
    expect((await put(BODY)).status).toBe(500);
    expect(await shown()).toEqual(['MISS', 4500]);
    fails({ code: '', message: 'fetch failed' });
    await put(BODY);
    expect((await shown())[0]).toBe('MISS');
  });
});
