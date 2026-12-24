/**
 * Story 5.6, criteria 1, 2, 3, 5 and 7: lists and totals outside finance count every row, a paged
 * list gives each row once, and a failed page is an error. The rows are made up
 * (support/manyRows.cjs) and answered 1,000 at a time, with ties in another order on every request
 * (support/pagedDatabase.cjs), as PostgREST does.
 */
jest.mock('../config/supabase', () => require('./support/pagedDatabase.cjs').mockModule());
const stub = () => require('./support/fakeSupabase.cjs').stubModule();
jest.mock('../utils/emailService', () => stub());
jest.mock('../utils/whatsapp', () => stub());
jest.mock('../utils/meetLinkService', () => stub());
jest.mock('../utils/auditLogger', () => stub());

const path = require('path');
const db = require('./support/pagedDatabase.cjs');
const { uuid, THERAPIST, people, sessions, packages, call, follow, mostIds } = require('./support/manyRows.cjs');
const admin = require('../controllers/adminController');
const session = require('../controllers/sessionController');
const superadmin = require('../controllers/superadminController');
const psychologist = require('../controllers/psychologistController');
const { workDone, profileStats } = require('../utils/therapistStats');
const { groupReport } = require('../utils/therapistGroups');

const clientController = require('./support/journeyApp.cjs').requireWithoutBabel(path.join(__dirname, '../controllers/clientController.js'), require);

jest.setTimeout(60000);
beforeAll(() => ['log', 'warn', 'error'].forEach((l) => jest.spyOn(console, l).mockImplementation(() => {})));
afterAll(() => jest.restoreAllMocks());

const sum = (o) => Object.values(o).reduce((t, n) => t + n, 0);
const NOVEMBER = { dateFrom: '2026-11-01', dateTo: '2026-11-30' };

describe('criterion 1: the therapist list', () => {
  const list = async (query = {}) => {
    const res = await call(admin.getTherapistsSummary, { query });
    expect(res.statusCode).toBe(200);
    return res.body.data;
  };
  const row = (data, name) => data.therapists.find((t) => t.psychologist.id === THERAPIST[name]);

  test('all 2,400 sessions, per therapist', async () => {
    db.load({ psychologists: people(), sessions: sessions() });
    const data = await list();
    expect(data.summary).toMatchObject({ bookingsScanned: 2400, unassignedBookings: 50, therapistCount: 3 });
    expect(row(data, 'Asha')).toMatchObject({ bookingsCount: 1250, completedCount: 1200, revenue: 1250000, latestBookingAt: '2026-11-30T16:30:00.000Z' });
    expect(row(data, 'Bina')).toMatchObject({ bookingsCount: 900, completedCount: 800, revenue: 900000 });
    expect(row(data, 'Chitra')).toMatchObject({ bookingsCount: 200, completedCount: 200, revenue: 200000 });
  });

  test('November alone: 1,300', async () => {
    db.load({ psychologists: people(), sessions: sessions() });
    expect((await list(NOVEMBER)).summary.bookingsScanned).toBe(1300);
  });

  test.each([1000, 1001, 2000, 2001])('with exactly %i sessions', async (n) => {
    const rows = sessions(n);
    db.load({ psychologists: people(), sessions: rows });
    const data = await list();
    expect(data.summary.bookingsScanned).toBe(n);
    const of = (name) => rows.filter((r) => r.psychologist_id === THERAPIST[name]).length;
    ['Asha', 'Bina', 'Chitra'].forEach((name) => expect(row(data, name).bookingsCount).toBe(of(name)));
    expect(row(data, 'Asha').latestBookingAt).toBe('2026-11-30T16:30:00.000Z');
  });
});

