/**
 * What a paid online booking's session takes from its payments row (story 3.14, requirements
 * 4 and 6) — the seam 12.1's insertSessionRow keeps (Seam 2026-12-13 in the 12.1 story):
 *
 *   paidSessionFields(payment)   { price } and, when the payment says who the session is for,
 *                                { booking_for }. price is utils/tax.sessionPriceOf: the amount
 *                                as before, or under tax_mode 'added' the amount without the GST,
 *                                so payouts and commission never count the tax. With no GST and
 *                                no booking_for this is exactly { price: payment.amount }, the
 *                                value every insert path wrote before.
 *   PAYMENT_COLUMNS_0049         the payments columns it reads (migration 0049)
 *   readPaymentWith0049(query, columns)
 *                                runs query(selectString) with the 0049 columns added to
 *                                `columns`; on a database before 0049 ("column … does not
 *                                exist", 42703) runs it again without them, so a booking never
 *                                fails because the migration has not reached that database
 *
 * Every session-writing path of a paid online booking uses it through
 * services/sessionCreationService.insertSessionRow(row, { paidBy: payment }) (story 12.1):
 * paymentController handlePaymentSuccess (the insert and its retry), razorpayWebhookController
 * handleLegacyPaymentDirect, sessionCreationService createSessionFromSlotLock and
 * clientController bookSessionWithCredit.
 */
const { sessionPriceOf } = require('./tax');
const { bookingForAnswer } = require('./bookingFor');

const PAYMENT_COLUMNS_0049 = Object.freeze(['tax_amount', 'tax_mode', 'booking_for']);

function paidSessionFields(payment) {
  const fields = { price: sessionPriceOf(payment) };
  const bookingFor = bookingForAnswer(payment?.booking_for);
  if (bookingFor) fields.booking_for = bookingFor;
  return fields;
}

async function readPaymentWith0049(query, columns) {
  const result = await query([...columns, ...PAYMENT_COLUMNS_0049].join(', '));
  if (result?.error?.code !== '42703' || !PAYMENT_COLUMNS_0049.some((c) => String(result.error.message || '').includes(c))) return result;
  return query(columns.join(', '));
}

module.exports = { PAYMENT_COLUMNS_0049, paidSessionFields, readPaymentWith0049 };
