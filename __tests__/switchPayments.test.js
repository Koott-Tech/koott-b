/** Story 2.3, criterion 6: the payments of the switch's pause. The SQL is proved on Postgres by deploy/local-aws/pausePaymentsProof.js. */
const mockApi = { payments: { all: jest.fn() }, orders: { fetch: jest.fn(), create: jest.fn() } };
jest.mock('../config/razorpay', () => ({ ...jest.requireActual('../config/razorpay'), getRazorpayInstance: () => { console.log('a setting'); return mockApi; } }));

const { run, judge } = require('../scripts/switch/payments');
const { OUR_RECEIPT, generateTransactionId } = require('../config/razorpay');

const NOW = Date.parse('2027-01-10T02:00:00Z');
const ENV = { KOOTT_ENV: 'local', DATABASE_URL: 'postgresql://u:hidden-pass@127.0.0.1:1/new', OLD_DATABASE_URL: 'postgresql://u:hidden-pass@127.0.0.1:1/old' };
const RECEIPT = 'TXN_1767000000000_0123456789abcdef';
const pay = (id, more) => ({ id, order_id: `order_${id}`, status: 'captured', amount: 150000, amount_refunded: 0, currency: 'INR', created_at: NOW / 1000 - 600, email: 'private@example.invalid', contact: '+910000000009', notes: { clientName: 'Private Person' }, ...more });
const row = (more) => ({ id: 'row-1', status: 'success', amount: '1500.00', sessions: [{ id: 's1', status: 'booked' }], bought: [], assessments: [], assessment_id: '', package_sessions: null, ...more });
const says = (p, rows, more) => judge(pay('pay_1', p), { rows, order: { receipt: RECEIPT, notes: {} }, old: false, now: NOW, ...more });

/** A database that answers what it is told to, and writes down what it is asked. */
function database({ open = [], paid = [], rows = [], sessions = [], bought = [], told = [], closed = 0, clock = NOW, isNew = true } = {}) {
  const asked = [];
  const urls = [];
  class Client {
    constructor({ connectionString }) { urls.push(connectionString); }
    on() {} async connect() {} async end() {}
    async query(sql) {
      asked.push(sql.trim());
      if (/is_new/.test(sql)) return { rows: [{ is_new: isNew }] };
      if (/clock_timestamp/.test(sql)) return { rows: [{ clock }] };
      if (/as closed/.test(sql)) return { rows: [{ closed }] };
      if (/from public\.client_packages c/.test(sql)) return { rows: bought };
      if (/select t\.k/.test(sql)) return { rows: told.map((k) => ({ k })) };
      if (/as age/.test(sql)) return { rows: typeof open === 'function' ? open() : open };
      if (/as known/.test(sql)) return { rows: paid };
      if (/as paid_as/.test(sql)) return { rows };
      if (/from public\.sessions s/.test(sql)) return { rows: sessions };
      if (/to_regclass/.test(sql)) return { rows: [{ tasks: told.length > 0, refunds: false }] };
      return { rows: [] };
    }
  }
  return { Client, asked, urls };
}
async function command(argv, db = database(), more = {}) {
  const said = [];
  const waited = [];
  let at = NOW;
  const code = await run({ argv, env: ENV, Client: db.Client, settings: { RAZORPAY_USE_PRODUCTION: false, RAZORPAY_TEST_KEY_ID: 'rzp_test_hidden-key' }, out: (l) => said.push(l), now: () => at, sleep: async (ms) => { waited.push(ms); at += ms; }, ...more });
  return { code, text: said.join('\n'), waited, asked: db.asked, urls: db.urls };
}
const CHECK = ['check', '--from', '2027-01-10T06:30+05:30'];
/** One page of payments, then the empty one that is the end. */
const razorpayHas = (...items) => mockApi.payments.all.mockImplementation(async ({ skip }) => ({ items: items.slice(skip) }));
beforeEach(() => {
  jest.clearAllMocks();
  mockApi.payments.all.mockResolvedValue({ items: [] });
  mockApi.orders.fetch.mockImplementation(async (id) => ({ id, receipt: RECEIPT, notes: {} }));
});

