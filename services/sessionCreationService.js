/**
 * Session Creation Service
 * 
 * Provides idempotent session creation from slot locks.
 * This service is called by the Razorpay webhook after payment verification.
 * 
 * Key features:
 * - Fully idempotent (can be called multiple times safely)
 * - Prevents double booking with database constraints
 * - Handles race conditions gracefully
 */

const { supabaseAdmin } = require('../config/supabase');
const { recordSlotBooking } = require('../utils/slotEvents');
const { assertClientPackageHasAvailableSlot, ensureClientPackageRecord, deriveSessionCount } = require('./packageService');
const { updateSlotLockStatus } = require('./slotLockService');
const { paidSessionFields, readPaymentWith0049 } = require('../utils/paidSessionFields');
const { asOrdered, orderedPlan } = require('../utils/orderedPlan');
const { sessionPriceOf } = require('../utils/tax');
const meetLinkService = require('../utils/meetLinkService');
const { bookedMinutes } = require('../utils/sessionMeetDuration');
const { claimTime, minutesOf, PACKAGE_REFUNDED } = require('../utils/bookingGuard');
const { removeMovedEntries } = require('../utils/calendarEntry');
const { ACTIVE_SESSION_STATUSES } = require('../utils/sessionSlots');
const { istWallTime } = require('../utils/istDate');
const { eventIdOf } = require('../utils/calendarEventId');
const { withWork, openWork, endOf, isBegun, unsaved, LEASE_S } = require('./sessionWork');
const moveWork = require('./sessionMoveWork');

const { realLink } = moveWork;
const { stopAsked } = require('../utils/shutdown');
const emailService = require('../utils/emailService');
const emailDownTask = require('./emailDownTask');
const { tellNotDone, tellNotKnown } = require('./bookingEmailTask');
const logger = require('../utils/logger');
const userInteractionLogger = require('../utils/userInteractionLogger');
const {
  buildKoottSessionDescription,
  buildKoottSessionTitle,
  getClientDisplayName,
  getPsychologistDisplayName,
} = require('../utils/sessionTitleFormatter');

/**
 * The one place a session row is written (story 12.1, requirement 3; CH-06; AD-15). Every
 * live booking path calls it but the staff's four forms, whose sessions the database writes together
 * with their payment and purchase (services/staffBookings.js, 0071 book_by_staff); a test (__tests__/sessionInsertOnePlace.test.js) fails on any
 * other `.from('sessions').insert` / `.upsert` in controllers/, services/, utils/ or jobs/.
 * It writes through supabaseAdmin (no ORM, no raw SQL) and owns:
 *
 *   - the insert itself: `row` is written as the caller built it; nothing is added but paidBy's
 *     fields, so each path's columns and values are what they were (sessionInsertRows.test.js);
 *   - the paid-booking fields (story 3.14): with `paidBy` (the payments row of a paid booking),
 *     utils/paidSessionFields is written over the row: `price` is the payment's amount, or
 *     without the GST under GST_MODE=added, and `booking_for` when the client booked for
 *     someone else;
 *   - the guard (story 5.8): a live session is written only when the therapist has that time free
 *     at its booked length, decided together with the database (utils/bookingGuard.js). A taken
 *     time comes back like the unique index's own refusal (uniqueViolation, code 23505), with
 *     `conflicts`. `ignoreClientId`: the paying client's own holds do not stand in their way.
 *     `place` { group, total }: also only while that purchase has a session left (code
 *     NO_PLACE) and its payment did not go back (code PACKAGE_REFUNDED). `record`: a session that already happened is noted without the guard;
 *   - `booked_by` (story 5.3): who booked it. The client, unless `bookedBy` says 'staff';
 *   - `work` (story 7.3): what follows the booking ({ kind, details }), saved with the session in one
 *     step, so that a stop loses none of it (services/sessionWork.js);
 *   - the retry without session_mode / session_place: a database before migration 0033 answers
 *     42703 for those columns, and the row is written again without them (only when the row has
 *     one of them), so a booking never fails over the answer to one screen;
 *   - the error shape: `{ data, error, uniqueViolation }`, data the row read back with `select`
 *     (or null), error Supabase's error (or null), uniqueViolation true for a unique / duplicate
 *     violation (code 23505, or "unique" / "duplicate" in the message or hint), so a caller tells
 *     a double booking from any other failure.
 *
 * Meet links, notifications, calendar invites, slot-lock and payment updates stay with the
 * caller, in the order they were. Never throws for a database error (it is returned).
 *
 * @param {Object} row                    the sessions columns to write
 * @param {Object} [options]
 * @param {Object} [options.paidBy]       payments row of a paid booking (amount, tax_mode, tax_amount, booking_for)
 * @param {string} [options.select='*']   columns to read back
 * @param {string} [options.ignoreClientId]  whose checkout holds do not count
 * @param {{group:string,total:number}} [options.place]  the purchase it takes a session of
 * @param {boolean} [options.record]      staff noting something that already happened
 * @param {string} [options.bookedBy='website']  'staff' when they booked it (Book next)
 * @param {{kind:string}} [options.work]  what follows the booking
 * @param {string} [options.source]       which path is writing (for the log line only)
 * @returns {Promise<{ data: Object|null, error: Object|null, uniqueViolation: boolean }>}
 */
async function insertSessionRow(row, { paidBy = null, select = '*', source = 'session insert', ignoreClientId = null, place = null, record = false, bookedBy = 'website', work = null } = {}) {
  const past = () => istWallTime(row.scheduled_date, row.scheduled_time) < new Date();
  const guarded = row.psychologist_id && row.scheduled_date && row.scheduled_time
    && ACTIVE_SESSION_STATUSES.includes(row.status) && !(record && past());
  const write = async (values) => {
    if (!guarded) return supabaseAdmin.from('sessions').insert([values]).select(select).single();
    try {
      const claim = await claimTime({
        psychologistId: values.psychologist_id,
        date: values.scheduled_date,
        time: values.scheduled_time,
        minutes: await minutesOf(values),
        ignore: (b) => Boolean(ignoreClientId) && b.source === 'checkout_hold' && b.clientId === ignoreClientId,
        write: { table: 'sessions', row: values, ...(place || {}) },
        work,
      });
      if (claim.ok) return { data: claim.row, error: null };
      return {
        data: null,
        error: claim.reason === 'no_place'
          ? { code: 'NO_PLACE', message: 'This package has no remaining sessions.' }
          : claim.reason === 'purchase_refunded'
            ? { code: 'PACKAGE_REFUNDED', message: PACKAGE_REFUNDED }
          : claim.reason === 'package_changed'
            ? { code: 'PACKAGE_CHANGED', message: 'This package was changed just now. Please try again.' }
          : claim.reason === 'payment_used'
            ? { code: 'PAYMENT_USED', message: 'This payment already has its session.' }
          : claim.reason === 'payment_refunding'
            ? { code: 'PAYMENT_REFUNDING', message: 'This payment is being refunded, so no session is booked with it.' }
          : { code: '23505', message: 'This time slot was just booked by another user. Please select another time.', conflicts: claim.conflicts || [] },
      };
    } catch (error) {
      return { data: null, error };
    }
  };

  const values = { booked_by: bookedBy, ...row, ...(paidBy ? paidSessionFields(paidBy) : {}) };
  let { data, error } = await write(values);

  /* 0033 adds session_mode and session_place. Until it is run those columns are not there,
     and a booking must never fail over the answer to one screen, so the row goes in without
     them. */
  if (error?.code === '42703' && (values.session_mode || values.session_place)) {
    console.warn(`⚠️ sessions.session_mode/session_place missing — run migration 0033; ${source} without them`);
    delete values.session_mode;
    delete values.session_place;
    ({ data, error } = await write(values));
  }

  // The same for booked_by, which 0071 adds.
  if (['42703', 'PGRST204'].includes(error?.code) && /booked_by/.test(error.message || '')) {
    console.warn(`⚠️ sessions.booked_by missing — run migration 0071; ${source} without it`);
    delete values.booked_by;
    ({ data, error } = await write(values));
  }

  const text = `${error?.message || ''} ${error?.hint || ''}`.toLowerCase();
  const uniqueViolation = Boolean(error) && (error.code === '23505' || text.includes('unique') || text.includes('duplicate'));
  return { data: error ? null : (data || null), error: error || null, uniqueViolation };
}

