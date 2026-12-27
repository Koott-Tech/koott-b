/**
 * What clients still have with a therapist, and what the therapist is still owed: asked before the therapist is deleted (story 5.3).
 *
 *   therapistInUse(id)   → { upcoming, clients, credits, payments, owed, open }. Throws when anything cannot be read, so
 *                          that nobody takes an unread table for an empty one
 *     upcoming   sessions and assessments booked from now on, the earliest first
 *     clients    how many clients have paid sessions left: a package with places that no session uses, or a
 *                session that was taken off the calendar with the money kept (on_hold). Not a package whose payment
 *                went back, nor one that has run out (expires_at)
 *     credits    how many clients have paid and not booked yet: a payment, however old, that
 *                bookSessionWithCredit still takes, and only with this therapist
 *     payments   how many orders may still become a booking: started, or paid and not booked yet, in the last 24
 *                hours. That is as far back as koott-b asks Razorpay for late payments (services/latePayments.js);
 *                what is paid later leads to no booking by itself, so an older order holds nobody up. Not a credit
 *     owed       how many held sessions are not paid out to the therapist yet, as the payout pages count them
 *                (services/payouts.js, notPaidOut)
 *     open       how many sessions have begun or passed and nobody closed: the payout pages do not count them yet, and
 *                after the deletion nobody would know whose they were
 */
const { supabaseAdmin } = require('../config/supabase');
const { fetchAll, fetchAllByIds } = require('./fetchAll');
const { withPlaces } = require('./packageRefunds');
const { deriveSessionCount, sessionsOf } = require('../services/packageService');
const { sessionStart, LIVE } = require('./sessionCancel');
const { todayIst } = require('./istDate');

const ORDER_MS = 24 * 60 * 60 * 1000;
const AHEAD = [...LIVE, 'reschedule_requested'];
const SESSION = 'id, client_id, psychologist_id, package_id, package_group_id, session_type, session_count, status, package_cancel_rule, scheduled_date, scheduled_time';

const from = (table, select, narrow) => fetchAll(() => narrow(supabaseAdmin.from(table).select(select)).order('id'));
const at = (s) => `${s.scheduled_date || '9999'} ${s.scheduled_time || ''}`;

async function wentBack(purchaseId) {
  const { data, error } = await supabaseAdmin.rpc('purchase_refunded', { p_group: purchaseId });
  if (error) throw error;
  return data === true;
}

/** The clients with places left in a package. `sessions`: all of this therapist's. */
async function clientsWithPlaces(id, sessions) {
  const plans = await from('packages', 'id, package_type, session_count', (query) => query.eq('psychologist_id', id));
  const own = await from('client_packages', '*', (query) => query.eq('psychologist_id', id));
  // From the old system: a purchase that names only the plan
  const byPlan = await fetchAllByIds(plans.map((p) => p.id), (part) => supabaseAdmin.from('client_packages').select('*').in('package_id', part).is('psychologist_id', null).order('id'));
  const planOf = new Map(plans.map((p) => [p.id, p]));
  const purchases = [...own, ...byPlan].map((p) => ({ ...p, package: planOf.get(p.package_id) }));
  const known = new Set(purchases.map((p) => p.id));

  // Every session of these packages, also one that another therapist took over
  const groups = [...new Set([...known, ...sessions.map((s) => s.package_group_id).filter(Boolean)])];
  const grouped = await fetchAllByIds(groups, (part) => supabaseAdmin.from('sessions').select(SESSION).in('package_group_id', part).order('id'));
  const rows = [...new Map([...sessions, ...grouped].map((s) => [s.id, s])).values()].filter((s) => s.session_type !== 'free_assessment');

  const packages = [];
  const taken = new Set();
  for (const p of purchases) {
    const mine = sessionsOf(p, rows.filter((s) => s.client_id === p.client_id && !taken.has(s.id)));
    mine.forEach((s) => taken.add(s.id));
    const over = /refund|cancel/i.test(p.status || '') || (p.expires_at && Date.parse(p.expires_at) < Date.now());
    if (!over) packages.push({ id: p.id, client: p.client_id, total: deriveSessionCount(p, 0), sessions: mine });
  }
  // Sold without a record of the purchase: known by its sessions, and with whoever has the last one
  const rest = new Map();
  for (const s of rows.filter((x) => !taken.has(x.id) && !known.has(x.package_group_id))) {
    const key = s.package_group_id || (s.package_id && `${s.client_id} ${s.package_id}`) || s.id;
    rest.set(key, [...(rest.get(key) || []), s]);
  }
  for (const [key, mine] of rest) {
    const last = [...mine].sort((a, b) => at(a).localeCompare(at(b))).at(-1);
    const total = Math.max(...mine.map((s) => Number(s.session_count) || Number(planOf.get(s.package_id)?.session_count) || 0));
    if (last.psychologist_id === id) packages.push({ id: mine[0].package_group_id ? key : null, client: last.client_id, total, sessions: mine });
  }

  const several = packages.filter((p) => p.total > 1); // one session alone is booked, on hold or used: see below
  const uses = new Map((await withPlaces(several.flatMap((p) => p.sessions))).map((s) => [s.id, s.uses_place]));
  const clients = new Set();
  for (const p of several) {
    const left = p.total - p.sessions.filter((s) => uses.get(s.id)).length;
    if (left > 0 && !clients.has(p.client) && !(p.id && await wentBack(p.id))) clients.add(p.client);
  }
  return clients;
}

