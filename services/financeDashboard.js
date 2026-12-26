/**
 * The finance dashboard's figures (GET /api/finance/dashboard), and the monthly snapshot, which
 * is the same figures for one past month (story 5.5).
 *
 * Every read is whole or it throws. The dashboard used to answer with whatever had arrived, so
 * a table past 1,000 rows, or one failed lookup, showed a lower total that looked right.
 *
 * Sessions are read once, all of them: a month before New Year needs the sessions booked then,
 * and an unfinished booking stays pending however old it is. What a session is worth comes from
 * services/financeMoney.js, as on every other finance screen. All dates are India's.
 *
 * Which date counts:
 *   revenue, refunds, sessions total, therapists' share     the day the client booked
 *   upcoming, rescheduled, no-show                          the session date
 *   completed, payout                                       completion date, else session date
 *   pending payout                                          booked by the end of the range and
 *                                                           not completed by then
 *   quarter, year and chart months                          the (original) session date
 */
const env = require('../config/env');
const { supabaseAdmin } = require('../config/supabase');
const { soldPlans } = require('../utils/orderedPlan');
const { fetchAll, fetchAllByIds } = require('../utils/fetchAll');
const { isMissing } = require('../utils/schemaReady');
const { getBookingTimeColumnKey, appendBookingTimeSelectFragment } = require('../utils/sessionsBookingTimeColumn');
const {
  getSessionBookingCreatedAtIso, getSessionBookingCreatedIstDateString, countDistinctFinanceBookings,
  getFinanceBookingDedupeKey, getSessionFinanceRevenueAmount,
} = require('../utils/sessionBookingCreatedAt');
const { paymentsForSessions, sessionFeeShare, FEE_PERCENT, isRazorpayExpense } = require('../utils/paymentChannel');
const { assetAdjustments } = require('../utils/financialStatements');
const { todayIst, lastDayOfMonthYmd, istMonth, previousIstMonth } = require('../utils/istDate');
const { isPaidCommission, NOT_ASSESSMENT } = require('../utils/sessionCommission');
const { loadSessionMoney, loadHistory, rowCounts, waitingRows, koottShare: shareOf, r2, num } = require('./financeMoney');

const STATUSES = ['completed', 'booked', 'pending', 'rescheduled', 'reschedule_requested', 'no_show', 'noshow', 'refunded', 'cancelled'];
/** Counted in "total sessions"; not cancelled, refunded, or a session waiting on a transfer. */
const TOTAL_STATUSES = ['completed', 'booked', 'rescheduled', 'reschedule_requested', 'no_show', 'noshow'];
/** Paid for and not given back. */
const PAID_STATUSES = ['completed', 'booked', 'pending', 'rescheduled', 'reschedule_requested', 'no_show', 'noshow'];
/** "Pending" card: still to be fulfilled. A no-show stays here, as in production. */
const OPEN_STATUSES = ['booked', 'pending', 'rescheduled', 'reschedule_requested', 'no_show', 'noshow'];
const NO_SHOW = ['no_show', 'noshow'];

const SNAPSHOT_COLUMNS = 'snapshot_locked, total_revenue, net_profit, total_expenses, pending_payout, payout_received, total_sessions, pending_sessions, completed_sessions, rescheduled_sessions, reschedule_requested_sessions, no_show_sessions, upcoming_sessions, active_doctors, total_company_commission, total_doctor_wallet, refund_total';

const day = (v) => (v ? String(v).slice(0, 10) : '');
const within = (ymd, from, to) => !!ymd && ymd >= from && ymd <= to;
const total = (rows, amountOf) => r2(rows.reduce((sum, row) => sum + num(amountOf(row)), 0));
const monthStart = (year, month) => `${year}-${String(month).padStart(2, '0')}-01`;
const percentChange = (now, before) => (before > 0 ? (((now - before) / before) * 100).toFixed(2) : 0);

/** All sessions the dashboard counts, once. */
async function loadSessions() {
  const column = await getBookingTimeColumnKey(supabaseAdmin, { strict: true });
  const rows = await fetchAll(() => supabaseAdmin
    .from('sessions')
    .select(`id, psychologist_id, client_id, session_type, status, price, therapist_commission, payment_id, package_id, package_group_id, package_session_number, session_count, scheduled_date, scheduled_time, original_scheduled_date, completion_date, ${appendBookingTimeSelectFragment(column)} created_at, updated_at, source`)
    .in('status', STATUSES)
    .or(NOT_ASSESSMENT)
    .order('id'));
  return rows.filter((s) => s.session_type !== 'free_assessment');
}

