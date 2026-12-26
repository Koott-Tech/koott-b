/**
 * Razorpay Webhook Controller
 * 
 * PRIMARY SOURCE OF TRUTH for payment verification and session creation.
 * 
 * This endpoint:
 * - Verifies Razorpay webhook signature
 * - Handles payment.captured events
 * - Creates sessions idempotently
 * - Works even if frontend never loads
 * 
 * IMPORTANT: This is the ONLY place where sessions should be created after payment.
 * Frontend should only poll for status, never create sessions.
 */

const env = require('../config/env');
const { supabaseAdmin } = require('../config/supabase');
const { recordRazorpayFee } = require('../utils/paymentChannel');
const { getRazorpayConfig, verifyWebhookSignature } = require('../config/razorpay');
const { getSlotLockByOrderId, updateSlotLockStatus } = require('../services/slotLockService');
const { classifyFailedAttempt } = require('../utils/paymentAttempts');
const { asOrdered, orderedPlan } = require('../utils/orderedPlan');
const { takenSlotWords } = require('../utils/takenSlotWords');
const { createSessionFromSlotLock, insertSessionRow, sessionOfPayment, recordPurchase, purchasedPackage, typeOfPaidSession, startWork } = require('../services/sessionCreationService');
const { tellIfOdd, notAsOrdered, unpaidSessionOf, paidAtOf, reasonNotToBook, financeHasIt, FINANCE_DECIDES, forSession, leaveToStaff, isAssessmentPayment } = require('../utils/paidForStaff');
const { getMeetEventDurationMinutes } = require('../utils/sessionMeetDuration');
const { readPaymentWith0049 } = require('../utils/paidSessionFields');
const userInteractionLogger = require('../utils/userInteractionLogger');
// Values in the emails below go through the one HTML escaper (story 12.2, requirement 5).
const { escapeHtml } = require('../utils/escapeHtml');

/**
 * Handle Razorpay webhook
 * 
 * Webhook events we handle:
 * - payment.captured: Payment successful, create session
 * - order.paid: the same payment once more; handled the same way, once
 * - payment.failed: one attempt failed; recorded only, the order stays open for retry
 * 
 * @param {Object} req - Express request
 * @param {Object} res - Express response
 */
const handleRazorpayWebhook = async (req, res) => {
  try {
    console.log('🔔 Razorpay webhook received');
    console.log('📥 Headers:', {
      'x-razorpay-signature': req.headers['x-razorpay-signature']?.substring(0, 20) + '...',
      'x-razorpay-event-id': req.headers['x-razorpay-event-id']
    });

    // Get webhook body as string for signature verification
    const webhookBody = req.rawBody || JSON.stringify(req.body);
    const signature = req.headers['x-razorpay-signature'];
    const eventId = req.headers['x-razorpay-event-id'];

    if (!signature) {
      console.error('❌ Missing Razorpay webhook signature');
      return res.status(400).json({
        success: false,
        message: 'Missing webhook signature'
      });
    }

    // Verify webhook signature
    // Webhooks are signed with the secret typed in Razorpay Dashboard → Webhooks, not the
    // API key secret (using that one rejected every real webhook). Test and live
    // dashboards have their own webhook secret.
    const razorpayConfig = getRazorpayConfig();
    const secret = razorpayConfig.webhookSecret;
    if (!secret) {
      console.error('❌ RAZORPAY_WEBHOOK_SECRET is not set — cannot verify webhooks');
      return res.status(500).json({ success: false, message: 'Webhook secret not configured' });
    }

    const isValidSignature = verifyWebhookSignature(webhookBody, signature, secret);

    if (!isValidSignature) {
      console.error('❌ Invalid Razorpay webhook signature');
      console.error('   Event ID:', eventId);
      console.error('   Signature received:', signature?.substring(0, 20) + '...');
      
      // Log security event
      await userInteractionLogger.logInteraction({
        userId: 'system',
        userRole: 'system',
        action: 'razorpay_webhook_signature_failed',
        status: 'failure',
        details: {
          eventId,
          hasSignature: !!signature
        }
      });

      return res.status(401).json({
        success: false,
        message: 'Invalid webhook signature'
      });
    }

    console.log('✅ Webhook signature verified');

    const event = req.body.event;
    const payload = req.body.payload;

    console.log('📦 Webhook event:', event);
    console.log('📦 Event ID:', eventId);

    // Log webhook received
    await userInteractionLogger.logInteraction({
      userId: 'system',
      userRole: 'system',
      action: 'razorpay_webhook_received',
      status: 'success',
      details: {
        event,
        eventId,
        orderId: payload?.payment?.entity?.order_id?.substring(0, 10) + '...',
        paymentId: payload?.payment?.entity?.id?.substring(0, 10) + '...'
      }
    });

    // Handle different event types
    if (event === 'payment.captured' || (event === 'order.paid' && payload?.payment?.entity?.status === 'captured')) {
      return await handlePaymentCaptured(payload, eventId, res, event);
    } else if (event === 'payment.failed') {
      return await handlePaymentFailed(payload, eventId, res);
    } else if (event === 'payment.refunded' && !payload?.refund?.entity) {
      return await handleRefundProcessed(payload, eventId, res);
    } else if (['refund.processed', 'refund.failed', 'refund.created', 'payment.refunded'].includes(event)) {
      // Operations' refund requests (controllers/refundsController.js)
      const outcome = await require('./refundsController').refundWebhook(event === 'payment.refunded' ? 'refund.processed' : event, payload?.refund?.entity, payload?.payment?.entity);
      // Razorpay has no "payment.refunded" event: a refund made in the Razorpay dashboard
      // (not through Koott's Refund button) arrives here. When it refunds the whole payment,
      // mark the payment and its session refunded, as the old payment.refunded handler did.
      if (outcome === 'whole') return handleRefundProcessed(payload, eventId, res);
      return res.status(200).json({ success: true, message: `${event} applied` });
    } else {
      console.log('ℹ️ Unhandled webhook event:', event);
      // Return 200 to acknowledge receipt (don't retry)
      return res.status(200).json({
        success: true,
        message: 'Event received but not handled'
      });
    }
  } catch (error) {
    console.error('❌ Error processing Razorpay webhook:', error);
    console.error('   Error stack:', error.stack);
    
    // Return 500 so Razorpay retries
    return res.status(500).json({
      success: false,
      message: 'Internal server error processing webhook'
    });
  }
};

