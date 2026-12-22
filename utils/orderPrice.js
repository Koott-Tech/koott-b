/**
 * Which stored prices an order can be made at. Checkout (controllers/paymentController.js) refuses
 * with PRICE_NOT_SET by this rule, and scripts/list-missing-prices.js lists by it, so the list and
 * the refusal cannot drift apart. Pure.
 *
 *   orderPrice(stored)        the price as a number, or null when there is none to charge
 *                             (null, not a number, 0 or less)
 *   assessmentAmount(row)     what a reservation of this assessment is made at: its own price, or
 *                             the default when it has none. The order is then priced from the
 *                             reservation, through orderPrice
 */
const DEFAULT_ASSESSMENT_PRICE = 5000;

function orderPrice(stored) {
  if (stored === null || stored === undefined) return null;
  const price = Number(stored);
  return Number.isFinite(price) && price > 0 ? price : null;
}

const assessmentAmount = (assessment) => assessment?.assessment_price || DEFAULT_ASSESSMENT_PRICE;

module.exports = { orderPrice, assessmentAmount, DEFAULT_ASSESSMENT_PRICE };
