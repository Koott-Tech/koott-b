/**
 * What a client reads when they paid and the time could not be booked (story 5.8). The page that asks for the
 * booking (paymentStatusController) and the answer right after paying (refundTakenSlot) both take it from here.
 *
 *   takenSlotWords({ refunded, request })   refunded: the payment went back. request: its slot_taken refund request, or null
 *     went back, all of it                  BACK. Razorpay has taken the refund, though it may still be on its way
 *     not sent yet                          ITSELF: refund-check sends it
 *     sent without an answer, or refused    STAFF: nothing sends it again, a person does
 *     anything else                         CHECKING, which promises nothing and does not say that somebody took the time:
 *                                           no request (another amount was paid, or the client has that session already:
 *                                           leaveToStaff), one that staff closed (the client's email about it may not
 *                                           have gone out), only a part went back or is left, or it could not be read
 *   goesByItself(request)                   is it sent without anybody pressing Refund?
 */
const TAKEN = 'The time you picked was booked by someone else before your payment came through.';
const BACK = `${TAKEN} We have refunded the full amount; it usually reaches your account in 5–7 working days. Our team will contact you to find another time.`;
const ITSELF = `${TAKEN} Once your payment is verified, we will refund it automatically.`;
const STAFF = `${TAKEN} We will refund the full amount.`;
const CHECKING = 'This time could not be booked. We are checking your payment.';

const goesByItself = (request) => request?.slot_taken === true && request.status === 'pending';

function takenSlotWords({ refunded = false, request = null } = {}) {
  if (refunded) return BACK;
  if (!request) return CHECKING;
  const all = Number(request.amount_paid);
  if (request.status === 'refunded' || (request.status === 'processing' && request.razorpay_refund_id)) {
    return Number(request.amount_refunded) >= all ? BACK : CHECKING;
  }
  if (goesByItself(request)) return ITSELF;
  if (request.status === 'processing' || (request.status === 'failed' && Number(request.amount_suggested) >= all)) return STAFF;
  return CHECKING;
}

module.exports = { takenSlotWords, goesByItself };
