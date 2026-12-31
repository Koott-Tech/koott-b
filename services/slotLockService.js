/**
 * Slot Lock Service
 * 
 * Provides atomic slot locking to prevent double bookings during payment process.
 * 
 * Flow:
 * 1. User clicks "Pay" -> holdSlot() creates lock with 5min expiry
 * 2. Payment succeeds -> webhook updates lock to PAYMENT_SUCCESS
 * 3. Session created -> lock updated to SESSION_CREATED
 * 4. Expired locks -> automatically released by cleanup job
 *
 * Before 1, while the client reads Review: holdForReview(), a hold without an order. holdSlot() ends it.
 */

const { supabaseAdmin } = require('../config/supabase');
const { errorResponse } = require('../utils/helpers');
const { recoverIfPaid } = require('../utils/razorpayRecovery');
const { claimTime } = require('../utils/bookingGuard');
const { overlapsIn } = require('../utils/sessionSlots');
const { bookedMinutes } = require('../utils/sessionMeetDuration');

// Time to finish paying. 5 minutes was too short for UPI apps and card OTP pages: the
// hold lapsed mid-payment, another client could take the time, and the first payment
// then landed on a booked slot. extendSlotLock was meant to stretch it but is never called.
const SLOT_HOLD_DURATION_MINUTES = 15;
const SLOT_EXTENDED_DURATION_MINUTES = 15; // Extended duration after payment initiation (total 15 min)

const TAKEN = 'This time slot is already booked by another user. Please select another time.';
const UNPAID = ['SLOT_HELD', 'PAYMENT_PENDING'];

/**
 * Hold a slot for booking (called before payment initiation).
 *
 * Only while nothing else takes the therapist's time then: a live session, an assessment, or
 * somebody's live hold, each at its own length with the 10-minute break. It is decided together
 * with the database (utils/bookingGuard.js), so of two clients at once one gets it. The hold of a
 * finished booking (SESSION_CREATED) blocks nothing by itself: its session does, while it is live.
 *
 * The same client trying again (closed the payment window, reloaded, another time, or a retry
 * after a failed payment) gets a new order: their earlier, unpaid holds on this time are replaced
 * instead of refusing them. Holds whose payment already went through are kept.
 *
 * @param {Object} params
 * @param {string} params.psychologistId - Psychologist ID
 * @param {string} params.clientId - Client ID
 * @param {string} params.scheduledDate - Date in YYYY-MM-DD format
 * @param {string} params.scheduledTime - Time in HH:MM:SS format
 * @param {string} params.orderId - Razorpay order_id
 * @param {string} [params.packageType] - what is being paid for (its length)
 * @param {string} [params.sessionType] - the session it becomes (an older package says `package` for a couple's too)
 * @param {string} [params.assessmentSessionId] - the reservation an assessment order pays for
 * @returns {Promise<Object>} { success: boolean, data?: slotLock, error?: string }
 */
