/**
 * Story 8.2, criterion 5 (parallel AWS): scripts/list-missing-prices.js names every therapist and
 * package a client can choose but cannot buy. Two halves:
 *   - the same rule as checkout: each choice, on the list or not, is ordered through the real
 *     POST /api/payment/create-order (Supabase in memory, Razorpay mocked)
 *   - the command itself, started against a stand-in database API on this machine that records
 *     every request
 */
jest.setTimeout(60000);

const http = require('http');
const path = require('path');
const { spawn } = require('child_process');

jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
const mockRzp = { orders: { create: jest.fn(), cancel: jest.fn(async () => ({})) }, payments: { fetch: jest.fn(), refund: jest.fn() } };
jest.mock('razorpay', () => jest.fn(() => mockRzp));
jest.mock('../utils/sessionSlots', () => ({ ...jest.requireActual('../utils/sessionSlots'), checkSlotBookable: jest.fn(async () => ({ ok: true })) }));
const stub = () => require('./support/fakeSupabase.cjs').stubModule();
jest.mock('../utils/emailService', () => stub());
jest.mock('../utils/interaktService', () => stub());
jest.mock('../utils/meetLinkService', () => stub());
jest.mock('../utils/userInteractionLogger', () => stub());
jest.mock('../services/sessionReminderService', () => stub());
jest.mock('../services/receiptService', () => stub());
jest.mock('../analytics/analytics.service', () => stub());
jest.mock('../utils/leads', () => stub());
jest.mock('../utils/auditLogger', () => stub());

const journey = require('./support/journeyApp.cjs');

journey.setTestEnv();

const request = require('supertest');
const fake = require('./support/fakeSupabase.cjs');
const { REQUIRED_OK, ROOT } = require('./support/envTestKit.cjs');
const { missingPrices, readOnly } = require('../scripts/list-missing-prices');
const { supabaseAdmin } = require('../config/supabase');
const { IDS } = journey;

const quiet = jest.spyOn(console, 'log').mockImplementation(() => {});
const app = journey.buildApp({
  '/api/payment': require('../routes/payment'),
  '/api/clients': journey.requireWithoutBabel(path.join(__dirname, '../routes/clients.js'), require, [path.join(__dirname, '../controllers/clientController.js')]),
});
quiet.mockRestore();

const DATE = journey.istDate(6);
const uuid = (n) => `0e2e0082-0000-4000-8000-${String(n).padStart(12, '0')}`;
const person = (n, first_name, more = {}) => ({ id: uuid(n), first_name, last_name: 'Test', email: `t${n}@private.example`, phone: '+919999900000', designation: 'Psychologist', is_active: true, individual_session_price: null, ...more });
const pack = (n, owner, package_type, price, more = {}) => ({ id: uuid(n), psychologist_id: uuid(owner), name: package_type, package_type, session_count: 1, price, is_active: true, ...more });
const plan = (n, slug, more = {}) => ({ id: uuid(n), slug, name: slug, kind: 'package', status: 'on_sale', price: 4999, session_count: 3, validity_days: 45, sort_order: n, ...more });

/** Criterion 5's made-up therapists, as written. */
const CRITERION = {
  psychologists: [
    person(1, 'Priced', { individual_session_price: 1200 }),
    person(2, 'Unpriced'),
    person(3, 'Zero', { individual_session_price: 0 }),
    person(4, 'Doctor', { designation: 'Consultant Psychiatrist', psychiatrist_15min_price: null, psychiatrist_30min_price: 2999 }),
    person(5, 'Inactive', { is_active: false }),
    person(6, 'Couples', { individual_session_price: 1500 }),
  ],
  packages: [
    pack(41, 4, 'psychiatry_30', 2999),
    pack(61, 6, 'couple', null),
    pack(62, 6, 'couple_package_3', null, { is_active: false, session_count: 3 }),
  ],
};

const list = () => missingPrices(supabaseAdmin, { assessmentEmail: 'assessment@private.example' });
function seed(tables) {
  const people = journey.seedPeople();
  fake.reset({ ...people, plans: [], assessments: [], assessment_sessions: [], coupons: [], ...tables });
}
const asClient = (r) => r.set('Authorization', `Bearer ${journey.tokenFor(IDS.user, 'client')}`);
let hour = 8;
async function order(body) {
  mockRzp.orders.create.mockClear();
  hour = hour === 20 ? 8 : hour + 1;
  const res = await asClient(request(app).post('/api/payment/create-order')).send({
    amount: 1, sessionType: 'Session', clientName: 'Test Client', clientEmail: 'client@e2e.test', clientPhone: '+919999999999',
    scheduledDate: DATE, scheduledTime: `${String(hour).padStart(2, '0')}:00:00`, ...body,
  });
  return { status: res.status, code: res.body.code, charged: mockRzp.orders.create.mock.calls.length };
}
const BOUGHT = { status: 200, code: undefined, charged: 1 };
const REFUSED = { status: 400, code: 'PRICE_NOT_SET', charged: 0 };

