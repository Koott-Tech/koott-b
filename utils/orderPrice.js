/**
 * Which stored prices an order can be made at. Checkout (controllers/paymentController.js) refuses
 * with PRICE_NOT_SET by this rule, and scripts/list-missing-prices.js lists by it, so the list and
 * the refusal cannot drift apart. Pure. No price is ever filled in: a missing one stops the sale.
 *
 *   orderPrice(stored)        the price as a number, or null when there is none to charge
 *                             (null, not a number, 0 or less)
 */
const PRICE_NOT_SET_MESSAGE = "This session can't be booked online right now. Chat with us to book.";

function orderPrice(stored) {
  if (stored === null || stored === undefined) return null;
  const price = Number(stored);
  return Number.isFinite(price) && price > 0 ? price : null;
}

module.exports = { orderPrice, PRICE_NOT_SET_MESSAGE };
