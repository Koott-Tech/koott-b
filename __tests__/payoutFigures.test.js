/**
 * What a session pays, over every combination of plan, place, group, cancelled, moved, typed, paid and
 * old, with fixed amounts. The first amount is what was paid before there was a setting for the couple's
 * rate. A second one stands only where that is meant to differ: a next session of a package whose number
 * and number of sessions were never written (it paid as a single session, or a whole package's amount),
 * and where neither a rate nor Koott's part is entered: null, its payout waits (story 5.8).
 */
jest.mock('../config/supabase', () => require('./support/pagedDatabase.cjs').mockModule());
jest.mock('../utils/auditLogger', () => ({ logAction: jest.fn(async () => {}), logRequest: jest.fn(async () => {}) }));
const { call, quiet } = require('./support/financeCalls.cjs');
const seed = require('../scripts/finance-check/seed');
const { id } = seed;
const T = { id: id('therapist F'), first_name: 'F', last_name: 'F', email: 'f@example.test', is_active: true };
const SHEET = { doctor_commission_first_session: 605, doctor_commission_followup: 505, commission_amounts: { individual: 400 }, doctor_commission_packages: {
  couple_session: 905, couple_followup: 705, package_4_first_session: 2600, package_4_followup: 2200, package_8_first_session: 4500, package_8_followup: 4000,
  couple_package_4_first_session: 4300, couple_package_4_followup: 3800, couple_package_8_first_session: 8500, couple_package_8_followup: 7200 } };
const plans = [['c1','couple',1],['i4','package_4',4],['i8','package_8',8],['c4','couple_package_4',4],['c8','couple_package_8',8]].map(([k,t,n]) => ({ id: id('plan '+k), psychologist_id: T.id, package_type: t, session_count: n, price: n * 1500 }));
const D = { dateFrom: '2026-12-01', dateTo: '2026-12-31' };
/** What the page of one therapist says of each session: [amount, 'Couple' or not, why]; v = nothing is due. */
async function run(list, { changes = null, opened = null, rows = [], sheet = SHEET } = {}) {
  jest.resetModules();
  jest.useFakeTimers({ now: new Date('2026-12-20T12:00:00+05:30'), doNotFake: ['nextTick','setImmediate','clearImmediate','queueMicrotask','setTimeout','clearTimeout','setInterval','clearInterval'] });
  const db = require('./support/pagedDatabase.cjs');
  const ss = list.map((o, i) => seed.session('f'+i, { psychologist_id: T.id, client_id: id('client f'), ...seed.on('2026-12-0'+(i+1)), booked_by: 'website', ...o }));
  db.load({ psychologists: [T], sessions: ss, users: [], payouts: [], packages: plans, clients: [{ id: id('client f'), first_name: 'A', last_name: 'B', created_at: '2026-01-05T10:00:00+05:30' }], payments: [], refund_requests: [], audit_logs: [],
    commission_history: rows.map((r) => ({ id: id('h'+r.n), session_id: ss[r.n].id, psychologist_id: T.id, payment_status: 'paid', notes: null, ...r })),
    doctor_commissions: [seed.rate(T, sheet)], ...(opened && { old_system_handover: [{ opened_at: opened, razorpay_held: null }] }),
    ...(changes && { app_settings: [{ key: 'couple_rate', value: { changes }, updated_at: changes.at(-1).at }] }) });
  const f = require('../controllers/financeController');
  const r = await call(f.getDoctorFinanceProfile, { params: { psychologistId: T.id }, query: D });
  if (r.status !== 200) throw new Error(`status ${r.status}`);
  const shown = ss.map((s) => r.data.sessions.find((y) => y.session_id === s.id));
  return {
    amounts: shown.map((x) => (x ? `${x.doctor_amount}${x.payout_status === 'void' ? 'v' : ''}` : '-')).join(' '),
    couple: shown.map((x) => Boolean(x?.is_couple)),
    reasons: shown.map((x) => x?.rate_reason),
  };
}
const P = (k, n, over = {}) => { const c = k[0] === 'c'; const N = +k[1]; return { session_type: c ? 'couple' : 'Package Session', package_id: id('plan '+k), package_group_id: id('g'+k), session_count: N, package_session_number: n, price: n === 1 ? N * 1500 : 0, ...over }; };
const L = (k, over = {}) => P(k, 2, { session_count: 1, package_session_number: null, ...over });
const S = (t, over = {}) => ({ session_type: t, package_id: id('plan c1'), price: 2500, ...over });
const OFF = { changes: [{ on: false, at: '2026-11-30T00:00:00Z', by: null }] };
const NOG = { package_group_id: null };
const OLD = { opened: '2026-12-25T00:00:00+05:30' };
const paid = (n, a, k) => ({ n, session_amount: a, commission_amount: k });
const cases = [];
for (const k of ['i4','i8','c4','c8']) for (const [sn, st] of [['', {}], [' off', OFF]]) {
  cases.push([`${k}${sn} whole`, [P(k,1),P(k,2),P(k,3),P(k,4)], st]);
  cases.push([`${k}${sn} one loose`, [P(k,1),L(k),P(k,3),P(k,4)], st]);
  cases.push([`${k}${sn} no group, counted`, [P(k,1,NOG),P(k,2,NOG)], st]);
  cases.push([`${k}${sn} no group, loose`, [P(k,1,{...NOG, session_count:1, package_session_number:null}), L(k,NOG)], st]);
  cases.push([`${k}${sn} first cancelled, next loose`, [P(k,1,{status:'cancelled'}), L(k), P(k,3)], st]);
  cases.push([`${k}${sn} first cancelled, next numbered 1 (what grouping writes)`, [P(k,1,{status:'cancelled'}), P(k,1,{price:0}), P(k,3)], st]);
  cases.push([`${k}${sn} middle cancelled, loose`, [P(k,1),P(k,2,{status:'cancelled'}),L(k)], st]);
  cases.push([`${k}${sn} loose moved, no-show`, [P(k,1),L(k,{status:'no_show', scheduled_date:'2026-12-09'})], st]);
  cases.push([`${k}${sn} paid rows`, [P(k,1),L(k),P(k,3)], { ...st, rows: [paid(0,1500,333), paid(1,0,-777), paid(2,1500,444)] }]);
  cases.push([`${k}${sn} paid, amount null, priced`, [P(k,1),L(k,{price:1200})], { ...st, rows: [paid(1,null,300)] }]);
  cases.push([`${k}${sn} typed`, [P(k,1),L(k,{therapist_commission:811})], { ...st, rows: [{ ...paid(1,1000,189), payment_status:'pending', notes:'MANUAL_COMMISSION_EDIT' }] }]);
  cases.push([`${k}${sn} system row pending`, [P(k,1),L(k)], { ...st, rows: [{ ...paid(1,0,0), payment_status:'pending' }] }]);
  cases.push([`${k}${sn} old`, [P(k,1),L(k),P(k,3)], { ...st, ...OLD }]);
}
for (const [sn, st] of [['', {}], [' off', OFF], [' old', OLD], [' old off', { ...OLD, ...OFF }]]) {
  cases.push([`singles${sn}`, [S('Individual Session'), S('couple'), S('Individual Session', { booked_by: 'staff' }), { session_type: 'Individual Session', price: 1000 }], st]);
  cases.push([`single couple plan with a group${sn}`, [S('Individual Session', { package_group_id: id('gx') }), S('couple', { package_group_id: id('gx2') })], st]);
  cases.push([`plan sessions${sn}`, [1,2,3].map((n) => ({ session_type: 'Individual Session', price: 1300, package_id: null, package_group_id: id('gp'), package_session_number: n })), st]);
}

