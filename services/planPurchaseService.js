/**
 * Buying a plan and booking with it (story 8.2; R8; AD-15; migration 0053).
 *
 * Orders (requirement 4; createPaymentOrder → paymentController.createPlanOrder):
 *   planRef(body)                 the plan an order names: { slug } or { id } from planSlug / planId,
 *                                 or null when the body names none (then it is not a plan order)
 *   findPlan(ref)                 the plan row (staff fields) or null; never throws for "not found"
 *   orderNotes(plan, clientId)    the Razorpay notes of a plan order: what was ordered (sessions,
 *                                 validity, therapist types) travels with the order, so the grant
 *                                 gives what the client paid for even if staff change the plan
 *                                 meanwhile. Ids and numbers only: no name, email or phone.
 *
 * The grant (requirement 5; both success paths reach it through razorpayWebhookController
 * processPaymentCaptured):
 *   grantPlanPurchase({ paymentRecord, payment })
 *                                 one client_packages row per payment, claimed by inserting with
 *                                 payment_id (unique, 0053): a second success — the other path, a
 *                                 replay, the same moment — gets 23505 and answers the first row.
 *                                 Then the payment is marked success and its receipt row is made
 *                                 (once: the receipt number is the payment's). No session.
 *
 * Booking from a purchase (requirement 7; clientController.bookRemainingSession):
 *   planBookingRefusal(cp, therapist, { scheduledDate, scheduledTime, now })
 *                                 null, or { status, code, message } for an expired plan, a time
 *                                 after expires_at (IST wall time against the instant), a therapist
 *                                 the purchase does not cover or not its bound one
 *   bindPlan(cp, psychologistId) / unbindPlan(cp, psychologistId)
 *                                 the first booking binds the purchase to its therapist with a
 *                                 compare-and-set (psychologist_id is null), so of two first
 *                                 bookings at once for two therapists only one binds
 *   perSessionPrice(cp)           the purchase's price ÷ its sessions, to the paisa (the price a
 *                                 plan session records; therapist pay for it is held, H-8.2-3)
 *   isPlanSession(session)        a session booked from a plan purchase (its group is one): a
 *                                 cancelled one gives the session back to the plan and is never
 *                                 refunded on its own (plan refunds are held)
 *
 * Reads and writes through supabaseAdmin only. Plans are read through planService's rule
 * (isBuyable): no plan is sold that the public list does not call buyable.
 */
const { supabaseAdmin } = require('../config/supabase');
const planService = require('./planService');
const { sessionPriceOf } = require('../utils/tax');
const { istWallTime } = require('../utils/istDate');

const DAY_MS = 24 * 60 * 60 * 1000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const MESSAGES = Object.freeze({
  PRICE_NOT_SET: "This plan can't be bought online right now. Chat with us to buy it.",
  COUPON_NOT_ALLOWED: "Coupons can't be used on plans.",
  PLAN_EXPIRED: 'This plan has ended, so its sessions can no longer be booked.',
  PLAN_EXPIRED_TIME: 'This time is after your plan ends. Please pick an earlier time.',
  PLAN_USED_UP: 'All sessions in this plan are used.',
  PLAN_NOT_FOR_THERAPIST: "This plan can't be used with this therapist.",
  NOT_YOUR_PLAN: "This plan isn't on your account.",
  THERAPIST_REQUIRED: 'Pick a therapist to book this plan with.',
});

const rupees = (v) => Math.round(Number(v) * 100) / 100;

// ── Orders ──────────────────────────────────────────────────────────────────────────────────
function planRef(body = {}) {
  const slug = typeof body.planSlug === 'string' ? body.planSlug.trim() : '';
  if (slug) return { slug };
  const id = typeof body.planId === 'string' ? body.planId.trim() : '';
  if (id) return UUID_RE.test(id) ? { id } : { slug: id };
  return null;
}

async function findPlan(ref) {
  if (!ref) return null;
  if (ref.slug && !planService.SLUG_RE.test(ref.slug)) return null;
  const { data, error } = await supabaseAdmin.from('plans')
    .select(planService.STAFF_FIELDS.join(', '))
    .eq(ref.id ? 'id' : 'slug', ref.id || ref.slug)
    .maybeSingle();
  if (error) {
    if (/does not exist|could not find the table/i.test(error.message || '') || error.code === '42P01' || error.code === 'PGRST205') return null;
    throw error;
  }
  return data ? { ...data, price: data.price == null ? null : Number(data.price), therapist_types: Array.isArray(data.therapist_types) ? data.therapist_types : [] } : null;
}

