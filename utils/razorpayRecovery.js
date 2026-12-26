/**
 * Ask Razorpay what really happened to an order before the cleanup jobs give up on it.
 *
 * A client can pay and then lose the connection (or close the app) before the browser
 * tells us, and the webhook may be missing or late. Without this check the cleanup job
 * marked such payments "failed" after ~15 minutes: money taken, no session, no alert.
 *
 *   orderPaymentState(orderId) -> { state: 'captured' | 'authorized' | 'unpaid', payment? }
 *                                 throws when Razorpay cannot be asked (then do nothing)
 *   asRazorpayHasIt(id, payment) -> Razorpay's own payment, for the callers that know only its number (the
 *                                 browser, the jobs): its real amount, currency and what was sent back
 *                                 (story 7.3). No answer in 3 seconds: as it was ordered, since the
 *                                 client has paid and Razorpay's signature or notice said so before
 *   whileTheyWait(ask)         -> the answer of ask(), a question to Razorpay, or a throw after 3 seconds: for one
 *                                 that only reads, while a client waits. Never for an order or a refund: there
 *                                 an answer that is not known is worse than a wait. A late answer is dropped
 *   forWhoHasPaid(handler)     -> the handler of a request by a client who has just paid. All questions in it
 *                                 share the 3 seconds: when they are used up, the next one is not asked and
 *                                 throws. Only the waiting for Razorpay counts, not koott-b's own work, a
 *                                 therapist's turn, or a refund that is being sent
 *   ifTheyPaid(ask)            -> a question on the way to a refund: within those 3 seconds in such a request.
 *                                 Anywhere else (a client who cancels, staff, a notice, a job) as long as
 *                                 Razorpay takes: there a refund that is not sent would be left to staff
 *   recoverIfPaid(orderId)     -> { state, result? } and, when captured, creates the
 *                                 booking through the same path as the webhook
 */
const { AsyncLocalStorage } = require('async_hooks');
const { getRazorpayInstance } = require('../config/razorpay');

const WAIT_MS = 3000;
const whoHasPaid = new AsyncLocalStorage(); // { left: ms, over: true once it is answered }
const inTime = async (ask, ms) => require('../services/unknownPayments').inTime(ask(), ms);

/** @param otherwise  how it is asked outside such a request, and in what goes on after its answer */
async function shared(ask, otherwise) {
  const request = whoHasPaid.getStore();
  if (!request || request.over) return otherwise();
  if (request.left < 20) throw new Error('no answer in time'); // a timer may end a moment early
  const begun = performance.now();
  try { return await inTime(ask, request.left); } finally { request.left -= Math.floor(performance.now() - begun); }
}
const whileTheyWait = (ask) => shared(ask, () => inTime(ask, WAIT_MS));
const ifTheyPaid = (ask) => shared(ask, ask);
const forWhoHasPaid = (handler) => (req, res) => {
  const request = { left: WAIT_MS, over: false };
  return whoHasPaid.run(request, async () => { try { return await handler(req, res); } finally { request.over = true; } });
};

async function orderPaymentState(orderId) {
  const razorpay = getRazorpayInstance();
  const res = await razorpay.orders.fetchPayments(orderId);
  const items = (res && res.items) || [];
  const newest = (list) => list.sort((a, b) => (b.created_at || 0) - (a.created_at || 0))[0];
  const captured = newest(items.filter((p) => p.status === 'captured'));
  if (captured) return { state: 'captured', payment: captured };
  // Auto-capture is on, so "authorized" means the bank is still settling it.
  const authorized = newest(items.filter((p) => p.status === 'authorized'));
  if (authorized) return { state: 'authorized', payment: authorized };
  return { state: 'unpaid' };
}

async function asRazorpayHasIt(id, payment) {
  const ordered = { id, order_id: payment.razorpay_order_id, amount: Math.round(Number(payment.amount) * 100), currency: 'INR', status: 'captured' };
  try {
    const real = await whileTheyWait(() => getRazorpayInstance().payments.fetch(id));
    if (real?.id === id) return { ...real, order_id: ordered.order_id };
  } catch { /* below */ }
  console.warn('⚠️ Razorpay could not be asked for a payment, taken as ordered:', id);
  return ordered;
}

async function recoverIfPaid(orderId) {
  const found = await orderPaymentState(orderId);
  if (found.state !== 'captured') return found;
  // Required here, not at the top: the webhook controller requires slotLockService,
  // which requires this file.
  const { processPaymentCaptured } = require('../controllers/razorpayWebhookController');
  const p = found.payment;
  console.log('💡 Cleanup found a paid order with no booking — creating it now:', orderId);
  const result = await processPaymentCaptured({
    payment: { entity: { ...p, order_id: orderId } }, // whole, so its fee and method are kept
  }, `cleanup_${p.id}`, true);
  return { state: 'captured', result };
}

module.exports = { asRazorpayHasIt, orderPaymentState, recoverIfPaid, whileTheyWait, ifTheyPaid, forWhoHasPaid };