const FIGURES = {
  'i4 whole': ['950 550 550 550'],
  'i4 one loose': ['950 0 550 550', '950 550 550 550'],
  'i4 no group, counted': ['950 550'],
  'i4 no group, loose': ['6000 0', 'null null'],
  'i4 first cancelled, next loose': ['0v 0 550', '0v 950 550'],
  'i4 first cancelled, next numbered 1 (what grouping writes)': ['0v 950 550'],
  'i4 middle cancelled, loose': ['950 0v 0', '950 0v 550'],
  'i4 loose moved, no-show': ['950 0', '950 550'],
  'i4 paid rows': ['1167 777 1056'],
  'i4 paid, amount null, priced': ['950 1200'],
  'i4 typed': ['950 811'],
  'i4 system row pending': ['950 0', '950 550'],
  'i4 old': ['950 0 550', '950 null 550'],
  'i8 whole': ['1000 500 500 500'],
  'i8 one loose': ['1000 0 500 500', '1000 500 500 500'],
  'i8 no group, counted': ['1000 500'],
  'i8 no group, loose': ['12000 0', 'null null'],
  'i8 first cancelled, next loose': ['0v 0 500', '0v 1000 500'],
  'i8 first cancelled, next numbered 1 (what grouping writes)': ['0v 1000 500'],
  'i8 middle cancelled, loose': ['1000 0v 0', '1000 0v 500'],
  'i8 loose moved, no-show': ['1000 0', '1000 500'],
  'i8 paid rows': ['1167 777 1056'],
  'i8 paid, amount null, priced': ['1000 1200'],
  'i8 typed': ['1000 811'],
  'i8 system row pending': ['1000 0', '1000 500'],
  'i8 old': ['1000 0 500', '1000 null 500'],
  'c4 whole': ['1450 950 950 950'],
  'c4 one loose': ['1450 705 950 950', '1450 950 950 950'],
  'c4 no group, counted': ['1450 950'],
  'c4 no group, loose': ['905 705'],
  'c4 first cancelled, next loose': ['0v 905 950', '0v 1450 950'],
  'c4 first cancelled, next numbered 1 (what grouping writes)': ['0v 1450 950'],
  'c4 middle cancelled, loose': ['1450 0v 705', '1450 0v 950'],
  'c4 loose moved, no-show': ['1450 705', '1450 950'],
  'c4 paid rows': ['1167 777 1056'],
  'c4 paid, amount null, priced': ['1450 900'],
  'c4 typed': ['1450 811'],
  'c4 system row pending': ['1450 705', '1450 950'],
  'c4 old': ['1450 905 950'],
  'c8 whole': ['2200 900 900 900'],
  'c8 one loose': ['2200 705 900 900', '2200 900 900 900'],
  'c8 no group, counted': ['2200 900'],
  'c8 no group, loose': ['905 705'],
  'c8 first cancelled, next loose': ['0v 905 900', '0v 2200 900'],
  'c8 first cancelled, next numbered 1 (what grouping writes)': ['0v 2200 900'],
  'c8 middle cancelled, loose': ['2200 0v 705', '2200 0v 900'],
  'c8 loose moved, no-show': ['2200 705', '2200 900'],
  'c8 paid rows': ['1167 777 1056'],
  'c8 paid, amount null, priced': ['2200 900'],
  'c8 typed': ['2200 811'],
  'c8 system row pending': ['2200 705', '2200 900'],
  'c8 old': ['2200 905 900'],
  'singles': ['905 705 705 505'],
  'single couple plan with a group': ['905 705'],
  'plan sessions': ['605 505 505'],
  'singles off': ['905 705 705 505', '605 505 705 505'],
  'single couple plan with a group off': ['905 705'],
  'plan sessions off': ['605 505 505'],
  'singles old': ['605 905 505 505'],
  'single couple plan with a group old': ['605 905'],
  'plan sessions old': ['605 505 505'],
  'singles old off': ['605 905 505 505'],
  'single couple plan with a group old off': ['605 905'],
  'plan sessions old off': ['605 505 505'],
};
const WITHOUT_NUMBER = /one loose|next loose|middle cancelled, loose|loose moved, no-show|system row pending/;
const byName = new Map(cases.map(([name, ...rest]) => [name, rest]));