/** The package a payment bought, or null for a single session. */
const purchasedPackage = (payment) => (payment.package_id && !['null', 'undefined', 'individual'].includes(payment.package_id) ? payment.package_id : null);

/**
 * The type of a session whose payment names none. Never empty: the lists leave out a session without
 * a type. A plan of one session is no package: the therapist's share of it is a single session's.
 */
async function typeOfPaidSession(packageId, payment = null) {
  if (!packageId && !orderedPlan(payment)) return 'Individual Session';
  const { data: now, error } = packageId ? await supabaseAdmin.from('packages').select('package_type, session_count').eq('id', packageId).maybeSingle() : {};
  if (error) throw error;
  const data = asOrdered(now, payment);
  if (/couple/i.test(data?.package_type || '')) return 'couple';
  return data && deriveSessionCount(data) <= 1 ? 'Individual Session' : 'Package Session';
}

/** The session a payment was used for, wherever it is now, or null. */
async function sessionOfPayment(paymentId) {
  const { data, error } = await supabaseAdmin.from('sessions').select('id, status, payment_id, scheduled_date, scheduled_time')
    .eq('payment_id', paymentId).order('created_at', { ascending: true }).limit(1);
  if (error) throw error;
  return (data || [])[0] || null;
}

/**
 * The purchase of a paid package, with this as its first session (its group id is the purchase id).
 * As it was ordered (utils/orderedPlan.js): staff may have changed the plan since, or it is gone.
 * Safe to run again. False when it could not be written: the payment then stays without its session,
 * which is how booking-recovery knows that it is not finished (story 5.8).
 */
async function recordPurchase({ clientId, psychologistId, packageId, sessionId }) {
  try {
    const { data: now, error } = packageId ? await supabaseAdmin.from('packages').select('*').eq('id', packageId).maybeSingle() : {};
    if (error) throw error;
    // At the price it was ordered at, before a coupon and GST: staff may have changed the plan's since (5.8).
    const { data: session, error: sessionError } = await supabaseAdmin.from('sessions').select('payment_id').eq('id', sessionId).maybeSingle();
    if (sessionError) throw sessionError;
    const { data: paid, error: paidError } = session?.payment_id ? await supabaseAdmin.from('payments').select('*').eq('id', session.payment_id).maybeSingle() : {};
    if (paidError) throw paidError;
    const pkgRow = asOrdered(now, paid);
    if (!pkgRow) throw new Error(`Package ${packageId} not found`);
    if (!(Number(pkgRow.session_count) > 1)) return true;
    const price = Number(paid?.original_amount) || Number(sessionPriceOf(paid)) || pkgRow.price;
    const { error: cpErr } = await ensureClientPackageRecord({ clientId, psychologistId, packageId: pkgRow.id, sessionId, packageData: { ...pkgRow, price }, consumedSessions: 1 });
    if (cpErr) throw cpErr;
    return true;
  } catch (e) {
    console.error('❌ Package purchase record not created, booking-recovery tries again:', e.message || e, 'sessionId:', sessionId);
    return false;
  }
}

/**
 * What follows the session row of a paid booking. Safe to run again. One after the other, the slot
 * lock last: until it says SESSION_CREATED, booking-recovery finishes what a program that stopped in
 * between left out (story 5.8). A purchase that could not be written stops it, so that the job does.
 */
async function finishPaidBooking({ slotLock, session, paymentRecord, packageId }) {
  // A paid package booking is a new purchase: record it. The browser's /payment/success call does the
  // same; this covers the webhook / recovery path when the browser never came back.
  if ((packageId || orderedPlan(paymentRecord)) && !(await recordPurchase({ clientId: slotLock.client_id, psychologistId: slotLock.psychologist_id, packageId, sessionId: session.id }))) return;

  const { error: paymentUpdateError } = await supabaseAdmin
    .from('payments')
    .update({ session_id: session.id })
    .eq('id', paymentRecord.id);

  if (paymentUpdateError) {
    console.error('❌ Error updating payment record with session_id:', paymentUpdateError.code || paymentUpdateError.message, 'paymentId:', paymentRecord.id, 'sessionId:', session.id);
    // Remediation: enqueue retry or set flag for manual reconciliation (if enqueueRetryJob exists, use it)
    try {
      const { enqueueRetryJob } = require('../jobs/recoveryJob');
      if (typeof enqueueRetryJob === 'function') {
        enqueueRetryJob('payment_session_update', { payment_id: paymentRecord.id, session_id: session.id }).catch(err =>
          console.error('Failed to enqueue payment session update retry:', err)
        );
      }
    } catch (_) {
      // No retry job available; log for manual review
    }
  } else {
    console.log('✅ Payment record updated with session_id:', session.id);
    await updateSlotLockStatus(slotLock.order_id, 'SESSION_CREATED');
  }
}

/**
 * Create session from slot lock (idempotent)
 * 
 * @param {Object} slotLock - Slot lock record
 * @param {{paidAt?: number, razorpayPaymentId?: string}} [options] - when the client paid, and the payment to ask Razorpay about when that is not known (utils/paidForStaff.js)
 * @returns {Promise<Object>} { success: boolean, session?: session, error?: string, alreadyExists?: boolean }
 *   code DOUBLE_BOOKING, with the `conflicts`: the time is taken, perhaps by a session of this client
 *   that is not this payment's; code LEAVE_TO_STAFF, with the `details`: staff decide
 */