/** Paid, still pending, and no session: as bookSessionWithCredit asks. Not one that has its session, or whose money goes back. */
async function clientsWithCredit(id) {
  const paid = await from('payments', 'id, client_id', (query) => query.eq('psychologist_id', id).eq('status', 'pending').not('razorpay_payment_id', 'is', null).is('session_id', null));
  const ids = paid.map((p) => p.id);
  const booked = await fetchAllByIds(ids, (part) => supabaseAdmin.from('sessions').select('id, payment_id').in('payment_id', part).order('id'));
  const goingBack = await fetchAllByIds(ids, (part) => supabaseAdmin.from('refund_requests').select('id, payment_id').eq('slot_taken', true).in('payment_id', part).order('id'));
  const done = new Set([...booked, ...goingBack].map((r) => r.payment_id));
  return new Set(paid.filter((p) => !done.has(p.id)).map((p) => p.client_id || p.id));
}

async function paymentsUnderWay(id) {
  const since = new Date(Date.now() - ORDER_MS).toISOString();
  const COLUMNS = 'id, status, session_id, razorpay_order_id, razorpay_payment_id';
  const orders = (query) => query.eq('psychologist_id', id).not('razorpay_order_id', 'is', null).is('session_id', null);
  const all = await from('payments', COLUMNS, (query) => orders(query).in('status', ['pending', 'failed']).gte('created_at', since));
  const started = all.filter((p) => !(p.status === 'pending' && p.razorpay_payment_id)); // that is a credit: see above
  const paid = await from('payments', COLUMNS, (query) => orders(query).eq('status', 'success').is('plan_id', null).gte('completed_at', since));
  // Paid, and it led to something already
  const done = new Set();
  for (const table of ['sessions', 'refund_requests', 'client_packages', 'assessment_sessions']) {
    (await fetchAllByIds(paid.map((p) => p.id), (part) => supabaseAdmin.from(table).select('id, payment_id').in('payment_id', part).order('id'))).forEach((r) => done.add(r.payment_id));
  }
  return started.length + paid.filter((p) => !done.has(p.id)).length;
}

async function therapistInUse(id) {
  const sessions = await from('sessions', SESSION, (query) => query.eq('psychologist_id', id));
  const assessments = await from('assessment_sessions', 'id, client_id, status, scheduled_date, scheduled_time', (query) => query.eq('psychologist_id', id).in('status', AHEAD).gte('scheduled_date', todayIst()));
  const now = new Date();
  const upcoming = [...sessions.filter((s) => AHEAD.includes(s.status)), ...assessments]
    .filter((s) => s.scheduled_date && s.scheduled_time && sessionStart(s) >= now).sort((a, b) => sessionStart(a) - sessionStart(b));
  const begun = (s) => s.scheduled_date && (s.scheduled_time ? sessionStart(s) < now : s.scheduled_date < todayIst());
  const open = sessions.filter((s) => AHEAD.includes(s.status) && s.session_type !== 'free_assessment' && begun(s)).length;
  const clients = await clientsWithPlaces(id, sessions);
  sessions.filter((s) => s.status === 'on_hold').forEach((s) => clients.add(s.client_id));
  return { upcoming, clients: clients.size, credits: (await clientsWithCredit(id)).size, payments: await paymentsUnderWay(id), owed: await require('../services/payouts').notPaidOut(id), open };
}

module.exports = { therapistInUse };