const holdSlot = async ({ psychologistId, clientId, scheduledDate, scheduledTime, orderId, packageType, sessionType, assessmentSessionId }) => {
  try {
    // An inactive (or unknown) therapist can't be held, whoever calls this.
    const { checkBookableTherapist, THERAPIST_NOT_BOOKABLE, NOT_BOOKABLE_MESSAGE } = require('../utils/bookableTherapist');
    const bookable = await checkBookableTherapist(psychologistId);
    if (!bookable.ok) {
      return {
        success: false,
        notBookable: bookable.status === 404,
        code: bookable.status === 404 ? THERAPIST_NOT_BOOKABLE : undefined,
        error: bookable.status === 404 ? NOT_BOOKABLE_MESSAGE : bookable.body.message
      };
    }

    // The same order asking again keeps its hold.
    const now = new Date();
    const { data: sameOrder, error: checkError } = await supabaseAdmin
      .from('slot_locks')
      .select('id, status, order_id, slot_expires_at, client_id')
      .eq('order_id', orderId)
      .eq('client_id', clientId)
      .in('status', [...UNPAID, 'PAYMENT_SUCCESS']);
    if (checkError) {
      console.error('❌ Error checking existing locks:', checkError);
      return { success: false, error: 'Failed to check slot availability' };
    }
    const mine = (sameOrder || []).find((lock) => new Date(lock.slot_expires_at) > now);
    if (mine) return { success: true, data: mine, isExisting: true };

    const minutes = bookedMinutes({ packageType, sessionType });
    const replaced = new Map(); // the client's own unpaid holds this one takes over
    const ownUnpaid = (b) => b.source === 'checkout_hold' && b.clientId === clientId && UNPAID.includes(b.status);
    const claim = await claimTime({
      psychologistId,
      date: scheduledDate,
      time: scheduledTime,
      minutes,
      ignore: (b) => {
        if (ownUnpaid(b)) replaced.set(b.id, b);
        return ownUnpaid(b) || (Boolean(assessmentSessionId) && b.id === assessmentSessionId);
      },
      write: {
        table: 'slot_locks',
        row: {
          psychologist_id: psychologistId,
          client_id: clientId,
          scheduled_date: scheduledDate,
          scheduled_time: scheduledTime,
          order_id: orderId,
          status: 'SLOT_HELD',
          session_minutes: minutes,
          slot_expires_at: new Date(now.getTime() + SLOT_HOLD_DURATION_MINUTES * 60000).toISOString()
        }
      }
    });
    if (!claim.ok) {
      console.log('⚠️ Slot already taken:', (claim.conflicts || []).map((c) => `${c.source} ${c.id}`).join(', ') || claim.reason);
      return { success: false, error: TAKEN, conflict: true };
    }

    await replaceOwnHolds(overlapsIn([...replaced.values()], { date: scheduledDate, time: scheduledTime, minutes }));
    await dropReviewHold(clientId);
    console.log('✅ Slot held successfully:', { lockId: claim.row.id, expiresAt: claim.row.slot_expires_at });
    return { success: true, data: claim.row };
  } catch (error) {
    console.error('❌ Exception in holdSlot:', error);
    return {
      success: false,
      error: error.message || 'Failed to hold slot'
    };
  }
};

/**
 * Hold a time while the client reads Review, before any order (POST /api/payment/hold-slot).
 *
 * The same table and the same guard as holdSlot, so everybody else finds the time taken, but the row has
 * no order_id: no payment belongs to it. It ends by itself after the usual time (releaseExpiredSlots), and
 * nothing that starts from an order finds it. The client's own unpaid holds do not stand in its way, and
 * those with an order are left as they are: their payment may still arrive.
 *
 * One per client: the newest stays and every other one ends, also when two requests come at once.
 * Throws when it cannot be read or written.
 *
 * @returns {Promise<{ success: boolean, data?: Object, conflict?: boolean, error?: string }>}
 */
async function holdForReview({ psychologistId, clientId, scheduledDate, scheduledTime, packageType }) {
  const minutes = bookedMinutes({ packageType });
  const claim = await claimTime({
    psychologistId,
    date: scheduledDate,
    time: scheduledTime,
    minutes,
    ignore: (b) => b.source === 'checkout_hold' && b.clientId === clientId && UNPAID.includes(b.status),
    write: {
      table: 'slot_locks',
      row: {
        psychologist_id: psychologistId,
        client_id: clientId,
        scheduled_date: scheduledDate,
        scheduled_time: scheduledTime,
        order_id: null,
        status: 'SLOT_HELD',
        session_minutes: minutes,
        slot_expires_at: new Date(Date.now() + SLOT_HOLD_DURATION_MINUTES * 60000).toISOString()
      }
    }
  });
  if (!claim.ok) return { success: false, error: TAKEN, conflict: true };

  try {
    const { data, error } = await supabaseAdmin
      .from('slot_locks').select('id, created_at').eq('client_id', clientId).is('order_id', null).in('status', UNPAID);
    if (error) throw error;
    const at = (lock) => Date.parse(lock.created_at) || 0;
    const mine = data.find((lock) => lock.id === claim.row.id);
    const newer = mine && data.some((lock) => at(lock) > at(mine));
    await endHolds(newer ? [mine.id] : data.filter((lock) => lock.id !== claim.row.id).map((lock) => lock.id));
    if (newer) return { success: false, error: TAKEN, conflict: true }; // they chose another time meanwhile
  } catch (error) {
    await endHolds([claim.row.id]).catch(() => {}); // never two
    throw error;
  }
  return { success: true, data: claim.row };
}