beforeAll(quiet);
afterEach(() => jest.useRealTimers());

test.each(cases.filter(([name]) => FIGURES[name]))('%s: as before, or repaired', async (name, list, state) => {
  const [before, now = before] = FIGURES[name];
  expect((await run(list, state)).amounts).toBe(now);
});

test('only a next session without its number differs from before, never a paid one', () => {
  const differs = Object.keys(FIGURES).filter((name) => FIGURES[name].length > 1 && !name.startsWith('singles') && !FIGURES[name][1].includes('null'));
  expect(differs).toHaveLength(20);
  expect(differs.filter((name) => !WITHOUT_NUMBER.test(name) || /paid/.test(name))).toEqual([]);
});

test.each(cases.filter(([name]) => /^[ic]\d off/.test(name)))('%s: a package never follows the setting', async (name, list, state) => {
  const [before, now = before] = FIGURES[name.replace(' off', '')];
  expect((await run(list, state)).amounts).toBe(now);
});

const OFF_TEXT = 'Couple, paid at the one-person rate: the couple’s rate was off when this was booked.';
const OLD_TEXT = 'Couple, paid at the one-person rate, as in the old system.';
const NONE_TEXT = 'Couple, paid at the one-person rate: the therapist has no couple’s rate.';
test.each([
  ['singles', [null, null, null, null]],
  ['singles off', [OFF_TEXT, OFF_TEXT, null, null]],
  ['singles old', [OLD_TEXT, null, OLD_TEXT, null]],
  ['single couple plan with a group off', [null, null]],
  ['c4 off no group, loose', [null, null]],
  ['i4 whole', [null, null, null, null]],
])('%s: Finance reads why a couple is paid one person\'s rate', async (name, reasons) => {
  const got = await run(...byName.get(name));
  expect(got.reasons).toEqual(reasons);
  reasons.forEach((reason, i) => reason && expect(got.couple[i]).toBe(true));
});

test('no reason beside an amount that was typed, or where nothing is due', async () => {
  const typed = S('couple', { therapist_commission: 811 });
  const got = await run([typed, S('couple'), S('couple', { status: 'cancelled' })],
    { ...OFF, rows: [{ ...paid(1, 1500, 700), payment_status: 'pending', notes: 'MANUAL_COMMISSION_EDIT' }] });
  expect(got.reasons).toEqual([null, null, null]);
});

test('a therapist without a couple\'s rate: the reason says so', async () => {
  const got = await run([S('couple'), S('Individual Session')], { sheet: { ...SHEET, doctor_commission_packages: {} } });
  expect(got.amounts).toBe('605 505');
  expect(got.reasons).toEqual([NONE_TEXT, NONE_TEXT]);
});

test('the reason stands only beside an amount that is the one-person rate', async () => {
  // A row settled at another amount, and one settled at that rate.
  const settled = await run([S('couple'), S('couple')], { ...OFF, rows: [paid(0, 2500, 1600), paid(1, 2500, 1995)] });
  expect(settled.amounts).toBe('900 505');
  expect(settled.reasons).toEqual([null, OFF_TEXT]);
  // A sheet without one person's rates pays the price less Koott's part.
  const bare = await run([S('couple')], { ...OFF, sheet: { ...SHEET, doctor_commission_first_session: null, doctor_commission_followup: null } });
  expect(bare.amounts).toBe('2100');
  expect(bare.reasons).toEqual([null]);
});
