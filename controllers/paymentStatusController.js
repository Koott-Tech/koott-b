/**
 * Payment Status Controller
 * 
 * Endpoint for checking payment and session status.
 * 
 * This endpoint:
 * - Does NOT create sessions (webhook does that)
 * - Returns current status
 * - Used by frontend to poll for session creation
 * - Performs optional reconciliation writes (updates payment.session_id when session is found)
 * - Idempotent except for optional reconciliation writes
 */

const env = require('../config/env');
const { supabaseAdmin } = require('../config/supabase');
const { getSlotLockByOrderId } = require('../services/slotLockService');
const { getRazorpayInstance, getRazorpayConfig, verifyPaymentSignature: verifyRazorpaySignature } = require('../config/razorpay');
const { processPaymentCaptured, takenSlotRequest } = require('./razorpayWebhookController');
const { takenSlotWords } = require('../utils/takenSlotWords');
const { signedInClaims } = require('../utils/sessionCookie');
const doors = require('../utils/switchDoors');
const { forWhoHasPaid } = require('../utils/razorpayRecovery');

/** Why the last attempt failed ("payment_risk_check_failed"): this one word or sentence, never Razorpay's whole answer. */
const failureReasonOf = (payment) => {
  const { reason, description } = payment?.razorpay_response?.error || {};
  return [reason, description].find((x) => typeof x === 'string' && x) || null;
};

/**
 * Is the caller the signed-in client whose booking this is (story 6.1)? The booking's client row names
 * its login; a client from before has none and signs in with the row's own id. Never throws: a wrong
 * or expired sign-in, or a failed look-up, counts as nobody.
 */
const isOwner = async (req, payment) => {
  try {
    if (!payment.client_id) return false;
    const claims = await signedInClaims(req);
    if (claims?.role !== 'client') return false;
    const { data: client } = await supabaseAdmin.from('clients').select('id, user_id').eq('id', payment.client_id).maybeSingle();
    return !!client && String(client.user_id || client.id) === String(claims.userId);
  } catch (_) {
    return false;
  }
};

/**
 * The payment, for the page after paying and for counting it (story 6.1). `paidAt` is what lets an old
 * link go uncounted; it is not called `completed_at`, a name the result page already reacts to.
 */
const paymentFor = (payment) => ({
  id: payment.id, status: payment.status, amount: payment.amount, currency: payment.currency || 'INR', paidAt: payment.completed_at || null,
});

/** What everybody else may see: the time and the Meet link are left out, not null. */
const withoutTime = (part) => {
  if (!part) return part;
  const { scheduledDate, scheduledTime, meetLink, ...rest } = part;
  return rest;
};
const answerFor = (owner, data) => (owner ? data : { ...data, session: withoutTime(data.session), slotDetails: withoutTime(data.slotDetails) });

/**
 * Get booking status by order ID
 * 
 * Returns:
 * - Slot lock status
 * - Payment status
 * - Session details (if created)
 * - The session's time and Meet link: only to the signed-in client who owns the booking
 * 
 * @param {Object} req - Express request
 * @param {Object} res - Express response
 */
