/**
 * Story 13.4c, requirement 9 (R4; production fix 5637cd9, egress half): the auth middleware's
 * per-request lookups read only the columns the request's user record uses, not select('*').
 * A therapist's Google tokens and password hashes are no longer read on every request.
 *
 *   - req.user is deep-equal to what select('*') gave, for each kind of user (koott-b's own
 *     JWT; since story 10.1 a Supabase token is no longer a login: it answers 401 and
 *     creates nothing, tested below);
 *   - a listed column missing from a database's table: that table falls back to select('*')
 *     for the rest of the process, with one warning, and the request still signs in.
 *
 * The fake Supabase holds full rows (every column the local schema has) and answers a column
 * list by projecting it, or with Postgres's 42703 when a listed column is not on the table.
 * Mock data only.
 */
const jwt = require('jsonwebtoken');

const SECRET = 'test-secret-auth-columns';
const SAVED_SECRET = process.env.JWT_SECRET;
process.env.JWT_SECRET = SECRET;
afterAll(() => {
  if (SAVED_SECRET === undefined) delete process.env.JWT_SECRET; else process.env.JWT_SECRET = SAVED_SECRET;
});

// Every column of each table on the local Supabase (0001 .. 0044).
const COLUMNS = {
  users: 'id, email, password_hash, name, role, phone_number, profile_picture_url, google_id, is_active, created_at, updated_at, last_active_at',
  clients: 'id, user_id, first_name, last_name, email, phone_number, child_name, child_age, client_message, google_id, terms_accepted, therapy_agreement_accepted, created_at, updated_at, time_zone, phone_verified_at, age, emergency_contact, gender, year_of_birth, preferred_language, reminder_whatsapp, reminder_email',
  psychologists: 'id, user_id, first_name, last_name, email, phone, password_hash, google_id, designation, description, experience_years, area_of_expertise, specialist_category, profile_picture_url, cover_image_url, display_order, is_active, individual_session_price, better_parent_pricing, child_specialist_pricing, psychiatrist_15min_price, psychiatrist_30min_price, ug_college, pg_college, mphil_college, phd_college, private_note_password_hash, google_calendar_credentials, created_at, updated_at, card_intro, working_hours, therapist_group_id, languages, therapy_methods, session_modes, employment_type, registration_number, intro_video_url, intro_video_thumb, approaches, profile_videos, profile_media, office_address, office_maps_url, slug, seo_title, seo_description',
};
const cols = (t) => COLUMNS[t].split(',').map((c) => c.trim());

const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
/** A full row: every column given a mock value, then the overrides. */
function row(table, overrides) {
  const r = {};
  cols(table).forEach((c, i) => { r[c] = `${table}.${c}.mock${i}`; });
  return { ...r, ...overrides };
}

const PSYCH = row('psychologists', {
  id: id(1), email: 'therapist@example.invalid', is_active: true,
  password_hash: '$2b$10$mockmockmock', google_calendar_credentials: { access_token: 'mock-at', refresh_token: 'mock-rt' },
});
const STAFF = row('users', { id: id(2), email: 'staff@example.invalid', role: 'admin', is_active: true });
const CLIENT_USER = row('users', { id: id(3), email: 'client@example.invalid', role: 'client', is_active: true });
const CLIENT = row('clients', { id: id(4), user_id: id(3), email: 'client@example.invalid' });
const OLD_USER = row('users', { id: id(5), email: 'old@example.invalid', role: 'client', is_active: true });
const OLD_CLIENT = row('clients', { id: id(5), user_id: null, email: 'old@example.invalid' });
const SB_CLIENT = row('clients', { id: id(6), user_id: null, email: 'google-client@example.invalid' });
const SB_STAFF = row('users', { id: id(7), email: 'google-staff@example.invalid', role: 'finance', is_active: true });
const SB_PSYCH = row('psychologists', { id: id(8), email: 'google-therapist@example.invalid', is_active: true });

const mockDb = {
  rows: { users: [STAFF, CLIENT_USER, OLD_USER, SB_STAFF], clients: [CLIENT, OLD_CLIENT, SB_CLIENT], psychologists: [PSYCH, SB_PSYCH] },
  missing: {}, // table -> columns this "database" lacks
  selects: [], // { table, columns }
  supabaseUser: null,
};

