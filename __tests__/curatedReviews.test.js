/**
 * Story 3.13, requirement 6 and 8 (koott-b; R3; H3): curated reviews, initials only.
 *
 *   - GET /api/public/reviews (no login): { success, data: { reviews: [{ id, quote, initials,
 *     rating, concern, sessions, reviewedOn }] } }: active rows only, by sort_order, at most 20,
 *     cached like the other public reads (a staff write clears it); no staff field, no name.
 *     Before migration 0048 (no table): an empty list.
 *   - /api/admin/reviews GET / POST / PUT /:id / DELETE /:id: admin, superadmin and marketing only
 *     (every other role 403, signed out 401); each write one audit entry (REVIEW_*, from
 *     utils/auditActions) naming the review and each change, and who; initials that are not one
 *     or two capital letters each with an optional full stop → 400 with nothing changed; each
 *     write clears koott-f's `pages` tag. No answer carries a private-note key.
 *
 * The real server.js app on the in-memory fake Supabase; koott-f's webhook is a mocked fetch.
 * Mock data, no network.
 */
jest.mock('dotenv', () => ({ config: () => ({ parsed: {} }) }));
jest.setTimeout(30000);
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
jest.mock('../utils/securityNotifications', () => require('./support/fakeSupabase.cjs').stubModule());

const request = require('supertest');
const jwt = require('jsonwebtoken');
const fake = require('./support/fakeSupabase.cjs');
const { loadServer, listen, close } = require('./support/serverApp.cjs');

const HOOK = 'http://koott-f.test/api/revalidate';
const SECRET = 'test-revalidate-secret';
const realFetch = global.fetch;
const hookFetch = jest.fn();
global.fetch = (url, init) => (String(url) === HOOK ? hookFetch(url, init) : realFetch(url, init));

const app = loadServer(require, { FRONTEND_REVALIDATE_URL: HOOK, FRONTEND_REVALIDATE_SECRET: SECRET });
let srv;
beforeAll(async () => {
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
  srv = await listen(app);
});
afterAll(() => { global.fetch = realFetch; jest.restoreAllMocks(); return close(srv); });

const { globalCache } = require('../utils/cache');
const { A, isKnown } = require('../utils/auditActions');

const id = (n) => `03130600-0000-4000-8000-${String(n).padStart(12, '0')}`;
const P = {
  superadmin: id(1), admin: id(2), operations: id(3), hr: id(4), marketing: id(5), finance: id(6),
  staff: id(7), client: id(8), therapist: id(9),
};
const ROLE_OF = { therapist: 'psychologist' };
const R = { a: id(101), b: id(102), hidden: id(103) };

const review = (over) => ({
  concern: null, sessions: null, reviewed_on: null, is_active: true, created_at: '2026-12-01T00:00:00Z',
  updated_at: '2026-12-01T00:00:00Z', updated_by: null, ...over,
});
function seed(extra = []) {
  fake.reset({
    users: [
      ...['superadmin', 'admin', 'operations', 'hr', 'marketing', 'finance', 'staff'].map((r) => ({ id: P[r], email: `${r}-reviews@e2e.test`, role: r, is_active: true, name: `Test ${r}` })),
      { id: P.client, email: 'client-reviews@e2e.test', role: 'client', is_active: true, name: 'Client' },
    ],
    clients: [{ id: id(50), user_id: P.client, first_name: 'Client', last_name: 'One' }],
    psychologists: [{ id: P.therapist, first_name: 'Test', last_name: 'Therapist', email: 't-reviews@e2e.test', is_active: true }],
    curated_reviews: [
      review({ id: R.b, quote: 'Booked at night and talked the same evening. Simple and private.', initials: 'R.', rating: 5, sort_order: 20 }),
      review({ id: R.hidden, quote: 'Hidden one.', initials: 'H.', rating: 4, sort_order: 5, is_active: false }),
      review({ id: R.a, quote: 'Saying it in Malayalam made all the difference.', initials: 'A. K.', rating: 5, sort_order: 10, concern: 'anxiety', sessions: 6, reviewed_on: '2026-11-30' }),
      ...extra,
    ],
    audit_logs: [],
  });
}

