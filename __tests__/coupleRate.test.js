/**
 * Finance's setting for the couple's rate (story 5.8): who may, what it answers, and that no change is
 * ever lost. What it pays: coupleFollowup.test.js; two at once on real Postgres: deploy/local-aws/guardsCouple.js.
 */
jest.mock('../config/supabase', () => require('./support/pagedDatabase.cjs').mockModule());
jest.mock('../utils/auditLogger', () => ({ logAction: jest.fn(async () => {}), logRequest: jest.fn(async () => {}) }));
const db = require('./support/pagedDatabase.cjs');
const { call, clockAt, quiet, finance } = require('./support/financeCalls.cjs');
const { getCoupleRate, putCoupleRate } = require('../controllers/coupleRateController');
const { setCoupleRate, coupleRateChanges, wasOn } = require('../utils/coupleRate');
const auditLogger = require('../utils/auditLogger');

const NOW = '2026-12-20T06:30:00.000Z';
const put = (body) => call(putCoupleRate, { body });

beforeAll(quiet);
beforeEach(() => { db.load({ app_settings: [], users: [{ id: finance.id, name: 'Asha Finance', email: finance.email, role: 'finance' }] }); clockAt(NOW); auditLogger.logAction.mockClear(); });
afterAll(() => { jest.useRealTimers(); jest.restoreAllMocks(); });

test('never touched: on, by nobody', async () => {
  expect(await call(getCoupleRate)).toMatchObject({ status: 200, data: { on: true, changed_at: null, changed_by: null, changes: [], old_system_until: null } });
});

test('off, then on: who and when, the newest first, and each in the audit log', async () => {
  expect(await put({ on: false })).toMatchObject({ status: 200, message: 'Saved. It counts for sessions booked from now on.', data: { on: false, changed_at: NOW, changed_by: 'Asha Finance' } });
  const on = await put({ on: true });
  // In the same millisecond: the order stays known.
  expect(on.data.changes).toEqual([{ on: true, at: '2026-12-20T06:30:00.001Z', by: 'Asha Finance' }, { on: false, at: NOW, by: 'Asha Finance' }]);
  expect((await call(getCoupleRate)).data).toEqual(on.data);
  expect(db.rows('app_settings')[0]).toMatchObject({ key: 'couple_rate', updated_by: finance.id });
  expect(auditLogger.logAction.mock.calls.map(([a]) => [a.action, a.userId, a.details])).toEqual([
    ['FINANCE_COUPLE_RATE_CHANGED', finance.id, { on: false, from: NOW }], ['FINANCE_COUPLE_RATE_CHANGED', finance.id, { on: true, from: '2026-12-20T06:30:00.001Z' }]]);
});

test('set to what it is: nothing is written', async () => {
  expect(await put({ on: true })).toMatchObject({ status: 200, message: 'Nothing was changed.', data: { on: true, changes: [] } });
  expect(db.rows('app_settings')).toEqual([]);
  expect(auditLogger.logAction).not.toHaveBeenCalled();
});

test.each([[{}], [{ on: 'false' }], [{ on: 0 }], [{ on: null }]])('%j is refused', async (body) => {
  expect(await put(body)).toMatchObject({ status: 400, message: 'Choose on or off.', code: 'ON_OR_OFF' });
  expect(db.rows('app_settings')).toEqual([]);
});

describe('a list that was deleted: on, and the log says it once', () => {
  const GONE = 'The setting for the couple\'s rate (app_settings, couple_rate) was changed before and is now gone. It counts as on, also for sessions booked while it was off. Its changes are in the audit log.';
  const said = () => console.error.mock.calls.filter(([t]) => t === GONE).length;
  const logged = { id: 'e1', action: 'FINANCE_COUPLE_RATE_CHANGED' };
  const fresh = () => { let m; jest.isolateModules(() => { m = require('../utils/coupleRate'); }); return m.coupleRateChanges; };
  beforeEach(() => console.error.mockClear());

  test('changed before, then deleted: said once, and once more when it is deleted again', async () => {
    const read = fresh();
    db.load({ app_settings: [{ key: 'couple_rate', value: { changes: [{ on: false, at: NOW, by: 'a' }] }, updated_at: NOW }], audit_logs: [logged] });
    expect(await read()).toHaveLength(1);
    const [row] = db.table('app_settings').splice(0);
    for (let i = 0; i < 3; i += 1) expect(await read()).toEqual([]);
    expect(said()).toBe(1);
    db.table('app_settings').push(row);
    await read();
    db.table('app_settings').splice(0);
    await read(); await read();
    expect(said()).toBe(2);
  });

  test('never set: nothing is said', async () => {
    db.load({ app_settings: [], audit_logs: [{ ...logged, action: 'another' }] });
    const read = fresh();
    await read(); await read();
    expect(said()).toBe(0);
  });

  test('the audit log cannot be read: the setting is still answered, and it is looked up at the next read', async () => {
    db.load({ app_settings: [], audit_logs: [logged] });
    const read = fresh();
    db.fail({ table: 'audit_logs', on: 1 });
    expect(await read()).toEqual([]);
    expect(said()).toBe(0);
    expect(await read()).toEqual([]);
    expect(said()).toBe(1);
  });
});

test('someone else saved in between: theirs stays, and this one comes after it', async () => {
  await setCoupleRate(false, 'a');
  await setCoupleRate(true, 'b');
  const between = async () => { // as another koott-b
    const row = db.table('app_settings')[0];
    row.value = { changes: [...row.value.changes, { on: false, at: '2026-12-20T06:31:00.000Z', by: 'c' }, { on: true, at: '2026-12-20T06:32:00.000Z', by: 'd' }] };
    row.updated_at = '2026-12-20T06:32:00.000Z';
  };
  db.interrupt(2, between); // after it was read, before it is written
  expect(await setCoupleRate(false, 'e')).toMatchObject({ changed: true });
  expect((await coupleRateChanges()).map((c) => c.by)).toEqual(['a', 'b', 'c', 'd', 'e']);
  expect((await coupleRateChanges()).at(-1).at).toBe('2026-12-20T06:32:00.001Z');
});

test('a database that fails: nothing is said to be saved', async () => {
  db.fail({ table: 'app_settings', op: 'insert' });
  expect(await put({ on: false })).toMatchObject({ status: 500, message: 'Could not save this setting. Please try again.' });
  db.fail({ table: 'app_settings', on: 1 });
  expect(await call(getCoupleRate)).toMatchObject({ status: 500, message: 'Could not load this setting. Please try again.' });
});

test('from its own moment on, not before; without a time of booking as before any change', () => {
  const changes = [{ on: false, at: NOW }, { on: true, at: '2026-12-21T00:00:00.000Z' }];
  expect(['2026-12-20T06:29:59.999999Z', '2026-12-20T12:00:00+05:30', '2026-12-20T23:59:59Z', '2026-12-21T00:00:00+00:00', null].map((at) => wasOn(changes, at))).toEqual([true, false, false, true, true]);
});