function orderNotes(plan, clientId) {
  return {
    kind: 'plan',
    planId: plan.id,
    planSlug: plan.slug,
    clientId,
    planSessions: String(plan.session_count),
    planValidityDays: String(plan.validity_days),
    planTherapistTypes: (plan.therapist_types || []).join(',').slice(0, 250),
  };
}

/** What was ordered: from the order's notes, else (an older order) from the plan now. */
function orderedTerms(paymentRecord, plan) {
  const notes = paymentRecord?.razorpay_params?.notes || {};
  const whole = (v) => (/^\d+$/.test(String(v ?? '')) && Number(v) >= 1 ? Number(v) : null);
  const sessions = whole(notes.planSessions) ?? whole(paymentRecord?.session_count) ?? whole(plan?.session_count);
  const validityDays = whole(notes.planValidityDays) ?? whole(plan?.validity_days);
  const types = typeof notes.planTherapistTypes === 'string'
    ? notes.planTherapistTypes.split(',').map((t) => t.trim()).filter(Boolean)
    : (plan?.therapist_types || []);
  return { sessions, validityDays, therapistTypes: types };
}

// ── The grant ───────────────────────────────────────────────────────────────────────────────
const GRANT_FIELDS = 'id, client_id, plan_id, payment_id, expires_at, purchased_at, session_count, remaining_sessions';

async function grantFor(paymentId) {
  const { data, error } = await supabaseAdmin.from('client_packages').select(GRANT_FIELDS).eq('payment_id', paymentId).maybeSingle();
  if (error) throw error;
  return data || null;
}

const answer = (cp, alreadyProcessed) => ({
  success: true,
  message: alreadyProcessed ? 'Payment already processed' : 'Payment processed and plan granted',
  alreadyProcessed,
  planPurchase: { clientPackageId: cp.id, planId: cp.plan_id, expiresAt: cp.expires_at ? new Date(cp.expires_at).toISOString() : null },
});

/**
 * @param {object} p
 * @param {object} p.paymentRecord  the payments row (id, amount, client_id, plan_id, status, completed_at, razorpay_params, tax_*)
 * @param {object} p.payment        Razorpay's payment entity (id, amount in paise, method, fee, tax)
 */