async function endHolds(ids) {
  if (!ids.length) return;
  const { error } = await supabaseAdmin
    .from('slot_locks')
    .update({ status: 'EXPIRED', updated_at: new Date().toISOString() })
    .in('id', ids)
    .in('status', UNPAID);
  if (error) throw error;
}

/** The client has an order or a booking now: what they held from Review is over. Never throws: it ends by itself too. */
async function dropReviewHold(clientId) {
  try {
    const { data, error } = await supabaseAdmin
      .from('slot_locks').select('id').eq('client_id', clientId).is('order_id', null).in('status', UNPAID);
    if (error) throw error;
    await endHolds((data || []).map((lock) => lock.id));
  } catch (error) {
    console.warn('⚠️ Could not end the hold from Review:', error.code || error.message);
  }
}

/** The client's earlier unpaid holds on this time are over, and so are their orders' payments. */
async function replaceOwnHolds(holds) {
  if (!holds.length) return;
  const now = new Date().toISOString();
  // Still unpaid at this moment: one that was paid meanwhile is left alone.
  const { data, error } = await supabaseAdmin
    .from('slot_locks')
    .update({ status: 'EXPIRED', updated_at: now })
    .in('id', holds.map((h) => h.id))
    .in('status', UNPAID)
    .select('id, order_id');
  if (error) {
    console.warn('⚠️ Could not replace the client\'s earlier hold:', error.message);
    return;
  }
  // Their unpaid orders are now abandoned: close the payments still pending on them (a failed
  // attempt leaves its payment pending — utils/paymentAttempts.js).
  const orders = (data || []).map((lock) => lock.order_id).filter(Boolean);
  if (!orders.length) return;
  const { error: payError } = await supabaseAdmin
    .from('payments')
    .update({ status: 'failed', completed_at: now })
    .in('razorpay_order_id', orders)
    .eq('status', 'pending');
  if (payError) console.warn('⚠️ Could not close the replaced order\'s payment:', payError.message);
}

/**
 * Extend slot lock expiry (called when payment is initiated to prevent expiry during payment)
 * 
 * @param {string} orderId - Razorpay order_id
 * @param {number} extendByMinutes - Minutes to extend (default: 10)
 * @returns {Promise<Object>} { success: boolean, data?: slotLock, error?: string }
 */
const extendSlotLock = async (orderId, extendByMinutes = 10) => {
  try {
    console.log('⏰ Extending slot lock:', {
      orderId: orderId?.substring(0, 10) + '...',
      extendByMinutes
    });

    const { data: slotLock, error: fetchError } = await supabaseAdmin
      .from('slot_locks')
      .select('id, slot_expires_at, status')
      .eq('order_id', orderId)
      .single();

    if (fetchError || !slotLock) {
      console.warn('⚠️ Slot lock not found for extension:', fetchError);
      return {
        success: false,
        error: 'Slot lock not found',
        notFound: true
      };
    }

    // Only extend if lock is still active
    if (['FAILED', 'EXPIRED', 'SESSION_CREATED'].includes(slotLock.status)) {
      console.log(`ℹ️ Slot lock already in final state: ${slotLock.status}`);
      return {
        success: true,
        data: slotLock,
        alreadyFinal: true
      };
    }

    // Calculate new expiry time - use max of current time and currentExpiry to handle expired locks
    const currentExpiry = new Date(slotLock.slot_expires_at);
    const now = new Date();
    const baseExpiry = currentExpiry > now ? currentExpiry : now;
    const newExpiry = new Date(baseExpiry);
    newExpiry.setMinutes(newExpiry.getMinutes() + extendByMinutes);

    const { data: updatedLock, error: updateError } = await supabaseAdmin
      .from('slot_locks')
      .update({
        slot_expires_at: newExpiry.toISOString(),
        updated_at: new Date().toISOString()
      })
      .eq('order_id', orderId)
      .select()
      .single();

    if (updateError) {
      console.error('❌ Error extending slot lock:', updateError);
      return {
        success: false,
        error: 'Failed to extend slot lock'
      };
    }

    console.log('✅ Slot lock extended:', {
      lockId: updatedLock.id,
      oldExpiry: slotLock.slot_expires_at,
      newExpiry: updatedLock.slot_expires_at
    });

    return {
      success: true,
      data: updatedLock
    };
  } catch (error) {
    console.error('❌ Exception in extendSlotLock:', error);
    return {
      success: false,
      error: error.message || 'Failed to extend slot lock'
    };
  }
};

