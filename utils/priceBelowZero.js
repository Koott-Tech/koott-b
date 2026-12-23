/**
 * Whether a staff form sends a price below ₹0. The staff addresses that save a price ask this
 * before they save anything or make a meeting (story 5.5): revenue and payouts are added up from it.
 */
const { fail } = require('./envelope');

const PRICES = ['price', 'total_amount', 'individual_session_price', 'psychiatrist_15min_price', 'psychiatrist_30min_price'];
const PRICE_LISTS = ['child_specialist_pricing', 'better_parent_pricing'];
const below = (value) => parseFloat(value) < 0;

const priceBelowZero = (body = {}) => PRICES.some((k) => below(body[k]))
  || PRICE_LISTS.some((k) => body[k] && typeof body[k] === 'object' && Object.values(body[k]).some(below))
  || (Array.isArray(body.packages) && body.packages.some((p) => below(p?.price)));

const refusePrice = (res) => fail(res, 400, "A price can't be below ₹0, so nothing was saved.");

module.exports = { priceBelowZero, refusePrice };
