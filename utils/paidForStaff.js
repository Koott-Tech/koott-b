/**
 * Paid online, and only staff can tell what it was for (story 5.8). Nothing is booked and nothing is
 * sent back by itself: Finance gets one task (auto_key paid-nothing:<payment id>, the same as in
 * jobs/paidWithNothing.js), the payment is written down as paid, and from then on no notice, job or
 * browser touches it again.
 *
 *   unpaidSessionOf(payment, ids)   the client has a session at the paid time, and no Razorpay payment
 *                                   paid for it: perhaps this one was meant for it. (With one, the
 *                                   client paid twice, and this payment goes back as before.)
 *   bookedSince(payment, paidAt, razorpayPaymentId)   the client's session, with any therapist, that was
 *                                   made after the payment, without a Razorpay payment: staff booked it
 *                                   by hand, perhaps with another therapist as the time was taken. Not the next session of a package: its place was paid for
 *                                   before. Without paidAt (the browser and the jobs do not know it) every
 *                                   session since the order is looked at, and Razorpay is asked for the
 *                                   time only when there is one.
 *   paidAtOf(payment, entity)       Razorpay's own time of the payment, or null when `entity` has none
 *   reasonNotToBook(payment, { date, time, paidAt, razorpayPaymentId, held })   the task's text, or
 *                                   null: book it. Also when Finance has the task already, and, without
 *                                   a running hold, when the time has passed.
 *   hasPassed(date, time)           that text, or null
 *   financeHasIt(payment)           Finance has the task already
 *   isAssessmentPayment(payment)    it was for an assessment
 *   notAsOrdered(payment, razorpayPaymentId, entity, paidAt)   paid with another amount or currency than was
 *                                   ordered, partly sent back already, or failed: left to staff (story 7.3). Asking
 *                                   again changes nothing, so Razorpay is answered 200. null: as ordered
 *   tellIfOdd(payment, entity)      it is booked, and Razorpay's own payment has another amount or currency: one
 *                                   task for Finance. Only when Razorpay could not be asked before
 *                                   the booking. Throws when the task could not be written
 *   alreadyBack(razorpayPaymentId, limit)  what went back in Razorpay's own dashboard, for the task. `limit`:
 *                                   whileTheyWait, where a client may be waiting
 *   leaveToStaff({ payment, ... })  the task, then the payment, then the hold. Throws when the task
 *                                   could not be written, so that the next run does it again.
 */
const { supabaseAdmin } = require('../config/supabase');
const { istWallTime } = require('./istDate');

const ENDED = ['cancelled', 'canceled', 'refunded', 'refund_request'];
const taskKey = (paymentRowId) => `paid-nothing:${paymentRowId}`;
const inr = (n) => `₹${Number(n || 0).toLocaleString('en-IN')}`;
const read = async (query) => { const { data, error } = await query; if (error) throw error; return data || []; };
const when = (s) => `${s.scheduled_date} ${String(s.scheduled_time || '').slice(0, 5)} IST`;

/** Those that no Razorpay payment paid for, whichever of the two rows names the other. */
async function withoutOnlinePayment(sessions) {
  if (!sessions.length) return [];
  const columns = 'id, session_id, razorpay_order_id, status';
  const paidBy = sessions.map((s) => s.payment_id).filter(Boolean);
  const [named, naming] = await Promise.all([
    paidBy.length ? read(supabaseAdmin.from('payments').select(columns).in('id', paidBy)) : [],
    read(supabaseAdmin.from('payments').select(columns).in('session_id', sessions.map((s) => s.id))),
  ]);
  const online = [...named, ...naming].filter((p) => p.razorpay_order_id && !['refunded', 'failed'].includes(p.status));
  return sessions.filter((s) => !online.some((p) => p.id === s.payment_id || p.session_id === s.id));
}

const COLUMNS = 'id, payment_id, package_group_id, status, scheduled_date, scheduled_time, created_at';

async function unpaidSessionOf(payment, ids) {
  if (!ids.length || !payment.client_id) return null;
  const mine = await read(supabaseAdmin.from('sessions').select(COLUMNS).eq('client_id', payment.client_id).in('id', ids));
  return (await withoutOnlinePayment(mine.filter((s) => s.payment_id !== payment.id)))[0] || null;
}