/**
 * Check if payment order matches an expired lock (allows session creation if payment succeeded)
 * 
 * @param {string} orderId - Razorpay order_id
 * @param {string} clientId - Client ID
 * @returns {Promise<Object>} { success: boolean, matches: boolean, lock?: slotLock }
 */
const checkPaymentOrderMatchesLock = async (orderId, clientId) => {
  try {
    const { data: slotLock, error } = await supabaseAdmin
      .from('slot_locks')
      .select('*')
      .eq('order_id', orderId)
      .single();

    if (error || !slotLock) {
      return {
        success: true,
        matches: false
      };
    }

    // Check if it's the same client and order (even if expired)
    const matches = slotLock.client_id === clientId && slotLock.order_id === orderId;

    return {
      success: true,
      matches,
      lock: slotLock
    };
  } catch (error) {
    console.error('❌ Exception in checkPaymentOrderMatchesLock:', error);
    return {
      success: false,
      error: error.message || 'Failed to check payment order lock'
    };
  }
};

/**
 * Update slot lock status (called by webhook after payment verification)
 * 
 * @param {string} orderId - Razorpay order_id
 * @param {string} status - New status (PAYMENT_PENDING, PAYMENT_SUCCESS, SESSION_CREATED, FAILED)
 * @param {Object} paymentData - Optional payment details
 * @returns {Promise<Object>} { success: boolean, data?: slotLock, error?: string }
 */
const updateSlotLockStatus = async (orderId, status, paymentData = {}) => {
  try {
    console.log('🔄 Updating slot lock status:', {
      orderId: orderId?.substring(0, 10) + '...',
      status,
      hasPaymentId: !!paymentData.paymentId
    });

    const updateData = {
      status,
      updated_at: new Date().toISOString()
    };

    if (paymentData.paymentId) {
      updateData.payment_id = paymentData.paymentId;
    }

    if (paymentData.signature) {
      updateData.signature = paymentData.signature;
    }

    let { data: slotLock, error: updateError } = await supabaseAdmin
      .from('slot_locks')
      .update(updateData)
      .eq('order_id', orderId)
      .select()
      .single();

    // Databases without migration 0008 lack payment_id / signature — still move the status on.
    if (updateError?.code === 'PGRST204' && (updateData.payment_id || updateData.signature)) {
      console.warn('⚠️ slot_locks has no payment_id/signature columns (run migration 0008); updating status only');
      ({ data: slotLock, error: updateError } = await supabaseAdmin
        .from('slot_locks')
        .update({ status: updateData.status, updated_at: updateData.updated_at })
        .eq('order_id', orderId)
        .select()
        .single());
    }

    if (updateError) {
      console.error('❌ Error updating slot lock:', updateError);
      return {
        success: false,
        error: 'Failed to update slot lock status'
      };
    }

    if (!slotLock) {
      return {
        success: false,
        error: 'Slot lock not found'
      };
    }

    console.log('✅ Slot lock status updated:', {
      lockId: slotLock.id,
      newStatus: slotLock.status
    });

    return {
      success: true,
      data: slotLock
    };
  } catch (error) {
    console.error('❌ Exception in updateSlotLockStatus:', error);
    return {
      success: false,
      error: error.message || 'Failed to update slot lock'
    };
  }
};

/**
 * Get slot lock by order ID
 * 
 * @param {string} orderId - Razorpay order_id
 * @returns {Promise<Object>} { success: boolean, data?: slotLock, error?: string }
 */
const getSlotLockByOrderId = async (orderId) => {
  try {
    const { data: slotLock, error } = await supabaseAdmin
      .from('slot_locks')
      .select('*')
      .eq('order_id', orderId)
      .single();

    if (error) {
      if (error.code === 'PGRST116') {
        // Not found
        return {
          success: false,
          error: 'Slot lock not found',
          notFound: true
        };
      }
      console.error('❌ Error fetching slot lock:', error);
      return {
        success: false,
        error: 'Failed to fetch slot lock'
      };
    }

    return {
      success: true,
      data: slotLock
    };
  } catch (error) {
    console.error('❌ Exception in getSlotLockByOrderId:', error);
    return {
      success: false,
      error: error.message || 'Failed to fetch slot lock'
    };
  }
};

