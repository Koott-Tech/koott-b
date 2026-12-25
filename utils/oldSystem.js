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

/** A payment whose money Razorpay collected and that is not refunded in full. */
const isPaid = (p) => ['success', 'paid', 'completed', 'captured'].includes(String(p.status || '').toLowerCase());

/**
 * What went back to clients (0063): [{ payment_id, razorpay_payment_id, amount, by, at }]. `by` is
 * 'razorpay' from when it has taken the refund, which is when the money leaves what it holds, or 'hand',
 * when Koott paid it from the bank. One that failed or is only asked for is in neither.
 */
async function refundsMade() {
  const rows = await fetchAll(() => supabaseAdmin.from('refund_requests').select('id, payment_id, razorpay_payment_id, status, amount_refunded, razorpay_refund_id, razorpay_status, decided_at, refunded_at, updated_at').gt('amount_refunded', 0).order('id'));
  return rows.flatMap((r) => {
    const by = r.razorpay_refund_id ? r.razorpay_status !== 'failed' && 'razorpay' : r.status === 'refunded' && 'hand';
    return by ? [{ payment_id: r.payment_id, razorpay_payment_id: r.razorpay_payment_id, amount: Number(r.amount_refunded), by, at: r.decided_at || r.refunded_at || r.updated_at }] : [];
  });
}

/**
 * The first day whose payouts are not yet in the amount Razorpay held: the day of the switch when it
 * was before noon in India, else the day after. A payout has a day and no time, and the switch is at night.
 */
const firstPayoutDay = (opened) => istDay(Date.parse(opened) + 12 * 3600000);

/**
 * What Razorpay still holds:
 *
 *   collected - paid out - what it sent back of payments that are still counted as collected
 *
 * A payment refunded in full is not counted as collected any more, so what Razorpay sent back of it is
 * not taken off again; what Koott paid back of it by hand never left Razorpay, and is added. Payouts do
 * not say which payments they are for, so after a switch old money comes in as one amount:
 *
 *   held at the switch + the same for payments, payouts and refunds since, old payments' refunds too
 *
 * Null, not a guess, while nobody has said what it held, and for a day before the switch.
 *
 * @param payments     all that went through Razorpay: [{ id, razorpay_payment_id, status, amount, at }]
 * @param settlements  Razorpay's payouts: [{ gross, date }], `date` YYYY-MM-DD
 * @param refunds      refundsMade()
 * @param from         handover()
 * @param asOf         the day all of these are cut at, or null for now
 * @returns { collected, settled, still, unknown }: unknown is null, or { count, amount } of the old payments
 */
function razorpayStill({ payments, settlements, refunds, from = null, asOf = null }) {
  const total = (rows, field) => rows.reduce((s, x) => s + (Number(x[field]) || 0), 0);
  const old = (p) => isOld(p.at, from?.opened_at);
  const paid = payments.filter(isPaid);
  const [collected, settled] = [total(paid, 'amount'), total(settlements, 'gross')];
  const answer = (still, unknown = null) => ({ collected, settled, still: still === null ? null : Math.max(0, r2(still)), unknown });

  let held = 0;
  let since = settlements;
  if (from) {
    const oldPaid = paid.filter(old);
    held = asOf !== null && asOf < istDay(from.opened_at) ? null : from.razorpay_held ?? null;
    if (held === null && !oldPaid.length) held = 0;
    if (held === null) return answer(null, { count: oldPaid.length, amount: r2(total(oldPaid, 'amount')) });
    since = settlements.filter((s) => String(s.date).slice(0, 10) >= firstPayoutDay(from.opened_at));
  }

  const of = new Map(payments.flatMap((p) => [[p.id, p], ...(p.razorpay_payment_id ? [[p.razorpay_payment_id, p]] : [])]));
  const byHand = new Map();
  let sentBack = 0;
  for (const r of refunds) {
    const p = of.get(r.payment_id) || of.get(r.razorpay_payment_id);
    if (!p || (asOf !== null && r.at && istDay(r.at) > asOf)) continue;
    if (r.by === 'hand') byHand.set(p, (byHand.get(p) || 0) + r.amount);
    else if (old(p) ? !isOld(r.at, from.opened_at) : isPaid(p)) sentBack += r.amount;
  }
  const kept = payments.filter((p) => !old(p) && String(p.status || '').toLowerCase() === 'refunded')
    .reduce((s, p) => s + Math.min(Number(p.amount) || 0, byHand.get(p) || 0), 0);
  return answer(Number(held) + total(paid.filter((p) => !old(p)), 'amount') + kept - total(since, 'gross') - sentBack);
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

module.exports = { handover, isOld, istDay, refundsMade, razorpayStill, tdsByMonth };
