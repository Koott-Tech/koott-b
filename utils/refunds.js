/**
 * Refund requests (table refund_requests, migration 0023).
 *
 * A paid session that is cancelled — by the client in their profile, by staff with
 * "Cancel & refund", or found later by the automatic-task runner — becomes one refund
 * request for Operations. Nothing is refunded here: Operations checks it and presses
 * Refund (controllers/refundsController.js), which asks Razorpay.
 *
 * A session of a package goes through utils/packageRefunds.js (story 5.8): its request suggests
 * that session's equal share of what was paid, never the whole price.
 *
 * createRefundRequest never throws: a request that cannot be saved must never break the
 * cancellation itself (it is logged, and the automatic-task runner tries again).
 */
const env = require('../config/env');
const { supabaseAdmin } = require('../config/supabase');

const OPEN = ['pending', 'processing', 'failed'];
const LIVE = ['booked', 'rescheduled', 'confirmed', 'scheduled', 'upcoming'];
const rupees = (v) => Math.round((Number(v) || 0) * 100) / 100;

/** The extra payment for moving a no-show (utils/noShowRescheduleFee.js): never the session's own. */
const { isFee: isNoShowFee } = require('./noShowRescheduleFee');

/** The payment behind a session: sessions.payment_id, else a payment row pointing at the session. */
async function paymentForSession(session, { orThrow = false } = {}) {
  if (session.payment_id) {
    const { data, error } = await supabaseAdmin.from('payments').select('*').eq('id', session.payment_id).maybeSingle();
    if (error && orThrow) throw error;
    if (data) return data;
  }
  const { data, error } = await supabaseAdmin.from('payments').select('*').eq('session_id', session.id)
    .in('status', ['success', 'completed', 'captured', 'paid', 'refunded']).order('created_at', { ascending: false }).limit(20);
  if (error && orThrow) throw error;
  return (data || []).find((p) => !isNoShowFee(p)) || null;
}

/** What a single session cost the client (a session of a package: utils/packageRefunds.js). */
function sessionAmount(session, payment) {
  const own = Number(session.amount) || Number(session.price) || 0;
  if (!payment) return rupees(own);
  const paid = Number(payment.amount) || 0;
  return rupees(Math.min(paid || own, own || paid));
}

// The client cancelled: here, or found so by the daily look (autoTasksService). Not staff, and not
// 'client_request', where the session is still booked.
const BY_CLIENT = ['client', 'system'];
/** Staff started it, or recorded it as paid back. (What Razorpay took and then could not finish stays in view.) */
const isDecided = (r) => ['processing', 'refunded'].includes(r.status) || (r.status === 'failed' && Boolean(r.razorpay_refund_id));

/**
 * May the client see this request as a refund, "on its way" and with an amount? Once it is decided.
 * Before that only where Razorpay sends it without staff: the client's own cancellation of a single
 * session paid online. Not one under `staff` (a package), paid by hand, opened by staff, or asking
 * to cancel a session that is still booked; and never such a one that staff refuse.
 */
const clientMaySee = (r) => isDecided(r)
  || (Boolean(r.razorpay_payment_id) && r.package_rule !== 'staff' && BY_CLIENT.includes(r.source));

/**
 * The client cancelled and read that the refund follows once it is verified. Until staff send or
 * refuse it, or the session is booked again, this is what they see of it: never an amount, a reason
 * or who decides. Never a request that clientMaySee shows. (A package needs a known payment: without
 * one the client was promised nothing.)
 */
const isVerifying = (r) => !clientMaySee(r) && ['pending', 'failed'].includes(r.status) && BY_CLIENT.includes(r.source)
  && (Boolean(r.payment_id) || !r.package_rule) && Boolean(r.session) && !LIVE.includes(r.session.status);
const beingVerified = ({ id, session_id, created_at, razorpay_payment_id }) => ({
  id, session_id, created_at,
  refund: razorpay_payment_id ? 'after_check' : 'by_hand', // the words of refundOnCancel
});

/**
 * Open a refund request for a cancelled session (or return the open one).
 * @param {object} p
 * @param {string} p.sessionId
 * @param {'client'|'staff'|'system'} p.source
 * @param {{type:string,id:string}|null} p.requestedBy
 * @param {string} [p.reason]
 * @param {boolean} [p.orThrow] for the automatic look, which has to know that it failed
 * @returns {Promise<object|null>} the request, or null when there is nothing to refund
 */