describe('one payment', () => {
  it('knows the receipt that koott-b writes', () => {
    expect(generateTransactionId()).toMatch(OUR_RECEIPT);
    ['wix-0001', '', 'TXN_1_ab', `x${RECEIPT}`].forEach((r) => expect(r).not.toMatch(OUR_RECEIPT));
  });

  it.each([
    ['its one session', {}, [row()], 'a'],
    ['a session the client cancelled since', {}, [row({ sessions: [{ id: 's1', status: 'cancelled' }] })], 'a'],
    ['a session, and a part sent back', { amount_refunded: 50000 }, [row()], 'a'],
    ['no session', {}, [row({ sessions: [] })], 'b', /paid, and no session \(payment row row-1, success\)/],
    ['no session, closed by the old system', {}, [row({ status: 'failed', sessions: [] })], 'b', /failed/],
    ['no session, a part sent back', { amount_refunded: 50000 }, [row({ sessions: [] })], 'b', /₹500 of it was sent back/],
    ['no session, Finance knows', {}, [row({ sessions: [], told: true, refund: 'pending' })], 'b', /Finance has a task.*Refunds list \(pending\)/],
    ['two sessions', {}, [row({ sessions: [{ id: 's1' }, { id: 's2' }] })], 'c', /2 sessions: s1, s2/],
    ['another amount', { amount: 150100 }, [row()], 'c', /another amount: .*₹1,500/],
    ['another currency', { currency: 'USD' }, [row()], 'c', /another amount/],
    ['only Razorpay knows it', {}, [], 'b', /our order, and this database has no row for it/],
    ['two rows', {}, [row(), row({ id: 'row-2' })], 'e', /row-1, row-2/],
    ['authorised', { status: 'authorized' }, [row({ sessions: [] })], 'e', /not captured/],
    ['being paid now', { status: 'created' }, [row({ sessions: [] })], 'e', /still paying/],
    ['begun long ago and given up', { status: 'created', created_at: NOW / 1000 - 7200 }, [row({ sessions: [] })], 'none'],
    ['a word we do not know', { status: 'odd<script>' }, [row()], 'e', /"oddscript"/],
    ['failed', { status: 'failed' }, [row({ sessions: [] })], 'none'],
    ['all sent back, nothing booked', { status: 'refunded', amount_refunded: 150000 }, [row({ sessions: [] })], 'back'],
    ['all sent back, no row', { status: 'refunded', amount_refunded: 150000 }, [], 'back'],
    ['all sent back, and still booked', { status: 'refunded', amount_refunded: 150000 }, [row()], 'e', /s1 still stands/],
    ['a package with its purchase', {}, [row({ package_sessions: 3, bought: [{}] })], 'a'],
    ['a package of the old system, three sessions on one payment', {}, [row({ package_sessions: 3, bought: [{}], sessions: [{ id: 's1' }, { id: 's2' }, { id: 's3' }] })], 'a'],
    ['a package without its purchase', {}, [row({ package_sessions: 3 })], 'b', /the package it bought is not/],
    ['a plan that was given', {}, [row({ plan_id: 'x', sessions: [], bought: [{ payment_id: 'row-1' }] })], 'a'],
    ['a plan that was not', {}, [row({ plan_id: 'x', sessions: [], bought: [] })], 'b', /a plan was paid and not given/],
    ['an assessment that is booked', {}, [row({ assessment_id: 'as', sessions: [], assessments: [{ status: 'booked' }] })], 'a'],
    ['an assessment that is only reserved', {}, [row({ assessment_id: 'as', sessions: [], assessments: [{ status: 'reserved' }] })], 'b', /not booked/],
  ])('%s', (_name, p, rows, kind, text = null) => {
    const [got, what] = says(p, rows);
    expect(got).toBe(kind);
    if (text) expect(what).toMatch(text); else expect(what).toBeUndefined();
  });

  it.each([
    ['the row was paid by another payment', {}, [row({ paid_as: 'pay_0' })], 'c', /another payment before, pay_0/],
    ['the second payment of an order, sent back', { status: 'refunded', amount_refunded: 150000 }, [row({ paid_as: 'pay_0' })], 'back'],
    ['a plan sent back and still given', { status: 'refunded', amount_refunded: 150000 }, [row({ plan_id: 'x', sessions: [], bought: [{ payment_id: 'row-1' }] })], 'e', /the plan it bought still stands/],
    ['a plan sent back, and our row says so', { status: 'refunded', amount_refunded: 150000 }, [row({ status: 'refunded', plan_id: 'x', sessions: [], bought: [{ payment_id: 'row-1' }] })], 'back'],
    ['an assessment sent back and still booked', { status: 'refunded', amount_refunded: 150000 }, [row({ status: 'refunded', assessment_id: 'as', sessions: [], assessments: [{ id: 'as', status: 'booked' }] })], 'e', /assessment as still stands/],
    ['an assessment sent back and cancelled', { status: 'refunded', amount_refunded: 150000 }, [row({ assessment_id: 'as', sessions: [], assessments: [{ id: 'as', status: 'cancelled' }] })], 'back'],
  ])('%s', (_name, p, rows, kind, text = null) => {
    const [got, what] = says(p, rows);
    expect(got).toBe(kind);
    if (text) expect(what).toMatch(text);
  });

  it('is not ours without our receipt, whatever order number it has; without an answer nobody can tell', () => {
    expect(says({}, [], { order: { receipt: 'wix-1' } })).toEqual(['d']);
    expect(says({}, [], { order: { receipt: null } })).toEqual(['d']);
    expect(says({ order_id: null }, [], { order: null })).toEqual(['d']);
    expect(says({}, [], { order: null })[0]).toBe('e');
    expect(says({}, [row()], { order: null })).toEqual(['a']); // a row of ours is enough
  });

  it('an order paid twice, and a plan seen from the old system, are for staff', () => {
    expect(says({}, [row()], { twice: true })).toEqual(['c', expect.stringMatching(/more than once/)]);
    expect(says({}, [row({ kind: 'plan', sessions: [] })], { old: true })).toEqual(['e', expect.stringMatching(/old one cannot show/)]);
  });
});

