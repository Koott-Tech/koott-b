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

describe('the last field emptied, and what was not sent (5.8)', () => {
  const PACKAGES = { package_3_followup: 1800, couple_session: 900, couple_followup: 700 };
  const active = () => sheets().filter((x) => x.is_active);
  const AMOUNTS = { commission_amounts: { individual: 400 } };

  test.each([
    ['alone', { doctor_commission_packages: {} }],
    ['beside empty amounts of Koott', { doctor_commission_packages: {}, commission_amounts: {} }],
    ['beside rates sent as null', { doctor_commission_packages: {}, doctor_commission_first_session: null, doctor_commission_followup: null }],
    ['only rates sent as null', { doctor_commission_followup: null }],
  ])('{} or null is saved: %s', async (_n, body) => {
    await save({ ...NEW, doctor_commission_packages: PACKAGES });
    const res = await save(body);
    expect(res.statusCode).toBe(200);
    expect(active()).toHaveLength(1);
    expect(active()[0].doctor_commission_packages).toEqual('doctor_commission_packages' in body ? {} : PACKAGES);
    if ('doctor_commission_followup' in body) expect(active()[0].doctor_commission_followup).toBeNull();
    if (!body.commission_amounts) expect(active()[0].commission_amounts).toEqual({ individual: 400 });
  });

  test.each([[{}], [{ commission_amounts: {} }], [{ doctor_commission_followup: '', notes: 'x' }], [{ doctor_commission_packages: [] }], [{ doctor_commission_packages: null }]])('a request that holds nothing is still refused: %j', async (body) => {
    expect((await save(body)).statusCode).toBe(400);
    expect(sheets()).toEqual([OLD]);
  });

  test('on a later day the package and couple rates that were not sent go along; {} takes them away', async () => {
    Object.assign(fake.table('doctor_commissions')[0], { doctor_commission_packages: PACKAGES, doctor_commission_individual: 850, doctor_commission_first_session_package: 1500 });
    expect((await save({ ...NEW, doctor_commission_first_session_package: null })).statusCode).toBe(200);
    expect(active()).toEqual([expect.objectContaining({ effective_from: todayIst(), doctor_commission_packages: PACKAGES, doctor_commission_individual: 850, doctor_commission_first_session_package: null })]);
    await save({ ...AMOUNTS, effective_from: '2027-03-01', doctor_commission_packages: {} });
    expect(active()).toEqual([expect.objectContaining({ effective_from: '2027-03-01', doctor_commission_packages: {}, doctor_commission_individual: 850 })]);
  });

  // As the site's form saves: what is not in rates_on_sheet and nobody touched goes back as null.
  describe.each([['the same day', todayIst()], ['a later day', '2027-03-01']])('a rate nobody typed stays empty and pays the same: %s', (_d, effective_from) => {
    const { sessionShare } = require('../utils/sessionCommission');
    const shares = (sheet) => [true, false].map((isFirstSession) => sessionShare({ session_type: 'Individual Session', price: 1000 }, sheet, null, { isFirstSession }).amount);
    test.each([
      ['both typed', 600, 700, ['doctor_commission_first_session', 'doctor_commission_followup'], [600, 700]],
      ['no follow-up rate', 600, null, ['doctor_commission_first_session'], [600, 600]],
      ['only a follow-up rate', null, 700, ['doctor_commission_followup'], [700, 700]],
      ['neither', null, null, [], [550, 550]],
      ['a typed 0', 0, null, ['doctor_commission_first_session'], [550, 550]],
      ['a follow-up rate of 0', null, 0, ['doctor_commission_followup'], [550, 550]],
      ['a follow-up rate above the price', null, 1200, ['doctor_commission_followup'], [1000, 1000]],
    ])('%s', async (_n, first, followup, typed, pays) => {
      fake.reset();
      fake.table('psychologists').push({ id: THERAPIST, first_name: 'Asha', last_name: 'Test', email: 'asha@example.test', individual_session_price: 1000 });
      fake.table('doctor_commissions').push({ ...OLD, effective_from: todayIst(), commission_amounts: { individual: 450 }, doctor_commission_first_session: first, doctor_commission_followup: followup });
      const shown = (await call(finance.getCommissions, { query: { listOnly: 'true' }, user })).body.data.commissions[0];
      expect(shown.rates_on_sheet).toEqual(typed);
      expect(shares(active()[0])).toEqual(pays);
      // A typed rate as it is typed, an empty one as a payout pays it.
      expect([shown.doctor_commission_first_session, shown.doctor_commission_followup]).toEqual([first ?? pays[0], followup ?? pays[1]]);
      const sent = (k) => (shown.rates_on_sheet.includes(k) ? shown[k] : null);
      const res = await save({ effective_from, commission_amounts: shown.commission_amounts, doctor_commission_packages: {}, doctor_commission_first_session: sent('doctor_commission_first_session'), doctor_commission_followup: sent('doctor_commission_followup') });
      expect(res.statusCode).toBe(200);
      const [now] = active();
      expect([now.effective_from, now.doctor_commission_first_session, now.doctor_commission_followup]).toEqual([effective_from, first, followup]);
      expect(shares(now)).toEqual(pays);
    });
  });

  test.each([['no price: the rate that was typed', { doctor_commission_followup: 700 }, null, [700, 700]], ['no rate sheet: null, as a 0 would be sent back as typed', null, 1000, [null, null]]])('shown with %s', async (_n, sheet, individual_session_price, want) => {
    fake.reset();
    fake.table('psychologists').push({ id: THERAPIST, first_name: 'Asha', last_name: 'Test', email: 'asha@example.test', individual_session_price });
    if (sheet) fake.table('doctor_commissions').push({ ...OLD, doctor_commission_first_session: null, ...sheet });
    const shown = (await call(finance.getCommissions, { query: { listOnly: 'true' }, user })).body.data.commissions[0];
    expect([shown.doctor_commission_first_session, shown.doctor_commission_followup]).toEqual(want);
  });

  // Koott's amounts can stand in a column beside a map that lacks them (rows of the old system). The
  // payout falls back to the column, and finance's page cannot show it.
  describe.each([['the same day', '2026-01-01'], ['a later day', '2027-03-01']])("Koott's amounts in the old columns: %s", (_d, effective_from) => {
    const { sessionShare } = require('../utils/sessionCommission');
    const pays = () => [{ session_type: 'Individual Session', price: 1500 }, { session_type: 'Package Session', session_count: 2, package_session_number: 1, price: 2800 }]
      .map((s) => sessionShare(s, active()[0], null, { isFirstSession: true }).amount);
    /** The page's own save (koott-f 4deb07a7): the amounts it was shown, without the emptied ones. */
    const saveShown = async (emptied = []) => {
      const shown = (await call(finance.getCommissions, { query: { listOnly: 'true' }, user })).body.data.commissions[0];
      const commission_amounts = Object.fromEntries(Object.entries(shown.commission_amounts).filter(([k]) => !emptied.includes(k)));
      expect((await save({ effective_from, commission_amounts, doctor_commission_first_session: null, doctor_commission_followup: null })).statusCode).toBe(200);
      return shown.commission_amounts;
    };
    const stored = (row) => {
      fake.reset();
      fake.table('psychologists').push({ id: THERAPIST, first_name: 'Asha', last_name: 'Test', email: 'asha@example.test', individual_session_price: 1500 });
      fake.table('doctor_commissions').push({ ...OLD, commission_amounts: null, doctor_commission_first_session: null, doctor_commission_followup: null, ...row });
    };
    test.each([
      ['the package only in its column', { commission_amounts: { individual: 400 }, commission_amount_package: 700 }, { individual: 400 }, [1100, 1050]],
      ['the single session only in its column', { commission_amounts: { package: 700 }, commission_amount_individual: 400 }, { package: 700 }, [1100, 1050]],
      ['an empty map', { commission_amounts: {}, commission_amount_individual: 400, commission_amount_package: 700 }, {}, [1100, 1050]],
      ['no map: the columns are shown', { commission_amount_individual: 400, commission_amount_package: 700 }, { individual: 400, package: 700 }, [1100, 1050]],
      ['no map and an empty column: it is not shown as 0', { commission_amount_package: 700, commission_percentage: 20 }, { package: 700 }, [0, 1050]],
      ['a map that has 0 beside a column', { commission_amounts: { individual: 0, package: 700 }, commission_amount_individual: 400 }, { individual: 0, package: 700 }, [1500, 1050]],
    ])('untouched, it pays the same: %s', async (_n, row, shows, want) => {
      stored(row);
      expect(pays()).toEqual(want);
      const shown = await saveShown();
      expect(pays()).toEqual(want);
      expect(shown).toEqual(shows);
      expect(active()[0].commission_amounts).toEqual(shows);
    });
    // On the sheet's own day save_therapist_rates (0084) keeps the column.
    if (effective_from !== '2026-01-01') {
      test.each([['in the map', { commission_amounts: { individual: 400, package: 700 } }], ['only in the columns', {}]])('one that was shown and emptied does not come back: %s', async (_n, row) => {
        stored({ commission_amount_individual: 400, commission_amount_package: 700, ...row });
        await saveShown(['individual']);
        expect(active()[0]).toMatchObject({ commission_amounts: { package: 700 }, commission_amount_package: 700 });
        expect(active()[0].commission_amount_individual ?? null).toBeNull();
        expect(pays()).toEqual([0, 1050]); // nothing is entered for a single session: it waits (story 5.8)
      });
    }
  });

  test('when the sheet before cannot be read, nothing is saved', async () => {
    fake.failNext('doctor_commissions', 'select', { code: 'XX000', message: 'made up' });
    expect((await save(NEW)).statusCode).toBe(500);
    expect(sheets()).toEqual([OLD]);
  });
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
