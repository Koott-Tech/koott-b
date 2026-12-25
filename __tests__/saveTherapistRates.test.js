/**
 * A therapist's rate sheet is saved in one step (0082; controllers/financeController.js), and what
 * Finance reads when it was not. The function itself is proven on a database
 * (deploy/local-aws/ratesProof.js); here it is the one of support/fakeSupabase.cjs.
 */
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
jest.mock('../utils/auditLogger', () => ({ logAction: jest.fn(async () => {}), logRequest: jest.fn(async () => {}) }));

const fake = require('./support/fakeSupabase.cjs');
const { call } = require('./support/manyRows.cjs');
const { logAction } = require('../utils/auditLogger');
const { todayIst } = require('../utils/istDate');
const finance = require('../controllers/financeController');

const THERAPIST = '11111111-1111-4111-8111-111111111111';
const OLD = { id: 'old', psychologist_id: THERAPIST, effective_from: '2026-01-01', is_active: true, commission_amounts: { individual: 400 }, doctor_commission_first_session: 500, doctor_commission_followup: 550 };
const user = { id: '22222222-2222-4222-8222-222222222222', role: 'finance', email: 'finance@example.test' };
const save = (body, id = THERAPIST) => call(finance.updateCommissionRate, { method: 'PUT', params: { psychologistId: id }, body, user });
const sheets = () => fake.rows('doctor_commissions');

beforeAll(() => ['log', 'warn', 'error'].forEach((l) => jest.spyOn(console, l).mockImplementation(() => {})));
afterAll(() => jest.restoreAllMocks());
beforeEach(() => { fake.reset(); logAction.mockClear(); fake.table('doctor_commissions').push({ ...OLD }); });

const NEW = { commission_amounts: { individual: 400 }, doctor_commission_first_session: 600, doctor_commission_followup: 700 };

test('a new sheet: one call, the new one is active and the old one ended', async () => {
  const res = await save(NEW);
  expect(res.statusCode).toBe(200);
  expect(res.body.data).toMatchObject({ is_active: true, doctor_commission_followup: 700 });
  expect(sheets()).toEqual([expect.objectContaining({ id: 'old', is_active: false, effective_to: todayIst() }), expect.objectContaining({ effective_from: todayIst(), is_active: true, created_by: user.id })]);
  expect(fake.log.filter((l) => l.op !== 'select').map((l) => l.table)).toEqual(['rpc:save_therapist_rates']);
});

test('saved twice on one day: the same sheet, still active, and what was not sent stays', async () => {
  await save(NEW);
  expect((await save({ commission_amounts: { individual: 400 }, doctor_commission_followup: 800 })).statusCode).toBe(200);
  expect(sheets().filter((s) => s.is_active)).toEqual([expect.objectContaining({ doctor_commission_first_session: 600, doctor_commission_followup: 800 })]);
  expect(sheets()).toHaveLength(2);
});

test('an emptied rate, sent as null, is taken away on the same day; one that is not sent stays (0084)', async () => {
  const PACKAGE = { doctor_commission_first_session_package: 1500, doctor_commission_followup_package: 1600 };
  await save({ ...NEW, ...PACKAGE, doctor_commission_packages: { package_3_followup: 1800 } });
  const res = await save({ commission_amounts: { individual: 400 }, doctor_commission_first_session: 650, doctor_commission_followup: null, doctor_commission_followup_package: null, doctor_commission_packages: {} });
  expect(res.body.data).toMatchObject({ doctor_commission_first_session: 650, doctor_commission_followup: null, doctor_commission_first_session_package: 1500, doctor_commission_followup_package: null, doctor_commission_packages: {} });
  expect(sheets().filter((s) => s.is_active)).toEqual([expect.objectContaining({ doctor_commission_followup: null, doctor_commission_first_session_package: 1500 })]);
});

test('two sheets left active by a save of before 0082: one is active after the next save', async () => {
  fake.table('doctor_commissions').push({ ...OLD, id: 'middle', effective_from: '2026-03-01' });
  await save(NEW);
  expect(sheets().filter((s) => s.is_active)).toEqual([expect.objectContaining({ doctor_commission_followup: 700 })]);
});

test.each([
  ['refused by the database', { code: 'PGRST204', message: 'made up' }, 500, 'RATES_NOT_SAVED', /not saved\. The rates from before still apply/],
  ['an unknown therapist', { code: '23503', message: 'made up' }, 404, 'THERAPIST_NOT_FOUND', /nothing was saved/],
  ['an answer that was lost', { message: 'fetch failed' }, 500, 'RATES_UNKNOWN', /can't tell/],
])('%s: Finance is told so, and nothing is recorded as saved', async (_, error, status, code, words) => {
  fake.failNext('rpc:save_therapist_rates', 'rpc', error);
  const res = await save(NEW);
  expect([res.statusCode, res.body.success, res.body.code]).toEqual([status, false, code]);
  expect(res.body.message).toMatch(words);
  expect(sheets()).toEqual([OLD]);
  expect(logAction).not.toHaveBeenCalled();
});

test.each([
  ['below zero', { ...NEW, doctor_commission_followup: -1 }, THERAPIST],
  ['a day that does not exist', { ...NEW, effective_from: '2027-02-31' }, THERAPIST],
  ['no id', NEW, 'abc'],
])('%s is refused before anything is asked of the database', async (_, body, id) => {
  expect((await save(body, id)).statusCode).toBe(400);
  expect(fake.log.filter((l) => l.op !== 'select')).toEqual([]);
  expect(sheets()).toEqual([OLD]);
});