describe('check', () => {
  it('reads every page, seen twice counts once, and exits 0 when all is well', async () => {
    const all = Array.from({ length: 230 }, (_, i) => pay(`pay_${i}`));
    // One more arrived after the first page: everything moves on by one.
    mockApi.payments.all.mockImplementation(async ({ skip, count }) => ({ items: all.slice(Math.max(0, skip - 1), Math.max(0, skip - 1) + count) }));
    const rows = all.map((p, i) => ({ id: `row-${i}`, status: 'success', amount: '1500', order_id: p.order_id, paid_as: null, session_id: null, assessment_id: '' }));
    const r = await command(CHECK, database({ rows, sessions: rows.map((x, i) => ({ id: `s${i}`, payment_id: x.id, status: 'booked' })) }));
    expect(r.text).toMatch(/230 payment\(s\) at Razorpay/);
    expect(r.text).toMatch(/a {3}230 {2}has its one booking/);
    expect(r.code).toBe(0);
    expect(mockApi.payments.all.mock.calls[0][0]).toMatchObject({ from: NOW / 1000 - 3600, to: NOW / 1000 + 600 });
    expect(mockApi.orders.fetch).not.toHaveBeenCalled();
  });

  it('a short page is not the end, and a list without an end is no list', async () => {
    const all = Array.from({ length: 70 }, (_, i) => pay(`pay_${i}`));
    mockApi.payments.all.mockImplementation(async ({ skip }) => ({ items: all.slice(skip, skip + 30) }));
    const r = await command(CHECK);
    expect(r.text).toMatch(/70 payment\(s\) at Razorpay/);
    expect(r.text).toMatch(/End of the list: 70 for staff\.$/);
    mockApi.payments.all.mockImplementation(async () => ({ items: all.slice(0, 30) }));
    const endless = await command(CHECK);
    expect(endless.code).toBe(2);
    expect(endless.text).toMatch(/has no end/);
    // The second page fails: what the first one had is not shown as if it were all.
    mockApi.payments.all.mockImplementation(async ({ skip }) => { if (skip) throw { statusCode: 503 }; return { items: all }; });
    const cut = await command(CHECK);
    expect(cut.code).toBe(2);
    expect(cut.text).not.toMatch(/at Razorpay:|For staff|End of the list/);
  });

  it('an earlier purchase of the same package does not count for this payment', async () => {
    razorpayHas(pay('pay_1'));
    const of = (madeAt) => database({
      rows: [{ id: 'row-1', status: 'success', amount: '1500', order_id: 'order_pay_1', paid_as: null, session_id: null, client_id: 'c', package_id: 'k', package_sessions: 3, assessment_id: '', created_at: new Date(NOW - 600e3) }],
      sessions: [{ id: 's1', payment_id: 'row-1', status: 'booked' }], bought: [{ client_id: 'c', package_id: 'k', payment_id: null, first_session_id: null, created_at: new Date(madeAt) }],
    });
    expect((await command(CHECK, of(NOW - 540e3))).code).toBe(0);
    const r = await command(CHECK, of(NOW - 365 * 864e5));
    expect([r.code, /the package it bought is not/.test(r.text)]).toEqual([1, true]);
  });

  it('says when Finance has the task already, also without a row of ours', async () => {
    razorpayHas(pay('pay_1'), pay('pay_2'));
    const r = await command(CHECK, database({ told: ['paid-unknown:pay_1'] }));
    expect(r.text).toMatch(/pay_1 .*no row for it\. Finance has a task for it\./);
    expect(r.text).not.toMatch(/pay_2 .*Finance/);
  });

  it('says when less than a day was read', async () => {
    expect((await command(CHECK)).text).toMatch(/NOTE: less than a day was read/);
    expect((await command(['check', '--from', '2027-01-09T01:00Z'])).text).not.toMatch(/NOTE/);
  });

  it('lists what staff do, without a word about a person, and only counts what is not ours', async () => {
    razorpayHas(pay('pay_ours'), pay('pay_wix', { amount: 200000 }), pay('pay_link', { order_id: null }));
    mockApi.orders.fetch.mockImplementation(async (id) => ({ id, receipt: id === 'order_pay_ours' ? RECEIPT : 'wix-1', notes: { clientName: 'Private Person', kind: 'plan' } }));
    const r = await command(CHECK);
    expect(r.code).toBe(1);
    expect(r.text).toMatch(/b {2}pay_ours {2}order_pay_ours {2}₹1,500 {2}2027-01-10 07:20:00 IST {2}our order, .* It was for a plan/);
    expect(r.text).toMatch(/d {5}2 {2}not ours .*₹3,500/);
    expect(r.text).not.toMatch(/pay_wix|pay_link|Private|private@|910000|hidden-pass|a setting/);
    expect(mockApi.orders.create).not.toHaveBeenCalled();
  });

  it('asks again when Razorpay is busy; when it stays silent or refuses the keys, nothing is known: 2', async () => {
    mockApi.payments.all.mockRejectedValueOnce({ statusCode: 429 }).mockResolvedValue({ items: [] });
    expect(await command(CHECK)).toMatchObject({ code: 0, waited: [1000] });
    mockApi.payments.all.mockRejectedValue({ statusCode: 401, error: { description: 'secret words' } });
    const r = await command(CHECK);
    expect([r.code, r.waited, /answered 401/.test(r.text), /secret words/.test(r.text)]).toEqual([2, [], true, false]);
    mockApi.payments.all.mockRejectedValue(new Error('https://key:secret@example.invalid'));
    expect(await command(CHECK)).toMatchObject({ code: 2, text: expect.not.stringContaining('secret') });
    // One order that cannot be read: not a guess about that one, nothing is known.
    razorpayHas(pay('pay_1'));
    mockApi.orders.fetch.mockRejectedValue({ statusCode: 500 });
    expect((await command(CHECK)).code).toBe(2);
  });

  it.each([
    [['check'], /needs --from/], [['check', '--from', '2027-01-10T06:30'], /moment with its clock/], [['check', '--from=2027-01-10T07:40+05:30'], /before --to/],
    [[...CHECK, '--to', '2027-01-11T00:00Z'], /still to come/], [['counts', '--old'], /unknown argument --old/], [['open', '--wait', 'soon'], /needs minutes/], [[], /Usage/], [['open', '--write'], /unknown argument/],
  ])('refuses %j', async (argv, text) => {
    const r = await command(argv);
    expect([r.code, mockApi.payments.all.mock.calls.length]).toEqual([2, 0]);
    expect(r.text).toMatch(text);
  });
});