/** Approved expenses, dated. A database without the table has none. */
async function loadExpenses() {
  try {
    const rows = await fetchAll(() => supabaseAdmin
      .from('expenses')
      .select('id, date, created_at, category, custom_category, amount, total_amount, approval_status, status')
      .eq('approval_status', 'approved')
      .order('id'));
    return rows.map((e) => ({ ...e, date: day(e.date) || day(e.created_at), value: num(e.total_amount) || num(e.amount) }));
  } catch (error) {
    if (isMissing(error) && !/column/i.test(String(error.message || ''))) return [];
    throw error;
  }
}

/** Income finance typed in. */
async function loadIncome() {
  try {
    const rows = await fetchAll(() => supabaseAdmin.from('income_entries').select('id, date, created_at, amount').order('id'));
    return rows.map((i) => ({ ...i, date: day(i.date) || day(i.created_at), value: num(i.amount) }));
  } catch (error) {
    if (isMissing(error) && !/column/i.test(String(error.message || ''))) return [];
    throw error;
  }
}

async function loadTherapistIds() {
  const rows = await fetchAll(() => supabaseAdmin.from('psychologists').select('id, first_name, last_name').order('id'));
  const assessment = env.ASSESSMENT_PSYCHOLOGIST_ID || '00000000-0000-0000-0000-000000000000';
  return new Map(rows.filter((p) => p.id !== assessment).map((p) => [p.id, p]));
}

async function readSnapshot(year, month) {
  const { data, error } = await supabaseAdmin.from('monthly_finance_dashboard')
    .select(SNAPSHOT_COLUMNS).eq('year', year).eq('month', month).maybeSingle();
  if (error && error.code !== 'PGRST116') throw error;
  return data || null;
}

/**
 * Every figure of the stored month is known. A month from the old system has no refund total
 * (migration 0078), and its shares and payouts can be 0 because nothing wrote them there: it is
 * worked out, locked or not, as the live site does.
 */
const isWhole = (stored) => SNAPSHOT_COLUMNS.split(', ').every((c) => stored[c] !== null && stored[c] !== undefined);

/** The month a range covers exactly, or null. */
function wholeMonth(from, to) {
  if (!/^\d{4}-\d{2}-01$/.test(from || '')) return null;
  const [year, month] = from.split('-').map(Number);
  return to === lastDayOfMonthYmd(year, month) ? { year, month } : null;
}

/** Store a month's figures, unless the stored month is locked. Throws, and stores nothing, on a failed check. */
async function storeSnapshot(year, month, figures) {
  const { data: existing, error: checkError } = await supabaseAdmin.from('monthly_finance_dashboard')
    .select('id, snapshot_locked').eq('year', year).eq('month', month).maybeSingle();
  if (checkError && checkError.code !== 'PGRST116') throw checkError;
  if (existing?.snapshot_locked) return false;
  const { error } = await supabaseAdmin.from('monthly_finance_dashboard').upsert({
    year, month, ...figures, snapshot_locked: false, last_updated_at: new Date().toISOString(),
  }, { onConflict: 'year,month' });
  if (error) throw error;
  return true;
}

/**
 * The figures for [from, to], or for all time when both are null.
 * charts: also the last 12 months. Answers { figures, metrics, charts, recent, topDoctors }.
 */