const createSessionFromSlotLock = async (slotLock, { paidAt = null, razorpayPaymentId = null } = {}) => {
  try {
    console.log('📅 Creating session from slot lock:', {
      lockId: slotLock.id,
      orderId: slotLock.order_id?.substring(0, 10) + '...',
      status: slotLock.status
    });

    // Check if session already exists for this slot lock
    // We can check by looking for a session with matching details
    // (the payment lookup below runs at the same time)
    // With the 0049 columns (GST, booking_for), or without them on a database before 0049.
    const paymentLookup = readPaymentWith0049((columns) => supabaseAdmin
      .from('payments')
      .select(columns)
      .eq('razorpay_order_id', slotLock.order_id)
      .maybeSingle(), ['id', 'amount', 'package_id', 'session_type', 'razorpay_params', 'session_id', 'client_id', 'psychologist_id', 'razorpay_payment_id', 'created_at']);
    paymentLookup.catch(() => {}); // awaited below
    const { data: existingSession, error: checkError } = await supabaseAdmin
      .from('sessions')
      .select('id, status, payment_id')
      .eq('psychologist_id', slotLock.psychologist_id)
      .eq('client_id', slotLock.client_id)
      .eq('scheduled_date', slotLock.scheduled_date)
      .eq('scheduled_time', slotLock.scheduled_time)
      .eq('status', 'booked')
      .maybeSingle();

    if (checkError) {
      console.error('❌ Error checking existing session:', checkError);
      return {
        success: false,
        error: 'Failed to check existing session',
        code: 'DB_ERROR',
        isPermanent: false
      };
    }

    // Get payment record to get amount and other details
    const { data: paymentRecord, error: paymentError } = await paymentLookup;

    if (paymentError) {
      console.error('❌ Error fetching payment record:', paymentError);
      return {
        success: false,
        error: 'Failed to fetch payment record',
        code: 'DB_ERROR',
        isPermanent: false
      };
    }

    if (!paymentRecord) {
      console.error('❌ Payment record not found for order:', slotLock.order_id);
      return {
        success: false,
        error: 'Payment record not found',
        code: 'PAYMENT_NOT_FOUND',
        isPermanent: true
      };
    }

    // This payment's session, wherever it is now: moved or cancelled since, a retry must not
    // book the old time a second time (story 5.8).
    let paidSession;
    try {
      paidSession = await sessionOfPayment(paymentRecord.id);
    } catch (paidSessionError) {
      console.error('❌ Error checking the payment\'s session:', paidSessionError);
      return { success: false, error: 'Failed to check existing session', code: 'DB_ERROR', isPermanent: false };
    }
    const finishOwn = async (session) => {
      if (!paymentRecord.session_id) await finishPaidBooking({ slotLock, session, paymentRecord, packageId: purchasedPackage(paymentRecord) });
      else if (slotLock.status !== 'SESSION_CREATED') await updateSlotLockStatus(slotLock.order_id, 'SESSION_CREATED');
      return { success: true, session, alreadyExists: true };
    };
    if (paidSession) return await finishOwn(paidSession);
    // Any other session of this client at this time is a clash like somebody else's: the caller decides
    // whether this payment goes back or to staff.
    if (existingSession && existingSession.id !== paymentRecord.session_id) {
      return {
        success: false, error: 'The client already has another session at this time', conflict: true,
        conflicts: [{ source: 'session', id: existingSession.id }], code: 'DOUBLE_BOOKING', isPermanent: true
      };
    }
    if (existingSession) return await finishOwn(existingSession);

    const { reasonNotToBook } = require('../utils/paidForStaff');
    const forStaff = await reasonNotToBook(paymentRecord, {
      date: slotLock.scheduled_date, time: slotLock.scheduled_time, paidAt, razorpayPaymentId, held: true,
    });
    if (forStaff) return { success: false, error: 'Left to staff', details: forStaff, code: 'LEAVE_TO_STAFF', isPermanent: true };

    // Prepare session data
    const sessionData = {
      client_id: slotLock.client_id,
      psychologist_id: slotLock.psychologist_id,
      scheduled_date: slotLock.scheduled_date,
      scheduled_time: slotLock.scheduled_time,
      status: 'booked',
      // price and booking_for: insertSessionRow's paidBy below (story 3.14; utils/paidSessionFields).
      payment_id: paymentRecord.id,
      original_scheduled_date: slotLock.scheduled_date,
      // Bookings the client made themselves on the site. Admin-created rows carry
      // 'admin_manual'; labelling these explicitly lets the admin list separate the two
      // rather than inferring "website" from a NULL source.
      source: 'website',
      booking_created_at: new Date().toISOString()
    };

    // Add package_id if available (not individual session)
    if (paymentRecord.package_id && paymentRecord.package_id !== 'null' && paymentRecord.package_id !== 'undefined' && paymentRecord.package_id !== 'individual') {
      sessionData.package_id = paymentRecord.package_id;
    }

    sessionData.session_type = paymentRecord.session_type || await typeOfPaidSession(sessionData.package_id, paymentRecord);

    if (sessionData.package_id) {
      const { data: pkgForQuota, error: pkgQuotaErr } = await supabaseAdmin
        .from('packages')
        .select('*')
        .eq('id', sessionData.package_id)
        .single();

      if (pkgQuotaErr || !pkgForQuota) {
        console.error('❌ Package not found for quota check (slot lock):', pkgQuotaErr);
        await updateSlotLockStatus(slotLock.order_id, 'FAILED', {
          reason: 'PACKAGE_NOT_FOUND_FOR_QUOTA',
          detail: pkgQuotaErr?.message
        });
        return {
          success: false,
          error: 'Invalid package for this booking',
          code: 'PACKAGE_NOT_FOUND_FOR_QUOTA',
          isPermanent: true
        };
      }

      const quotaCheck = await assertClientPackageHasAvailableSlot(
        supabaseAdmin,
        slotLock.client_id,
        pkgForQuota,
        { purchasePaymentId: paymentRecord.id, payment: paymentRecord } // this booking was just paid for
      );
      if (!quotaCheck.ok) {
        console.error('❌ Package quota exceeded (slot lock):', quotaCheck);
        await updateSlotLockStatus(slotLock.order_id, 'FAILED', {
          reason: 'PACKAGE_QUOTA_EXCEEDED',
          detail: quotaCheck.message
        });
        return {
          success: false,
          error: quotaCheck.message,
          code: 'PACKAGE_QUOTA_EXCEEDED',
          isPermanent: true
        };
      }
    }

    // Try to create session
    const { data: session, error: sessionError } = await insertSessionRow(sessionData, {
      paidBy: paymentRecord,
      source: 'createSessionFromSlotLock',
      ignoreClientId: slotLock.client_id,
      work: { kind: 'booked' },
    });

    if (!sessionError && session) {
      // A booking does not change the availability array — a taken slot is
      // filtered out when availability is read — so it is recorded here rather
      // than by diffing slots.
      Promise.resolve(recordSlotBooking({
        psychologistId: slotLock.psychologist_id,
        date: slotLock.scheduled_date,
        time: slotLock.scheduled_time,
        event: 'booked',
        actor: 'client',
        actorId: session.client_id || null,
        source: 'sessionCreationService.createSessionFromSlotLock',
      })).catch((e) => console.warn('⚠️ slot history not recorded:', e?.message || e)); // history only
    }

    if (sessionError) {
      if (sessionError.code === 'PAYMENT_REFUNDING') {
        return { success: false, error: sessionError.message, code: 'PAYMENT_REFUNDING', isPermanent: true };
      }
      // Another request booked with this payment a moment ago, at this time or at another one: that is
      // its session, and nothing goes back.
      const own = await sessionOfPayment(paymentRecord.id);
      if (own) return await finishOwn(own);
      // Check if it's a unique constraint violation (double booking)
      if (sessionError.code === '23505' || sessionError.message?.includes('unique') || sessionError.message?.includes('duplicate')) {
        console.log('⚠️ Double booking detected - the time was just booked');

        const { data: conflictingSession, error: conflictError } = await supabaseAdmin
          .from('sessions')
          .select('id')
          .eq('psychologist_id', slotLock.psychologist_id)
          .eq('scheduled_date', slotLock.scheduled_date)
          .eq('scheduled_time', slotLock.scheduled_time)
          .eq('status', 'booked')
          .maybeSingle();

        if (conflictError) {
          console.error('❌ Error checking for conflicting session:', conflictError);
          await updateSlotLockStatus(slotLock.order_id, 'FAILED', {
            reason: 'DB_ERROR',
            detail: conflictError.message
          });
          return {
            success: false,
            error: 'Database error while checking for conflicts',
            code: 'DB_ERROR',
            isPermanent: false
          };
        }

        if (conflictingSession) {
          console.error('❌ Real double booking');
          await updateSlotLockStatus(slotLock.order_id, 'FAILED', {
            reason: 'Double booking - slot taken by another booking'
          });
          return {
            success: false,
            error: 'This time slot was just booked by another user',
            conflict: true,
            conflicts: sessionError.conflicts || [{ source: 'session', id: conflictingSession.id }],
            code: 'DOUBLE_BOOKING',
            isPermanent: true
          };
        }
        // Not the same start, but another booking runs into this time
        if (sessionError.conflicts?.length) {
          await updateSlotLockStatus(slotLock.order_id, 'FAILED', { reason: 'Double booking - slot taken by another user' });
          return {
            success: false, error: 'This time slot was just booked by another user', conflict: true,
            conflicts: sessionError.conflicts, code: 'DOUBLE_BOOKING', isPermanent: true
          };
        }
      }

      // Check for validation errors (permanent failures)
      const isValidationError = sessionError.code === '23514' || // Check constraint violation
        sessionError.message?.toLowerCase().includes('check constraint') ||
        sessionError.message?.toLowerCase().includes('violates check');

      console.error('❌ Error creating session:', sessionError);
      return {
        success: false,
        error: 'Failed to create session',
        details: sessionError.message,
        code: isValidationError ? 'VALIDATION_ERROR' : 'SESSION_CREATION_ERROR',
        isPermanent: isValidationError
      };
    }

    console.log('✅ Session created successfully:', {
      sessionId: session.id,
      clientId: session.client_id,
      psychologistId: session.psychologist_id
    });

    await finishPaidBooking({ slotLock, session, paymentRecord, packageId: sessionData.package_id });

    // Their booking-flow lead (if any) is now a booking
    require('../utils/bookingAccounts').markLeadBooked(slotLock.client_id).catch(() => {});

    // Log booking (not awaited: the client is waiting for the confirmation)
    Promise.resolve(userInteractionLogger.logBooking({
      userId: slotLock.client_id,
      userRole: 'client',
      psychologistId: slotLock.psychologist_id,
      packageId: paymentRecord.package_id,
      scheduledDate: slotLock.scheduled_date,
      scheduledTime: slotLock.scheduled_time,
      sessionId: session.id,
      paymentId: paymentRecord.id,
      status: 'success'
    })).catch(() => {});

    // Enqueue Meet link creation to job queue (async, non-blocking)
    enqueueMeetLinkCreation({
      slotLock,
      session,
      paymentRecord
    }).catch(err => {
      console.error('❌ Error enqueueing Meet link creation:', err);
      // Don't fail session creation if queue fails
    });

    return {
      success: true,
      session,
      alreadyExists: false
    };
  } catch (error) {
    console.error('❌ Exception in createSessionFromSlotLock:', error);
    // Determine if error is permanent based on error type
    const isPermanent = error.name === 'ValidationError' || 
      error.message?.toLowerCase().includes('validation') ||
      error.message?.toLowerCase().includes('invalid');
    
    return {
      success: false,
      error: error.message || 'Failed to create session',
      code: isPermanent ? 'VALIDATION_ERROR' : 'UNKNOWN_ERROR',
      isPermanent: isPermanent
    };
  }
};

