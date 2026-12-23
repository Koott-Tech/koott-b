/**
 * Story 5.6, second part: a total read in pages is right while other rows come and go, an export
 * is whole or says that it is not, and a list's own total is the number of its rows. Before each
 * request in turn a row that sorts first is added or deleted (support/pagedDatabase.cjs).
 */
jest.mock('../config/supabase', () => require('./support/pagedDatabase.cjs').mockModule());
const stub = () => require('./support/fakeSupabase.cjs').stubModule();
jest.mock('../utils/emailService', () => stub());
jest.mock('../utils/whatsapp', () => stub());
jest.mock('../utils/meetLinkService', () => stub());
jest.mock('../utils/auditLogger', () => stub());

const db = require('./support/pagedDatabase.cjs');
const { uuid, THERAPIST, people, sessions, call } = require('./support/manyRows.cjs');
const { fetchAll, fetchAllByIds } = require('../utils/fetchAll');
const { streamCsv, csvLine } = require('../utils/csvExport');
const { supabaseAdmin } = require('../config/supabase');
const session = require('../controllers/sessionController');
const admin = require('../controllers/adminController');
const finance = require('../controllers/financeController');
const psychologist = require('../controllers/psychologistController');
const notifications = require('../controllers/notificationController');
const assessmentBooking = require('../controllers/assessmentBookingController');
const statements = require('../controllers/financialStatementsController');
const marketing = require('../controllers/marketingController');
const payouts = require('../services/payouts');
const { groupReport } = require('../utils/therapistGroups');

jest.setTimeout(120000);
beforeAll(() => ['log', 'warn', 'error'].forEach((l) => jest.spyOn(console, l).mockImplementation(() => {})));
afterAll(() => jest.restoreAllMocks());

const FIRST = '00000000-0000-4000-8000-000000000000'; // sorts before every other id
const ASHA = THERAPIST.Asha;
const own = { id: ASHA, role: 'psychologist' };
const NEVER = 9999;
/** Bina's: one more row, or one less, at the very start of the list. */
const comes = (name) => () => db.table(name).unshift({ ...db.table(name).find((r) => r.psychologist_id === THERAPIST.Bina), id: FIRST });
const goes = (name) => () => { const rows = db.table(name); rows.splice(rows.indexOf(rows.filter((r) => r.psychologist_id === THERAPIST.Bina).sort((a, b) => (a.id < b.id ? -1 : 1))[0]), 1); };

/** `read` before nothing happens, and with each change before each request: always the same answer. */
async function steady(name, load, read) {
  load();
  const quiet = await read();
  const asked = db.requests.length;
  for (const change of [comes(name), goes(name)]) {
    for (let on = 1; on <= asked; on += 1) {
      load();
      db.interrupt(on, change);
      expect([on, await read()]).toEqual([on, quiet]);
    }
  }
  return quiet;
}