async function computeDashboard({ from = null, to = null, charts = false, now = new Date() } = {}) {
  const today = todayIst(now);
  const { year: thisYear, month: thisMonth } = istMonth(now);
  const bounded = !!(from && to);

  const [sessions, therapists, expenses, income, pendingPaymentRows, assets] = await Promise.all([
    loadSessions(),
    loadTherapistIds(),
    loadExpenses(),
    loadIncome(),
    fetchAll(() => supabaseAdmin.from('payments').select('id, amount').eq('status', 'pending').order('id')),
    assetAdjustments(from, to || today),
  ]);

  const booked = new Map(sessions.map((s) => [s.id, getSessionBookingCreatedIstDateString(s)]));
  const bookedIn = (s) => !bounded || within(booked.get(s.id), from, to);
  const heldIn = (s, a, b) => within(day(s.original_scheduled_date) || day(s.scheduled_date), a, b);
  const completedOn = (s) => day(s.completion_date) || day(s.scheduled_date);
  const isRefund = (s) => s.status === 'refunded' || (s.status === 'cancelled' && num(s.price) > 0);
  const pays = (s) => s.status !== 'refunded' && s.status !== 'cancelled'; // else no one is paid for it
  const price = getSessionFinanceRevenueAmount;

  // The cards below count therapists on the roster (not the assessment account).
  const roster = sessions.filter((s) => therapists.has(s.psychologist_id));
  const chartMonths = [];
  if (charts) {
    let step = { year: thisYear, month: thisMonth };
    for (let i = 0; i < 12; i += 1) {
      chartMonths.unshift({ ...step, from: monthStart(step.year, step.month), to: lastDayOfMonthYmd(step.year, step.month) });
      step = step.month === 1 ? { year: step.year - 1, month: 12 } : { year: step.year, month: step.month - 1 };
    }
  }
  const stillOpenAtEnd = (s) => {
    if (!pays(s)) return false;
    if (to && !(booked.get(s.id) && booked.get(s.id) <= to)) return false;
    return s.status !== 'completed' || (!!to && completedOn(s) > to);
  };
  const completedIn = (s) => s.status === 'completed' && (!bounded || within(completedOn(s), from, to));
  const inCharts = (s) => chartMonths.length > 0 && pays(s) && heldIn(s, chartMonths[0].from, chartMonths[11].to);
  const paidIn = roster.filter((s) => bookedIn(s));
  // Rates, ledger rows and packages are looked up only for sessions one of the figures needs.
  const needMoney = roster.filter((s) => pays(s) && (bookedIn(s) || completedIn(s) || stillOpenAtEnd(s) || inCharts(s)));

  const recentRows = sessions
    .filter((s) => PAID_STATUSES.includes(s.status) && (bounded ? bookedIn(s) : !!s.scheduled_date))
    .sort((a, b) => String(getSessionBookingCreatedAtIso(b) || '').localeCompare(String(getSessionBookingCreatedAtIso(a) || '')) || String(b.id).localeCompare(String(a.id)));
  const recent = recentRows.slice(0, 3);
  const waiting = sessions.filter((s) => s.status === 'booked' && bookedIn(s));

  const [recentLedger, money, payments, recentClients, recentPlans] = await Promise.all([
    loadHistory(recent),
    loadSessionMoney([...needMoney, ...waiting.filter((s) => !therapists.has(s.psychologist_id))]),
    paymentsForSessions(paidIn),
    fetchAllByIds(recent.map((s) => s.client_id), (ids) => supabaseAdmin.from('clients').select('id, first_name, last_name').in('id', ids).order('id')),
    fetchAllByIds(recent.map((s) => s.package_id), (ids) => supabaseAdmin.from('packages').select('id, session_count').in('id', ids).order('id')),
  ]);

  const recentWaiting = await waitingRows(recent, recentLedger);
  const soldAs = await soldPlans(recent, recentPlans);

  // ── the range's cards ──
  const kept = paidIn.filter(pays);
  const refunds = total(paidIn.filter(isRefund), price);
  const revenue = total(paidIn, price);
  const therapistShare = total(kept, money.therapist);
  const koottShare = total(kept, money.koott);
  const completed = roster.filter((s) => completedIn(s));
  const completedShare = total(completed, money.therapist);
  let payout = completedShare;
  let pendingPayout = total(roster.filter(stillOpenAtEnd), money.therapist);
  if (env.FINANCE_USE_HISTORY_PAYOUTS && bounded) {
    // Off by default: count as paid out only what Mark as paid has settled.
    const settled = (s) => isPaidCommission(money.history(s)) || !!money.history(s)?.payment_id;
    const recorded = completed.filter((s) => money.history(s));
    payout = total(recorded.filter(settled), money.therapist);
    pendingPayout = total(recorded.filter((s) => !settled(s)), money.therapist);
  }

  const channels = { razorpay: 0, direct: 0, none: 0, fees: 0, estimated: 0 };
  for (const s of paidIn) {
    const info = payments.get(s.id);
    if (!info) channels.none += price(s);
    else if (info.channel === 'razorpay') {
      const fee = sessionFeeShare(info, price(s));
      channels.razorpay += price(s);
      channels.fees += fee;
      if (info.estimated) channels.estimated += fee;
    } else channels.direct += price(s);
  }

  const expensesIn = (a, b, rows = expenses) => total(rows.filter((e) => (!a || !b) || within(e.date, a, b)), (e) => e.value);
  const incomeIn = (a, b) => total(income.filter((i) => (!a || !b) || within(i.date, a, b)), (i) => i.value);
  // A purchase recorded as a fixed asset is not an expense; its depreciation is (as in the P&L).
  const totalExpenses = r2(expensesIn(from, to, expenses.filter((e) => !assets.capitalizedIds.has(e.id))) + assets.depreciation);
  // What waits for a rate is nobody's yet: not Koott's profit either (story 5.8).
  const notSplit = total(kept, money.undecided);
  const netProfit = r2(revenue - refunds + incomeIn(from, to) - therapistShare - notSplit - totalExpenses);

  const scheduledIn = (s) => !bounded || within(day(s.scheduled_date), from, to);
  const backlogFrom = bounded ? monthsBefore(from, env.FINANCE_PENDING_BACKLOG_MONTHS) : null;
  const openCard = roster.filter((s) => OPEN_STATUSES.includes(s.status) && booked.get(s.id)
    && (!bounded || (booked.get(s.id) <= to && booked.get(s.id) >= backlogFrom)));

  const figures = {
    total_revenue: revenue,
    net_profit: netProfit,
    total_expenses: totalExpenses,
    pending_payouts: pendingPayout,
    payout,
    total_sessions: countDistinctFinanceBookings(paidIn.filter((s) => TOTAL_STATUSES.includes(s.status))),
    pending_sessions: new Set(openCard.map(getFinanceBookingDedupeKey)).size,
    completed_sessions: completed.length,
    rescheduled_sessions: roster.filter((s) => s.status === 'rescheduled' && scheduledIn(s)).length,
    reschedule_requested_sessions: roster.filter((s) => s.status === 'reschedule_requested' && scheduledIn(s)).length,
    no_show_sessions: roster.filter((s) => NO_SHOW.includes(s.status) && scheduledIn(s)).length,
    upcoming_sessions: new Set(roster.filter((s) => ['booked', 'rescheduled'].includes(s.status) && scheduledIn(s)).map(getFinanceBookingDedupeKey)).size,
    active_doctors: new Set(sessions.map((s) => s.psychologist_id).filter(Boolean)).size,
    total_company_commission: koottShare,
    total_company_commission_completed: total(completed, money.koott),
    total_doctor_wallet: therapistShare,
    waiting_sessions: roster.filter((s) => money.isWaiting(s) && bookedIn(s)).length,
    not_split_amount: notSplit,
    refund_total: refunds,
    razorpay_fees: r2(channels.fees),
    razorpay_fees_recorded: expensesIn(from, to, expenses.filter(isRazorpayExpense)),
    depreciation: r2(assets.depreciation),
    razorpay_fees_estimated: r2(channels.estimated),
    revenue_razorpay: r2(channels.razorpay),
    revenue_direct: r2(channels.direct),
    revenue_no_payment: r2(channels.none),
  };

  // ── quarter, year and growth, by session date ──
  const counted = sessions.filter((s) => PAID_STATUSES.includes(s.status) || s.status === 'refunded');
  const revenueHeld = (a, b) => total(counted.filter((s) => heldIn(s, a, b)), price);
  const quarterFrom = monthStart(thisYear, Math.floor((thisMonth - 1) / 3) * 3 + 1);
  const yearFrom = `${thisYear}-01-01`;
  const mtd = total(counted.filter(bookedIn), price);
  const qtd = revenueHeld(quarterFrom, today);
  const ytd = revenueHeld(yearFrom, today);
  const last = previousIstMonth(now);
  const growthMoM = percentChange(mtd, revenueHeld(monthStart(last.year, last.month), lastDayOfMonthYmd(last.year, last.month)));
  const growthYoY = percentChange(ytd, revenueHeld(`${thisYear - 1}-01-01`, `${thisYear - 1}-12-31`));
  const expenseTiles = { mtd: expensesIn(from, to), qtd: expensesIn(quarterFrom, today), ytd: expensesIn(yearFrom, today) };
  const metrics = {
    revenue: { mtd, qtd, ytd, growthMoM: parseFloat(growthMoM), growthYoY: parseFloat(growthYoY) },
    expenses: expenseTiles,
    profit: {
      mtd: r2(mtd + incomeIn(from, to) - expenseTiles.mtd),
      qtd: r2(qtd + incomeIn(quarterFrom, today) - expenseTiles.qtd),
      ytd: r2(ytd + incomeIn(yearFrom, today) - expenseTiles.ytd),
    },
    pendingPayments: total(pendingPaymentRows, (p) => p.amount),
    pendingCommission: total(waiting.map(money.history).filter((h) => h && h.payment_status === 'pending'), (h) => h.commission_amount),
    activeSessions: sessions.filter((s) => s.status === 'booked' && day(s.scheduled_date) >= today).length,
  };

  // ── top therapists and recent bookings ──
  const byTherapist = new Map();
  for (const s of recentRows) {
    const therapist = money.payee(s);
    if (!therapist) continue;
    const row = byTherapist.get(therapist) || { revenue: 0, count: 0 };
    row.revenue += price(s); row.count += 1;
    byTherapist.set(therapist, row);
  }
  const nameOf = (id) => therapists.get(id) || null;
  const topDoctors = [...byTherapist.entries()]
    .sort((a, b) => b[1].revenue - a[1].revenue || String(a[0]).localeCompare(String(b[0])))
    .slice(0, 3)
    .map(([id, row]) => {
      const p = nameOf(id);
      return {
        psychologist_id: id,
        total_commission: r2(row.revenue),
        session_count: row.count,
        first_name: p?.first_name || 'Unknown',
        last_name: p?.last_name || '',
        psychologist: p ? { first_name: p.first_name, last_name: p.last_name } : null,
      };
    });
  const clientById = new Map(recentClients.map((c) => [c.id, c]));
  const recentSessions = recent.map((s) => {
    const ledger = recentLedger.get(s.id);
    const p = nameOf(s.psychologist_id);
    const c = clientById.get(s.client_id);
    const plan = s.package_id ? soldAs.get(s.id) || null : null;
    const place = plan ? sessions
      .filter((x) => x.package_id === s.package_id && x.client_id === s.client_id)
      .sort((a, b) => String(getSessionBookingCreatedAtIso(a) || '').localeCompare(String(getSessionBookingCreatedAtIso(b) || '')) || String(a.id).localeCompare(String(b.id)))
      .findIndex((x) => x.id === s.id) + 1 : 0;
    return {
      id: s.id,
      session_date: s.scheduled_date,
      scheduled_time: s.scheduled_time || null,
      amount: s.price,
      // What Koott keeps, as in finance's session list; null when nothing says so, never 0.
      commission_amount: rowCounts(s, ledger) && !recentWaiting.has(s.id) ? shareOf(ledger) : null,
      status: s.status,
      session_type: s.session_type || 'individual',
      package_id: s.package_id || null,
      package_progress: plan ? `${place}/${plan.session_count ?? 0}` : null,
      psychologist: p ? { id: p.id, first_name: p.first_name, last_name: p.last_name } : null,
      client: c ? { id: c.id, first_name: c.first_name, last_name: c.last_name } : null,
    };
  });

  let chartData = null;
  if (charts) {
    const isPackageType = (s) => s.session_type === 'package';
    const byCategory = {};
    expenses.filter((e) => e.category && e.date >= yearFrom).forEach((e) => { byCategory[e.category] = (byCategory[e.category] || 0) + e.value; });
    const months = chartMonths.map((m) => {
      const held = roster.filter((s) => inCharts(s) && heldIn(s, m.from, m.to));
      return {
        label: new Date(Date.UTC(m.year, m.month - 1, 1)).toLocaleDateString('en-US', { month: 'short', year: 'numeric', timeZone: 'UTC' }),
        revenue: revenueHeld(m.from, m.to),
        expenses: expensesIn(m.from, m.to),
        commission: total(held, money.koott),
        wallet: total(held, money.therapist),
      };
    });
    chartData = {
      topDoctors,
      revenueByType: {
        individual: total(recentRows.filter((s) => !isPackageType(s)), price),
        package: total(recentRows.filter(isPackageType), price),
      },
      expenseByCategory: Object.entries(byCategory).map(([category, amount]) => ({ category, amount: r2(amount) })),
      monthlyRevenue: months.map((m) => ({ month: m.label, revenue: m.revenue })),
      monthlyExpenses: months.map((m) => ({ month: m.label, expenses: m.expenses })),
      monthlyCommission: months.map((m) => ({ month: m.label, commission: m.commission })),
      monthlyDoctorWallet: months.map((m) => ({ month: m.label, wallet: m.wallet })),
      commissionBreakdown: { company: koottShare, doctor: therapistShare },
    };
  }

  return { figures, metrics, charts: chartData, topDoctors, recentSessions, growthMoM };
}