/** What staff and the client read when a payment came after its time was taken (refundTakenSlot). */
function takenSlotStaffMail({ refunded, unknown, refundId, refundError, notes, amountInr, whenIst, slotLock, orderId, paymentId, clashes }) {
  const byHand = !refunded && !unknown;
  return {
    subject: refunded
      ? '⚠️ Paid after the slot was taken — refunded automatically'
      : unknown ? '⚠️ Paid after the slot was taken — waiting for Razorpay, do not refund by hand'
        : '🚨 Paid after the slot was taken — REFUND FAILED, open Refunds',
    html: `
        <h2>${refunded ? 'Refunded automatically' : byHand ? 'Automatic refund failed — press Refund in the Refunds list' : 'Razorpay has not answered yet — please do not refund it in Razorpay'}</h2>
        <p>The client paid after their 15-minute hold ran out, and the time had been booked meanwhile, so no session was created.</p>
        ${unknown ? '<p>Koott checks every few minutes whether the refund went through. The Refunds list shows it until then.</p>' : ''}
        <ul>
          <li>Client: ${escapeHtml(notes.clientName || '-')} (${escapeHtml(notes.clientEmail || '-')})</li>
          <li>Therapist id: ${escapeHtml(slotLock.psychologist_id)}</li>
          <li>Time: ${escapeHtml(whenIst)}</li>
          <li>Amount: ₹${escapeHtml(amountInr)}</li>
          <li>Razorpay order: ${escapeHtml(orderId)} · payment: ${escapeHtml(paymentId)}</li>
          <li>${refundId ? `Refund id: ${escapeHtml(refundId)}` : `Refund: ${escapeHtml(refundError || 'waiting')}`}</li>
          <li>Clashes with: ${escapeHtml(clashes.map((c) => `${c.source} ${c.id}`).join(', '))}</li>
        </ul>
        <p>Please contact the client to offer another time.</p>`,
  };
}
/** `automatic`: the refund still goes by itself (utils/takenSlotWords.js, goesByItself). */
const takenSlotClientMail = ({ refunded, automatic, notes, amountInr, whenIst }) => ({
  subject: 'Your Koott booking could not be completed',
  html: `
        <p>Hi ${escapeHtml(notes.clientName || 'there')},</p>
        <p>Your payment of ₹${escapeHtml(amountInr)} came through after the time you picked (${escapeHtml(whenIst)}) had been booked by someone else, so we could not book it for you.</p>
        <p>${refunded
          ? 'We have refunded the full amount. Refunds usually reach your account in 5–7 working days.'
          : automatic ? 'Once your payment is verified, we will refund the full amount automatically.' : 'We will refund the full amount.'}</p>
        <p>Our team will contact you to find another time. You can also book a new time on koott.in.</p>
        <p>Team Koott</p>`,
});

/**
 * The client paid, but only after their hold lapsed, and the time (or one overlapping
 * it) was booked by someone else meanwhile. No session is created: the money goes back
 * through Razorpay, the client is told by email and on the success page, and ops get
 * an alert.
 *
 * The refund is a request like any other (story 5.8): opened once per payment in the database
 * (0063, open_payment_refund), so it is made once however often this runs, a lost answer stays
 * "unknown" until Razorpay's list says what became of it, and staff see it in their list. From
 * then on this payment never becomes a booking.
 *
 * Not when the client has that time already, with a session no Razorpay payment paid for: perhaps
 * this payment was for it, and only staff can tell (utils/paidForStaff.js).
 */
