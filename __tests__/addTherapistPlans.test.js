/**
 * A new therapist with plans and working hours (POST /api/admin/psychologists, story 5.3), through the real
 * server.js: the plans are read as in the form that changes a therapist, before the login is made, and what
 * could not be saved afterwards is named. The therapist stays added.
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

const PEOPLE = { admin: '0e540000-0000-4000-8000-000000000001', hr: '0e540000-0000-4000-8000-000000000002' };
beforeEach(() => fake.reset({
  users: Object.entries(PEOPLE).map(([role, id]) => ({ id, email: `${role}@e2e.test`, role, is_active: true, name: `Test ${role}`, password_hash: 'x' })),
  psychologists: [], packages: [], availability: [], price_suggestions: [],
}));
let ip = 0;
const send = (role, method, url, body) => request(srv)[method](`/api/admin${url}`).send(body).set('Origin', 'http://localhost:3000').set('X-Forwarded-For', `203.0.116.${(ip += 1) % 250}`)
  .set('Authorization', `Bearer ${jwt.sign({ userId: PEOPLE[role], role, iat_ms: Date.now(), jti: `n-${ip}` }, process.env.JWT_SECRET, { algorithm: 'HS256', expiresIn: '1h' })}`);
const add = (body, role = 'admin') => send(role, 'post', '/psychologists', { first_name: 'New', last_name: 'N', email: 'n@e2e.test', phone: '+12025550100', ...body });
const plans = () => fake.rows('packages').map((p) => [p.name, p.package_type, p.session_count, p.price, p.validity_days ?? null]);
const AUTO = (price = 0) => ['Single Session', 'individual', 1, price, null];
const BROKEN = { code: '23514', message: 'made up' };
const LOST = { code: '', message: 'made up' };
const added = (r) => { expect(r.status).toBe(201); expect(r.body.data.tempPassword).toBeTruthy(); expect(fake.rows('psychologists')).toHaveLength(1); return r.body.message; };
const DONE = 'Psychologist created successfully';

describe('the plans of a new therapist', () => {
  test.each([['sessions', 'as in the form that changes a therapist'], ['session_count', 'as callers of today send it']])('%s, %s: Admin’s count at once, with their validity', async (key) => {
    const r = await add({ price: 1500, packages: [{ name: '3 sessions', [key]: 3, price: 4200, validity_days: 90 }, { name: 'Two of you', package_type: 'couple', [key]: 2, price: 5000 }, { [key]: 6, price: 8000 }] });
    expect(added(r)).toBe(DONE);
    expect(plans()).toEqual([AUTO(1500), ['3 sessions', 'package_3', 3, 4200, 90], ['Two of you', 'couple_package_2', 2, 5000, null], ['Package of 6 Sessions', 'package_6', 6, 8000, null]]);
    expect(fake.rows('packages')[1].description).toBe('3 therapy sessions');
  });

  test.each(['sessions', 'session_count'])('%s: HR’s wait for Admin, with their validity', async (key) => {
    const r = await add({ packages: [{ name: '3 sessions', [key]: 3, price: 4200, validity_days: 90 }] }, 'hr');
    expect(added(r)).toBe('Saved. Admin has to approve this first: the new plan “3 sessions”, ₹4,200. Until then nothing changes for clients.');
    expect(plans()).toEqual([AUTO()]);
    expect((await send('admin', 'post', `/price-suggestions/${r.body.data.price_suggestions[0].id}/approve`)).status).toBe(200);
    expect(plans()).toEqual([AUTO(), ['3 sessions', 'package_3', 3, 4200, 90]]);
  });

  test.each([
    ['a validity that is none', { name: 'x', sessions: 3, price: 4200, validity_days: 0 }, 'INVALID_THERAPIST_FIELD'], ['a price with letters', { name: 'x', sessions: 3, price: 'about 4000' }, 'PRICE_NOT_A_NUMBER'],
    ['one person’s or a couple’s?', { name: 'Couple pack', sessions: 3, price: 6900 }, 'PLAN_KIND_UNCLEAR'],
  ])('%s: refused, and no login is made', async (_n, wrong, code) => {
    for (const role of ['admin', 'hr']) {
      const r = await add({ packages: [{ name: 'fine', sessions: 2, price: 2000 }, wrong] }, role);
      expect([r.status, r.body.code ?? r.body.error?.code]).toEqual([400, code]);
      expect([fake.rows('psychologists'), fake.rows('packages'), fake.rows('price_suggestions')]).toEqual([[], [], []]);
    }
  });

  test.each(['admin', 'hr'])('a plan without a price or a number: named, by %s', async (role) => {
    const r = await add({ packages: [{ name: 'No price', sessions: 3 }, { name: 'No number', price: 4200 }] }, role);
    expect(added(r)).toBe(`${DONE}. Not saved: “No price”. A new plan needs a name, a price and a number of sessions. Not saved: “No number”. A new plan needs a name, a price and a number of sessions.`);
    expect(plans()).toEqual([AUTO()]);
  });

  test('a psychiatrist’s plan keeps its type', async () => {
    added(await add({ designation: 'Psychiatrist', packages: [{ name: '15-min consultation', package_type: 'psychiatry_15', session_count: 1, price: 900 }] }));
    expect(plans()[1]).toEqual(['15-min consultation', 'psychiatry_15', 1, 900, null]);
  });

  test('a plan for a single session is a second one beside the usual one, as when a therapist is changed', async () => {
    const OWN = { name: 'One session', package_type: 'individual', sessions: 1, price: 1500 };
    added(await add({ packages: [OWN] }));
    const [t] = fake.rows('psychologists');
    const after = plans();
    expect(after).toEqual([AUTO(), ['One session', 'individual', 1, 1500, null]]);
    fake.table('packages').splice(1);
    expect((await send('admin', 'put', `/psychologists/${t.id}`, { packages: [OWN] })).status).toBe(200);
    expect(plans()).toEqual(after);
  });
});

describe('what could not be saved is named, and the therapist stays', () => {
  const THREE = [2, 3, 4].map((n) => ({ name: `${n} sessions`, sessions: n, price: n * 1000 }));
  /** The nth insert of a table fails. */
  const failAt = (table, n, error) => {
    const { supabaseAdmin } = require('../config/supabase');
    const from = supabaseAdmin.from.bind(supabaseAdmin);
    let at = 0;
    return jest.spyOn(supabaseAdmin, 'from').mockImplementation((name) => {
      const made = from(name);
      if (name !== table) return made;
      const insert = made.insert.bind(made);
      made.insert = (rows) => { at += 1; if (at === n) fake.failNext(table, 'insert', error); return insert(rows); };
      return made;
    });
  };
  test.each([
    ['the database refuses it', BROKEN, 'Not saved: “3 sessions”. Please add this plan again.'],
    ['the connection is lost', LOST, 'It is not certain that “3 sessions” was saved. Please check the therapist’s plans.'],
  ])('the second of three plans, %s: the others are saved', async (_n, error, said) => {
    const spy = failAt('packages', 3, error); // the first is the usual plan for a single session
    const r = await add({ packages: THREE }); spy.mockRestore();
    expect(added(r)).toBe(`${DONE}. ${said}`);
    expect(plans().map(([name]) => name)).toEqual(['Single Session', '2 sessions', '4 sessions']);
  });

  const USUAL = 'The usual working hours could not be saved. Please enter the therapist’s working hours.';
  test('the usual working hours', async () => {
    fake.failNext('availability', 'insert', BROKEN);
    expect(added(await add({}))).toBe(`${DONE}. ${USUAL}`);
  });

  test('working hours that were entered: all, some, and a day that is none', async () => {
    const day = (n) => ({ date: `2031-01-0${n}`, slots: ['9:00 AM'] });
    fake.failNext('availability', 'upsert', BROKEN);
    let spy = failAt('availability', 2, BROKEN); // the first are the usual ones
    expect(added(await add({ availability: [day(6)] }))).toBe(`${DONE}. The working hours that you entered could not be saved. Please enter them again.`);
    spy.mockRestore(); fake.table('psychologists').splice(0); fake.table('availability').splice(0);
    fake.failNext('availability', 'upsert', BROKEN);
    spy = failAt('availability', 3, BROKEN);
    expect(added(await add({ availability: [day(6), day(7)] }))).toBe(`${DONE}. Some of the working hours that you entered could not be saved. Please check them.`);
    spy.mockRestore(); fake.table('psychologists').splice(0);
    expect(added(await add({ availability: [{ day: 'Someday', slots: ['9:00 AM'] }, { day: 'Monday', slots: ['9:00 AM'] }] }))).toBe(`${DONE}. Not saved: the working hours for “Someday”. This is not a day of the week.`);
  });

  test('the usual plan fails, and the therapist cannot be taken out again: said', async () => {
    fake.failNext('packages', 'insert', BROKEN);
    let r = await add({});
    expect([r.status, r.body.message, fake.rows('psychologists')]).toEqual([500, 'Failed to create individual session package', []]);
    fake.failNext('packages', 'insert', BROKEN); fake.failNext('psychologists', 'delete', BROKEN);
    r = await add({});
    expect([r.status, r.body.message]).toEqual([500, 'The therapist was added, but their plan for a single session was not, so nobody can book them. Please tell the technical team.']);
  });

  test.each([
    ['the database refuses it', BROKEN, 'the price and plans were not kept as a suggestion'],
    ['the connection is lost', LOST, 'it is not certain that the price and plans were kept as a suggestion'],
  ])('HR’s suggestion, %s: said', async (_n, error, what) => {
    fake.failNext('rpc:suggest_prices', 'rpc', error);
    const r = await add({ price: 1500, packages: [{ name: '3 sessions', sessions: 3, price: 4200 }] }, 'hr');
    expect(added(r)).toBe(`The therapist was added, but ${what}. Please enter them again.`);
  });

  test('the profile page of the form is saved, and what was left empty stays empty', async () => {
    const page = { registration_number: 'KMC1', intro_video_url: 'https://video.invalid/1', intro_video_thumb: 'https://video.invalid/1.jpg',
      approaches: 'CBT | a note\nACT', profile_videos: 'One | https://video.invalid/2.jpg | https://video.invalid/2' };
    added(await add({ ...page, registration_number: ' KMC1 ', profile_media: null }));
    const [saved] = fake.rows('psychologists');
    expect(saved).toMatchObject(page);
    expect(saved).not.toHaveProperty('profile_media');
  });

  test('something unexpected after the therapist was added: said', async () => {
    const spy = jest.spyOn(require('../utils/priceSuggestions'), 'suggest').mockRejectedValueOnce(new Error('made up'));
    const r = await add({ price: 1500 }, 'hr'); spy.mockRestore();
    expect([r.status, r.body.message]).toEqual([500, 'The therapist was added, but not everything after that was saved. Please open the therapist and check the prices, the plans and the working hours. The therapist chooses a password with “Forgot password”.']);
  });
});
