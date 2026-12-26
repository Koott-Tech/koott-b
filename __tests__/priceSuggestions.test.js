/**
 * HR suggests a price, Admin approves it (story 5.3), through the real server.js: whatever HR sends, what
 * clients pay stays the same until Admin approves. The database functions (0096) stand in here; the real ones,
 * and two at once, are tried on Postgres: deploy/local-aws/guardsSuggest.js.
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

describe('HR enters a price: it waits for Admin, on every way a price is written', () => {
  test.each([
    ['the therapist’s price', { price: 1800 }, 'therapist_price', 'the price for a session, ₹1,500 to ₹1,800'],
    ['the same, by its other name', { individual_session_price: '1800' }, 'therapist_price', 'the price for a session, ₹1,500 to ₹1,800'],
    ['the price taken away', { price: '' }, 'therapist_price', 'no price for a session any more, until now ₹1,500'],
    ['a plan’s price', { packages: [send3({ price: 4500 })] }, 'plan_price', 'the plan “3 sessions”, ₹4,200 to ₹4,500'],
    ['more sessions for the same price', { packages: [send3({ sessions: 4 })] }, 'plan_price', 'the plan “3 sessions”, 4 sessions instead of 3'],
    ['a new plan', { packages: [{ name: '6 sessions', sessions: 6, price: 8000 }] }, 'new_plan', 'the new plan “6 sessions”, ₹8,000'],
    ['a plan deleted', { deletePackages: true, packages: [{ id: SINGLE }, { id: COUPLE }] }, 'delete_plan', 'deleting the plan “3 sessions”'],
  ])('%s', async (_n, body, kind, words) => {
    const before = prices();
    const r = await hr({ first_name: 'Changed', ...body });
    expect([r.status, r.body.message]).toEqual([200, `Saved. Admin has to approve this first: ${words}. Until then nothing changes for clients.`]);
    expect(prices()).toBe(before);
    expect(fake.rows('psychologists')[0].first_name).toBe('Changed'); // the rest of the form as before
    expect(r.body.data.price_suggestions).toHaveLength(1);
    expect(r.body.data.price_suggestions[0]).toMatchObject({ kind, status: 'open', outdated: false, therapist: { id: T }, suggested_by: { id: PEOPLE.hr, name: 'Test hr' }, decided_by: null });
    expect(r.body.data.individual_session_price).toBe(1500);
  });

  test.each([['hr'], ['operations']])('psychiatry prices, by %s', async (role) => {
    const before = prices();
    const r = await send(role, 'put', `/psychologists/${DOC}/psychiatry-pricing`, { price15: 1000, price30: 1800, bundles: [{ sessions: 3, price: 2700 }] });
    expect([r.status, r.body.message]).toEqual([200, 'Saved. Admin has to approve this first: the psychiatry prices, ₹1,000 for 15 minutes and ₹1,800 for 30 minutes, ₹2,700 for 3 × 15 minutes. Until then nothing changes for clients.']);
    expect(prices()).toBe(before);
    expect(r.body.data.pricing).toMatchObject({ price15: 900, price30: 1600 });
    expect(r.body.data.price_suggestions[0].psychiatry).toEqual({ old: { price15: 900, price30: 1600, bundles: [{ sessions: 3, price: 2500 }] }, new: { price15: 1000, price30: 1800, bundles: [{ sessions: 3, price: 2700 }] } });
    const same = await send(role, 'put', `/psychologists/${DOC}/psychiatry-pricing`, { price15: 900, price30: 1600, bundles: [{ sessions: 3, price: 2500 }] });
    expect([same.status, same.body.message, kept().length]).toEqual([200, 'These prices count already. Nothing was changed.', 1]);
  });

  test.each([
    ['better_parent_pricing', { better_parent_pricing: { single: 1 } }], ['child_specialist_pricing', { child_specialist_pricing: { single: 1 } }],
    ['psychiatrist_15min_price', { psychiatrist_15min_price: 1 }], ['psychiatrist_30min_price', { psychiatrist_30min_price: 1 }],
    ['a price in the description, which counts for a therapist without one', { description: 'Individual Session Price: ₹1' }],
  ])('only Admin: %s', async (_n, body) => {
    const before = JSON.stringify(fake.rows('psychologists'));
    expect(answer(await hr({ first_name: 'Changed', ...body }))).toEqual([403, 'PRICE_ONLY_ADMIN', 'Only Admin can change this price. Nothing was saved.']);
    expect(answer(await send('hr', 'post', '/psychologists', { first_name: 'New', email: 'n@e2e.test', ...body }))).toEqual([403, 'PRICE_ONLY_ADMIN', 'Only Admin can change this price. Nothing was saved.']);
    expect(JSON.stringify(fake.rows('psychologists'))).toBe(before);
    expect((await admin(body)).status).toBe(200);
  });

  test('a new therapist has no price and no plan with one, until Admin approves', async () => {
    const r = await send('hr', 'post', '/psychologists', { first_name: 'New', last_name: 'N', email: 'n@e2e.test', phone: '+12025550100', price: 1500, packages: [{ name: 'For two', package_type: 'couple', session_count: 1, price: 2600 }] });
    expect([r.status, r.body.message]).toEqual([201, 'Saved. Admin has to approve this first: the price for a session, ₹1,500; the new plan “For two”, ₹2,600. Until then nothing changes for clients.']);
    expect(r.body.data.tempPassword).toBeTruthy();
    const made = fake.rows('psychologists').at(-1);
    const plans = () => fake.rows('packages').filter((p) => p.psychologist_id === made.id).map((p) => [p.package_type, p.price]);
    expect([made.individual_session_price ?? null, plans()]).toEqual([null, [['individual', 0]]]);
    for (const s of r.body.data.price_suggestions) expect((await decide('approve', s.id)).status).toBe(200);
    expect([fake.rows('psychologists').at(-1).individual_session_price, plans()]).toEqual([1500, [['individual', 1500], ['couple', 2600]]]);
  });

  test('a new therapist whose price could not be kept: staff are told, and there is no price', async () => {
    fake.failNext('rpc:suggest_prices', 'rpc', { code: '57014', message: 'made up' });
    const r = await send('hr', 'post', '/psychologists', { first_name: 'New', email: 'n@e2e.test', price: 1500 });
    expect([r.status, r.body.message, fake.rows('psychologists').at(-1).individual_session_price ?? null]).toEqual([201, 'The therapist was added, but the price and plans were not kept as a suggestion. Please enter them again.', null]);
  });
});

describe('what HR can’t even suggest', () => {
  const HIGH = [400, 'PRICE_TOO_HIGH', 'This price is too high. The highest is ₹9,99,99,999. Nothing was saved.'];
  const MANY = [400, 'TOO_MANY_SESSIONS', 'This number of sessions is too high. Nothing was saved.'];
  const LONG = '9'.repeat(400);
  test.each([
    ['the therapist’s price', { price: 99999999999 }, HIGH], ['400 digits', { price: LONG }, HIGH], ['its other name', { individual_session_price: '100000000' }, HIGH],
    ['a plan’s price', { packages: [send3({ price: LONG })] }, HIGH], ['a new plan’s', { packages: [{ name: 'x', sessions: 2, session_count: 2, price: 100000000 }] }, HIGH],
    ['a plan’s sessions', { packages: [send3({ sessions: 99999999999 })] }, MANY], ['400 digits of sessions', { packages: [send3({ sessions: LONG, session_count: LONG })] }, MANY],
  ])('too much, %s: 400, and nothing is saved', async (_n, body, no) => {
    const before = JSON.stringify([fake.rows('psychologists'), fake.rows('packages')]);
    expect(answer(await hr({ first_name: 'Changed', ...body }))).toEqual(no);
    const packages = body.packages?.map(({ sessions, ...p }) => ({ ...p, session_count: p.session_count ?? sessions }));
    expect(answer(await send('hr', 'post', '/psychologists', { first_name: 'New', email: 'n@e2e.test', ...body, ...(packages && { packages }) }))).toEqual(no);
    expect([JSON.stringify([fake.rows('psychologists'), fake.rows('packages')]), kept()]).toEqual([before, []]);
  });
  test('too much, in psychiatry prices; the highest that a column holds is a suggestion', async () => {
    const put = (body) => send('operations', 'put', `/psychologists/${DOC}/psychiatry-pricing`, { price15: 1000, price30: 1800, ...body });
    for (const body of [{ price15: 100000000 }, { price30: LONG }, { bundles: [{ sessions: 3, price: 99999999999 }] }]) expect(answer(await put(body))).toEqual(HIGH);
    expect(kept()).toEqual([]);
    expect((await hr({ price: 99999999 })).body.data.price_suggestions[0].new_price).toBe(99999999);
  });
  test.each([
    ['the second of two prices, the first left as it is', 'Individual Session Price: 1500. Individual Session Price: ₹1500', 'Individual Session Price: 1500. Individual Session Price: ₹1'],
    ['the first taken out, so that the second counts', 'Individual Session Price: ₹1500. Individual Session Price: ₹1', 'About. Individual Session Price: ₹1'],
    ['a space that makes another one count', 'Individual Session Price:₹1. Individual Session Price: ₹1500', 'Individual Session Price: ₹1. Individual Session Price: ₹1500'],
    ['the only price of a therapist taken out', 'Individual Session Price: ₹1500', 'About.'],
  ])('a price in the description: %s', async (_n, stored, sent) => {
    seed({ therapist: { individual_session_price: null, description: stored } });
    expect(answer(await hr({ description: sent }))[1]).toBe('PRICE_ONLY_ADMIN');
    expect(fake.rows('psychologists')[0].description).toBe(stored);
    expect((await hr({ description: `Kind. ${stored} And more.` })).status).toBe(200); // the text around it is HR's
  });
  test('a text that counts for nothing can be taken out', async () => {
    seed({ therapist: { description: 'Individual Session Price: ₹1500' } });
    expect((await hr({ description: 'About.' })).status).toBe(200);
  });
});

describe('what is no suggestion', () => {
  test('prices sent back as they are, beside a new validity: that one is saved at once', async () => {
    const r = await hr({ price: '1500', packages: [send3({ validity_days: 90, price: '4200.00' })], psychiatrist_15min_price: '', better_parent_pricing: null, description: 'About.' });
    expect([r.status, r.body.message, kept(), of(PACK).validity_days]).toEqual([200, 'Psychologist updated successfully', [], 90]);
    expect(r.body.data).not.toHaveProperty('price_suggestions');
  });
  test('Admin changed the price while HR’s page was open: HR’s old price does not come back', async () => {
    const db = require('../config/supabase').supabaseAdmin;
    const real = db.rpc;
    const spy = jest.spyOn(db, 'rpc').mockImplementation((...a) => { if (a[0] === 'save_therapist_plans') fake.table('packages').find((p) => p.id === PACK).price = 5000; return real(...a); });
    expect((await hr({ packages: [send3({ validity_days: 90 })] })).status).toBe(200);
    spy.mockRestore();
    expect(of(PACK)).toMatchObject({ price: 5000, validity_days: 90 });
  });
  test('the single plan at the therapist’s new price is not suggested a second time', async () => {
    await hr({ price: 1800, packages: [{ id: SINGLE, name: 'Single Session', sessions: 1, price: 1800 }] });
    expect(kept().map((s) => s.kind)).toEqual(['therapist_price']);
  });
  test('Admin’s and the superadmin’s own change counts at once', async () => {
    for (const [role, price] of [['admin', 1800], ['superadmin', 1900]]) {
      expect((await send(role, 'put', `/psychologists/${T}`, { price })).body.message).toBe(`Saved. The plan for a single session now costs ₹${price.toLocaleString('en-IN')} too.`);
      expect([priceOf(), of(SINGLE).price]).toEqual([price, price]);
    }
    expect((await send('admin', 'put', `/psychologists/${DOC}/psychiatry-pricing`, { price15: 1000, price30: 1800 })).status).toBe(200);
    expect([of(id(30)).price, of(id(32)).is_active, kept()]).toEqual([1000, false, []]);
  });
  test('a price that HR sends once more after it was approved', async () => {
    const [s] = (await hr({ price: 1800 })).body.data.price_suggestions;
    await decide('approve', s.id);
    expect((await hr({ price: 1800 })).body.message).toBe('Psychologist updated successfully');
    expect(kept()).toHaveLength(1);
  });
});

describe('Admin decides', () => {
  const suggest = async (body) => (await hr(body)).body.data.price_suggestions[0].id;

  test('approved: it counts, the plan for a single session follows, and who and when stay', async () => {
    const sid = await suggest({ price: 1800 });
    const r = await decide('approve', sid, 'superadmin');
    expect([r.status, r.body.message]).toEqual([200, 'Approved. The new price counts from now on. The plan for a single session now costs ₹1,800 too.']);
    expect([priceOf(), of(SINGLE).price, of(PACK).price]).toEqual([1800, 1800, 4200]);
    expect(await list('?status=decided')).toEqual([expect.objectContaining({ id: sid, status: 'approved', old_price: 1500, new_price: 1800, decided_by: { id: PEOPLE.superadmin, name: 'Test superadmin' }, decided_at: expect.any(String) })]);
  });
  test.each([
    ['a plan', { packages: [send3({ price: 4500, sessions: 4 })] }, () => expect(of(PACK)).toMatchObject({ price: 4500, session_count: 4, package_type: 'package_4' })],
    ['a new plan, for a couple', { packages: [{ name: 'Two', package_type: 'couple', sessions: 3, price: 6900, validity_days: 60 }] }, () => expect(fake.rows('packages').at(-1)).toMatchObject({ name: 'Two', package_type: 'couple_package_3', price: 6900, validity_days: 60 })],
    ['a deletion', { deletePackages: true, packages: [{ id: SINGLE }, { id: COUPLE }] }, () => expect(of(PACK)).toBeUndefined()],
  ])('approved: %s', async (_n, body, check) => {
    expect((await decide('approve', await suggest(body))).status).toBe(200);
    check();
  });
  test('Admin’s bell keeps an open price however old it is and however much is newer; the badge counts it', async () => {
    const sid = await suggest({ price: 1800 });
    fake.table('price_suggestions')[0].suggested_at = '2020-01-01T00:00:00.000Z';
    fake.table('leads').push(...Array.from({ length: 60 }, (_, n) => ({ id: id(1000 + n), name: 'Made up', source: 'manual', stage: 'new', created_at: new Date().toISOString() })));
    const items = (await send('admin', 'get', '/inbox')).body.data.items;
    expect([items.length, items.at(-1).key]).toEqual([51, `price:${sid}`]);
    expect((await send('admin', 'get', '/nav-counts')).body.data.inboxUnread).toBe(51);
    await send('admin', 'post', '/inbox/seen', { keys: [`price:${sid}`] });
    expect((await send('admin', 'get', '/nav-counts')).body.data.inboxUnread).toBe(50);
  });
  describe('the therapist’s price and the plan that follows it, each suggested', () => {
    const both = async () => {
      const list = (await hr({ price: 1800, packages: [{ id: SINGLE, name: 'Single Session', sessions: 1, price: 1700 }] })).body.data.price_suggestions;
      return ['therapist_price', 'plan_price'].map((kind) => list.find((s) => s.kind === kind));
    };
    const now = () => [priceOf(), of(SINGLE).price];
    test('the therapist’s first: the plan follows, its own suggestion stands on ₹1,800 from then on', async () => {
      const [own, single] = await both();
      expect([own.also_changes, single.also_changes]).toEqual([[{ id: SINGLE, name: 'Single Session', old: 1500, new: 1800 }], []]);
      expect((await list('', 'admin')).find((s) => s.id === own.id).also_changes).toHaveLength(1);
      const done = await decide('approve', own.id);
      expect([done.status, done.body.data.suggestion.also_changes, now()]).toEqual([200, [], [1800, 1800]]);
      expect(await list()).toEqual([expect.objectContaining({ id: single.id, status: 'open', outdated: false, old_price: 1800, new_price: 1700, old_sessions: 1, new_sessions: 1 })]);
      expect((await decide('approve', single.id)).status).toBe(200);
      expect(now()).toEqual([1800, 1700]);
    });
    test('the same, and Admin refuses the plan’s: it stays at ₹1,800', async () => {
      const [own, single] = await both();
      await decide('approve', own.id);
      expect((await decide('refuse', single.id)).status).toBe(200);
      expect(now()).toEqual([1800, 1800]);
    });
    // HR sends the plan's first and the therapist's later: in one form the plan would only follow.
    const alike = async (sent) => {
      const [single] = (await hr({ packages: [{ id: SINGLE, name: 'Single Session', sessions: 1, ...sent }] })).body.data.price_suggestions;
      const [own] = (await hr({ price: 1800 })).body.data.price_suggestions;
      return [own, single];
    };
    test('both at ₹1,800: the therapist’s approval brings the plan there, so its own is approved with it and never comes back', async () => {
      const [own, single] = await alike({ price: 1800 });
      expect((await decide('approve', own.id, 'superadmin')).status).toBe(200);
      const [first, second] = [own, single].map((s) => kept().find((x) => x.id === s.id));
      expect([second.status, second.decided_by, second.decided_at]).toEqual(['approved', PEOPLE.superadmin, first.decided_at]);
      expect(await list('?status=decided')).toContainEqual(expect.objectContaining({ id: single.id, status: 'approved', old_price: 1500, new_price: 1800, decided_by: { id: PEOPLE.superadmin, name: 'Test superadmin' } }));
      expect(await list()).toEqual([]);
      await admin({ price: 2000 });
      expect([await list(), now()]).toEqual([[], [2000, 2000]]);
      expect(answer(await decide('approve', single.id))[1]).toBe('SUGGESTION_DECIDED');
      expect(now()).toEqual([2000, 2000]);
    });
    test('the same price, but for 2 sessions: that is not what the plan came to, and it stays open', async () => {
      const [own, single] = await alike({ price: 1800, sessions: 2 });
      await decide('approve', own.id);
      expect(await list()).toEqual([expect.objectContaining({ id: single.id, status: 'open', outdated: false, old_price: 1800, new_price: 1800, old_sessions: 1, new_sessions: 2 })]);
    });
    test('the plan’s first: it no longer follows, and the list says so', async () => {
      const [own, single] = await both();
      await decide('approve', single.id);
      expect((await list())[0]).toMatchObject({ id: own.id, outdated: false, also_changes: [] });
      expect((await decide('approve', own.id)).status).toBe(200);
      expect(now()).toEqual([1800, 1700]);
    });
    test('the plan’s price changed in another way: it stays outdated, before and after the therapist’s approval', async () => {
      const [own, single] = await both();
      await admin({ packages: [{ id: SINGLE, name: 'Single Session', sessions: 1, price: 0 }, send3()] });
      fake.table('packages').find((p) => p.id === SINGLE).price = 0; // it follows from ₹0 as well
      await decide('approve', own.id);
      expect(now()).toEqual([1800, 1800]);
      expect(answer(await decide('approve', single.id))[1]).toBe('PRICE_CHANGED');
      expect(now()).toEqual([1800, 1800]);
    });
    test('Admin’s own change of the therapist’s price is no approval: the plan’s suggestion is outdated', async () => {
      const [own, single] = await both();
      await admin({ price: 1600 });
      for (const s of [own, single]) expect(answer(await decide('approve', s.id))[1]).toBe('PRICE_CHANGED');
      expect((await list()).map((s) => [s.outdated, s.also_changes])).toEqual([[true, []], [true, []]]);
    });
  });
  describe('a plan at the therapist’s old price, beside the therapist’s new one', () => {
    const ADDED = { name: 'Added', package_type: 'individual', sessions: 1, price: 1500 };
    const mine = () => fake.rows('packages').filter((p) => p.psychologist_id === T && p.package_type === 'individual').map((p) => `${p.name} ${p.price}`);
    const RIGHT = ['Single Session 1800', 'Added 1500'];
    test('Admin adds it in the same save: it stays, the plan sent back unchanged follows', async () => {
      const r = await admin({ price: 1800, packages: [{ id: SINGLE, name: 'Single Session', sessions: 1, price: 1500 }, ADDED] });
      expect([r.status, mine(), r.body.message]).toEqual([200, RIGHT, 'Saved. The plan for a single session now costs ₹1,800 too.']);
    });
    test.each([['the plan’s first', ['new_plan', 'therapist_price']], ['the therapist’s first', ['therapist_price', 'new_plan']]])('HR suggests both, Admin approves %s: the same', async (_, order) => {
      const all = (await hr({ price: 1800, packages: [ADDED] })).body.data.price_suggestions;
      for (const kind of order) {
        const [s] = (await list()).filter((x) => x.id === all.find((y) => y.kind === kind).id);
        if (kind === 'therapist_price') expect(s.also_changes.map((x) => x.name)).toEqual(['Single Session']);
        expect((await decide('approve', s.id)).status).toBe(200);
      }
      expect(mine()).toEqual(RIGHT);
    });
    test('the plan’s price was suggested and approved before the therapist’s was suggested: it follows', async () => {
      const [s] = (await hr({ packages: [ADDED] })).body.data.price_suggestions;
      await decide('approve', s.id);
      await new Promise((r) => { setTimeout(r, 5); });
      const [t] = (await hr({ price: 1800 })).body.data.price_suggestions;
      expect(t.also_changes.map((x) => x.name)).toEqual(['Single Session', 'Added']);
      await decide('approve', t.id);
      expect(mine()).toEqual(['Single Session 1800', 'Added 1800']);
    });
  });
  test.each([['price', { price: 4500 }], ['sessions', { sessions: 5 }], ['validity_days', { validity_days: 45 }]])('only %s is sent for a plan: nothing else of it changes, and no other plan', async (_, sent) => {
    of(PACK).package_type = 'package_4'; // stored like that by the old system
    const before = JSON.parse(JSON.stringify(fake.rows('packages')));
    const wanted = { ...(sent.price && sent), ...(sent.sessions && { session_count: 5, package_type: 'package_5' }), ...(sent.validity_days && sent) };
    expect((await admin({ packages: [{ id: PACK, ...sent }] })).status).toBe(200);
    expect(fake.rows('packages')).toEqual(before.map((p) => (p.id === PACK ? { ...p, ...wanted } : p)));
    fake.table('packages').splice(0, Infinity, ...JSON.parse(JSON.stringify(before)));
    for (const s of (await hr({ packages: [{ id: PACK, ...sent }] })).body.data.price_suggestions || []) await decide('approve', s.id);
    expect(fake.rows('packages')).toEqual(before.map((p) => (p.id === PACK ? { ...p, ...wanted } : p)));
  });
  test('only the price changes: Admin sees the number of sessions before and after', async () => {
    const [s] = (await hr({ packages: [send3({ price: 4500 })] })).body.data.price_suggestions;
    expect([s.old_price, s.new_price, s.old_sessions, s.new_sessions, s.switches_off]).toEqual([4200, 4500, 3, 3, []]);
    expect((await list())[0]).toMatchObject({ old_sessions: 3, new_sessions: 3 });
  });
  describe('psychiatry prices switch off the plans that are not among them', () => {
    const NEW = { price15: 1000, price30: 1800, bundles: [{ sessions: 6, price: 5000 }] };
    const LATER = { ...plan(id(40), 'individual', 1, 1500, 'Therapy'), psychologist_id: DOC };
    const ask = async (body = NEW) => (await send('hr', 'put', `/psychologists/${DOC}/psychiatry-pricing`, body)).body;
    const approve = (sid, body) => send('admin', 'post', `/price-suggestions/${sid}/approve`, body);
    const CHANGED = [409, 'PLANS_CHANGED', 'The plans that this switches off have changed. Nothing was approved. Please reload the page and look again.'];
    const three = { id: id(32), name: '3 × 15-min consultations', sessions: 3, price: 2500 };

    test('HR and Admin read which, as it stands when they look; approved with the same ones', async () => {
      const r = await ask();
      expect(r.message).toBe('Saved. Admin has to approve this first: the psychiatry prices, ₹1,000 for 15 minutes and ₹1,800 for 30 minutes, ₹5,000 for 6 × 15 minutes, and 1 plan switched off (“3 × 15-min consultations”). Until then nothing changes for clients.');
      const [s] = r.data.price_suggestions;
      expect(s.switches_off).toEqual([three]);
      fake.table('packages').push({ ...LATER });
      expect((await list())[0].switches_off).toEqual([three, { id: id(40), name: 'Therapy', sessions: 1, price: 1500 }]);
      const done = await approve(s.id, { switches_off: [id(40), id(32)] });
      expect([done.status, done.body.message, done.body.data.switched_off, done.body.data.suggestion.switches_off]).toEqual([200, 'Approved. The new price counts from now on. 2 plans were switched off.', 2, []]);
      expect([of(id(32)).is_active, of(id(40)).is_active]).toEqual([false, false]);
    });
    test.each([
      ['one more since', [id(32)], () => fake.table('packages').push({ ...LATER })],
      ['one less since', [id(32), id(40)], () => {}],
      ['as many, but another one', [id(32), id(40)], () => { fake.table('packages').find((p) => p.id === id(40)).id = id(41); }],
      ['not said', undefined, () => {}], ['none said', [], () => {}], ['no list', 'x', () => {}], ['no ids', [1], () => {}],
    ])('%s: nothing is approved', async (name, ids, change) => {
      if (name.startsWith('as many')) fake.table('packages').push({ ...LATER });
      const [s] = (await ask()).data.price_suggestions;
      change();
      const before = prices();
      expect(answer(await approve(s.id, { switches_off: ids }))).toEqual(CHANGED);
      expect([prices(), kept()[0].status]).toEqual([before, 'open']);
    });
    test('the same prices again, while a therapy plan is still on: a suggestion, for the plan goes off', async () => {
      fake.table('packages').push({ ...LATER });
      const [s] = (await ask({ price15: 900, price30: 1600, bundles: [{ sessions: 3, price: 2500 }] })).data.price_suggestions;
      expect(s.switches_off.map((p) => p.id)).toEqual([id(40)]);
      expect((await approve(s.id, { switches_off: [id(40)] })).body.message).toBe('Approved. The new price counts from now on. 1 plan was switched off.');
    });
    test('none to switch off, and other kinds: no list needed, and one that names a plan is refused', async () => {
      const [s] = (await ask({ ...NEW, bundles: [{ sessions: 3, price: 2700 }] })).data.price_suggestions;
      expect(s.switches_off).toEqual([]);
      const done = (await approve(s.id)).body;
      expect([done.message, done.data.switched_off]).toEqual(['Approved. The new price counts from now on.', 0]);
      const sid = await suggest({ price: 1800 });
      expect(answer(await approve(sid, { switches_off: [PACK] }))).toEqual(CHANGED);
      expect((await approve(sid, { switches_off: [] })).status).toBe(200);
      expect(of(PACK).is_active).toBe(true);
    });
  });
  test('approved: psychiatry prices, with the packages that fall away', async () => {
    const r = await send('hr', 'put', `/psychologists/${DOC}/psychiatry-pricing`, { price15: 1000, price30: 1800, bundles: [{ sessions: 6, price: 5000 }] });
    expect((await send('admin', 'post', `/price-suggestions/${r.body.data.price_suggestions[0].id}/approve`, { switches_off: [id(32)] })).status).toBe(200);
    expect(fake.rows('packages').filter((p) => p.psychologist_id === DOC).map((p) => [p.package_type, p.price, p.is_active])).toEqual([['psychiatry_15', 1000, true], ['psychiatry_30', 1800, true], ['psychiatry_15_package_3', 2500, false], ['psychiatry_15_package_6', 5000, true]]);
    expect(fake.rows('psychologists')[1]).toMatchObject({ psychiatrist_15min_price: 1000, psychiatrist_30min_price: 1800 });
  });
  test('refused: nothing changes, HR sees it, and it can’t be approved any more', async () => {
    const before = prices();
    const sid = await suggest({ price: 1800 });
    const r = await decide('refuse', sid);
    expect([r.status, r.body.message, r.body.data.suggestion.status]).toEqual([200, 'Refused. The price stays as it is.', 'refused']);
    expect(answer(await decide('approve', sid))).toEqual([409, 'SUGGESTION_DECIDED', 'Someone already decided this suggestion, or a newer one took its place. Please reload the page.']);
    expect([prices(), (await list('?status=decided'))[0].status, await list()]).toEqual([before, 'refused', []]);
  });
  test('the price changed since: refused, says so, stays open and marked; Admin can still refuse it', async () => {
    const sid = await suggest({ price: 1800 });
    await admin({ price: 1600 });
    expect(await list()).toEqual([expect.objectContaining({ id: sid, outdated: true })]);
    expect(answer(await decide('approve', sid))).toEqual([409, 'PRICE_CHANGED', 'The price has changed since this was suggested, so it was not approved. Nothing was changed. Please refuse it, or ask for a new suggestion.']);
    expect([priceOf(), of(SINGLE).price]).toEqual([1600, 1600]);
    expect((await decide('refuse', sid)).status).toBe(200);
  });
  test('the plan is gone, the suggestion is gone', async () => {
    const sid = await suggest({ packages: [send3({ price: 4500 })] });
    fake.table('packages').splice(1, 1);
    expect(answer(await decide('approve', sid))).toEqual([409, 'PLAN_GONE', 'This plan is no longer there, so nothing was approved. Please refuse the suggestion.']);
    for (const gone of [id(99), 'x']) expect(answer(await decide('refuse', gone))).toEqual([404, 'SUGGESTION_GONE', 'This suggestion is no longer there. Please reload the page.']);
  });
  test('a newer suggestion takes the place of the open one, and that is seen; the same once more does not', async () => {
    const first = await suggest({ price: 1800 });
    expect(await suggest({ price: 1800 })).toBe(first);
    const r = await hr({ price: 1900 });
    expect(r.body.message).toBe('Saved. Admin has to approve this first: the price for a session, ₹1,500 to ₹1,900. Until then nothing changes for clients. This takes the place of an earlier suggestion.');
    expect(await list('?status=all')).toEqual(expect.arrayContaining([expect.objectContaining({ id: first, status: 'replaced' }), expect.objectContaining({ status: 'open', new_price: 1900, replaces: { id: first, new_price: 1800, psychiatry: null, suggested_by: { id: PEOPLE.hr, name: 'Test hr' }, suggested_at: expect.any(String) } })]));
    expect((await decide('approve', first)).status).toBe(409);
    expect(priceOf()).toBe(1500);
  });
  test('only Admin decides; only HR, Operations and Admin see the list', async () => {
    const sid = await suggest({ price: 1800 });
    for (const role of ['hr', 'operations', 'finance', 'marketing']) for (const what of ['approve', 'refuse']) expect((await decide(what, sid, role)).status).toBe(403);
    expect([priceOf(), kept()[0].status]).toEqual([1500, 'open']);
    for (const [role, status] of [['hr', 200], ['operations', 200], ['admin', 200], ['superadmin', 200], ['finance', 403], ['marketing', 403]]) expect([role, (await send(role, 'get', '/price-suggestions')).status]).toEqual([role, status]);
  });
  // Two locks, and each has to hold without the other.
  const DECISIONS = ['approve', 'refuse'].map((what) => `/price-suggestions/${id(90)}/${what}`);
  const OTHERS = require('../utils/staffRoles').STAFF_USER_ROLES.filter((r) => !['admin', 'superadmin'].includes(r));
  const passes = (lock, role, path) => { let on = false; lock({ user: { id: id(1), role }, method: 'POST', path, headers: {} }, { status() { return this; }, json() { return this; } }, () => { on = true; }); return on; };
  test.each(DECISIONS)('the gate of all admin addresses alone keeps the others out: %s', (path) => {
    const { adminRouteGate } = require('../utils/staffRoles');
    expect(OTHERS).toEqual(expect.arrayContaining(['hr', 'operations', 'finance']));
    expect([...OTHERS, 'admin', 'superadmin'].filter((role) => passes(adminRouteGate, role, path))).toEqual(['admin', 'superadmin']);
  });
  test.each(DECISIONS)('requireAdmin on the address itself alone keeps the others out: %s', (path) => {
    const { route } = require('../routes/admin').stack.find((l) => l.route?.methods.post && l.match(path) && l.route.path.startsWith('/price-suggestions'));
    const before = route.stack.map((l) => l.handle).slice(0, -1); // all that comes before the decision itself
    expect([...OTHERS, 'admin', 'superadmin'].filter((role) => before.every((lock) => passes(lock, role, path)))).toEqual(['admin', 'superadmin']);
  });
  test('the list: by therapist, by page, and a filter that is none', async () => {
    await hr({ price: 1800, packages: [send3({ price: 4500 })] });
    const page = (await send('admin', 'get', `/price-suggestions?therapist=${T}&page=2&limit=1`)).body.data;
    expect([page.suggestions.length, page.pagination]).toEqual([1, { page: 2, limit: 1, total: 2, totalPages: 2 }]);
    expect(await list(`?therapist=${DOC}`)).toEqual([]);
    expect((await send('admin', 'get', '/price-suggestions?status=x')).status).toBe(400);
    expect((await send('admin', 'get', '/price-suggestions?therapist=x')).status).toBe(400);
  });
  test('Admin’s bell shows it until it is decided, without a price', async () => {
    const sid = await suggest({ price: 1800 });
    const bell = async () => (await send('admin', 'get', '/inbox')).body.data.items.filter((i) => i.type === 'price');
    expect(await bell()).toEqual([{ key: `price:${sid}`, type: 'price', createdAt: expect.any(String), href: '/admin/price-suggestions', title: 'Price to approve · Tara T', subtitle: 'Suggested by staff. Clients pay the old price until you approve it.', seen: false }]);
    await decide('refuse', sid);
    expect(await bell()).toEqual([]);
  });
});

describe('when it can’t be saved', () => {
  const UPDATE = [503, 'DATABASE_UPDATE_NEEDED', 'Prices can’t be suggested or approved yet, because an update of the database is missing. Nothing was saved. Please tell the technical team.'];
  test('a database without 0096: HR’s price never counts, nothing of that form is saved, and all else goes on', async () => {
    const before = JSON.stringify([fake.rows('psychologists'), fake.rows('packages')]);
    const NONE = { code: 'PGRST202', message: 'made up' };
    const NO_TABLE = { code: 'PGRST205', message: 'made up' };
    fake.failNext('rpc:suggest_prices', 'rpc', NONE);
    expect(answer(await hr({ first_name: 'Changed', price: 1800, packages: [send3({ validity_days: 90 })] }))).toEqual(UPDATE);
    fake.failNext('rpc:suggest_prices', 'rpc', NONE);
    expect(answer(await send('hr', 'put', `/psychologists/${DOC}/psychiatry-pricing`, { price15: 1, price30: 2 }))).toEqual(UPDATE);
    fake.failNext('price_suggestions', 'select', NO_TABLE);
    expect(answer(await send('hr', 'post', '/psychologists', { first_name: 'New', email: 'n@e2e.test', price: 1500 }))).toEqual(UPDATE);
    fake.failNext('price_suggestions', 'select', NO_TABLE);
    expect(answer(await send('hr', 'get', '/price-suggestions'))).toEqual(UPDATE);
    fake.failNext('rpc:decide_price_suggestion', 'rpc', NONE);
    expect(answer(await decide('approve', id(99)))).toEqual(UPDATE);
    expect(JSON.stringify([fake.rows('psychologists'), fake.rows('packages')])).toBe(before);
    expect(JSON.stringify(console.error.mock.calls)).toContain('lacks migration 0096_price_suggestions');
    expect((await hr({ first_name: 'Changed', price: 1500, packages: [send3({ validity_days: 90 })] })).status).toBe(200);
    expect(of(PACK).validity_days).toBe(90);
  });
  test.each([
    ['57014', 'SUGGESTION_NOT_SAVED', 'The suggested price could not be saved. Nothing was saved. Please try again.', 'DECISION_NOT_SAVED', 'This could not be saved. Nothing was changed. Please try again.'],
    ['', 'SUGGESTION_NOT_CERTAIN', 'It is not certain that the suggested price was saved. Nothing else was saved. Please reload the page and look.', 'DECISION_NOT_CERTAIN', 'It is not certain that this was saved. Please reload the page and look.'],
  ])('the database’s code “%s”', async (code, c1, m1, c2, m2) => {
    const error = { code, message: 'made up' };
    fake.failNext('rpc:suggest_prices', 'rpc', error);
    expect(answer(await hr({ first_name: 'Changed', price: 1800 }))).toEqual([500, c1, m1]);
    expect(fake.rows('psychologists')[0].first_name).toBe('Tara');
    fake.failNext('rpc:decide_price_suggestion', 'rpc', error);
    expect(answer(await decide('approve', id(99)))).toEqual([500, c2, m2]);
  });
  test('the details fail after it: what was saved before is said', async () => {
    fake.failNext('psychologists', 'update', { code: '57014', message: 'made up' });
    const r = await hr({ first_name: 'Changed', price: 1800, packages: [send3({ validity_days: 90 })] });
    expect([r.status, r.body.message]).toEqual([500, 'Failed to update psychologist profile. Saved before that: the suggested price and the plans.']);
  });
  test('saved, but it could not be read again: staff still hear that Admin has to approve', async () => {
    fake.failNext('price_suggestions', 'select', { code: '57014', message: 'made up' });
    const r = await hr({ price: 1800 });
    expect([r.status, r.body.message, kept().length, priceOf()]).toEqual([200, 'Saved. Admin has to approve the price first. Until then nothing changes for clients.', 1, 1500]);
  });
});
