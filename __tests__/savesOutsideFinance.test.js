/**
 * Story 5.6, criteria 8 and 9: the job form, expense categories, salary people, saved reports and
 * a client's reschedule request are really saved. The columns the database does not have are named
 * (support/pagedDatabase.cjs), so a save that uses one fails here as it does there; the migration
 * itself is proven on a database (deploy/local-aws/prove.js).
 */
const fs = require('fs');
const path = require('path');

jest.mock('../config/supabase', () => require('./support/pagedDatabase.cjs').mockModule());
const stub = () => require('./support/fakeSupabase.cjs').stubModule();
jest.mock('../utils/emailService', () => stub());
jest.mock('../utils/whatsapp', () => stub());
jest.mock('../utils/meetLinkService', () => stub());
jest.mock('../utils/auditLogger', () => ({ logAction: jest.fn(async () => {}), logRequest: jest.fn(async () => {}) }));

const dayjs = require('dayjs');
const db = require('./support/pagedDatabase.cjs');
const { uuid, THERAPIST, people, call } = require('./support/manyRows.cjs');
const careers = require('../controllers/careerController');
const finance = require('../controllers/financeController');
const marketing = require('../controllers/marketingController');
const admin = require('../controllers/adminController');
const requests = require('../controllers/rescheduleRequestsController');

const clientController = require('./support/journeyApp.cjs').requireWithoutBabel(path.join(__dirname, '../controllers/clientController.js'), require);

jest.setTimeout(30000);
beforeAll(() => ['log', 'warn', 'error'].forEach((l) => jest.spyOn(console, l).mockImplementation(() => {})));
afterAll(() => jest.restoreAllMocks());

/** The columns of a table once every migration has run (deploy/local-aws/compare/schema.json). */
const { tables } = JSON.parse(fs.readFileSync(path.join(__dirname, '../deploy/local-aws/compare/schema.json'), 'utf8'));
const columnsOf = (table) => new Set(tables[table].columns.map((c) => c.name));
/** What a save may not name, given what the code could write. */
const lacking = (table, names) => { const held = columnsOf(table); return names.filter((n) => !held.has(n)); };

const FORM = {
  title: 'Counsellor', slug: '', short_description: 'Work with children', description: 'A long text', location: 'Calicut', employment_type: 'Full-time', department: 'Clinical care', experience_level: 'Senior',
  min_experience_years: 2, max_experience_years: 5, application_email: 'jobs@example.test', application_url: 'https://example.test/apply', is_remote: true, is_featured: true, status: 'open',
  seo_title: 'Job title', seo_description: 'Job text', responsibilities: 'See clients\nWrite notes', requirements: 'A degree', benefits: 'Leave\nTraining',
};
const loadJobs = (rows = []) => { db.load({ careers: rows }); db.missingColumns.careers = lacking('careers', Object.keys(FORM)); };

describe('criterion 8: jobs', () => {
  test('a new job keeps every field of the form, and reads back as typed', async () => {
    loadJobs();
    const made = await call(careers.createCareer, { body: FORM });
    expect(made.statusCode).toBe(201);
    const { data } = (await call(careers.getCareerById, { params: { id: made.body.data.id } })).body;
    expect(data).toMatchObject({ ...FORM, slug: 'counsellor' });
    expect(data.published_at).toBeTruthy();
  });

  test('a changed job does too; one without the new fields looks as before', async () => {
    const old = { id: uuid('job'), title: 'Old', slug: 'old', description: 'Text', status: 'draft', created_at: '2026-01-01T00:00:00+00:00' };
    loadJobs([old]);
    const change = { short_description: 'New line', department: 'Care', is_remote: false, benefits: '' };
    expect((await call(careers.updateCareer, { params: { id: old.id }, body: change })).statusCode).toBe(200);
    expect(db.rows('careers')[0]).toMatchObject({ ...old, ...change });
  });

  test('two jobs of one name get two addresses', async () => {
    loadJobs();
    await call(careers.createCareer, { body: FORM });
    expect((await call(careers.createCareer, { body: { ...FORM, status: 'draft' } })).body.data).toMatchObject({ slug: 'counsellor-1', published_at: null });
  });

  test('search in title, short description and department, and the department filter', async () => {
    const job = (id, more) => ({ id: uuid(id), title: 'x', short_description: null, department: null, status: 'open', created_at: '2026-01-01T00:00:00+00:00', ...more });
    loadJobs([job('a', { title: 'Garden help' }), job('b', { short_description: 'Work in the garden' }), job('c', { department: 'Garden' }), job('d', {})]);
    const found = async (query) => (await call(careers.getAllCareers, { query })).body.data.careers.map((c) => c.id).sort();
    expect(await found({ search: 'garden' })).toEqual([uuid('a'), uuid('b'), uuid('c')].sort());
    expect(await found({ department: 'Garden' })).toEqual([uuid('c')]);
  });
});