/** When Razorpay says it was paid, or null when it cannot be asked. */
async function askWhenPaid(razorpayPaymentId) {
  if (!razorpayPaymentId) return null;
  try {
    const ask = () => require('../config/razorpay').getRazorpayInstance().payments.fetch(razorpayPaymentId);
    return Number((await require('./razorpayRecovery').whileTheyWait(ask)).created_at) * 1000 || null;
  } catch { return null; }
}

async function bookedSince(payment, paidAt, razorpayPaymentId) {
  const order = payment.created_at ? new Date(payment.created_at).getTime() : null;
  if (!payment.client_id || !(paidAt || order)) return null;
  const made = await read(supabaseAdmin.from('sessions').select(COLUMNS)
    .eq('client_id', payment.client_id).gt('created_at', new Date(paidAt || order).toISOString()));
  const byHand = await withoutOnlinePayment(made.filter((s) => s.payment_id !== payment.id && !(s.package_group_id && !s.payment_id) && !ENDED.includes(s.status)));
  if (!byHand.length || paidAt) return byHand[0] || null;
  const paid = await askWhenPaid(razorpayPaymentId) || order;
  return byHand.find((s) => new Date(s.created_at).getTime() > paid) || null;
}

/** Paid for an assessment (createPaymentOrder's notes). */
const isAssessmentPayment = (payment) => {
  const notes = payment.razorpay_params?.notes || {};
  return Boolean(notes.assessmentSessionId) || notes.assessmentType === 'assessment';
};

/** When the client paid: Razorpay's own time (never before the order), or null when it is not known. */
const paidAtOf = (payment, entity) => {
  const paid = Number(entity?.created_at) * 1000 || 0;
  return paid ? Math.max(paid, payment.created_at ? new Date(payment.created_at).getTime() : 0) : null;
};

const forSession = (session) => `The client already has a session (${when(session)}, session ${session.id}) that no Razorpay payment paid for. If this payment was for it, nothing needs to be sent back. If it was paid in another way, please send this payment back.`;

const financeHasIt = async (payment) => (await read(supabaseAdmin.from('tasks').select('id').eq('auto_key', taskKey(payment.id)).limit(1))).length > 0;
const FINANCE_DECIDES = 'Finance decides about this payment.';

const hasPassed = (date, time) => (istWallTime(date, time) <= new Date()
  ? `The time that was paid for (${when({ scheduled_date: date, scheduled_time: time })}) had passed before koott-b knew of the payment, so nothing was booked. Please check with the client: book a time, or send the money back.`
  : null);

async function reasonNotToBook(payment, { date, time, paidAt, razorpayPaymentId, held }) {
  if (await financeHasIt(payment)) return FINANCE_DECIDES;
  const since = await bookedSince(payment, paidAt, razorpayPaymentId || payment.razorpay_payment_id);
  if (since) return forSession(since);
  return held ? null : hasPassed(date, time);
}

/** What of this payment went back in Razorpay's own dashboard, as a sentence for staff. Never throws. */
async function alreadyBack(razorpayPaymentId, limit = (ask) => ask()) {
  if (!razorpayPaymentId) return { whole: false, text: 'Please check in Razorpay whether money was sent back.' };
  try {
    const p = await limit(() => require('../config/razorpay').getRazorpayInstance().payments.fetch(razorpayPaymentId));
    const back = Number(p.amount_refunded || 0) / 100;
    if (!(back > 0)) return { whole: false, none: true, text: 'Nothing of it was sent back so far.' };
    const whole = Number(p.amount_refunded) >= Number(p.amount);
    return { whole, text: whole ? 'The whole payment was already sent back in Razorpay.' : `${inr(back)} of it was already sent back in Razorpay.` };
  } catch (e) {
    return { whole: false, text: 'Razorpay could not be asked whether money was already sent back: please check there first.' };
  }
}

