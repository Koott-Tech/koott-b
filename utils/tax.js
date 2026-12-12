/**
 * GST on what a client is charged (story 3.14, requirements 5–6; B2; INV-6). Built switched
 * off: with GST_MODE=off (the default) every amount is the price as before, to the byte.
 *
 *   taxSetting()          { mode, ratePercent } from GST_MODE / GST_RATE_PERCENT (config/env.js);
 *                         ratePercent is 0 when the mode is off (no GST is charged)
 *   taxFor(subtotal)      { mode, ratePercent, taxAmount, total } for an amount in rupees:
 *                           off       taxAmount 0, total = subtotal
 *                           added     taxAmount = subtotal × rate / 100, total = subtotal + taxAmount
 *                           included  total = subtotal, taxAmount = subtotal − subtotal / (1 + rate / 100)
 *                         taxAmount is rounded half up to the paisa (worked in whole paise, so no
 *                         float error decides a rounding); total = subtotal + taxAmount (added).
 *   publicTax()           the answer of GET /api/public/tax: { mode, ratePercent }
 *   paymentTaxColumns(t)  the payments columns an order stores for taxFor's answer: none under
 *                         off (the row stays as before; the columns' defaults read 0 / null),
 *                         else { tax_amount, tax_rate, tax_mode }
 *   sessionPriceOf(p)     the price a paid session carries, from its payments row: under
 *                         tax_mode 'added' the amount without the GST (payouts and commission
 *                         never count it), else the amount as before
 *
 * The subtotal is the amount after any coupon (Decision 2026-12-13: what the client is charged).
 * Plan orders (8.2) call taxFor the same way.
 */
const env = require('../config/env');

const MODES = Object.freeze(['off', 'included', 'added']);

/** The setting now (config/env.js parses it on every read). */
function taxSetting() {
  const mode = MODES.includes(env.GST_MODE) ? env.GST_MODE : 'off';
  const ratePercent = mode === 'off' ? 0 : Number(env.GST_RATE_PERCENT);
  return { mode, ratePercent };
}

/** Rupees → whole paise (the amount is already at paisa precision; this only drops float noise). */
const toPaise = (rupees) => Math.round(Number(rupees) * 100);

/** numerator / denominator, both non-negative whole numbers, rounded half up. */
const divideHalfUp = (numerator, denominator) => Math.floor((2 * numerator + denominator) / (2 * denominator));

/**
 * @param {number} subtotal  rupees, the amount after any coupon
 * @param {{ mode: string, ratePercent: number }} [setting]  defaults to taxSetting()
 */
function taxFor(subtotal, setting = taxSetting()) {
  const amount = Number(subtotal);
  if (!Number.isFinite(amount) || amount < 0) throw new RangeError('taxFor: subtotal must be a non-negative number');
  const mode = MODES.includes(setting?.mode) ? setting.mode : 'off';
  if (mode === 'off') return { mode, ratePercent: 0, taxAmount: 0, total: subtotal };

  const ratePercent = Number(setting.ratePercent);
  if (!Number.isFinite(ratePercent) || ratePercent < 0 || ratePercent > 28) throw new RangeError('taxFor: rate must be 0 to 28');
  // The rate in hundredths of a percent (numeric(5,2)), so 18 → 1800 and 12.5 → 1250.
  const rateHundredths = Math.round(ratePercent * 100);
  const subtotalPaise = toPaise(amount);

  if (mode === 'added') {
    const taxPaise = divideHalfUp(subtotalPaise * rateHundredths, 10000);
    return { mode, ratePercent, taxAmount: taxPaise / 100, total: (subtotalPaise + taxPaise) / 100 };
  }
  // included: subtotal − subtotal / (1 + r/100) = subtotal × r / (100 + r), in hundredths.
  const taxPaise = divideHalfUp(subtotalPaise * rateHundredths, 10000 + rateHundredths);
  return { mode, ratePercent, taxAmount: taxPaise / 100, total: subtotal };
}

/** GET /api/public/tax: the line the booking's Review step shows, the same the order charges. */
const publicTax = () => taxSetting();

/** The payments columns for one order's tax (none under off: the row is written as before). */
function paymentTaxColumns(tax) {
  if (!tax || tax.mode === 'off') return {};
  return { tax_amount: tax.taxAmount, tax_rate: tax.ratePercent, tax_mode: tax.mode };
}

/** A paid session's price from its payments row (story 3.14, requirement 6). */
function sessionPriceOf(payment) {
  if (!payment) return payment;
  if (payment.tax_mode !== 'added') return payment.amount;
  const taxPaise = toPaise(payment.tax_amount || 0);
  return (toPaise(payment.amount) - taxPaise) / 100;
}

module.exports = { MODES, taxSetting, taxFor, publicTax, paymentTaxColumns, sessionPriceOf };
