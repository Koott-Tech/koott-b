const { supabaseAdmin } = require('../config/supabase');
const logger = require('../utils/logger');
const { saysInOrder } = require('../utils/linearText');

/**
 * Coupon rules live here so the public "check this code" endpoint and the
 * payment path apply exactly the same logic. The payment path must never trust
 * a discounted amount sent by the browser — it passes the code and the true
 * order amount, and gets the discount back.
 */

const PERCENTAGE = 'percentage';
const FIXED = 'fixed';

/** Round to paise so Razorpay never sees a fraction it cannot represent. */
function round2(n) {
  return Math.round((Number(n) + Number.EPSILON) * 100) / 100;
}

/**
 * Work out what a coupon takes off a given order amount.
 * @returns {{discount:number, final:number}}
 */
function computeDiscount(coupon, orderAmount) {
  const amount = Number(orderAmount) || 0;
  let discount;

  if (coupon.discount_type === FIXED) {
    discount = Number(coupon.discount_value) || 0;
  } else {
    discount = (amount * (Number(coupon.discount_value) || 0)) / 100;
    const cap = coupon.max_discount_amount;
    if (cap != null && discount > Number(cap)) discount = Number(cap);
  }

  // Never discount below zero, and never below the order amount.
  discount = Math.min(Math.max(discount, 0), amount);
  return { discount: round2(discount), final: round2(amount - discount) };
}

/**
 * The stored form of a typed code: trimmed and upper-cased (codes are saved upper-case,
 * couponController.buildRow). Story 12.2 (SB-11): compared with .eq, never a pattern, so `%`
 * and `_` are just characters and match nothing a caller did not type.
 */
const normaliseCode = (code) => String(code ?? '').trim().toUpperCase();

/** Fetch by exact code (any case typed, trimmed). */
async function findByCode(code) {
  const clean = normaliseCode(code);
  if (!clean) return null;
  const { data, error } = await supabaseAdmin
    .from('coupons')
    .select('*')
    .eq('code', clean)
    .maybeSingle();
  if (error) {
    logger.error({ event: 'coupon.lookup-failed', code: error.code }, 'Coupon lookup failed');
    return null;
  }
  return data || null;
}

/**
 * Validate a code for a specific client and order amount.
 *
 * Resolves to { valid:false, reason } rather than throwing, so callers can pass
 * the reason straight to the user.
 *
 * @param {{code:string, amount:number, clientId?:string}} args
 */
async function validateCoupon({ code, amount, clientId, couponPromise = null }) {
  // couponPromise: findByCode(code) already on its way (started alongside the caller's own
  // lookup); the same row either way.
  const coupon = couponPromise ? await couponPromise : await findByCode(code);
  if (!coupon) return { valid: false, reason: 'That coupon code is not recognised.' };

  if (!coupon.is_active) {
    return { valid: false, reason: 'That coupon is no longer active.' };
  }

  const now = new Date();

  // valid_from defaults to the DATABASE clock, which can run ahead of this
  // process — measured ~700ms against Supabase. Without a tolerance a coupon is
  // "not active yet" for a moment right after an admin creates it. Start time is
  // therefore lenient by a small window; expiry below stays strict, so an
  // expired coupon is never honoured.
  const START_SKEW_MS = 2 * 60 * 1000;
  if (coupon.valid_from && new Date(coupon.valid_from).getTime() - now.getTime() > START_SKEW_MS) {
    return { valid: false, reason: 'That coupon is not active yet.' };
  }
  if (coupon.expires_at && new Date(coupon.expires_at) <= now) {
    return { valid: false, reason: 'That coupon has expired.' };
  }

  const orderAmount = Number(amount) || 0;
  const minOrder = Number(coupon.min_order_amount) || 0;
  if (minOrder > 0 && orderAmount < minOrder) {
    return { valid: false, reason: `This coupon needs a minimum order of ₹${minOrder}.` };
  }

  // Count redemptions from the table rather than trusting redemption_count. Both counts are
  // sent together and checked in the same order as before (total first, then this client's).
  const totalCountP = coupon.max_redemptions != null
    ? supabaseAdmin
      .from('coupon_redemptions')
      .select('id', { count: 'exact', head: true })
      .eq('coupon_id', coupon.id)
      .then((ok) => ({ ok }), (err) => ({ err }))
    : null;
  const userCountP = clientId && coupon.per_user_limit != null
    ? supabaseAdmin
      .from('coupon_redemptions')
      .select('id', { count: 'exact', head: true })
      .eq('coupon_id', coupon.id)
      .eq('client_id', clientId)
      .then((ok) => ({ ok }), (err) => ({ err }))
    : null;
  const read = async (p) => { const r = await p; if ('err' in r) throw r.err; return r.ok; };
  if (coupon.max_redemptions != null) {
    const { count, error } = await read(totalCountP);
    if (error) {
      console.error('[couponService] total redemption count failed:', error);
      return { valid: false, reason: 'We could not verify that coupon just now.' };
    }
    if ((count || 0) >= coupon.max_redemptions) {
      return { valid: false, reason: 'That coupon has reached its usage limit.' };
    }
  }

  if (clientId && coupon.per_user_limit != null) {
    const { count, error } = await read(userCountP);
    if (error) {
      console.error('[couponService] per-user redemption count failed:', error);
      return { valid: false, reason: 'We could not verify that coupon just now.' };
    }
    if ((count || 0) >= coupon.per_user_limit) {
      return { valid: false, reason: 'You have already used this coupon.' };
    }
  }

  const { discount, final } = computeDiscount(coupon, orderAmount);
  if (discount <= 0) {
    return { valid: false, reason: 'That coupon does not apply to this booking.' };
  }

  return {
    valid: true,
    coupon,
    originalAmount: round2(orderAmount),
    discountAmount: discount,
    finalAmount: final,
    label: coupon.discount_type === FIXED
      ? `₹${Number(coupon.discount_value)} off`
      : `${Number(coupon.discount_value)}% off`,
  };
}