async function leaveToStaff({ payment, razorpayPaymentId, amountInr, amountText = null, details, paidAt = null }) {
  const { financeTask } = require('./razorpayRefunds');
  const back = await alreadyBack(razorpayPaymentId, require('./razorpayRecovery').whileTheyWait);
  const written = await financeTask({
    title: `Paid online, please check what it was for: ${amountText || inr(amountInr)}`,
    details: `Razorpay payment ${razorpayPaymentId || '-'} (order ${payment.razorpay_order_id}). ${details} ${back.text}`,
    auto_key: taskKey(payment.id),
  });
  if (!written) throw new Error('The task for Finance could not be written');
  const { error } = await supabaseAdmin.from('payments')
    .update({ status: 'success', razorpay_payment_id: razorpayPaymentId, completed_at: payment.completed_at || new Date(paidAt || Date.now()).toISOString() })
    .eq('id', payment.id).neq('status', 'refunded');
  if (error) throw error;
  await require('../services/slotLockService').updateSlotLockStatus(payment.razorpay_order_id, 'FAILED', { paymentId: razorpayPaymentId });
  // `closed`: Razorpay's notice is answered 200, and nothing asks again.
  return { success: false, error: 'LEFT_TO_STAFF', closed: true, refunded: false, message: 'Left to staff: a task was made for Finance.' };
}

/** Razorpay says that no money came with it, though its signature is right. */
const neverPaid = (entity) => ['failed', 'created'].includes(entity?.status);

/** `entity`: Razorpay's payment, or only { amount } where a part sent back later says nothing (it is booked already). */
function notAsOrdered(payment, razorpayPaymentId, entity, paidAt) {
  const paid = Number(entity?.amount) / 100;
  const foreign = entity?.currency && entity.currency !== 'INR' ? `${paid} ${entity.currency}` : null;
  let details = null;
  if (foreign || Number(entity?.amount) !== Math.round(Number(payment.amount) * 100)) {
    details = `The order was for ${inr(payment.amount)}, but ${foreign || inr(paid)} was paid, so nothing was booked. Please find out why, then book what the client paid for or send the money back.`;
  } else if (Number(entity.amount_refunded) > 0) {
    details = Number(entity.amount_refunded) >= Number(entity.amount)
      ? 'It was sent back in Razorpay before koott-b had booked it, so nothing was booked. Please ask the client whether they still want a time.'
      : 'A part of it was sent back in Razorpay before koott-b had booked it, so nothing was booked. Please find out why, then book what the client still pays for or send back the rest.';
  }
  if (!details && neverPaid(entity)) {
    details = 'Razorpay says that this payment failed, so nothing was booked. Please look in Razorpay whether the money arrived: if it did, book what the client paid for or send the money back.';
  }
  if (!details) return null;
  console.error('❌ Payment not as ordered:', { payment: payment.id, expected: Math.round(payment.amount * 100), received: entity?.amount, currency: entity?.currency, back: entity?.amount_refunded });
  return leaveToStaff({ payment, razorpayPaymentId, amountInr: paid, amountText: foreign, details, paidAt });
}

/** `refund-…`: such a task stays when the client's account goes (0080), as paid-nothing does. */
async function tellIfOdd(payment, entity) {
  const foreign = Boolean(entity?.currency) && entity.currency !== 'INR';
  if (!foreign && Number(entity?.amount) === Math.round(Number(payment.amount) * 100)) return;
  const paid = foreign ? `${Number(entity.amount) / 100} ${entity.currency}` : inr(Number(entity.amount) / 100);
  const written = await require('./razorpayRefunds').financeTask({
    title: `Booked, but paid with another amount: ${paid}`,
    details: `Razorpay payment ${entity.id} (order ${payment.razorpay_order_id}). The order was for ${inr(payment.amount)}, but ${paid} was paid. It is booked: Razorpay could not be asked before. Please find out why, then ask the client for the rest or send back what is too much.`,
    auto_key: `refund-odd:${payment.id}`,
  });
  if (!written) throw new Error('The task for Finance could not be written');
}

module.exports = {
  tellIfOdd, neverPaid, notAsOrdered, isAssessmentPayment, taskKey, unpaidSessionOf, withoutOnlinePayment, bookedSince, paidAtOf, reasonNotToBook, financeHasIt, FINANCE_DECIDES, hasPassed, forSession, alreadyBack, leaveToStaff,
};
