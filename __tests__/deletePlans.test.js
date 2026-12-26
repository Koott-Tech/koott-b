/**
 * A plan that a client bought or ordered is switched off instead of deleted, and staff name the plans to delete
 * (`deletePlanIds`; story 5.3, migration 0097), through the real server.js. The database functions stand in here;
 * the real ones, two at once, and every way a payment is booked: deploy/local-aws/guardsRemove.js.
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

const id = (n) => `0e530000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const PEOPLE = { hr: id(1), admin: id(2), superadmin: id(3), operations: id(4), finance: id(5), marketing: id(6) };
const [T, DOC, SINGLE, PACK, COUPLE] = [10, 11, 20, 21, 22].map(id);
const plan = (pid, package_type, session_count, price, name) => ({ id: pid, psychologist_id: T, name, package_type, session_count, price, is_active: true, validity_days: null });
function seed(more = {}) {
  require('../utils/cache').globalCache.clear();
  fake.reset({
    users: Object.entries(PEOPLE).map(([role, uid]) => ({ id: uid, email: `${role}@e2e.test`, role, is_active: true, name: `Test ${role}`, password_hash: 'x' })),
    psychologists: [
      { id: T, first_name: 'Tara', last_name: 'T', email: 't@e2e.test', is_active: true, individual_session_price: 1500, psychiatrist_15min_price: null, better_parent_pricing: null, description: 'About.', ...more.therapist },
      { id: DOC, first_name: 'Dev', last_name: 'D', email: 'd@e2e.test', is_active: true, designation: 'Psychiatrist', individual_session_price: null, psychiatrist_15min_price: 900, psychiatrist_30min_price: 1600 },
    ],
    packages: [plan(SINGLE, 'individual', 1, 1500, 'Single Session'), plan(PACK, 'package_3', 3, 4200, '3 sessions'), plan(COUPLE, 'couple', 1, 2500, 'For two'),
      { ...plan(id(30), 'psychiatry_15', 1, 900, '15-min consultation'), psychologist_id: DOC }, { ...plan(id(31), 'psychiatry_30', 1, 1600, '30-min consultation'), psychologist_id: DOC },
      { ...plan(id(32), 'psychiatry_15_package_3', 3, 2500, '3 × 15-min consultations'), psychologist_id: DOC }],
    price_suggestions: [],
  });
}
let ip = 0;
const send = (role, method, url, body) => request(srv)[method](`/api/admin${url}`).send(body).set('Origin', 'http://localhost:3000').set('X-Forwarded-For', `203.0.115.${(ip += 1) % 250}`)
  .set('Authorization', `Bearer ${jwt.sign({ userId: PEOPLE[role], role, iat_ms: Date.now(), jti: `s-${ip}` }, process.env.JWT_SECRET, { algorithm: 'HS256', expiresIn: '1h' })}`);
const hr = (body, t = T) => send('hr', 'put', `/psychologists/${t}`, body);
const admin = (body, t = T) => send('admin', 'put', `/psychologists/${t}`, body);
const decide = (what, sid, role = 'admin') => send(role, 'post', `/price-suggestions/${sid}/${what}`);
const list = async (query = '', role = 'hr') => (await send(role, 'get', `/price-suggestions${query}`)).body.data.suggestions;
const answer = (r) => [r.status, r.body.code, r.body.message];
const prices = () => JSON.stringify([fake.rows('psychologists').map((t) => [t.id, t.individual_session_price, t.psychiatrist_15min_price, t.psychiatrist_30min_price, t.better_parent_pricing, t.child_specialist_pricing]), fake.rows('packages').map((p) => [p.id, p.price, p.session_count, p.package_type, p.is_active])]);
const of = (pid) => fake.rows('packages').find((p) => p.id === pid);
const priceOf = () => fake.rows('psychologists').find((t) => t.id === T).individual_session_price;
const kept = () => fake.rows('price_suggestions');
const send3 = (over = {}) => ({ id: PACK, name: '3 sessions', sessions: 3, price: 4200, ...over });
beforeEach(() => seed());

const OFF = id(23);
const MINE = [SINGLE, PACK, COUPLE, OFF];
const remove = (deletePlanIds, more = {}, by = admin) => by({ deletePlanIds, ...more });
const left = () => fake.rows('packages').filter((p) => p.psychologist_id === T).map((p) => `${p.name}${p.is_active ? '' : ' (off)'}`);
const stored = () => JSON.stringify(['psychologists', 'packages', 'payments', 'sessions', 'client_packages', 'price_suggestions'].map((t) => fake.rows(t)));
const CLIENT = id(60);
const POINTS = {
  'a session': ['sessions', { status: 'cancelled' }, 'bought'],
  'a purchase': ['client_packages', { status: 'completed' }, 'bought'],
  'a payment': ['payments', { status: 'success' }, 'bought'],
  'a payment that went back': ['payments', { status: 'refunded' }, 'bought'],
  'an open order': ['payments', { status: 'pending' }, 'ordered'],
  'an order that failed': ['payments', { status: 'failed' }, 'ordered'],
};
const point = (what, planId = PACK) => { const [table, more, why] = POINTS[what]; fake.table(table).push({ id: id(70), client_id: CLIENT, psychologist_id: T, package_id: planId, ...more }); return why; };
const SAID = {
  bought: '“3 sessions” was booked or bought before, so it was switched off instead of deleted. Clients keep what they bought.',
  ordered: 'An order for “3 sessions” was started but not paid, so it was switched off instead of deleted. If the client still pays, the order counts.',
};
beforeEach(() => { fake.table('packages').push({ ...plan(OFF, 'package_9', 9, 9000, 'An old one'), is_active: false }); });

describe('Admin names the plans to delete', () => {
  test('only these, without `packages`; one that a colleague added just now stays', async () => {
    fake.table('packages').push(plan(id(24), 'package_4', 4, 5000, 'Added just now'));
    const r = await remove([PACK, COUPLE.toUpperCase(), PACK]);
    expect([r.status, r.body.message]).toEqual([200, 'Psychologist updated successfully. “3 sessions” was deleted. “For two” was deleted.']);
    expect(r.body.data.removed_plans).toEqual([PACK, COUPLE].map((x) => expect.objectContaining({ id: x, result: 'deleted', why: null })));
    expect(left()).toEqual(['Single Session', 'An old one (off)', 'Added just now']);
  });
  test('beside a price and another plan, in one save', async () => {
    const r = await remove([PACK], { price: 1800, packages: [{ id: COUPLE, name: 'For two', package_type: 'couple', sessions: 1, price: 2600 }] });
    expect(r.body.message).toBe('Saved. The plan for a single session now costs ₹1,800 too. “3 sessions” was deleted.');
    expect([left(), of(COUPLE).price, priceOf()]).toEqual([['Single Session', 'For two', 'An old one (off)'], 2600, 1800]);
  });
  test.each(Object.keys(POINTS))('%s points to it: it is switched off, and what points to it stays', async (what) => {
    const why = point(what);
    const before = JSON.stringify([fake.rows('sessions'), fake.rows('client_packages'), fake.rows('payments')]);
    const r = await remove([PACK]);
    expect([r.status, r.body.message]).toEqual([200, `Psychologist updated successfully. ${SAID[why]}`]);
    expect(r.body.data.removed_plans).toEqual([{ id: PACK, name: '3 sessions', result: 'switched_off', why }]);
    expect([of(PACK).is_active, of(PACK).price]).toEqual([false, 4200]);
    expect(JSON.stringify([fake.rows('sessions'), fake.rows('client_packages'), fake.rows('payments')])).toBe(before);
  });
  test('an order that keeps the plan only in its notes', async () => {
    fake.table('payments').push({ id: id(71), client_id: CLIENT, psychologist_id: T, package_id: null, status: 'pending', razorpay_params: { notes: { packageId: PACK } } });
    expect((await remove([PACK])).body.message).toContain(SAID.ordered);
  });
  test('one that was switched off before; one without a name', async () => {
    point('a purchase', OFF);
    fake.table('packages').push(plan(id(24), 'package_4', 4, 5000, null));
    expect((await remove([OFF, id(24)])).body.message).toBe('Psychologist updated successfully. “An old one” was switched off before and stays that way. Clients keep what they bought or ordered. A plan without a name was deleted.');
  });
  test('an id that is no longer there counts as done, alone and beside another', async () => {
    expect((await remove([id(99)])).body).toMatchObject({ success: true, message: 'Psychologist updated successfully' });
    expect((await remove([id(99), PACK])).body.message).toBe('Psychologist updated successfully. “3 sessions” was deleted.');
  });
  const REFUSED = {
    THEIRS: ['PLAN_OF_ANOTHER', 'One of these plans belongs to another therapist. Nothing was saved. Please reload the page.'],
    BOTH: ['PLAN_KEPT_AND_DELETED', 'A plan can’t be changed and deleted in the same save. Nothing was saved. Please reload the page.'],
    NO_ID: ['INVALID_PLAN_ID', 'It is not clear which plan to delete. Nothing was saved. Please reload the page.'],
  };
  test.each([
    ['another therapist’s', [PACK, id(30)], {}, 'THEIRS'],
    ['one that is also changed', [PACK], { packages: [send3({ price: 4500 })] }, 'BOTH'],
    ['the same in capitals', [PACK.toUpperCase()], { packages: [send3()] }, 'BOTH'],
    ['no id', [PACK, 'x'], {}, 'NO_ID'], ['a number', [7], {}, 'NO_ID'], ['nothing', [null], {}, 'NO_ID'], ['no list', PACK, {}, 'NO_ID'], ['an object', { 0: PACK }, {}, 'NO_ID'],
  ])('%s: refused, nothing at all is saved', async (_n, ids, more, what) => {
    for (const by of [admin, hr]) {
      const before = stored();
      expect(answer(await remove(ids, { first_name: 'Changed', price: 1800, ...more }, by))).toEqual([400, ...REFUSED[what]]);
      expect(stored()).toBe(before);
    }
  });
  test('an empty list, or none, deletes nothing', async () => {
    const before = left();
    for (const none of [[], null]) expect((await remove(none, { first_name: 'Changed' })).status).toBe(200);
    expect(left()).toEqual(before);
  });
  test('`deletePackages` keeps to the same rule, and doesn’t name one that was off before', async () => {
    point('a purchase'); fake.table('client_packages').push({ id: id(72), package_id: OFF });
    const r = await admin({ deletePackages: true, packages: [{ id: SINGLE }] });
    expect(r.body.message).toBe(`Psychologist updated successfully. ${SAID.bought} “For two” was deleted.`);
    expect(left()).toEqual(['Single Session', '3 sessions (off)', 'An old one (off)']);
  });
});

describe('HR names them', () => {
  test('one suggestion each, and nothing changes; approved, each keeps to the same rule', async () => {
    point('a purchase');
    const before = prices();
    const r = await remove([PACK, COUPLE, id(99)], { first_name: 'Changed' }, hr);
    expect([r.status, r.body.message]).toEqual([200, 'Saved. Admin has to approve this first: deleting the plan “3 sessions”; deleting the plan “For two”. Until then nothing changes for clients.']);
    expect(prices()).toBe(before);
    const said = [];
    for (const s of r.body.data.price_suggestions) { const d = await decide('approve', s.id); said.push([d.status, d.body.message]); }
    expect(said).toEqual([[200, 'Approved. Clients bought or ordered this plan, so it was switched off instead of deleted. They keep what they bought.'], [200, 'Approved. The plan is deleted.']]);
    expect(left()).toEqual(['Single Session', '3 sessions (off)', 'An old one (off)']);
  });
  test('only ones that are gone already: nothing to approve', async () => {
    expect((await remove([id(99)], {}, hr)).body.message).toBe('Psychologist updated successfully');
    expect(kept()).toEqual([]);
  });
  test('a plan that is switched off meanwhile: its open suggestions can’t be approved, and say why', async () => {
    point('a purchase');
    const [s] = (await hr({ packages: [send3({ price: 4500 })] })).body.data.price_suggestions;
    await remove([PACK]);
    expect((await list())[0]).toMatchObject({ id: s.id, outdated: true });
    expect(answer(await decide('approve', s.id))).toEqual([409, 'PRICE_CHANGED', 'This plan was switched off since this was suggested, so nothing was approved. Please refuse the suggestion.']);
    expect(of(PACK)).toMatchObject({ is_active: false, price: 4200 });
  });
  test('a plan for a single session that is switched off doesn’t follow the therapist’s price', async () => {
    point('a session', SINGLE);
    await remove([SINGLE]);
    const [s] = (await hr({ price: 1800 })).body.data.price_suggestions;
    expect(s.also_changes).toEqual([]);
    await decide('approve', s.id);
    expect([priceOf(), of(SINGLE).price, of(SINGLE).is_active]).toEqual([1800, 1500, false]);
  });
});

describe('a database without 0097', () => {
  const MISSING = { code: 'PGRST202', message: 'made up' };
  test('nothing is deleted: Admin’s save is refused whole, an approval too', async () => {
    const [s] = (await remove([PACK], {}, hr)).body.data.price_suggestions;
    const before = stored();
    fake.failNext('rpc:save_and_remove_plans', 'rpc', MISSING);
    expect(answer(await remove([PACK], { price: 1800 }))).toEqual([503, 'DATABASE_UPDATE_NEEDED', 'The price and the plans can’t be saved yet, because an update of the database is missing. Nothing was saved. Please tell the technical team.']);
    fake.failNext('rpc:take_plans_away', 'rpc', MISSING);
    expect((await decide('approve', s.id)).status).toBe(503);
    expect(stored()).toBe(before);
  });
  test('a save that deletes nothing doesn’t ask for it', async () => {
    fake.failNext('rpc:save_and_remove_plans', 'rpc', MISSING);
    expect((await admin({ packages: [send3({ price: 4500 })] })).status).toBe(200);
  });
});