/** 'YYYY-MM-DD' this many calendar months before ymd (the 31st becomes the shorter month's last day). */
function monthsBefore(ymd, months) {
  const [y, m, d] = ymd.split('-').map(Number);
  const index = y * 12 + (m - 1) - months;
  const year = Math.floor(index / 12);
  const month = (index % 12) + 1;
  const end = lastDayOfMonthYmd(year, month);
  return `${end.slice(0, 8)}${String(Math.min(d, Number(end.slice(8)))).padStart(2, '0')}`;
}

/** The columns of monthly_finance_dashboard, from a month's figures. */
const snapshotFrom = (f) => ({
  total_sessions: f.total_sessions,
  pending_sessions: f.pending_sessions,
  completed_sessions: f.completed_sessions,
  rescheduled_sessions: f.rescheduled_sessions,
  reschedule_requested_sessions: f.reschedule_requested_sessions,
  no_show_sessions: f.no_show_sessions,
  upcoming_sessions: f.upcoming_sessions,
  total_revenue: f.total_revenue,
  total_company_commission: f.total_company_commission,
  total_doctor_wallet: f.total_doctor_wallet,
  refund_total: f.refund_total,
  pending_payout: f.pending_payouts,
  payout_received: f.payout,
  total_expenses: f.total_expenses,
  net_profit: f.net_profit,
  active_doctors: f.active_doctors,
});

