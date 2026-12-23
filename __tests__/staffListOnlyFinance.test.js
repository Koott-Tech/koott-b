/**
 * Story 5.11: the people of a salary certificate are read from the table only, and only finance,
 * admin and superadmin get them. The real server.js app, a real session cookie per role, made-up
 * people. No network.
 */
jest.mock('dotenv', () => ({ config: () => ({ parsed: {} }) }));
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());

const util = require('util');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const journey = require('./support/journeyApp.cjs');
const fake = require('./support/fakeSupabase.cjs');
const { loadServer, listen, close } = require('./support/serverApp.cjs');
const { STAFF_USER_ROLES } = require('../utils/staffRoles');
const { build } = require('../scripts/finance-check/seed');

const app = loadServer(require);
let srv;
beforeAll(async () => { srv = await listen(app); });
afterAll(() => close(srv));

const { globalCache } = require('../utils/cache');
const logger = require('../utils/logger');

const URL = '/api/finance/settings/salary-employees';
const TABLE = 'finance_salary_employees';
const ALLOWED = ['finance', 'admin', 'superadmin'];
const { finance_salary_employees: PEOPLE } = build(['salary']);
const NEW = { employeeId: 'T-004', name: 'Divya Menon', email: 'divya@example.com', designation: 'Tester', location: 'Kochi, India' };
/** Every word of a name and every address in play here. */
const PRIVATE = /asha|varma|biju|nair|chitra|\bdas\b|divya|menon|@example\.com/i;

const idOf = (role) => `0e2e0000-0000-4000-8000-0000000001${String(STAFF_USER_ROLES.indexOf(role)).padStart(2, '0')}`;
const seed = (people = PEOPLE) => fake.reset({
  ...journey.seedPeople(),
  users: [...journey.seedPeople().users, ...STAFF_USER_ROLES.map((role) => ({ id: idOf(role), email: `${role}@e2e.test`, role, is_active: true, name: `Test ${role}`, password_hash: 'x' }))],
  [TABLE]: people,
});

let ip = 0;
/** One call as a browser of that role sends it; role null: nobody is signed in. */
function call(method, role, body) {
  const r = request(srv)[method](URL).set('Origin', 'http://localhost:3000').set('X-Forwarded-For', `203.0.113.${(ip += 1) % 250}`);
  if (role) {
    const userId = { client: journey.IDS.user, psychologist: journey.IDS.therapist }[role] || idOf(role);
    r.set('Cookie', `koott_session=${jwt.sign({ userId, role, iat_ms: Date.now(), jti: `${role}-${ip}` }, process.env.JWT_SECRET, { expiresIn: '1h' })}`);
  }
  return body ? r.send(body) : r;
}

/** Everything written while fn runs: by the logger, as on the server, and to console.* itself. */
async function written(fn) {
  const cap = logger.capture();
  logger.installConsoleBridge();
  const raw = [];
  ['log', 'info', 'warn', 'error', 'debug'].forEach((m) => {
    const bridged = console[m];
    console[m] = (...args) => { raw.push(util.inspect(args, { depth: 10 })); bridged(...args); };
  });
  try {
    await fn();
    await journey.settle();
  } finally {
    logger.removeConsoleBridge();
    cap.restore();
  }
  return `${cap.text()}\n${raw.join('\n')}`;
}

const quiet = {};
beforeEach(() => {
  seed();
  globalCache.clear();
  ['log', 'info', 'warn', 'error'].forEach((m) => { quiet[m] = jest.spyOn(console, m).mockImplementation(() => {}); });
});
afterEach(() => Object.values(quiet).forEach((s) => s.mockRestore()));

const EVERY_ROLE = ['client', 'psychologist', ...STAFF_USER_ROLES];
const TABLE_OF_ROLES = [[null, 401], ...EVERY_ROLE.map((role) => [role, ALLOWED.includes(role) ? 200 : 403])];

describe('who gets the list', () => {
  test.each(TABLE_OF_ROLES)('GET as %s: %i', async (role, status) => {
    const res = await call('get', role);
    expect(res.status).toBe(status);
    if (status !== 200) { expect(res.text).not.toMatch(PRIVATE); return; }
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body.data).toEqual({
      employees: [
        { id: PEOPLE[0].id, employeeId: 'T-001', name: 'Asha Varma', email: 'asha@example.com', designation: 'Tester', location: 'Calicut, India' },
        { id: PEOPLE[1].id, employeeId: 'T-002', name: 'Biju Nair', email: '', designation: 'Tester', location: 'Calicut, India' },
      ],
      source: 'database',
    });
  });

  test.each(TABLE_OF_ROLES)('POST as %s: %i', async (role, status) => {
    const res = await call('post', role, NEW);
    expect(res.status).toBe(status);
    expect(fake.rows(TABLE).length).toBe(status === 200 ? 4 : 3);
    if (status !== 200) { expect(res.text).not.toMatch(PRIVATE); return; }
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body.data).toEqual({ employee: { ...NEW, id: expect.any(String) } });
  });
});