/**
 * After-booking work (Meet link + calendar event, receipt, emails, WhatsApp), off the
 * request so the client sees "booked" at once.
 *
 * - Up to CONCURRENCY bookings at a time (one slow Google call doesn't hold the rest).
 * - Bookings with a payment, the next session of a package, and a client's move
 *   (services/sessionMoveWork.js) all come here.
 * - The work is a line in session_work, written with the session. One program at a time has it
 *   (services/sessionWork.js): this queue, the worker's sweeper or a one-off run.
 * - Nothing is made twice by a retry: the calendar event has an id of its own, each email is noted
 *   before it leaves, and each WhatsApp message has its line in 7.1's record.
 * - The line stays open until all is done, or the session's time has come. The sweeper
 *   (sweepUnfinishedBookings) goes on with what a stop or a fault left open.
 */
const CONCURRENCY = 3;
class MeetLinkCreationQueue {
  constructor() {
    this.queue = [];
    this.running = 0;
    this.inFlight = new Set(); // session ids queued or running on this server
    this.again = new Map(); // session id -> the job that came meanwhile
    this.wake = new Map(); // session id -> starts the next try of its job now
    this.maxRetries = 3;
    this.retryDelay = 5000; // 5 seconds
  }

  /**
   * Add job to queue
   * @param {Object} jobData - { session, work, slotLock, paymentRecord }; `once`: a try that fails is
   *   not repeated here. `work`: what the caller saved with the session. One that comes while an earlier
   *   job is at the same session runs right after it, and that one does not wait for its next try.
   */
  async enqueue(jobData) {
    const id = jobData?.session?.id;
    if (id && this.inFlight.has(id)) { // already queued here
      if (jobData.work) {
        this.again.set(id, jobData);
        this.wake.get(id)?.();
      }
      return undefined;
    }
    if (id) this.inFlight.add(id);
    return new Promise((resolve, reject) => {
      this.queue.push({
        ...jobData,
        resolve,
        reject,
        retries: 0
      });
      this.processQueue();
    });
  }

  /** Start jobs until CONCURRENCY are running. */
  processQueue() {
    while (this.running < CONCURRENCY && this.queue.length > 0) {
      const job = this.queue.shift();
      this.running += 1;
      this.runJob(job).finally(() => {
        this.running -= 1;
        this.processQueue();
      });
    }
  }

  release(id) {
    this.inFlight.delete(id);
    const next = this.again.get(id);
    this.again.delete(id);
    if (next) this.enqueue(next).catch(() => {});
  }

  async runJob(job) {
    try {
      const outcome = await this.processJob(job);
      this.release(job.session?.id);
      job.resolve(outcome);
    } catch (error) {
      if (error?.code === 'WORK_LOST') {
        this.release(job.session?.id);
        job.resolve('busy');
      } else if (job.retries < this.maxRetries && !job.once && !stopAsked()) {
        job.retries++;
        console.log(`⚠️ After-booking work failed for session ${job.session?.id}, retrying (${job.retries}/${this.maxRetries}):`, error?.message || error);
        const id = job.session?.id;
        const go = () => { clearTimeout(timer); if (id) this.wake.delete(id); this.queue.push(job); this.processQueue(); };
        const timer = setTimeout(go, this.retryDelay * job.retries);
        go.timer = timer;
        if (id) this.wake.set(id, go);
      } else {
        // The emails wait for the link: this program sends them itself when that time is over, should
        // no sweeper run. After a stop the sweeper does.
        if (error?.holdUntil && !job.once && !stopAsked()) {
          setTimeout(() => this.enqueue({ slotLock: job.slotLock, session: job.session, paymentRecord: job.paymentRecord, work: job.work, unsaved: job.unsaved })
            .catch(() => {}), Math.max(error.holdUntil - Date.now(), 0) + 1000).unref?.();
        }
        // Left for the sweeper (its line in session_work is still open).
        console.error('❌ After-booking work failed; the sweeper will try again:', job.session?.id, error?.message || error);
        this.release(job.session?.id);
        job.reject(error);
      }
    }
  }

  /**
   * Process a single job
   * @param {Object} job - Job to process
   * @returns {Promise<string>} 'done', 'finished' (by somebody else) or 'busy' (somebody else has it)
   */
  async processJob(job) {
    const out = await withWork(job.session.id, (holds) => this.doAll(job, holds));
    if (out.done) return 'done';
    if (out.reason !== 'none') return out.reason;
    // Booked on a database without the migration (0076; 0085 for the next session of a package without a plan).
    job.unsaved ||= unsaved(job.work);
    await this.doAll(job, [job.unsaved]);
    return 'done';
  }

  /**
   * All open work of one session. The calendar entry of a move comes first, so that a booking's messages
   * carry the link at the new time; the messages of the move come last. One that fails leaves the others
   * their turn; what waits for a Meet link waits together.
   */
  async doAll(job, holds) {
    const moves = holds.filter((h) => h.line.kind === 'moved');
    const { id } = job.session;
    let failed = null;
    const each = async (work) => {
      try { await work(); return true; } catch (error) {
        if (error?.code === 'WORK_LOST') throw error;
        failed ||= error;
        return false;
      }
    };
    // Failed without a word from Google: nobody hears of the new time before the next try
    const stuck = new Set();
    for (const move of moves) if (!(await each(() => moveWork.makeEntry(move, id, holdMail)))) stuck.add(move);
    const seen = new Set();
    for (const move of moves) await each(() => moveWork.dropOld(move, id, seen, moves));
    const waits = moves.find((move) => move.waits)?.waits;
    if (waits) throw waits;
    for (const booking of holds.filter((h) => h.line.kind !== 'moved')) await each(() => this.doWork(job, booking));
    for (const move of moves) if (!stuck.has(move)) await each(() => moveWork.tell(move, id, moves));
    if (failed) throw failed;
  }