const refundTakenSlot = async ({ paymentRecord, slotLock, paymentId, amount, clashes, paidAt = null, waitForEmails = false }) => {
  const orderId = paymentRecord.razorpay_order_id;
  const whenIst = `${slotLock.scheduled_date} ${String(slotLock.scheduled_time || '').slice(0, 5)} IST`;
  const amountInr = (Number(amount) || 0) / 100;

  if (paymentRecord.status === 'refunded') {
    return { success: false, error: 'SLOT_ALREADY_BOOKED', refunded: true, message: takenSlotWords({ refunded: true }) };
  }

  const own = await unpaidSessionOf(paymentRecord, (clashes || []).filter((c) => c.source === 'session' && c.id).map((c) => c.id));
  if (own) return leaveToStaff({ payment: paymentRecord, razorpayPaymentId: paymentId, amountInr, details: forSession(own), paidAt });

  const { data: opened, error: openError } = await supabaseAdmin.rpc('open_payment_refund', {
    p_payment_id: paymentRecord.id,
    p_request: {
      client_id: paymentRecord.client_id || slotLock.client_id || null,
      psychologist_id: slotLock.psychologist_id || null,
      razorpay_payment_id: paymentId,
      amount_paid: amountInr,
      amount_suggested: amountInr,
      reason: `Paid after the time was taken (${whenIst}): no session was booked for it.`,
    },
  });
  if (openError) throw openError;
  // Only now: a payment that is not finished is what the sweeper looks for, should this stop before.
  const { error: paymentError } = await supabaseAdmin
    .from('payments')
    .update({ status: 'success', razorpay_payment_id: paymentId, completed_at: new Date().toISOString() })
    .eq('id', paymentRecord.id)
    .neq('status', 'refunded'); // the other process may have sent it back a moment ago
  if (paymentError) throw paymentError;
  if (opened?.reason === 'booked') {
    // It is a booking after all: the other process wrote it a moment ago.
    await supabaseAdmin.from('payments').update({ session_id: opened.session_id }).eq('id', paymentRecord.id).is('session_id', null);
    return { success: true, message: 'Payment already processed', sessionId: opened.session_id };
  }
  // Staff closed this request, or the payment had its session once: both are theirs to decide.
  // Nothing is sent, asked again or booked, however often Razorpay tells it.
  if (['closed', 'was_booked'].includes(opened?.reason)) {
    await updateSlotLockStatus(orderId, 'FAILED', { paymentId }).catch(() => {});
    return { success: false, error: 'SLOT_ALREADY_BOOKED', refunded: false, closed: true, message: takenSlotWords() };
  }
  if (!opened?.ok) throw new Error('open_payment_refund gave no answer (migration 0063)');
  await updateSlotLockStatus(orderId, 'FAILED', { paymentId }).catch(() => {});

  const request = opened.request;
  const taken = (r) => r.status === 'refunded' || (r.status === 'processing' && Boolean(r.razorpay_refund_id));
  let refundId = taken(request) ? request.razorpay_refund_id : null;
  let refundError = null;
  let notReached = false;
  let unknown = request.status === 'processing' && !refundId;
  let second = false;
  // Less is left of it than was paid: staff decide, with what is left (refundsController, lessLeft).
  const forStaff = request.status === 'failed' && Number(request.amount_suggested) < Number(request.amount_paid);
  const now = !refundId && !forStaff && ['pending', 'failed'].includes(request.status);
  let leftToStaff = forStaff;
  if (now) {
    try {
      const out = await require('./refundsController').executeRefund(request, {
        amount: request.amount_suggested, note: 'Automatic: the time was booked by someone else before the payment came through',
      });
      refundId = out.ok ? out.refund.id : null;
      unknown = Boolean(out.unknown) || out.status === 409; // 409: another process is sending it
      second = out.status === 409;
      notReached = out.code === 'RAZORPAY_NOT_REACHED'; // it stays open, and refund-check sends it
      leftToStaff = out.code === 'LESS_LEFT';
      if (out.code === 'ALL_BACK') return { success: false, error: 'SLOT_ALREADY_BOOKED', refunded: true, message: takenSlotWords({ refunded: true }) };
      refundError = out.ok ? null : out.message;
    } catch (e) {
      refundError = e?.message || String(e);
    }
    if (refundError) console.error('❌ Automatic refund failed:', refundError);
  }
  const refunded = Boolean(refundId) || request.status === 'refunded';

  // Told once (services/takenSlotEmails.js). Not by the one of two that came second: the other is sending it.
  // Razorpay is not kept waiting for it; what a stop cuts off, the job refund-check does.
  if (now && !second) {
    const told = require('../services/takenSlotEmails').tellTakenSlot(request.id, { clashes: clashes || [], refundError, unmarked: opened.created || refunded || (request.status === 'pending' && !notReached) })
      .catch((e) => console.error('❌ A payment for a taken time: not everybody was told, the job tries again:', e?.message));
    if (waitForEmails) await told;
  }

  // Read again, so that this says what the page says a moment later
  const after = await takenSlotRequest(paymentRecord.id).catch(() => null);
  return {
    success: false,
    error: 'SLOT_ALREADY_BOOKED',
    refunded,
    ...(unknown ? { refundUnknown: true } : {}),
    ...(leftToStaff ? { closed: true } : {}),
    message: takenSlotWords({ request: after }),
  };
};

/** The request of a payment whose time was taken, closed by staff or not, or null. With one, the payment is never booked. */
const takenSlotRequest = async (paymentRowId) => {
  const { data, error } = await supabaseAdmin.from('refund_requests').select('*')
    .eq('payment_id', paymentRowId).eq('slot_taken', true).limit(1);
  if (error) throw error;
  return (data || [])[0] || null;
};

/**
 * What a payment for an assessment leads to, whoever tells koott-b of it: the browser, Razorpay's
 * notice or a job (story 5.8). Its reserved time is booked once. When it was paid for online already
 * (two tabs), this payment goes back like any second payment; when it is not there any more, or was
 * settled in another way, Finance gets one task. `entity`: Razorpay's own payment (asRazorpayHasIt).
 * @returns the same answers as processPaymentCaptured; booked: `session`, and `first` when this call booked it
 */
const settleAssessment = async ({ paymentRecord, paymentId, slotLock, entity, paidAt = paidAtOf(paymentRecord, entity) }) => {
  const notes = paymentRecord.razorpay_params?.notes || {};
  const amountInr = Number(paymentRecord.amount);
  const sendBack = (clashes) => refundTakenSlot({
    paymentRecord, paymentId, amount: Math.round(amountInr * 100), clashes, paidAt,
    slotLock: slotLock || { psychologist_id: paymentRecord.psychologist_id, scheduled_date: notes.scheduledDate, scheduled_time: notes.scheduledTime },
  });
  if (paymentRecord.status === 'refunded' || await takenSlotRequest(paymentRecord.id)) return sendBack([]);
  const toStaff = (details) => leaveToStaff({ payment: paymentRecord, razorpayPaymentId: paymentId, amountInr, details, paidAt });
  if (await financeHasIt(paymentRecord)) return toStaff(FINANCE_DECIDES);
  // Booked with it already: what went back since then changes nothing here
  const { data: own, error: ownError } = await supabaseAdmin.from('assessment_sessions').select('id').eq('payment_id', paymentRecord.id).limit(1);
  if (ownError) throw ownError;
  const odd = notAsOrdered(paymentRecord, paymentId, own.length ? { amount: entity.amount } : entity, paidAt);
  if (odd) return await odd;
  const held = Boolean(slotLock) && ['SLOT_HELD', 'PAYMENT_PENDING', 'PAYMENT_SUCCESS'].includes(slotLock.status) && new Date(slotLock.slot_expires_at) > new Date();
  const out = await require('../services/assessmentSessionService').bookPaidAssessment({ payment: paymentRecord, razorpayPaymentId: paymentId, held });
  if (out.paidAlready) return sendBack([{ source: 'assessment', id: out.paidAlready.id }]);
  if (out.details) return toStaff(out.details);
  await updateSlotLockStatus(paymentRecord.razorpay_order_id, 'SESSION_CREATED').catch(() => {});
  return { success: true, message: out.first ? 'Payment processed and assessment booked' : 'Payment already processed', assessmentSessionId: out.session.id, session: out.session, first: out.first };
};