beforeEach(() => {
  process.env.FRONTEND_REVALIDATE_URL = HOOK;
  process.env.FRONTEND_REVALIDATE_SECRET = SECRET;
  hookFetch.mockReset();
  hookFetch.mockResolvedValue({ ok: true, status: 200 });
  globalCache.clear();
  seed();
});

const tokens = {};
const tokenOf = (who) => {
  if (!tokens[who]) tokens[who] = jwt.sign({ userId: P[who], role: ROLE_OF[who] || who, iat_ms: Date.now(), jti: `${who}-reviews` }, process.env.JWT_SECRET, { algorithm: 'HS256', expiresIn: '1h' });
  return tokens[who];
};
let ip = 0;
function call(method, path, who, body) {
  let r = request(srv)[method](path).set('X-Forwarded-For', `198.51.100.${(ip += 1) % 250}`).set('Origin', 'http://localhost:3000');
  if (who) r = r.set('Authorization', `Bearer ${tokenOf(who)}`);
  return body !== undefined ? r.send(body) : r;
}
const settle = () => new Promise((r) => setTimeout(r, 30));
const sentTags = () => hookFetch.mock.calls.map(([, init]) => JSON.parse(init.body).tags);
const audits = () => fake.rows('audit_logs');
const row = (rid) => fake.rows('curated_reviews').find((r) => r.id === rid);
const NOTE_KEYS = /"(summary_notes|private_notes|session_notes)"/;

describe('GET /api/public/reviews', () => {
  test('active reviews by sort_order, in the exact public shape', async () => {
    const res = await call('get', '/api/public/reviews');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      success: true,
      data: {
        reviews: [
          { id: R.a, quote: 'Saying it in Malayalam made all the difference.', initials: 'A. K.', rating: 5, concern: 'anxiety', sessions: 6, reviewedOn: '2026-11-30' },
          { id: R.b, quote: 'Booked at night and talked the same evening. Simple and private.', initials: 'R.', rating: 5, concern: null, sessions: null, reviewedOn: null },
        ],
      },
    });
  });

  test('at most 20', async () => {
    seed(Array.from({ length: 25 }, (_, i) => review({ id: id(200 + i), quote: `Q${i}`, initials: 'Z.', rating: 4, sort_order: 100 + i })));
    const res = await call('get', '/api/public/reviews');
    expect(res.body.data.reviews).toHaveLength(20);
  });

  test('cached like the other public reads; a staff write clears it', async () => {
    const first = await call('get', '/api/public/reviews');
    expect(first.headers['x-cache']).toBe('MISS');
    const again = await call('get', '/api/public/reviews');
    expect(again.headers['x-cache']).toBe('HIT');
    await call('put', `/api/admin/reviews/${R.b}`, 'marketing', { quote: 'Changed.' });
    await settle();
    const after = await call('get', '/api/public/reviews');
    expect(after.headers['x-cache']).toBe('MISS');
    expect(after.body.data.reviews[1].quote).toBe('Changed.');
  });

  test('before migration 0048 (no table): an empty list', async () => {
    fake.failNext('curated_reviews', 'select', { code: 'PGRST205', message: 'Could not find the table' });
    const res = await call('get', '/api/public/reviews');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, data: { reviews: [] } });
  });

  test('a failed read is a 500 in the envelope, not the database text', async () => {
    fake.failNext('curated_reviews', 'select', { code: 'XX000', message: 'relation secret_table broke' });
    const res = await call('get', '/api/public/reviews');
    expect(res.status).toBe(500);
    expect(JSON.stringify(res.body)).not.toMatch(/secret_table/);
  });
});