describe('a therapist nobody touched keeps the right total', () => {
  const loadSessions = () => db.load({ psychologists: people(), sessions: sessions(), users: [], clients: [], payments: [], commission_history: [], doctor_commissions: [] });
  const PERIOD = { from: '2026-10-01', to: '2026-11-30' };

  test('pending payouts', async () => {
    const quiet = await steady('sessions', loadSessions, async () => {
      const row = (await payouts.listPending({ ...PERIOD, includeDetails: false })).find((p) => p.psychologist_id === ASHA);
      return [row.completed_sessions, row.pending_payout_amount];
    });
    expect(quiet[0]).toBe(1200);
  });

  test('Mark as paid for everything still due: each session once and none left out, or it is refused', async () => {
    const pay = () => payouts.markPaid({ psychologistId: ASHA, ...PERIOD, tdsPercent: 10, note: () => 'made up' });
    loadSessions();
    expect(await pay()).toMatchObject({ sessionCount: 1200 });
    const asked = db.requests.length;
    const due = db.rows('sessions').filter((s) => s.psychologist_id === ASHA && s.status === 'completed').map((s) => s.id).sort();
    let refused = 0;
    for (const change of ['comes', 'goes']) {
      for (let on = 1; on <= asked; on += 1) {
        loadSessions();
        const gone = change === 'goes' ? due[0] : null;
        db.interrupt(on, () => {
          const rows = db.table('sessions');
          if (gone) rows.splice(rows.findIndex((s) => s.id === gone), 1);
          else rows.unshift({ ...rows.find((s) => s.id === due[0]), id: FIRST });
        });
        const paid = await pay();
        if (paid.refused) { refused += 1; expect([on, paid.refused.code, gone]).toEqual([on, 'PAYOUT_CHANGED', due[0]]); } else {
          const held = db.rows('commission_history').map((h) => h.session_id).filter((id) => id !== FIRST && id !== due[0]).sort();
          expect([on, change, held]).toEqual([on, change, due.slice(1)]);
        }
      }
    }
    expect(refused).toBeGreaterThan(0);
  });

  test('group report: payments, all of different amounts', async () => {
    const load = () => db.load({
      psychologists: people(), sessions: [], therapist_groups: [],
      payments: Array.from({ length: 2400 }, (_, i) => ({ id: uuid(`payment ${i}`), psychologist_id: i % 2 ? ASHA : THERAPIST.Bina, amount: 1000 + i, status: 'success', created_at: '2026-10-05T05:00:00+00:00' })),
    });
    const quiet = await steady('payments', load, async () => {
      const text = JSON.stringify(await groupReport({ dateFrom: '2026-10-01', dateTo: '2026-10-31' }));
      const at = text.indexOf(ASHA);
      return Number(/"sales":(\d+)/.exec(text.slice(at))[1]);
    });
    expect(quiet).toBe(Array.from({ length: 1200 }, (_, i) => 1001 + 2 * i).reduce((t, n) => t + n, 0));
  });

  test('the therapist list, and the bookings of the finance screen', async () => {
    await steady('sessions', loadSessions, async () => {
      const { therapists } = (await call(admin.getTherapistsSummary)).body.data;
      const { bookingsCount, completedCount, revenue } = therapists.find((t) => t.psychologist.id === ASHA);
      return [bookingsCount, completedCount, revenue];
    });
    const quiet = await steady('sessions', loadSessions, async () => {
      const ids = [];
      const res = await call(finance.getSessions, { query: { dateFrom: PERIOD.from, dateTo: PERIOD.to, limit: '5000' } });
      res.body.data.sessions.filter((s) => s.psychologist_id === ASHA).forEach((s) => ids.push(s.id));
      return [ids.length, new Set(ids).size];
    });
    expect(quiet).toEqual([1250, 1250]);
  });

  test('a page that fails and is asked again', async () => {
    loadSessions();
    const read = () => fetchAll(() => supabaseAdmin.from('sessions').select('id, price').order('id'));
    db.fail({ table: 'sessions', on: 2 });
    await expect(read()).rejects.toMatchObject({ code: '57014' });
    comes('sessions')();
    const again = await read();
    expect([again.length, new Set(again.map((r) => r.id)).size]).toEqual([2401, 2401]);
  });

  test('the order the caller needs, empty ones as the database puts them', async () => {
    const rows = Array.from({ length: 2400 }, (_, i) => ({ id: uuid(`o ${i}`), day: i % 9 ? `2026-11-${String(1 + (i % 28)).padStart(2, '0')}` : null, n: i % 7 }));
    for (const direction of ['asc', 'desc']) {
      db.load({ things: rows });
      const got = await fetchAll(() => supabaseAdmin.from('things').select('id, day, n').order('id'), { order: [['day', direction], ['n', direction]] });
      const page = (await supabaseAdmin.from('things').select('id, day, n').order('day', { ascending: direction === 'asc' }).order('n', { ascending: direction === 'asc' }).order('id')).data;
      const filled = got.filter((r) => r.day);
      expect(got).toHaveLength(2400);
      expect((direction === 'asc' ? got.slice(-267) : got.slice(0, 267)).every((r) => r.day === null)).toBe(true);
      expect(filled.slice(0, 700)).toEqual(page.filter((r) => r.day).slice(0, 700));
    }
  });

  test('a table with two keys; a query that is not ordered by its key; a row given to someone else meanwhile', async () => {
    const links = Array.from({ length: 2400 }, (_, i) => ({ blog_id: uuid(`b ${Math.floor(i / 7)}`), category_id: uuid(`c ${i % 7}`) }));
    db.load({ links });
    const read = await fetchAll(() => supabaseAdmin.from('links').select('blog_id, category_id').order('blog_id').order('category_id'), { key: ['blog_id', 'category_id'] });
    expect(new Set(read.map((l) => `${l.blog_id}${l.category_id}`)).size).toBe(2400);
    loadSessions();
    await expect(fetchAll(() => supabaseAdmin.from('sessions').select('id, price').order('scheduled_date').order('id'))).rejects.toThrow('by id alone');
    await expect(fetchAll(() => supabaseAdmin.from('sessions').select('price').order('id'))).rejects.toThrow('select id');
    const ids = Array.from({ length: 1000 }, (_, i) => `client-${String(i).padStart(4, '0')}`);
    db.load({ sessions: ids.map((id, i) => ({ id: uuid(`s ${i}`), client_id: id })) });
    db.interrupt(9, () => { db.table('sessions')[0].client_id = ids[999]; });
    const all = await fetchAllByIds(ids, (part) => supabaseAdmin.from('sessions').select('id, client_id').in('client_id', part).order('id'));
    expect([all.length, new Set(all.map((s) => s.id)).size]).toEqual([1000, 1000]);
  });
});