beforeEach(() => {
  let n = 0;
  mockRzp.orders.create.mockImplementation(async (opts) => ({ id: `order_${n += 1}`, amount: opts.amount, currency: 'INR', receipt: opts.receipt, status: 'created' }));
  ['log', 'warn', 'error', 'info'].forEach((m) => jest.spyOn(console, m).mockImplementation(() => {}));
});
afterEach(async () => { await journey.settle(); jest.restoreAllMocks(); });

describe('criterion 5\'s made-up therapists', () => {
  beforeEach(() => seed(CRITERION));

  test('names the second, third and fourth therapists and the active couple package, and nothing else', async () => {
    const { missing } = await list();
    expect(missing.map((m) => [m.kind, m.therapist, m.name])).toEqual([
      ['session', 'Unpriced Test', 'one session'],
      ['session', 'Zero Test', 'one session'],
      ['psychiatry', 'Doctor Test', '15-minute consultation'],
      ['package', 'Couples Test', 'couple (couple)'],
    ]);
  });

  test('checkout refuses each of them and sells the rest', async () => {
    expect(await order({ psychologistId: uuid(2), packageId: 'individual' })).toEqual(REFUSED);
    expect(await order({ psychologistId: uuid(3), packageId: 'individual' })).toEqual(REFUSED);
    expect(await order({ psychologistId: uuid(4), packageId: 'individual-15', amount: 1699 })).toEqual({ status: 400, code: undefined, charged: 0 });
    expect(await order({ psychologistId: uuid(6), packageId: uuid(61) })).toEqual(REFUSED);

    expect(await order({ psychologistId: uuid(1), packageId: 'individual', amount: 1200 })).toEqual(BOUGHT);
    expect(await order({ psychologistId: uuid(4), packageId: uuid(41), amount: 2999 })).toEqual(BOUGHT);
    expect(await order({ psychologistId: uuid(6), packageId: 'individual', amount: 1500 })).toEqual(BOUGHT);
    expect((await order({ psychologistId: uuid(5), packageId: 'individual' })).code).toBe('THERAPIST_NOT_BOOKABLE'); // not a client's choice
  });
});

