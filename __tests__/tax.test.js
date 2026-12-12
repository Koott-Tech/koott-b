/**
 * Story 3.14, requirement 5 (R3; B2): utils/tax.js — taxFor(subtotal) → { mode, ratePercent,
 * taxAmount, total } under off / added / included, every amount rounded half up to the paisa,
 * and the session price a paid booking carries (under `added` the amount without the GST).
 * The order route and GET /api/public/tax are in gstOrders.test.js / bookingAccountData.test.js.
 */
const { taxFor, taxSetting, publicTax, paymentTaxColumns, sessionPriceOf } = require('../utils/tax');

const saved = { mode: process.env.GST_MODE, rate: process.env.GST_RATE_PERCENT };
afterEach(() => {
  if (saved.mode === undefined) delete process.env.GST_MODE; else process.env.GST_MODE = saved.mode;
  if (saved.rate === undefined) delete process.env.GST_RATE_PERCENT; else process.env.GST_RATE_PERCENT = saved.rate;
});

const off = { mode: 'off', ratePercent: 18 };
const added = (ratePercent = 18) => ({ mode: 'added', ratePercent });
const included = (ratePercent = 18) => ({ mode: 'included', ratePercent });

describe('taxFor — off', () => {
  it.each([0, 1, 749, 1500, 1349.5, 999.99])('charges no GST on %p and returns the subtotal itself', (subtotal) => {
    expect(taxFor(subtotal, off)).toEqual({ mode: 'off', ratePercent: 0, taxAmount: 0, total: subtotal });
  });

  it('is the default (GST_MODE unset)', () => {
    delete process.env.GST_MODE;
    delete process.env.GST_RATE_PERCENT;
    expect(taxSetting()).toEqual({ mode: 'off', ratePercent: 0 });
    expect(taxFor(1500)).toEqual({ mode: 'off', ratePercent: 0, taxAmount: 0, total: 1500 });
  });
});

describe('taxFor — added', () => {
  it.each([
    [1500, 18, 270, 1770],
    [749, 18, 134.82, 883.82],
    [1349.5, 18, 242.91, 1592.41],
    [1000, 12.5, 125, 1125],
    [0.25, 18, 0.05, 0.3], // 4.5 paise → 5 (half up)
    [0.75, 18, 0.14, 0.89], // 13.5 paise → 14
    [0.03, 18, 0.01, 0.04], // 0.54 paise → 1
    [0.02, 18, 0, 0.02], // 0.36 paise → 0
    [1500, 0, 0, 1500],
    [1500, 28, 420, 1920],
  ])('subtotal %p at %p%% → GST %p, total %p', (subtotal, rate, taxAmount, total) => {
    expect(taxFor(subtotal, added(rate))).toEqual({ mode: 'added', ratePercent: rate, taxAmount, total });
  });

  it('reads the settings', () => {
    process.env.GST_MODE = 'added';
    process.env.GST_RATE_PERCENT = '18';
    expect(taxSetting()).toEqual({ mode: 'added', ratePercent: 18 });
    expect(taxFor(1500)).toEqual({ mode: 'added', ratePercent: 18, taxAmount: 270, total: 1770 });
  });
});

describe('taxFor — included', () => {
  it.each([
    [1180, 18, 180], // 1180 − 1180/1.18 = 180
    [1500, 18, 228.81], // 228.8135… → 228.81
    [749, 18, 114.25], // 114.2542… → 114.25
    [1349.5, 18, 205.86], // 205.8559… → 205.86
    [1125, 12.5, 125],
    [0.59, 18, 0.09], // 9.0 paise
    [1500, 0, 0],
  ])('subtotal %p at %p%% holds GST %p; the total is the subtotal', (subtotal, rate, taxAmount) => {
    expect(taxFor(subtotal, included(rate))).toEqual({ mode: 'included', ratePercent: rate, taxAmount, total: subtotal });
  });

  it('works in whole paise, so an exact share stays exact', () => {
    // 295 paise × 1800 / 11800 = 45 paise exactly (in floats 2.95 − 2.95 / 1.18 is 0.44999…).
    expect(taxFor(2.95, included(18)).taxAmount).toBe(0.45);
    // A half paisa rounds up: 1.18 rupees at 18% included = 118 × 1800 / 11800 = 18 paise;
    // 0.03 at 18% included = 3 × 1800 / 11800 = 0.4576… → 0 paise.
    expect(taxFor(1.18, included(18)).taxAmount).toBe(0.18);
    expect(taxFor(0.03, included(18)).taxAmount).toBe(0);
  });
});