test('every read of all rows that is written out in one place is ordered by its key alone', () => {
  const fs = require('fs');
  const path = require('path');
  const root = path.join(__dirname, '..');
  const wrong = []; let seen = 0;
  for (const dir of ['controllers', 'services', 'utils', 'jobs']) {
    for (const name of fs.readdirSync(path.join(root, dir)).filter((n) => n.endsWith('.js'))) {
      const text = fs.readFileSync(path.join(root, dir, name), 'utf8');
      for (const call of text.matchAll(/\b(?:fetchAll|fetchAllByIds|allRows)\(/g)) {
        let end = call.index + call[0].length;
        for (let depth = 1; depth && end < text.length; end += 1) depth += { '(': 1, ')': -1 }[text[end]] || 0;
        const query = text.slice(call.index, end);
        const orders = [...query.matchAll(/\.order\('(\w+)'/g)].map((m) => m[1]);
        if (!orders.length) continue; // built elsewhere: fetchAll itself looks at each full page
        seen += 1;
        const key = /\bkey: (\[[^\]]*\]|'\w+')/.exec(query)?.[1].match(/\w+/g) || ['id'];
        if (orders.join() !== key.join()) wrong.push(`${dir}/${name}:${text.slice(0, call.index).split('\n').length} ${orders}`);
      }
    }
  }
  expect(wrong).toEqual([]);
  expect(seen).toBeGreaterThan(60);
});

describe('an export is whole, or says that it is not', () => {
  const rowsOf = (b) => b.data.sessions;
  const totalOf = (b) => b.data.pagination.total;
  const NOTE = 'NOT COMPLETE';
  async function exportOf(query, more = {}) {
    let text = '';
    const res = { statusCode: 200, headers: {}, status(c) { this.statusCode = c; return this; }, setHeader(k, v) { this.headers[k] = v; }, write: (t) => { text += t; }, end() {}, json(b) { this.body = b; } };
    await streamCsv({ query, headers: {}, user: { id: uuid('a'), role: 'superadmin' } }, res, { handler: session.getAllSessions, columns: [{ header: 'id', value: (r) => r.id }], rowsOf, totalOf, filename: 'x', ...more });
    const lines = text.split('\r\n').slice(1, -1);
    return { ids: lines.filter((l) => !l.includes(NOTE)), note: lines.some((l) => l.includes(NOTE)), headers: res.headers };
  }
  const load = () => db.load({ psychologists: people(), sessions: sessions(), users: [], clients: [{ id: uuid('client 0'), first_name: 'Client', last_name: 'Made-up' }], packages: [], commission_history: [], payments: [] });
  const sorted = (list) => [...list].sort();

  test.each([
    ['by date', { sort: 'scheduled_date' }], ['by booking', { sort: 'created_at' }], ['oldest booking first', { sort: 'created_at', order: 'asc' }],
    ['by date with a search', { sort: 'scheduled_date', search: 'asha' }], ['by booking with a search', { sort: 'created_at', search: 'asha' }],
  ])('%s, while sessions go and come', async (_name, query) => {
    load();
    const quiet = await exportOf(query);
    expect([quiet.ids.length, quiet.note]).toEqual([query.search ? 1250 : 2400, false]);
    const asked = db.requests.length;
    // Three that are written early and one new one, before every fourth request
    const gone = quiet.ids.slice(2, 5);
    for (let on = 2; on <= asked; on += 4) {
      load();
      db.interrupt(on, () => {
        const rows = db.table('sessions');
        gone.forEach((id) => rows.splice(rows.findIndex((r) => r.id === id), 1));
        rows.push({ ...rows[0], id: FIRST, created_at: '2027-01-01T00:00:00+00:00', booking_created_at: '2027-01-01T00:00:00+00:00' });
      });
      const got = await exportOf(query);
      const touched = new Set([...gone, FIRST]);
      expect([on, got.note, new Set(got.ids).size]).toEqual([on, false, got.ids.length]);
      expect(sorted(got.ids.filter((id) => !touched.has(id)))).toEqual(sorted(quiet.ids.filter((id) => !touched.has(id))));
    }
  });

  test('with a search all sessions are read once, not again for each page', async () => {
    load();
    await exportOf({ sort: 'scheduled_date', search: 'asha' });
    const whole = db.requests.filter((r) => r.table === 'sessions' && r.select.includes('client:clients') && !r.filters.some((f) => f.op === 'in' && f.column === 'id'));
    expect(whole).toHaveLength(2); // 1,250 of Asha's: two pages of 1,000
  });

  const list = (rows, before = () => {}) => async (req, res) => {
    before(rows, req.query);
    const [page, limit] = [Number(req.query.page), Number(req.query.limit)];
    res.json({ success: true, data: { sessions: rows.slice((page - 1) * limit, page * limit), pagination: { total: rows.length } } });
  };
  const many = (n) => Array.from({ length: n }, (_, i) => ({ id: `r${i}` }));

  test('a page that keeps failing, more rows gone than it can look back, and too many rows without a total: the last line says so', async () => {
    const failing = async (req, res) => (req.query.page === '1' ? list(many(1200))(req, res) : res.status(500).json({ success: false }));
    expect(await exportOf({}, { handler: failing })).toMatchObject({ note: true });
    let calls = 0;
    const shrinking = list(many(2000), (rows) => { calls += 1; if (calls === 2) rows.splice(0, 450); });
    expect(await exportOf({}, { handler: shrinking })).toMatchObject({ note: true });
    const cut = await exportOf({}, { handler: list(many(1200)), totalOf: () => null, maxRows: 700 });
    expect([cut.ids.length, cut.note, cut.headers['X-Export-Truncated']]).toEqual([700, true, 'false']);
    // Also when the page that passes the limit is the last one.
    const late = await exportOf({}, { handler: list(many(720)), totalOf: () => null, maxRows: 700 });
    expect([late.ids.length, late.note]).toEqual([700, true]);
    expect(csvLine(['x'])).toBe('x\r\n');
  });

  test('a list that got longer is read to its new end, not to the total of the first page', async () => {
    let calls = 0;
    const handler = list(many(1000), (rows) => { calls += 1; if (calls === 2) rows.push(...Array.from({ length: 600 }, (_, i) => ({ id: `new${i}` }))); });
    const got = await exportOf({}, { handler });
    expect([got.ids.length, got.note]).toEqual([1600, false]);
  });

  test('a list that got shorter than the next page: all rows, no note', async () => {
    let calls = 0;
    const rows = many(1010);
    const handler = list(rows, (r) => { calls += 1; if (calls === 3) r.splice(0, 40); });
    const got = await exportOf({}, { handler });
    expect([got.ids.length, got.note]).toEqual([1010, false]);
  });
});

describe('a list\'s total is the number of its rows', () => {
  const read = (query) => call(psychologist.getSessions, { query, user: own });
  const load = () => db.load({
    psychologists: people(), sessions: sessions(), clients: [], packages: [], commission_history: [], doctor_commissions: [],
    assessment_sessions: Array.from({ length: 5 }, (_, i) => ({ id: uuid(`assessment ${i}`), psychologist_id: ASHA, status: 'booked', scheduled_date: '2026-11-03', scheduled_time: '10:00:00' })),
  });

  test.each([[{}, 1250], [{ status: 'booked' }, 50], [{ date: '2026-11-03' }, null]])('a therapist\'s own sessions, read to the end by the total: %j', async (filter, n) => {
    load();
    const wanted = db.rows('sessions').filter((s) => s.psychologist_id === ASHA && (!filter.status || s.status === filter.status) && (!filter.date || s.scheduled_date === filter.date)).map((s) => s.id);
    if (n) expect(wanted).toHaveLength(n);
    const ids = new Set();
    let total = 1;
    let page = 1;
    for (; (page - 1) * 7 < total; page += 1) {
      const res = await read({ ...filter, page: String(page), limit: '7' });
      total = res.body.data.pagination.total;
      expect(total).toBe(wanted.length);
      res.body.data.sessions.forEach((s) => ids.add(s.id));
      if (n > 1000) page += 20; // every page is read the same way; a tenth of them is enough here
    }
    if (!(n > 1000)) expect([...ids].sort()).toEqual([...wanted].sort());
    const past = await read({ ...filter, page: String(Math.ceil(total / 7) + 3), limit: '7' });
    expect([past.statusCode, past.body.success, past.body.data.sessions, past.body.data.pagination.total]).toEqual([200, true, [], wanted.length]);
  });

  test('all 1,250 in pages of 500', async () => {
    load();
    const ids = [];
    for (const page of [1, 2, 3]) ids.push(...(await read({ page: String(page), limit: '500' })).body.data.sessions.map((s) => s.id));
    expect([ids.length, new Set(ids).size]).toEqual([1250, 1250]);
  });

  test('a count that fails is an error, on a page and past the last one', async () => {
    load();
    db.fail({ table: 'sessions', on: 1 });
    expect((await read({})).statusCode).toBe(500);
    load();
    db.fail({ table: 'sessions', on: 2 });
    expect((await read({ page: '900' })).statusCode).toBe(500);
  });

  test('a count that is not answered at all is an error too, on a page and past the last one', async () => {
    const { pagedRows } = require('../utils/listPaging');
    const paging = { from: 0, to: 9 };
    const none = await pagedRows(() => ({ range: async () => ({ data: [{ id: 1 }], count: null, error: null }) }), paging);
    const past = await pagedRows((opts) => (opts.head ? Promise.resolve({ count: null, error: null }) : { range: async () => ({ data: null, error: { code: 'PGRST103' } }) }), paging);
    [none, past].forEach((r) => expect([r.data, r.count, r.error?.message]).toEqual([null, null, 'the list was not counted']));
  });

  test('notifications of a therapist and of a client, and a client\'s assessments', async () => {
    const rows = (n, more) => Array.from({ length: n }, (_, i) => ({ id: uuid(`row ${i}`), created_at: '2026-10-05T05:00:00+00:00', scheduled_date: '2026-11-03', message: 'Hello', is_read: false, ...more }));
    const client = { id: uuid('client'), role: 'client' };
    for (const [handler, user, name, more] of [
      [notifications.getNotifications, own, 'notifications', { user_id: ASHA }],
      [notifications.getClientNotifications, client, 'notifications', { user_id: client.id }],
      [assessmentBooking.getAssessmentSessions, client, 'assessment_sessions', { client_id: client.id, status: 'booked' }],
    ]) {
      db.load({ [name]: rows(45, more), clients: [{ id: client.id, user_id: client.id }], psychologists: people(), assessments: [] });
      for (const [page, n] of [[1, 20], [3, 5], [9, 0]]) {
        const { statusCode, body } = await call(handler, { query: { page: String(page), limit: '20' }, user });
        expect([statusCode, body.data.pagination.total, (body.data.notifications || body.data.sessions).length]).toEqual([200, 45, n]);
      }
    }
  });
});

describe('answers of more than 1,000 groups, headings and items', () => {
  test('Blog activity by time of day shows a group that is rarely visited', async () => {
    const GROUPS = ['home', 'service', 'therapist', 'topic', 'about', 'booking', 'other', 'blog'];
    const groups = GROUPS.flatMap((page_group, g) => Array.from({ length: 168 }, (_, i) => ({
      dims: { dow: String(i % 7), hour: String(Math.floor(i / 7)), page_group }, events: 1000 - g, visitors: 2, sessions: page_group === 'blog' ? 1 : 900, value: 0,
    })));
    db.load({});
    db.answersRows('mkt_event_counts', () => groups);
    const res = await call(marketing.report, { params: { name: 'blog-time' }, query: { from: '2026-11-01', to: '2026-11-28' } });
    expect(res.statusCode).toBe(200);
    expect(JSON.stringify(res.body)).toContain('"sessions":168');
  });

  test('every heading that an expense uses, and every balance sheet item', async () => {
    db.load({
      expense_categories: [],
      expenses: Array.from({ length: 2400 }, (_, i) => ({ id: `${String(i).padStart(8, '0')}-0000-4000-8000-000000000000`, category: i < 2399 ? 'Rent' : 'Last of all', custom_category: null })),
      balance_sheet_items: Array.from({ length: 1200 }, (_, i) => ({ id: uuid(`item ${i}`), name: `Item ${String(i).padStart(4, '0')}`, as_of: '2026-11-30', section: 'equity', amount: 1 })),
    });
    const headings = await call(statements.listExpenseGroups);
    expect(headings.body.data.categories.map((c) => c.name)).toEqual(['Last of all', 'Rent']);
    const { items } = (await call(statements.listItems)).body.data;
    expect(items.map((i) => i.name)).toEqual(Array.from({ length: 1200 }, (_, i) => `Item ${String(i).padStart(4, '0')}`));
    db.fail({ table: 'expenses' });
    expect((await call(statements.listExpenseGroups)).statusCode).toBe(500);
  });
});

describe('breaks that no test noticed', () => {
  test('a therapist\'s own free times leave out an assessment', async () => {
    db.load({
      psychologists: people(), sessions: [], psychologist_recurring_blocks: [],
      availability: [{ id: uuid('day'), psychologist_id: ASHA, date: '2026-12-15', time_slots: ['09:00', '10:00', '11:00'], is_available: true, created_at: '2026-10-01T00:00:00+00:00' }],
      assessment_sessions: ['booked', 'reserved'].map((status, i) => ({ id: uuid(status), psychologist_id: ASHA, status, scheduled_date: '2026-12-15', scheduled_time: `${9 + i}:00:00`.padStart(8, '0') })),
    });
    const { data } = (await call(psychologist.getAvailability, { user: own })).body;
    expect((data.availability || data)[0].time_slots).toEqual(['11:00']);
  });

  test('a search of bookings whose e-mail addresses cannot be read is an error', async () => {
    const client = { id: uuid('client 0'), user_id: uuid('login'), first_name: 'Dee', last_name: 'Made-up' };
    const load = () => db.load({ psychologists: people(), clients: [client], users: [{ id: client.user_id, email: 'searched@client.example.test' }], sessions: sessions().slice(0, 700).map((s) => ({ ...s, client_id: client.id })), packages: [], commission_history: [], payments: [] });
    const query = { sort: 'scheduled_date', search: 'searched@client' };
    load();
    expect((await call(session.getAllSessions, { query })).body.data.pagination.total).toBe(700);
    load();
    db.fail({ table: 'users', on: 'every', where: (r) => r.select === 'id, email' });
    expect((await call(session.getAllSessions, { query })).statusCode).toBe(500);
  });

  test('two sessions of one package on one day are numbered by their time', async () => {
    for (let i = 0; i < 20; i += 1) {
      const pack = uuid('package');
      const at = (key, time) => ({ id: uuid(`${key} ${i}`), psychologist_id: ASHA, client_id: uuid('c'), package_id: pack, session_type: 'package', session_count: 3, status: 'booked', price: 0, scheduled_date: '2026-11-03', scheduled_time: time, created_at: '2026-10-01T00:00:00+00:00' });
      db.load({ psychologists: people(), clients: [], packages: [{ id: pack, package_type: 'package_3', session_count: 3 }], sessions: [at('late', '17:00:00'), at('early', '09:00:00')], commission_history: [], doctor_commissions: [] });
      const { sessions: list } = (await call(psychologist.getSessions, { user: own })).body.data;
      expect(Object.fromEntries(list.map((s) => [s.scheduled_time, s.package.session_index]))).toEqual({ '09:00:00': 1, '17:00:00': 2 });
    }
  });

  test('rates of a database without a start date: the newest is changed', async () => {
    const rate = (id, day) => ({ id: uuid(id), psychologist_id: ASHA, is_active: true, created_at: `2026-0${day}-01T00:00:00+00:00`, commission_amounts: { individual: 100 } });
    db.load({ psychologists: people(), doctor_commissions: [rate('old', 1), rate('new', 6), rate('middle', 3)] });
    db.fail({ table: 'doctor_commissions', on: 1, where: (r) => r.filters.some((f) => f.column === 'effective_from'), error: { code: '42703', message: 'column doctor_commissions.effective_from does not exist' } });
    await call(finance.updateCommissionRate, { params: { psychologistId: ASHA }, body: { commission_amounts: { individual: 250 } }, method: 'PUT' });
    const changed = db.rows('doctor_commissions').filter((r) => r.commission_amounts.individual === 250).map((r) => r.id);
    expect(changed).toEqual([uuid('new')]);
  });
});
