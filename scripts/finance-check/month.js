/**
 * One therapist's December 2026, compared with the figures a second person worked out by hand from
 * the rates and the sessions, without the code (story 5.5). The rows are seed.js, part `month`.
 * The jest suite and run.js both ask these questions, on 20 December.
 *
 *   QUESTIONS            [[name, handler, { query, params, body }], …], to be asked in this order
 *   compare(answers)     answers is { name: { status, body } } → [[what, got, want], …]
 */
const { id } = require('./seed');

const MEERA = id('therapist Meera');
const KIRAN = id('therapist Kiran');
const key = (n) => id(`session month1 ${n}`);
const DUE = Array.from({ length: 11 }, (_, i) => key(i + 1));
const RANGE = { dateFrom: '2026-12-01', dateTo: '2026-12-31' };
const lists = (name) => [
  [`${name} pending`, 'getPendingPayouts', { query: { ...RANGE, psychologistId: MEERA } }],
  [`${name} completed`, 'getDoctorPayouts', { query: { ...RANGE, status: 'completed', psychologistId: MEERA } }],
];
const typed = (sessionId, koott) => ['updateSessionCommission', { params: { sessionId }, body: { commission_amount: koott } }];
const pay = (psychologistId, sessionIds) => ['markPayoutAsPaid', { body: { psychologist_id: psychologistId, sessionIds } }];

const QUESTIONS = [
  ['typed', ...typed(key(11), 250)],
  ...lists('before'),
  ['profile', 'getDoctorFinanceProfile', { params: { psychologistId: MEERA }, query: RANGE }],
  ['pay', ...pay(MEERA, DUE)],
  ...lists('after'),
  ['again', ...pay(MEERA, DUE)],
  ['typed paisa', ...typed(id('session month1 paisa'), 265.45)],
  ['pay paisa', ...pay(KIRAN, [id('session month1 paisa')])],
];

// price, therapist, Koott of sessions 1 to 14
const individual = [1000, 600, 400];
const SESSIONS = [
  individual, individual, individual, [500, 500, 0], [1500, 900, 600], [1500, 900, 600], [1500, 900, 600],
  [666.67, 900, -233.33], [666.67, 900, -233.33], [666.66, 900, -233.34], [1000, 750, 250], individual, [1000, 0, 0], individual,
];
const pick = (o, keys) => keys.map((k) => o?.[k]);
const inOrder = (rows, columns) => SESSIONS.map((_, i) => rows.find((r) => r.session_id === key(i + 1))).map((r) => (r ? pick(r, columns) : null));

/** The receipt's lines, as the payouts page makes them from the sessions still due. */
function receipt(sessions) {
  const lines = new Map();
  for (const s of sessions) {
    const type = s.session_type.includes('package') ? `Package ${s.is_package_first_for_client && !(s.package_session_number > 1) ? 'First Session' : 'Follow Up'}` : `Individual ${s.is_first_session ? 'First Session' : 'Follow Up'}`;
    const name = `${type} ${s.doctor_wallet}`;
    lines.set(name, (lines.get(name) || 0) + 1);
  }
  return Object.fromEntries([...lines].sort(([a], [b]) => a.localeCompare(b)));
}

function compare(answers) {
  const data = (name) => answers[name].body.data;
  const row = (name) => data(name).payouts[0];
  const { summary, sessions } = data('profile');
  const due = row('before pending').session_details;
  const LIST = ['session_amount', 'doctor_wallet', 'company_commission'];
  return [
    ['Pending', pick(row('before pending'), ['total_sessions', 'completed_sessions', 'upcoming_sessions', 'pending_payout_amount', 'total_company_commission', 'not_due_payout', 'profile_company_earnings', 'profile_gross_revenue', 'can_mark_paid']), [12, 11, 1, 8450, 2550, 600, 2950, 12000, true]],
    ['Pending, session by session', inOrder(due, LIST), SESSIONS.map((s, i) => (i < 12 ? s : null))],
    ['Completed', pick(row('before completed'), ['total_sessions', 'total_doctor_wallet', 'total_company_commission']), [1, 600, 400]],
    ['profile', pick(summary, ['completed_sessions', 'no_show_sessions', 'upcoming_sessions', 'cancelled_sessions', 'payout_paid', 'payout_pending', 'payout_not_due', 'doctor_earnings', 'company_earnings']), [11, 1, 1, 1, 600, 8450, 600, 9650, 3350]],
    // By hand 13,000: the cancelled session's price of 1,000 is in this figure, as on the live site.
    ['profile, gross with the cancelled session', summary.gross_revenue, 13000 + 1000],
    ['profile, session by session', inOrder(sessions, ['session_amount', 'doctor_amount', 'company_amount']), SESSIONS],
    ['the receipt', receipt(due.filter((s) => s.payout_status === 'pending')), { 'Individual Follow Up 500': 1, 'Individual Follow Up 600': 3, 'Individual Follow Up 750': 1, 'Package First Session 900': 2, 'Package Follow Up 900': 4 }],
    ['Mark as paid', pick(data('pay'), ['session_count', 'total_doctor_wallet', 'tds_amount', 'net_payout', 'total_commission']), [11, 8450, 845, 7605, 2550]],
    ['after: Pending', pick(row('after pending'), ['pending_payout_amount', 'not_due_payout', 'can_mark_paid']), [0, 600, false]],
    ['after: Completed', pick(row('after completed'), ['total_sessions', 'total_doctor_wallet', 'total_company_commission']), [12, 9050, 2950]],
    ['a second try', [answers.again.status, answers.again.body.code], [409, 'ALREADY_PAID']],
    ['the odd paisa', pick(data('pay paisa'), ['session_count', 'total_doctor_wallet', 'tds_amount', 'net_payout']), [1, 1234.55, 123.46, 1111.09]],
  ];
}

module.exports = { QUESTIONS, compare, MEERA, KIRAN };