describe('open and counts', () => {
  const open = (...minutes) => minutes.map((m, i) => ({ id: `open-${i}`, age: m * 60e3 }));

  it('says how many are open and how old, and does not wait unless asked', async () => {
    const r = await command(['open'], database({ open: open(1, 2, 12, 90) }));
    expect(r).toMatchObject({ code: 1, waited: [] });
    expect(r.text).toMatch(/Open payments: 4 \(2 under 5 minutes, 1 5 to 15 minutes, 1 over an hour\)/);
    expect(r.text).toMatch(/settle it by hand: payment row open-3$/m);
  });

  it('says that the old system closed some whose clients may still pay, and does not wait for them', async () => {
    const r = await command(['open', '--old', '--wait', '15m'], database({ closed: 2, isNew: false }));
    expect(r).toMatchObject({ code: 0, waited: [] });
    expect(r.text).toMatch(/Open payments: 0\. Closed as failed .* last hour: 2\..*`check` finds/);
    expect((await command(['open'], database({ closed: 2 }))).text).not.toMatch(/Closed/);
  });

  it('waits until none is open', async () => {
    const seen = [open(1, 2), open(1, 2), open(1), []];
    const r = await command(['open', '--wait', '15m'], database({ open: () => seen.shift() }));
    expect([r.code, r.waited]).toEqual([0, [15000, 15000, 15000]]);
    expect(r.text.match(/Open payments/g)).toHaveLength(3); // the same number is not said twice
  });

  it('gives up when the time is over, and does not wait for what cannot finish', async () => {
    const r = await command(['open', '--wait=1m'], database({ open: open(1) }));
    expect([r.code, r.waited.reduce((a, b) => a + b)]).toEqual([1, 60000]);
    expect(r.text).toMatch(/The time is over/);
    expect(await command(['open', '--wait=15m'], database({ open: open(200) }))).toMatchObject({ code: 1, waited: [] });
  });

  it('the first count must be 0; the second is only said', async () => {
    const paid = [{ id: 'p1', known: false }, { id: 'p2', known: true }];
    const bad = await command(['counts'], database({ open: open(1), paid }));
    expect(bad.code).toBe(1);
    expect(bad.text).toMatch(/STOP/);
    const good = await command(['counts'], database({ paid }));
    expect(good.code).toBe(0);
    expect(good.text).toMatch(/no session on the payment: 2: p1, p2\n {3}Of these, 1 .*: p1$/m);
  });
});