/** The meeting link and the messages of an assessment that was just booked. Never throws. */
const announceAssessment = (id) => Promise.resolve()
  .then(() => require('../services/assessmentSessionService').finalizeAssessmentSessionBooking(id))
  .catch((e) => { console.error('⚠️ Failed to finalize assessment session notifications:', e?.message || e); return {}; });

/** Finish a refund that was opened and never sent (the process stopped in between): jobs/registry.js, refund-check. */
const finishTakenSlot = async (request) => {
  const { data: paymentRecord, error } = await supabaseAdmin.from('payments')
    .select('id, status, client_id, psychologist_id, razorpay_order_id, razorpay_payment_id, razorpay_params').eq('id', request.payment_id).maybeSingle();
  if (error) throw error;
  if (!paymentRecord) return false;
  const lock = await getSlotLockByOrderId(paymentRecord.razorpay_order_id);
  const notes = paymentRecord.razorpay_params?.notes || {};
  const out = await refundTakenSlot({
    paymentRecord, paymentId: request.razorpay_payment_id, amount: Math.round(Number(request.amount_paid) * 100), clashes: [], waitForEmails: true,
    slotLock: (lock?.success && lock.data) || { psychologist_id: request.psychologist_id, scheduled_date: notes.scheduledDate, scheduled_time: notes.scheduledTime },
  });
  return out.refunded === true;
};

/**
 * Process payment.captured event (can be called directly or from webhook)
 * 
 * @param {Object} payload - Webhook payload
 * @param {string} eventId - Event ID for logging
 * @param {boolean} skipSignatureCheck - Skip signature verification (for manual triggers)
 * @returns {Promise<Object>} { success: boolean, sessionId?: string, message: string }
 */
/**
 * Wrapper: the paid order's therapist is held (utils/therapistLock) while its session is
 * created, so a payment landing at the same moment as an admin booking or another
 * client's checkout for that therapist is handled one after the other, never both.
 */
const processPaymentCaptured = async (payload, eventId, skipSignatureCheck = false) => {
  const orderId = payload?.payment?.entity?.order_id;
  let psychologistId = null;
  let row = null;
  if (orderId) {
    const { data, error } = await supabaseAdmin
      .from('payments').select('id, amount, razorpay_order_id, psychologist_id').eq('razorpay_order_id', orderId).maybeSingle();
    if (error) { // not the same as no therapist: it would run beside another booking of theirs
      console.error('❌ The payment of an order could not be read:', error.code || error.message);
      return { success: false, message: 'Internal server error', error: error.message };
    }
    row = data;
    psychologistId = data?.psychologist_id || null;
  }
  const work = async () => {
    const result = await processPaymentCapturedUnlocked(payload, eventId, skipSignatureCheck);
    if (!result.success || result.closed || !row) return result; // closed: nothing is booked, Finance has it
    try {
      await tellIfOdd(row, payload.payment.entity);
      return result;
    } catch (e) {
      console.error('❌ A booked payment with another amount: Finance could not be told:', e.message);
      return { success: false, message: 'Internal server error', error: e.message }; // told again, it is found booked
    }
  };
  if (!psychologistId) return work();
  const { withTherapistLock } = require('../utils/therapistLock');
  return withTherapistLock(psychologistId, work);
};