  /** The payment of a 'booked' line. Its own booking may have stopped before it was written on it. */
  async paymentFor(job, hold) {
    if (!job.paymentRecord && job.session.payment_id) {
      const { data, error } = await supabaseAdmin
        .from('payments').select('id, amount, package_id, transaction_id, razorpay_params, session_id, status').eq('id', job.session.payment_id).maybeSingle();
      if (error) throw error;
      if (data && !data.session_id) await linkPayment(job.session, data, hold.line.details);
      job.paymentRecord = data;
    }
    if (!job.paymentRecord) throw new Error('The payment of this booking is missing');
    return job.paymentRecord;
  }

  async doWork(job, hold) {
    const { session } = job;
    const isNext = hold.line.kind === 'next'; // of a package: paid long ago
    const details = hold.line.details || {};
    const nextPrice = details.by === 'staff' ? 0 : null;
    const paymentRecord = isNext ? {} : await this.paymentFor(job, hold);

    // What is already done for this booking (a retry or the sweeper may be here again), and when and
    // with whom it is now.
    const { data: state, error: stateError } = await supabaseAdmin
      .from('sessions')
      .select('status, client_id, psychologist_id, scheduled_date, scheduled_time, session_type, package_id, package_group_id, package_session_number, duration_minutes, google_meet_link, google_calendar_event_id, email_sent_at, email_error, whatsapp_sent_at, whatsapp_error, notified_at')
      .eq('id', session.id)
      .maybeSingle();
    if (stateError) throw stateError;
    if (!state) return hold.end('gone');
    if (state.notified_at) return hold.end('done'); // finished earlier
    if (OVER.includes(String(state.status || '').toLowerCase())) {
      await markSession(session.id, { notified_at: new Date().toISOString() });
      // An entry that was made and not saved: the cancellation knew nothing of it
      if (hold.line.tries > 1 && state.scheduled_date) await removeMovedEntries({ ...state, id: session.id }, [eventIdOf({ ...state, id: session.id })]);
      return hold.end('cancelled');
    }
    if (isNext) await countInPurchase(session.id, state, details);
    state.google_meet_link = realLink(state.google_meet_link);
    const { client_id, psychologist_id, scheduled_date, scheduled_time } = state;
    const slotLock = { ...job.slotLock, client_id, psychologist_id, scheduled_date, scheduled_time };
    const start = istWallTime(scheduled_date, scheduled_time);

    // Which copies of the booking email are still to go. What the database says counts; the job's own
    // memory only for a copy this job itself began, when the note of how that ended was not written.
    const step = (who) => `email:${who}`;
    const noted = Object.fromEntries(COPIES.map((who) => [who, hold.line.steps[step(who)]]).filter(([, how]) => how));
    const own = COPIES.filter((who) => job.copies?.[who] && (!noted[who] || noted[who] === job.began?.[who]));
    const stopped = COPIES.filter((who) => isBegun(noted[who]) && !own.includes(who));
    if (stopped.length) {
      // A program stopped while these were going out. Staff first: noted, nobody would ask again.
      await tellNotKnown(session.id, stopped);
      for (const who of stopped) { await hold.note(step(who), NOT_KNOWN); noted[who] = NOT_KNOWN; }
    }
    const copies = { ...copiesOf(state), ...noted };
    for (const who of own) {
      copies[who] = job.copies[who];
      if (isBegun(noted[who]) && copies[who] !== TO_SEND) await hold.note(step(who), copies[who]);
    }
    const owed = COPIES.filter((who) => copies[who] === TO_SEND);
    // Noted in the work, and stopped before the session said so.
    if (Object.keys(noted).length && !(await markSession(session.id, marksOf(copies, state)))) throw new Error('The session could not be marked');
    if (start <= new Date()) {
      logger.warn({ event: 'booking-work.past', session: session.id }, 'The session has begun before its link and messages were done');
      const missing = missingAtStart(copies, state);
      if (missing.length) await tellNotDone(session.id, missing);
      return hold.end('past');
    }

    // Client and psychologist details for Meet link, emails, and WhatsApp (together)
    const [{ data: clientDetails, error: clientError }, { data: psychologistDetails, error: psychologistError }] = await Promise.all([
      supabaseAdmin
        .from('clients')
        .select('id, first_name, last_name, child_name, phone_number, emergency_contact, user:users(email)')
        .eq('id', slotLock.client_id)
        .single(),
      supabaseAdmin
        .from('psychologists')
        .select('id, first_name, last_name, email, phone, google_calendar_credentials')
        .eq('id', slotLock.psychologist_id)
        .single(),
    ]);

    if (clientError) {
      console.error('❌ Error fetching client details:', clientError);
      console.error('   Slot lock ID:', slotLock.id, 'Client ID:', slotLock.client_id);
      throw new Error(`Failed to fetch client details: ${clientError.message}`);
    }

    if (psychologistError) {
      console.error('❌ Error fetching psychologist details:', psychologistError);
      console.error('   Slot lock ID:', slotLock.id, 'Psychologist ID:', slotLock.psychologist_id);
      throw new Error(`Failed to fetch psychologist details: ${psychologistError.message}`);
    }

    if (!clientDetails || !psychologistDetails) {
      console.error('❌ Could not fetch client or psychologist details');
      console.error('   Client details:', clientDetails ? 'found' : 'missing');
      console.error('   Psychologist details:', psychologistDetails ? 'found' : 'missing');
      throw new Error('Client or psychologist details not found');
    }

    // Fetch package details if this is a package session
    let packageInfo = details.package || null;
    let meetDurationMinutes = isNext ? await minutesOf(state) : bookedMinutes({ sessionType: session.session_type, durationMinutes: session.duration_minutes });
    const paidPlan = purchasedPackage(paymentRecord);
    if (paidPlan || orderedPlan(paymentRecord)) {
      try {
        const { data: planNow, error: packageError } = paidPlan ? await supabaseAdmin
          .from('packages')
          .select('id, package_type, session_count')
          .eq('id', paidPlan)
          .maybeSingle() : {};
        const packageData = asOrdered(planNow, paymentRecord); // what was bought, not what the plan has become
        
        if (!packageError && packageData) {
          meetDurationMinutes = bookedMinutes({ packageType: packageData.package_type, sessionType: session.session_type, durationMinutes: session.duration_minutes });
          // Calculate package progress: count completed sessions for this package
          // This purchase only (group id = purchase id); every purchase of the plan otherwise.
          const { data: grp } = await supabaseAdmin.from('sessions').select('package_group_id').eq('id', session.id).maybeSingle();
          let progressQuery = supabaseAdmin.from('sessions').select('id, status');
          progressQuery = grp?.package_group_id
            ? progressQuery.eq('package_group_id', grp.package_group_id)
            : paidPlan ? progressQuery.eq('package_id', paidPlan).eq('client_id', slotLock.client_id) : progressQuery.eq('id', session.id);
          const { data: packageSessions, error: sessionsError } = await progressQuery;
          
          if (!sessionsError && packageSessions) {
            const totalSessions = packageData.session_count || 0;
            const completedSessions = packageSessions.filter(s => s.status === 'completed').length;
            const remainingSessions = Math.max(totalSessions - completedSessions, 0);
            
            packageInfo = {
              totalSessions: totalSessions,
              completedSessions: completedSessions,
              remainingSessions: remainingSessions,
              packageType: packageData.package_type || 'Package'
            };
            
            console.log('📦 Package info:', packageInfo);
          }
        }
      } catch (packageErr) {
        console.warn('⚠️ Error fetching package details:', packageErr);
      }
    }

    const { addMinutesToTime } = require('../utils/helpers');
    const endTime = addMinutesToTime(slotLock.scheduled_time, meetDurationMinutes);

    // Meet + calendar event on every booking (therapist's Google, else the company account).
    const DISABLE_AUTO_GOOGLE_MEET_ON_BOOKING = false;
    let meetLink = state.google_meet_link || null;
    let meetEventId = state.google_calendar_event_id || null;
    let linkMayCome = false; // no link yet, but a later try may well give one

    // Create Google Meet link
    // Handle client name: prefer child_name, but skip if it's "Pending" or empty
    const clientName = getClientDisplayName(clientDetails, 'Client');
    const psychologistName = getPsychologistDisplayName(psychologistDetails);

    // Normalize client email: Supabase can return user relation as object or array
    const clientEmail = Array.isArray(clientDetails.user)
      ? clientDetails.user?.[0]?.email
      : clientDetails.user?.email;

    const meetSessionData = {
      summary: buildKoottSessionTitle({ clientName, psychologistName }),
      description: buildKoottSessionDescription({
        clientName,
        psychologistName,
        clientPhone: clientDetails.phone_number,
        // A booking of the client's: the one they gave
        emergencyContact: session.emergency_contact || (details.by === 'staff' ? null : clientDetails.emergency_contact),
      }),
      startDate: slotLock.scheduled_date,
      startTime: slotLock.scheduled_time,
      endTime: endTime,
      clientEmail: clientEmail || null,
      psychologistEmail: psychologistDetails.email || null,
      eventId: eventIdOf({ ...slotLock, id: session.id })
    };

    // Get psychologist OAuth tokens if available
    let userAuth = null;
    let credentials = psychologistDetails.google_calendar_credentials;
    if (typeof credentials === 'string') {
      try { credentials = JSON.parse(credentials); } catch (_) { credentials = null; }
    }
    if (credentials?.access_token) {
      userAuth = {
        access_token: credentials.access_token,
        refresh_token: credentials.refresh_token,
        expiry_date: credentials.expiry_date
      };
    }

    if (DISABLE_AUTO_GOOGLE_MEET_ON_BOOKING) {
      console.log('ℹ️ Google Meet auto-scheduling is temporarily disabled (sessionCreationService).');
    } else if (meetLink) {
      // Made on an earlier attempt: never a second calendar event.
    } else {
      await hold.check();
      const meetResult = await meetLinkService.generateSessionMeetLink(meetSessionData, userAuth);
      linkMayCome = !meetResult.meetLink && Boolean(meetResult.unclear || (meetResult.success && meetResult.eventId));

      if (meetResult.success && meetResult.meetLink) {
        meetLink = meetResult.meetLink;
        meetEventId = meetResult.eventId || null;
        const { data: saved, error: updateError } = await supabaseAdmin
          .from('sessions')
          .update({ 
            google_meet_link: meetResult.meetLink,
            google_meet_join_url: meetResult.meetLink,
            google_meet_start_url: meetResult.meetLink,
            google_calendar_event_id: meetResult.eventId || null,
            ...(isNext && meetResult.eventLink ? { google_calendar_link: meetResult.eventLink } : {})
          })
          .eq('id', session.id)
          .eq('psychologist_id', psychologist_id).eq('scheduled_date', scheduled_date).eq('scheduled_time', scheduled_time)
          .not('status', 'in', `(${OVER.join(',')})`)
          .select('id');
        
        if (!updateError && !saved?.length) {
          // Moved or cancelled while Google made it: this event is not the session's.
          if (meetResult.eventId) await meetLinkService.deleteCalendarEvent(meetResult.eventId, userAuth);
          throw new Error('The session was changed while its Meet link was made');
        }
        if (updateError) {
          console.error('❌ Error updating session with meet link:', updateError.code || updateError.message);
          throw new Error(`Failed to update session with meet link: ${updateError.message}`);
        } else {
          // Log which method was used to create the Meet link
          const method = meetResult.method || 'unknown';
          const isRealLink = method !== 'fallback' && meetResult.meetLink && !meetResult.meetLink.includes('meet.google.com/new');
          const methodDescription = {
            'oauth': '✅ Real Meet link created via OAuth (psychologist calendar)',
            'oauth_calendar': '✅ Real Meet link created via OAuth (psychologist calendar)',
            'calendar_service_account': '✅ Real Meet link created via Service Account (shared calendar)',
            'service_account_limitation': '⚠️ Service account limitation - Meet link may require manual creation',
            'calendar_error': '❌ Calendar API error - using fallback',
            'fallback': '⚠️ Fallback Meet link (manual creation may be required)',
            'unknown': '❓ Meet link created (method unknown)'
          };
          
          console.log('✅ Meet link created and saved to session:', {
            meetLink: meetResult.meetLink,
            method: method,
            isRealLink: isRealLink,
            description: methodDescription[method] || methodDescription['unknown'],
            eventId: meetResult.eventId || null,
            eventLink: meetResult.eventLink || null,
            hasOAuth: !!userAuth,
            hasPsychologistCredentials: !!psychologistDetails.google_calendar_credentials,
            error: meetResult.error || null
          });
        }
      } else {
        console.warn('⚠️ Meet link creation failed or returned fallback:', {
          error: meetResult.error,
          method: meetResult.method,
          meetLink: meetResult.meetLink
        });
        // Don't throw - fallback link is acceptable
      }
    }

    // The emails wait for the link (holdMail). WhatsApp, which carries it, goes on waiting after that.
    const waits = holdMail(hold, state, linkMayCome);
    if (waits) {
      await markSession(session.id, { whatsapp_error: WAITING, ...(owed.length ? { email_error: marksOf(copies, state).email_error } : {}) });
      throw waits;
    }

    // Generate receipt before sending emails (only needed for the emails)
    let receiptResult = null;
    if (owed.length && !isNext) try {
      const { generateAndStoreReceipt } = require('./receiptService');
      
      // Fetch full payment record with transaction_id and package_id
      const { data: fullPaymentRecord } = await supabaseAdmin
        .from('payments')
        .select('id, amount, transaction_id, completed_at, razorpay_payment_id, package_id')
        .eq('id', paymentRecord.id)
        .single();
      
      console.log('🔍 sessionCreationService - Payment data for receipt:', {
        payment_id: fullPaymentRecord?.id,
        package_id: fullPaymentRecord?.package_id
      });
      
      receiptResult = await generateAndStoreReceipt(
        session,
        { 
          ...fullPaymentRecord, 
          completed_at: fullPaymentRecord?.completed_at || new Date().toISOString() 
        },
        clientDetails,
        psychologistDetails
      );
      
      if (receiptResult && receiptResult.receiptNumber) {
        console.log('✅ Receipt generated successfully:', {
          receiptNumber: receiptResult.receiptNumber,
          pdfGenerated: !!receiptResult.pdfBuffer,
          pdfSize: receiptResult.pdfBuffer?.length || 0
        });
      }
    } catch (receiptError) {
      console.error('❌ Error generating receipt:', receiptError);
      // Continue even if receipt generation fails
    }

    // Booking notifications: email to client / therapist / admin, then WhatsApp to
    // client and therapist. The client copies show the client's own time zone.
    const clientTimeZone = paymentRecord.razorpay_params?.notes?.clientTimeZone || null;
    let mailWaits = null;
    if (owed.length) try {
      const emailResult = await emailService.sendSessionConfirmation({
        clientName,
        psychologistName,
        sessionDate: slotLock.scheduled_date,
        sessionTime: slotLock.scheduled_time,
        durationMinutes: meetDurationMinutes,
        sessionDuration: `${meetDurationMinutes} minutes`,
        clientEmail,
        psychologistEmail: psychologistDetails.email,
        googleMeetLink: meetLink,
        googleCalendarEventId: meetEventId,
        sessionId: session.id,
        // The next session of a package costs nothing now: the staff copy says '₹0' when staff booked it, else '—'
        price: isNext ? nextPrice : paymentRecord.amount,
        amount: isNext ? nextPrice : paymentRecord.amount,
        status: session.status || 'booked',
        psychologistId: slotLock.psychologist_id,
        clientId: slotLock.client_id,
        packageInfo,
        receiptId: receiptResult?.receiptId || null,
        receiptNumber: receiptResult?.receiptNumber || null,
        receiptPdfBuffer: receiptResult?.pdfBuffer || null,
        clientTimeZone,
        clientPhone: clientDetails.phone_number || null,
        sendOnly: owed,
        own: 'if that is before the session',
        begin: async (who) => {
          const mine = await hold.begin(step(who));
          if (mine) job.began = { ...job.began, [who]: hold.line.steps[step(who)] };
          return mine;
        },
        ended: async (who, how) => {
          copies[who] = how;
          job.copies = { ...job.copies, [who]: how };
          // Staff hear of an unclear one from the task about the mail server; that is written first.
          if (how === NOT_KNOWN) await emailDownTask.settled();
          await hold.note(step(who), how);
        }
      });
      console.log('📧 Booking emails:', emailResult?.success ? 'sent' : 'failed', emailResult?.clientEmailError || '');
      // Only what the mail server took counts as sent. A copy that certainly never left goes out
      // with a later try (here, then the sweeper); one that may have arrived is never sent again.
      await hold.check(); // another program took over: it reads what was noted, and goes on
      Object.assign(copies, emailResult?.copies);
      if (COPIES.some((who) => copies[who] === TO_SEND)) mailWaits = new Error('A booking email could not be sent yet');
      await markSession(session.id, marksOf(copies, state));
    } catch (emailError) {
      console.error('❌ Booking emails failed:', emailError?.message || emailError);
      throw emailError; // retried: each copy knows whether it went
    }

    // The WhatsApp templates carry the Meet link, so they need one.
    if (!meetLink) {
      // Google said no (no account connected, a refused login): the emails are out without a link;
      // the booking stays open, so the retries here and then the sweeper (every 2 minutes, until the
      // session) try the Meet link again and send the WhatsApp once it exists.
      console.warn('⚠️ No Meet link yet for session', session.id, '— WhatsApp waits; will retry');
      await markSession(session.id, { whatsapp_error: WAITING });
      throw new Error('No Meet link yet (Google Calendar)');
    }
    if (state.whatsapp_sent_at) {
      if (mailWaits) throw mailWaits;
      return finishWork(session.id, hold);
    }
    // Not marked before it is sent: a stop in between would lose the message. 7.1's record has a line
    // before each request, so it knows which of the two went, and a repeat sends only the other.
    await hold.check();
    let later = false; // one certainly did not go, and may go in a moment
    const waErrors = [];
    const whatsapp = require('../utils/whatsapp');
    const mayGoLater = (r) => Boolean(r?.later || r?.reason === 'no_record');
    const describe = (r) => (r?.success ? 'sent' : r?.unknown ? r.reason : `not sent (${r?.reason || r?.error?.message || r?.error || 'unknown'})`);

    if (clientDetails.phone_number) {
      try {
        const r = await whatsapp.sendBookingConfirmation(clientDetails.phone_number, { event: { session: session.id, therapist: slotLock.psychologist_id, retried: true },
          clientName,
          psychologistName,
          date: slotLock.scheduled_date,
          time: slotLock.scheduled_time,
          meetLink,
          clientTimeZone
        });
        console.log('📱 Client booking WhatsApp:', describe(r));
        if (!r?.success) waErrors.push(`client: ${describe(r)}`);
        if (mayGoLater(r)) later = true;
      } catch (waError) {
        console.error('❌ Client booking WhatsApp failed:', waError?.message || waError);
        waErrors.push(`client: ${waError?.message || waError}`);
      }
    } else {
      console.log('ℹ️ Client has no phone number — skipping client WhatsApp');
    }

    if (psychologistDetails.phone) {
      try {
        const r = await whatsapp.sendSessionNotificationPsychologist(psychologistDetails.phone, { event: { session: session.id, therapist: slotLock.psychologist_id, retried: true },
          therapistName: psychologistName,
          clientName,
          date: slotLock.scheduled_date,
          time: slotLock.scheduled_time,
          meetLink
        });
        console.log('📱 Therapist booking WhatsApp:', describe(r));
        if (!r?.success) waErrors.push(`therapist: ${describe(r)}`);
        if (mayGoLater(r)) later = true;
      } catch (waError) {
        console.error('❌ Therapist booking WhatsApp failed:', waError?.message || waError);
        waErrors.push(`therapist: ${waError?.message || waError}`);
      }
    } else {
      console.log('ℹ️ Therapist has no phone number — skipping therapist WhatsApp');
    }
    const whatsappError = waErrors.length ? waErrors.join('; ').slice(0, 500) : null;
    if (later) {
      await markSession(session.id, { whatsapp_error: whatsappError });
      throw new Error('A WhatsApp message could not be sent yet');
    }
    if (!(await markSession(session.id, { whatsapp_sent_at: new Date().toISOString(), whatsapp_error: whatsappError }))) throw new Error('The session could not be marked');
    if (mailWaits) throw mailWaits;
    return finishWork(session.id, hold);
  }
}

