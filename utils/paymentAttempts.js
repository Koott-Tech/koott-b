/**
 * A failed payment ATTEMPT is not a failed ORDER.
 *
 * Razorpay Checkout keeps the order open after an attempt fails (card declined,
 * netbanking cancelled) so the client can try another method on the same order.
 * Each failed attempt fires `payment.failed` — in the browser, which posts to
 * /payment/failure, and as a webhook. Treating that as final marked the payment
 * `failed` and released the slot, so a successful retry on the same order took
 * the money and created no session.
 *
 * So a failed attempt is only recorded. The hold stays until it expires; the
 * expiry job (slotLockService.releaseExpiredSlots) then asks Razorpay once more
 * and fails the order only if nothing was paid. "Try again" in the booking flow
 * opens a new order, which replaces the client's earlier hold.
 */

/**
 * What to do with a failure callback for this payment record.
 * @returns {'final'|'duplicate'|'record'}
 *   final     — the payment is no longer pending (paid, failed, refunded): leave it alone
 *   duplicate — this exact attempt was already recorded
 *   record    — store the attempt; keep the payment pending and the slot held
 */
const classifyFailedAttempt = (paymentRecord, params = {}) => {
  if (!paymentRecord || paymentRecord.status !== 'pending') return 'final';
  const attemptId = params?.error?.metadata?.payment_id;
  const recordedId = paymentRecord.razorpay_response?.error?.metadata?.payment_id;
  if (attemptId && recordedId && attemptId === recordedId) return 'duplicate';
  return 'record';
};

module.exports = { classifyFailedAttempt };