describe('/api/admin/reviews: roles', () => {
  test.each([['admin'], ['superadmin'], ['marketing']])('%s lists every review, hidden ones too', async (who) => {
    const res = await call('get', '/api/admin/reviews', who);
    expect(res.status).toBe(200);
    expect(res.body.data.reviews.map((r) => r.id)).toEqual([R.hidden, R.a, R.b]);
    expect(res.body.data.reviews[0]).toEqual({
      id: R.hidden, quote: 'Hidden one.', initials: 'H.', rating: 4, concern: null, sessions: null, reviewedOn: null,
      sortOrder: 5, isActive: false, createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z',
    });
    expect(JSON.stringify(res.body)).not.toMatch(NOTE_KEYS);
  });

  test.each([['operations'], ['hr'], ['finance'], ['staff'], ['client'], ['therapist']])('%s gets 403 on every route, nothing changed', async (who) => {
    const before = fake.rows('curated_reviews');
    expect((await call('get', '/api/admin/reviews', who)).status).toBe(403);
    expect((await call('post', '/api/admin/reviews', who, { quote: 'x', initials: 'A.', rating: 5 })).status).toBe(403);
    expect((await call('put', `/api/admin/reviews/${R.a}`, who, { quote: 'x' })).status).toBe(403);
    expect((await call('delete', `/api/admin/reviews/${R.a}`, who)).status).toBe(403);
    expect(fake.rows('curated_reviews')).toEqual(before);
    expect(audits()).toEqual([]);
  });

  test('signed out: 401', async () => {
    expect((await call('get', '/api/admin/reviews')).status).toBe(401);
    expect((await call('post', '/api/admin/reviews', null, { quote: 'x', initials: 'A.', rating: 5 })).status).toBe(401);
  });
});