const getBookingStatusByOrderId = async (req, res) => {
  // A GET that can finish a booking: while the bookings door is shut it only looks (story 2.3)
  const leave = doors.enter();
  try {
    const { orderId } = req.params;

    if (!orderId) {
      return res.status(400).json({
        success: false,
        message: 'Order ID is required'
      });
    }

    // Validate orderId format - must be non-guessable (UUID or cryptographically random string)
    // Razorpay order IDs are typically 14 characters alphanumeric, but we'll accept any reasonable format
    // Reject obviously predictable patterns
    if (orderId.length < 10 || /^[0-9]+$/.test(orderId)) {
      // Sequential numeric IDs are predictable - reject them
      return res.status(400).json({
        success: false,
        message: 'Invalid order ID format'
      });
    }

    if (env.NODE_ENV !== 'production') {
      console.log('🔍 Checking booking status for order:', orderId?.substring(0, 10) + '...');
    }

    // Get payment record first (always check this)
    const slotLockLookup = getSlotLockByOrderId(orderId); // runs alongside the payment lookup
    const { data: paymentRecord, error: paymentError } = await supabaseAdmin
      .from('payments')
      .select('id, status, amount, currency, session_id, created_at, completed_at, psychologist_id, client_id, razorpay_params, razorpay_response')
      .eq('razorpay_order_id', orderId)
      .maybeSingle();

    if (paymentError) {
      console.error('Error fetching payment record:', paymentError);
      return res.status(500).json({
        success: false,
        message: 'Database error while fetching payment',
        status: 'ERROR'
      });
    }

    if (!paymentRecord) {
      return res.status(404).json({
        success: false,
        message: 'Payment not found',
        status: 'NOT_FOUND'
      });
    }

    const ownerLookup = isOwner(req, paymentRecord);

    // Try to get slot lock (may not exist if using old flow or migration not run)
    const slotLockResult = await slotLockLookup;
    const slotLock = slotLockResult.success ? slotLockResult.data : null;

    // If slot lock exists, use it; otherwise fall back to payment record
    // This provides backward compatibility during transition
    if (!slotLock) {
      console.log('⚠️ Slot lock not found, using payment record (legacy mode)');
      
      // Get session if exists
      let session = null;
      if (paymentRecord.session_id) {
        const { data: sessionData } = await supabaseAdmin
          .from('sessions')
          .select('id, status, scheduled_date, scheduled_time, google_meet_link, session_type, package_id')
          .eq('id', paymentRecord.session_id)
          .maybeSingle();
        
        session = sessionData;
      }

      // Determine status from payment record
      let overallStatus = paymentRecord.status?.toUpperCase() || 'PENDING';
      let message = '';

      if (paymentRecord.status === 'success' && session?.id) {
        overallStatus = 'COMPLETED';
        message = 'Booking confirmed!';
      } else if (paymentRecord.status === 'success' && !session?.id) {
        overallStatus = 'PAYMENT_SUCCESS';
        message = 'Payment successful, creating session...';
      } else if (paymentRecord.status === 'pending') {
        overallStatus = 'PAYMENT_PENDING';
        message = 'Payment in progress...';
      } else if (paymentRecord.status === 'failed') {
        overallStatus = 'FAILED';
        message = 'Payment failed. Please try again.';
      } else if (paymentRecord.status === 'refunded' && !session?.id) {
        overallStatus = 'SLOT_TAKEN';
        message = takenSlotWords({ refunded: true });
      } else {
        message = 'Processing...';
      }

      return res.status(200).json({
        success: true,
        data: answerFor(await ownerLookup, {
          orderId: orderId,
          status: overallStatus,
          slotLockStatus: null, // No slot lock
          message,
          failureReason: overallStatus === 'FAILED' ? failureReasonOf(paymentRecord) : null,
          payment: paymentFor(paymentRecord),
          session: session ? {
            id: session.id,
            status: session.status,
            scheduledDate: session.scheduled_date,
            scheduledTime: session.scheduled_time,
            meetLink: session.google_meet_link || null,
            session_type: session.session_type || null,
            package_id: session.package_id || null
          } : null,
          slotDetails: paymentRecord.razorpay_params?.notes ? {
            psychologistId: paymentRecord.psychologist_id,
            scheduledDate: paymentRecord.razorpay_params.notes?.scheduledDate,
            scheduledTime: paymentRecord.razorpay_params.notes?.scheduledTime
          } : null
        }),
        legacy: true // Flag to indicate using legacy mode
      });
    }

    // Slot lock exists - use new flow
    const slotLockData = slotLock;

    // Get session if exists - check both payment record and slot lock status
    let session = null;
    
    // First try to get from payment record
    if (paymentRecord?.session_id) {
      const { data: sessionData, error: sessionError } = await supabaseAdmin
        .from('sessions')
        .select('id, status, scheduled_date, scheduled_time, google_meet_link, session_type, package_id')
        .eq('id', paymentRecord.session_id)
        .maybeSingle();
      
      if (sessionError) {
        console.warn('⚠️ Error fetching session by payment.session_id:', sessionError);
      }
      
      session = sessionData;
    }
    
    // If not found in payment record but slot lock is SESSION_CREATED, try to find by slot details
    if (!session && slotLock.status === 'SESSION_CREATED') {
      console.log('🔍 Session not in payment record, searching by slot details...');
      const { data: sessionData, error: sessionError } = await supabaseAdmin
        .from('sessions')
        .select('id, status, scheduled_date, scheduled_time, google_meet_link, session_type, package_id')
        .eq('psychologist_id', slotLock.psychologist_id)
        .eq('client_id', slotLock.client_id)
        .eq('scheduled_date', slotLock.scheduled_date)
        .eq('scheduled_time', slotLock.scheduled_time)
        .eq('status', 'booked')
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle();
      
      if (sessionError) {
        console.warn('⚠️ Error fetching session by slot details:', sessionError);
      }
      
      if (sessionData) {
        session = sessionData;
        console.log('✅ Found session by slot details, updating payment record...');
        // Update payment record with session_id for future queries (reconciliation side-effect)
        const { error: updatePayErr } = !leave ? {} : await supabaseAdmin
          .from('payments')
          .update({ session_id: sessionData.id })
          .eq('razorpay_order_id', orderId);
        if (updatePayErr) {
          console.warn('⚠️ Failed to update payment.session_id:', updatePayErr.message);
        }
      } else {
        console.warn('⚠️ Session not found even though slot lock is SESSION_CREATED');
      }
    }
    
    // If session exists but no meet link, and it was just created, the meet link might still be processing
    // This is expected - meet links are created asynchronously
    const meetLinkStatus = session?.google_meet_link 
      ? 'available' 
      : session 
        ? 'processing' // Session exists but meet link not yet created (async process)
        : 'none';
    
    if (env.NODE_ENV !== 'production') {
      console.log('📊 Session lookup result:', {
        hasSession: !!session,
        sessionId: session?.id || null,
        paymentSessionId: paymentRecord?.session_id || null,
        slotLockStatus: slotLock?.status || null,
        sessionStatus: session?.status || null,
        meetLinkStatus: meetLinkStatus,
        hasMeetLink: !!session?.google_meet_link,
        meetLink: session?.google_meet_link ? session.google_meet_link.substring(0, 30) + '...' : null
      });
    }

    // If slot is SLOT_HELD and payment is still pending, reconcile from Razorpay (webhook may not reach dev / localhost).
    // Keep this short so the success page is not stuck waiting if POST /payment/success was missed.
    const RAZORPAY_RECONCILE_AFTER_MS = env.PAYMENT_RECONCILE_AFTER_MS;
    if (leave && slotLock.status === 'SLOT_HELD' && paymentRecord.status === 'pending') {
      // Verify paymentRecord.created_at exists and is valid before computing age
      if (paymentRecord.created_at && !isNaN(new Date(paymentRecord.created_at).getTime())) {
        const paymentAge = Date.now() - new Date(paymentRecord.created_at).getTime();
        if (paymentAge > RAZORPAY_RECONCILE_AFTER_MS) {
          console.log(`🔍 Payment pending for >${RAZORPAY_RECONCILE_AFTER_MS}ms, checking Razorpay status...`);
          
          try {
            const razorpay = getRazorpayInstance();
            // No answer in time: the state as it is, nothing is marked, and the page asks again
            const razorpayPayments = await require('../utils/razorpayRecovery').whileTheyWait(() => razorpay.orders.fetchPayments(orderId));
            if (razorpayPayments && razorpayPayments.items && razorpayPayments.items.length > 0) {
              // Filter for captured payments and pick the most recent one
              const capturedPayments = razorpayPayments.items
                .filter(item => item.status === 'captured')
                .sort((a, b) => {
                  // Sort by created_at descending (most recent first), fallback to id comparison
                  const aTime = a.created_at ? new Date(a.created_at).getTime() : 0;
                  const bTime = b.created_at ? new Date(b.created_at).getTime() : 0;
                  return bTime - aTime || (b.id > a.id ? 1 : -1);
                });
              
              if (capturedPayments.length > 0) {
                const razorpayPayment = capturedPayments[0];
                console.log('✅ Payment captured in Razorpay, processing manually...');
                // Use payment.id as idempotency key (processPaymentCaptured checks by razorpay_payment_id)
                await processPaymentCaptured({
                  payment: {
                    entity: { ...razorpayPayment, order_id: orderId } // whole, so its fee and method are kept
                  }
                }, razorpayPayment.id, true);
              } else {
                // Check if any payment is authorized but not captured
                const authorizedPayments = razorpayPayments.items.filter(item => item.status === 'authorized');
                if (authorizedPayments.length > 0) {
                  console.log('ℹ️ Payment authorized but not captured; manual capture required');
                }
              }
            }
          } catch (razorpayError) {
            console.warn('⚠️ Could not check Razorpay status:', razorpayError.message);
            // Continue with normal flow
          }
        }
      } else {
        console.warn('⚠️ Payment record missing or invalid created_at, skipping Razorpay check');
      }
    }

    // Determine overall status
    let overallStatus = slotLock.status;
    let message = '';

    switch (slotLock.status) {
      case 'SLOT_HELD':
        message = 'Slot reserved, waiting for payment...';
        break;
      case 'PAYMENT_PENDING':
        message = 'Payment in progress...';
        break;
      case 'PAYMENT_SUCCESS':
        message = 'Payment successful, creating session...';
        break;
      case 'SESSION_CREATED':
        overallStatus = 'COMPLETED';
        message = 'Booking confirmed!';
        break;
      case 'FAILED':
        message = 'Payment failed. Please try again.';
        break;
      case 'EXPIRED':
        message = 'Slot reservation expired. Please book again.';
        break;
      default:
        message = 'Processing...';
    }

    // `payments` row is authoritative for whether the charge succeeded or was declined
    if (!session?.id && paymentRecord.status === 'refunded') {
      // Paid after the time was taken meanwhile: refunded (razorpayWebhookController refundTakenSlot)
      overallStatus = 'SLOT_TAKEN';
      message = takenSlotWords({ refunded: true });
    } else if (!session?.id && paymentRecord.status === 'success' && slotLock.status === 'FAILED') {
      // Paid, and not booked: the time was taken and the money is not all back yet, or only staff can tell
      // (utils/paidForStaff.js). Read anew each time, so the words change with the refund.
      overallStatus = 'SLOT_TAKEN';
      const request = await takenSlotRequest(paymentRecord.id).catch((e) => { console.warn('⚠️ The refund of a taken time could not be read:', e?.code || e?.message); return null; });
      message = takenSlotWords({ request });
    } else if (paymentRecord.status === 'failed') {
      overallStatus = 'FAILED';
      message = 'Payment failed. Please try again.';
    } else if (paymentRecord.status === 'success' && session?.id) {
      overallStatus = 'COMPLETED';
      message = 'Booking confirmed!';
    } else if (overallStatus === 'COMPLETED' && !session?.id) {
      // Never return COMPLETED without a real session row — that caused false "Payment successful" UI
      console.warn(
        '⚠️ Slot lock SESSION_CREATED but no session id (orderId:',
        slotLock.order_id,
        ') — reporting PAYMENT_SUCCESS for polling'
      );
      overallStatus = 'PAYMENT_SUCCESS';
      message = 'Payment successful, creating session...';
    } else if (paymentRecord.status === 'success' && !session?.id && overallStatus !== 'FAILED' && overallStatus !== 'EXPIRED') {
      overallStatus = 'PAYMENT_SUCCESS';
      message = 'Payment successful, creating session...';
    }

    const sessionResponse = session?.id
      ? {
          id: session.id,
          status: session.status,
          scheduledDate: session.scheduled_date,
          scheduledTime: session.scheduled_time,
          meetLink: session.google_meet_link || null,
          session_type: session.session_type || null,
          package_id: session.package_id || null
        }
      : null;

    return res.status(200).json({
      success: true,
      data: answerFor(await ownerLookup, {
        orderId: slotLock.order_id,
        status: overallStatus,
        slotLockStatus: slotLock.status,
        message,
        failureReason:
          overallStatus === 'FAILED' || overallStatus === 'EXPIRED'
            ? failureReasonOf(paymentRecord)
            : null,
        payment: paymentRecord ? paymentFor(paymentRecord) : null,
        session: sessionResponse,
        slotDetails: {
          psychologistId: slotLock.psychologist_id,
          scheduledDate: slotLock.scheduled_date,
          scheduledTime: slotLock.scheduled_time
        }
      })
    });
  } catch (error) {
    console.error('❌ Error getting booking status:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to get booking status'
    });
  } finally {
    leave?.();
  }
};