const processPaymentCapturedUnlocked = async (payload, eventId, skipSignatureCheck = false) => {
  try {
    const payment = payload.payment?.entity;
    
    if (!payment) {
      console.error('❌ Payment data missing in webhook payload');
      return {
        success: false,
        message: 'Payment data missing',
        noRow: true
      };
    }

    const orderId = payment.order_id;
    const paymentId = payment.id;
    const amount = payment.amount; // Amount in paise
    const currency = payment.currency;

    console.log('💰 Payment captured:', {
      orderId: orderId?.substring(0, 10) + '...',
      paymentId: paymentId?.substring(0, 10) + '...',
      amount,
      currency,
      manualTrigger: skipSignatureCheck
    });

    if (!orderId || !paymentId) {
      console.log('ℹ️ Missing order_id or payment_id');
      return {
        success: false,
        message: 'Missing order_id or payment_id',
        noRow: true
      };
    }

    // The payment record and slot lock lookups below start now, alongside this one.
    // With the 0049 columns (GST, booking_for: story 3.14), or without them before 0049.
    // With 0053's plan_id (story 8.2) too; on a database before 0053, without it.
    const paymentColumns = ['id', 'amount', 'razorpay_order_id', 'razorpay_payment_id', 'psychologist_id', 'client_id', 'package_id', 'session_id', 'razorpay_params', 'status', 'created_at'];
    const readPayment = (columns) => readPaymentWith0049((select) => supabaseAdmin
      .from('payments')
      .select(select)
      .eq('razorpay_order_id', orderId)
      .maybeSingle(), columns);
    const paymentRecordLookup = readPayment([...paymentColumns, 'plan_id', 'transaction_id', 'session_count', 'completed_at'])
      .then((result) => (result?.error?.code === '42703' && /plan_id/.test(String(result.error.message || '')) ? readPayment(paymentColumns) : result));
    paymentRecordLookup.catch(() => {}); // awaited below
    const slotLockLookup = getSlotLockByOrderId(orderId);
    slotLockLookup.catch(() => {}); // awaited below

    // CRITICAL FIX: Webhook idempotency - Check if payment already processed by payment_id
    const { data: existingPaymentByPaymentId, error: byPaymentIdError } = await supabaseAdmin
      .from('payments')
      .select('id, session_id, status')
      .eq('razorpay_payment_id', paymentId)
      .maybeSingle();
    if (byPaymentIdError) throw byPaymentIdError; // not the same as no row, here and below

    if (existingPaymentByPaymentId) {
      // Payment already processed - idempotent webhook
      if (existingPaymentByPaymentId.session_id) {
        const { data: existingSession, error: existingError } = await supabaseAdmin
          .from('sessions')
          .select('id')
          .eq('id', existingPaymentByPaymentId.session_id)
          .maybeSingle();
        if (existingError) throw existingError;

        if (existingSession) {
          console.log('✅ Payment already processed (idempotent webhook):', existingSession.id);
          // The browser's call came first and knows neither the fee nor how it was paid.
          await recordRazorpayFee(existingPaymentByPaymentId.id, payment);
          return {
            success: true,
            message: 'Payment already processed',
            sessionId: existingSession.id,
            alreadyProcessed: true
          };
        }
      }
    }

    // Get payment record by order ID (always exists)
    const { data: paymentRecord, error: paymentRecordError } = await paymentRecordLookup;
    if (paymentRecordError) throw paymentRecordError; // not the same as no row

    if (!paymentRecord) {
      console.log('ℹ️ No payment here for order:', orderId);
      return {
        success: false,
        message: 'Payment record not found',
        noRow: true
      };
    }

    // The client was deleted meanwhile (story 5.8): nothing is booked. Finance decides about the money, once.
    if (await require('../services/clientErasure').isErased(paymentRecord.client_id)) {
      if (!['pending', 'failed'].includes(paymentRecord.status)) return { success: true, message: 'Payment already processed', alreadyProcessed: true, closed: true };
      return await leaveToStaff({
        payment: paymentRecord, razorpayPaymentId: paymentId, amountInr: amount / 100, paidAt: paidAtOf(paymentRecord, payment),
        details: 'This client\'s account was deleted before the payment arrived, so nothing was booked. Please send the money back in Razorpay.',
      });
    }

    // A plan bought on Pricing (story 8.2, requirement 5): no slot, no session. The plan is
    // granted once per payment however often this runs (planPurchaseService, 0053's unique link).
    if (paymentRecord.plan_id) {
      const { grantPlanPurchase } = require('../services/planPurchaseService');
      return await grantPlanPurchase({ paymentRecord, payment });
    }

    // CRITICAL FIX: Ensure razorpay_payment_id is stored for idempotency
    if (!paymentRecord.razorpay_payment_id && paymentId) {
      // Not awaited: the payment update below writes it again with the status.
      supabaseAdmin
        .from('payments')
        .update({ razorpay_payment_id: paymentId })
        .eq('id', paymentRecord.id)
        .then(() => {}, () => {});
    }

    // Check if session already exists
    if (paymentRecord.session_id) {
      const { data: existingSession, error: existingError } = await supabaseAdmin
        .from('sessions')
        .select('id')
        .eq('id', paymentRecord.session_id)
        .maybeSingle();
      if (existingError) throw existingError;

      if (existingSession) {
        console.log('✅ Session already exists:', existingSession.id);
        await recordRazorpayFee(paymentRecord.id, payment);
        return {
          success: true,
          message: 'Payment already processed',
          sessionId: existingSession.id
        };
      }
    }

    // Get slot lock by order ID (may not exist for legacy payments)
    const slotLockResult = await slotLockLookup;

    // Its time was taken and its money is going back: it never becomes a booking after that.
    if (paymentRecord.status === 'refunded' || await takenSlotRequest(paymentRecord.id)) {
      const noted = paymentRecord.razorpay_params?.notes || {};
      return await refundTakenSlot({
        paymentRecord, paymentId, amount, clashes: [],
        slotLock: slotLockResult.data || { psychologist_id: paymentRecord.psychologist_id, scheduled_date: noted.scheduledDate, scheduled_time: noted.scheduledTime },
      });
    }

    const paidAt = paidAtOf(paymentRecord, payment);

    // An assessment has a booking of its own (assessment_sessions), never a session, with or without a hold.
    if (isAssessmentPayment(paymentRecord)) {
      const { session, first, ...settled } = await settleAssessment({ paymentRecord, paymentId, slotLock: slotLockResult.data, entity: payment, paidAt });
      if (first) announceAssessment(session.id); // not awaited: Razorpay is waiting
      if (settled.success) await recordRazorpayFee(paymentRecord.id, payment);
      return settled;
    }

    // Its session is already written, but not yet on the payment (the process stopped in between):
    // the session is not a clash with itself, and is finished below.
    const { data: ownRows, error: ownError } = await supabaseAdmin
      .from('sessions').select('id').eq('payment_id', paymentRecord.id).limit(1);
    if (ownError) throw ownError;
    const ownSession = (ownRows || [])[0] || null;

    if (!slotLockResult.success || !slotLockResult.data) {
      console.log('⚠️ Slot lock not found - using legacy payment flow');
      
      // LEGACY MODE: Create session directly from payment record
      // This handles payments created before slot locking was implemented
      const legacy = await handleLegacyPaymentDirect(paymentRecord, paymentId, amount, paidAt, ownSession ? { amount } : payment);
      if (legacy.success) await recordRazorpayFee(paymentRecord.id, payment);
      return legacy;
    }

    const slotLock = slotLockResult.data;

    // Check if already processed (idempotent check)
    if (slotLock.status === 'SESSION_CREATED') {
      console.log('✅ Payment already processed, session exists');
      
      // paymentRecord already fetched above, check session_id
      if (paymentRecord && paymentRecord.session_id) {
        await recordRazorpayFee(paymentRecord.id, payment);
        return {
          success: true,
          message: 'Payment already processed',
          sessionId: paymentRecord.session_id
        };
      }
    }

    // EDGE CASE HANDLING: Payment succeeds after slot lock expired/failed
    // If slot lock is FAILED or EXPIRED, check if slot is still available
    let slotLockUpdated = false;
    // The hold ran out before the money arrived (status changed by the cleanup job, or
    // its time simply passed): someone else may have booked this time, or one that
    // overlaps it, meanwhile.
    const holdLapsed = slotLock.status === 'FAILED' || slotLock.status === 'EXPIRED'
      || (slotLock.slot_expires_at && new Date(slotLock.slot_expires_at) < new Date()
        && ['SLOT_HELD', 'PAYMENT_PENDING'].includes(slotLock.status));
    if (holdLapsed && !ownSession) {
      console.log('⚠️ Payment arrived after the slot hold lapsed - checking the time is still free');

      // Finance has it, staff booked by hand meanwhile, or its time has passed: nothing by itself.
      const details = await reasonNotToBook(paymentRecord, { date: slotLock.scheduled_date, time: slotLock.scheduled_time, paidAt, razorpayPaymentId: paymentId, held: false });
      if (details) return await leaveToStaff({ payment: paymentRecord, razorpayPaymentId: paymentId, amountInr: amount / 100, details, paidAt });

      // Any overlap counts (a couple session crossing an individual one, the 10-min
      // break), not just the same start time.
      let packageType = null;
      if (paymentRecord.package_id) {
        const { data: pkg } = await supabaseAdmin
          .from('packages').select('package_type').eq('id', paymentRecord.package_id).maybeSingle();
        packageType = asOrdered(pkg, paymentRecord)?.package_type || null;
      }
      const { findOverlaps } = require('../utils/sessionSlots');
      const overlaps = await findOverlaps({
        psychologistId: slotLock.psychologist_id,
        date: slotLock.scheduled_date,
        time: slotLock.scheduled_time,
        minutes: slotLock.session_minutes || getMeetEventDurationMinutes(packageType),
      });
      // Nor does the client's own second tab stand in the way: whichever is paid first gets the time,
      // as when the session is written (insertSessionRow's ignoreClientId).
      const clashes = overlaps.filter((c) => !(c.source === 'checkout_hold' && c.clientId === slotLock.client_id));

      if (clashes.length > 0) {
        console.error('❌ Paid time was taken while the client was paying - refunding');
        return await refundTakenSlot({ paymentRecord, slotLock, paymentId, amount, clashes, paidAt });
      }
      
      console.log('✅ Slot is still available - proceeding with session creation');
      // Update slot lock to PAYMENT_SUCCESS to proceed
      const updateResult = await updateSlotLockStatus(orderId, 'PAYMENT_SUCCESS', {
        paymentId,
        signature: payment.signature || null
      });
      
      if (updateResult.success) {
        slotLockUpdated = true;
        slotLock.status = 'PAYMENT_SUCCESS'; // Update local reference
      } else {
        console.warn('⚠️ Failed to update FAILED slot lock to PAYMENT_SUCCESS, but continuing');
      }
    }
    
    // Verify payment amount matches expected amount (before the updates below)
    // paymentRecord already fetched above
    let paymentUpdate = null;
    if (paymentRecord) {
      const odd = notAsOrdered(paymentRecord, paymentId, ownSession ? { amount } : payment, paidAt);
      if (odd) return await odd;

      // Extract payment method from Razorpay payment entity
      let paymentMethod = null;
      if (payment.method) {
        paymentMethod = payment.method;
      }
      
      // Update payment record with payment_id and status
      const updateData = {
        status: 'success',
        razorpay_payment_id: paymentId,
        completed_at: new Date().toISOString()
      };
      
      // Add payment_method if available
      if (paymentMethod) {
        updateData.payment_method = paymentMethod;
      }
      
      paymentUpdate = supabaseAdmin
        .from('payments')
        .update(updateData)
        .eq('id', paymentRecord.id);
    }

    // Slot lock to PAYMENT_SUCCESS (if not already updated above) and the payment
    // record, together.
    const [lockUpdateResult] = await Promise.all([
      slotLockUpdated ? null : updateSlotLockStatus(orderId, 'PAYMENT_SUCCESS', {
        paymentId,
        signature: payment.signature || null
      }),
      paymentUpdate,
      // Channel + Razorpay's real fee (the captured payment entity carries fee/tax in paise).
      recordRazorpayFee(paymentRecord.id, payment),
    ]);
    if (lockUpdateResult && !lockUpdateResult.success) {
      console.error('❌ Failed to update slot lock status');
      // Don't return error - try to proceed with session creation anyway
      // The session creation will fail if slot is not available
      console.warn('⚠️ Continuing with session creation despite slot lock update failure');
    }

    // Create session (idempotent)
    console.log('📅 Creating session from slot lock...');
    const sessionResult = await createSessionFromSlotLock(slotLock, { paidAt, razorpayPaymentId: paymentId });

    if (!sessionResult.success) {
      console.error('❌ Failed to create session:', sessionResult.error);

      // Somebody else got the time in the moment before this session was written: the same
      // refund as when it is seen above (story 5.8).
      if (['DOUBLE_BOOKING', 'PAYMENT_REFUNDING'].includes(sessionResult.code)) {
        return await refundTakenSlot({ paymentRecord, slotLock, paymentId, amount, clashes: sessionResult.conflicts || [], paidAt });
      }
      if (sessionResult.code === 'LEAVE_TO_STAFF') {
        return await leaveToStaff({ payment: paymentRecord, razorpayPaymentId: paymentId, amountInr: amount / 100, details: sessionResult.details, paidAt });
      }
      
      // Mark as failed but don't return error (webhook will retry)
      // The recovery job will handle this
      await updateSlotLockStatus(orderId, 'PAYMENT_SUCCESS', {
        reason: 'Session creation failed, will retry'
      });

      // Return error (webhook will retry)
      return {
        success: false,
        message: 'Session creation failed',
        error: sessionResult.error
      };
    }

    console.log('✅ Session created successfully:', {
      sessionId: sessionResult.session?.id,
      alreadyExists: sessionResult.alreadyExists
    });

    // Log successful webhook processing (not awaited: the client is waiting)
    Promise.resolve(userInteractionLogger.logInteraction({
      userId: slotLock.client_id,
      userRole: 'client',
      action: 'razorpay_webhook_session_created',
      status: 'success',
      details: {
        orderId: orderId?.substring(0, 10) + '...',
        paymentId: paymentId?.substring(0, 10) + '...',
        sessionId: sessionResult.session?.id,
        eventId
      }
    })).catch(() => {});

    // PRIORITY: Check and send reminder immediately if session is in next 2 hours (async)
    if (sessionResult.session?.id) {
      try {
        const sessionReminderService = require('../services/sessionReminderService');
        sessionReminderService.checkAndSendReminderForSessionId(sessionResult.session.id).catch(err => {
          console.error('❌ Error in priority reminder check (webhook):', err);
        });
      } catch (reminderError) {
        console.error('❌ Error initiating priority reminder check (webhook):', reminderError);
      }
    }

    // Return success
    return {
      success: true,
      message: 'Payment processed and session created',
      sessionId: sessionResult.session?.id
    };
  } catch (error) {
    console.error('❌ Exception in processPaymentCaptured:', error);
    return {
      success: false,
      message: 'Internal server error',
      error: error.message
    };
  }
};