describe('where it may look', () => {
  it('begins every look as one that may only read, and never says anything else to the database', async () => {
    razorpayHas(pay('pay_1'));
    for (const argv of [['open'], ['open', '--old'], ['counts'], CHECK]) {
      const { asked, code } = await command(argv, database({ isNew: !argv.includes('--old') }));
      expect(code).not.toBe(2);
      expect(asked.filter((s) => /^begin/.test(s)).every((s) => s === 'begin transaction isolation level repeatable read read only')).toBe(true);
      expect(asked[0]).toMatch(/^begin/);
      expect(asked.filter((s) => !/^(begin|rollback|select|set local row_security = off)/.test(s))).toEqual([]);
    }
  });

  it('takes the old database only with --old, and notices when the two were mixed up', async () => {
    expect((await command(['open', '--old'], database({ isNew: false }))).urls).toEqual([ENV.OLD_DATABASE_URL]);
    expect(await command(['open', '--old'], database())).toMatchObject({ code: 2, text: expect.stringContaining('is a new database') });
    expect(await command(['open'], database({ isNew: false }))).toMatchObject({ code: 2, text: expect.stringContaining('is not the new database') });
  });

  it.each([[-31e3, 2], [31e3, 2], [-29e3, 0], [29e3, 0]])('a clock %i ms away from the database: %i', async (off, code) => {
    const r = await command(CHECK, database({ clock: NOW + off }));
    expect([r.code, /clock is 31 seconds away/.test(r.text)]).toEqual([code, code === 2]);
  });

  it('ends by itself while Razorpay holds a connection open', () => {
    const { spawnSync } = require('child_process');
    // Any refusal will do: what counts is that an open handle does not keep the command alive.
    const r = spawnSync(process.execPath, ['--import', 'data:text/javascript,setInterval(()=>{},1000)', 'scripts/switch/payments.js', 'open', '--old'], { cwd: require('path').join(__dirname, '..'), encoding: 'utf8', timeout: 20e3, env: { PATH: process.env.PATH, KOOTT_ENV: 'local', OLD_DATABASE_URL: 'postgresql://u:hidden-pass@127.0.0.1:1/old' } });
    expect([r.status, r.signal]).toEqual([2, null]);
    expect(r.stdout).toMatch(/Could not look/);
  });

  it('refuses production without the flag, and the wrong Razorpay account with it', async () => {
    const env = { ...ENV, KOOTT_ENV: 'production' };
    const db = database();
    expect(await command(CHECK, db, { env })).toMatchObject({ code: 2, text: expect.stringMatching(/Refusing: .*--allow-production/), urls: [] });
    expect(await command([...CHECK, '--allow-production'], database(), { env })).toMatchObject({ code: 2, text: expect.stringContaining('RAZORPAY_USE_PRODUCTION is off') });
    expect((await command([...CHECK, '--allow-production'], database(), { env, settings: { RAZORPAY_USE_PRODUCTION: true, RAZORPAY_PROD_KEY_ID: 'rzp_live_x' } })).code).toBe(0);
    for (const [e, settings] of [[env, { RAZORPAY_USE_PRODUCTION: true, RAZORPAY_PROD_KEY_ID: 'rzp_test_hidden-key' }], [ENV, { RAZORPAY_USE_PRODUCTION: false, RAZORPAY_TEST_KEY_ID: 'rzp_live_hidden-key' }]]) {
      const r = await command([...CHECK, '--allow-production'], database(), { env: e, settings });
      expect([r.code, / live key/.test(r.text), /hidden/.test(r.text)]).toEqual([2, true, false]);
    };
    expect(await command(CHECK, database(), { settings: { RAZORPAY_USE_PRODUCTION: true } })).toMatchObject({ code: 2, text: expect.stringContaining('does not say production') });
  });
});