/**
 * Verify payment signature (optional verification from frontend)
 * 
 * This is a lightweight verification that doesn't create sessions.
 * Sessions are created by webhook.
 * 
 * @param {Object} req - Express request
 * @param {Object} res - Express response
 */
const verifyPaymentSignature = async (req, res) => {
  try {
    const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = req.body;

    if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
      return res.status(400).json({
        success: false,
        message: 'Missing payment verification details'
      });
    }

    // Get slot lock to verify order exists; fallback to payments table (legacy)
    let slotLock = null;
    const slotLockResult = await getSlotLockByOrderId(razorpay_order_id);
    if (slotLockResult.success && slotLockResult.data) {
      slotLock = slotLockResult.data;
    } else {
      const { data: paymentRecord } = await supabaseAdmin
        .from('payments')
        .select('id, razorpay_order_id, status')
        .eq('razorpay_order_id', razorpay_order_id)
        .maybeSingle();
      if (!paymentRecord) {
        return res.status(404).json({
          success: false,
          message: 'Order not found'
        });
      }
      // Map legacy payment status to canonical slot status for consistent API
      const statusMap = { pending: 'PAYMENT_PENDING', success: 'SESSION_CREATED', failed: 'FAILED', authorized: 'PAYMENT_PENDING' };
      const normalizedStatus = statusMap[String(paymentRecord.status).toLowerCase()] || 'PAYMENT_PENDING';
      slotLock = { order_id: razorpay_order_id, status: normalizedStatus };
    }

    // Verify signature (optional - webhook is source of truth)
    const config = getRazorpayConfig();
    const isValid = verifyRazorpaySignature(
      razorpay_order_id,
      razorpay_payment_id,
      razorpay_signature,
      config.keySecret
    );

    if (!isValid) {
      return res.status(400).json({
        success: false,
        message: 'Invalid payment signature'
      });
    }

    // Return status (don't create session - webhook does that)
    return res.status(200).json({
      success: true,
      message: 'Payment signature verified',
      orderId: razorpay_order_id,
      status: slotLock?.status ?? null
    });
  } catch (error) {
    console.error('❌ Error verifying payment signature:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to verify payment signature'
    });
  }
};

module.exports = {
  getBookingStatusByOrderId: forWhoHasPaid(getBookingStatusByOrderId),
  verifyPaymentSignature
};