/**
 * Handle payment.captured event (webhook entry point)
 * 
 * @param {Object} payload - Webhook payload
 * @param {string} eventId - Event ID for logging
 * @param {Object} res - Express response
 */
const handlePaymentCaptured = async (payload, eventId, res, event = 'payment.captured') => {
  const result = await processPaymentCaptured(payload, eventId, false);
  // Of another site on the same Razorpay account, or its row is still to come
  if (result.noRow) return res.status(200).json(await require('../services/unknownPayments').noticeWithoutRow(event, payload));
  return res.status(isSettled(result) ? 200 : 500).json(result);
};

/** Is nothing left to do for this payment by a repeated notice? */
const isSettled = (result) =>
  // A refunded "paid after the time was taken" is finished, one without an answer yet is settled
  // by the refund-check job, and one that staff closed or have a task for is theirs; a 500 would
  // make Razorpay retry.
  Boolean(result.success || result.closed || (result.error === 'SLOT_ALREADY_BOOKED' && (result.refunded || result.refundUnknown)));

/**
 * Handle payment.refunded event
 * 
 * @param {Object} payload - Webhook payload
 * @param {string} eventId - Event ID for logging
 * @param {Object} res - Express response
 */
const handleRefundProcessed = async (payload, eventId, res) => {
  try {
    const payment = payload.payment?.entity;
    const refund = payload.refund?.entity;
    const paymentId = payment?.id || refund?.payment_id;
    const orderId = payment?.order_id;

    console.log('🔄 Refund processed:', {
      paymentId,
      orderId,
      refundId: refund?.id,
      amount: refund?.amount
    });

    // Part of the payment went back: neither it nor its session is "refunded" (story 5.8).
    if (payment && Number(payment.amount) > 0 && Number(payment.amount_refunded ?? refund?.amount ?? payment.amount) < Number(payment.amount)) {
      const back = Number(payment.amount_refunded ?? refund?.amount);
      await require('../utils/priceBack').noteOutsideRefunds(paymentId, [{ id: refund?.id || `${paymentId}:${back}`, amount: back / 100, status: 'processed' }]);
      return res.status(200).json({ success: true, message: 'Part refund noted' });
    }

    if (paymentId) {
      // 1. Update payment status
      const { data: updatedPayment, error: paymentError } = await supabaseAdmin
        .from('payments')
        .update({
          status: 'refunded',
          updated_at: new Date().toISOString()
        })
        .eq('razorpay_payment_id', paymentId)
        .select('id, session_id')
        .maybeSingle();

      if (paymentError) throw paymentError;
      // A package: its sessions stay as they are, and staff get a task (story 5.8).
      if (updatedPayment && !(await require('./refundsController').packageSentBack(updatedPayment))) {
        // 2. Update session status to refunded
        if (updatedPayment.session_id) {
          await require('../utils/bookingGuard').keepNotesPrivate(updatedPayment.session_id);
          await supabaseAdmin
            .from('sessions')
            .update({
              status: 'refunded',
              updated_at: new Date().toISOString()
            })
            .eq('id', updatedPayment.session_id);
          
          // 3. Delete or mark commission as refunded
          await supabaseAdmin
            .from('commission_history')
            .delete()
            .eq('session_id', updatedPayment.session_id);
          
          console.log(`✅ Session ${updatedPayment.session_id} and commission removed due to refund`);
        }
      }
    } else if (orderId) {
      // Fallback to order_id if payment_id not found
       const { data: updatedPayment } = await supabaseAdmin
        .from('payments')
        .update({ status: 'refunded' })
        .eq('razorpay_order_id', orderId)
        .select('id, session_id')
        .maybeSingle();
      
      if (updatedPayment?.session_id && !(await require('./refundsController').packageSentBack(updatedPayment))) {
        await require('../utils/bookingGuard').keepNotesPrivate(updatedPayment.session_id);
        await supabaseAdmin
          .from('sessions')
          .update({ status: 'refunded' })
          .eq('id', updatedPayment.session_id);
        
        await supabaseAdmin
          .from('commission_history')
          .delete()
          .eq('session_id', updatedPayment.session_id);
      }
    }

    return res.status(200).json({
      success: true,
      message: 'Refund processed and data updated'
    });
  } catch (error) {
    console.error('❌ Exception in handleRefundProcessed:', error);
    return res.status(500).json({
      success: false,
      message: 'Internal server error'
    });
  }
};