/** All is done: the session says so, and then its work is closed. */
async function finishWork(sessionId, hold) {
  if (!(await markSession(sessionId, { notified_at: new Date().toISOString() }))) throw new Error('The session could not be marked');
  // One that starts soon: its reminder now. It notes by itself what it sent; the hourly job has the others.
  if (hold.line.details?.soon) {
    try { Promise.resolve(require('./sessionReminderService').checkAndSendReminderForSessionId(sessionId)).catch(() => {}); } catch { /* a reminder is not the booking */ }
  }
  return hold.end('done');
}

/**
 * Writes the session on its payment when the program that booked it stopped before that; the purchase
 * of a package first (as finishPaidBooking does). `paid`: Razorpay's id of the payment, from the work.
 * A purchase that cannot be written is left to booking-recovery, which asks a person in the end.
 */
async function linkPayment(session, payment, { paid } = {}) {
  if (payment.status === 'refunded') return;
  const packageId = purchasedPackage(payment);
  if (payment.status !== 'success') {
    if (!paid) return; // nobody said that it is paid
    const { error } = await supabaseAdmin.from('payments')
      .update({ status: 'success', razorpay_payment_id: paid, completed_at: new Date().toISOString() }).eq('id', payment.id).neq('status', 'refunded');
    if (error) throw error;
    await require('../utils/paymentChannel').recordRazorpayFee(payment.id); // never throws
  }
  if ((packageId || orderedPlan(payment)) && !(await recordPurchase({ clientId: session.client_id, psychologistId: session.psychologist_id, packageId, sessionId: session.id }))) return;
  const { error } = await supabaseAdmin.from('payments').update({ session_id: session.id }).eq('id', payment.id).is('session_id', null);
  if (error) throw error;
}