async function grantPlanPurchase({ paymentRecord, payment }) {
  const paymentId = payment?.id;
  const paidForStaff = require('../utils/paidForStaff');
  if (paymentRecord.status === 'refunded') return { success: false, message: 'Payment was refunded' };
  const odd = paidForStaff.notAsOrdered(paymentRecord, paymentId, paymentRecord.status === 'success' ? { amount: payment?.amount } : payment, paidForStaff.paidAtOf(paymentRecord, payment));
  if (odd) return odd;

  let cp = await grantFor(paymentRecord.id);
  let alreadyProcessed = Boolean(cp);
  const paidAt = cp?.purchased_at
    ? new Date(cp.purchased_at).toISOString()
    : (paymentRecord.completed_at ? new Date(paymentRecord.completed_at).toISOString() : new Date().toISOString());

  // Finance may have sent the money back already
  if (!cp && await paidForStaff.financeHasIt(paymentRecord)) return { success: false, closed: true, error: 'LEFT_TO_STAFF', message: paidForStaff.FINANCE_DECIDES };

  if (!cp) {
    const plan = await findPlan({ id: paymentRecord.plan_id });
    const terms = orderedTerms(paymentRecord, plan);
    if (!terms.sessions || !terms.validityDays) {
      console.error('❌ Plan payment without sessions or validity:', { paymentId: paymentRecord.id, planId: paymentRecord.plan_id });
      return { success: false, message: 'Plan terms missing' };
    }
    const expiresAt = new Date(Date.parse(paidAt) + terms.validityDays * DAY_MS).toISOString();
    const row = {
      client_id: paymentRecord.client_id,
      psychologist_id: null,
      package_id: null,
      plan_id: paymentRecord.plan_id,
      payment_id: paymentRecord.id,
      package_type: null,
      session_count: terms.sessions,
      total_sessions: terms.sessions,
      remaining_sessions: terms.sessions,
      // The price of the plan as the session prices are worked out (without GST added on top), and
      // what was paid, as the package rows keep them.
      price: rupees(sessionPriceOf(paymentRecord)),
      amount_paid: rupees(paymentRecord.amount),
      total_amount: rupees(paymentRecord.amount),
      status: 'active',
      purchased_at: paidAt,
      validity_days: terms.validityDays,
      valid_until: expiresAt,
      expires_at: expiresAt,
      plan_therapist_types: terms.therapistTypes,
      created_at: paidAt,
      updated_at: paidAt,
    };
    const { data, error } = await supabaseAdmin.from('client_packages').insert(row).select(GRANT_FIELDS).single();
    if (error) {
      if (error.code !== '23505') throw error;
      cp = await grantFor(paymentRecord.id); // granted a moment ago by the other path
      alreadyProcessed = true;
      if (!cp) throw error;
    } else {
      cp = data;
    }
  }

  // The payment: success, once (a later success never moves completed_at).
  const update = { status: 'success', razorpay_payment_id: paymentId, completed_at: new Date(cp.purchased_at).toISOString() };
  if (payment?.method) update.payment_method = payment.method;
  const { error: payError } = await supabaseAdmin.from('payments').update(update).eq('id', paymentRecord.id).in('status', ['pending', 'failed']);
  if (payError) throw payError;
  await require('../utils/paymentChannel').recordRazorpayFee(paymentRecord.id, payment); // never throws

  await makePlanReceipt({ paymentRecord, cp, paidAt: cp.purchased_at, method: payment?.method }).catch((e) => {
    console.error('❌ Plan receipt not stored:', e?.code || e?.message);
  });

  return answer(cp, alreadyProcessed);
}

/**
 * The payment's receipt row, as other payments get one (receipt_details, the PDF made from it on
 * download). Keyed by the payment, so a second success finds it made. Not emailed: a plan
 * confirmation email is new copy (held).
 */
async function makePlanReceipt({ paymentRecord, cp, paidAt, method }) {
  const digits = String(paymentRecord.id).replace(/[^0-9]/g, '').slice(-6).padStart(6, '0');
  const receiptNumber = `R-PLAN-${paymentRecord.id}`;
  const { data: existing } = await supabaseAdmin.from('receipts').select('id').eq('receipt_number', receiptNumber).maybeSingle();
  if (existing) return existing;

  const [{ data: plan }, { data: client }] = await Promise.all([
    supabaseAdmin.from('plans').select('id, name').eq('id', paymentRecord.plan_id).maybeSingle(),
    supabaseAdmin.from('clients').select('first_name, last_name, phone_number, user:users(email)').eq('id', paymentRecord.client_id).maybeSingle(),
  ]);
  const user = Array.isArray(client?.user) ? client.user[0] : client?.user;
  const amount = rupees(paymentRecord.amount);
  const sessions = Number(cp.session_count) || 1;
  const methodText = { netbanking: 'Net Banking', card: 'Card Payment', upi: 'UPI Payment', wallet: 'Wallet Payment' }[String(method || '').toLowerCase()] || 'Online Payment';
  const details = {
    receipt_number: `RCP-${digits}`,
    receipt_number_long: receiptNumber,
    session_date: null,
    session_time: null,
    session_status: null,
    psychologist_name: '',
    client_name: `${client?.first_name || ''} ${client?.last_name || ''}`.trim() || 'N/A',
    client_email: user?.email || null,
    client_phone: client?.phone_number || null,
    transaction_id: paymentRecord.transaction_id,
    amount,
    payment_date: new Date(paidAt).toISOString(),
    payment_method: methodText,
    currency: 'INR',
    item_description: plan?.name || 'Plan',
    quantity: String(sessions),
    is_package: true,
    package_id: null,
    plan_id: paymentRecord.plan_id,
    total_sessions_in_package: sessions,
    unit_price: Math.round((amount / sessions) * 100) / 100,
    unit_price_display: String(Math.round((amount / sessions) * 100) / 100),
    line_total_amount: amount,
    valid_until: cp.expires_at ? new Date(cp.expires_at).toISOString() : null,
  };
  const { data, error } = await supabaseAdmin.from('receipts').insert({
    session_id: null,
    payment_id: paymentRecord.id,
    receipt_number: receiptNumber,
    short_receipt_number: `RCP-${digits}`,
    receipt_details: details,
    file_path: null,
    file_url: null,
    file_size: null,
    created_at: new Date().toISOString(),
  }).select('id').single();
  if (error && error.code !== '23505') throw error;
  return data;
}