/**
 * Release a slot lock by order ID (for failed/cancelled bookings)
 * 
 * @param {string} orderId - Razorpay order_id
 * @returns {Promise<Object>} { success: boolean, released: boolean, error?: string }
 */
const releaseSlotLock = async (orderId) => {
  try {
    if (!orderId) {
      return {
        success: false,
        error: 'Order ID is required'
      };
    }

    console.log('🔓 Releasing slot lock for order:', orderId?.substring(0, 10) + '...');

    // Check if lock exists and is in a releasable state
    const { data: slotLock, error: fetchError } = await supabaseAdmin
      .from('slot_locks')
      .select('id, status')
      .eq('order_id', orderId)
      .single();

    if (fetchError) {
      if (fetchError.code === 'PGRST116') {
        // Not found - already released or never existed
        console.log('ℹ️ Slot lock not found (may already be released)');
        return {
          success: true,
          released: false,
          notFound: true
        };
      }
      console.error('❌ Error fetching slot lock:', fetchError);
      return {
        success: false,
        error: 'Failed to fetch slot lock'
      };
    }

    // Only release if not already in final states
    if (['SESSION_CREATED', 'EXPIRED', 'FAILED'].includes(slotLock.status)) {
      console.log(`ℹ️ Slot lock already in final state: ${slotLock.status}`);
      return {
        success: true,
        released: false,
        alreadyFinal: true
      };
    }

    // Release the lock
    const { error: updateError } = await supabaseAdmin
      .from('slot_locks')
      .update({
        status: 'FAILED',
        updated_at: new Date().toISOString()
      })
      .eq('order_id', orderId);

    if (updateError) {
      console.error('❌ Error releasing slot lock:', updateError);
      return {
        success: false,
        error: 'Failed to release slot lock'
      };
    }

    console.log('✅ Slot lock released successfully');
    return {
      success: true,
      released: true
    };
  } catch (error) {
    console.error('❌ Exception in releaseSlotLock:', error);
    return {
      success: false,
      error: error.message || 'Failed to release slot lock'
    };
  }
};

/**
 * Release expired slot locks (called by cleanup job)
 * Also releases failed payments that haven't been cleaned up
 * 
 * @returns {Promise<Object>} { success: boolean, released: number, error?: string }
 */