/**
 * The next session of a package has its number, and the purchase one session less, also when the
 * program stopped before it wrote them. Safe to run again.
 */
async function countInPurchase(sessionId, { package_group_id: id, package_session_number: number }, { package: numbers }) {
  if (!id || !numbers) return;
  if (!number) {
    const put = await require('./packageService').assignSessionToPurchase(sessionId, { id, session_count: numbers.totalSessions });
    if (!put.ok) throw put.error;
  }
  const { error } = await supabaseAdmin.from('client_packages').update({ remaining_sessions: numbers.remainingSessions, updated_at: new Date().toISOString() })
    .eq('id', id).gt('remaining_sessions', numbers.remainingSessions);
  if (error) throw error;
}

/**
 * No message goes out without the link while it can still be made: → what is thrown until then, or null.
 * After HOLD_MAIL_MS, or an hour before the session, people hear by email that the booking stands.
 */
function holdMail(hold, session, linkMayCome) {
  const holdUntil = Math.min(Date.parse(hold.line.created_at) + HOLD_MAIL_MS, istWallTime(session.scheduled_date, session.scheduled_time).getTime() - SOON_MS);
  return linkMayCome && Date.now() < holdUntil ? Object.assign(new Error('No Meet link yet (Google Calendar)'), { holdUntil }) : null;
}