/**
 * Handle payment.failed event
 * 
 * @param {Object} payload - Webhook payload
 * @param {string} eventId - Event ID for logging
 * @param {Object} res - Express response
 */
const handlePaymentFailed = async (payload, eventId, res) => {
  try {
    const payment = payload.payment?.entity;
    const orderId = payment?.order_id;

    console.log('❌ Payment failed:', {
      orderId: orderId?.substring(0, 10) + '...',
      error: payment?.error_description
    });

    // A failed attempt is not a failed order: Razorpay lets the client retry on the
    // same order, so the slot stays held and the payment stays pending. The expiry
    // job fails the order once the hold lapses unpaid (utils/paymentAttempts.js).
    if (orderId) {
      const { data: paymentRecord } = await supabaseAdmin
        .from('payments')
        .select('id, status, razorpay_response')
        .eq('razorpay_order_id', orderId)
        .maybeSingle();
      const params = { razorpay_order_id: orderId, error: { ...(payment?.error_code ? { code: payment.error_code } : {}), description: payment?.error_description, reason: payment?.error_reason, metadata: { payment_id: payment?.id, order_id: orderId } } };
      if (classifyFailedAttempt(paymentRecord, params) === 'record') {
        await supabaseAdmin
          .from('payments')
          .update({ razorpay_response: params })
          .eq('id', paymentRecord.id)
          .eq('status', 'pending');
      }
    }

    return res.status(200).json({
      success: true,
      message: 'Payment attempt failure recorded; order stays open for retry'
    });
  } catch (error) {
    console.error('❌ Exception in handlePaymentFailed:', error);
    return res.status(500).json({
      success: false,
      message: 'Internal server error'
    });
  }
};