describe('/api/admin/reviews: writes', () => {
  test('add: 201, stored with who saved it, one REVIEW_CREATED entry, the pages tag cleared', async () => {
    const res = await call('post', '/api/admin/reviews', 'marketing', { quote: '  Kind and clear.  ', initials: 'M.', rating: 4, concern: 'stress', sessions: '3', reviewedOn: '2026-12-10', sortOrder: 30 });
    expect(res.status).toBe(201);
    const made = res.body.data.review;
    expect(made).toMatchObject({ quote: 'Kind and clear.', initials: 'M.', rating: 4, concern: 'stress', sessions: 3, reviewedOn: '2026-12-10', sortOrder: 30, isActive: true });
    expect(row(made.id)).toMatchObject({ updated_by: P.marketing, is_active: true });
    const [entry] = audits();
    expect(audits()).toHaveLength(1);
    expect(entry).toMatchObject({ action: A.REVIEW_CREATED, resource: 'curated_review', resource_id: made.id, user_id: P.marketing });
    expect(isKnown(entry.action)).toBe(true);
    await settle();
    expect(sentTags()).toEqual([['pages']]);
  });

  test('a new review needs quote, initials and rating', async () => {
    for (const body of [{ initials: 'A.', rating: 5 }, { quote: 'x', rating: 5 }, { quote: 'x', initials: 'A.' }]) {
      // eslint-disable-next-line no-await-in-loop
      const res = await call('post', '/api/admin/reviews', 'admin', body);
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('INVALID_REVIEW');
    }
    expect(fake.rows('curated_reviews')).toHaveLength(3);
    expect(audits()).toEqual([]);
  });

  test.each([['A'], ['A.'], ['AK'], ['A.K.'], ['A. K.'], ['A K']])('initials %p are taken', async (initials) => {
    const res = await call('post', '/api/admin/reviews', 'admin', { quote: 'Fine.', initials, rating: 5 });
    expect(res.status).toBe(201);
  });

  test.each([['Anjali'], ['a.'], ['A. K. M.'], ['ABC'], ['A..'], [''], ['  '], ['A-K'], ['Ä.'], [5]])('initials %p are refused with 400, nothing changed', async (initials) => {
    const before = fake.rows('curated_reviews');
    const created = await call('post', '/api/admin/reviews', 'admin', { quote: 'x', initials, rating: 5 });
    expect(created.status).toBe(400);
    expect(created.body).toMatchObject({ success: false, code: 'INVALID_REVIEW', field: 'initials' });
    const edited = await call('put', `/api/admin/reviews/${R.a}`, 'admin', { initials });
    expect(edited.status).toBe(400);
    expect(fake.rows('curated_reviews')).toEqual(before);
    expect(audits()).toEqual([]);
  });

  test.each([
    ['rating 0', { rating: 0 }, 'rating'],
    ['rating 6', { rating: 6 }, 'rating'],
    ['rating 4.5', { rating: 4.5 }, 'rating'],
    ['a date that is not one', { reviewedOn: '2026-02-30' }, 'reviewedOn'],
    ['sessions 0', { sessions: 0 }, 'sessions'],
    ['a long concern', { concern: 'x'.repeat(121) }, 'concern'],
    ['a long quote', { quote: 'x'.repeat(1001) }, 'quote'],
    ['an empty quote', { quote: '   ' }, 'quote'],
    ['isActive as text', { isActive: 'no' }, 'isActive'],
  ])('an edit with %s is refused with 400, nothing changed', async (_label, body, field) => {
    const before = fake.rows('curated_reviews');
    const res = await call('put', `/api/admin/reviews/${R.a}`, 'admin', body);
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ code: 'INVALID_REVIEW', field });
    expect(fake.rows('curated_reviews')).toEqual(before);
  });

  test('edit: only the fields sent change; one REVIEW_UPDATED entry with old and new values', async () => {
    const res = await call('put', `/api/admin/reviews/${R.a}`, 'admin', { rating: 4, isActive: false, concern: '' });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ changed: true, review: { id: R.a, rating: 4, isActive: false, concern: null, quote: 'Saying it in Malayalam made all the difference.' } });
    expect(row(R.a)).toMatchObject({ rating: 4, is_active: false, concern: null, updated_by: P.admin });
    expect(audits()).toHaveLength(1);
    expect(audits()[0]).toMatchObject({ action: A.REVIEW_UPDATED, resource_id: R.a, user_id: P.admin });
    expect(audits()[0].details).toMatchObject({
      review_id: R.a, initials: 'A. K.',
      changes: { rating: { from: 5, to: 4 }, is_active: { from: true, to: false }, concern: { from: 'anxiety', to: null } },
    });
    await settle();
    expect(sentTags()).toEqual([['pages']]);
  });

  test('an edit that changes nothing writes nothing', async () => {
    const res = await call('put', `/api/admin/reviews/${R.a}`, 'admin', { rating: 5 });
    expect(res.status).toBe(200);
    expect(res.body.data.changed).toBe(false);
    expect(audits()).toEqual([]);
  });

  test('delete: the row goes, one REVIEW_DELETED entry keeps what it said', async () => {
    const res = await call('delete', `/api/admin/reviews/${R.b}`, 'superadmin');
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ id: R.b, deleted: true });
    expect(row(R.b)).toBeUndefined();
    expect(audits()).toHaveLength(1);
    expect(audits()[0]).toMatchObject({ action: A.REVIEW_DELETED, resource_id: R.b, user_id: P.superadmin });
    expect(audits()[0].details.changes.quote).toEqual({ from: 'Booked at night and talked the same evening. Simple and private.', to: null });
    const pub = await call('get', '/api/public/reviews');
    expect(pub.body.data.reviews.map((r) => r.id)).toEqual([R.a]);
  });

  test.each([['put'], ['delete']])('%s of an unknown or malformed id: 404', async (method) => {
    expect((await call(method, `/api/admin/reviews/${id(999)}`, 'admin', method === 'put' ? { rating: 3 } : undefined)).status).toBe(404);
    expect((await call(method, '/api/admin/reviews/not-a-uuid', 'admin', method === 'put' ? { rating: 3 } : undefined)).status).toBe(404);
    expect(audits()).toEqual([]);
  });

  test('no answer carries a private-note key', async () => {
    const answers = await Promise.all([
      call('get', '/api/admin/reviews', 'admin'),
      call('post', '/api/admin/reviews', 'admin', { quote: 'x', initials: 'A.', rating: 5 }),
      call('get', '/api/public/reviews'),
    ]);
    answers.forEach((r) => expect(JSON.stringify(r.body)).not.toMatch(NOTE_KEYS));
  });
});