describe('criterion 2: the other totals', () => {
  const stats = async (query = {}) => (await call(session.getSessionStats, { query })).body.data;

  test('session statistics, all and November alone', async () => {
    db.load({ sessions: sessions() });
    const all = await stats();
    expect(all).toMatchObject({ total_sessions: 2400, total_revenue: 2400000, status_breakdown: { completed: 2200, booked: 200 } });
    expect(sum(all.daily_sessions)).toBe(2400);
    const november = await stats({ start_date: '2026-11-01', end_date: '2026-11-30' });
    expect(november.total_sessions).toBe(1300);
    expect(sum(november.daily_sessions)).toBe(1300);
  });

  test('platform analytics: each breakdown adds up to its total', async () => {
    const made = (n, what, more) => Array.from({ length: n }, (_, i) => ({ id: uuid(`${what} ${i}`), created_at: '2026-10-05T05:00:00+00:00', ...more(i) }));
    db.load({
      sessions: sessions(),
      users: made(2300, 'user', (i) => ({ role: i < 2290 ? 'client' : 'admin' })),
      clients: made(2290, 'client', (i) => ({ child_age: i % 3 ? 8 : 4 })),
      // Text where production's column was kept, a list in ours
      psychologists: [...people(), { id: uuid('text'), area_of_expertise: 'Anxiety, Grief', created_at: '2026-01-01T00:00:00+00:00' }, { id: uuid('none'), area_of_expertise: null }],
    });
    const res = await call(superadmin.getPlatformAnalytics);
    expect(res.statusCode).toBe(200);
    const { overview, users, sessions: held, clients, psychologists } = res.body.data;
    expect(overview).toMatchObject({ total_users: 2300, total_sessions: 2400, total_revenue: 2400000 });
    expect(users.by_role).toEqual({ client: 2290, admin: 10 });
    expect(held.by_status).toEqual({ completed: 2200, booked: 200 });
    expect(held.by_month).toEqual({ '2026-10': 1100, '2026-11': 1300 });
    expect(held.revenue_trends).toEqual({ '2026-10': 1100000, '2026-11': 1300000 });
    expect(sum(clients.age_distribution)).toBe(2290);
    expect(psychologists.expertise_distribution).toEqual({ Anxiety: 4, Grief: 1 });
  });
});