/**
 * Handle legacy payment directly (no res object, returns result)
 * 
 * @param {Object} paymentRecord - Payment record from database
 * @param {string} paymentId - Razorpay payment ID
 * @param {number} amount - Payment amount in paise
 * @returns {Promise<Object>} { success: boolean, sessionId?: string, message: string }
 */
const handleLegacyPaymentDirect = async (paymentRecord, paymentId, amount, paidAt = null, entity = { amount }) => {
  try {
    console.log('🔄 Processing legacy payment (no slot lock)');

    // Verify payment amount
    const odd = notAsOrdered(paymentRecord, paymentId, entity, paidAt);
    if (odd) return await odd;

    // Get booking details from payment notes
    const notes = paymentRecord.razorpay_params?.notes || {};
    const scheduledDate = notes.scheduledDate;
    const scheduledTime = notes.scheduledTime;
    const psychologistId = paymentRecord.psychologist_id || notes.psychologistId;
    const clientId = paymentRecord.client_id || notes.clientId;

    const written = () => supabaseAdmin
      .from('payments')
      .update({ status: 'success', razorpay_payment_id: paymentId, completed_at: new Date().toISOString() })
      .eq('id', paymentRecord.id)
      .neq('status', 'refunded')
      .then(({ error }) => { if (error) throw error; });

    if (!scheduledDate || !scheduledTime || !psychologistId || !clientId) {
      await written(); // found by jobs/paidWithNothing.js
      console.error('❌ Missing booking details in payment record');
      return {
        success: false,
        message: 'Missing booking details'
      };
    }

    // This payment's own session, wherever it is now
    const purchase = purchasedPackage(paymentRecord);
    // The purchase of a package first, then its payment: without it the job finds the payment again.
    const finish = async (sessionId, message) => {
      await written();
      if (!(purchase || orderedPlan(paymentRecord)) || await recordPurchase({ clientId, psychologistId, packageId: purchase, sessionId })) {
        await supabaseAdmin.from('payments').update({ session_id: sessionId }).eq('id', paymentRecord.id).is('session_id', null);
      }
      return { success: true, message, sessionId };
    };
    const own = await sessionOfPayment(paymentRecord.id);
    if (own) return await finish(own.id, 'Session already exists');

    // Nobody held this time: one that has passed is not booked any more, and what staff know better is theirs.
    const details = await reasonNotToBook(paymentRecord, { date: scheduledDate, time: scheduledTime, paidAt, razorpayPaymentId: paymentId, held: false });
    if (details) return await leaveToStaff({ payment: paymentRecord, razorpayPaymentId: paymentId, amountInr: amount / 100, details, paidAt });
    await written();

    // Create session
    const sessionData = {
      client_id: clientId,
      psychologist_id: psychologistId,
      scheduled_date: scheduledDate,
      scheduled_time: scheduledTime,
      status: 'booked',
      // price and booking_for: insertSessionRow's paidBy below (story 3.14; utils/paidSessionFields).
      payment_id: paymentRecord.id,
      original_scheduled_date: scheduledDate
    };

    if (paymentRecord.package_id && paymentRecord.package_id !== 'null' && paymentRecord.package_id !== 'undefined' && paymentRecord.package_id !== 'individual') {
      sessionData.package_id = paymentRecord.package_id;
    }
    sessionData.session_type = paymentRecord.session_type || await typeOfPaidSession(sessionData.package_id, paymentRecord);

    // What follows (Meet link, emails, WhatsApp) is saved with the session, as for any website booking
    const work = { kind: 'booked' };
    const { data: session, error: sessionError } = await insertSessionRow(sessionData, {
      paidBy: paymentRecord,
      source: 'handleLegacyPaymentDirect',
      ignoreClientId: clientId,
      work,
    });

    if (sessionError) {
      if (sessionError.code !== 'PAYMENT_REFUNDING') {
        // Another request booked with this payment a moment ago
        const now = await sessionOfPayment(paymentRecord.id);
        if (now) return await finish(now.id, 'Session created by concurrent request');
      }

      if (sessionError.conflicts || sessionError.code === 'PAYMENT_REFUNDING') {
        return await refundTakenSlot({
          paymentRecord, paymentId, amount, clashes: sessionError.conflicts || [], paidAt,
          slotLock: { psychologist_id: psychologistId, scheduled_date: scheduledDate, scheduled_time: scheduledTime },
        });
      }

      console.error('❌ Error creating session (legacy):', sessionError);
      return {
        success: false,
        message: 'Failed to create session',
        error: sessionError.message
      };
    }

    console.log('✅ Session created (legacy):', session.id);

    const done = await finish(session.id, 'Payment processed and session created (legacy)');
    startWork(session, work, { paymentRecord });
    return done;
  } catch (error) {
    console.error('❌ Exception in handleLegacyPaymentDirect:', error);
    return {
      success: false,
      message: 'Internal server error',
      error: error.message
    };
  }
};

/**
 * Handle legacy payment (with res object, for webhook)
 * 
 * @param {Object} paymentRecord - Payment record from database
 * @param {string} paymentId - Razorpay payment ID
 * @param {number} amount - Payment amount in paise
 * @param {Object} res - Express response
 */
const handleLegacyPayment = async (paymentRecord, paymentId, amount, res) => {
  const result = await handleLegacyPaymentDirect(paymentRecord, paymentId, amount);
  
  if (result.success) {
    return res.status(200).json(result);
  } else {
    return res.status(500).json(result);
  }
};

module.exports = {
  takenSlotStaffMail,
  takenSlotClientMail,
  handleRazorpayWebhook,
  processPaymentCaptured, // Export for manual triggers
  isSettled,
  refundTakenSlot,
  finishTakenSlot,
  takenSlotRequest,
  settleAssessment,
  announceAssessment,
};

