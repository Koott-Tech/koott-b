/**
 * A payment that nobody told koott-b of (story 7.3): the client paid after the hold was over, or after
 * koott-b had closed the order as failed, and neither the browser nor Razorpay's notice arrived.
 *
 *   askForPayments()   run by booking-recovery, every 5 minutes: Razorpay's payments of the last 24 hours.
 *
 * What must come of each one that Razorpay has captured:
 *
 *   its row is pending or failed   the same path as Razorpay's notice: a session, a plan, a refund or a task.
 *                                  Still open 2 hours after the payment: one task for Finance, and closed
 *   any other row                  nothing: it is a booking, was sent back, or staff have it
 *   no row                         as a notice without a row (services/unknownPayments.js). Only with live
 *                                  payments: Razorpay's test account is shared by every test copy of koott-b
 *
 * One of the last 5 minutes is left alone, as the browser or the notice may be at it. Razorpay is asked
 * for each page with a time limit; when it does not answer, the job says that it failed.
 */
const env = require('../config/env');
const { supabaseAdmin } = require('../config/supabase');
const { razorpayKeys, getRazorpayInstance } = require('../config/razorpay');
const { isMissing } = require('../utils/schemaReady');
const { inTime, noticeWithoutRow } = require('./unknownPayments');
const logger = require('../utils/logger');

const MINUTE = 60e3;
const LOOK_BACK = 24 * 60 * MINUTE;
const TOO_NEW = 5 * MINUTE;
const BY_ITSELF = 120 * MINUTE;
const PAGE = 100;
const PAGES = 50; // more is no day of Koott's: then something is wrong, and a person should look
const ANSWER_MS = 10e3;

const must = ({ data, error }) => { if (error) throw error; return data || []; };
const foreign = new Set(); // seen by this program: Razorpay is asked once whose a payment is, not every 5 minutes

/** Every page of this time, or none: an answer that is not whole throws. */
async function paymentsOf(from, to) {
  const rzp = getRazorpayInstance();
  const out = [];
  for (let page = 0; page < PAGES; page += 1) {
    const { items } = await inTime(rzp.payments.all({ from, to, count: PAGE, skip: page * PAGE }), ANSWER_MS);
    out.push(...items);
    if (items.length < PAGE) return out;
  }
  throw new Error('Razorpay lists more payments than one run can read');
}

async function finish(payment, now) {
  const { processPaymentCaptured, isSettled } = require('../controllers/razorpayWebhookController');
  const result = await processPaymentCaptured({ payment: { entity: payment } }, `late_${payment.id}`, true);
  if (isSettled(result)) return 'settled';
  if (now - payment.created_at * 1000 < BY_ITSELF) return 'open';
  const row = must(await supabaseAdmin.from('payments').select('id, razorpay_order_id, status, completed_at').eq('razorpay_order_id', payment.order_id).limit(1))[0];
  if (!['pending', 'failed'].includes(row?.status)) return 'open'; // its row says paid by now: ./paidWithNothing.js looks after it
  await require('../utils/paidForStaff').leaveToStaff({
    payment: { ...row, completed_at: null }, razorpayPaymentId: payment.id, amountInr: payment.amount / 100, paidAt: payment.created_at * 1000,
    details: 'koott-b tried for two hours and could not finish it, so nothing was booked. Please book what the client paid for, or send the money back.',
  });
  return 'task';
}

/** @returns {Promise<{ seen: number, settled: number, tasks: number, errors: number }>} */
async function askForPayments(now = Date.now(), { withoutRow = env.RAZORPAY_USE_PRODUCTION } = {}) {
  const out = { seen: 0, settled: 0, tasks: 0, errors: 0 };
  if (!razorpayKeys().keyId) return out; // a Mac without Razorpay's keys
  const paid = (await paymentsOf(Math.floor((now - LOOK_BACK) / 1000), Math.floor((now - TOO_NEW) / 1000)))
    .filter((p) => p.status === 'captured' && p.order_id && !foreign.has(p.id));
  for (let i = 0; i < paid.length; i += PAGE) {
    const part = paid.slice(i, i + PAGE);
    out.seen += part.length;
    const rows = new Map(must(await supabaseAdmin.from('payments').select('razorpay_order_id, status').in('razorpay_order_id', part.map((p) => p.order_id)))
      .map((r) => [r.razorpay_order_id, r.status]));
    const kept = withoutRow ? await supabaseAdmin.from('unknown_payments').select('razorpay_payment_id').in('razorpay_payment_id', part.map((p) => p.id)) : {};
    const canKeep = withoutRow && !(kept.error && isMissing(kept.error)); // before 0090
    const known = new Set(canKeep ? must(kept).map((k) => k.razorpay_payment_id) : []);
    for (const payment of part) {
      try {
        const status = rows.get(payment.order_id);
        if (['pending', 'failed'].includes(status)) {
          const how = await finish(payment, now);
          if (how === 'settled') out.settled += 1;
          if (how === 'task') out.tasks += 1;
          logger.info({ event: 'razorpay.late', payment: payment.id, how }, 'A payment nobody told koott-b of');
        } else if (!status && canKeep && !known.has(payment.id)) {
          if ((await noticeWithoutRow('list', { payment: { entity: payment } })).foreign) foreign.add(payment.id);
        }
      } catch (e) {
        out.errors += 1;
        logger.warn({ event: 'razorpay.late', payment: payment.id, code: e?.code, message: e?.message }, 'A payment could not be looked at; the next run tries again');
      }
    }
  }
  if (out.errors) throw Object.assign(new Error(`${out.errors} of ${out.seen} payments could not be looked at`), { out });
  return out;
}

module.exports = { askForPayments };