describe('the list is what the table holds, and nothing else', () => {
  test('an empty table: an empty list', async () => {
    seed([]);
    const res = await call('get', 'finance');
    expect([res.status, res.body.data]).toEqual([200, { employees: [], source: 'database' }]);
  });

  test.each([
    ['the table is not there', { code: '42P01', message: `relation "public.${TABLE}" does not exist` }],
    ['PostgREST does not know it', { code: 'PGRST205', message: `Could not find the table 'public.${TABLE}' in the schema cache` }],
    ['the database does not answer', { code: '', message: 'TypeError: fetch failed' }],
  ])('%s: an error, and no list', async (_, error) => {
    fake.failNext(TABLE, 'select', error);
    const res = await call('get', 'finance');
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ success: false, message: 'Internal server error while fetching salary employees', error: null, statusCode: 400, code: 'INTERNAL_ERROR' });
    expect(res.headers['cache-control']).toBe('no-store');
  });
});

describe('saving', () => {
  test('a known id changes that person only, and makes them active again', async () => {
    const res = await call('post', 'finance', { employeeId: 'T-003', name: 'Chitra Das', email: '', designation: 'Lead' });
    expect(res.body.data.employee).toEqual({ id: PEOPLE[2].id, employeeId: 'T-003', name: 'Chitra Das', email: '', designation: 'Lead', location: 'Calicut, India' });
    expect(fake.rows(TABLE)).toEqual([PEOPLE[0], PEOPLE[1], expect.objectContaining({ id: PEOPLE[2].id, is_active: true, designation: 'Lead' })]);
  });

  test('two people add the same id at once, where the database takes an id once: the second save changes that row', async () => {
    const { supabaseAdmin } = require('../config/supabase');
    const from = supabaseAdmin.from.bind(supabaseAdmin);
    let calls = 0;
    const spy = jest.spyOn(supabaseAdmin, 'from').mockImplementation((name) => {
      if (name === TABLE && (calls += 1) === 2) { // the insert: the other one was a moment faster
        seed([...PEOPLE, { id: 'the-other', employee_id: 'T-004', name: 'Divya Menon', designation: 'Lead', is_active: true }]);
        fake.failNext(TABLE, 'insert', { code: '23505', message: 'duplicate key value violates unique constraint' });
      }
      return from(name);
    });
    try {
      const res = await call('post', 'finance', NEW);
      expect([res.status, res.body.data?.employee]).toEqual([200, { ...NEW, id: 'the-other' }]);
      expect(fake.rows(TABLE).filter((r) => r.employee_id === 'T-004').map((r) => r.designation)).toEqual(['Tester']);
      expect(calls).toBe(3);
    } finally {
      spy.mockRestore();
    }
  });

  test('the same name with another id is another person', async () => {
    await call('post', 'finance', { employeeId: 'T-005', name: 'Asha Varma' });
    expect(fake.rows(TABLE).filter((r) => r.name === 'Asha Varma').map((r) => r.employee_id)).toEqual(['T-001', 'T-005']);
  });
});

describe('no name and no address is written down', () => {
  const row = 'Failing row contains (T-004, Divya Menon, divya@example.com)';
  test('not in a log line, whether it works, is refused or fails', async () => {
    const text = await written(async () => {
      const codes = [];
      codes.push((await call('get', 'finance')).status, (await call('get', 'marketing')).status);
      codes.push((await call('post', 'finance', NEW)).status, (await call('post', 'client', NEW)).status, (await call('post', null, NEW)).status);
      codes.push((await call('post', 'finance', { ...NEW, email: 'divya@example.com, asha@example.com' })).status);
      fake.failNext(TABLE, 'select', { code: 'XX001', message: row, details: row });
      codes.push((await call('get', 'finance')).status);
      fake.failNext(TABLE, 'update', { code: '23514', message: row, details: row });
      const failed = await call('post', 'finance', NEW);
      codes.push(failed.status);
      expect(failed.text).not.toMatch(PRIVATE);
      fake.failNext('audit_logs', 'insert', { code: '23514', message: 'no room' });
      codes.push((await call('post', 'finance', NEW)).status);
      expect(codes).toEqual([200, 403, 200, 403, 401, 400, 500, 500, 200]);
    });
    expect(text).toMatch(/XX001[\s\S]*23514/); // the error is still named
    expect(text).not.toMatch(PRIVATE);
  });

  test('not in the audit row: it says which employee id, and who saved it', async () => {
    await call('post', 'finance', NEW);
    await journey.settle();
    const [saved] = fake.rows('audit_logs').filter((r) => r.action === 'FINANCE_SALARY_EMPLOYEE_SAVED');
    expect(saved).toMatchObject({ details: { employee_id: 'T-004' }, user_email: 'finance@e2e.test' });
    expect(JSON.stringify(fake.rows('audit_logs'))).not.toMatch(PRIVATE);
  });
});