async function createRefundRequest({ sessionId, source = 'staff', requestedBy = null, reason = null, orThrow = false }) {
  try {
    const { data: session, error: readError } = await supabaseAdmin.from('sessions')
      .select('*').eq('id', sessionId).maybeSingle();
    if (readError) throw readError;
    if (!session) return null;
    // A plan session (story 8.2) is given back to its plan when cancelled, as a package session
    // is; it is never refunded on its own (plan refunds are held).
    if (await require('../services/planPurchaseService').isPlanSession(session)) return null;
    const { data: open } = await supabaseAdmin.from('refund_requests').select('*').eq('session_id', session.id).in('status', OPEN).maybeSingle();
    if (open) return open;

    const { packageOf, cancelPackageSession } = require('./packageRefunds');
    const pkg = await packageOf(session);
    if (pkg) {
      // Already cancelled some other way. No money moves by itself from here, whatever the setting.
      if (LIVE.includes(session.status)) return null;
      const rule = session.package_cancel_rule || (env.PACKAGE_SESSION_REFUND === 'give_back' ? 'give_back' : 'staff');
      const out = await cancelPackageSession({ session, pkg, status: session.status, rule, source, requestedBy, reason });
      return out.ok ? out.request : null;
    }

    const payment = await paymentForSession(session, { orThrow });
    if (payment && payment.status === 'refunded') return null; // already refunded in full
    const amount = sessionAmount(session, payment);
    if (!(amount > 0)) return null; // a free / credit session: nothing to refund

    const row = {
      session_id: session.id,
      payment_id: payment?.id || null,
      client_id: session.client_id || payment?.client_id || null,
      psychologist_id: session.psychologist_id || null,
      razorpay_payment_id: payment?.razorpay_payment_id || null,
      currency: payment?.currency || 'INR',
      amount_paid: rupees(payment ? Number(payment.amount) || amount : amount),
      amount_suggested: amount,
      source,
      reason: reason ? String(reason).slice(0, 500) : null,
      requested_by_type: requestedBy?.type || (source === 'system' ? 'system' : null),
      requested_by_id: requestedBy?.id || null,
    };
    const { data, error } = await supabaseAdmin.from('refund_requests').insert(row).select('*').single();
    if (error) {
      if (error.code === '23505') { // made a moment ago by a parallel cancel
        const again = await supabaseAdmin.from('refund_requests').select('*').eq('session_id', session.id).in('status', OPEN).maybeSingle();
        return again.data || null;
      }
      throw error;
    }
    return data;
  } catch (e) {
    if (!/does not exist|Could not find the table/i.test(e.message || '')) console.warn('⚠️ Refund request not saved:', e.message);
    if (orThrow) throw e;
    return null;
  }
}

/**
 * How the money comes back if the client cancels this session now, in time. The site says it before
 * they confirm, so nothing uncertain is promised:
 *   'automatic'    Razorpay sends it at once         'after_check'  staff check, then Razorpay sends it
 *   'by_hand'      paid outside Razorpay             'plan' | 'package'  no money: the session goes back there
 *   null           no payment to go by, or all of it went back already
 */
async function refundOnCancel(session, hoursAhead) {
  if (await require('../services/planPurchaseService').isPlanSession(session)) return 'plan';
  const { packageOf, ruleFor } = require('./packageRefunds');
  const pkg = await packageOf(session);
  const rule = pkg ? ruleFor(hoursAhead) : null;
  if (rule === 'give_back') return 'package';
  const payment = pkg ? pkg.payment : await paymentForSession(session);
  if (!payment || payment.status === 'refunded') return null;
  if (!((pkg ? Number(payment.amount) : sessionAmount(session, payment)) > 0)) return null;
  if (!payment.razorpay_payment_id || (rule === 'share' && !(pkg.share > 0))) return 'by_hand';
  return rule === 'staff' ? 'after_check' : 'automatic';
}

/** Is a refund of this client open or on its way? Their account stays until it is decided. */
async function hasOpenRefund(clientId) {
  const { data, error } = await supabaseAdmin.from('refund_requests').select('id').eq('client_id', clientId)
    .in('status', ['pending', 'failed', 'processing']).limit(1);
  if (error) {
    if (require('./schemaReady').isMissing(error)) return false;
    throw error;
  }
  return Boolean(data?.length);
}

module.exports = { hasOpenRefund, refundOnCancel, createRefundRequest, paymentForSession, sessionAmount, isNoShowFee, clientMaySee, isVerifying, beingVerified, OPEN, rupees };
