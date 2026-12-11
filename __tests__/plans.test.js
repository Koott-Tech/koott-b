/**
 * Story 8.1, requirements 2–4 and 7 (koott-b; R8; AD-5, AD-8, AD-10, AD-15, AD-20):
 *
 *   - services/planService decides `buyable`: an on-sale package with a price above 0, a
 *     session count and a validity; each status and each missing value is covered.
 *   - GET /api/plans (no login): the on-sale plans in order with display fields and
 *     `buyable`; no draft or retired plan, no staff field.
 *   - /api/admin/plans: admin and superadmin only (every other role 403, no login 401);
 *     add, edit, retire and restore; invalid input 400 with nothing changed; one audit entry
 *     per write (PLAN_*, money) naming the plan, old and new price, and who; each write clears
 *     koott-f's `plans` tag, and a dead webhook never fails it. No delete route.
 *
 * The real server.js app on the in-memory fake Supabase; audit entries land in its
 * audit_logs; koott-f's webhook is a mocked fetch. Mock data, no network.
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
const planService = require('../services/planService');

const id = (n) => `0e2e0800-0000-4000-8000-${String(n).padStart(12, '0')}`;
const P = {
  superadmin: id(1), admin: id(2), operations: id(3), hr: id(4), marketing: id(5), finance: id(6),
  staff: id(7), client: id(8), therapist: id(9),
};
const ROLE_OF = { therapist: 'psychologist' };
const PLAN = { a: id(101), b: id(102), draft: id(103), retired: id(104), single: id(105) };

const row = (over) => ({
  unit: '', note: '', features: [], highlight: false, session_count: null, validity_days: null,
  therapist_types: [], created_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-01T00:00:00Z', updated_by: null, ...over,
});
function seed() {
  fake.reset({
    users: [
      ...['superadmin', 'admin', 'operations', 'hr', 'marketing', 'finance', 'staff'].map((r) => ({ id: P[r], email: `${r}-plans@e2e.test`, role: r, is_active: true, name: `Test ${r}` })),
      { id: P.client, email: 'client-plans@e2e.test', role: 'client', is_active: true, name: 'Client' },
    ],
    clients: [{ id: id(50), user_id: P.client, first_name: 'Client', last_name: 'One' }],
    psychologists: [{ id: P.therapist, first_name: 'Test', last_name: 'Therapist', email: 't-plans@e2e.test', is_active: true }],
    tag_options: [
      { kind: 'type', value: 'senior-psychologist', label: 'Senior Psychologist', is_active: true },
      { kind: 'type', value: 'clinical-psychologist', label: 'Clinical Psychologist', is_active: true },
      { kind: 'language', value: 'malayalam', label: 'Malayalam', is_active: true },
    ],
    plans: [
      row({ id: PLAN.b, slug: 'wellbeing-plus', name: 'Wellbeing +', kind: 'package', price: 9999, note: 'Valid for 90 days', features: ['Valid for 90 days'], validity_days: 90, status: 'on_sale', sort_order: 60, updated_by: P.admin }),
      row({ id: PLAN.single, slug: 'single-session', name: 'Single Session', kind: 'per_session', price: 749, unit: 'per session', status: 'on_sale', sort_order: 10 }),
      row({ id: PLAN.a, slug: 'ready-pack', name: 'Ready Pack', kind: 'package', price: '4999.00', session_count: 4, validity_days: 45, highlight: true, therapist_types: ['senior-psychologist'], status: 'on_sale', sort_order: 30, updated_by: P.admin }),
      row({ id: PLAN.draft, slug: 'draft-pack', name: 'Draft Pack', kind: 'package', price: 100, session_count: 1, validity_days: 10, status: 'draft', sort_order: 70 }),
      row({ id: PLAN.retired, slug: 'old-pack', name: 'Old Pack', kind: 'package', price: 100, session_count: 1, validity_days: 10, status: 'retired', sort_order: 80 }),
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
  if (!tokens[who]) tokens[who] = jwt.sign({ userId: P[who], role: ROLE_OF[who] || who, iat_ms: Date.now(), jti: `${who}-plans` }, process.env.JWT_SECRET, { algorithm: 'HS256', expiresIn: '1h' });
  return tokens[who];
};
let ip = 0;
function call(method, path, who, body) {
  let r = request(srv)[method](path).set('X-Forwarded-For', `198.51.100.${(ip += 1) % 250}`).set('Origin', 'http://localhost:3000');
  if (who) r = r.set('Authorization', `Bearer ${tokenOf(who)}`);
  return body !== undefined ? r.send(body) : r;
}
const settle = () => new Promise((r) => setTimeout(r, 30));
const sentTags = () => hookFetch.mock.calls.map(([url, init]) => {
  expect(url).toBe(HOOK);
  expect(init.headers['x-revalidate-secret']).toBe(SECRET);
  return JSON.parse(init.body).tags;
});
const audits = () => fake.rows('audit_logs');
const planRow = (pid) => fake.rows('plans').find((p) => p.id === pid);

// ── planService: buyable is the server's word ───────────────────────────────────────────
describe('planService.isBuyable / missingForSale', () => {
  const full = { kind: 'package', status: 'on_sale', price: 4999, session_count: 4, validity_days: 45 };

  test('an on-sale package with a price above 0, sessions and validity is buyable', () => {
    expect(planService.isBuyable(full)).toBe(true);
    expect(planService.isBuyable({ ...full, price: '4999.00' })).toBe(true); // numeric as Postgres may answer it
    expect(planService.missingForSale(full)).toEqual([]);
  });

  test.each([['draft'], ['retired']])('a %s plan is not buyable', (status) => {
    expect(planService.isBuyable({ ...full, status })).toBe(false);
  });

  test.each([
    ['no price', { price: null }, ['price']],
    ['price 0', { price: 0 }, ['price']],
    ['no sessions', { session_count: null }, ['sessions']],
    ['no validity', { validity_days: null }, ['validity']],
    ['nothing filled', { price: null, session_count: null, validity_days: null }, ['price', 'sessions', 'validity']],
  ])('%s: not buyable, and says what is missing', (_label, over, missing) => {
    expect(planService.isBuyable({ ...full, ...over })).toBe(false);
    expect(planService.missingForSale({ ...full, ...over })).toEqual(missing);
  });

  test('a per-session plan is never buyable as a plan (it is paid through booking), nothing missing', () => {
    const single = { kind: 'per_session', status: 'on_sale', price: 749, session_count: 1, validity_days: 1 };
    expect(planService.isBuyable(single)).toBe(false);
    expect(planService.missingForSale(single)).toEqual([]);
  });

  test('nothing is buyable from no plan', () => {
    expect(planService.isBuyable(null)).toBe(false);
    expect(planService.isBuyable(undefined)).toBe(false);
  });
});

// ── GET /api/plans ───────────────────────────────────────────────────────────────────────
describe('GET /api/plans (public)', () => {
  test('no login: the on-sale plans in order, display fields and buyable only', async () => {
    const res = await call('get', '/api/plans');
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.ready).toBe(true);
    expect(res.body.data.plans).toEqual([
      { slug: 'single-session', name: 'Single Session', kind: 'per_session', price: 749, unit: 'per session', note: '', features: [], highlight: false, session_count: null, validity_days: null, buyable: false },
      { slug: 'ready-pack', name: 'Ready Pack', kind: 'package', price: 4999, unit: '', note: '', features: [], highlight: true, session_count: 4, validity_days: 45, buyable: true },
      { slug: 'wellbeing-plus', name: 'Wellbeing +', kind: 'package', price: 9999, unit: '', note: 'Valid for 90 days', features: ['Valid for 90 days'], highlight: false, session_count: null, validity_days: 90, buyable: false },
    ]);
    const text = JSON.stringify(res.body);
    ['draft-pack', 'old-pack', 'updated_by', 'therapist_types', '"status"', '"id"', P.admin, PLAN.a].forEach((s) => expect(text).not.toContain(s));
  });

  test('a retired plan disappears from it; a restored one comes back', async () => {
    expect((await call('post', `/api/admin/plans/${PLAN.a}/retire`, 'admin')).status).toBe(200);
    let res = await call('get', '/api/plans');
    expect(res.body.data.plans.map((p) => p.slug)).toEqual(['single-session', 'wellbeing-plus']);
    expect((await call('put', `/api/admin/plans/${PLAN.a}`, 'admin', { status: 'on_sale' })).status).toBe(200);
    res = await call('get', '/api/plans');
    expect(res.body.data.plans.map((p) => p.slug)).toEqual(['single-session', 'ready-pack', 'wellbeing-plus']);
  });

  test('before migration 0047: an empty list, ready false (not a 500)', async () => {
    fake.failNext('plans', 'select', { code: '42P01', message: 'relation "plans" does not exist' });
    const res = await call('get', '/api/plans');
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ plans: [], ready: false });
  });

  test('a database failure answers the envelope without its text', async () => {
    fake.failNext('plans', 'select', { code: 'XX000', message: 'secret internal detail' });
    const res = await call('get', '/api/plans');
    expect(res.status).toBe(500);
    expect(res.body).toMatchObject({ success: false, code: 'INTERNAL_ERROR' });
    expect(JSON.stringify(res.body)).not.toContain('secret internal detail');
  });
});

// ── /api/admin/plans: who ───────────────────────────────────────────────────────────────
describe('/api/admin/plans: admin and superadmin only', () => {
  const CALLS = [
    ['get', '/api/admin/plans', undefined],
    ['post', '/api/admin/plans', { slug: 'x-pack', name: 'X', kind: 'package' }],
    ['put', `/api/admin/plans/${PLAN.a}`, { price: 1 }],
    ['post', `/api/admin/plans/${PLAN.a}/retire`, {}],
  ];
  const DENIED = ['marketing', 'finance', 'operations', 'hr', 'staff', 'therapist', 'client'];

  test.each(DENIED)('%s gets 403 on every plans call and changes nothing', async (who) => {
    for (const [method, path, body] of CALLS) {
      const res = await call(method, path, who, body);
      expect([method, path, res.status]).toEqual([method, path, 403]);
    }
    await settle();
    expect(planRow(PLAN.a)).toMatchObject({ price: '4999.00', status: 'on_sale' });
    expect(fake.rows('plans')).toHaveLength(5);
    expect(audits()).toEqual([]);
    expect(hookFetch).not.toHaveBeenCalled();
  });

  test('no login: 401', async () => {
    for (const [method, path, body] of CALLS) expect((await call(method, path, null, body)).status).toBe(401);
  });

  test.each(['admin', 'superadmin'])('%s lists every plan, every status, in order, with buyable and missing', async (who) => {
    const res = await call('get', '/api/admin/plans', who);
    expect(res.status).toBe(200);
    const plans = res.body.data.plans;
    expect(plans.map((p) => [p.slug, p.status, p.buyable, p.missing])).toEqual([
      ['single-session', 'on_sale', false, []],
      ['ready-pack', 'on_sale', true, []],
      ['wellbeing-plus', 'on_sale', false, ['sessions']],
      ['draft-pack', 'draft', false, []],
      ['old-pack', 'retired', false, []],
    ]);
    expect(Object.keys(plans[1]).sort()).toEqual([
      'buyable', 'created_at', 'features', 'highlight', 'id', 'kind', 'missing', 'name', 'note', 'price', 'session_count',
      'slug', 'sort_order', 'status', 'therapist_types', 'unit', 'updated_at', 'updated_by', 'validity_days',
    ]);
    expect(plans[1]).toMatchObject({ id: PLAN.a, price: 4999, therapist_types: ['senior-psychologist'], updated_by: P.admin });
  });

  test('there is no delete route', async () => {
    const res = await call('delete', `/api/admin/plans/${PLAN.a}`, 'admin');
    expect(res.status).toBe(404);
    expect(planRow(PLAN.a)).toBeDefined();
  });
});

// ── /api/admin/plans: add, edit, retire ─────────────────────────────────────────────────
describe('/api/admin/plans: writes, audit and the plans tag', () => {
  test('add: 201, a draft at the end, one PLAN_CREATED entry, `plans` cleared', async () => {
    const res = await call('post', '/api/admin/plans', 'admin', {
      slug: 'family-pack', name: 'Family Pack', kind: 'package', price: 12000, session_count: 6, validity_days: 120,
      features: ['  Six sessions ', '', 'For the family'], therapist_types: ['clinical-psychologist'], id: 'ignored', updated_by: 'ignored',
    });
    expect(res.status).toBe(201);
    const plan = res.body.data.plan;
    expect(plan).toMatchObject({
      slug: 'family-pack', name: 'Family Pack', kind: 'package', price: 12000, unit: '', note: '', features: ['Six sessions', 'For the family'],
      highlight: false, session_count: 6, validity_days: 120, therapist_types: ['clinical-psychologist'], status: 'draft', sort_order: 90,
      updated_by: P.admin, buyable: false, missing: [],
    });
    expect(plan.id).not.toBe('ignored');
    const [entry] = audits();
    expect(audits()).toHaveLength(1);
    expect(entry).toMatchObject({ action: 'PLAN_CREATED', resource: 'plan', resource_id: plan.id, user_id: P.admin, user_role: 'admin' });
    expect(entry.details).toMatchObject({ plan_id: plan.id, slug: 'family-pack', name: 'Family Pack', changes: { price: { from: null, to: 12000 }, status: { from: null, to: 'draft' } } });
    await settle();
    expect(sentTags()).toEqual([['plans']]);
  });

  test('change the price: one PLAN_UPDATED entry with the old and new price and who; the public list shows it', async () => {
    const res = await call('put', `/api/admin/plans/${PLAN.a}`, 'superadmin', { price: 5499, name: 'Ready Pack', session_count: '4' });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ changed: true, plan: { price: 5499, updated_by: P.superadmin } });
    expect(audits()).toHaveLength(1);
    expect(audits()[0]).toMatchObject({ action: 'PLAN_UPDATED', resource: 'plan', resource_id: PLAN.a, user_id: P.superadmin });
    expect(audits()[0].details.changes).toEqual({ price: { from: 4999, to: 5499 } }); // unchanged fields are not listed
    await settle();
    expect(sentTags()).toEqual([['plans']]);
    const pub = await call('get', '/api/plans');
    expect(pub.body.data.plans.find((p) => p.slug === 'ready-pack').price).toBe(5499);
  });

  test('an edit that changes nothing writes no audit entry', async () => {
    const res = await call('put', `/api/admin/plans/${PLAN.a}`, 'admin', { price: 4999, slug: 'ready-pack' });
    expect(res.status).toBe(200);
    expect(res.body.data.changed).toBe(false);
    expect(audits()).toEqual([]);
  });

  test('retire: status retired, kept (not deleted), one PLAN_RETIRED entry; a second retire changes nothing', async () => {
    const res = await call('post', `/api/admin/plans/${PLAN.a}/retire`, 'admin', {});
    expect(res.status).toBe(200);
    expect(res.body.data.plan.status).toBe('retired');
    expect(planRow(PLAN.a)).toMatchObject({ status: 'retired', slug: 'ready-pack', price: '4999.00' });
    expect(audits().map((a) => [a.action, a.details.changes])).toEqual([['PLAN_RETIRED', { status: { from: 'on_sale', to: 'retired' } }]]);
    const again = await call('post', `/api/admin/plans/${PLAN.a}/retire`, 'admin', {});
    expect(again.status).toBe(200);
    expect(again.body.data.changed).toBe(false);
    expect(audits()).toHaveLength(1);
  });

  test('restore a retired plan to draft or on sale (PLAN_UPDATED); retiring through an edit is PLAN_RETIRED', async () => {
    expect((await call('put', `/api/admin/plans/${PLAN.retired}`, 'admin', { status: 'draft' })).body.data.plan.status).toBe('draft');
    expect((await call('put', `/api/admin/plans/${PLAN.retired}`, 'admin', { status: 'on_sale' })).body.data.plan.status).toBe('on_sale');
    expect((await call('put', `/api/admin/plans/${PLAN.draft}`, 'admin', { status: 'retired' })).status).toBe(200);
    expect(audits().map((a) => [a.action, a.resource_id, a.details.changes.status])).toEqual([
      ['PLAN_UPDATED', PLAN.retired, { from: 'retired', to: 'draft' }],
      ['PLAN_UPDATED', PLAN.retired, { from: 'draft', to: 'on_sale' }],
      ['PLAN_RETIRED', PLAN.draft, { from: 'draft', to: 'retired' }],
    ]);
  });

  test('an unknown plan: 404; a dead webhook never fails the write', async () => {
    expect((await call('put', `/api/admin/plans/${id(999)}`, 'admin', { price: 1 })).status).toBe(404);
    expect((await call('post', '/api/admin/plans/not-a-uuid/retire', 'admin', {})).status).toBe(404);
    await settle();
    expect(hookFetch).not.toHaveBeenCalled();
    hookFetch.mockRejectedValue(new Error('connect ECONNREFUSED'));
    const res = await call('put', `/api/admin/plans/${PLAN.a}`, 'admin', { price: 5000 });
    expect(res.status).toBe(200);
    await settle();
    expect(hookFetch).toHaveBeenCalledTimes(1);
    expect(planRow(PLAN.a).price).toBe(5000);
  });
});

// ── Validation ───────────────────────────────────────────────────────────────────────────
describe('/api/admin/plans: invalid input answers 400 and changes nothing', () => {
  const good = { slug: 'new-pack', name: 'New Pack', kind: 'package' };
  test.each([
    ['a missing name', { ...good, name: '  ' }, 'name', 'INVALID_PLAN'],
    ['a missing slug', { ...good, slug: undefined }, 'slug', 'INVALID_PLAN'],
    ['a slug with capitals or spaces', { ...good, slug: 'New Pack' }, 'slug', 'INVALID_PLAN'],
    ['a duplicate slug', { ...good, slug: 'ready-pack' }, 'slug', 'PLAN_SLUG_TAKEN'],
    ['a duplicate slug of a retired plan', { ...good, slug: 'old-pack' }, 'slug', 'PLAN_SLUG_TAKEN'],
    ['a price below 0', { ...good, price: -1 }, 'price', 'INVALID_PLAN'],
    ['a price that is not a number', { ...good, price: 'free' }, 'price', 'INVALID_PLAN'],
    ['sessions below 1', { ...good, session_count: 0 }, 'session_count', 'INVALID_PLAN'],
    ['sessions not whole', { ...good, session_count: 2.5 }, 'session_count', 'INVALID_PLAN'],
    ['validity below 1', { ...good, validity_days: 0 }, 'validity_days', 'INVALID_PLAN'],
    ['an unknown kind', { ...good, kind: 'bundle' }, 'kind', 'INVALID_PLAN'],
    ['a missing kind', { ...good, kind: undefined }, 'kind', 'INVALID_PLAN'],
    ['an unknown status', { ...good, status: 'gone' }, 'status', 'INVALID_PLAN'],
    ['an unknown therapist type', { ...good, therapist_types: ['junior-psychologist'] }, 'therapist_types', 'INVALID_PLAN'],
    ['a tag of another kind as a therapist type', { ...good, therapist_types: ['malayalam'] }, 'therapist_types', 'INVALID_PLAN'],
    ['features that are not a list of lines', { ...good, features: 'one line' }, 'features', 'INVALID_PLAN'],
  ])('add with %s', async (_label, body, field, code) => {
    const res = await call('post', '/api/admin/plans', 'admin', body);
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ success: false, code, field });
    expect(typeof res.body.message).toBe('string');
    expect(fake.rows('plans')).toHaveLength(5);
    expect(audits()).toEqual([]);
    await settle();
    expect(hookFetch).not.toHaveBeenCalled();
  });

  test.each([
    ['an empty name', { name: '' }, 'name'],
    ['another plan\'s slug', { slug: 'wellbeing-plus' }, 'slug'],
    ['a price below 0', { price: -5 }, 'price'],
    ['validity below 1', { validity_days: -3 }, 'validity_days'],
    ['an unknown status', { status: 'paused' }, 'status'],
    ['an unknown therapist type', { therapist_types: ['senior-psychologist', 'wizard'] }, 'therapist_types'],
  ])('edit with %s', async (_label, body, field) => {
    const before = JSON.stringify(fake.rows('plans'));
    const res = await call('put', `/api/admin/plans/${PLAN.a}`, 'admin', body);
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ success: false, field });
    expect(JSON.stringify(fake.rows('plans'))).toBe(before);
    expect(audits()).toEqual([]);
  });
});