describe('taxFor — refuses what is not an amount or a rate', () => {
  it.each([-1, NaN, 'abc', Infinity])('subtotal %p', (s) => expect(() => taxFor(s, added())).toThrow(RangeError));
  it.each([-1, 29, NaN])('rate %p', (r) => expect(() => taxFor(100, added(r))).toThrow(RangeError));
  it('an unknown mode reads as off', () => expect(taxFor(100, { mode: 'on', ratePercent: 18 })).toEqual({ mode: 'off', ratePercent: 0, taxAmount: 0, total: 100 }));
});

describe('publicTax, paymentTaxColumns, sessionPriceOf', () => {
  it('publicTax answers the mode and the rate charged (0 when off)', () => {
    delete process.env.GST_MODE;
    expect(publicTax()).toEqual({ mode: 'off', ratePercent: 0 });
    process.env.GST_MODE = 'included';
    process.env.GST_RATE_PERCENT = '18';
    expect(publicTax()).toEqual({ mode: 'included', ratePercent: 18 });
  });

  it('stores no tax column under off, all three otherwise', () => {
    expect(paymentTaxColumns(taxFor(1500, off))).toEqual({});
    expect(paymentTaxColumns(taxFor(1500, added()))).toEqual({ tax_amount: 270, tax_rate: 18, tax_mode: 'added' });
    expect(paymentTaxColumns(taxFor(1500, included()))).toEqual({ tax_amount: 228.81, tax_rate: 18, tax_mode: 'included' });
  });

  it('gives a session the amount as before, or under added the amount without the GST', () => {
    expect(sessionPriceOf({ amount: 1500 })).toBe(1500);
    expect(sessionPriceOf({ amount: 1500, tax_amount: 0, tax_mode: null })).toBe(1500);
    expect(sessionPriceOf({ amount: 1500, tax_amount: 228.81, tax_mode: 'included' })).toBe(1500);
    expect(sessionPriceOf({ amount: 1770, tax_amount: 270, tax_mode: 'added' })).toBe(1500);
    expect(sessionPriceOf({ amount: 1592.41, tax_amount: 242.91, tax_mode: 'added' })).toBe(1349.5);
    expect(sessionPriceOf({ amount: '883.82', tax_amount: '134.82', tax_mode: 'added' })).toBe(749);
  });
});

describe('utils/paidSessionFields — what a paid session takes from its payment (12.1\'s seam)', () => {
  const { paidSessionFields, readPaymentWith0049, PAYMENT_COLUMNS_0049 } = require('../utils/paidSessionFields');
  const FOR = { name: 'Amma Test', relationship: 'Mother', age: 58 };

  it('is exactly { price: amount } with no GST and no booking_for (as every insert path wrote before)', () => {
    expect(paidSessionFields({ amount: 1500 })).toEqual({ price: 1500 });
    expect(paidSessionFields({ amount: 1500, tax_amount: 0, tax_mode: null, booking_for: null })).toEqual({ price: 1500 });
  });

  it('gives the subtotal under added and copies booking_for', () => {
    expect(paidSessionFields({ amount: 1770, tax_amount: 270, tax_mode: 'added', booking_for: FOR })).toEqual({ price: 1500, booking_for: FOR });
  });

  it('reads the 0049 columns, and falls back to the old ones on a database before 0049', async () => {
    const seen = [];
    const query = async (cols) => {
      seen.push(cols);
      return seen.length === 1
        ? { data: null, error: { code: '42703', message: 'column payments.tax_amount does not exist' } }
        : { data: { id: 'p1', amount: 1500 }, error: null };
    };
    const r = await readPaymentWith0049(query, ['id', 'amount']);
    expect(seen).toEqual([`id, amount, ${PAYMENT_COLUMNS_0049.join(', ')}`, 'id, amount']);
    expect(r.data).toEqual({ id: 'p1', amount: 1500 });
  });

  it('does not retry on any other error', async () => {
    const query = jest.fn(async () => ({ data: null, error: { code: '42703', message: 'column payments.other does not exist' } }));
    await readPaymentWith0049(query, ['id']);
    expect(query).toHaveBeenCalledTimes(1);
  });
});