describe('criterion 9: the other saves', () => {
  test('an expense category with a description; one under another is refused with a reason', async () => {
    db.load({ expense_categories: [] });
    db.missingColumns.expense_categories = lacking('expense_categories', ['name', 'description', 'parent_category_id', 'is_active']);
    const made = await call(finance.createExpenseCategory, { body: { name: 'Books', description: 'For the library' } });
    expect([made.statusCode, made.body.success]).toEqual([201, true]);
    const { categories } = (await call(finance.getExpenseCategories)).body.data;
    expect(categories.find((c) => c.name === 'Books')).toMatchObject({ description: 'For the library' });
    const under = await call(finance.createExpenseCategory, { body: { name: 'Novels', parent_category_id: uuid('Books') } });
    expect(under.statusCode).toBe(400);
    expect(under.body.message).toMatch(/cannot sit under another category/);
    expect(db.rows('expense_categories').map((c) => c.name)).toEqual(['Books']);
  });

  test('an income entry is saved, and read back with its own columns', async () => {
    db.load({ income_entries: [] });
    db.missingColumns.income_entries = lacking('income_entries', ['name', 'description', 'is_active', 'income_source', 'payment_method', 'reference_number', 'notes']);
    const made = await call(finance.createIncome, { body: { date: '2026-11-02', income_source: 'Workshop', amount: 1200 } });
    expect([made.statusCode, made.body.success]).toEqual([201, true]);
    expect(made.body.data).toMatchObject({ income_source: 'Workshop', amount: 1200 });
  });

  test('a salary person saved twice is one person, with the new title', async () => {
    db.load({ finance_salary_employees: [] });
    for (const designation of ['Trainee', 'Manager']) {
      expect((await call(finance.upsertSalaryEmployee, { body: { employeeId: 'T-001', name: 'Asha Varma', designation } })).statusCode).toBe(200);
    }
    expect(db.rows('finance_salary_employees').map((p) => [p.employee_id, p.designation])).toEqual([['T-001', 'Manager']]);
  });

  test('"Weekly", then "weekly": one report with the later settings; another person\'s is untouched', async () => {
    const other = { id: uuid('other report'), user_id: uuid('someone else'), name: 'Weekly', config: { view: 'theirs' }, updated_at: '2026-10-01T00:00:00+00:00' };
    db.load({ marketing_saved_reports: [other] });
    const save = (name, config) => call(marketing.savedReports, { method: 'POST', body: { name, config } });
    expect((await save('Weekly', { view: 'first' })).statusCode).toBe(200);
    expect((await save('weekly', { view: 'second' })).statusCode).toBe(200);
    const rows = db.rows('marketing_saved_reports');
    expect(rows).toHaveLength(2);
    expect(rows.find((r) => r.id === other.id)).toEqual(other);
    expect((await call(marketing.savedReports)).body.data.reports).toEqual([expect.objectContaining({ name: 'weekly', config: { view: 'second' } })]);
    // The unique rule names an expression, so no save may lean on a conflict of columns
    expect(db.requests.some((r) => r.op === 'upsert')).toBe(false);
  });

  test('two saves of one new name at once: the second changes the report of the first', async () => {
    db.load({ marketing_saved_reports: [] });
    db.fail({ table: 'marketing_saved_reports', op: 'insert', error: { code: '23505', message: 'duplicate key' } });
    db.interrupt(2, () => { db.table('marketing_saved_reports').push({ id: uuid('first'), user_id: uuid('admin'), name: 'Weekly', config: {} }); });
    const res = await call(marketing.savedReports, { method: 'POST', body: { name: 'weekly', config: { view: 'second' } } });
    expect([res.statusCode, res.body.data.report.id, res.body.data.report.config]).toEqual([200, uuid('first'), { view: 'second' }]);
  });

  describe('a reschedule that needs an admin', () => {
    const ADMINS = ['admin 1', 'admin 2'].map((n) => ({ id: uuid(n), role: 'admin', email: `${n.replace(' ', '')}@staff.example.test`, created_at: '2026-01-01T00:00:00+00:00' }));
    const [CLIENT, USER, SESSION] = ['client', 'client user', 'session'].map(uuid);
    const inDays = (n) => dayjs().add(n, 'day').format('YYYY-MM-DD');
    const pending = async () => (await call(admin.getRescheduleRequests, { query: { status: 'pending' } })).body.data;
    beforeEach(async () => {
      db.load({
        users: [...ADMINS, { id: USER, role: 'client', email: 'c@client.example.test' }], psychologists: people().map((p) => ({ ...p, user_id: uuid(`user ${p.first_name}`) })),
        clients: [{ id: CLIENT, user_id: USER, first_name: 'Made', last_name: 'Up', child_name: null, email: null }],
        sessions: [{ id: SESSION, client_id: CLIENT, psychologist_id: THERAPIST.Asha, status: 'booked', scheduled_date: inDays(3), scheduled_time: '10:00:00', reschedule_count: 1, session_type: 'Individual Session', session_count: 1, package_id: null }],
        availability: [5, 6].map((n) => ({ id: uuid(`day ${n}`), psychologist_id: THERAPIST.Asha, date: inDays(n), time_slots: ['10:00', '11:00', '12:00'], is_available: true, created_at: '2026-01-01T00:00:00+00:00' })),
        assessment_sessions: [], psychologist_recurring_blocks: [], slot_locks: [], notifications: [], receipts: [], packages: [],
      });
      db.missingColumns.notifications = lacking('notifications', ['status', 'is_approved', 'metadata', 'user_role']);
    });
    const ask = () => call(clientController.rescheduleSession, { method: 'PUT', params: { sessionId: SESSION }, body: { new_date: inDays(5), new_time: '11:00', psychologist_id: THERAPIST.Asha }, user: { id: USER, role: 'client', client_id: CLIENT, email: 'c@client.example.test' } });

    test('one notice for each admin, under pending; none is left there once one admin approved', async () => {
      const res = await ask();
      expect([res.statusCode, res.body.success]).toEqual([200, true]);
      const waiting = await pending();
      const toAdmins = waiting.filter((n) => ADMINS.some((a) => a.id === n.user_id));
      expect(toAdmins.map((n) => n.user_id).sort()).toEqual(ADMINS.map((a) => a.id).sort());
      const done = await call(requests.handleRescheduleRequest, { method: 'PUT', params: { notificationId: toAdmins[0].id }, body: { action: 'approve' }, user: { ...ADMINS[0] } });
      expect([done.statusCode, done.body.success]).toEqual([200, true]);
      expect(db.rows('sessions')[0]).toMatchObject({ scheduled_date: inDays(5), status: 'rescheduled', reschedule_count: 2 });
      expect(await pending()).toEqual([]);
    });

    test('a first move goes through at once, and the therapist gets a notice of it', async () => {
      db.table('sessions')[0].reschedule_count = 0;
      expect((await ask()).statusCode).toBe(200);
      expect(db.rows('sessions')[0]).toMatchObject({ scheduled_date: inDays(5), status: 'rescheduled' });
      const notices = () => db.rows('notifications').filter((n) => n.user_id === uuid('user Asha')).map((n) => n.title);
      for (let i = 0; i < 100 && !notices().length; i += 1) await new Promise((r) => { setTimeout(r, 20); }); // it is written after the answer
      expect(notices()).toEqual(['Session Rescheduled']);
    });

    test('another request about the same session stays pending', async () => {
      await ask();
      const first = (await pending()).find((n) => n.user_id === ADMINS[0].id);
      db.table('notifications').push({ ...first, id: uuid('another'), message: first.message.replace(inDays(5), inDays(6)) });
      await call(requests.handleRescheduleRequest, { method: 'PUT', params: { notificationId: first.id }, body: { action: 'reject' }, user: { ...ADMINS[0] } });
      expect(db.rows('sessions')[0].status).toBe('booked');
      expect((await pending()).filter((n) => n.user_id === ADMINS[0].id).map((n) => n.id)).toEqual([uuid('another')]);
    });
  });
});