const releaseExpiredSlots = async () => {
  try {
    const now = new Date().toISOString();

    // Find expired slots that are still in SLOT_HELD or PAYMENT_PENDING status
    const { data: expiredLocks, error: findError } = await supabaseAdmin
      .from('slot_locks')
      .select('id, order_id, status, created_at')
      .in('status', ['SLOT_HELD', 'PAYMENT_PENDING'])
      .lt('slot_expires_at', now);

    if (findError) {
      console.error('❌ Error finding expired slots:', findError);
      return {
        success: false,
        error: 'Failed to find expired slots'
      };
    }

    // Also find slot locks with failed payments (status = 'pending' in payments table but lock still active)
    // Check for locks older than 15 minutes with no successful payment
    const fifteenMinutesAgo = new Date();
    fifteenMinutesAgo.setMinutes(fifteenMinutesAgo.getMinutes() - 15);
    
    // Find old locks that might have failed payments
    const { data: oldLocks, error: oldLocksError } = await supabaseAdmin
      .from('slot_locks')
      .select('id, order_id, status, created_at')
      .in('status', ['SLOT_HELD', 'PAYMENT_PENDING'])
      .lt('created_at', fifteenMinutesAgo.toISOString());
    
    // Check which of these old locks have failed payments
    const failedPaymentLocks = [];
    if (oldLocks && !oldLocksError && oldLocks.length > 0) {
      // Batch query: collect all order IDs and query once
      const orderIds = oldLocks
        .map(lock => lock.order_id)
        .filter(Boolean); // Remove null/undefined
      
      if (orderIds.length > 0) {
        // Single batched query for all payments
        const { data: payments, error: paymentsError } = await supabaseAdmin
          .from('payments')
          .select('razorpay_order_id, status')
          .in('razorpay_order_id', orderIds);
        
        if (paymentsError) {
          console.error('❌ Error fetching payments for old locks:', paymentsError);
        } else {
          // Build map from razorpay_order_id to payment status
          const paymentMap = new Map();
          (payments || []).forEach(payment => {
            paymentMap.set(payment.razorpay_order_id, payment);
          });
          
          // Iterate oldLocks and check payment status from map
          for (const lock of oldLocks) {
            if (lock.order_id) {
              const payment = paymentMap.get(lock.order_id);
              // If payment is failed or doesn't exist, mark lock for release
              if (!payment || payment.status === 'failed') {
                failedPaymentLocks.push(lock);
              }
            }
          }
        }
      }
    }

    // Also check for pending payments with expired locks (user cancelled/exited payment)
    const pendingPaymentLocks = [];
    if (expiredLocks && expiredLocks.length > 0) {
      // Batch query: collect all order IDs and query once
      const orderIds = expiredLocks
        .map(lock => lock.order_id)
        .filter(Boolean); // Remove null/undefined
      
      if (orderIds.length > 0) {
        // Single batched query for all payments
        const { data: payments, error: paymentsError } = await supabaseAdmin
          .from('payments')
          .select('id, status, razorpay_order_id')
          .in('razorpay_order_id', orderIds);
        
        if (paymentsError) {
          console.error('❌ Error fetching payments for expired locks:', paymentsError);
        } else {
          // Build map from razorpay_order_id to payment
          const paymentMap = new Map();
          (payments || []).forEach(payment => {
            paymentMap.set(payment.razorpay_order_id, payment);
          });
          
          // Iterate expiredLocks and check payment status from map
          for (const lock of expiredLocks) {
            if (lock.order_id) {
              const payment = paymentMap.get(lock.order_id);
              // If payment is still pending, it means user cancelled/exited without completing
              if (payment && payment.status === 'pending') {
                pendingPaymentLocks.push(lock);
              }
            }
          }
        }
      }
    }

    // Before giving up on a "pending" payment, ask Razorpay: the client may have paid and
    // lost the connection before the browser could tell us. Paid → the booking is created
    // now; still settling at the bank → wait for the next run (up to an hour); Razorpay
    // unreachable → leave it for the next run rather than guess.
    const keepLockIds = new Set();
    for (const lock of pendingPaymentLocks) {
      try {
        const { state } = await recoverIfPaid(lock.order_id);
        const ageMs = Date.now() - new Date(lock.created_at).getTime();
        if (state === 'captured' || (state === 'authorized' && ageMs < 60 * 60 * 1000)) keepLockIds.add(lock.id);
      } catch (checkError) {
        console.warn('⚠️ Could not ask Razorpay about order', lock.order_id, '- trying again next run:', checkError.message);
        keepLockIds.add(lock.id);
      }
    }
    const notKept = (lock) => !keepLockIds.has(lock.id);

    // Combine all sets of locks to release
    const locksToRelease = [];
    const lockIds = new Set();

    if (expiredLocks) {
      expiredLocks.filter(notKept).forEach(lock => {
        if (!lockIds.has(lock.id)) {
          lockIds.add(lock.id);
          locksToRelease.push(lock);
        }
      });
    }

    if (failedPaymentLocks) {
      failedPaymentLocks.forEach(lock => {
        if (!lockIds.has(lock.id)) {
          lockIds.add(lock.id);
          locksToRelease.push(lock);
        }
      });
    }

    if (locksToRelease.length === 0) {
      return {
        success: true,
        released: 0,
        paymentsUpdated: 0
      };
    }

    // Update expired/failed slots to EXPIRED status
    const { error: updateError } = await supabaseAdmin
      .from('slot_locks')
      .update({
        status: 'EXPIRED',
        updated_at: now
      })
      .in('id', locksToRelease.map(lock => lock.id));

    if (updateError) {
      console.error('❌ Error releasing expired slots:', updateError);
      return {
        success: false,
        error: 'Failed to release expired slots'
      };
    }

    // Mark associated pending payments as 'failed' (user cancelled/exited)
    let paymentsUpdated = 0;
    if (pendingPaymentLocks.some(notKept)) {
      const orderIds = pendingPaymentLocks.filter(notKept).map(lock => lock.order_id).filter(Boolean);
      
      if (orderIds.length > 0) {
        const { error: paymentUpdateError, count } = await supabaseAdmin
          .from('payments')
          .update({
            status: 'failed',
            completed_at: now
          })
          .in('razorpay_order_id', orderIds)
          .eq('status', 'pending')
          .select('id', { count: 'exact', head: true });

        if (paymentUpdateError) {
          console.error('❌ Error updating pending payments to failed:', paymentUpdateError);
        } else {
          paymentsUpdated = count || 0;
          if (paymentsUpdated > 0) {
            console.log(`✅ Marked ${paymentsUpdated} abandoned pending payments as 'failed'`);
          }
        }
      }
    }

    console.log(`✅ Released ${locksToRelease.length} expired/failed slot locks`);
    return {
      success: true,
      released: locksToRelease.length,
      paymentsUpdated: paymentsUpdated
    };
  } catch (error) {
    console.error('❌ Exception in releaseExpiredSlots:', error);
    return {
      success: false,
      error: error.message || 'Failed to release expired slots'
    };
  }
};