jest.mock('../config/supabase', () => {
  const from = (table) => {
    const q = { filters: [], columns: null, mode: 'select' };
    q.select = (c = '*') => { if (q.mode === 'select') q.columns = c; return q; };
    q.eq = (col, val) => { q.filters.push([col, val]); return q; };
    q.update = () => { q.mode = 'update'; return q; };
    q.insert = () => { q.mode = 'insert'; return q; };
    const resolve = (one) => {
      if (q.mode !== 'select') return { data: null, error: null };
      mockDb.selects.push({ table, columns: q.columns });
      const lacks = mockDb.missing[table] || [];
      const wanted = q.columns === '*' ? null : q.columns.split(',').map((c) => c.trim());
      const absent = wanted && wanted.find((c) => lacks.includes(c));
      if (absent) return { data: null, error: { code: '42703', message: `column ${table}.${absent} does not exist` } };
      const hits = (mockDb.rows[table] || []).filter((r) => q.filters.every(([c, v]) => r[c] === v));
      const project = (r) => {
        const full = Object.fromEntries(Object.entries(r).filter(([c]) => !lacks.includes(c)));
        return wanted ? Object.fromEntries(wanted.map((c) => [c, full[c]])) : full;
      };
      if (one === 'single' && hits.length !== 1) return { data: null, error: { code: 'PGRST116', message: 'no rows' } };
      if (!hits.length) return { data: null, error: null };
      return { data: JSON.parse(JSON.stringify(project(hits[0]))), error: null };
    };
    q.single = () => Promise.resolve(resolve('single'));
    q.maybeSingle = () => Promise.resolve(resolve('maybe'));
    q.then = (ok, ko) => Promise.resolve(resolve('many')).then(ok, ko);
    return q;
  };
  return {
    supabaseAdmin: { from },
    auth: { getUser: async () => ({ data: { user: mockDb.supabaseUser }, error: mockDb.supabaseUser ? null : { message: 'no' } }) },
  };
});
jest.mock('../utils/tokenRevocation', () => ({
  isTokenRevoked: async () => false,
  isUserRevoked: async () => false,
  hashToken: (t) => `h:${t.length}`,
}));

let auth;
let logger;
let warnSpy;
let globalCache;

beforeEach(() => {
  jest.isolateModules(() => {
    logger = require('../utils/logger');
    auth = require('../middleware/auth');
    ({ globalCache } = require('../utils/cache'));
  });
  warnSpy = jest.spyOn(logger, 'warn').mockImplementation(() => {});
  globalCache.clear();
  mockDb.missing = {};
  mockDb.selects = [];
  mockDb.supabaseUser = null;
});
afterEach(() => warnSpy.mockRestore());

