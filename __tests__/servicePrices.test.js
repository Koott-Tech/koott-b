/**
 * 18 Dec design update, D0.2 (decision H5): Home's Our Services "From ₹X".
 *
 *   - utils/serviceFromPrices: the lowest listed-therapist price per service key; unlisted
 *     therapists, inactive packages and prices of 0 never count; null when nobody offers it.
 *   - GET /api/public/services/prices: no login; { currency: 'INR', prices: { individual, couple,
 *     psychiatry, child, sexual, parenting, elderly, assessment } }, nothing else about a
 *     therapist; a database before 0054 still answers; a failed read answers 500.
 *
 * The real server.js app on the in-memory fake Supabase. Mock data, no network.
 */
jest.mock('dotenv', () => ({ config: () => ({ parsed: {} }) }));
jest.setTimeout(30000);
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
jest.mock('../utils/securityNotifications', () => require('./support/fakeSupabase.cjs').stubModule());

const request = require('supertest');
const fake = require('./support/fakeSupabase.cjs');
const { loadServer, listen, close } = require('./support/serverApp.cjs');
const { fromPrices, SERVICE_KEYS } = require('../utils/serviceFromPrices');

const id = (n) => `0d020000-0000-4000-8000-${String(n).padStart(12, '0')}`;

const therapist = (n, over = {}) => ({
  id: id(n), first_name: `T${n}`, last_name: 'Test', email: `t${n}@therapists.koott.invalid`, phone: '+910000000000',
  is_active: true, shown_on_site: true, designation: 'Consultant Psychologist', area_of_expertise: [], specialist_category: null,
  individual_session_price: 1000 + n, psychiatrist_15min_price: null, psychiatrist_30min_price: null, qualifications: null,
  ...over,
});
const pkg = (n, psych, type, price, over = {}) => ({ id: id(500 + n), psychologist_id: id(psych), package_type: type, price, is_active: true, ...over });

const THERAPISTS = [
  therapist(1, { individual_session_price: 749, area_of_expertise: ['Adolescent issues'] }),
  therapist(2, { individual_session_price: 999, area_of_expertise: ['sexual-dysfunction', 'parenting'] }),
  therapist(3, { individual_session_price: 1299, qualifications: { roles: ['Child Psychologist'], degrees: [] } }),
  therapist(4, { individual_session_price: 1499, area_of_expertise: ['Geriatric mental health'] }),
  therapist(5, { individual_session_price: 1599, specialist_category: 'better_parent' }),
  therapist(6, { designation: 'Consultant Psychiatrist', individual_session_price: 1699, psychiatrist_15min_price: 1799, psychiatrist_30min_price: 2999 }),
  therapist(7, { designation: 'Psychiatrist', individual_session_price: 500, area_of_expertise: ['geriatric'] }), // psychiatrist: not "individual"
  therapist(8, { individual_session_price: 100, shown_on_site: false, area_of_expertise: ['child-behaviour', 'sexual-dysfunction'] }), // not listed
  therapist(9, { individual_session_price: 0 }), // no price
  therapist(10, { individual_session_price: 50, email: 'assessment.koott@gmail.com' }), // the free-assessment account
];
const PACKAGES = [
  pkg(1, 1, 'couple', 1999),
  pkg(2, 2, 'couple', 1499),
  pkg(3, 3, 'couple', 999, { is_active: false }), // inactive
  pkg(4, 6, 'couple', 899), // a psychiatrist's leftover couple package
  pkg(5, 8, 'couple', 299), // therapist not listed
  pkg(6, 6, 'psychiatry_15', 1699),
  pkg(7, 6, 'psychiatry_30', 2949),
  pkg(8, 1, 'individual', 10), // not a type this answer reads
  pkg(9, 6, 'psychiatry_15_package_3', 100), // a bundle, not "From"
];
const ASSESSMENTS = [
  { id: id(900), slug: 'a', status: 'published', assessment_price: 2500 },
  { id: id(901), slug: 'b', status: 'published', assessment_price: 1800 },
  { id: id(902), slug: 'c', status: 'draft', assessment_price: 500 },
  { id: id(903), slug: 'd', status: 'published', assessment_price: null },
];

const EXPECTED = { individual: 749, couple: 1499, psychiatry: 1699, child: 749, sexual: 999, parenting: 999, elderly: 500, assessment: 1800 };

describe('utils/serviceFromPrices', () => {
  const listed = THERAPISTS.filter((t) => t.shown_on_site && t.email !== 'assessment.koott@gmail.com');

  test('the lowest price per service among listed therapists', () => {
    expect(fromPrices({
      therapists: listed,
      packages: PACKAGES.filter((p) => p.is_active && ['couple', 'psychiatry_15', 'psychiatry_30'].includes(p.package_type)),
      assessmentPrices: [2500, 1800, null],
    })).toEqual(EXPECTED);
  });

  test('every key is present, null when nobody offers it', () => {
    const out = fromPrices({ therapists: [therapist(1, { individual_session_price: 0 })] });
    expect(Object.keys(out)).toEqual(SERVICE_KEYS);
    Object.values(out).forEach((v) => expect(v).toBeNull());
    expect(fromPrices()).toEqual(Object.fromEntries(SERVICE_KEYS.map((k) => [k, null])));
  });

  test('psychiatry falls back to the price columns when there is no package', () => {
    const t = therapist(6, { designation: 'Consultant Psychiatrist', psychiatrist_15min_price: '1799.00', psychiatrist_30min_price: null });
    expect(fromPrices({ therapists: [t] }).psychiatry).toBe(1799);
  });
});

const app = loadServer(require);
let srv;
beforeAll(async () => {
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
  srv = await listen(app);
});
afterAll(() => { jest.restoreAllMocks(); return close(srv); });

const { globalCache } = require('../utils/cache');

beforeEach(() => {
  globalCache.clear();
  fake.reset({ psychologists: THERAPISTS, packages: PACKAGES, assessments: ASSESSMENTS, users: [] });
});

const get = () => request(srv).get('/api/public/services/prices').set('X-Forwarded-For', '198.51.100.7');

describe('GET /api/public/services/prices', () => {
  test('answers the eight prices with no login, and nothing about a therapist', async () => {
    const res = await get();
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, data: { currency: 'INR', prices: EXPECTED } });
    expect(JSON.stringify(res.body)).not.toMatch(/0d020000|T\d+|Test|@|\+91/);
  });

  test('a database without 0054 (no qualifications column) still answers', async () => {
    fake.reset({
      psychologists: THERAPISTS.map(({ qualifications: _q, ...rest }) => rest),
      packages: PACKAGES, assessments: ASSESSMENTS, users: [],
    });
    fake.failNext('psychologists', 'select', { code: '42703', message: 'column psychologists.qualifications does not exist' });
    const res = await get();
    expect(res.status).toBe(200);
    // Therapist 3 was a child psychologist only through qualifications; child stays 749 (therapist 1).
    expect(res.body.data.prices).toEqual(EXPECTED);
  });

  test('a failed read answers 500 with the standard shape', async () => {
    fake.failNext('packages', 'select', { code: 'XX000', message: 'boom' });
    const res = await get();
    expect(res.status).toBe(500);
    expect(res.body).toMatchObject({ success: false });
  });
});
