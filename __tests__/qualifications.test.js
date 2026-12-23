/**
 * 18 Dec design update, D0.1 (decision F2): psychologists.qualifications (migration 0054).
 *
 *   - utils/qualifications: the admin input check and the public shape.
 *   - GET /api/public/psychologists, /by-slug/:slug and /:id/details answer
 *     qualifications { roles: [], degrees: [] } (empty lists when not set, or before 0054).
 *   - PUT /api/admin/psychologists/:id saves it (canonical spellings), clears it with null,
 *     refuses a wrong shape with 400 and changes nothing.
 *   - 0054 (the file): one nullable jsonb column, a shape check, a backfill that only fills
 *     rows still null. On the LOCAL Supabase only when KOOTT_DB_TESTS=local (never in CI),
 *     inside a transaction that is rolled back: the backfill parses the designations seen on
 *     the live site, the *_college columns and the description, and a second run changes nothing.
 *
 * The HTTP part runs the real server.js app on the in-memory fake Supabase. Mock data, no network.
 */
jest.mock('dotenv', () => ({ config: () => ({ parsed: {} }) }));
jest.setTimeout(30000);
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
jest.mock('../utils/securityNotifications', () => require('./support/fakeSupabase.cjs').stubModule());
jest.mock('../utils/therapistStats', () => ({ profileStats: jest.fn(async () => ({ sessions_done: 0, clients_helped: 0, reviews: [] })) }));

const fs = require('fs');
const path = require('path');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const fake = require('./support/fakeSupabase.cjs');
const { loadServer, listen, close } = require('./support/serverApp.cjs');
const { qualificationsInput, publicQualifications, ROLES, DEGREES } = require('../utils/qualifications');

// ── the util ──────────────────────────────────────────────────────────────────────────────
describe('utils/qualifications', () => {
  test('canonical spellings, trimmed, duplicates dropped, a missing list is []', () => {
    expect(qualificationsInput({ roles: [' consultant psychologist ', 'Counselor', 'Consultant  Psychologist'], degrees: ['m. phil.', 'Ph.D', 'MBBS', 'mbbs'] }))
      .toEqual({ value: { roles: ['Consultant Psychologist', 'Counsellor'], degrees: ['M.Phil', 'PhD', 'MBBS'] } });
    expect(qualificationsInput({ roles: ['Psychiatrist'] })).toEqual({ value: { roles: ['Psychiatrist'], degrees: [] } });
    expect(qualificationsInput({ roles: ['Art Therapist', ''], degrees: ['MSc'] })).toEqual({ value: { roles: ['Art Therapist'], degrees: ['MSc'] } });
    expect(qualificationsInput('{"roles":["clinical psychologist"],"degrees":["mphil"]}'))
      .toEqual({ value: { roles: ['Clinical Psychologist'], degrees: ['M.Phil'] } });
  });

  test('null, undefined and an empty string clear it', () => {
    [null, undefined, '', '  '].forEach((v) => expect(qualificationsInput(v)).toEqual({ value: null }));
  });

  test.each([
    ['a list', ['PhD']],
    ['a number', 5],
    ['text that is not JSON', 'PhD'],
    ['roles not a list', { roles: 'Psychiatrist' }],
    ['a role that is not text', { roles: [7] }],
    ['a too-long degree', { degrees: ['x'.repeat(61)] }],
    ['too many roles', { roles: Array.from({ length: 11 }, (_, i) => `Role ${i}`) }],
  ])('refuses %s', (_label, v) => {
    expect(qualificationsInput(v).error).toEqual(expect.any(String));
  });

  test('the public shape is always two string lists', () => {
    expect(publicQualifications(null)).toEqual({ roles: [], degrees: [] });
    expect(publicQualifications(undefined)).toEqual({ roles: [], degrees: [] });
    expect(publicQualifications(['PhD'])).toEqual({ roles: [], degrees: [] });
    expect(publicQualifications({ roles: ['Psychiatrist', 3, ''], degrees: 'MD' })).toEqual({ roles: ['Psychiatrist'], degrees: [] });
  });

  test('the backfill writes only known values', () => {
    const sql = fs.readFileSync(path.join(__dirname, '..', 'supabase', 'migrations', '0054_psychologist_qualifications.sql'), 'utf8');
    const written = [...sql.matchAll(/then '([^']+)' end/g)].map((m) => m[1]);
    expect(written.length).toBeGreaterThan(0);
    written.forEach((w) => expect([...ROLES, ...DEGREES]).toContain(w));
  });
});