// ── Booking from a purchase ─────────────────────────────────────────────────────────────────
const isPlanPurchase = (cp) => Boolean(cp && cp.plan_id);

/** The therapist's type tag (0020's specialist_category), for a plan that covers some types. */
async function therapistType(psychologistId) {
  const { data } = await supabaseAdmin.from('psychologists').select('id, specialist_category').eq('id', psychologistId).maybeSingle();
  return data ? (data.specialist_category || null) : undefined;
}

async function planBookingRefusal(cp, psychologistId, { scheduledDate, scheduledTime, now = Date.now() } = {}) {
  const refuse = (status, code, message = MESSAGES[code]) => ({ status, code, message });
  const ends = cp.expires_at ? Date.parse(cp.expires_at) : NaN;
  if (!Number.isFinite(ends) || ends < now) return refuse(400, 'PLAN_EXPIRED');
  const start = istWallTime(String(scheduledDate).slice(0, 10), scheduledTime);
  if (!Number.isFinite(start.getTime()) || start.getTime() > ends) return refuse(400, 'PLAN_EXPIRED', MESSAGES.PLAN_EXPIRED_TIME);
  if (cp.psychologist_id && String(cp.psychologist_id) !== String(psychologistId)) return refuse(403, 'PLAN_NOT_FOR_THERAPIST');
  const types = Array.isArray(cp.plan_therapist_types) ? cp.plan_therapist_types.filter(Boolean) : [];
  if (!cp.psychologist_id && types.length) {
    const type = await therapistType(psychologistId);
    if (!type || !types.includes(type)) return refuse(403, 'PLAN_NOT_FOR_THERAPIST');
  }
  return null;
}

/**
 * Bind an unbound purchase to its first therapist. { ok } when it is (now) theirs; boundNow when
 * this call made the binding (so only this call undoes it if its booking fails).
 */
async function bindPlan(cp, psychologistId) {
  if (cp.psychologist_id) return { ok: String(cp.psychologist_id) === String(psychologistId), boundNow: false };
  const { data, error } = await supabaseAdmin.from('client_packages')
    .update({ psychologist_id: psychologistId }) // updated_at moves with the booking's count update
    .eq('id', cp.id).is('psychologist_id', null)
    .select('id');
  if (error) throw error;
  if (data && data.length) return { ok: true, boundNow: true };
  const { data: now } = await supabaseAdmin.from('client_packages').select('psychologist_id').eq('id', cp.id).maybeSingle();
  return { ok: Boolean(now && String(now.psychologist_id) === String(psychologistId)), boundNow: false };
}

/** Undo bindPlan when the booking it was for did not happen. */
async function unbindPlan(cp, psychologistId) {
  await supabaseAdmin.from('client_packages')
    .update({ psychologist_id: null })
    .eq('id', cp.id).eq('psychologist_id', psychologistId);
}

function perSessionPrice(cp) {
  const sessions = Number(cp.session_count ?? cp.total_sessions) || 1;
  return Math.round((Number(cp.price) / sessions) * 100) / 100;
}

/** A session booked from a plan purchase: its group is a client_packages row with a plan. */
async function isPlanSession(session) {
  if (!session?.package_group_id || session.package_id) return false;
  const { data, error } = await supabaseAdmin.from('client_packages').select('id, plan_id').eq('id', session.package_group_id).maybeSingle();
  if (error) return false; // before 0053: no plan purchases
  return Boolean(data && data.plan_id);
}

module.exports = {
  MESSAGES, planRef, findPlan, orderNotes, orderedTerms, grantPlanPurchase, makePlanReceipt,
  isPlanPurchase, planBookingRefusal, bindPlan, unbindPlan, perSessionPrice, isPlanSession,
};
