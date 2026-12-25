/**
 * What the old system never noted about its money (story 2.1): which of its Razorpay payments
 * Razorpay has paid out, and which of the TDS it deducted was deposited. Unknown is not zero.
 *
 * The switch left one row (migration 0081): when the new system took over, and what Razorpay still
 * held for Koott at that moment, looked up there by a person. A payment completed, or a payout
 * recorded, before that moment is the old system's. Where nothing was copied there is no row, and
 * every sum is as if this file were not there.
 */
const { supabaseAdmin } = require('../config/supabase');
const { schemaReady } = require('./schemaReady');
const { fetchAll } = require('./fetchAll');

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const istDay = (at) => new Date(new Date(at).getTime() + 330 * 60000).toISOString().slice(0, 10);

/**
 * { opened_at, razorpay_held } or null. Throws when it cannot be read. Read each time: the amount may
 * be corrected, and the tables may be opened, while koott-b runs.
 */
async function handover() {
  if (!(await schemaReady('old_system_handover', 'opened_at, razorpay_held', { strict: true }))) return null;
  const { data, error } = await supabaseAdmin.from('old_system_handover').select('opened_at, razorpay_held').maybeSingle();
  if (error) throw error;
  return data || null;
}

const isOld = (at, opened) => Boolean(opened && at && Date.parse(at) < Date.parse(opened));

/** Money that went back to clients through Razorpay since the switch: [{ payment_id, amount, at }]. */
async function refundsSince(opened) {
  if (!opened) return [];
  const rows = await fetchAll(() => supabaseAdmin.from('refund_requests').select('id, payment_id, amount_refunded, razorpay_refund_id, refunded_at').gte('refunded_at', opened).order('id'));
  return rows.filter((r) => r.razorpay_refund_id).map((r) => ({ payment_id: r.payment_id, amount: r.amount_refunded, at: r.refunded_at }));
}

/**
 * The first day whose payouts are not yet in the amount Razorpay held: the day of the switch when it
 * was before noon in India, else the day after. A payout has a day and no time, and the switch is at night.
 */
const firstPayoutDay = (opened) => istDay(Date.parse(opened) + 12 * 3600000);

/**
 * What Razorpay still holds. Payouts do not say which payments they are for, so after a switch it is
 *
 *   what it held at the switch + collected since - paid out since - old payments refunded since
 *
 * (a refunded payment of the new system is no longer among `payments`). Null, not a guess, while
 * nobody has said what it held, and for a day before the switch.
 *
 * @param payments     collected through Razorpay: [{ amount, at }], `at` an ISO time
 * @param settlements  Razorpay's payouts: [{ gross, date }], `date` YYYY-MM-DD
 * @param from         handover()
 * @param refunds      of old payments, by refundsSince(): [{ amount }]
 * @param asOf         the day all of these are cut at, or null for now
 * @returns { collected, settled, still, unknown }: unknown is null, or { count, amount } of the old payments
 */
function razorpayStill({ payments, settlements, from = null, refunds = [], asOf = null }) {
  const total = (rows, field) => rows.reduce((s, x) => s + (Number(x[field]) || 0), 0);
  const [collected, settled] = [total(payments, 'amount'), total(settlements, 'gross')];
  const answer = (still, unknown = null) => ({ collected, settled, still: still === null ? null : Math.max(0, r2(still)), unknown });
  if (!from) return answer(collected - settled);

  const old = payments.filter((p) => isOld(p.at, from.opened_at));
  const before = asOf !== null && asOf < istDay(from.opened_at);
  let held = before ? null : from.razorpay_held ?? null;
  if (held === null && !old.length) held = 0;
  if (held === null) return answer(null, { count: old.length, amount: r2(total(old, 'amount')) });
  const since = settlements.filter((s) => String(s.date).slice(0, 10) >= firstPayoutDay(from.opened_at));
  return answer(Number(held) + collected - total(old, 'amount') - total(since, 'gross') - total(refunds, 'amount'));
}

/**
 * TDS by month: { 'YYYY-MM': { old_tds, old_payouts, tds, deposited, outstanding, old_tds_open } }.
 * `tds` holds the old system's too, `outstanding` does not. A deposit for a month pays what the new
 * system deducted first, then the old. More than both leaves `outstanding` below zero.
 *
 * @param payouts   paid ones: [{ payout_date, tds_amount, created_at }]
 * @param deposits  [{ period_month, amount }]
 */
function tdsByMonth(payouts, deposits, opened) {
  const months = {};
  const at = (date) => (months[String(date).slice(0, 7)] ||= { old_tds: 0, old_payouts: 0, tds: 0, deposited: 0 });
  for (const p of payouts) {
    const [m, tds] = [at(p.payout_date), Number(p.tds_amount) || 0];
    m.tds += tds;
    if (tds > 0 && isOld(p.created_at, opened)) { m.old_tds += tds; m.old_payouts += 1; }
  }
  for (const d of deposits) at(d.period_month).deposited += Number(d.amount) || 0;
  for (const m of Object.values(months)) {
    const ours = m.tds - m.old_tds;
    const forOld = Math.min(m.old_tds, Math.max(0, m.deposited - ours));
    m.old_tds_open = r2(m.old_tds - forOld);
    m.outstanding = r2(ours - (m.deposited - forOld));
  }
  return months;
}

module.exports = { handover, isOld, istDay, refundsSince, razorpayStill, tdsByMonth };
