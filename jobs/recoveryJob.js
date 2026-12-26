/**
 * Recovery Job
 * 
 * Background job that recovers failed session creations.
 * 
 * This job:
 * - Finds payments that succeeded but sessions weren't created
 * - Retries session creation idempotently
 * - Then looks for payments that led to nothing at all (./paidWithNothing.js, story 5.8)
 * - And again at payments Razorpay told us of that had no row here (services/unknownPayments.js, story 7.3)
 * - And asks Razorpay for the payments nobody told us of (services/latePayments.js, story 7.3)
 * - Runs every 5 minutes: `booking-recovery` in jobs/registry.js, in `node worker.js`
 *   (story 13.4b); never at boot
 * - Logs all recovery attempts
 */

const env = require('../config/env');
const { supabaseAdmin } = require('../config/supabase');
const { getSlotLockByOrderId, updateSlotLockStatus } = require('../services/slotLockService');
const { createSessionFromSlotLock, sessionOfPayment } = require('../services/sessionCreationService');
const userInteractionLogger = require('../utils/userInteractionLogger');
const logger = require('../utils/logger');

/** Said once per process: production's slot_locks lacks this job's columns (d68e663). */
let slotLockSchemaWarned = false;

/**
 * Run recovery job
 * 
 * Finds slot locks with PAYMENT_SUCCESS status but no session,
 * and attempts to create the session.
 * 
 * @returns {Promise<Object>} { success: boolean, processed: number, errors: number }
 */