async function signIn({ userId, supabaseEmail }) {
  let token;
  if (supabaseEmail) {
    mockDb.supabaseUser = { id: 'sb-mock', email: supabaseEmail, user_metadata: {} };
    token = 'not-a-backend-jwt.mock.token';
  } else {
    token = jwt.sign({ userId }, SECRET, { algorithm: 'HS256' });
  }
  const req = { headers: { authorization: `Bearer ${token}` }, method: 'GET', url: '/x' };
  const res = { statusCode: 200, body: null, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
  let nextArgs = null;
  await auth.authenticateToken(req, res, (...a) => { nextArgs = a; });
  return { req, res, nextArgs };
}

// What select('*') gave each kind of user (the code before this story), from the full rows,
// less the password hash: since story 10.3 (requirement 5) req.user never carries it.
const noHash = ({ password_hash: _h, ...rest }) => rest;
const BEFORE = {
  therapist: { id: PSYCH.id, email: PSYCH.email, role: 'psychologist', created_at: PSYCH.created_at, updated_at: PSYCH.updated_at },
  staff: noHash({ ...STAFF }),
  client: noHash({ ...CLIENT_USER, ...CLIENT, id: CLIENT_USER.id, client_id: CLIENT.id }),
  oldClient: { ...OLD_CLIENT, id: OLD_CLIENT.id, role: 'client' },
};

const CASES = [
  ['therapist', { userId: PSYCH.id }],
  ['staff', { userId: STAFF.id }],
  ['client', { userId: CLIENT_USER.id }],
  ['oldClient', { userId: OLD_USER.id }],
];

describe('the request\'s user record is unchanged', () => {
  test.each(CASES)('%s: req.user is deep-equal to what select(\'*\') gave', async (kind, how) => {
    const { req, nextArgs } = await signIn(how);
    expect(nextArgs).toEqual([]);
    expect(req.user).toEqual(BEFORE[kind]);
  });
});

// Story 10.1, requirement 4 (AD-11): the Supabase fallback is gone. A valid Supabase token
// for a client, a staff member or a therapist (or for nobody: before, a new client row was
// created from it) answers 401, reads no account and writes nothing.
describe('a Supabase token is not a login', () => {
  test.each([
    ['a client', SB_CLIENT.email],
    ['a staff member', SB_STAFF.email],
    ['a therapist', SB_PSYCH.email],
    ['nobody yet', 'brand-new-google@example.invalid'],
  ])('%s: 401, no lookup, no client row created', async (_who, email) => {
    const inserts = [];
    const { supabaseAdmin } = require('../config/supabase');
    const realFrom = supabaseAdmin.from;
    supabaseAdmin.from = (table) => { const q = realFrom(table); const ins = q.insert; q.insert = (r) => { inserts.push({ table, r }); return ins(r); }; return q; };
    try {
      const { res, nextArgs } = await signIn({ supabaseEmail: email });
      expect(nextArgs).toBeNull();
      expect(res.statusCode).toBe(401);
      expect(mockDb.selects).toEqual([]);
      expect(inserts).toEqual([]);
    } finally {
      supabaseAdmin.from = realFrom;
    }
  });
});

describe('the lookups read only what the record uses', () => {
  test.each(CASES)('%s: no select(\'*\'), and no therapist secret is read', async (kind, how) => {
    await signIn(how);
    expect(mockDb.selects.length).toBeGreaterThan(0);
    mockDb.selects.forEach((s) => expect(s.columns).not.toBe('*'));
    mockDb.selects.filter((s) => s.table === 'psychologists').forEach((s) => {
      expect(s.columns).not.toMatch(/password_hash|google_calendar_credentials|private_note_password_hash/);
    });
  });

  test('the users lookup does not read the password hash (story 10.3)', async () => {
    await signIn({ userId: STAFF.id });
    const u = mockDb.selects.find((s) => s.table === 'users');
    expect(u.columns).not.toMatch(/password_hash/);
  });

  test('the therapist lookup reads id, email, is_active, created_at, updated_at only', async () => {
    await signIn({ userId: PSYCH.id });
    const p = mockDb.selects.find((s) => s.table === 'psychologists');
    expect(p.columns.split(',').map((c) => c.trim()).sort()).toEqual(['created_at', 'email', 'id', 'is_active', 'updated_at']);
  });
});

describe('a missing column falls back to select(\'*\')', () => {
  test('the request still signs in with the same record; one warning per process', async () => {
    mockDb.missing.clients = ['reminder_email'];
    const expected = { ...BEFORE.client };
    delete expected.reminder_email; // that database's row has no such column

    const first = await signIn({ userId: CLIENT_USER.id });
    expect(first.nextArgs).toEqual([]);
    expect(first.req.user).toEqual(expected);
    expect(mockDb.selects.filter((s) => s.table === 'clients').map((s) => s.columns === '*')).toEqual([false, true]);

    globalCache.clear();
    mockDb.selects = [];
    const second = await signIn({ userId: CLIENT_USER.id });
    expect(second.req.user).toEqual(expected);
    // The table now reads '*' straight away; no second warning.
    expect(mockDb.selects.filter((s) => s.table === 'clients').map((s) => s.columns)).toEqual(['*']);
    const warnings = warnSpy.mock.calls.filter(([o]) => o && o.event === 'auth.lookup-fallback');
    expect(warnings).toHaveLength(1);
    expect(warnings[0][0].table).toBe('clients');
  });

  test('a missing therapist column falls back too, and the therapist still signs in', async () => {
    mockDb.missing.psychologists = ['is_active'];
    const { req, nextArgs } = await signIn({ userId: PSYCH.id });
    expect(nextArgs).toEqual([]);
    expect(req.user).toEqual(BEFORE.therapist);
  });
});