describe('criterion 3: packages, labels and a therapist\'s own figures', () => {
  test('1,300 packages with sessions left, each once, with its client', async () => {
    db.load(packages());
    const { packages: list } = (await call(admin.getPackagesWithRemainingSessions)).body.data;
    expect(new Set(list.map((p) => p.package_id)).size).toBe(1300);
    expect(list).toHaveLength(1300);
    list.forEach((p) => {
      const n = Number(p.package.name.split(' ')[1]);
      expect(p.client.first_name).toBe(`Client ${n % 1200}`);
      expect(p.psychologist.first_name).toBe('Asha');
      expect(p.package).toMatchObject({ remaining_sessions: 1, completed_sessions: 1, total_sessions: 3 });
    });
    expect(mostIds(db.requests)).toBeLessThanOrEqual(100);
  });

  test('1,200 packages without a plan: a line each, a plan bought on the site left out', async () => {
    const own = (i, more) => ({ id: uuid(`alone ${i}`), client_id: CLIENT, psychologist_id: THERAPIST.Asha, package_id: null, package_group_id: null, session_type: 'package', session_count: 7, status: 'booked', created_at: '2026-12-01T00:00:00Z', ...more });
    const all = Array.from({ length: 1201 }, (_, i) => own(i, i === 1200 ? { package_group_id: uuid('site plan') } : {}));
    db.load({ ...packages(), sessions: all, client_packages: [{ id: uuid('site plan'), plan_id: uuid('plan') }] });
    const { packages: list } = (await call(admin.getPackagesWithRemainingSessions)).body.data;
    expect(new Set(list.map((p) => p.session_id)).size).toBe(1200);
    expect(list).toHaveLength(1200);
    expect(list[0]).toMatchObject({ package_id: null, package: { remaining_sessions: 6, can_book_next: true } });
    expect(mostIds(db.requests)).toBeLessThanOrEqual(100);
  });

  test('the A and B labels of the 100 clients with two packages', async () => {
    db.load(packages());
    const { labels } = (await call(admin.getPackageLabels)).body.data;
    expect(Object.keys(labels)).toHaveLength(100);
    for (let c = 0; c < 100; c += 1) {
      expect(labels[`${uuid(`client ${c}`)}|${THERAPIST.Asha}`]).toEqual({ [uuid(`purchase ${c}`)]: 'A', [uuid(`purchase ${1200 + c}`)]: 'B' });
    }
    expect(mostIds(db.requests)).toBeLessThanOrEqual(100);
  });

  test('"session 2 of 3" on the bookings list and on the therapist\'s own', async () => {
    db.load(packages());
    const staff = await call(session.getAllSessions, { query: { limit: '500', status: 'booked', sort: 'created_at' } });
    expect(staff.body.data.sessions).toHaveLength(500);
    staff.body.data.sessions.forEach((s) => expect(s.package).toMatchObject({ session_number: 2, total_sessions: 3, completed_sessions: 1 }));
    const own = await call(psychologist.getSessions, { query: { limit: '1000', status: 'booked' }, user: { id: THERAPIST.Asha, role: 'psychologist' } });
    expect(own.body.data.sessions).toHaveLength(1000);
    own.body.data.sessions.forEach((s) => expect(s.package).toMatchObject({ session_index: 2, total_sessions: 3 }));
    expect(mostIds(db.requests)).toBeLessThanOrEqual(100);
  });

  test('Asha\'s own figures count all 1,250', async () => {
    db.load({ psychologists: people(), sessions: sessions() });
    const { summary } = (await call(admin.getPsychologistBookingDetails, { params: { psychologistId: THERAPIST.Asha } })).body.data;
    expect(summary).toMatchObject({ total: 1250, completed: 1200, upcoming: 50, total_amount: 1250000, completed_amount: 1200000 });
    expect(await workDone(THERAPIST.Asha)).toMatchObject({ sessions: 1200, hours: 1000 });
  });
});