describe('the same rule: on the list exactly when checkout refuses', () => {
  const PRICES = [null, 0, '0.00', -500, 'abc', '', 0.5, 1200, '1200.00'];

  test.each(PRICES.map((p) => [JSON.stringify(p), p]))('a stored price of %s, for every way to buy', async (_, price) => {
    seed({
      psychologists: [
        person(1, 'Session', { individual_session_price: price }),
        person(2, 'Packs', { individual_session_price: 900 }),
        person(3, 'Doctor', { designation: 'Psychiatrist' }),
      ],
      packages: [
        pack(21, 2, 'individual', price), pack(22, 2, 'package_3', price, { session_count: 3 }), pack(23, 2, 'couple', price), pack(24, 2, 'couple_package_3', price, { session_count: 3 }),
        pack(31, 3, 'psychiatry_15', price), pack(32, 3, 'psychiatry_30', price), pack(33, 3, 'psychiatry_15_package_3', price, { session_count: 3 }),
      ],
      plans: [plan(71, 'pack-of-three', { price })],
      assessments: [{ id: uuid(81), slug: 'adhd', status: 'published', assessment_price: price }],
    });
    const { missing } = await list();
    const listed = new Set(missing.map((m) => m.id));
    const amount = Number(price) || 1;

    const orders = [
      [uuid(1), { psychologistId: uuid(1), packageId: 'individual', amount }],
      ...[21, 22, 23, 24].map((n) => [uuid(n), { psychologistId: uuid(2), packageId: uuid(n), amount }]),
      ...[31, 32, 33].map((n) => [uuid(n), { psychologistId: uuid(3), packageId: uuid(n), amount }]),
      [uuid(71), { planSlug: 'pack-of-three', amount }],
    ];
    for (const [id, body] of orders) {
      expect([body, await order(body)]).toEqual([body, listed.has(id) ? REFUSED : BOUGHT]);
    }

    // An assessment is reserved first, and ordered at the reservation's amount.
    const held = await asClient(request(app).post('/api/clients/assessments/reserve-slot'))
      .send({ psychologist_id: uuid(2), scheduled_date: DATE, scheduled_time: '07:00:00', assessment_slug: 'adhd' });
    expect(held.status).toBeLessThan(300);
    const [hold] = fake.rows('assessment_sessions');
    expect(await order({ psychologistId: uuid(2), packageId: null, assessmentSessionId: hold.id, assessmentType: 'assessment', amount: Number(hold.amount) || 1 }))
      .toEqual(listed.has(uuid(81)) ? REFUSED : BOUGHT);

    // Not vacuous: what a person would expect of this price.
    expect(listed.size).toBe(Number(price) > 0 ? 0 : (price === null || price === 0 || price === '' ? 9 : 9 + Number(listed.has(uuid(81)))));
  });

  test('plans: on sale and missing anything is listed and refused; a draft or per-session one is not a choice', async () => {
    seed({
      psychologists: [],
      plans: [
        plan(71, 'whole'), plan(72, 'no-sessions', { session_count: null }), plan(73, 'no-validity', { validity_days: null }),
        plan(74, 'draft', { status: 'draft', price: null }), plan(75, 'retired', { status: 'retired', price: null }), plan(76, 'per-session', { kind: 'per_session', price: null }),
      ],
    });
    expect((await list()).missing.map((m) => [m.kind, m.name, m.reason])).toEqual([
      ['plan', 'no-sessions (no-sessions)', 'missing: sessions'], ['plan', 'no-validity (no-validity)', 'missing: validity'],
    ]);
    expect(await order({ planSlug: 'whole', amount: 4999 })).toEqual(BOUGHT);
    expect(await order({ planSlug: 'no-sessions', amount: 4999 })).toEqual(REFUSED);
    expect(await order({ planSlug: 'no-validity', amount: 4999 })).toEqual(REFUSED);
  });

  test('an assessment with no price is sold at the default, so it is counted, not listed', async () => {
    seed({ psychologists: [], assessments: [{ id: uuid(81), slug: 'adhd', status: 'published', assessment_price: null }, { id: uuid(82), slug: 'x', status: 'draft', assessment_price: -1 }] });
    expect(await list()).toMatchObject({ missing: [], assessments_at_default_price: 1, checked: { assessments: 1 } });
  });

  test('the free-assessment account is in no listing, so it is not named', async () => {
    seed({ psychologists: [person(9, 'Assessment', { email: 'assessment@private.example' })] });
    expect((await list()).missing).toEqual([]);
  });
});