// The answers redeem_coupon's refusals give, the same words validateCoupon uses.
const REDEEM_REASONS = Object.freeze({
  not_found: 'That coupon code is not recognised.',
  limit_reached: 'That coupon has reached its usage limit.',
  user_limit_reached: 'You have already used this coupon.',
});
const COULD_NOT_VERIFY = 'We could not verify that coupon just now.';

/** PostgREST / Postgres answer for a function that is not there (0052 not applied yet). */
const isMissingFunction = (error) => error?.code === 'PGRST202' || error?.code === '42883'
  || /could not find the function/i.test(error?.message || '') || saysInOrder(error?.message, 'function ', ' does not exist');

/**
 * Claim one use of a coupon for an order about to be made (story 12.2, requirement 1; SB-11).
 * The limit check and the insert are one SQL function, redeem_coupon (migration 0052): it
 * locks the coupon row, counts against max_redemptions and per_user_limit, and inserts the
 * redemption, so the second of two orders racing for the last use is refused. Called before
 * the Razorpay order; the order and payment ids are added after (attachRedemption), and a
 * claim whose order is never made is given back (releaseRedemption). A coupon still counts as
 * used when the order is created, as before.
 *
 * → { ok: true, redemptionId } | { ok: false, reason } (reason: words for the client).
 */
async function redeemCoupon({ couponId, clientId, originalAmount, discountAmount, finalAmount }) {
  const { data, error } = await supabaseAdmin.rpc('redeem_coupon', {
    p_coupon_id: couponId,
    p_client_id: clientId || null,
    p_original_amount: originalAmount,
    p_discount_amount: discountAmount,
    p_final_amount: finalAmount,
  });

  if (error && isMissingFunction(error)) {
    // A database without 0052: record the use as before (validateCoupon's count check only).
    logger.warn({ event: 'coupon.redeem-function-missing' }, 'redeem_coupon missing (apply migration 0052): recording the use without the lock');
    const { data: row, error: insertError } = await supabaseAdmin
      .from('coupon_redemptions')
      .insert([{
        coupon_id: couponId,
        client_id: clientId || null,
        original_amount: originalAmount,
        discount_amount: discountAmount,
        final_amount: finalAmount,
      }])
      .select('id')
      .single();
    if (insertError) logger.error({ event: 'coupon.redemption-not-recorded', code: insertError.code }, 'Coupon redemption not recorded');
    return { ok: true, redemptionId: row?.id || null };
  }
  if (error || !data || typeof data !== 'object') {
    logger.error({ event: 'coupon.redeem-failed', code: error?.code }, 'Coupon could not be redeemed');
    return { ok: false, reason: COULD_NOT_VERIFY };
  }
  if (data.ok !== true) return { ok: false, reason: REDEEM_REASONS[data.reason] || COULD_NOT_VERIFY };
  return { ok: true, redemptionId: data.redemption_id || null };
}

/** Put the order's ids on its redemption row. A failure is logged, never fatal. */
async function attachRedemption(redemptionId, { orderId, paymentId, sessionId } = {}) {
  if (!redemptionId) return;
  const patch = {};
  if (orderId) patch.order_id = orderId;
  if (paymentId) patch.payment_id = paymentId;
  if (sessionId) patch.session_id = sessionId;
  const { error } = await supabaseAdmin.from('coupon_redemptions').update(patch).eq('id', redemptionId);
  if (error) logger.error({ event: 'coupon.redemption-attach-failed', code: error.code }, 'Order ids not written on the coupon redemption');
}

/** Give back a claimed use whose order was never made (release_coupon_redemption, 0052). */
async function releaseRedemption(redemptionId) {
  if (!redemptionId) return;
  const { error } = await supabaseAdmin.rpc('release_coupon_redemption', { p_redemption_id: redemptionId });
  if (!error) return;
  if (isMissingFunction(error)) {
    const { error: deleteError } = await supabaseAdmin.from('coupon_redemptions').delete().eq('id', redemptionId);
    if (!deleteError) return;
  }
  logger.error({ event: 'coupon.release-failed', code: error.code }, 'Coupon use not given back');
}

module.exports = {
  PERCENTAGE,
  FIXED,
  computeDiscount,
  findByCode,
  normaliseCode,
  validateCoupon,
  redeemCoupon,
  attachRedemption,
  releaseRedemption,
  round2,
};