/* Every list that answers one page: [name, how a page is read, the rows]. All 2,400 tie. */
const T = '2026-10-05T05:00:00+00:00';
const CLIENT = uuid('the client');
const tied = (more = {}) => Array.from({ length: 2400 }, (_, i) => ({
  id: uuid(`tied ${i}`), created_at: T, updated_at: T, booking_created_at: T, scheduled_date: '2026-10-05', scheduled_time: '10:00:00', status: 'completed', price: 1000,
  psychologist_id: THERAPIST.Asha, client_id: CLIENT, session_type: 'Individual Session', ...more,
}));
const pageBy = (handler, options, pick) => async (query) => {
  const res = await call(handler, { ...options, query: { ...query, ...(options.query || {}) } });
  if (res.statusCode !== 200) throw new Error(`status ${res.statusCode}`);
  return pick(res.body.data);
};
const of = { sessions: (d) => d.sessions, users: (d) => d.users, pages: (d) => d.pages, rows: (d) => d };
const own = { user: { id: THERAPIST.Asha, role: 'psychologist' } };
const LISTS = [
  ['staff bookings', 'sessions', tied(), pageBy(session.getAllSessions, {}, of.sessions)],
  ['staff bookings by date', 'sessions', tied(), pageBy(session.getAllSessions, { query: { sort: 'scheduled_date' } }, of.sessions)],
  ['staff bookings, pending', 'sessions', tied({ status: 'booked' }), pageBy(session.getAllSessions, { query: { status: 'pending' } }, of.sessions)],
  ['a client\'s sessions', 'sessions', tied(), pageBy(session.getClientSessions, { params: { clientId: CLIENT } }, of.sessions)],
  ['a therapist\'s sessions', 'sessions', tied(), pageBy(session.getPsychologistSessions, { params: { psychologistId: THERAPIST.Asha } }, of.sessions)],
  ['session search', 'sessions', tied(), pageBy(session.searchSessions, {}, of.sessions)],
  ['a therapist\'s own sessions', 'sessions', tied(), pageBy(psychologist.getSessions, own, of.sessions)],
  ['a therapist\'s booking details', 'sessions', tied(), pageBy(admin.getPsychologistBookingDetails, { params: { psychologistId: THERAPIST.Asha } }, (d) => d.bookings)],
  ['a client\'s own sessions', 'sessions', tied(), pageBy(clientController.getSessions, { query: { status: 'completed' }, user: { id: uuid('user'), client_id: CLIENT, role: 'client' } }, of.sessions)],
  ['staff users', 'users', tied({ role: 'admin', email: 'x@staff.example.test' }), pageBy(admin.getAllUsers, { query: { role: 'admin' } }, of.users)],
  ['clients', 'clients', tied({ first_name: 'A', user_id: null }), pageBy(admin.getAllUsers, { query: { role: 'client' } }, (d) => d.users.map((u) => ({ id: u.client_id })))],
  ['user search', 'users', tied({ role: 'client', email: 'x@client.example.test' }), pageBy(admin.searchUsers, { query: { query: 'client' } }, of.users)],
  ['jobs', 'careers', tied({ status: 'open' }), pageBy(require('../controllers/careerController').getAllCareers, {}, (d) => d.careers)],
  ['posts', 'blogs', tied({ status: 'published' }), pageBy(require('../controllers/blogController').getAllBlogs, {}, (d) => d.blogs)],
  ['notifications', 'notifications', tied({ user_id: THERAPIST.Asha, message: 'x' }), pageBy(require('../controllers/notificationController').getNotifications, own, (d) => d.notifications)],
  ['events', 'event_pages', tied(), pageBy(require('../controllers/eventPagesController').listAdmin, {}, of.pages)],
  ['parenting pages', 'better_parenting', tied({ status: 'published', menu_order: 1 }), pageBy(require('../controllers/betterParentingController').getAllBetterParenting, {}, of.pages)],
  ['service pages', 'counselling_services', tied({ status: 'published' }), pageBy(require('../controllers/counsellingController').getAllCounsellingServices, {}, (d) => d.services)],
  ['assessments', 'assessments', tied({ status: 'published' }), pageBy(require('../controllers/assessmentsController').getAllAssessments, {}, (d) => d.assessments)],
];

describe('criterion 5: a paged list gives every row once, in the same order each time', () => {
  test.each(LISTS)('%s', async (_name, table, rows, readPage) => {
    db.load({ psychologists: people(), [table]: rows });
    const first = (await follow(readPage, { total: 2400 })).map((r) => r.id);
    expect(first).toHaveLength(2400);
    expect(new Set(first).size).toBe(2400);
    const second = (await follow(readPage, { total: 2400 })).map((r) => r.id);
    expect(second).toEqual(first);
  });

  test('staff bookings by date and pending ones say how many there are', async () => {
    db.load({ psychologists: people(), sessions: tied({ status: 'booked' }) });
    for (const query of [{ sort: 'scheduled_date' }, { status: 'pending' }, { sort: 'scheduled_date', search: 'Asha' }]) {
      expect((await call(session.getAllSessions, { query })).body.data.pagination.total).toBe(2400);
    }
  });

  test('the order people see stays: the id only settles ties', async () => {
    const days = Array.from({ length: 30 }, (_, i) => ({ ...tied()[i], scheduled_date: `2026-10-${String((i % 15) + 1).padStart(2, '0')}` }));
    db.load({ psychologists: people(), sessions: days });
    const dates = (await call(session.getClientSessions, { params: { clientId: CLIENT }, query: { limit: '30' } })).body.data.sessions.map((s) => s.scheduled_date);
    expect(dates).toEqual([...dates].sort().reverse());
  });

  test('group report: every session and payment once', async () => {
    const inMonth = tied({ status: 'completed' });
    db.load({ psychologists: people(), therapist_groups: [], sessions: inMonth, payments: tied({ status: 'paid', amount: 1000 }) });
    const report = await groupReport({ dateFrom: '2026-10-01', dateTo: '2026-10-31' });
    expect(JSON.stringify(report)).toContain('"sales":2400000');
    expect(JSON.stringify(report)).toContain('"sessions":2400');
  });
});

