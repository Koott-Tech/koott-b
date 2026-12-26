/**
 * Money that arrived and led to nothing (story 5.8). A payment is never `success` without a
 * session, a refund request or a staff task: this job keeps that true.
 *
 * A booking writes its payment, its held time, its session or its refund request one after the
 * other or side by side, each in a call of its own. A program that stops between two of them leaves
 * a payment that says `success` and nothing else, and the other jobs look only for payments that
 * are still `pending` or holds that say PAYMENT_SUCCESS. No order of the writes closes them all:
 *
 *   payment written, its held time not yet          (they are written side by side)
 *   the clash seen while the session was written    the hold is FAILED, the refund not yet opened
 *   an order without a held time                    payment first, then its session
 *   booking-recovery gave up after five tries       the hold is RECOVERY_FAILED
 *
 * Run by booking-recovery (jobs/registry.js, every 5 minutes), for payments of a Razorpay order:
 *
 *   5 minutes to 2 hours old   once more through the same path as Razorpay's notice, which books the
 *                              time when it is free and sends the money back when it is not
 *   what that cannot settle    one task for Finance, and then never touched again: older than
 *                              2 hours, no held time, or a time that has passed
 *   an assessment              a task only when its own booking is there and was never confirmed: rows
 *                              of the old system do not say which assessment a payment was for
 *
 * A session that is there, but not yet written on its payment (or its package not recorded), is
 * finished in the same way, whatever its time and with or without a hold; still not after 2 hours, it
 * gets a task as well. One that had its session or its purchase once, deleted since, is staff's own
 * doing: left alone.
 */
const { supabaseAdmin } = require('../config/supabase');
const { fetchAll, fetchAllByIds } = require('../utils/fetchAll');
const { istWallTime } = require('../utils/istDate');
const { taskKey, alreadyBack, isAssessmentPayment } = require('../utils/paidForStaff');

const MINUTE = 60e3;
const SETTLED_AFTER = 5 * MINUTE; // no request is still working on it
const BY_ITSELF = 120 * MINUTE;
const LOOK_BACK = 7 * 24 * 60 * MINUTE;
const keyOf = (payment) => taskKey(payment.id);

/**
 * The payments that led to nothing, each with its held time (`lock`), or null; and those whose
 * session is there and not yet written on them (`booked`).
 * `all`: however old, and also those Finance has a task for (`told`): scripts/repair-bookings.js.
 */
async function findPaidWithNothing(now = Date.now(), { all = false } = {}) {
  const paid = await fetchAll(() => {
    const query = supabaseAdmin.from('payments')
      .select('id, amount, razorpay_order_id, razorpay_payment_id, razorpay_params, completed_at')
      .eq('status', 'success').is('session_id', null).is('plan_id', null).not('razorpay_order_id', 'is', null)
      .lte('completed_at', new Date(now - SETTLED_AFTER).toISOString());
    return (all ? query : query.gte('completed_at', new Date(now - LOOK_BACK).toISOString())).order('id');
  }, { order: [['completed_at']] });
  if (!paid.length) return [];
  const ids = paid.map((p) => p.id);
  const known = (table) => fetchAllByIds(ids, (part) => supabaseAdmin.from(table).select('id, payment_id').in('payment_id', part).order('id'));
  const [tasks, locks, ...rows] = await Promise.all([
    fetchAllByIds(paid.map(keyOf), (part) => supabaseAdmin.from('tasks').select('id, auto_key').in('auto_key', part).order('id')),
    fetchAllByIds(paid.map((p) => p.razorpay_order_id), (part) => supabaseAdmin.from('slot_locks')
      .select('id, order_id, status, scheduled_date, scheduled_time').in('order_id', part).order('id')),
    ...['sessions', 'refund_requests', 'client_packages', 'assessment_sessions'].map(known),
  ]);
  const has = new Set(rows.flat().map((r) => r.payment_id));
  const booked = new Set(rows[0].map((r) => r.payment_id));
  const told = new Set(tasks.map((t) => t.auto_key));
  const lockOf = new Map(locks.map((l) => [l.order_id, l]));
  return paid.filter((p) => booked.has(p.id) || (!has.has(p.id) && (all || !told.has(keyOf(p)))))
    .map((p) => ({ ...p, told: told.has(keyOf(p)), lock: lockOf.get(p.razorpay_order_id) || null, booked: booked.has(p.id) }))
    .filter((p) => p.booked || p.lock?.status !== 'SESSION_CREATED');
}

/** Is the assessment this payment names there, and still not confirmed? */
async function assessmentNotBooked(payment) {
  const id = payment.razorpay_params?.notes?.assessmentSessionId;
  if (!id) return false;
  const { data, error } = await supabaseAdmin.from('assessment_sessions').select('id, status').eq('id', id).maybeSingle();
  if (error) throw error;
  return data?.status === 'reserved';
}

async function tell(payment, booked) {
  const back = await alreadyBack(payment.razorpay_payment_id);
  const amount = `₹${Number(payment.amount).toLocaleString('en-IN')}`;
  const which = `Razorpay payment ${payment.razorpay_payment_id || '-'} (order ${payment.razorpay_order_id})`;
  const nothing = back.whole ? { title: `Paid and sent back, nothing was booked: ${amount}`, details: `${which} has no session. ${back.text} Please check with the client whether they still want a time.` }
    : back.none ? { title: `Paid, but nothing was booked or refunded: ${amount}`, details: `${which} has no session and no refund. Please book a time with the client, or send the money back.` }
      : { title: `Paid, but nothing was booked: ${amount}`, details: `${which} has no session. ${back.text} Please book a time with the client, or send back what is left.` };
  await require('../utils/razorpayRefunds').financeTask({
    ...(booked ? { title: `Paid and booked, but not finished: ${amount}`, details: `${which} has its session, but it could not be written on the payment, or the package it bought could not be recorded. Please ask the technical team to look at it, so that the client does not lose the other sessions of a package. koott-b goes on trying.` } : nothing),
    auto_key: keyOf(payment),
  });
}

/** @returns {Promise<{ found: number, retried: number, tasks: number }>} */
async function settlePaidWithNothing() {
  const now = Date.now();
  const found = await findPaidWithNothing(now);
  const out = { found: found.length, retried: 0, tasks: 0 };
  for (const p of found) {
    const { lock } = p;
    const assessment = isAssessmentPayment(p);
    const young = now - new Date(p.completed_at).getTime() < BY_ITSELF;
    if (young && lock?.status === 'PAYMENT_SUCCESS') continue; // booking-recovery's own
    try {
      // Its own session is found by the same path, and written on the payment.
      if (p.booked || (lock && young && !assessment && istWallTime(lock.scheduled_date, lock.scheduled_time) > new Date())) {
        out.retried += 1;
        try {
          await require('../utils/razorpayRecovery').recoverIfPaid(p.razorpay_order_id);
        } catch (e) { console.warn('booking-recovery: paid with nothing, trying again next run', p.id, e?.message); }
        if (young) continue; // still nothing: found again by the next run, and a task after two hours
        const { data: after, error } = await supabaseAdmin.from('payments').select('session_id').eq('id', p.id).maybeSingle();
        if (error) throw error;
        if (after?.session_id) continue;
      }
      if (assessment && !p.booked && !(await assessmentNotBooked(p))) continue;
      out.tasks += 1;
      await tell(p, p.booked);
    } catch (e) { console.warn('booking-recovery: paid with nothing, not settled', p.id, e?.message); } // the others go on
  }
  return out;
}

module.exports = { settlePaidWithNothing, findPaidWithNothing, assessmentNotBooked };