// ── the HTTP reads and the admin save ─────────────────────────────────────────────────────
const app = loadServer(require, { SUPABASE_URL: 'http://127.0.0.1:54321' });
let srv;
beforeAll(async () => {
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
  srv = await listen(app);
});
afterAll(() => { jest.restoreAllMocks(); return close(srv); });

const { globalCache } = require('../utils/cache');

const id = (n) => `0d010000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const P = { admin: id(1), hr: id(2), marketing: id(3) };
const T = { set: id(101), unset: id(102) };
const Q = { roles: ['Clinical Psychologist'], degrees: ['M.Phil', 'PhD'] };

const therapistRow = (over) => ({
  first_name: 'Test', last_name: 'Therapist', email: `${over.id}@therapists.koott.invalid`, phone: '+910000000000',
  password_hash: 'hash', user_id: 'uid', is_active: true, shown_on_site: true, designation: 'Clinical Psychologist - M.Phil',
  description: 'About me.', card_intro: 'Hi', experience_years: 4, individual_session_price: 999, cover_image_url: '/t.webp',
  display_order: null, created_at: '2026-12-01T00:00:00Z', languages: ['Malayalam'], session_modes: ['online'],
  specialist_category: null, area_of_expertise: [], ...over,
});

function seed({ migrated = true } = {}) {
  const strip = (r) => {
    if (migrated) return r;
    const { qualifications: _q, ...rest } = r;
    return rest;
  };
  fake.reset({
    users: ['admin', 'hr', 'marketing'].map((r) => ({ id: P[r], email: `${r}-d01@e2e.test`, role: r, is_active: true, name: `Test ${r}` })),
    psychologists: [
      therapistRow({ id: T.set, slug: 'set-test', display_order: 1, qualifications: Q }),
      therapistRow({ id: T.unset, slug: 'unset-test', display_order: 2, qualifications: null }),
    ].map(strip),
    tag_options: [],
    audit_logs: [],
  });
}

beforeEach(() => {
  globalCache.clear();
  require('../utils/therapistListing').invalidateListingCache();
  seed();
});

const tokenOf = (who) => jwt.sign({ userId: P[who], role: who, iat_ms: Date.now(), jti: `${who}-d01` }, process.env.JWT_SECRET, { algorithm: 'HS256', expiresIn: '1h' });
let ip = 0;
function call(method, url, who) {
  let r = request(srv)[method](url).set('X-Forwarded-For', `198.51.100.${(ip += 1) % 250}`).set('Origin', 'http://localhost:3000');
  if (who) r = r.set('Authorization', `Bearer ${tokenOf(who)}`);
  return r;
}
const stored = (pid) => fake.rows('psychologists').find((p) => p.id === pid);

describe('public reads answer qualifications { roles, degrees }', () => {
  test('the listing: set as stored, unset as empty lists', async () => {
    const res = await call('get', '/api/public/psychologists');
    expect(res.status).toBe(200);
    const byId = (pid) => res.body.data.psychologists.find((p) => p.id === pid);
    expect(byId(T.set).qualifications).toEqual(Q);
    expect(byId(T.unset).qualifications).toEqual({ roles: [], degrees: [] });
  });

  test('by-slug and /details', async () => {
    const [slug, details] = await Promise.all([
      call('get', '/api/public/psychologists/by-slug/set-test'),
      call('get', `/api/public/psychologists/${T.set}/details`),
    ]);
    expect(slug.body.data.psychologist.qualifications).toEqual(Q);
    expect(details.body.data.psychologist.qualifications).toEqual(Q);
  });

  test('a database without 0054 still lists, qualifications empty', async () => {
    seed({ migrated: false });
    fake.failNext('psychologists', 'select', { code: '42703', message: 'column psychologists.qualifications does not exist' });
    const res = await call('get', '/api/public/psychologists');
    expect(res.status).toBe(200);
    res.body.data.psychologists.forEach((p) => expect(p.qualifications).toEqual({ roles: [], degrees: [] }));
  });
});

describe('PUT /api/admin/psychologists/:id — qualifications', () => {
  test('admin and HR save it in canonical spelling, and clear it with null', async () => {
    const a = await call('put', `/api/admin/psychologists/${T.unset}`, 'admin')
      .send({ qualifications: { roles: ['psychiatrist'], degrees: ['mbbs', 'M.D.'] } });
    expect(a.status).toBe(200);
    expect(stored(T.unset).qualifications).toEqual({ roles: ['Psychiatrist'], degrees: ['MBBS', 'MD'] });
    const h = await call('put', `/api/admin/psychologists/${T.unset}`, 'hr').send({ qualifications: null });
    expect(h.status).toBe(200);
    expect(stored(T.unset).qualifications).toBeNull();
  });

  test('refuses a wrong shape with 400 and changes nothing', async () => {
    const before = stored(T.set);
    const res = await call('put', `/api/admin/psychologists/${T.set}`, 'admin').send({ qualifications: ['PhD'] });
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ success: false, code: 'INVALID_THERAPIST_FIELD', field: 'qualifications' });
    expect(stored(T.set)).toEqual(before);
  });

  test('other staff roles cannot save it', async () => {
    const res = await call('put', `/api/admin/psychologists/${T.set}`, 'marketing').send({ qualifications: { roles: ['Psychiatrist'] } });
    expect(res.status).toBe(403);
    expect(stored(T.set).qualifications).toEqual(Q);
  });
});

// ── the migration ─────────────────────────────────────────────────────────────────────────
const FILE = path.join(__dirname, '..', 'supabase', 'migrations', '0054_psychologist_qualifications.sql');
const SQL = fs.readFileSync(FILE, 'utf8');

describe('0054_psychologist_qualifications.sql (the file)', () => {
  test('one nullable jsonb column added only if missing, with a named shape check', () => {
    expect(SQL).toMatch(/alter table public\.psychologists add column if not exists qualifications jsonb;/);
    expect(SQL).toMatch(/conname = 'psychologists_qualifications_shape'\s+and conrelid = 'public\.psychologists'::regclass/);
  });

  test('the backfill fills only rows still null, and nothing is dropped or deleted', () => {
    const code = SQL.replace(/--[^\n]*/g, '');
    expect(code).toMatch(/where qualifications is null/);
    expect(code).toMatch(/and t\.qualifications is null/);
    expect(code).not.toMatch(/\bdrop\b|\bdelete from\b|\btruncate\b|create table|create (or replace )?function/i);
    expect(code).toMatch(/notify pgrst, 'reload schema'/);
  });
});

const DB = process.env.KOOTT_DB_TESTS === 'local';
const LOCAL_URL = 'postgresql://postgres:postgres@127.0.0.1:54322/postgres';

(DB ? describe : describe.skip)('0054 on the local Supabase (rolled back)', () => {
  const { Client } = jest.requireActual('pg');
  let c;
  beforeAll(async () => {
    c = new Client({ connectionString: LOCAL_URL });
    await c.connect();
    await c.query('begin');
  });
  afterAll(async () => {
    if (c) {
      await c.query('rollback');
      await c.end();
    }
  });

  // [designation, mphil_college, phd_college, description] → expected qualifications.
  const CASES = [
    ['Chief Consultant Psychiatrist MBBS, MD (Psychiatry)', null, null, '', ['Psychiatrist'], ['MBBS', 'MD']],
    ['Consultant Psychiatrist - MBBS, DPM & DNB', null, null, '', ['Psychiatrist'], ['MBBS', 'DPM', 'DNB']],
    ['Chief Consultant Psychologist - M. Phil. - PhD', null, null, '', ['Consultant Psychologist'], ['M.Phil', 'PhD']],
    ['Consultant Psychologist - M. Phil. - Ph. D.', null, null, '', ['Consultant Psychologist'], ['M.Phil', 'PhD']],
    ['Consultant Psychologist | PhD', null, null, 'She holds a Ph.D. in Psychology and an M.Phil. in Psychology.', ['Consultant Psychologist'], ['M.Phil', 'PhD']],
    ['Consultant Psychologist & Counsellor', null, null, '', ['Consultant Psychologist', 'Counsellor'], []],
    ['Consultant Psychologist and Counselor', null, null, '', ['Consultant Psychologist', 'Counsellor'], []],
    ['Clinical Psychologist - M.Phil', null, null, 'Qualifications\n▪️ Ph.D. Scholar in Clinical Psychology – X\n▪️ M.Phil. in Clinical Psychology', ['Clinical Psychologist'], ['M.Phil']],
    ['Consultant Psychiatrist', null, null, 'Qualifications:\n▫️ MD Psychiatry – X\n▫️ MBBS – Y', ['Psychiatrist'], ['MBBS', 'MD']],
    ['Child & Adolescent Psychologist', null, null, '', ['Child Psychologist'], []],
    ['Couples Therapist', null, null, '', ['Couples Therapist'], []],
    ['Senior Psychologist', 'Some College', null, '', ['Psychologist'], ['M.Phil']],
    ['Consultant Psychologist', null, 'Some University', 'Works with MD students and MBBS interns.', ['Consultant Psychologist'], ['PhD']],
    [null, null, null, null, [], []],
  ];

  test('parses the live designations, the colleges and the description; a second run changes nothing', async () => {
    await c.query('create schema scratch_d01');
    await c.query(`create table scratch_d01.psychologists (
      id serial primary key, designation text, description text, mphil_college text, phd_college text)`);
    for (const [d, m, p, ds] of CASES) {
      await c.query('insert into scratch_d01.psychologists (designation, mphil_college, phd_college, description) values ($1, $2, $3, $4)', [d, m, p, ds]);
    }
    // A staff value already there is kept.
    await c.query('alter table scratch_d01.psychologists add column qualifications jsonb');
    await c.query(`insert into scratch_d01.psychologists (designation, qualifications) values ('Psychiatrist', '{"roles":["Kept"],"degrees":[]}')`);

    const scratchSql = SQL.replace(/public\.psychologists/g, 'scratch_d01.psychologists');
    await c.query(scratchSql);
    const rows = (await c.query('select id, qualifications from scratch_d01.psychologists order by id')).rows;
    CASES.forEach(([, , , , roles, degrees], i) => expect(rows[i].qualifications).toEqual({ roles, degrees }));
    expect(rows[CASES.length].qualifications).toEqual({ roles: ['Kept'], degrees: [] });

    await c.query(scratchSql);
    expect((await c.query('select id, qualifications from scratch_d01.psychologists order by id')).rows).toEqual(rows);
  });

  test('the real local psychologists takes it: the shape check refuses a list', async () => {
    await c.query(SQL);
    const con = await c.query(`select pg_get_constraintdef(oid) as def from pg_constraint
      where conname = 'psychologists_qualifications_shape' and conrelid = 'public.psychologists'::regclass`);
    expect(con.rows).toHaveLength(1);
    const unset = await c.query('select count(*)::int as n from public.psychologists where qualifications is null');
    expect(unset.rows[0].n).toBe(0);
    await c.query('savepoint shape');
    await expect(c.query(`update public.psychologists set qualifications = '["PhD"]'`)).rejects.toThrow(/psychologists_qualifications_shape/);
    await c.query('rollback to savepoint shape');
  });
});