describe('criterion 7: a failed page is an error', () => {
  const READS = [
    ['therapist list', 'sessions', () => call(admin.getTherapistsSummary)],
    ['session statistics', 'sessions', () => call(session.getSessionStats)],
    ['platform analytics', 'users', () => call(superadmin.getPlatformAnalytics)],
    ['packages list', 'sessions', () => call(admin.getPackagesWithRemainingSessions)],
    ['packages list: names of clients', 'clients', () => call(admin.getPackagesWithRemainingSessions)],
    ['packages list: packages', 'packages', () => call(admin.getPackagesWithRemainingSessions)],
    ['labels', 'sessions', () => call(admin.getPackageLabels)],
    ['labels: purchases', 'client_packages', () => call(admin.getPackageLabels)],
    ['a therapist\'s booking details', 'sessions', () => call(admin.getPsychologistBookingDetails, { params: { psychologistId: THERAPIST.Asha } })],
    ['staff bookings by date', 'sessions', () => call(session.getAllSessions, { query: { sort: 'scheduled_date' } })],
    ['pending bookings', 'sessions', () => call(session.getAllSessions, { query: { status: 'pending' } })],
  ];
  test.each(READS)('%s', async (_name, table, read) => {
    // Every request to the table in turn: the first page, the second, the count
    const seed = () => db.load({ ...packages(), users: tied({ role: 'client' }) });
    seed();
    expect((await read()).statusCode).toBe(200);
    // Not counted: how long each session is. Without it the list is whole, and the length empty (5.8).
    // Nor the payment behind each booking: without it the row has no channel and fee (utils/paymentChannel.js).
    // Nor where it was booked: without it the field is empty, never a guess (utils/bookedBy.js, 5.3).
    const besides = ['id, session_type, package_id, duration_minutes', 'id, package_group_id, payment_id', 'id, booked_by, source, payment_id'];
    const counts = (r) => !besides.includes(r.select);
    const asked = db.requests.filter((r) => r.table === table && counts(r)).length;
    expect(asked).toBeGreaterThan(0);
    for (const on of new Set([1, 2, asked].filter((n) => n <= asked))) {
      seed();
      db.fail({ table, on, where: counts });
      const res = await read();
      expect([on, res.statusCode, res.body.success]).toEqual([on, 500, false]);
      await db.quiet(); // the requests still under way
    }
  });

  test('a therapist\'s own sessions: the page, and the "2 of 3" of its packages', async () => {
    const reads = [(r) => r.select.includes('client:clients'), (r) => r.select === 'id, client_id, package_id, scheduled_date, scheduled_time'];
    for (const where of reads) {
      db.load(packages());
      db.fail({ table: 'sessions', where });
      const res = await call(psychologist.getSessions, own);
      expect([res.statusCode, res.body.success]).toEqual([500, false]);
      await db.quiet();
    }
  });

  test('a therapist\'s public figures', async () => {
    db.load({ psychologists: people(), sessions: sessions() });
    db.fail({ table: 'sessions', on: 2, where: (r) => !r.select.includes('rating') });
    await expect(profileStats(THERAPIST.Asha)).rejects.toMatchObject({ code: '57014' });
  });

  test('group report', async () => {
    db.load({ psychologists: people(), therapist_groups: [], sessions: tied(), payments: tied({ status: 'paid', amount: 1000 }) });
    db.fail({ table: 'payments', on: 3 });
    await expect(groupReport({ dateFrom: '2026-10-01', dateTo: '2026-10-31' })).rejects.toMatchObject({ code: '57014' });
  });
});