describe('the command', () => {
  let server;
  let address;
  let tables;
  let asked;
  let limit; // the most rows one answer holds, as PostgREST's max-rows
  let fail;
  beforeAll(async () => {
    server = http.createServer((req, res) => {
      const url = new URL(req.url, 'http://x');
      const table = url.pathname.replace('/rest/v1/', '');
      asked.push({ method: req.method, table, query: url.searchParams });
      const answer = (status, body) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
      if (fail && fail(table, asked)) return answer(500, { message: 'stand-in is down' });
      const q = url.searchParams;
      const cols = q.get('select').split(',').map((c) => c.trim());
      const rows = (tables[table] || [])
        .filter((r) => !q.has('email') || `eq.${r.email}` === q.get('email'))
        .filter((r) => !q.has('id') || r.id > q.get('id').replace('gt.', ''))
        .sort((a, b) => (a.id < b.id ? -1 : 1));
      return answer(200, rows.slice(0, Math.min(Number(q.get('limit')), limit)).map((r) => Object.fromEntries(cols.map((c) => [c, r[c]]))));
    });
    await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
    address = `127.0.0.1:${server.address().port}`;
  });
  afterAll(async () => { server.closeAllConnections(); await new Promise((r) => { server.close(r); }); });
  beforeEach(() => { tables = CRITERION; asked = []; limit = 1000; fail = null; });

  const run = (args = [], vars = {}) => new Promise((resolve) => {
    const child = spawn(process.execPath, ['-r', path.join(__dirname, 'support', 'noDotenv.cjs'), 'scripts/list-missing-prices.js', ...args], {
      cwd: ROOT, env: { PATH: process.env.PATH, ...REQUIRED_OK, SUPABASE_URL: `http://${address}`, ...vars },
    });
    let out = '';
    [child.stdout, child.stderr].forEach((s) => s.on('data', (c) => { out += c; }));
    child.on('close', (code) => resolve({ code, out }));
  });
  /** Neither a secret, nor anyone's contact details. */
  const clean = (out) => expect(out).not.toMatch(/url-password|fake-value|private\.example|99999/);

  test('exit 1 with the list; it says which database, and only reads what it needs', async () => {
    const r = await run();
    expect(r.code).toBe(1);
    expect(r.out).toContain(`Database read: ${address}\n`);
    expect(r.out).toContain('Can be chosen but not bought: 4');
    expect(r.out.match(/^ {2}\S.*/gm).map((l) => l.replace(/ \[.*/, '').replace(/\s+/g, ' '))).toEqual([
      ' session Unpriced Test: one session - no price', ' session Zero Test: one session - the price is 0',
      ' psychiatry Doctor Test: 15-minute consultation - no active package row, so no price', ' package Couples Test: couple (couple) - no price',
    ]);
    clean(r.out);
    expect(new Set(asked.map((a) => a.method))).toEqual(new Set(['GET']));
    expect(new Set(asked.map((a) => a.table))).toEqual(new Set(['psychologists', 'packages', 'plans', 'assessments']));
    asked.forEach((a) => expect(a.query.get('select')).not.toMatch(/email|phone|\*|password|credentials|account|updated_by/));
  });

  test('--json gives the same, and exit 0 once every price is set', async () => {
    const before = JSON.parse((await run(['--json'])).out);
    expect([before.database, before.missing.length, before.checked]).toEqual([address, 4, { therapists: 5, packages: 2, plans: 0, assessments: 0 }]);
    tables = {
      psychologists: CRITERION.psychologists.map((p) => ({ ...p, individual_session_price: p.individual_session_price || 999 })),
      packages: [...CRITERION.packages.map((p) => ({ ...p, price: 1999 })), pack(42, 4, 'psychiatry_15', 1699)],
    };
    const r = await run();
    expect([r.code, r.out]).toEqual([0, expect.stringContaining('Everything a client can choose has a price.')]);
  });

  test.each([1000, 400])('reads past 1,000 rows when the server gives %i at a time', async (most) => {
    limit = most;
    tables = { psychologists: Array.from({ length: 2300 }, (_, i) => person(i + 1, `P${i + 1}`, { individual_session_price: i === 2299 ? null : 900 })) };
    const r = JSON.parse((await run(['--json'])).out);
    expect([r.checked.therapists, r.missing.map((m) => m.therapist)]).toEqual([2300, ['P2300 Test']]);
  });

  test('a read that fails is exit 2, never a short list', async () => {
    limit = 2;
    fail = (table, all) => table === 'packages' && all.filter((a) => a.table === 'packages').length > 1;
    const r = await run();
    expect([r.code, r.out]).toEqual([2, expect.stringMatching(/^Stopped: packages could not be read/)]);
    clean(r.out);
  });

  test('no answer: exit 2, and a password in the address is not printed', async () => {
    for (const vars of [{ SUPABASE_URL: `http://user:url-password@${address}` }, { SUPABASE_URL: 'http://127.0.0.1:1' }]) {
      const r = await run([], vars);
      expect([r.code, r.out]).toEqual([2, 'Stopped: psychologists could not be read: no answer from the database\n']);
    }
  });

  test('a production project is refused unless KOOTT_ENV says production', async () => {
    const r = await run([], { NODE_ENV: 'development', SUPABASE_URL: 'https://radviiokxmrzwzwxxssd.supabase.co' });
    expect([r.code, r.out, asked]).toEqual([2, expect.stringMatching(/^Stopped: nothing was read; fix these settings: SUPABASE_URL/), []]);
  });

  test('reading is all it can do: any other request is refused before it is sent', async () => {
    const send = jest.fn(async () => 'sent');
    const guarded = readOnly(send);
    for (const [url, init] of [
      ['http://x/rest/v1/packages', { method: 'POST' }], ['http://x/rest/v1/packages?id=eq.1', { method: 'patch' }], ['http://x/rest/v1/packages', { method: 'DELETE' }],
      ['http://x/rest/v1/packages', { method: 'PUT' }], ['http://x/rest/v1/rpc/do_it', { method: 'GET' }], ['http://x/rest/v1/rpc/do_it', { method: 'POST' }],
    ]) await expect(guarded(url, init)).rejects.toThrow(/only reads/);
    expect(send).not.toHaveBeenCalled();
    await expect(guarded('http://x/rest/v1/packages', { method: 'GET' })).resolves.toBe('sent');
  });
});