/**
 * Cleanup old pending payments that have no active slot locks
 * This handles cases where payments were abandoned but slot locks were already cleaned up
 * 
 * @returns {Promise<Object>} { success: boolean, updated: number, error?: string }
 */
const cleanupAbandonedPendingPayments = async () => {
  try {
    // Find pending payments older than 10 minutes (slot lock expiry is 5 minutes, so 10 is safe)
    const tenMinutesAgo = new Date();
    tenMinutesAgo.setMinutes(tenMinutesAgo.getMinutes() - 10);
    
    const { data: oldPendingPayments, error: findError } = await supabaseAdmin
      .from('payments')
      .select('id, razorpay_order_id, created_at')
      .eq('status', 'pending')
      .lt('created_at', tenMinutesAgo.toISOString())
      .limit(100); // Limit to avoid too many queries

    if (findError) {
      console.error('❌ Error finding old pending payments:', findError);
      return {
        success: false,
        error: 'Failed to find old pending payments'
      };
    }

    if (!oldPendingPayments || oldPendingPayments.length === 0) {
      return {
        success: true,
        updated: 0
      };
    }

    // Batch lookup: collect order IDs and fetch matching slot_locks in one query
    const orderIds = oldPendingPayments.map(p => p.razorpay_order_id).filter(Boolean);
    const abandonedPayments = [];
    if (orderIds.length > 0) {
      const { data: matchingLocks } = await supabaseAdmin
        .from('slot_locks')
        .select('order_id')
        .in('order_id', orderIds)
        .in('status', ['SLOT_HELD', 'PAYMENT_PENDING']);
      const lockedOrderIds = new Set((matchingLocks || []).map(l => l.order_id));
      for (const orderId of orderIds) {
        if (lockedOrderIds.has(orderId)) continue;
        // Only call it abandoned once Razorpay confirms no money came in (see releaseExpiredSlots).
        try {
          const { state } = await recoverIfPaid(orderId);
          if (state === 'unpaid') abandonedPayments.push(orderId);
        } catch (checkError) {
          console.warn('⚠️ Could not ask Razorpay about order', orderId, '- trying again next run:', checkError.message);
        }
      }
    }

    if (abandonedPayments.length === 0) {
      return {
        success: true,
        updated: 0
      };
    }

    // Mark abandoned payments as failed
    const now = new Date().toISOString();
    const { error: updateError, count } = await supabaseAdmin
      .from('payments')
      .update({
        status: 'failed',
        completed_at: now
      })
      .in('razorpay_order_id', abandonedPayments)
      .eq('status', 'pending')
      .select('id', { count: 'exact', head: true });

    if (updateError) {
      console.error('❌ Error updating abandoned payments:', updateError);
      return {
        success: false,
        error: 'Failed to update abandoned payments'
      };
    }

    const updated = count || 0;
    if (updated > 0) {
      console.log(`✅ Marked ${updated} abandoned pending payments as 'failed'`);
    }

    return {
      success: true,
      updated: updated
    };
  } catch (error) {
    console.error('❌ Exception in cleanupAbandonedPendingPayments:', error);
    return {
      success: false,
      error: error.message || 'Failed to cleanup abandoned payments'
    };
  }
};

module.exports = {
  holdSlot,
  holdForReview,
  dropReviewHold,
  updateSlotLockStatus,
  getSlotLockByOrderId,
  releaseSlotLock,
  releaseExpiredSlots,
  cleanupAbandonedPendingPayments,
  extendSlotLock,
  checkPaymentOrderMatchesLock,
  SLOT_HOLD_DURATION_MINUTES
};