const change = (growth) => ({
  revenue_change: growth ? `${growth > 0 ? '+' : ''}${growth}%` : null,
  revenue_change_type: parseFloat(growth) >= 0 ? 'increase' : 'decrease',
  profit_change: growth ? `${growth > 0 ? '+' : ''}${growth}%` : null,
  profit_change_type: parseFloat(growth) >= 0 ? 'increase' : 'decrease',
  expenses_change: null,
  expenses_change_type: null,
});

/** What GET /finance/dashboard answers as `data`. */
async function buildDashboard({ dateFrom, dateTo, allTime = false, includeCharts = false } = {}) {
  const now = new Date();
  const { year, month } = istMonth(now);
  const from = allTime ? null : (dateFrom || monthStart(year, month));
  const to = allTime ? null : (dateTo || todayIst(now));
  const asked = !allTime && dateFrom && dateTo ? wholeMonth(dateFrom, dateTo) : null;
  const past = asked && dateFrom < monthStart(year, month) ? asked : null;

  const [stored, live] = await Promise.all([
    past ? readSnapshot(past.year, past.month) : null,
    computeDashboard({ from, to, charts: includeCharts, now }),
  ]);
  const { figures } = live;

  let summary;
  if (stored?.snapshot_locked && isWhole(stored)) {
    // A locked month keeps the figures it was closed with.
    const commission = num(stored.total_company_commission);
    summary = {
      total_revenue: num(stored.total_revenue),
      net_profit: num(stored.net_profit),
      total_expenses: num(stored.total_expenses),
      pending_payouts: num(stored.pending_payout),
      payout: num(stored.payout_received),
      ...Object.fromEntries(['total_sessions', 'pending_sessions', 'completed_sessions', 'rescheduled_sessions', 'reschedule_requested_sessions', 'no_show_sessions', 'upcoming_sessions', 'active_doctors'].map((k) => [k, stored[k] || 0])),
      total_company_commission: commission,
      total_company_commission_completed: commission,
      total_doctor_wallet: num(stored.total_doctor_wallet),
      refund_total: num(stored.refund_total),
      waiting_sessions: null, // the stored month does not say
      not_split_amount: null,
      ...change(live.growthMoM),
    };
  } else {
    summary = {
      ...Object.fromEntries(Object.entries(figures).map(([k, v]) => [k, Math.round(v)])),
      razorpay_fee_percent: FEE_PERCENT,
      ...change(live.growthMoM),
    };
    if (past && require('../utils/switchDoors').bookingsOpen()) {
      // Kept for later, without making the person wait. A failure leaves the stored month as it was.
      storeSnapshot(past.year, past.month, snapshotFrom(figures))
        .catch((error) => console.error('[financeDashboard] monthly snapshot not stored:', error?.code || error?.message));
    }
  }

  return {
    summary,
    metrics: live.metrics,
    charts: live.charts,
    recent_sessions: live.recentSessions,
    top_doctors: live.topDoctors,
    monthly_revenue: live.charts ? live.charts.monthlyRevenue : [],
  };
}

/** One month's figures, computed and stored (the nightly job). */
async function snapshotMonth(year, month) {
  const { figures } = await computeDashboard({ from: monthStart(year, month), to: lastDayOfMonthYmd(year, month) });
  return storeSnapshot(year, month, snapshotFrom(figures));
}

module.exports = { buildDashboard, computeDashboard, snapshotMonth };