const recoverHeldBookings = async () => {
  // One run at a time across workers: the worker holds this job's advisory lock on its own
  // Postgres connection for the whole run (jobs/lock.js, story 13.4b). The old
  // lock through a Supabase rpc called a function production never had, so this job never ran
  // there (production fix 5637cd9), and PostgREST's pooled connections cannot hold one anyway.
  try {
    // Only log in non-production to reduce log noise
    if (env.NODE_ENV !== 'production') {
      console.log('🔄 Starting recovery job...');
    }
    const startTime = Date.now();

    // Find slot locks that have PAYMENT_SUCCESS but no session created
    // Check for locks updated in last 24 hours (to avoid processing very old ones)
    const twentyFourHoursAgo = new Date();
    twentyFourHoursAgo.setHours(twentyFourHoursAgo.getHours() - 24);

    const { data: slotLocks, error: findError } = await supabaseAdmin
      .from('slot_locks')
      .select('id, order_id, psychologist_id, client_id, scheduled_date, scheduled_time, status, updated_at, slot_expires_at, recovery_attempts')
      .eq('status', 'PAYMENT_SUCCESS')
      .gte('updated_at', twentyFourHoursAgo.toISOString())
      .order('updated_at', { ascending: true })
      .limit(50); // Process max 50 at a time

    if (findError) {
      // Production's slot_locks lacks client_id, scheduled_date, scheduled_time and
      // recovery_attempts (koott-b's 0001 has them; 13.4c adds them to production), and
      // nothing there writes slot locks, so there is nothing to recover: say so once and idle
      // instead of failing every five minutes (production fix d68e663).
      if (findError.code === '42703') {
        if (!slotLockSchemaWarned) {
          slotLockSchemaWarned = true;
          logger.warn({ job: 'booking-recovery', code: findError.code }, 'Recovery job idle: slot_locks is missing columns this job needs (13.4c adds them). This is not logged again.');
        }
        return { success: true, processed: 0, errors: 0, skipped: true, reason: 'slot_locks schema incomplete' };
      }
      console.error('❌ Error finding slot locks for recovery:', findError);
      return {
        success: false,
        processed: 0,
        errors: 1,
        error: findError.message
      };
    }

    if (!slotLocks || slotLocks.length === 0) {
      // Only log in non-production to reduce log noise
      if (env.NODE_ENV !== 'production') {
        console.log('✅ No slot locks need recovery');
      }
      return {
        success: true,
        processed: 0,
        errors: 0
      };
    }

    console.log(`📋 Found ${slotLocks.length} slot locks needing recovery`);

    let processed = 0;
    let errors = 0;
    const results = [];

    // Process each slot lock
    for (const slotLock of slotLocks) {
      try {
        console.log(`🔄 Processing slot lock: ${slotLock.id} (order: ${slotLock.order_id?.substring(0, 10)}...)`);

        // Verify payment record exists and is successful
        const { data: paymentRecord, error: paymentError } = await supabaseAdmin
          .from('payments')
          .select('id, status, session_id, client_id, psychologist_id, amount, razorpay_order_id, razorpay_payment_id, razorpay_params, completed_at')
          .eq('razorpay_order_id', slotLock.order_id)
          .maybeSingle();

        if (paymentError) {
          console.error(`❌ DB error fetching payment for order ${slotLock.order_id}:`, paymentError);
          errors++;
          results.push({
            slotLockId: slotLock.id,
            orderId: slotLock.order_id,
            status: 'payment_lookup_error',
            error: paymentError.message
          });
          continue;
        }

        if (!paymentRecord) {
          console.warn(`⚠️ Payment record not found for order: ${slotLock.order_id}`);
          // Set slot_lock status to terminal value to prevent infinite retries
          await updateSlotLockStatus(slotLock.order_id, 'RECOVERY_FAILED');
          errors++;
          results.push({
            slotLockId: slotLock.id,
            orderId: slotLock.order_id,
            status: 'payment_not_found'
          });
          continue;
        }

        if (paymentRecord.status !== 'success') {
          console.warn(`⚠️ Payment not successful for order: ${slotLock.order_id}`);
          // Set slot_lock status to terminal value to prevent infinite retries
          await updateSlotLockStatus(slotLock.order_id, 'RECOVERY_FAILED');
          errors++;
          results.push({
            slotLockId: slotLock.id,
            orderId: slotLock.order_id,
            status: 'payment_not_successful'
          });
          continue;
        }

        // Check if session already exists
        if (paymentRecord.session_id) {
          const { data: session, error: sessionError } = await supabaseAdmin
            .from('sessions')
            .select('id')
            .eq('id', paymentRecord.session_id)
            .maybeSingle();

          if (sessionError) {
            console.error(`❌ DB error fetching session ${paymentRecord.session_id}:`, sessionError);
            errors++;
            results.push({
              slotLockId: slotLock.id,
              orderId: slotLock.order_id,
              status: 'session_lookup_error',
              error: sessionError.message
            });
            continue;
          }

          if (session) {
            console.log(`✅ Session already exists: ${session.id}`);
            const updateResult = await updateSlotLockStatus(slotLock.order_id, 'SESSION_CREATED');
            if (!updateResult || updateResult.success === false) {
              console.error(`❌ Failed to update slot lock status for ${slotLock.order_id}:`, updateResult?.error);
              errors++;
              results.push({
                slotLockId: slotLock.id,
                orderId: slotLock.order_id,
                status: 'update_failed',
                error: updateResult?.error || 'Failed to update slot lock status'
              });
              continue;
            }
            processed++;
            results.push({
              slotLockId: slotLock.id,
              orderId: slotLock.order_id,
              status: 'session_already_exists',
              sessionId: session.id
            });
            continue;
          }
        }

        // An assessment is booked in its own table (settleAssessment), never as a session.
        const { isAssessmentPayment, notAsOrdered } = require('../utils/paidForStaff');
        const { settleAssessment, takenSlotRequest } = require('../controllers/razorpayWebhookController');
        const entity = await require('../utils/razorpayRecovery').asRazorpayHasIt(paymentRecord.razorpay_payment_id, paymentRecord);
        if (isAssessmentPayment(paymentRecord)) {
          const settled = await settleAssessment({
            paymentRecord, paymentId: paymentRecord.razorpay_payment_id, slotLock, entity,
          });
          if (settled.success) processed++;
          results.push({ slotLockId: slotLock.id, orderId: slotLock.order_id, status: settled.success ? 'assessment_booked' : 'assessment_not_booked' });
          if (settled.first) require('../controllers/razorpayWebhookController').announceAssessment(settled.session.id);
          continue;
        }

        // Asked again before it is booked: money may have gone back since it was paid (story 7.3).
        if (!(await sessionOfPayment(paymentRecord.id)) && !(await takenSlotRequest(paymentRecord.id))) {
          const odd = await notAsOrdered(paymentRecord, paymentRecord.razorpay_payment_id, entity);
          if (odd) {
            results.push({ slotLockId: slotLock.id, orderId: slotLock.order_id, status: 'left_to_staff' });
            continue;
          }
        }

        // Attempt to create session
        const sessionResult = await createSessionFromSlotLock(slotLock);

        if (sessionResult.success) {
          console.log(`✅ Session created successfully: ${sessionResult.session?.id}`);
          processed++;
          results.push({
            slotLockId: slotLock.id,
            orderId: slotLock.order_id,
            status: 'session_created',
            sessionId: sessionResult.session?.id
          });

          // Log recovery success
          try {
            await userInteractionLogger.logInteraction({
              userId: slotLock.client_id,
              userRole: 'client',
              action: 'recovery_job_session_created',
              status: 'success',
              details: {
                slotLockId: slotLock.id,
                orderId: slotLock.order_id?.substring(0, 10) + '...',
                sessionId: sessionResult.session?.id
              }
            });
          } catch (logError) {
            console.error('❌ Error logging recovery success:', logError);
            // Don't fail the job due to logging errors
          }
        } else {
          console.error(`❌ Failed to create session: ${sessionResult.error}`);
          errors++;
          
          // Check if error is permanent using structured indicators from createSessionFromSlotLock
          // Only consult sessionResult.isPermanent and sessionResult.code (no substring matching)
          const isPermanentError = sessionResult.isPermanent === true || 
            sessionResult.code === 'VALIDATION_ERROR' ||
            sessionResult.code === 'PERMANENT_FAILURE' ||
            sessionResult.code === 'PAYMENT_NOT_FOUND' ||
            sessionResult.code === 'DOUBLE_BOOKING';

          // Only staff can tell what this payment was for (utils/paidForStaff.js).
          if (sessionResult.code === 'LEAVE_TO_STAFF') {
            await require('../utils/paidForStaff').leaveToStaff({
              payment: paymentRecord, razorpayPaymentId: paymentRecord.razorpay_payment_id, amountInr: paymentRecord.amount, details: sessionResult.details,
            });
            results.push({ slotLockId: slotLock.id, orderId: slotLock.order_id, status: 'left_to_staff' });
            continue;
          }

          // The time was taken meanwhile: the money goes back, as when the webhook sees it (story 5.8).
          if (['DOUBLE_BOOKING', 'PAYMENT_REFUNDING'].includes(sessionResult.code) && paymentRecord.razorpay_payment_id) {
            const { refundTakenSlot } = require('../controllers/razorpayWebhookController');
            const back = await refundTakenSlot({
              paymentRecord, slotLock, paymentId: paymentRecord.razorpay_payment_id,
              amount: Math.round(Number(paymentRecord.amount) * 100), clashes: sessionResult.conflicts || [],
            });
            results.push({ slotLockId: slotLock.id, orderId: slotLock.order_id, status: back.error === 'LEFT_TO_STAFF' ? 'left_to_staff' : back.refunded ? 'slot_taken_refunded' : back.refundUnknown ? 'slot_taken_refund_unknown' : 'slot_taken_refund_by_hand' });
            continue;
          }

          // Increment retry counter
          const currentAttempts = (slotLock.recovery_attempts || 0) + 1;
          const MAX_RECOVERY_ATTEMPTS = 5; // Maximum retry attempts before marking as failed

          // Update slot lock with retry count and status
          if (isPermanentError || currentAttempts >= MAX_RECOVERY_ATTEMPTS) {
            // Mark as permanently failed
            const { data: updateData, error: updateError } = await supabaseAdmin
              .from('slot_locks')
              .update({
                status: 'RECOVERY_FAILED',
                recovery_attempts: currentAttempts,
                updated_at: new Date().toISOString()
              })
              .eq('id', slotLock.id)
              .select('id')
              .single();
            
            if (updateError) {
              console.error(`❌ Failed to update slot lock ${slotLock.id} status to RECOVERY_FAILED:`, updateError);
              // Log error but continue - don't throw to avoid breaking the job
            } else {
              console.log(`❌ Marked slot lock ${slotLock.id} as RECOVERY_FAILED (permanent error or max attempts reached)`);
            }
          } else {
            // Increment retry counter but keep status as PAYMENT_SUCCESS for retry
            const { data: updateData, error: updateError } = await supabaseAdmin
              .from('slot_locks')
              .update({
                recovery_attempts: currentAttempts,
                updated_at: new Date().toISOString()
              })
              .eq('id', slotLock.id)
              .select('id')
              .single();
            
            if (updateError) {
              console.error(`❌ Failed to update slot lock ${slotLock.id} recovery_attempts:`, updateError);
              // Log error but continue - don't throw to avoid breaking the job
            } else {
              console.log(`⚠️ Incremented recovery attempts for slot lock ${slotLock.id}: ${currentAttempts}/${MAX_RECOVERY_ATTEMPTS}`);
            }
          }

          results.push({
            slotLockId: slotLock.id,
            orderId: slotLock.order_id,
            status: isPermanentError || currentAttempts >= MAX_RECOVERY_ATTEMPTS ? 'recovery_failed' : 'session_creation_failed',
            error: sessionResult.error,
            recoveryAttempts: currentAttempts,
            isPermanent: isPermanentError
          });

          // Log recovery failure
          try {
            await userInteractionLogger.logInteraction({
              userId: slotLock.client_id,
              userRole: 'client',
              action: 'recovery_job_session_failed',
              status: 'failure',
              details: {
                slotLockId: slotLock.id,
                orderId: slotLock.order_id?.substring(0, 10) + '...',
                error: sessionResult.error,
                recoveryAttempts: currentAttempts,
                isPermanent: isPermanentError
              }
            });
          } catch (logError) {
            console.error('❌ Error logging recovery failure:', logError);
            // Don't fail the job due to logging errors
          }
        }
      } catch (error) {
        console.error(`❌ Exception processing slot lock ${slotLock.id}:`, error);
        errors++;
        results.push({
          slotLockId: slotLock.id,
          orderId: slotLock.order_id,
          status: 'exception',
          error: error.message
        });
      }
    }

    const duration = Date.now() - startTime;
    // Only log if there's work done or errors, or in non-production
    if (processed > 0 || errors > 0 || env.NODE_ENV !== 'production') {
      console.log(`✅ Recovery job completed: ${processed} processed, ${errors} errors (${duration}ms)`);
    }

    return {
      success: true,
      processed,
      errors,
      results,
      duration
    };
  } catch (error) {
    console.error('❌ Exception in recovery job:', error);
    return {
      success: false,
      processed: 0,
      errors: 1,
      error: error.message
    };
  }
};

/** The job: held bookings first, then payments that led to nothing (jobs/paidWithNothing.js). */
const runRecoveryJob = async () => {
  let result = await recoverHeldBookings();
  const then = [
    ['Payments that led to nothing could not be read', () => require('./paidWithNothing').settlePaidWithNothing()],
    ['Payments without a row here could not be read', () => require('../services/unknownPayments').lookAgain()],
    ['Payments nobody told us of could not be finished', () => require('../services/latePayments').askForPayments()],
  ];
  for (const [text, work] of then) {
    try { await work(); } catch (error) {
      logger.error({ job: 'booking-recovery', code: error?.code, message: error?.message }, text);
      result = { ...result, success: false, errors: (result.errors || 0) + 1, error: result.error || error?.message };
    }
  }
  return result;
};

module.exports = {
  runRecoveryJob
};