/**
 * The three copies of a booking email. `email_sent_at` says the client's went out. While one of them
 * did not, `email_error` holds how each stands, for staff and for the next try:
 * 'client: not sent yet; therapist: sent; staff: may have arrived'.
 */
const COPIES = ['client', 'therapist', 'staff'];
const TO_SEND = 'not sent yet';
const NOT_KNOWN = 'may have arrived';
const STATES = [TO_SEND, 'sent', NOT_KNOWN, 'refused', 'no address'];
const WAITING = 'waiting for the Meet link';
/** How long the booking emails wait for a Meet link that Google may still give. */
const HOLD_MAIL_MS = 30 * 60 * 1000;
/** A session that starts sooner than this waits for no link: its emails go at once. */
const SOON_MS = 60 * 60 * 1000;
/** Such a session needs no link and no messages any more. */
const OVER = ['cancelled', 'canceled', 'refunded'];
function copiesOf({ email_sent_at: sentAt, email_error: error }) {
  const noted = new Map(String(error || '').split('; ').map((part) => part.split(': ')));
  const known = COPIES.some((who) => STATES.includes(noted.get(who)));
  return Object.fromEntries(COPIES.map((who) => [who, known ? noted.get(who) || 'sent' : sentAt ? 'sent' : TO_SEND]));
}
/** What was still missing when the session began: 'client' or 'therapist' heard nothing, 'link'. */
function missingAtStart(copies, state) {
  const heard = (who) => ['sent', NOT_KNOWN].includes(copies[who]) || (state.whatsapp_sent_at && !String(state.whatsapp_error || '').includes(`${who}: `));
  return [...['client', 'therapist'].filter((who) => !heard(who)), ...(state.google_meet_link ? [] : ['link'])];
}
function marksOf(copies, { email_sent_at: sentAt }) {
  const clean = copies.client === 'sent' && COPIES.every((who) => ['sent', 'no address'].includes(copies[who]));
  return {
    ...(copies.client === 'sent' && !sentAt ? { email_sent_at: new Date().toISOString() } : {}),
    email_error: clean ? null : COPIES.map((who) => `${who}: ${copies[who]}`).join('; '),
  };
}

/** Write markers on a session (never throws). False: not written. */
async function markSession(sessionId, fields) {
  try {
    const { error } = await supabaseAdmin.from('sessions').update(fields).eq('id', sessionId);
    if (!error) return true;
    console.warn('⚠️ Could not mark session', sessionId, error.message);
  } catch (e) {
    console.warn('⚠️ Could not mark session', sessionId, e?.message || e);
  }
  return false;
}

// Singleton instance
const meetLinkQueue = new MeetLinkCreationQueue();

/**
 * Enqueue Meet link creation (wrapper function)
 * @param {Object} params - Parameters for Meet link creation
 * @param {Object} params.slotLock - Slot lock record
 * @param {Object} params.session - Session record
 * @param {Object} params.paymentRecord - Payment record
 * @returns {Promise} Promise that resolves when enqueued
 */
const enqueueMeetLinkCreation = ({ slotLock, session, paymentRecord }) => {
  return meetLinkQueue.enqueue({ slotLock, session, paymentRecord });
};

/**
 * Starts, after the answer, the work that was saved with this session. Never throws and is not waited
 * for: what fails here is the sweeper's.
 */
const startWork = (session, work, more = {}) => {
  meetLinkQueue.enqueue({ ...more, session, work }).catch(() => {});
};

/** A booking younger than this is still with the program that booked it. */
const LEAVE_MS = 60 * 1000;
/** How long one run takes up bookings. `node worker.js --run` has 10 minutes for everything. */
const SWEEP_MS = 7 * 60 * 1000;
const LOOK_AGAIN_MS = 5 * 1000;

/**
 * The booking-sweeper job: goes on with the work of every booking that is not done, e.g. because a
 * program was stopped, and ends when all of it is done, or has failed. What another program has now is
 * looked at again until that one is done, or has let go. A booking that failed is tried again by the
 * next run, until its session begins. Bookings from before migration 0076 have no work saved, and get nothing.
 *
 * Throws when the database cannot be read; `success: false` when a booking is not done.
 */
async function sweepUnfinishedBookings({ onlyIds = null, leaveMs = LEAVE_MS, againMs = LOOK_AGAIN_MS } = {}) {
  const until = Date.now() + SWEEP_MS;
  let left = [...new Set((await openWork({ olderThanMs: leaveMs })).map((w) => w.session_id))]
    .filter((id) => !Array.isArray(onlyIds) || onlyIds.includes(id)); // tests: their own rows only
  const found = left.length;
  let failed = 0;
  // Longer than a stopped program can keep a booking.
  const waitUntil = Date.now() + (LEASE_S + 30) * 1000;
  while (left.length) {
    const busy = [];
    const one = async () => {
      while (left.length && Date.now() < until && !stopAsked()) {
        const id = left.shift();
        try {
          if (await finishOne(id) === 'busy') busy.push(id);
        } catch (error) {
          failed += 1;
          logger.warn({ event: 'booking-sweeper.not-done', session: id, code: error?.code, message: error?.message }, 'The work of a booking is not done; the next run tries again');
        }
      }
    };
    await Promise.all(Array.from({ length: CONCURRENCY }, one));
    if (left.length || !busy.length || Date.now() > waitUntil || stopAsked()) { left.push(...busy); break; }
    await new Promise((resolve) => { setTimeout(resolve, againMs); });
    left = busy;
  }
  const notDone = failed + left.length;
  if (found) console.log(`🧹 Booking sweeper: ${found - notDone} of ${found} unfinished booking(s) done`);
  return { success: !notDone, found, notDone, ...(notDone ? { reason: `${notDone} of ${found} bookings not done` } : {}) };
}

/** The work of one session, in this program's queue. As processJob answers; throws when it failed. */
async function finishOne(sessionId) {
  const { data: s, error } = await supabaseAdmin.from('sessions')
    .select('id, client_id, psychologist_id, scheduled_date, scheduled_time, status, payment_id, created_at, session_type, duration_minutes, emergency_contact').eq('id', sessionId).maybeSingle();
  if (error) throw error;
  if (!s) {
    const out = await endOf(sessionId, 'gone');
    return out.done ? 'done' : out.reason;
  }
  return (await meetLinkQueue.enqueue({ session: s, once: true })) || 'busy';
}

module.exports = {
  insertSessionRow,
  sweepUnfinishedBookings,
  createSessionFromSlotLock,
  sessionOfPayment,
  recordPurchase,
  purchasedPackage,
  typeOfPaidSession,
  enqueueMeetLinkCreation,
  startWork,
  bookingQueue: meetLinkQueue // tests wait until it is empty (__tests__/support/workAtRest.cjs)
};
