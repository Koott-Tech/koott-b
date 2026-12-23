const AUDIT = require('../utils/auditActions').A; // every audit action, one list (AD-20)
const auditLogger = require('../utils/auditLogger');
const { supabaseAdmin } = require('../config/supabase');
const { publicMessage, fail } = require('../utils/envelope');
const { clientRecordsOf, refuseClientRecord } = require('../utils/clientRecord');
const logger = require('../utils/logger');
const { parseValidityDays } = require('../utils/packageValidity');
const { isHttpsUrl } = require('../utils/helpers');
const { voiceIntroUrlInput, concernLinesInput } = require('../utils/voiceIntro');
const { qualificationsInput } = require('../utils/qualifications');
const { 
  successResponse, 
  errorResponse,
  hashPassword,
  formatDate,
  formatTime,
  addMinutesToTime
} = require('../utils/helpers');
const { answeredBusy, takePlace } = require('../utils/passwordHash');
const { newPasswordErrors, newPasswordErrorsFor, findSignInAccount, makeLogin } = require('../services/accountPasswords');
const { setByStaff, setEmailByStaff, higherRole, HIGHER_ROLE } = require('./staffPasswordController');
const { deriveSessionCount, assignSessionToPurchase, findOpenPurchase, packageLabel, comparePurchases, COUNTS_TOWARD_PACKAGE, sessionsOf, purchaseToBookNext, assertClientPackageHasAvailableSlot } = require('../services/packageService');
const { withPlaces, freeNumber, PLACE_COLUMNS } = require('../utils/packageRefunds');
const availabilityService = require('../utils/availabilityCalendarService');
const { bookedMinutes, nextSessionType, nextSessionMinutes } = require('../utils/sessionMeetDuration');
const { minutesOf } = require('../utils/bookingGuard');
const { getBookingTimeColumnKey } = require('../utils/sessionsBookingTimeColumn');
const { getCalendarYmdInTimeZone, getSessionBookingCreatedAtIso } = require('../utils/sessionBookingCreatedAt');
const {
  buildKoottSessionDescription,
  buildKoottSessionTitle,
  getClientDisplayName,
  getPsychologistDisplayName,
} = require('../utils/sessionTitleFormatter');
const emailService = require('../utils/emailService');
const { generateCertificate } = require('../utils/certificateService');
const { markManualChannel } = require('../utils/paymentChannel');
const { logChanges, change } = require('../utils/accessLog');
// The one place a session row is written (story 12.1, requirement 3; CH-06).
const { insertSessionRow } = require('../services/sessionCreationService');
const { searchTerm, ilikeAny, ilikeValue } = require('../utils/searchTerm');
const { isValidEmail } = require('../utils/emailAddress');
const { saysInOrder } = require('../utils/linearText');

/** Statuses that still occupy a therapist's slot (a cancelled/no-show/completed row does not). */
const SLOT_OCCUPYING_STATUSES = ['booked', 'scheduled', 'confirmed', 'reschedule_requested', 'rescheduled'];

/**
 * Find what a new or moved session would collide with on the therapist's day.
 *
 * Sessions differ in length — individual 50 min, couple 80 min — and each is followed by a
 * 10-min break (utils/sessionSlots.js). So a clash is any OVERLAP, break included, not just
 * an identical start: a couple session at 9:30 blocks an individual one at 10:00. Other
 * sessions, assessments and live checkout holds all count. Times are compared as minutes, so
 * the '22:00' / '22:00:00' / '10:00 PM' shapes that coexist in `scheduled_time` all match.
 *
 * `minutes` is the length of the session being placed (default 50). Returns the conflicting
 * entries ({ id, source, start, minutes }); empty when the slot is clear. Throws on lookup
 * failure — fail closed, never treat an error as "slot is free".
 */
async function findSlotConflicts(psychologistId, date, time, { excludeSessionId = null, minutes = null } = {}) {
  if (!psychologistId || !date || !time) return [];
  const { findOverlaps } = require('../utils/sessionSlots');
  return findOverlaps({
    psychologistId,
    date: formatDate(date),
    time: formatTime(String(time)),
    minutes,
    excludeSessionId
  });
}

/**
 * Read an admin booking's session type — 'individual' | 'couple' | 'package_N' |
 * 'couple_package_N' (the modal turns a custom pick into package_N) — or, when a catalog
 * package is attached, that package's type and size. Called by both manual booking paths but
 * never defined, so every manual booking threw a ReferenceError.
 * @returns {{ sessionType: 'individual'|'couple'|'package', sessionCount: number, isPackage: boolean, packageType: string }}
 */
function normalizeManualSessionSelection(sessionType, packageData) {
  const packageType = String(packageData?.package_type || sessionType || 'individual').trim().toLowerCase();
  const couple = packageType.startsWith('couple');
  const count = Number(packageType.match(/_(\d+)$/)?.[1]) || Number(packageData?.session_count) || 1;
  const isPackage = packageType.includes('package') && count > 1;
  return {
    sessionType: couple ? 'couple' : (isPackage ? 'package' : 'individual'),
    sessionCount: isPackage ? count : 1,
    isPackage,
    packageType
  };
}

/** Days of availability the default service creates for a new therapist (today + 21). */
const DEFAULT_AVAILABILITY_DAYS = 22;

const WEEKDAY_NAMES = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];

/**
 * Every date (IST, 'YYYY-MM-DD') in the next `windowDays` days, today included, that falls on
 * `day` — a weekday name ('Monday', 'mon') or number (0 = Sunday). Used to apply a new
 * therapist's custom weekly hours; it was called but never defined, so the ReferenceError
 * (caught) silently dropped every custom hour. Dates are IST so the weekday is right on a
 * server running in UTC.
 */
function getAvailabilityDatesForDay(day, windowDays = DEFAULT_AVAILABILITY_DAYS) {
  let weekday = null;
  if (typeof day === 'number' || /^\d$/.test(String(day ?? '').trim())) {
    weekday = Number(day);
  } else {
    const name = String(day ?? '').trim().toLowerCase();
    if (name.length >= 3) weekday = WEEKDAY_NAMES.findIndex((w) => w.startsWith(name.slice(0, 3)));
  }
  if (weekday == null || weekday < 0 || weekday > 6) return [];

  const ist = new Date(Date.now() + 330 * 60000);
  const [y, m, d] = [ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate()];
  const dates = [];
  for (let i = 0; i < windowDays; i++) {
    const date = new Date(Date.UTC(y, m, d + i));
    if (date.getUTCDay() === weekday) dates.push(date.toISOString().slice(0, 10));
  }
  return dates;
}

/**
 * "Couple Session (3-session package) · Follow-up". Called from createManualBooking's
 * background notification task but never defined — the ReferenceError there was an
 * unhandled rejection, which can bring the Node process down after the booking is saved.
 */
function getManualSessionLabel(sessionType, sessionStage, packageData, sessionCount) {
  const base = sessionType === 'couple' ? 'Couple Session'
    : sessionType === 'package' ? 'Package Session'
      : 'Individual Session';
  const size = sessionCount > 1 ? ` (${sessionCount}-session package)` : '';
  const stage = sessionStage === 'follow_up' ? ' · Follow-up' : '';
  return `${base}${size}${stage}`;
}

/**
 * Default length of an admin-booked session: individual 50 min, couple 80 min
 * (the package type wins over the chosen session type). It was called by both manual
 * booking paths but never defined, so a booking without an explicit duration threw.
 */
function getManualSessionDurationMinutes(sessionType, packageData) {
  return bookedMinutes({ packageType: packageData?.package_type, sessionType });
}

/** Human message for a findSlotConflicts result. */
function slotConflictMessage(conflicts) {
  const { busyLabel } = require('../utils/sessionSlots');
  const first = conflicts[0];
  const what = first?.source === 'checkout_hold' ? 'a client checking out' : first?.source === 'assessment' ? 'an assessment' : 'a session';
  return `This overlaps ${what} at ${busyLabel(first)} IST. Sessions run 50 min (couple 1 hr 20 min) with a 10-min break after each — pick another time.`;
}

async function writeSessionDeliveryMarkers(sessionId, fields) {
  if (!sessionId || !fields || Object.keys(fields).length === 0) return;
  try {
    const { error } = await supabaseAdmin
      .from('sessions')
      .update(fields)
      .eq('id', sessionId);
    if (!error) return;
    if (saysInOrder(error.message, 'column ', 'email_sent_at', ' does not exist')) return;
    console.warn('[admin delivery markers] update failed:', error.message || error);
  } catch (err) {
    console.warn('[admin delivery markers] unexpected error:', err?.message || err);
  }
}

// Escape SQL LIKE/ILIKE special characters (%, _, \) so search string is treated literally
const escapeLike = (str) => {
  if (str == null || typeof str !== 'string') return '';
  return str
    .replace(/\\/g, '\\\\')
    .replace(/%/g, '\\%')
    .replace(/_/g, '\\_');
};

// NOTE: This file was partially overwritten. Only createManualBooking function is present.
// Other functions need to be restored from backup or re-implemented.
// Functions needed: getAllUsers, getUserDetails, updateUserRole, deactivateUser, 
// getPlatformStats, searchUsers, getRecentActivities, getRecentUsers, getRecentBookings,
// getAllPsychologists, createPsychologist, updatePsychologist, deletePsychologist,
// addNextDayAvailability, updateAllPsychologistsAvailability, createPsychologistPackages,
// checkMissingPackages, deletePackage, getStuckSlotLocks, createUser, updateUser, deleteUser,
// rescheduleSession, updateSessionPayment, updateSession, getPsychologistAvailabilityForReschedule,
// handleRescheduleRequest, getRescheduleRequests, approveAssessmentRescheduleRequest,
// getPsychologistCalendarEvents, checkCalendarSyncStatus

// ============================================================================
// Multi-session package booking — schedule ALL sessions of a package upfront.
// Creates ONE payment + N sessions (each with its own Google Calendar event,
// Meet link, and email/WhatsApp), linked by a shared
// package_group_id. Isolated from createManualBooking (single-session path).
// ============================================================================
async function createOneManualPackageSession({
  client, psychologist, paymentId, packageGroupId,
  sessionType, sessionCount, sessionNumber,
  scheduledDate, scheduledTime, durationMinutes, typedMinutes = null,
  price, therapistCommission, notes,
  packageId
}) {
  const meetLinkService = require('../utils/meetLinkService');
  const { addMinutesToTime } = require('../utils/helpers');
  const clientName = getClientDisplayName(client, 'Client');
  const psychologistName = getPsychologistDisplayName(psychologist);
  const clientEmailResolved = Array.isArray(client?.user) ? client.user?.[0]?.email : client?.user?.email;

  // 1. Calendar event + Meet link (on the therapist's calendar)
  const meetData = { meetLink: null, eventId: null, calendarLink: null };
  try {
    let userAuth = null;
    const creds = psychologist.google_calendar_credentials;
    if (creds?.access_token) userAuth = { access_token: creds.access_token, refresh_token: creds.refresh_token, expiry_date: creds.expiry_date };
    const meetResult = await meetLinkService.generateSessionMeetLink({
      summary: buildKoottSessionTitle({ clientName, psychologistName }),
      description: buildKoottSessionDescription({ clientName, psychologistName, clientPhone: client.phone_number }),
      startDate: scheduledDate,
      startTime: scheduledTime.slice(0, 5),
      endTime: addMinutesToTime(scheduledTime.slice(0, 5), durationMinutes),
      clientEmail: clientEmailResolved || null,
      psychologistEmail: psychologist?.email || null,
    }, userAuth);
    if (meetResult?.eventId) meetData.eventId = meetResult.eventId;
    if (meetResult?.eventLink || meetResult?.calendarLink) meetData.calendarLink = meetResult.eventLink || meetResult.calendarLink;
    if (meetResult?.meetLink && !meetResult.meetLink.includes('meet.google.com/new')) meetData.meetLink = meetResult.meetLink;
  } catch (e) { console.error('[manualPackage] meet failed (non-fatal):', e.message); }

  // 2. Insert the session
  const sessionRow = {
    client_id: client.id,
    psychologist_id: psychologist.id,
    package_id: packageId || null,
    session_type: sessionType,
    session_count: sessionCount,
    package_group_id: packageGroupId,
    package_session_number: sessionNumber,
    scheduled_date: scheduledDate,
    scheduled_time: scheduledTime,
    status: 'booked',
    payment_id: paymentId,
    price: price,
    ...(typedMinutes ? { duration_minutes: typedMinutes } : {}),
    therapist_commission: therapistCommission || 0,
    session_notes: notes || null,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    booking_created_at: new Date().toISOString(),
    original_scheduled_date: scheduledDate,
  };
  if (meetData.eventId) sessionRow.google_calendar_event_id = meetData.eventId;
  if (meetData.meetLink) { sessionRow.google_meet_link = meetData.meetLink; sessionRow.google_meet_join_url = meetData.meetLink; sessionRow.google_meet_start_url = meetData.meetLink; }
  if (meetData.calendarLink) sessionRow.google_calendar_link = meetData.calendarLink;

  const { data: session, error: sessionError } = await insertSessionRow(sessionRow, { source: 'createOneManualPackageSession' });
  if (sessionError) throw new Error(`Session ${sessionNumber} creation failed: ${sessionError.message}`);

  // 5. Notifications (email + WhatsApp + immediate-reminder check) — fire-and-forget
  (async () => {
    const packageInfo = { totalSessions: sessionCount, completedSessions: sessionNumber - 1, remainingSessions: sessionCount - sessionNumber, packageType: sessionType === 'couple' ? `couple_package_${sessionCount}` : `package_${sessionCount}` };
    try {
      const emailService = require('../utils/emailService');
      const emailResult = await emailService.sendSessionConfirmation({
        clientName, psychologistName, sessionDate: scheduledDate, sessionTime: scheduledTime,
        sessionDuration: `${durationMinutes} minutes`, clientEmail: clientEmailResolved,
        psychologistEmail: psychologist.email, googleMeetLink: meetData.meetLink, meetLink: meetData.meetLink,
        googleCalendarEventId: meetData.eventId, sessionId: session.id, amount: price, price,
        status: 'booked', psychologistId: psychologist.id, clientId: client.id, packageInfo,
      });
      if (emailResult?.clientEmailSent === true) {
        await writeSessionDeliveryMarkers(session.id, { email_sent_at: new Date().toISOString() });
      }
    } catch (e) { console.error('[manualPackage] email failed:', e.message); }
    try {
      const whatsapp = require('../utils/whatsapp');
      const meetOrNull = meetData.meetLink || null;
      if (client.phone_number) {
        const res = await whatsapp.sendBookingConfirmation(client.phone_number, { event: { session: session.id, therapist: psychologist.id }, clientName, psychologistName, date: scheduledDate, time: scheduledTime, meetLink: meetOrNull });
        if (res?.success) await writeSessionDeliveryMarkers(session.id, { whatsapp_sent_at: new Date().toISOString() });
      }
      if (psychologist.phone) await whatsapp.sendSessionNotificationPsychologist(psychologist.phone, { event: { session: session.id, therapist: psychologist.id }, therapistName: psychologistName, clientName, date: scheduledDate, time: scheduledTime, meetLink: meetOrNull });
    } catch (e) { console.error('[manualPackage] whatsapp failed:', e.message); }
    try { require('../services/sessionReminderService').checkAndSendReminderForSessionId(session.id).catch(() => {}); } catch {}
  })();

  return session;
}

const createManualPackageBooking = async (req, res) => {
  try {
    const { client_id, psychologist_id, session_type, schedules, amount, payment_received_date, payment_method, receipt_url, therapist_commission, notes } = req.body;

    if (!client_id || !psychologist_id || !Array.isArray(schedules) || schedules.length === 0 || !amount || !payment_received_date) {
      return res.status(400).json(errorResponse('Missing required fields: client_id, psychologist_id, schedules[], amount, payment_received_date'));
    }
    const selection = normalizeManualSessionSelection(session_type, null);
    if (!selection.isPackage) return res.status(400).json(errorResponse('session_type must be a package (e.g. package_3, package_6, package_9, couple_package_3)'));
    const sessionCount = selection.sessionCount;
    if (schedules.length !== sessionCount) return res.status(400).json(errorResponse(`This package needs ${sessionCount} dates, but ${schedules.length} were provided`));

    const seen = new Set();
    for (const s of schedules) {
      if (!s?.date || !s?.time) return res.status(400).json(errorResponse('Every session needs a date and a time'));
      const k = `${s.date}T${String(s.time).slice(0, 5)}`;
      if (seen.has(k)) return res.status(400).json(errorResponse('Two sessions are scheduled at the same date & time — pick distinct slots'));
      seen.add(k);
    }
    if (isNaN(parseFloat(amount)) || parseFloat(amount) <= 0) return res.status(400).json(errorResponse('Please enter a valid amount'));

    // Resolve client — the frontend may pass either the clients.id or the user_id,
    // so fall back to a user_id lookup (mirrors createManualBooking).
    const CLIENT_SELECT = 'id, first_name, last_name, child_name, phone_number, user_id, user:users(email)';
    let client = null;
    {
      const { data: byId } = await supabaseAdmin.from('clients').select(CLIENT_SELECT).eq('id', client_id).maybeSingle();
      client = byId || null;
      if (!client) {
        const { data: byUser } = await supabaseAdmin.from('clients').select(CLIENT_SELECT).eq('user_id', client_id).maybeSingle();
        client = byUser || null;
      }
    }
    if (!client) return res.status(404).json(errorResponse(`Client not found with id or user_id: ${client_id}`));
    const { data: psychologist } = await supabaseAdmin.from('psychologists').select('id, first_name, last_name, email, phone, google_calendar_credentials').eq('id', psychologist_id).single();
    if (!psychologist) return res.status(404).json(errorResponse('Psychologist not found'));

    // Every date must be free for the package's session length (individual 50 min, couple
    // 80 min, or the chosen override) plus the 10-min break — against the therapist's day AND
    // against the package's other dates. Checked before the payment row is created.
    {
      const { toMinutes, BREAK_MINUTES } = require('../utils/sessionSlots');
      const reqDurEarly = parseInt(req.body.duration_minutes, 10);
      const lengthMin = (Number.isFinite(reqDurEarly) && reqDurEarly > 0)
        ? reqDurEarly
        : getManualSessionDurationMinutes(selection.sessionType, null);

      const placed = schedules.map((s) => ({ date: s.date, time: s.time, start: toMinutes(s.time) }));
      if (placed.some((p) => p.start == null)) {
        return res.status(400).json(errorResponse('Every session needs a valid time (HH:MM)'));
      }
      placed.sort((a, b) => (a.date === b.date ? a.start - b.start : a.date.localeCompare(b.date)));
      for (let i = 1; i < placed.length; i++) {
        const prev = placed[i - 1];
        const cur = placed[i];
        if (cur.date === prev.date && cur.start < prev.start + lengthMin + BREAK_MINUTES) {
          return res.status(400).json(errorResponse(
            `Two sessions in this package overlap on ${cur.date} — starts must be at least ${lengthMin + BREAK_MINUTES} min apart (${lengthMin}-min session + ${BREAK_MINUTES}-min break).`
          ));
        }
      }

      for (const p of placed) {
        let conflicts;
        try {
          conflicts = await findSlotConflicts(psychologist_id, p.date, p.time, { minutes: lengthMin });
        } catch (conflictErr) {
          console.error('[createManualPackageBooking] Slot conflict lookup failed:', conflictErr.message);
          return res.status(500).json(errorResponse('Could not verify slot availability. Please try again.'));
        }
        if (conflicts.length) {
          return res.status(409).json(Object.assign(errorResponse(`${p.date}: ${slotConflictMessage(conflicts)}`), { code: 'SLOT_TAKEN' }));
        }
      }
    }

    // Resolve package catalog ID for this psychologist and session_type
    let resolvedPackageId = null;
    try {
      const { data: pkgCatalog } = await supabaseAdmin
        .from('packages')
        .select('id')
        .eq('psychologist_id', psychologist_id)
        .eq('package_type', session_type)
        .eq('is_active', true)
        .maybeSingle();
      if (pkgCatalog) {
        resolvedPackageId = pkgCatalog.id;
        console.log(`✅ [createManualPackageBooking] Automatically resolved package catalog ID: ${resolvedPackageId}`);
      }
    } catch (e) {
      console.warn('[createManualPackageBooking] package catalog resolve failed (non-fatal):', e.message);
    }

    // ONE payment for the whole package. Some optional columns (e.g. session_type) may
    // not exist in every deployment's payments schema — strip & retry on PGRST204.
    const transactionId = `MANUAL-PKG-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
    let paymentInsert = {
      transaction_id: transactionId, session_id: null, psychologist_id, client_id: client.id,
      package_id: resolvedPackageId || null,
      amount, session_type: selection.sessionType, status: 'success',
      payment_method: (payment_method || 'cash').toLowerCase(),
      receipt_url: (typeof receipt_url === 'string' && receipt_url.trim()) || null,
      razorpay_params: { notes: { manual: true, admin_created: true, package_upfront: true, created_by: req.user.id, payment_received_date } },
      completed_at: payment_received_date, created_at: new Date().toISOString(),
    };
    let payment = null;
    let payErr = null;
    for (let attempt = 0; attempt < 12; attempt++) {
      ({ data: payment, error: payErr } = await supabaseAdmin.from('payments').insert(paymentInsert).select().single());
      if (!payErr || String(payErr.code || '') !== 'PGRST204') break;
      const missing = String(payErr.message || '').match(/Could not find the '([^']+)' column/)?.[1];
      if (!missing || !Object.prototype.hasOwnProperty.call(paymentInsert, missing)) break;
      console.warn(`[createManualPackageBooking] payments missing optional column '${missing}'; retrying without it`);
      delete paymentInsert[missing];
    }
    if (payErr) { console.error('[createManualPackageBooking] payment failed:', payErr); return res.status(500).json(errorResponse('Failed to create payment record')); }
    // Razorpay payment link → Razorpay (fee kept by them); UPI / bank / cash → direct to us.
    await markManualChannel(payment.id, payment_method, req.body.gateway_fee);

    const { randomUUID } = require('crypto');
    const packageGroupId = randomUUID();
    // Optional admin-chosen duration override; else derive from the package type.
    const reqDur = parseInt(req.body.duration_minutes, 10);
    const durationMinutes = (Number.isFinite(reqDur) && reqDur > 0) ? reqDur : getManualSessionDurationMinutes(selection.sessionType, null);
    const normTime = (t) => { const x = String(t).split('.')[0].trim(); return x.length === 5 ? `${x}:00` : x; };

    const created = [];
    try {
      for (let i = 0; i < schedules.length; i++) {
        const sess = await createOneManualPackageSession({
          client, psychologist, paymentId: payment.id, packageGroupId,
          sessionType: selection.sessionType, sessionCount, sessionNumber: i + 1,
          scheduledDate: schedules[i].date, scheduledTime: normTime(schedules[i].time),
          durationMinutes,
          typedMinutes: reqDur > 0 ? reqDur : null,
          // Full package amount lives on session #1; others 0. Finance dedupes by payment_id
          // so revenue is still counted exactly once for the whole package.
          price: i === 0 ? amount : 0,
          therapistCommission: therapist_commission ? parseFloat(therapist_commission) : 0,
          notes,
          packageId: resolvedPackageId,
        });
        created.push({ id: sess.id, session_number: i + 1, scheduled_date: sess.scheduled_date, scheduled_time: sess.scheduled_time });
      }
    } catch (loopErr) {
      console.error('[createManualPackageBooking] session loop error:', loopErr.message);
      // Partial success is possible; report what was created so admin can finish the rest.
      return res.status(207).json(errorResponse(`Created ${created.length}/${sessionCount} sessions before an error`));
    }

    await supabaseAdmin.from('payments').update({ session_id: created[0]?.id }).eq('id', payment.id);

    // The purchase record, with the group id as its id: the group then points at a real
    // purchase (A/B labels follow purchase order; "Book Next" and the client's package list
    // see it). Not fatal if it fails — the sessions are booked.
    {
      const remaining = Math.max(sessionCount - created.length, 0);
      const { error: cpErr } = await supabaseAdmin.from('client_packages').insert([{
        id: packageGroupId,
        client_id: client.id,
        psychologist_id,
        package_id: resolvedPackageId || null,
        package_type: session_type || selection.sessionType || null,
        total_sessions: sessionCount,
        remaining_sessions: remaining,
        total_amount: parseFloat(amount) || null,
        amount_paid: parseFloat(amount) || null,
        status: 'active',
        purchased_at: payment_received_date || new Date().toISOString(),
        first_session_id: created[0]?.id || null,
      }]);
      if (cpErr) console.warn('[createManualPackageBooking] purchase record not created:', cpErr.message);
    }
    console.log(`✅ [createManualPackageBooking] booked ${created.length} sessions (group ${packageGroupId})`);
    return res.json(successResponse({ sessions: created, package_group_id: packageGroupId, count: created.length }, `Booked ${created.length} package sessions with calendar + notifications`));
  } catch (e) {
    console.error('[createManualPackageBooking]', e);
    return res.status(500).json(errorResponse(publicMessage(e, 'Failed to create package booking')));
  }
};

/**
 * POST /admin/bookings/record-only-package
 * Record several ALREADY-HAPPENED sessions of a package that were never in our system
 * (e.g. a 6-session package where 3 were completed offline). Creates N session records with
 * proper package linkage (package_id, package_group_id, session_count) and leaves the rest
 * (total − N) bookable normally later via "Book Next Session".
 *
 * NO Google Calendar events, NO Meet links, NO notifications — pure records.
 *
 * Body: {
 *   client_id, psychologist_id, session_type ('package'|'couple'),
 *   total_sessions (number — the full package size),
 *   total_amount (whole package price — recorded on session #1; the rest are ₹0),
 *   payment_method, receipt_url, payment_received_date, notes,
 *   records: [{ scheduled_date, scheduled_time, status }]   // one per session being recorded
 * }
 */
const createRecordOnlyPackage = async (req, res) => {
  try {
    const {
      client_id, psychologist_id, session_type,
      total_sessions, total_amount,
      payment_method, receipt_url, payment_screenshot_url, payment_received_date,
      notes, records,
    } = req.body;

    const totalSessions = parseInt(total_sessions, 10);
    if (!client_id || !psychologist_id) {
      return res.status(400).json(errorResponse('client_id and psychologist_id are required'));
    }
    const { priceBelowZero, refusePrice } = require('../utils/priceBelowZero');
    if (priceBelowZero(req.body)) return refusePrice(res);
    if (!Number.isFinite(totalSessions) || totalSessions < 1) {
      return res.status(400).json(errorResponse('total_sessions must be a positive whole number'));
    }
    if (!Array.isArray(records) || records.length === 0) {
      return res.status(400).json(errorResponse('At least one session record is required'));
    }
    if (records.length > totalSessions) {
      return res.status(400).json(errorResponse(`Cannot record ${records.length} sessions — the package only has ${totalSessions}`));
    }
    const datePattern = /^\d{4}-\d{2}-\d{2}$/;
    const timePattern = /^([01]?[0-9]|2[0-3]):[0-5][0-9]$/;
    for (const [i, r] of records.entries()) {
      if (!datePattern.test(String(r.scheduled_date || ''))) {
        return res.status(400).json(errorResponse(`Record ${i + 1}: invalid date (expected YYYY-MM-DD)`));
      }
      const t = String(r.scheduled_time || '').trim().split(':').slice(0, 2).join(':');
      if (!timePattern.test(t)) {
        return res.status(400).json(errorResponse(`Record ${i + 1}: invalid time (expected HH:MM)`));
      }

      const status = String(r.status || '').toLowerCase();
      const isLiveFutureStatus = ['booked', 'rescheduled'].includes(status);
      const scheduledAt = new Date(`${r.scheduled_date}T${t}:00+05:30`);
      if (isLiveFutureStatus && !Number.isNaN(scheduledAt.getTime()) && scheduledAt.getTime() > Date.now()) {
        return res.status(400).json(errorResponse(
          `Record ${i + 1}: record-only is only for already-happened sessions. Use Create Manual Booking or Book Next Session for future ${status} sessions so calendar, Meet, email, and WhatsApp are created.`
        ));
      }
    }

    // Resolve client (by id or user_id).
    const clientIdForQuery = isNaN(client_id) ? client_id : parseInt(client_id);
    let { data: client } = await supabaseAdmin.from('clients').select('*, user:users(email)').eq('id', clientIdForQuery).single();
    if (!client) {
      const { data: byUser } = await supabaseAdmin.from('clients').select('*, user:users(email)').eq('user_id', clientIdForQuery).single();
      client = byUser || null;
    }
    if (!client) return res.status(404).json(errorResponse(`Client not found: ${client_id}`));

    const { data: psychologist } = await supabaseAdmin.from('psychologists').select('id, first_name, last_name, email').eq('id', psychologist_id).single();
    if (!psychologist) return res.status(404).json(errorResponse('Psychologist not found'));

    // Find or create the packages row for this therapist at this size (no discount_percentage column).
    const isCouple = String(session_type || '').toLowerCase().includes('couple');
    const packageType = isCouple ? `couple_package_${totalSessions}` : `package_${totalSessions}`;
    let packageId = null;
    const { data: existingPkg } = await supabaseAdmin
      .from('packages')
      .select('id')
      .eq('psychologist_id', psychologist_id)
      .eq('package_type', packageType)
      .eq('session_count', totalSessions)
      .maybeSingle();
    if (existingPkg?.id) {
      packageId = existingPkg.id;
    } else {
      const { data: newPkg, error: pkgErr } = await supabaseAdmin.from('packages').insert([{
        psychologist_id, package_type: packageType,
        name: `${totalSessions} Session ${isCouple ? 'Couple ' : ''}Package`,
        description: `${totalSessions} therapy sessions`,
        session_count: totalSessions,
        price: Number(total_amount) || 0,
      }]).select('id').single();
      if (pkgErr) return res.status(500).json(errorResponse('Failed to create package'));
      packageId = newPkg.id;
    }

    const crypto = require('crypto');
    const groupId = crypto.randomUUID();
    const nowIso = new Date().toISOString();
    const normalizedMethod = (payment_method || 'cash').toLowerCase();
    const normalizedReceipt = (typeof receipt_url === 'string' && receipt_url.trim())
      || (typeof payment_screenshot_url === 'string' && payment_screenshot_url.trim()) || null;
    const paidDate = payment_received_date || nowIso.slice(0, 10);
    const totalAmt = Number(total_amount) || 0;

    // One payment record for the whole package (attached to session #1 below).
    // NOTE: payments has no transaction_id / session_type columns — the record id goes in
    // provider_payment_id and razorpay_params.notes instead.
    const { data: payment } = await supabaseAdmin.from('payments').insert({
      session_id: null, psychologist_id, client_id: client.id, package_id: packageId,
      amount: totalAmt, currency: 'INR', status: 'success',
      provider: 'manual',
      provider_payment_id: `RECORDPKG-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`,
      payment_method: normalizedMethod, receipt_url: normalizedReceipt,
      completed_at: paidDate, created_at: nowIso,
      razorpay_params: { notes: { record_only: true, package_record: true, admin_created: true, created_by: req.user?.id } },
    }).select('id').single();
    // Razorpay payment link → Razorpay (fee kept by them); UPI / bank / cash → direct to us.
    if (payment?.id) await markManualChannel(payment.id, payment_method, req.body.gateway_fee);

    const allowed = ['booked', 'completed', 'cancelled', 'no_show', 'rescheduled'];
    const created = [];
    for (let i = 0; i < records.length; i++) {
      const r = records[i];
      const num = i + 1;
      const time = String(r.scheduled_time).trim().split(':').slice(0, 2).join(':') + ':00';
      const status = allowed.includes(String(r.status || '').toLowerCase()) ? String(r.status).toLowerCase() : 'completed';
      const row = {
        client_id: client.id,
        psychologist_id,
        package_id: packageId,
        package_group_id: groupId,
        package_session_number: num,
        session_count: totalSessions,
        session_type: isCouple ? 'couple' : 'package',
        status,
        scheduled_date: r.scheduled_date,
        scheduled_time: time,
        original_scheduled_date: r.scheduled_date,
        // Whole package price sits on session #1; the rest are ₹0 (normal package accounting).
        price: num === 1 ? totalAmt : 0,
        payment_id: num === 1 ? payment?.id || null : null,
        source: 'admin_manual',
        session_notes: notes || null,
        booking_created_at: nowIso,
        created_at: nowIso,
        updated_at: nowIso,
      };
      // Completed records need completion_date so finance counts them.
      if (status === 'completed') row.completion_date = r.scheduled_date;
      const { data: sess, error: sErr } = await insertSessionRow(row, { select: 'id, package_session_number, scheduled_date, status', source: 'createRecordOnlyPackage', record: true });
      if (sErr) {
        console.error('[createRecordOnlyPackage] session insert failed:', sErr.message);
        return res.status(500).json(errorResponse(`Failed to create record ${num}`));
      }
      created.push(sess);
      if (num === 1 && payment?.id) {
        await supabaseAdmin.from('payments').update({ session_id: sess.id }).eq('id', payment.id);
      }
    }

    // client_packages: remaining = total − recorded, so "Book Next Session" continues from here.
    const remaining = Math.max(totalSessions - records.length, 0);
    // The purchase record uses the group id as its id, so the recorded sessions and any
    // later "Book Next" sessions share one group (and one A/B label).
    await supabaseAdmin.from('client_packages').insert([{
      id: groupId,
      client_id: client.id, package_id: packageId,
      psychologist_id: psychologist.id,
      total_sessions: totalSessions,
      remaining_sessions: remaining,
      status: remaining > 0 ? 'active' : 'completed',
      first_session_id: created[0]?.id || null,
    }]).select('id').maybeSingle().then(({ error }) => { if (error) console.warn('[createRecordOnlyPackage] purchase record not created:', error.message); }).catch(() => {});

    return res.json(successResponse({
      package_id: packageId, package_group_id: groupId,
      recorded: created.length, total: totalSessions, remaining,
      sessions: created,
    }, `Recorded ${created.length} of ${totalSessions} package sessions. ${remaining} remaining to book.`));
  } catch (e) {
    console.error('[createRecordOnlyPackage]', e);
    return res.status(500).json(errorResponse(publicMessage(e, 'Failed to record package sessions')));
  }
};

// Create manual booking (admin only - for edge cases)
// Rebuilt from scratch to match normal booking flow with proper error handling
/** The manual booking's answer: the session with its client, therapist and package. */
async function readManualBookingAnswer(sessionId) {
  const { data } = await supabaseAdmin
    .from('sessions')
    .select(`
        *,
        client:clients(
          id,
          first_name,
          last_name,
          child_name,
          phone_number,
          user:users(email)
        ),
        psychologist:psychologists!sessions_psychologist_id_fkey(
          id,
          first_name,
          last_name,
          email
        ),
        package:packages(*)
      `)
    .eq('id', sessionId)
    .single();
  return data || null;
}

const createManualBooking = async (req, res) => {
  // Track created resources for rollback on error
  let paymentRecord = null;
  let session = null;
  let meetData = null;
  let meetUserAuth = null;
  // The form's request_key, once this request holds it (story 12.1, requirement 4): released
  // in `finally` unless the booking was made, so the same form can try again.
  const requestKeys = require('../services/manualBookingRequests');
  let heldRequestKey = null;
  let booked = false;

  try {
    // ============================================
    // STEP 1: VALIDATE INPUT
    // ============================================
    const { 
      client_id, 
      psychologist_id, 
      package_id: inputPackageId, 
      session_type,
      session_stage,
      scheduled_date, 
      scheduled_time, 
      amount,
      therapist_commission,
      payment_received_date,
      payment_method,
      receipt_url,
      payment_screenshot_url,
      // One key per opened form (koott-f ManualBookingForm, a new one after a success). The same
      // key again gets the first submit's booking back instead of a second one (story 12.1).
      request_key,
      notes 
    } = req.body;

    let package_id = inputPackageId;

    console.log('📝 [MANUAL BOOKING] Starting manual booking process:', {
      client_id,
      psychologist_id,
      package_id,
      scheduled_date,
      scheduled_time,
      amount
    });

    // Validate required fields
    if (!client_id || !psychologist_id || !scheduled_date || !scheduled_time || !amount) {
      return res.status(400).json(
        errorResponse('Missing required fields: client_id, psychologist_id, scheduled_date, scheduled_time, amount')
      );
    }

    const amountNum = Number(amount);
    if (!Number.isFinite(amountNum) || amountNum <= 0) {
      return res.status(400).json(
        errorResponse('Invalid amount: must be a positive number')
      );
    }

    // Validate scheduled_date format (YYYY-MM-DD)
    const datePattern = /^\d{4}-\d{2}-\d{2}$/;
    if (!datePattern.test(scheduled_date)) {
      return res.status(400).json(
        errorResponse('Invalid scheduled_date format. Expected YYYY-MM-DD')
      );
    }
    // Validate it's a real date (parse as UTC noon so validation is timezone-independent)
    const [y, m, d] = scheduled_date.split('-').map(Number);
    const dateObj = new Date(Date.UTC(y, m - 1, d, 12, 0, 0));
    if (isNaN(dateObj.getTime()) || dateObj.getUTCFullYear() !== y || dateObj.getUTCMonth() !== m - 1 || dateObj.getUTCDate() !== d) {
      return res.status(400).json(
        errorResponse('Invalid scheduled_date: not a valid date')
      );
    }

    // Validate scheduled_time format (HH:MM or HH:MM:SS 24-hour); normalize to HH:MM
    const timePart = String(scheduled_time).trim().split(':').slice(0, 2).join(':');
    const timePattern = /^([01]?[0-9]|2[0-3]):[0-5][0-9]$/;
    if (!timePattern.test(timePart)) {
      return res.status(400).json(
        errorResponse('Invalid scheduled_time format. Expected HH:MM in 24-hour format')
      );
    }
    const scheduledTimeNormalized = timePart;

    if (!payment_received_date) {
      return res.status(400).json(
        errorResponse('payment_received_date is required for manual bookings')
      );
    }

    // ============================================
    // STEP 1.5: THE FORM'S REQUEST KEY (story 12.1, requirement 4; production 9df1da3)
    // ============================================
    // Claimed before anything is looked up, paid for or put on a calendar. A repeat of the same
    // form (in sequence or at the same moment) creates nothing and answers the first booking.
    // No key: as before.
    if (request_key !== undefined && request_key !== null && request_key !== '') {
      if (!requestKeys.validKey(request_key)) {
        return fail(res, 400, "This form couldn't be sent. Close it, open it again and retry.", 'REQUEST_KEY_INVALID');
      }
      const claim = await requestKeys.claim(request_key, req.user?.id);
      if (claim.replay) {
        const first = await readManualBookingAnswer(claim.replay);
        if (first) {
          return res.status(201).json({ ...successResponse(first, 'Manual booking created successfully'), duplicate_submission: true });
        }
        return fail(res, 409, 'This form was already used for a booking. Open a new form to book again.', 'REQUEST_ALREADY_USED');
      }
      if (claim.used) {
        return fail(res, 409, 'This form was already used for a booking. Open a new form to book again.', 'REQUEST_ALREADY_USED');
      }
      if (claim.inProgress) {
        return fail(res, 409, 'This booking is still being created. Check the bookings list before trying again.', 'REQUEST_IN_PROGRESS');
      }
      if (claim.claimed) heldRequestKey = request_key;
    }

    // ============================================
    // STEP 2: LOOKUP CLIENT (with fallback to user_id)
    // ============================================
    const clientIdForQuery = isNaN(client_id) ? client_id : parseInt(client_id);
    
    let { data: client, error: clientError } = await supabaseAdmin
      .from('clients')
      .select('*, user:users(email)')
      .eq('id', clientIdForQuery)
      .single();

    // Fallback: try user_id lookup if id lookup fails
    if (clientError || !client) {
      console.log('⚠️ [MANUAL BOOKING] Client not found by id, trying user_id lookup...');
      const { data: clientByUserId, error: userLookupError } = await supabaseAdmin
        .from('clients')
        .select('*, user:users(email)')
        .eq('user_id', clientIdForQuery)
        .single();

      if (clientByUserId && !userLookupError) {
        console.log('✅ [MANUAL BOOKING] Found client by user_id');
        client = clientByUserId;
      } else {
        console.error('❌ [MANUAL BOOKING] Client not found:', { client_id, clientIdForQuery });
        return res.status(404).json(
          errorResponse(`Client not found with id or user_id: ${client_id}`)
        );
      }
    }

    console.log('✅ [MANUAL BOOKING] Client found:', {
      clientId: client.id,
      clientEmail: client.user?.email,
      clientName: `${client.first_name} ${client.last_name}`
    });

    // ============================================
    // STEP 3: VALIDATE PSYCHOLOGIST
    // ============================================
    const { data: psychologist, error: psychologistError } = await supabaseAdmin
      .from('psychologists')
      .select('*, google_calendar_credentials')
      .eq('id', psychologist_id)
      .single();

    if (psychologistError || !psychologist) {
      console.error('❌ [MANUAL BOOKING] Psychologist not found:', psychologist_id);
      return res.status(404).json(
        errorResponse('Psychologist not found')
      );
    }

    // ============================================
    // STEP 4: VALIDATE PACKAGE (if provided or implicit)
    // ============================================
    let packageData = null;
    const initialSelection = normalizeManualSessionSelection(session_type, null);
    if (!package_id && initialSelection.isPackage) {
      // Find package in catalog for this psychologist by package_type matching session_type
      const { data: pkgCatalog } = await supabaseAdmin
        .from('packages')
        .select('*')
        .eq('psychologist_id', psychologist_id)
        .eq('package_type', session_type)
        .eq('is_active', true)
        .maybeSingle();
      if (pkgCatalog) {
        packageData = pkgCatalog;
        package_id = pkgCatalog.id;
        console.log(`✅ [MANUAL BOOKING] Automatically resolved catalog package ID: ${package_id} for type ${session_type}`);
      }
    } else if (package_id) {
      const { data: pkg, error: packageError } = await supabaseAdmin
        .from('packages')
        .select('*')
        .eq('id', package_id)
        .single();

      if (packageError || !pkg) {
        console.error('❌ [MANUAL BOOKING] Package not found:', package_id);
        return res.status(404).json(
          errorResponse('Package not found')
        );
      }
      packageData = pkg;
    }

    const manualSelection = normalizeManualSessionSelection(session_type, packageData);
    const manualSessionType = manualSelection.sessionType;
    const manualSessionStage = session_stage === 'follow_up' ? 'follow_up' : 'first';
    const manualSessionCount = manualSelection.sessionCount;
    const manualPackageSessionNumber = manualSessionCount > 1 ? 1 : null;
    // Optional admin-chosen duration override (e.g. 15 min for psychiatrist). Falls back
    // to the type/package-derived default when not provided.
    const requestedDurationMin = parseInt(req.body.duration_minutes, 10);
    const overrideDurationMin = Number.isFinite(requestedDurationMin) && requestedDurationMin > 0 ? requestedDurationMin : null;
    const resolveMeetMinutes = () => overrideDurationMin || getManualSessionDurationMinutes(manualSessionType, packageData);

    // ============================================
    // STEP 5: MANUAL DATE/TIME ENTRY
    // ============================================
    // Admins may book outside the generated availability slots (the modal still offers the
    // free starts for this session type), but never on top of another session: the new one,
    // at its real length (individual 50 min, couple 80 min, or the chosen override) plus the
    // 10-min break, must not overlap anything on the therapist's day. Checked before any
    // payment row or Meet link is created.
    {
      let manualConflicts;
      try {
        manualConflicts = await findSlotConflicts(psychologist_id, scheduled_date, scheduledTimeNormalized, {
          minutes: resolveMeetMinutes()
        });
      } catch (conflictErr) {
        console.error('[MANUAL BOOKING] Slot conflict lookup failed:', conflictErr.message);
        return res.status(500).json(errorResponse('Could not verify slot availability. Please try again.'));
      }
      if (manualConflicts.length) {
        return res.status(409).json(
          Object.assign(errorResponse(slotConflictMessage(manualConflicts), {
            conflicting_session_ids: manualConflicts.map((s) => s.id).filter(Boolean)
          }), { code: 'SLOT_TAKEN' })
        );
      }
    }

    // ============================================
    // STEP 5.5: PACKAGE CHECK (no block if exhausted – we allow new purchase via manual booking)
    // ============================================
    // If client has an active package with remaining_sessions > 0 we'll consume one later.
    // If client has an exhausted package (remaining_sessions <= 0), we allow booking and will
    // create a new client_packages row (new purchase of same package type).
    if (package_id && packageData) {
      try {
        await supabaseAdmin
          .from('client_packages')
          .select('id, remaining_sessions')
          .eq('client_id', client.id)
          .eq('package_id', package_id)
          .eq('status', 'active')
          .maybeSingle();
        // No validation block: exhausted package is handled later by creating a new client_packages row
      } catch (packageValidationError) {
        console.error('❌ [MANUAL BOOKING] Error validating package:', packageValidationError);
        return res.status(500).json(
          errorResponse('Failed to validate package availability')
        );
      }
    }

    // DUPLICATE GUARD — refuse to create a second record for a session that already exists.
    // Manually "recording" a session that already exists produced a duplicate row AND a
    // phantom package group, which then swallowed follow-up bookings
    // (a real incident: the same 8pm session existed twice, splitting a client's package).
    // A therapist cannot hold two sessions at the same instant, so this is always an error.
    // Runs before the payment row and the calendar event (story 12.1; production 9df1da3): after
    // them, every rejected repeat left an invite and a Meet link behind.
    {
      const { data: clash } = await supabaseAdmin
        .from('sessions')
        .select('id, status, source')
        .eq('client_id', client.id)
        .eq('psychologist_id', psychologist_id)
        .eq('scheduled_date', scheduled_date)
        .eq('scheduled_time', scheduledTimeNormalized)
        .not('status', 'in', '("cancelled","deleted","refunded")');
      if (clash && clash.length) {
        const existing = clash[0];
        console.warn(`[MANUAL BOOKING] duplicate blocked — session ${existing.id} already exists at ${scheduled_date} ${scheduledTimeNormalized}`);
        return res.status(409).json(
          errorResponse(
            `A session already exists for this client with this therapist at ${scheduled_date} ${scheduledTimeNormalized} ` +
            `(source: ${existing.source || 'admin'}). Edit that session instead of creating a duplicate.`,
            { existing_session_id: existing.id }
          )
        );
      }
    }

    // ============================================
    // STEP 6: CREATE PAYMENT RECORD
    // ============================================
    const transactionId = `MANUAL-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
    const normalizedPaymentMethod = (payment_method || 'cash').toLowerCase();
    const normalizedReceiptUrl =
      (typeof receipt_url === 'string' && receipt_url.trim()) ||
      (typeof payment_screenshot_url === 'string' && payment_screenshot_url.trim()) ||
      null;

    const basePaymentInsert = {
      transaction_id: transactionId,
      session_id: null, // Will be set after session creation
      psychologist_id: psychologist_id,
      client_id: client.id,
      package_id: package_id || null,
      amount: amount,
      session_type: manualSessionType,
      status: 'success',
      payment_method: normalizedPaymentMethod,
      receipt_url: normalizedReceiptUrl,
      razorpay_params: {
        notes: {
          manual: true,
          payment_method: normalizedPaymentMethod,
          admin_created: true,
          created_by: req.user.id,
          created_at: new Date().toISOString(),
          payment_received_date: payment_received_date,
          payment_screenshot_uploaded: Boolean(normalizedReceiptUrl)
        }
      },
      completed_at: payment_received_date,
      created_at: new Date().toISOString()
    };

    let payment = null;
    let paymentError = null;
    let paymentInsertData = { ...basePaymentInsert };

    for (let attempt = 0; attempt < 12; attempt++) {
      ({ data: payment, error: paymentError } = await supabaseAdmin
        .from('payments')
        .insert(paymentInsertData)
        .select()
        .single());

      const isMissingSchemaColumn =
        paymentError &&
        String(paymentError.code || '') === 'PGRST204';

      if (!isMissingSchemaColumn) break;

      const msg = String(paymentError.message || '');
      const missingMatch = msg.match(/Could not find the '([^']+)' column/);
      const missingColumn = missingMatch?.[1] || null;

      if (!missingColumn || !Object.prototype.hasOwnProperty.call(paymentInsertData, missingColumn)) {
        break;
      }

      console.warn(`[admin.createManualBooking] payments schema missing optional column '${missingColumn}'; retrying without it`);
      delete paymentInsertData[missingColumn];
    }

    if (paymentError) {
      console.error('❌ [MANUAL BOOKING] Payment creation failed:', paymentError);
      return res.status(500).json(
        errorResponse('Failed to create payment record')
      );
    }

    paymentRecord = payment;
    // Razorpay payment link → Razorpay (fee kept by them); UPI / bank / cash → direct to us.
    await markManualChannel(payment.id, normalizedPaymentMethod, req.body.gateway_fee);
    console.log('✅ [MANUAL BOOKING] Payment record created:', payment.id);

    // ============================================
    // STEP 7: CREATE GOOGLE MEET LINK
    // ============================================
    const meetLinkService = require('../utils/meetLinkService');
    const { addMinutesToTime } = require('../utils/helpers');

    try {
      console.log('🔄 [MANUAL BOOKING] Creating Google Meet link...');

      const manualMeetMinutes = resolveMeetMinutes();
      const clientName = getClientDisplayName(client, 'Client');
      const psychologistName = getPsychologistDisplayName(psychologist);

      // Resolve client email from the joined `user` relation (clients.user_id → users.email)
      const clientEmailResolved = Array.isArray(client?.user)
        ? client.user?.[0]?.email
        : client?.user?.email;

      const sessionData = {
        summary: buildKoottSessionTitle({ clientName, psychologistName }),
        description: buildKoottSessionDescription({
          clientName,
          psychologistName,
          clientPhone: client.phone_number,
        }),
        startDate: scheduled_date,
        startTime: scheduledTimeNormalized,
        endTime: addMinutesToTime(scheduledTimeNormalized, manualMeetMinutes),
        // Attendees — these are what was missing, causing "Not provided" / no client guest
        clientEmail: clientEmailResolved || null,
        psychologistEmail: psychologist?.email || null,
      };
      
      // Try to use psychologist's OAuth credentials
      let userAuth = null;
      if (psychologist.google_calendar_credentials) {
        try {
          const credentials = typeof psychologist.google_calendar_credentials === 'string' 
            ? JSON.parse(psychologist.google_calendar_credentials) 
            : psychologist.google_calendar_credentials;
          
          const now = Date.now();
          const expiryDate = credentials.expiry_date;
          const bufferTime = 5 * 60 * 1000; // 5 minutes buffer
          
          if (credentials.access_token) {
            if (!expiryDate || expiryDate > (now + bufferTime)) {
              userAuth = {
                access_token: credentials.access_token,
                refresh_token: credentials.refresh_token,
                expiry_date: credentials.expiry_date
              };
              console.log('✅ [MANUAL BOOKING] Using valid OAuth credentials');
            } else if (credentials.refresh_token) {
              userAuth = {
                access_token: credentials.access_token,
                refresh_token: credentials.refresh_token,
                expiry_date: credentials.expiry_date
              };
              console.log('⚠️ [MANUAL BOOKING] OAuth token expired, will attempt refresh');
            }
          }
        } catch (credError) {
          console.warn('⚠️ [MANUAL BOOKING] Error parsing OAuth credentials:', credError.message);
        }
      }

      meetUserAuth = userAuth;
      const meetResult = await meetLinkService.generateSessionMeetLink(sessionData, userAuth);
      
      if (meetResult.success && meetResult.meetLink && !meetResult.meetLink.includes('meet.google.com/new')) {
        meetData = {
          meetLink: meetResult.meetLink,
          eventId: meetResult.eventId,
          calendarLink: meetResult.eventLink || meetResult.calendarLink || null,
          method: meetResult.method
        };
        console.log('✅ [MANUAL BOOKING] Real Meet link created:', meetResult.method);
      } else {
        meetData = {
          meetLink: meetResult.meetLink || null,
          eventId: meetResult.eventId || null,
          calendarLink: meetResult.eventLink || meetResult.calendarLink || null,
          method: meetResult.method || 'fallback',
          requiresOAuth: meetResult.requiresOAuth || false
        };
        console.log('⚠️ [MANUAL BOOKING] Using fallback Meet link or OAuth required');
      }
    } catch (meetError) {
      console.error('❌ [MANUAL BOOKING] Meet link creation failed:', meetError);
      meetData = {
        meetLink: null,
        eventId: null,
        calendarLink: null,
        method: 'error'
      };
    }

    // ============================================
    // STEP 8: CREATE SESSION (the duplicate guard ran before the payment, above)
    // ============================================
    const sessionData = {
      client_id: client.id,
      psychologist_id: psychologist_id,
      package_id: package_id || null,
      session_type: manualSessionType,
      session_count: manualSessionCount,
      package_session_number: manualPackageSessionNumber,
      scheduled_date: scheduled_date,
      scheduled_time: scheduledTimeNormalized,
      status: 'booked',
      payment_id: payment.id,
      price: amount,
      ...(overrideDurationMin ? { duration_minutes: overrideDurationMin } : {}),
      therapist_commission: therapist_commission ? parseFloat(therapist_commission) : 0,
      session_notes: notes || null,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      booking_created_at: new Date().toISOString(),
      original_scheduled_date: scheduled_date
    };

    // Add Meet data if available
          if (meetData && meetData.eventId) {
            sessionData.google_calendar_event_id = meetData.eventId;
            if (meetData.meetLink && !meetData.meetLink.includes('meet.google.com/new')) {
              sessionData.google_meet_link = meetData.meetLink;
              sessionData.google_meet_join_url = meetData.meetLink;
              sessionData.google_meet_start_url = meetData.meetLink;
            }
            if (meetData.calendarLink) {
              sessionData.google_calendar_link = meetData.calendarLink;
            }
          }

    const { data: createdSession, error: sessionError } = await insertSessionRow(sessionData, { source: 'createManualBooking' });

    if (sessionError) {
      console.error('❌ [MANUAL BOOKING] Session creation failed:', sessionError);
      
      // Check for unique constraint violation (double booking)
        const isUniqueViolation = 
          sessionError.code === '23505' || 
          sessionError.message?.toLowerCase().includes('unique') || 
          sessionError.message?.toLowerCase().includes('duplicate') ||
          sessionError.hint?.toLowerCase().includes('unique');
        
        if (isUniqueViolation) {
        console.log('⚠️ [MANUAL BOOKING] Double booking detected');
        // Rollback payment
        if (paymentRecord) {
          await supabaseAdmin.from('payments').delete().eq('id', paymentRecord.id);
        }
          return res.status(409).json(
            Object.assign(errorResponse('This time slot was just booked by another user. Please select another time.'), { code: 'SLOT_TAKEN' })
          );
        }
        
      // Rollback payment on other errors
      if (paymentRecord) {
      await supabaseAdmin.from('payments').delete().eq('id', paymentRecord.id);
      }
      return res.status(500).json(
        errorResponse('Failed to create session')
      );
    }

    session = createdSession;
    console.log('✅ [MANUAL BOOKING] Session created:', session.id);

    // ============================================
    // STEP 10: UPDATE PAYMENT WITH SESSION ID
    // ============================================
    await supabaseAdmin
      .from('payments')
      .update({ session_id: session.id })
      .eq('id', payment.id);

    // ============================================
    // STEP 11: HANDLE CLIENT PACKAGE (if package booking)
    // ============================================
    if (package_id && packageData) {
      try {
        // The oldest active purchase of this plan that still has a free slot. (It was a
        // .maybeSingle() on status=active, which errors when the client has two active
        // purchases of the plan — and then a third purchase got created.)
        const { purchase: existingClientPackage } = await findOpenPurchase(client.id, package_id);

        const hasRemaining = Boolean(existingClientPackage); // findOpenPurchase only returns one with a free slot

        if (existingClientPackage && hasRemaining) {
          // Join the purchase, then recount from its sessions (the source of truth). If a
          // booking made at the same moment took the last slot, roll this one back.
          const grouped = await assignSessionToPurchase(session.id, existingClientPackage);
          const total = deriveSessionCount(existingClientPackage);
          if (!grouped.ok || grouped.used > total) {
            if (session) await supabaseAdmin.from('sessions').delete().eq('id', session.id);
            if (paymentRecord) await supabaseAdmin.from('payments').delete().eq('id', paymentRecord.id);
            return res.status(400).json(
              errorResponse('Package has no remaining sessions (race condition detected). Session and payment have been rolled back.')
            );
          }
          await supabaseAdmin
            .from('client_packages')
            .update({ remaining_sessions: Math.max(total - grouped.used, 0), updated_at: new Date().toISOString() })
            .eq('id', existingClientPackage.id);
          console.log('✅ [MANUAL BOOKING] Added to existing client package', existingClientPackage.id, `(session ${grouped.used} of ${total})`);
        } else {
          // No active package, or existing package exhausted: create new client_packages (new purchase)
          if (existingClientPackage && !hasRemaining) {
            console.log('ℹ️ [MANUAL BOOKING] Existing package exhausted; creating new client_packages (new purchase)');
          }
          const clientPackageData = {
            client_id: client.id,
            psychologist_id: psychologist_id,
            package_id: package_id,
            package_type: packageData.package_type,
            total_sessions: packageData.session_count,
            remaining_sessions: packageData.session_count - 1,
            total_amount: packageData.price,
            amount_paid: packageData.price,
            status: 'active',
            purchased_at: payment_received_date,
            first_session_id: session.id
          };

          const { data: newPurchase, error: newPurchaseErr } = await supabaseAdmin
            .from('client_packages')
            .insert([clientPackageData])
            .select('*')
            .single();
          if (newPurchaseErr) throw newPurchaseErr;
          await assignSessionToPurchase(session.id, newPurchase);
          console.log('✅ [MANUAL BOOKING] Created new client package');
        }
      } catch (packageError) {
        console.error('❌ [MANUAL BOOKING] Error handling client package:', packageError);
        // Rollback session and payment creation to maintain consistency
        try {
          if (session) {
            await supabaseAdmin.from('sessions').delete().eq('id', session.id);
            console.log('✅ [MANUAL BOOKING] Rolled back session creation due to package error');
          }
          if (paymentRecord) {
            await supabaseAdmin.from('payments').delete().eq('id', paymentRecord.id);
            console.log('✅ [MANUAL BOOKING] Rolled back payment creation due to package error');
          }
        } catch (rollbackError) {
          console.error('❌ [MANUAL BOOKING] Error during rollback:', rollbackError);
        }
        return res.status(500).json(
          errorResponse('Failed to handle client package. Session and payment have been rolled back.')
        );
      }
    }

    // ============================================
    // STEP 12: SEND NOTIFICATIONS (non-blocking)
    // ============================================
    // Send notifications asynchronously - don't block response
    (async () => {
      const sessionTypeLabel = getManualSessionLabel(
        manualSessionType,
        manualSessionStage,
        packageData,
        manualSessionCount
      );
      // First session just booked: completedSessions = 0 so template shows "1 of N sessions booked"
      const packageInfoForNotification = manualSessionCount > 1
        ? {
            totalSessions: manualSessionCount,
            completedSessions: Math.max((manualPackageSessionNumber || 1) - 1, 0),
            remainingSessions: Math.max(manualSessionCount - (manualPackageSessionNumber || 1), 0),
            packageType: packageData?.package_type || (manualSessionType === 'couple' ? `couple_package_${manualSessionCount}` : `package_${manualSessionCount}`)
          }
        : null;
      const manualNotifyMeetMinutes = resolveMeetMinutes();

      try {
        // Email notifications
        const emailService = require('../utils/emailService');
      const emailClientName = `${client.first_name || ''} ${client.last_name || ''}`.trim() || 'Client';
      const psychologistName = `${psychologist.first_name} ${psychologist.last_name}`.trim();

      const emailResult = await emailService.sendSessionConfirmation({
        clientName: emailClientName,
        psychologistName: psychologistName,
        sessionDate: scheduled_date,
        sessionTime: scheduledTimeNormalized,
        sessionDuration: `${manualNotifyMeetMinutes} minutes`,
        clientEmail: client.user?.email,
        psychologistEmail: psychologist.email,
        googleMeetLink: meetData?.meetLink,
        meetLink: meetData?.meetLink,
        googleCalendarEventId: meetData?.eventId,
        sessionId: session.id,
        transactionId: transactionId,
        amount: amount,
        price: amount,
          status: 'booked',
        psychologistId: psychologist_id,
        clientId: client.id,
        packageInfo: packageInfoForNotification
      });
      if (emailResult?.clientEmailSent === true) {
        await writeSessionDeliveryMarkers(session.id, { email_sent_at: new Date().toISOString() });
      }
        console.log('✅ [MANUAL BOOKING] Email notifications sent');
    } catch (emailError) {
        console.error('❌ [MANUAL BOOKING] Email notification failed:', emailError);
    }

    try {
      // WhatsApp notifications via Interakt templates
      const whatsapp = require('../utils/whatsapp');

      // Use the shared display-name resolver — handles "Not provided", "Pending" etc.
      const clientName = getClientDisplayName(client, 'Client');
      const psychologistName = `${psychologist.first_name} ${psychologist.last_name}`.trim();
      const meetLinkOrPending = meetData?.meetLink && !meetData.meetLink.includes('meet.google.com/new')
        ? meetData.meetLink
        : null;

      // Client → booking_confirmation_v1
      if (client.phone_number) {
        const res = await whatsapp.sendBookingConfirmation(client.phone_number, { event: { session: session.id, therapist: psychologist_id },
          clientName,
          psychologistName,
          date: scheduled_date,
          time: scheduledTimeNormalized,
          meetLink: meetLinkOrPending,
        });
        if (res?.success) {
          await writeSessionDeliveryMarkers(session.id, { whatsapp_sent_at: new Date().toISOString() });
          console.log('✅ [MANUAL BOOKING] booking_confirmation_v1 sent to client');
        } else {
          console.warn('⚠️ [MANUAL BOOKING] booking_confirmation_v1 to client failed:', res?.error || res?.reason);
        }
      } else {
        console.log('ℹ️ [MANUAL BOOKING] No client phone — skipping client WhatsApp');
      }

      // Psychologist → therapistconfirmation
      if (psychologist.phone) {
        const res = await whatsapp.sendSessionNotificationPsychologist(psychologist.phone, { event: { session: session.id, therapist: psychologist_id },
          therapistName: psychologistName,
          clientName,
          date: scheduled_date,
          time: scheduledTimeNormalized,
          meetLink: meetLinkOrPending,
        });
        if (res?.success) {
          console.log('✅ [MANUAL BOOKING] session_notification_psychologist sent to therapist');
        } else {
          console.warn('⚠️ [MANUAL BOOKING] session_notification_psychologist to therapist failed:', res?.error || res?.reason);
        }
      } else {
        console.log('ℹ️ [MANUAL BOOKING] No therapist phone — skipping therapist WhatsApp');
      }
    } catch (whatsappError) {
      console.error('❌ [MANUAL BOOKING] WhatsApp notification failed:', whatsappError);
    }

      // Check for immediate reminder
      try {
        const sessionReminderService = require('../services/sessionReminderService');
        sessionReminderService.checkAndSendReminderForSessionId(session.id).catch(err => {
          console.error('❌ [MANUAL BOOKING] Reminder check failed:', err);
        });
      } catch (reminderError) {
        console.error('❌ [MANUAL BOOKING] Reminder check error:', reminderError);
      }
    })();

    // ============================================
    // STEP 13: FETCH COMPLETE SESSION FOR RESPONSE
    // ============================================
    const completeSession = await readManualBookingAnswer(session.id);

    // The form's key now answers this booking to any repeat (story 12.1).
    booked = true;
    if (heldRequestKey) await requestKeys.complete(heldRequestKey, session.id);

    console.log('✅ [MANUAL BOOKING] Manual booking created successfully');

    // Return success response
    return res.status(201).json(
      successResponse(completeSession || session, 'Manual booking created successfully')
    );

  } catch (error) {
    console.error('❌ [MANUAL BOOKING] Unexpected error:', error);

    // Rollback any created resources
    if (session) {
      try {
        await supabaseAdmin.from('sessions').delete().eq('id', session.id);
        console.log('🔄 [MANUAL BOOKING] Rolled back session');
      } catch (rollbackError) {
        console.error('❌ [MANUAL BOOKING] Failed to rollback session:', rollbackError);
      }
    }

    if (paymentRecord) {
      try {
        await supabaseAdmin.from('payments').delete().eq('id', paymentRecord.id);
        console.log('🔄 [MANUAL BOOKING] Rolled back payment');
      } catch (rollbackError) {
        console.error('❌ [MANUAL BOOKING] Failed to rollback payment:', rollbackError);
      }
    }

    if (meetData?.eventId) {
      try {
        const meetLinkService = require('../utils/meetLinkService');
        const delResult = await meetLinkService.deleteCalendarEvent(meetData.eventId, meetUserAuth);
        if (!delResult.success) {
          console.error('❌ [MANUAL BOOKING] Failed to delete calendar event on rollback:', delResult.error);
        } else {
          console.log('🔄 [MANUAL BOOKING] Rolled back calendar event');
        }
      } catch (calendarRollbackError) {
        console.error('❌ [MANUAL BOOKING] Error deleting calendar event on rollback:', calendarRollbackError);
      }
    }

    return res.status(500).json(
      errorResponse('Internal server error while creating manual booking')
    );
  } finally {
    // Not booked: the form may try again with the same key.
    if (heldRequestKey && !booked) await requestKeys.release(heldRequestKey).catch(() => {});
  }
};

// Create record-only booking (admin only): add session record only, no Meet creation, no notifications.
// Use when the meeting was created elsewhere (e.g. another email). Optional meet_link can be pasted.
const createRecordOnlyBooking = async (req, res) => {
  let paymentRecord = null;
  let session = null;

  try {
    const {
      client_id,
      psychologist_id,
      package_id,
      scheduled_date,
      scheduled_time,
      amount,
      therapist_commission,
      payment_received_date,
      payment_method,
      receipt_url,
      payment_screenshot_url,
      notes,
      meet_link,
      status: bodyStatus
    } = req.body;

    if (!client_id || !psychologist_id || !scheduled_date || !scheduled_time || !amount) {
      return res.status(400).json(
        errorResponse('Missing required fields: client_id, psychologist_id, scheduled_date, scheduled_time, amount')
      );
    }

    const amountNum = Number(amount);
    if (!Number.isFinite(amountNum) || amountNum <= 0) {
      return res.status(400).json(
        errorResponse('Invalid amount: must be a positive number')
      );
    }

    // A pasted meeting link opens in the client's browser: only an https: URL is saved
    // (story 10.2, SF-13). Refused before anything is written.
    if (typeof meet_link === 'string' && meet_link.trim() && !isHttpsUrl(meet_link.trim())) {
      return fail(res, 400, 'The meeting link must be an https:// address.', 'MEET_LINK_NOT_HTTPS');
    }
    if (meet_link != null && typeof meet_link !== 'string') {
      return fail(res, 400, 'The meeting link must be an https:// address.', 'MEET_LINK_NOT_HTTPS');
    }

    const datePattern = /^\d{4}-\d{2}-\d{2}$/;
    if (!datePattern.test(scheduled_date)) {
      return res.status(400).json(
        errorResponse('Invalid scheduled_date format. Expected YYYY-MM-DD')
      );
    }
    const [y, m, d] = scheduled_date.split('-').map(Number);
    const dateObj = new Date(Date.UTC(y, m - 1, d, 12, 0, 0));
    if (isNaN(dateObj.getTime()) || dateObj.getUTCFullYear() !== y || dateObj.getUTCMonth() !== m - 1 || dateObj.getUTCDate() !== d) {
      return res.status(400).json(
        errorResponse('Invalid scheduled_date: not a valid date')
      );
    }

    const timePart = String(scheduled_time).trim().split(':').slice(0, 2).join(':');
    const timePattern = /^([01]?[0-9]|2[0-3]):[0-5][0-9]$/;
    if (!timePattern.test(timePart)) {
      return res.status(400).json(
        errorResponse('Invalid scheduled_time format. Expected HH:MM in 24-hour format')
      );
    }
    const scheduledTimeNormalized = timePart;

    const paymentReceivedDate = payment_received_date || new Date().toISOString().slice(0, 10);

    // Resolve client (by id or user_id)
    const clientIdForQuery = isNaN(client_id) ? client_id : parseInt(client_id);
    let { data: client, error: clientError } = await supabaseAdmin
      .from('clients')
      .select('*, user:users(email)')
      .eq('id', clientIdForQuery)
      .single();

    if (clientError || !client) {
      const { data: clientByUserId } = await supabaseAdmin
        .from('clients')
        .select('*, user:users(email)')
        .eq('user_id', clientIdForQuery)
        .single();
      if (clientByUserId) client = clientByUserId;
      else {
        return res.status(404).json(
          errorResponse(`Client not found with id or user_id: ${client_id}`)
        );
      }
    }

    const { data: psychologist, error: psychologistError } = await supabaseAdmin
      .from('psychologists')
      .select('id, first_name, last_name, email')
      .eq('id', psychologist_id)
      .single();

    if (psychologistError || !psychologist) {
      return res.status(404).json(
        errorResponse('Psychologist not found')
      );
    }

    let packageData = null;
    if (package_id) {
      const { data: pkg, error: packageError } = await supabaseAdmin
        .from('packages')
        .select('*')
        .eq('id', package_id)
        .single();
      if (packageError || !pkg) {
        return res.status(404).json(
          errorResponse('Package not found')
        );
      }
      packageData = pkg;
    }

    // Create payment record
    const transactionId = `RECORD-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
    const normalizedPaymentMethod = (payment_method || 'cash').toLowerCase();
    const normalizedReceiptUrl =
      (typeof receipt_url === 'string' && receipt_url.trim()) ||
      (typeof payment_screenshot_url === 'string' && payment_screenshot_url.trim()) ||
      null;

    // NOTE: payments has no transaction_id / session_type columns (schema migrated to the
    // provider* shape). The record id goes in provider_payment_id and the session_type +
    // record-only metadata live in razorpay_params.notes — mirrors createRecordOnlyPackage.
    const { data: payment, error: paymentError } = await supabaseAdmin
      .from('payments')
      .insert({
        session_id: null,
        psychologist_id: psychologist_id,
        client_id: client.id,
        package_id: package_id || null,
        amount: amount,
        currency: 'INR',
        status: 'success',
        provider: 'manual',
        provider_payment_id: transactionId,
        payment_method: normalizedPaymentMethod,
        receipt_url: normalizedReceiptUrl,
        razorpay_params: {
          notes: {
            record_only: true,
            session_type: packageData ? 'package' : 'individual',
            payment_method: normalizedPaymentMethod,
            admin_created: true,
            created_by: req.user?.id,
            created_at: new Date().toISOString(),
            payment_received_date: paymentReceivedDate,
            payment_screenshot_uploaded: Boolean(normalizedReceiptUrl)
          }
        },
        completed_at: paymentReceivedDate,
        created_at: new Date().toISOString()
      })
      .select()
      .single();

    if (paymentError) {
      console.error('[createRecordOnlyBooking] payment insert failed:', paymentError.message, paymentError.details || '');
      return res.status(500).json(
        errorResponse(`Failed to create payment record`)
      );
    }
    paymentRecord = payment;
    // Razorpay payment link → Razorpay (fee kept by them); UPI / bank / cash → direct to us.
    await markManualChannel(payment.id, normalizedPaymentMethod, req.body.gateway_fee);

    // Session data: no Meet creation; use meet_link from body if provided
    const allowedStatuses = ['booked', 'completed', 'cancelled', 'no_show', 'rescheduled', 'refund_request'];
    const sessionStatus = (bodyStatus && allowedStatuses.includes(String(bodyStatus).toLowerCase()))
      ? String(bodyStatus).toLowerCase()
      : 'booked';

    const sessionData = {
      client_id: client.id,
      psychologist_id: psychologist_id,
      package_id: package_id || null,
      scheduled_date: scheduled_date,
      scheduled_time: scheduledTimeNormalized,
      status: sessionStatus,
      payment_id: payment.id,
      price: amount,
      source: 'admin_manual',
      therapist_commission: therapist_commission ? parseFloat(therapist_commission) : 0,
      session_notes: notes || null,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      booking_created_at: new Date().toISOString(),
      original_scheduled_date: scheduled_date
    };

    const meetLinkTrimmed = typeof meet_link === 'string' ? meet_link.trim() : '';
    if (meetLinkTrimmed && meetLinkTrimmed.length > 0) {
      sessionData.google_meet_link = meetLinkTrimmed;
      sessionData.google_meet_join_url = meetLinkTrimmed;
      sessionData.google_meet_start_url = meetLinkTrimmed;
    }

    const { data: createdSession, error: sessionError } = await insertSessionRow(sessionData, { source: 'createRecordOnlyBooking', record: true });

    if (sessionError) {
      if (paymentRecord) {
        await supabaseAdmin.from('payments').delete().eq('id', paymentRecord.id);
      }
      const isUniqueViolation =
        sessionError.code === '23505' ||
        sessionError.message?.toLowerCase().includes('unique') ||
        sessionError.message?.toLowerCase().includes('duplicate');
      if (isUniqueViolation) {
        return res.status(409).json(
          Object.assign(errorResponse('This time slot was just booked. Please select another time.'), { code: 'SLOT_TAKEN' })
        );
      }
      return res.status(500).json(
        errorResponse('Failed to create session')
      );
    }
    session = createdSession;

    await supabaseAdmin
      .from('payments')
      .update({ session_id: session.id })
      .eq('id', payment.id);

    // Update client_packages if package booking (keep counts correct)
    if (package_id && packageData) {
      // Oldest active purchase of this plan with a free slot (see createManualBooking).
      const { purchase: existingClientPackage } = await findOpenPurchase(client.id, package_id);

      if (existingClientPackage) {
        const grouped = await assignSessionToPurchase(session.id, existingClientPackage);
        const total = deriveSessionCount(existingClientPackage);
        await supabaseAdmin
          .from('client_packages')
          .update({ remaining_sessions: Math.max(total - (grouped.used || 0), 0), updated_at: new Date().toISOString() })
          .eq('id', existingClientPackage.id);
      } else {
        const clientPackageData = {
          client_id: client.id,
          psychologist_id: psychologist_id,
          package_id: package_id,
          package_type: packageData.package_type,
          total_sessions: packageData.session_count,
          remaining_sessions: packageData.session_count - 1,
          total_amount: packageData.price,
          amount_paid: packageData.price,
          status: 'active',
          purchased_at: paymentReceivedDate,
          first_session_id: session.id
        };
        const { data: newPurchase } = await supabaseAdmin
          .from('client_packages')
          .insert([clientPackageData])
          .select('*')
          .single();
        if (newPurchase) await assignSessionToPurchase(session.id, newPurchase);
      }
    }

    const { data: completeSession } = await supabaseAdmin
      .from('sessions')
      .select(`
        *,
        client:clients(id, first_name, last_name, child_name, phone_number, user:users(email)),
        psychologist:psychologists!sessions_psychologist_id_fkey(id, first_name, last_name, email),
        package:packages(*)
      `)
      .eq('id', session.id)
      .single();

    return res.status(201).json(
      successResponse(completeSession || session, 'Session record added successfully')
    );
  } catch (error) {
    console.error('❌ [RECORD ONLY] Unexpected error:', error);
    if (session) {
      try {
        await supabaseAdmin.from('sessions').delete().eq('id', session.id);
      } catch (_) {}
    }
    if (paymentRecord) {
      try {
        await supabaseAdmin.from('payments').delete().eq('id', paymentRecord.id);
      } catch (_) {}
    }
    return res.status(500).json(
      errorResponse('Internal server error while adding session record')
    );
  }
};

// ============================================
// STUB FUNCTIONS - Need to be restored from backup
// ============================================
// These are minimal implementations to allow server to start
// Full implementations need to be restored

const { fetchAll, fetchAllByIds } = require('../utils/fetchAll');

const getAllUsers = async (req, res) => {
  try {
    const { role, search } = req.query;
    // Numbers, not the query strings: `offset + limit - 1` with a string limit concatenated
    // ('50' → 50 + '50' = '5050'), so page 2+ asked for thousands of rows.
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.max(1, parseInt(req.query.limit, 10) || 50);
    const offset = (page - 1) * limit;

    // Light mode: skip the expensive `count: 'exact'` (which scans every matching row —
    // ~400ms on 13k+ clients). Callers that only need the rows (e.g. the manual-booking
    // client-search dropdown) pass ?light=1 and get a ~7x faster response.
    const lightMode = req.query.light === '1' || req.query.light === 'true' || req.query.count === 'none';
    const clientSelectCols = `
          id,
          first_name,
          last_name,
          phone_number,
          child_name,
          child_age,
          created_at,
          user_id
        `;

    // For clients, we need to join with the clients table to get name information
    if (role === 'client') {
      // Query clients table first, then fetch user emails separately (no FK embed)
      let query = lightMode
        ? supabaseAdmin.from('clients').select(clientSelectCols)
        : supabaseAdmin.from('clients').select(clientSelectCols, { count: 'exact' });

      const cleanSearch = searchTerm(search);
      if (cleanSearch) {
        const escapedSearch = escapeLike(cleanSearch);
        let emailMatchedUserIds = [];
        // Emails never contain spaces, so a multi-word search can't match one — skip the
        // extra email lookup query entirely in that case (one less full scan).
        const skipEmailLookup = /\s/.test(cleanSearch);
        // Cap email matches: each id becomes a 36-char UUID inside the `.or()` filter,
        // so a broad search (e.g. "a") that matches hundreds of emails would build a
        // multi-KB query string and the PostgREST request fails (500). 100 keeps the
        // URL small; specific searches (full email/name) match far fewer than the cap.
        const { data: matchedUsers, error: matchedUsersError } = skipEmailLookup
          ? { data: [], error: null }
          : await supabaseAdmin
              .from('users')
              .select('id')
              .ilike('email', `%${escapedSearch}%`)
              .order('id') // the same 100 for every page of the list
              .limit(100);

        // Without them the list would be shorter and nobody would know.
        if (matchedUsersError) throw matchedUsersError;
        emailMatchedUserIds = (matchedUsers || []).map((row) => row.id).filter(Boolean);

        // Quoted LIKE literals inside the .or() filter (H148): a comma or bracket in the search
        // can't add or close a filter.
        const searchTerms = [
          `first_name.ilike.${ilikeValue(cleanSearch)}`,
          `last_name.ilike.${ilikeValue(cleanSearch)}`,
          `child_name.ilike.${ilikeValue(cleanSearch)}`,
        ];

        // Multi-word search (e.g. "abhishek ravi"): match first token against
        // first_name AND the rest against last_name (and the reverse), so a full
        // "first last" name is found even though no single column holds the whole string.
        const parts = cleanSearch.split(/\s+/).filter(Boolean);
        if (parts.length >= 2) {
          const head = parts[0];
          const tail = parts.slice(1).join(' ');
          searchTerms.push(`and(first_name.ilike.${ilikeValue(head)},last_name.ilike.${ilikeValue(tail)})`);
          searchTerms.push(`and(first_name.ilike.${ilikeValue(tail)},last_name.ilike.${ilikeValue(head)})`);
        }

        if (emailMatchedUserIds.length > 0) {
          searchTerms.push(`user_id.in.(${emailMatchedUserIds.join(',')})`);
        }

        query = query.or(searchTerms.join(','));
      }

      query = query.range(offset, offset + limit - 1).order('created_at', { ascending: false }).order('id');

      const { data, error, count } = await query;

      if (error) {
        console.error('Error fetching clients:', error);
        return res.status(500).json(errorResponse(`Failed to fetch users`));
      }

      // Fetch user details separately to avoid PostgREST FK embed requirement
      const userIds = (data || []).map(c => c.user_id).filter(Boolean);
      const userMap = new Map();
      if (userIds.length) {
        const usersData = await fetchAllByIds(userIds, (part) => supabaseAdmin
          .from('users')
          .select('id, email, role, profile_picture_url, created_at')
          .in('id', part)
          .order('id'));
        usersData.forEach(u => userMap.set(u.id, u));
      }

      // Transform the data to match expected format
      const transformedUsers = (data || []).map(client => {
        const user = userMap.get(client.user_id) || {};
        return {
          id: user.id || client.user_id,
          client_id: client.id,
          email: user.email || '',
          role: user.role || 'client',
          profile_picture_url: user.profile_picture_url || null,
          created_at: user.created_at || client.created_at,
          profile: {
            first_name: client.first_name || '',
            last_name: client.last_name || '',
            phone_number: client.phone_number || null,
            child_name: client.child_name || null,
            child_age: client.child_age || null,
            client_id: client.id
          },
          name: client.first_name && client.last_name
            ? `${client.first_name} ${client.last_name}`.trim()
            : client.first_name || client.child_name || 'No Name'
        };
      });
      
      return res.json(successResponse({ 
        users: transformedUsers, 
        total: count, 
        page: parseInt(page), 
        limit: parseInt(limit),
        pagination: {
          total: count,
          page: parseInt(page),
          limit: parseInt(limit),
          totalPages: Math.ceil((count || 0) / parseInt(limit))
        }
      }));
    } else {
      // For non-client roles, query users table directly
      let query = supabaseAdmin.from('users').select('*', { count: 'exact' });
      
      if (role) query = query.eq('role', role);
      if (searchTerm(search)) {
        query = query.or(ilikeAny(['email'], searchTerm(search)));
      }
      
      query = query.range(offset, offset + limit - 1).order('created_at', { ascending: false }).order('id');
      
      const { data, error, count } = await query;
      
      if (error) {
        return res.status(500).json(errorResponse('Failed to fetch users'));
      }
      
      // Transform users to include name field
      const transformedUsers = (data || []).map(user => ({
        ...user,
        name: user.first_name && user.last_name 
          ? `${user.first_name} ${user.last_name}`.trim()
          : user.first_name || user.email?.split('@')[0] || 'No Name'
      }));
      
      return res.json(successResponse({ 
        users: transformedUsers, 
        total: count, 
        page: parseInt(page), 
        limit: parseInt(limit),
        pagination: {
          total: count,
          page: parseInt(page),
          limit: parseInt(limit),
          totalPages: Math.ceil((count || 0) / parseInt(limit))
        }
      }));
    }
  } catch (error) {
    console.error('Get all users error:', error);
    return res.status(500).json(errorResponse('Internal server error'));
  }
};

const getUserDetails = async (req, res) => {
  try {
    const { userId } = req.params;
    const { data, error } = await supabaseAdmin.from('users').select('*').eq('id', userId).single();
    if (error || !data) {
      return res.status(404).json(errorResponse('User not found'));
    }
    return res.json(successResponse(data));
  } catch (error) {
    return res.status(500).json(errorResponse('Internal server error'));
  }
};

const updateUserRole = async (req, res) => {
  try {
    const { userId } = req.params;
    const { new_role } = req.body;

    if (!new_role || !['client', 'psychologist', 'admin', 'superadmin', 'finance'].includes(new_role)) {
      return res.status(400).json(
        errorResponse('Valid new role is required')
      );
    }

    // Nobody changes their own role (story 11.1, requirement 4; SB-13), as
    // PATCH /api/superadmin/staff/:id/role already answers.
    if (req.user && String(req.user.id) === String(userId)) {
      return fail(res, 409, 'You cannot change your own role.', 'OWN_ROLE');
    }

    // CRITICAL FIX: TOCTOU protection - Re-verify admin role from DB before operation
    const { data: freshAdminUser } = await supabaseAdmin
      .from('users')
      .select('role')
      .eq('id', req.user.id)
      .single();

    if (!freshAdminUser || (freshAdminUser.role !== 'admin' && freshAdminUser.role !== 'superadmin')) {
      return res.status(403).json(
        errorResponse('Privilege revoked. Admin access required.')
      );
    }

    // Only a superadmin makes someone an admin or a superadmin (SB-13): an admin could make
    // anyone, themselves included, a superadmin. Checked against the fresh row above.
    if (['admin', 'superadmin'].includes(new_role) && freshAdminUser.role !== 'superadmin') {
      return fail(res, 403, 'Only a superadmin can grant the admin or superadmin role.', 'FORBIDDEN');
    }

    // Check if user exists
    // Use supabaseAdmin to bypass RLS (admin endpoint, proper auth already checked)
    const { data: user } = await supabaseAdmin
      .from('users')
      .select('role, email')
      .eq('id', userId)
      .single();

    if (!user) {
      return res.status(404).json(
        errorResponse('User not found')
      );
    }

    // Prevent changing superadmin role
    if (user.role === 'superadmin') {
      return res.status(403).json(
        errorResponse('Cannot change superadmin role')
      );
    }

    // Update user role
    // Use supabaseAdmin to bypass RLS (admin endpoint, proper auth already checked)
    const { data: updatedUser, error } = await supabaseAdmin
      .from('users')
      .update({
        role: new_role,
        updated_at: new Date().toISOString()
      })
      .eq('id', userId)
      .select('id, email, role, updated_at')
      .single();

    if (error) {
      console.error('Update user role error:', error);
      return res.status(500).json(
        errorResponse('Failed to update user role')
      );
    }

    // Audit log the role change
    const auditLogger = require('../utils/auditLogger');
    await auditLogger.logRequest(req, AUDIT.UPDATE_USER_ROLE, 'user', userId, {
      oldRole: user.role,
      newRole: new_role,
      targetUserEmail: user.email
    });
    // A staff member's role change also gets the Roles-and-access audit row (resource 'staff'),
    // so it shows in their History on /admin/roles like PATCH /api/superadmin/staff/:id/role.
    const { STAFF_USER_ROLES } = require('../utils/staffRoles');
    if (user.role !== new_role && (STAFF_USER_ROLES.includes(user.role) || STAFF_USER_ROLES.includes(new_role))) {
      await logChanges(req, res, 'staff', userId, [change('role', user.role, new_role)]);
    }

    // The new role applies on their next request, not after the 60 s auth cache expires.
    require('../utils/cache').globalCache.delete(`auth_user:${userId}`);

    // If role is being changed to/from admin, revoke all user tokens for security
    if (user.role === 'admin' || new_role === 'admin' || user.role === 'superadmin' || new_role === 'superadmin') {
      const tokenRevocationService = require('../utils/tokenRevocation');
      await tokenRevocationService.revokeUserTokens(userId);
      console.log(`🔒 Revoked all tokens for user ${userId} due to role change`);
    }

    res.json(
      successResponse(updatedUser, 'User role updated successfully')
    );

  } catch (error) {
    console.error('Update user role error:', error);
    res.status(500).json(
      errorResponse('Internal server error while updating user role')
    );
  }
};

const deactivateUser = async (req, res) => {
  try {
    const { userId } = req.params;
    const { reason } = req.body;
    const auditLogger = require('../utils/auditLogger');
    const tokenRevocationService = require('../utils/tokenRevocation');

    // CRITICAL FIX: TOCTOU protection - Re-verify admin role from DB before operation
    const { data: freshAdminUser } = await supabaseAdmin
      .from('users')
      .select('role')
      .eq('id', req.user.id)
      .single();

    if (!freshAdminUser || (freshAdminUser.role !== 'admin' && freshAdminUser.role !== 'superadmin')) {
      return res.status(403).json(
        errorResponse('Privilege revoked. Admin access required.')
      );
    }

    // Check if user exists
    // Use supabaseAdmin to bypass RLS (admin endpoint, proper auth already checked)
    const { data: user } = await supabaseAdmin
      .from('users')
      .select('role, email')
      .eq('id', userId)
      .single();

    if (!user) {
      return res.status(404).json(
        errorResponse('User not found')
      );
    }

    // Prevent deactivating superadmin
    if (user.role === 'superadmin') {
      return res.status(403).json(
        errorResponse('Cannot deactivate superadmin')
      );
    }

    // Revoke all tokens for the deactivated user
    await tokenRevocationService.revokeUserTokens(userId);

    // Deactivate user: set is_active false so auth can reject revoked tokens
    // Use supabaseAdmin to bypass RLS (admin endpoint, proper auth already checked)
    const { data: updatedUser, error } = await supabaseAdmin
      .from('users')
      .update({
        is_active: false,
        updated_at: new Date().toISOString()
      })
      .eq('id', userId)
      .select('id, email, role, is_active, updated_at')
      .single();

    if (error) {
      console.error('Deactivate user error:', error);
      return res.status(500).json(
        errorResponse('Failed to deactivate user')
      );
    }

    // Audit log the deactivation
    await auditLogger.logRequest(req, AUDIT.DEACTIVATE_USER, 'user', userId, {
      reason: reason || 'No reason provided',
      targetUserEmail: user.email,
      targetUserRole: user.role
    });

    res.json(
      successResponse(updatedUser, 'User deactivated successfully')
    );

  } catch (error) {
    console.error('Deactivate user error:', error);
    res.status(500).json(
      errorResponse('Internal server error while deactivating user')
    );
  }
};

const getPlatformStats = async (req, res) => {
  try {
    const start_date = req.query.start_date;
    const end_date = req.query.end_date;

    // Today in IST calendar (matches the finance dashboards)
    const today = getCalendarYmdInTimeZone(new Date().toISOString(), 'Asia/Kolkata');

    const bookingTimeCol = await getBookingTimeColumnKey(supabaseAdmin);

    const sessionsNoFreeSelect = () =>
      supabaseAdmin.from('sessions').select('id', { count: 'exact', head: true })
        .neq('session_type', 'free_assessment')
        .neq('status', 'cancelled'); // Exclude soft-deleted sessions

    // Rule (matches finance/therapist dashboards):
    //   • Total bookings  → booking_created_at in range  (when the booking was made)
    //   • Status-based   → scheduled_date in range       (which sessions are in this period)
    //   • Cancelled      → booking_created_at in range   (cancellation is a booking event)
    /** Date-filter by booking creation date (used by Total Bookings and Cancelled). */
    const applyBookingDayRange = (q) => {
      let x = q;
      if (start_date) x = x.gte(bookingTimeCol, `${start_date}T00:00:00.000+05:30`);
      if (end_date) x = x.lte(bookingTimeCol, `${end_date}T23:59:59.999+05:30`);
      return x;
    };

    /** Date-filter by scheduled_date (used by Upcoming / Completed / Rescheduled / NoShow). */
    const applyScheduledDayRange = (q) => {
      let x = q;
      if (start_date) x = x.gte('scheduled_date', start_date);
      if (end_date) x = x.lte('scheduled_date', end_date);
      return x;
    };

    const scopedSessions = applyBookingDayRange(sessionsNoFreeSelect());

    // Count clients & psychologists unchanged (lifetime); session metrics respect date range when provided.
    const [clientsCount, psychologistsCount, sessionsCountAgg] = await Promise.all([
      supabaseAdmin.from('clients').select('id', { count: 'exact', head: true }),
      supabaseAdmin.from('psychologists').select('id', { count: 'exact', head: true }),
      start_date || end_date ? scopedSessions : sessionsNoFreeSelect(),
    ]);

    /** Count sessions by status, filtered by scheduled_date (in-range == happening this month). */
    const countByScheduledDate = async (build) => {
      const base = sessionsNoFreeSelect();
      let q = build(base);
      q = applyScheduledDayRange(q);
      const { count } = await q;
      return count ?? 0;
    };

    // Cancelled — own base query (default base excludes cancelled), filtered by booking_created_at
    const countCancelled = async () => {
      let q = supabaseAdmin
        .from('sessions')
        .select('id', { count: 'exact', head: true })
        .neq('session_type', 'free_assessment')
        .eq('status', 'cancelled');
      if (start_date) q = q.gte('booking_created_at', `${start_date}T00:00:00.000+05:30`);
      if (end_date)   q = q.lte('booking_created_at', `${end_date}T23:59:59.999+05:30`);
      const { count } = await q;
      return count ?? 0;
    };

    const [
      completedN,
      rescheduledN,
      pendingN,
      noShowN,
      upcomingN,
      cancelledN,
    ] = await Promise.all([
      // Completed sessions whose scheduled_date is in range
      countByScheduledDate((b) => b.eq('status', 'completed')),
      // Rescheduled sessions whose (new) scheduled_date is in range
      countByScheduledDate((b) => b.eq('status', 'rescheduled')),
      // Pending = booked/rescheduled whose scheduled_date already passed (within range)
      countByScheduledDate((b) => b.in('status', ['booked', 'scheduled', 'rescheduled', 'reschedule_requested', 'confirmed']).lt('scheduled_date', today)),
      // No-show sessions whose scheduled_date is in range
      countByScheduledDate((b) => b.in('status', ['no_show', 'noshow'])),
      // Upcoming = booked/rescheduled whose scheduled_date is in range and not yet past
      countByScheduledDate((b) => b.in('status', ['booked', 'rescheduled']).gte('scheduled_date', today)),
      countCancelled(),
    ]);

    const bookingStatuses = {
      upcoming: upcomingN,
      rescheduled: rescheduledN,
      pending: pendingN,
      completed: completedN,
      noShow: noShowN,
      cancelled: cancelledN,
    };

    return res.json(successResponse({
      totalUsers: clientsCount.count || 0,
      totalClients: clientsCount.count || 0,
      totalPsychologists: psychologistsCount.count || 0,
      totalDoctors: psychologistsCount.count || 0,
      totalSessions: sessionsCountAgg.count || 0,
      totalBookings: sessionsCountAgg.count || 0,
      bookingStatuses,
    }));
  } catch (error) {
    console.error('Error getting platform stats:', error);
    return res.status(500).json(errorResponse('Internal server error'));
  }
};

const searchUsers = async (req, res) => {
  try {
    // HIGH-RISK FIX: Parameter pollution defense - normalize query params (reject arrays)
    const normalizeParam = (param) => {
      if (Array.isArray(param)) {
        return null; // Reject arrays
      }
      return param;
    };

    const searchQuery = normalizeParam(req.query.query);
    const page = normalizeParam(req.query.page) || 1;
    const limit = normalizeParam(req.query.limit) || 10;
    const role = normalizeParam(req.query.role);

    if (Array.isArray(req.query.query) || Array.isArray(req.query.role)) {
      return res.status(400).json(
        errorResponse('Invalid query parameters. Arrays not allowed.')
      );
    }

    if (!searchQuery) {
      return res.status(400).json(
        errorResponse('Search query is required')
      );
    }

    // Use supabaseAdmin to bypass RLS (admin endpoint, proper auth already checked)
    let supabaseQuery = supabaseAdmin
      .from('users')
      .select(`
        id,
        email,
        role,
        profile_picture_url,
        created_at,
        updated_at
      `, { count: 'exact' });

    // Filter by role if provided
    if (role) {
      supabaseQuery = supabaseQuery.eq('role', role);
    }

    // Filter by search query using database-level filtering
    if (searchTerm(searchQuery)) {
      supabaseQuery = supabaseQuery.or(ilikeAny(['email', 'role'], searchTerm(searchQuery)));
    }

    // Add pagination at database level
    const { from, to } = require('../utils/listPaging').pageOf({ page, limit });
    supabaseQuery = supabaseQuery.order('created_at', { ascending: false }).order('id').range(from, to);

    const { data: users, error, count } = await supabaseQuery;

    if (error) {
      console.error('Search users error:', error);
      return res.status(500).json(
        errorResponse('Failed to search users')
      );
    }

    res.json(
      successResponse({
        users: users || [],
        pagination: {
          page: parseInt(page),
          limit: parseInt(limit),
          total: count || 0
        }
      })
    );

  } catch (error) {
    console.error('Search users error:', error);
    res.status(500).json(
      errorResponse('Internal server error while searching users')
    );
  }
};

const getRecentUsers = async (req, res) => {
  try {
    let q = supabaseAdmin.from('users').select('id, email, name, created_at').order('created_at', { ascending: false }).limit(10);
    if (req.clientsOnly) q = q.eq('role', 'client'); // non-admins: client logins only (staffRoles.clientsOnly)
    const { data } = await q;
    return res.json(successResponse(data || []));
  } catch (error) {
    return res.status(500).json(errorResponse('Internal server error'));
  }
};

const getRecentBookings = async (req, res) => {
  try {
    // With the client and therapist, so the admin dashboard's Recent Activity can name them.
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 10, 1), 50);
    const { data, error } = await supabaseAdmin
      .from('sessions')
      .select(`*,
        client:clients(id, first_name, last_name, child_name),
        psychologist:psychologists!sessions_psychologist_id_fkey(id, first_name, last_name)`)
      .order('created_at', { ascending: false })
      .limit(limit);
    if (error) throw error;
    await require('../utils/attachSessionMinutes').attachSessionMinutes(data || []);
    return res.json(successResponse(data || []));
  } catch (error) {
    return res.status(500).json(errorResponse('Internal server error'));
  }
};

/** How a therapist sees clients (tag_options kind 'mode'). Online is the default. */
const SESSION_MODES = ['online', 'offline'];
const cleanSessionModes = (input) => {
  const given = Array.isArray(input) ? input : [];
  const modes = SESSION_MODES.filter((m) => given.includes(m));
  return modes.length ? modes : ['online'];
};

const getAllPsychologists = async (req, res) => {
  try {
    let data = null;
    let error = null;

    // Primary sort for environments that have display_order.
    ({ data, error } = await supabaseAdmin
      .from('psychologists')
      .select('*')
      .order('display_order', { ascending: true, nullsLast: true }));

    // Fallback for DBs where display_order column does not exist.
    if (error && String(error.message || '').includes('display_order')) {
      console.warn('display_order column missing; falling back to first_name ordering for psychologists list');
      ({ data, error } = await supabaseAdmin
        .from('psychologists')
        .select('*')
        .order('first_name', { ascending: true }));
    }

    if (error) {
      console.error('Error fetching psychologists:', error);
      return res.status(500).json(errorResponse('Failed to fetch psychologists'));
    }
    
    // Transform data to include name field for easier frontend consumption
    const transformedData = (data || []).map(psychologist => {
      const firstName = psychologist.first_name || '';
      const lastName = psychologist.last_name || '';
      const fullName = `${firstName} ${lastName}`.trim() || psychologist.email?.split('@')[0] || 'No Name';
      
      // Ops / HR / Marketing / Finance / Events read this list too: no password hash,
      // OAuth tokens or other secrets ever leave the server (helpers.withoutSecrets).
      const { google_calendar_credentials, ...rest } = psychologist;
      const safePsychologist = require('../utils/helpers').withoutSecrets(rest);

      return {
        ...safePsychologist,
        name: fullName,
        psychologist_id: psychologist.id, // Add psychologist_id for compatibility
        id: psychologist.id,
        google_calendar_connected: !!google_calendar_credentials
      };
    });
    
    console.log(`✅ [ADMIN] Fetched ${transformedData.length} psychologists`);
    return res.json(successResponse(transformedData));
  } catch (error) {
    console.error('Error in getAllPsychologists:', error);
    return res.status(500).json(errorResponse('Internal server error'));
  }
};

const getPsychologistBookingDetails = async (req, res) => {
  try {
    const { psychologistId } = req.params;
    const {
      page = 1,
      limit = 100,
      status = 'all',
      dateFrom,
      dateTo,
    } = req.query || {};

    if (!psychologistId) {
      return res.status(400).json(errorResponse('Psychologist ID is required'));
    }

    const parsedPage = Math.max(parseInt(page, 10) || 1, 1);
    const parsedLimit = Math.min(Math.max(parseInt(limit, 10) || 100, 1), 300);
    const from = (parsedPage - 1) * parsedLimit;
    const to = from + parsedLimit - 1;

    const { data: psychologist, error: psychologistError } = await supabaseAdmin
      .from('psychologists')
      .select('id, first_name, last_name, email, phone')
      .eq('id', psychologistId)
      .maybeSingle();

    if (psychologistError) {
      console.error('Get psychologist booking details: psychologist fetch error:', psychologistError);
      return res.status(500).json(errorResponse('Failed to fetch psychologist'));
    }

    if (!psychologist) {
      return res.status(404).json(errorResponse('Psychologist not found'));
    }

    const buildSessionsQuery = ({ countOnly = false } = {}) => {
      let query = supabaseAdmin
        .from('sessions')
        .select(
          countOnly
            ? 'id'
            : `
              *,
              client:clients(id, first_name, last_name, child_name, phone_number, user:users(email)),
              psychologist:psychologists!sessions_psychologist_id_fkey(id, first_name, last_name, email, phone)
            `,
          countOnly ? { count: 'exact', head: true } : { count: 'exact' }
        )
        .eq('psychologist_id', psychologistId);

      if (status && status !== 'all') {
        query = query.eq('status', status);
      }
      if (dateFrom) {
        query = query.gte('scheduled_date', dateFrom);
      }
      if (dateTo) {
        query = query.lte('scheduled_date', dateTo);
      }

      return query;
    };

    const { data: sessions, error, count } = await buildSessionsQuery()
      .order('scheduled_date', { ascending: false, nullsLast: true })
      .order('created_at', { ascending: false })
      .order('id')
      .range(from, to);

    if (error) {
      console.error('Get psychologist booking details: sessions fetch error:', error);
      return res.status(500).json(errorResponse('Failed to fetch psychologist bookings'));
    }

    const summaryRows = await fetchAll(() => supabaseAdmin
      .from('sessions')
      .select('id, status, price, amount, session_type, session_count, package_group_id, package_session_number')
      .eq('psychologist_id', psychologistId)
      .order('id'));
    const normalizeStatus = (value) => String(value || '').toLowerCase();
    const completedStatuses = new Set(['completed']);
    const upcomingStatuses = new Set(['booked', 'scheduled', 'confirmed', 'rescheduled', 'reschedule_requested']);
    const voidStatuses = new Set(['cancelled', 'canceled', 'deleted', 'refunded']);
    const noShowStatuses = new Set(['no_show', 'no-show']);
    const moneyValue = (row) => {
      const value = row?.amount ?? row?.price ?? 0;
      const parsed = Number(value);
      return Number.isFinite(parsed) ? parsed : 0;
    };

    const summary = summaryRows.reduce((acc, row) => {
      const rowStatus = normalizeStatus(row.status);
      acc.total += 1;
      if (completedStatuses.has(rowStatus)) acc.completed += 1;
      if (upcomingStatuses.has(rowStatus)) acc.upcoming += 1;
      if (voidStatuses.has(rowStatus)) acc.void += 1;
      if (noShowStatuses.has(rowStatus)) acc.no_show += 1;
      acc.total_amount += moneyValue(row);
      if (completedStatuses.has(rowStatus)) acc.completed_amount += moneyValue(row);
      if (Number(row.session_count || 1) > 1 || row.package_group_id || row.package_session_number) {
        acc.package_sessions += 1;
      }
      return acc;
    }, {
      total: 0,
      completed: 0,
      upcoming: 0,
      void: 0,
      no_show: 0,
      package_sessions: 0,
      total_amount: 0,
      completed_amount: 0,
    });

    const doctorName = `${psychologist.first_name || ''} ${psychologist.last_name || ''}`.trim() || psychologist.email;
    await require('../utils/attachSessionMinutes').attachSessionMinutes(sessions || []);

    return res.json(successResponse({
      psychologist: {
        ...psychologist,
        name: doctorName,
      },
      bookings: sessions || [],
      summary,
      pagination: {
        page: parsedPage,
        limit: parsedLimit,
        total: count || 0,
        totalPages: Math.ceil((count || 0) / parsedLimit),
      },
    }));
  } catch (error) {
    console.error('Error in getPsychologistBookingDetails:', error);
    return res.status(500).json(errorResponse('Internal server error'));
  }
};

const createPsychologist = async (req, res) => {
  try {
    // The body holds the initial password, email, phone and names: never logged (SB-14).
    console.log('=== createPsychologist function called ===');
    let { 
      email, 
      password, 
      first_name, 
      last_name, 
      phone, 
      ug_college, 
      pg_college, 
      mphil_college,
      phd_college, 
      area_of_expertise, 
      description,
      card_intro,
      designation,
      experience_years, 
      availability,
      packages, // New field for dynamic packages
      price, // Individual session price
      cover_image_url, // Doctor's profile image
      personality_traits, // NEW: array of strings like ['Happy','Energetic']
      display_order, // Display order for sorting
      faq_question_1,
      faq_answer_1,
      faq_question_2,
      faq_answer_2,
      faq_question_3,
      faq_answer_3,
      psychiatrist_15min_price,
      psychiatrist_30min_price,
      specialist_category,
      child_specialist_pricing,
      better_parent_pricing,
      session_modes
    } = req.body;

    // Keep email as-is (don't normalize dots away)
    if (typeof email === 'string') {
      email = email.trim().toLowerCase();
    }
    // A therapist needs a name and a real email (an empty body used to create a blank login).
    if (!email || !isValidEmail(String(email)) || !String(first_name || '').trim()) {
      return res.status(400).json(errorResponse('A first name and a valid email are needed.'));
    }
    const { priceBelowZero, refusePrice } = require('../utils/priceBelowZero');
    if (priceBelowZero(req.body)) return refusePrice(res);
    // A random one-time password per new therapist, shown once to whoever created the
    // login (it used to be one fixed password, written in this file, for every therapist).
    // They change it with "Forgot password".
    password = require('../utils/makePassword').makePassword();

    // Hash password
    const hashedPassword = await hashPassword(password);

    const isPsychiatrist = (designation || '').toLowerCase().includes('psychiatrist');

    // Price is OPTIONAL when creating a doctor — only name, email and phone are required.
    // If provided it must be a positive number; if omitted it defaults to 0 (unset) and the
    // admin can set the real price later via edit. Defaulting to 0 (not null) avoids any
    // NOT NULL constraint on psychologists.individual_session_price / packages.price.
    let individualSessionPrice = 0;
    if (price !== undefined && price !== null && String(price).trim() !== '') {
      const parsedPrice = parseInt(price, 10);
      if (Number.isNaN(parsedPrice) || parsedPrice < 0) {
        return res.status(400).json(
          errorResponse('If provided, individual session price must be a valid non-negative number.')
        );
      }
      individualSessionPrice = parsedPrice;
    }

    const specialistCategoryValue =
      specialist_category === 'child_specialist' || specialist_category === 'better_parent'
        ? specialist_category
        : null;

    // Create psychologist directly in psychologists table (standalone) - after validation passes.
    // NOTE: only insert columns that actually exist on the psychologists table. Individual
    // session price is NOT a column here — it's stored on the linked `packages` row below.
    // Optional fields (college/faq/personality/display_order/psychiatrist pricing/etc.) are
    // not columns on this table and are intentionally omitted.
    const psychInsert = {
      email,
      password_hash: hashedPassword,
      first_name,
      last_name,
      phone,
      area_of_expertise: area_of_expertise || null,
      description: description || null,
      card_intro: card_intro?.trim() || null,
      designation: designation?.trim() || null,
      experience_years: experience_years || 0,
      cover_image_url: cover_image_url || null,
      session_modes: cleanSessionModes(session_modes),
    };
    // child_specialist_pricing exists on the table — include it only when provided.
    if (child_specialist_pricing != null) {
      psychInsert.child_specialist_pricing = child_specialist_pricing;
    }

    const { row: psychologist, taken, error: psychologistError } = await makeLogin('psychologists', psychInsert);
    if (taken === 'psychologists') return res.status(400).json(errorResponse('Psychologist with this email already exists'));
    if (taken) return res.status(409).json(errorResponse('That email already has a Koott login. One email, one role.'));

    if (psychologistError) {
      console.error('Psychologist creation error:', psychologistError);
      const createMsg = String(psychologistError.message || '').toLowerCase();
      if (psychologistError.code === '23505' || createMsg.includes('duplicate') || createMsg.includes('unique')) {
        return res.status(400).json(
          errorResponse('Psychologist with this email already exists')
        );
      }
      return res.status(500).json(
        errorResponse('Failed to create psychologist')
      );
    }

    // NOTE: packages table has no discount_percentage column — do not insert it.
    const individualSession = {
      psychologist_id: psychologist.id,
      package_type: 'individual',
      name: 'Single Session',
      description: 'One therapy session',
      session_count: 1,
      price: individualSessionPrice,
    };

    const { error: individualSessionError } = await supabaseAdmin
      .from('packages')
      .insert([individualSession]);

    if (individualSessionError) {
      console.error('❌ Error creating individual session package:', individualSessionError);
      const { error: deleteError } = await supabaseAdmin
        .from('psychologists')
        .delete()
        .eq('id', psychologist.id);

      if (deleteError) {
        console.error('❌ Error rolling back psychologist creation:', deleteError);
      } else {
        console.log('✅ Rolled back psychologist creation due to package creation failure');
      }

      return res.status(500).json(
        errorResponse('Failed to create individual session package')
      );
    }
    console.log('✅ Individual session package created');

    // Create dynamic packages for the psychologist based on admin selection
    if (packages && Array.isArray(packages) && packages.length > 0) {
      try {
        console.log('📦 Creating custom packages:', packages);
        
        // NOTE: packages table has no discount_percentage column — do not insert it.
        const packageData = packages.map(pkg => ({
          psychologist_id: psychologist.id,
          package_type: pkg.package_type || `package_${pkg.session_count}`,
          name: pkg.name || `Package of ${pkg.session_count} Sessions`,
          description: pkg.description || `${pkg.session_count} therapy sessions${pkg.discount_percentage > 0 ? ` with ${pkg.discount_percentage}% discount` : ''}`,
          session_count: pkg.session_count,
          price: pkg.price,
        }));

        const { error: packagesError } = await supabaseAdmin
          .from('packages')
          .insert(packageData);

        if (packagesError) {
          console.error('Custom packages creation error:', packagesError);
          // Continue without packages if it fails
        } else {
          console.log('✅ Custom packages created successfully');
          console.log('   - Packages created:', packageData.length);
          packageData.forEach(pkg => {
            console.log(`     • ${pkg.name}: ${pkg.session_count} sessions, $${pkg.price}`);
          });
        }
      } catch (packagesError) {
        console.error('Exception while creating custom packages:', packagesError);
        // Continue without packages if it fails
      }
    } else {
      console.log('📦 No packages specified - psychologist will have no packages initially');
    }

    // Set default availability (10 AM to 12 PM and 2 PM to 5 PM for 3 weeks)
    // This will only add dates that don't already exist
    try {
      const defaultAvailabilityService = require('../utils/defaultAvailabilityService');
      const defaultAvailResult = await defaultAvailabilityService.setDefaultAvailability(psychologist.id);
      if (defaultAvailResult.success) {
        console.log(`✅ Default availability set for psychologist ${psychologist.id}: ${defaultAvailResult.message}`);
      } else {
        console.warn(`⚠️ Failed to set default availability: ${defaultAvailResult.message}`);
      }
    } catch (defaultAvailError) {
      console.error('Error setting default availability:', defaultAvailError);
      // Continue even if default availability fails
    }

    // Handle custom availability if provided (allows doctors to remove/block slots).
    // Each item is one weekday's working hours ({ day, slots }); they replace the default
    // hours on every matching date inside the default 3-week window set up just above.
    if (availability && availability.length > 0) {
      try {
        const availabilityRecords = [];
        availability.forEach(item => {
          // Date-based items — { date, slots } or { date, timeSlots: { morning, noon, evening,
          // night } }, the shape DoctorModal builds and updatePsychologist reads — set that date.
          if (item?.date && /^\d{4}-\d{2}-\d{2}$/.test(item.date)) {
            const dateSlots = Array.isArray(item.slots) ? item.slots : [
              ...(item.timeSlots?.morning || []),
              ...(item.timeSlots?.noon || []),
              ...(item.timeSlots?.evening || []),
              ...(item.timeSlots?.night || [])
            ];
            if (dateSlots.length > 0) {
              availabilityRecords.push({ psychologist_id: psychologist.id, date: item.date, time_slots: dateSlots });
            }
            return;
          }
          // Only save if there are actual time slots
          if (!Array.isArray(item?.slots) || item.slots.length === 0) return;
          const dates = getAvailabilityDatesForDay(item.day, DEFAULT_AVAILABILITY_DAYS);
          if (dates.length === 0) {
            console.warn(`⚠️ Custom availability: unrecognised day "${item.day}" — skipped`);
          }
          dates.forEach(dateString => {
            availabilityRecords.push({
              psychologist_id: psychologist.id,
              date: dateString,
              time_slots: item.slots // Direct array of time strings as expected by validation
            });
          });
        });

        if (availabilityRecords.length > 0) {
          // One upsert for every date (story 13.4c, CH-18; was a select and a write per date).
          await require('../utils/availabilityRows').saveAvailabilityRows(availabilityRecords);
        }
      } catch (availabilityError) {
        console.error('Exception while creating custom availability:', availabilityError);
        // Continue without custom availability if it fails
      }
    }

    res.status(201).json(
      successResponse({
        tempPassword: password,
        psychologist: {
          id: psychologist.id,
          email: psychologist.email,
          first_name: psychologist.first_name,
          last_name: psychologist.last_name,
          phone: psychologist.phone,
          ug_college: psychologist.ug_college,
          pg_college: psychologist.pg_college,
          mphil_college: psychologist.mphil_college,
          phd_college: psychologist.phd_college,
          area_of_expertise: psychologist.area_of_expertise,
          description: psychologist.description,
          experience_years: psychologist.experience_years
        }
      }, 'Psychologist created successfully')
    );

  } catch (error) {
    if (answeredBusy(error, res)) return undefined;
    console.error('Create psychologist error:', error);
    res.status(500).json(
      errorResponse('Internal server error while creating psychologist')
    );
  }
};

const updatePsychologist = async (req, res) => {
  try {
    const { psychologistId } = req.params;
    const updateData = req.body;

    const { priceBelowZero, refusePrice } = require('../utils/priceBelowZero');
    if (priceBelowZero(updateData)) return refusePrice(res);

    console.log('📝 [ADMIN] Updating psychologist:', psychologistId);
    console.log('📦 [ADMIN] Update data keys:', Object.keys(updateData));

    // Get psychologist profile
    const { data: psychologist, error: psychologistError } = await supabaseAdmin
      .from('psychologists')
      .select('*')
      .eq('id', psychologistId)
      .single();

    if (psychologistError || !psychologist) {
      return res.status(404).json(
        errorResponse('Psychologist not found')
      );
    }

    // Remove fields that are not in the psychologists table
    // Capture password separately so we can update the linked user record
    // Also remove deletePackages flag (it's not a database column, just a control flag)
    const { price, availability, packages, password, deletePackages, ...psychologistUpdateData } = updateData;
    
    // Explicitly remove deletePackages if it somehow got through (safety check)
    delete psychologistUpdateData.deletePackages;
    // Never through this form: the stored passwords, and what ties the row to another login. With
    // them an admin could take over a superadmin's sign-in (story 5.10).
    ['id', 'password_hash', 'private_note_password_hash', 'user_id', 'google_id'].forEach((key) => { delete psychologistUpdateData[key]; });

    const newPassword = typeof password === 'string' && password.trim() ? password : null;
    const newEmail = typeof psychologistUpdateData.email === 'string' && psychologistUpdateData.email.trim().toLowerCase() !== String(psychologist.email || '').trim().toLowerCase()
      ? psychologistUpdateData.email.trim().toLowerCase() : null;
    // Saved on its own, below: a new email also ends the ways in from before it.
    delete psychologistUpdateData.email;
    const account = { table: 'psychologists', row: psychologist };
    // Refused before anything is saved.
    if ((newPassword || newEmail) && await higherRole(req, account)) return HIGHER_ROLE(res);
    if (newPassword) {
      const passwordErrors = await newPasswordErrorsFor(account, newPassword, [newEmail]);
      if (passwordErrors.length) return res.status(400).json(errorResponse('Password does not meet requirements', passwordErrors));
    }
    if (newEmail) {
      const holder = await findSignInAccount(newEmail);
      if (holder && holder.row.id !== psychologist.id && holder.row.id !== psychologist.user_id) {
        return res.status(400).json(errorResponse('That email already has a Koott login. One email, one role.'));
      }
    }
    
    // Convert display_order to integer if provided
    if (psychologistUpdateData.display_order !== undefined) {
      psychologistUpdateData.display_order = psychologistUpdateData.display_order ? parseInt(psychologistUpdateData.display_order) : null;
    }

    if (psychologistUpdateData.session_modes !== undefined) {
      psychologistUpdateData.session_modes = cleanSessionModes(psychologistUpdateData.session_modes);
    }

    // The voice intro and the concern lines (story 3.13, requirement 2; migration 0048): an
    // https:// link (or the upload's own Supabase link) or empty → null, and text or empty → null.
    // A database without 0048 has neither column: an empty value is then left out, not written.
    // Qualifications (0054; 18 Dec design update D0.1, F2): { roles: [], degrees: [] } or null,
    // checked and spelled canonically by utils/qualifications.
    for (const [field, check] of [['voice_intro_url', voiceIntroUrlInput], ['concern_lines', concernLinesInput], ['qualifications', qualificationsInput]]) {
      if (psychologistUpdateData[field] === undefined) continue;
      const checked = check(psychologistUpdateData[field]);
      if (checked.error) return fail(res, 400, checked.error, { code: 'INVALID_THERAPIST_FIELD', field });
      if (checked.value === null && !(field in psychologist)) delete psychologistUpdateData[field];
      else psychologistUpdateData[field] = checked.value;
    }

    // Each package's validity (story 3.14, requirement 2; A3): a whole number of days from 1 to
    // 730, or empty → null; anything else answers 400 before anything is saved. A package sent
    // without the key keeps its stored validity.
    const packageValidity = new Map();
    if (Array.isArray(packages)) {
      for (const pkg of packages) {
        if (!pkg || typeof pkg !== 'object' || !Object.prototype.hasOwnProperty.call(pkg, 'validity_days')) continue;
        const checked = parseValidityDays(pkg.validity_days);
        if (checked.error) return fail(res, 400, checked.error, { code: 'INVALID_THERAPIST_FIELD', field: 'validity_days' });
        packageValidity.set(pkg, checked.value);
      }
    }

    // Remove only undefined values from update data (preserve null for intentional field clearing)
    Object.keys(psychologistUpdateData).forEach(key => {
      if (psychologistUpdateData[key] === undefined) {
        delete psychologistUpdateData[key];
      }
    });

    // Only update fields that have actually changed (compare with existing values)
    const optimizedUpdateData = {};
    Object.keys(psychologistUpdateData).forEach(key => {
      const newValue = psychologistUpdateData[key];
      const existingValue = psychologist[key];
      
      // Compare values (handle different types)
      if (newValue !== existingValue) {
        // Special handling for arrays/objects (convert to JSON for comparison)
        if (Array.isArray(newValue) || Array.isArray(existingValue)) {
          if (JSON.stringify(newValue) !== JSON.stringify(existingValue)) {
            optimizedUpdateData[key] = newValue;
          }
        } else if (typeof newValue === 'object' && typeof existingValue === 'object' && newValue !== null && existingValue !== null) {
          if (JSON.stringify(newValue) !== JSON.stringify(existingValue)) {
            optimizedUpdateData[key] = newValue;
          }
        } else {
          optimizedUpdateData[key] = newValue;
        }
      }
    });

    // Only update psychologist profile if there are fields to update
    let updatedPsychologist = psychologist; // Default to existing psychologist data
    const place = newPassword ? takePlace(res) : null; // before anything is saved: a full line saves nothing
    if (newEmail) {
      const moved = await setEmailByStaff(req, account, newEmail);
      if (moved.reason === 'role') return HIGHER_ROLE(res);
      if (moved.reason === 'taken') return res.status(400).json(errorResponse('That email already has a Koott login. One email, one role.'));
      if (!moved.ok) return res.status(500).json(errorResponse('Failed to update psychologist profile'));
      updatedPsychologist = { ...psychologist, email: newEmail };
    }
    
    // Check if there are any fields to update (besides updated_at)
    const hasFieldsToUpdate = Object.keys(optimizedUpdateData).length > 0;

    if (hasFieldsToUpdate) {
      // Add updated_at timestamp
      optimizedUpdateData.updated_at = new Date().toISOString();
      
      // Update psychologist profile
      const { data: updatedData, error: updateError } = await supabaseAdmin
        .from('psychologists')
        .update(optimizedUpdateData)
        .eq('id', psychologistId)
        .select('*')
        .single();

      if (updateError) {
        console.error('Update psychologist error:', updateError);
        const updateMsg = String(updateError.message || '').toLowerCase();
        if (updateError.code === '23505' || updateMsg.includes('duplicate') || updateMsg.includes('unique')) {
          return res.status(400).json(
            errorResponse('Psychologist with this email already exists')
          );
        }
        // If error is PGRST116 (0 rows), it means the update didn't affect any rows
        // This can happen if the update data is invalid or the row doesn't exist
        if (updateError.code === 'PGRST116') {
          console.error('Update returned 0 rows - psychologist may not exist or update data is invalid');
          return res.status(404).json(
            errorResponse('Psychologist not found or update data is invalid')
          );
        }
        return res.status(500).json(
          errorResponse('Failed to update psychologist profile')
        );
      }
      
      if (updatedData) {
        updatedPsychologist = updatedData;
      }
    } else {
      console.log('No psychologist profile fields to update, skipping profile update');
    }

    // In every table at once, and their earlier sign-ins end; or not at all, and staff are told.
    if (newPassword) {
      const set = await setByStaff(req, { table: 'psychologists', row: { ...psychologist, email: updatedPsychologist.email } }, newPassword, place);
      if (set.reason === 'role') return HIGHER_ROLE(res);
      if (!set.ok) {
        return fail(res, 500, 'The details were saved, but the new password was not. The old password still works. Please try again.', 'PASSWORD_NOT_SET');
      }
    }

    // Handle individual price by storing it in the dedicated field
    if (price !== undefined) {
      console.log('💰 Individual price provided:', price);
      console.log('💰 Psychologist ID:', psychologistId);
      console.log('💰 Price type:', typeof price);
      console.log('💰 Parsed price:', parseInt(price));
      
      try {
        // Store price in the dedicated individual_session_price field (as integer)
        const { error: priceUpdateError } = await supabaseAdmin
          .from('psychologists')
          .update({ individual_session_price: parseInt(price) })
          .eq('id', psychologistId);

        if (priceUpdateError) {
          console.error('❌ Error updating individual_session_price:', priceUpdateError);
        } else {
          console.log('✅ Individual session price updated successfully');
          // Update the local copy for response
          updatedPsychologist.individual_session_price = parseInt(price);
        }
      } catch (priceError) {
        console.error('❌ Exception during price update:', priceError);
        // Continue even if price update fails
      }
    }

    // Handle packages if provided
    if (updateData.packages && Array.isArray(updateData.packages)) {
      try {
        // Get existing packages for this psychologist
        const { data: existingPackages } = await supabaseAdmin
          .from('packages')
          .select('id, package_type')
          .eq('psychologist_id', psychologistId);

        const existingPackageIds = (existingPackages || []).map(p => p.id);
        // A stored type that isn't a plain therapy pack (couple, psychiatry, Wix-era `package`)
        // is kept on update; plain `package_<n>` / `individual` rows are still typed from their
        // session count (story 3.14 follow-up, H68).
        const storedTypeById = new Map((existingPackages || []).map(p => [String(p.id), p.package_type]));

        // Delete packages if deletePackages flag is set
        if (updateData.deletePackages) {
          const packagesToKeep = updateData.packages
            .filter(pkg => pkg.id && !pkg.id.toString().startsWith('pkg-'))
            .map(pkg => pkg.id);
          
          const packagesToDelete = existingPackageIds.filter(id => !packagesToKeep.includes(id));
          
          if (packagesToDelete.length > 0) {
            await supabaseAdmin
              .from('packages')
              .delete()
              .eq('psychologist_id', psychologistId)
              .in('id', packagesToDelete);
            console.log(`✅ [ADMIN] Deleted ${packagesToDelete.length} packages`);
          }
        }

        // Process each package (create or update)
        for (const pkg of updateData.packages) {
          if (!pkg.name || !pkg.price || !pkg.sessions) continue;

          const storedType = pkg.id ? storedTypeById.get(String(pkg.id)) : undefined;
          const keepStoredType = typeof storedType === 'string' && storedType !== ''
            && !/^(package_\d+|individual)$/.test(storedType);
          const packageData = {
            psychologist_id: psychologistId,
            package_type: keepStoredType ? storedType : (pkg.sessions > 1 ? `package_${pkg.sessions}` : 'individual'),
            session_count: pkg.sessions,
            price: parseFloat(pkg.price),
            name: pkg.name,
            updated_at: new Date().toISOString()
          };
          if (packageValidity.has(pkg)) packageData.validity_days = packageValidity.get(pkg);

          // If package has an ID (not a temp ID), update it
          if (pkg.id && !pkg.id.toString().startsWith('pkg-')) {
            const { error: packageUpdateError } = await supabaseAdmin
              .from('packages')
              .update(packageData)
              .eq('id', pkg.id)
              .eq('psychologist_id', psychologistId);

            if (packageUpdateError) {
              console.error('❌ [ADMIN] Error updating package:', packageUpdateError);
            } else {
              console.log(`✅ [ADMIN] Updated package: ${pkg.id}`);
            }
          } else {
            // Create new package
            packageData.created_at = new Date().toISOString();
            const { error: packageCreateError } = await supabaseAdmin
              .from('packages')
              .insert([packageData]);

            if (packageCreateError) {
              console.error('❌ [ADMIN] Error creating package:', packageCreateError);
            } else {
              console.log(`✅ [ADMIN] Created new package for psychologist`);
            }
          }
        }
      } catch (packageError) {
        console.error('❌ [ADMIN] Error handling packages:', packageError);
        // Continue - package errors shouldn't block psychologist update
      }
    }

    // Handle availability if provided
    if (updateData.availability && Array.isArray(updateData.availability)) {
      try {
        // One read for every date, one update per distinct slot list, one insert (story 12.3,
        // CH-18; was a read and a write per date). A date given twice ends with its last
        // slots, as the per-date loop left it.
        const slotsByDate = new Map();
        for (const avail of updateData.availability) {
          if (!avail.date || !avail.timeSlots) continue;

          // Convert timeSlots object to array format
          const timeSlotsArray = [
            ...(avail.timeSlots.morning || []),
            ...(avail.timeSlots.noon || []),
            ...(avail.timeSlots.evening || []),
            ...(avail.timeSlots.night || [])
          ];

          if (timeSlotsArray.length === 0) continue;
          slotsByDate.delete(avail.date);
          slotsByDate.set(avail.date, timeSlotsArray);
        }

        const dates = [...slotsByDate.keys()];
        if (dates.length) {
          const { data: existingRows, error: daysError } = await supabaseAdmin
            .from('availability')
            .select('id, date, time_slots, is_available, updated_at')
            .eq('psychologist_id', psychologistId)
            .in('date', dates);
          if (daysError) throw daysError;
          // .single() per date treated two rows for a date as none: kept.
          const rowsByDate = new Map();
          (existingRows || []).forEach((r) => rowsByDate.set(r.date, [...(rowsByDate.get(r.date) || []), r.id]));
          const idByDate = new Map([...rowsByDate].filter(([, ids]) => ids.length === 1).map(([d, ids]) => [d, ids[0]]));

          // Hours that are booked, blocked or taken in the calendar stay (utils/dayHours.js)
          const { keepHidden, hiddenHours } = require('../utils/dayHours');
          if (existingRows?.length) {
            const hidden = await hiddenHours(psychologistId, dates);
            existingRows.forEach((r) => slotsByDate.set(r.date, keepHidden(r.time_slots, slotsByDate.get(r.date), (hour) => hidden(r.date, hour))));
          }

          const stamp = new Date().toISOString();
          const updates = new Map(); // JSON of the slots -> { time_slots, ids }
          const inserts = [];
          for (const [date, timeSlotsArray] of slotsByDate) {
            const existingId = idByDate.get(date);
            if (existingId) {
              const key = JSON.stringify(timeSlotsArray);
              if (!updates.has(key)) updates.set(key, { time_slots: timeSlotsArray, ids: [] });
              updates.get(key).ids.push(existingId);
            } else {
              inserts.push({
                psychologist_id: psychologistId,
                date,
                time_slots: timeSlotsArray,
                is_available: true,
                created_at: stamp,
                updated_at: stamp
              });
            }
          }
          for (const { time_slots, ids } of updates.values()) {
            await supabaseAdmin
              .from('availability')
              .update({ time_slots, is_available: true, updated_at: stamp })
              .in('id', ids);
          }
          if (inserts.length) {
            // If the one insert fails, each row on its own, as before, so one bad date does not
            // cost the others theirs.
            const { error: batchError } = await supabaseAdmin.from('availability').insert(inserts);
            if (batchError) {
              for (const row of inserts) await supabaseAdmin.from('availability').insert(row);
            }
          }
          // Written down, so an hour closed here is not given back when a session is cancelled
          const before = new Map((existingRows || []).map((r) => [r.date, r]));
          await require('../utils/slotEvents').recordSlotChanges([...slotsByDate].map(([date, after]) => {
            const old = before.get(date);
            return {
              psychologistId, date, after, before: old && old.is_available !== false ? old.time_slots || [] : [],
              actor: 'admin', actorId: req.user?.id || null, source: 'adminController.updatePsychologist', isNewDay: !old,
            };
          }));
        }
        console.log(`✅ [ADMIN] Updated availability for ${updateData.availability.length} dates`);
      } catch (availabilityError) {
        console.error('❌ [ADMIN] Error handling availability:', availabilityError);
        // Continue - availability errors shouldn't block psychologist update
      }
    }

    console.log('✅ [ADMIN] Psychologist updated successfully');
    return res.json(successResponse(updatedPsychologist, 'Psychologist updated successfully'));

  } catch (error) {
    if (answeredBusy(error, res)) return undefined;
    console.error('❌ [ADMIN] Error in updatePsychologist:', error);
    return res.status(500).json(errorResponse('Internal server error while updating psychologist'));
  }
};

const deletePsychologist = async (req, res) => {
  try {
    const { psychologistId } = req.params;

    // Check if psychologist exists
    const { data: psychologist, error: psychologistError } = await supabaseAdmin
      .from('psychologists')
      .select('id')
      .eq('id', psychologistId)
      .single();

    if (psychologistError || !psychologist) {
      return res.status(404).json(
        errorResponse('Psychologist not found')
      );
    }

    // Check for upcoming or active bookings before deletion
    const now = new Date();
    const { sessionStart } = require('../utils/sessionCancel');
    const today = require('../utils/istDate').todayIst(); // YYYY-MM-DD
    
    const { data: upcomingSessions, error: sessionsError } = await supabaseAdmin
      .from('sessions')
      .select('id, client_id, scheduled_date, scheduled_time, status')
      .eq('psychologist_id', psychologistId)
      .in('status', ['booked', 'confirmed'])
      .gte('scheduled_date', today);

    if (sessionsError) {
      console.error('Error checking upcoming sessions:', sessionsError);
      return res.status(500).json(
        errorResponse('Failed to check upcoming sessions')
      );
    }

    if (upcomingSessions && upcomingSessions.length > 0) {
      // Filter to only include sessions that are actually in the future
      const futureSessions = upcomingSessions.filter(session => {
        if (!session.scheduled_date || !session.scheduled_time) return false;
        const sessionDateTime = sessionStart(session);
        return sessionDateTime >= now;
      });

      if (futureSessions.length > 0) {
        const earliestSession = futureSessions.sort((a, b) => {
          return sessionStart(a) - sessionStart(b);
        })[0];
        return res.status(409).json(
          errorResponse(`Cannot delete psychologist: ${futureSessions.length} upcoming session(s) found. Earliest session: ${earliestSession.scheduled_date} ${earliestSession.scheduled_time}`)
        );
      }
    }

    // Delete availability records first
    const { error: deleteAvailabilityError } = await supabaseAdmin
      .from('availability')
      .delete()
      .eq('psychologist_id', psychologistId);

    if (deleteAvailabilityError) {
      console.error('Delete availability error:', deleteAvailabilityError);
      // Continue with deletion even if availability deletion fails
    }

    // Delete associated packages before deleting psychologist profile
    const { error: deletePackagesError } = await supabaseAdmin
      .from('packages')
      .delete()
      .eq('psychologist_id', psychologistId);

    if (deletePackagesError) {
      console.error('Delete packages error:', deletePackagesError);
      // Log error but continue with psychologist deletion
    } else {
      console.log('✅ Deleted associated packages for psychologist');
    }

    // Delete psychologist profile
    const { error: deleteProfileError } = await supabaseAdmin
      .from('psychologists')
      .delete()
      .eq('id', psychologistId);

    if (deleteProfileError) {
      console.error('Delete psychologist profile error:', deleteProfileError);
      return res.status(500).json(
        errorResponse('Failed to delete psychologist profile')
      );
    }

    // Invalidate frontend cache when psychologist is deleted
    const cacheInvalidationTimestamp = Date.now();
    console.log('🔄 Cache invalidation triggered for psychologist deletion:', cacheInvalidationTimestamp);

    res.json(
      successResponse({
        deleted: true,
        cache_invalidated: true,
        cache_timestamp: cacheInvalidationTimestamp
      }, 'Psychologist deleted successfully')
    );

  } catch (error) {
    console.error('Delete psychologist error:', error);
    res.status(500).json(
      errorResponse('Internal server error while deleting psychologist')
    );
  }
};

const updateAllPsychologistsAvailability = async (req, res) => {
  try {
    const defaultAvailabilityService = require('../utils/defaultAvailabilityService');
    const result = await defaultAvailabilityService.updateAllPsychologistsAvailability();
    if (result.success) {
      res.json(successResponse(result, `Updated ${result.updated} psychologists with default availability`));
    } else {
      res.status(500).json(errorResponse(result.message || 'Failed to update psychologists availability'));
    }
  } catch (error) {
    console.error('Error in updateAllPsychologistsAvailability endpoint:', error);
    res.status(500).json(errorResponse('Internal server error while updating psychologists availability'));
  }
};

const createUser = async (req, res) => {
  try {
    const body = req.body || {};
    // Accept both camelCase (frontend) and snake_case
    const email = body.email;
    const password = body.password;
    const first_name = body.first_name ?? body.firstName ?? null;
    const last_name = body.last_name ?? body.lastName ?? null;
    const phone_number = body.phone_number ?? body.phone ?? null;
    const child_name = body.child_name ?? body.childName ?? null;
    const child_age = body.child_age ?? body.childAge ?? null;

    if (!password || typeof password !== 'string' || password.trim() === '') {
      return res.status(400).json(errorResponse('Password is required'));
    }
    const passwordErrors = newPasswordErrors(password, [email]);
    if (passwordErrors.length) {
      return res.status(400).json(
        errorResponse('Password does not meet requirements', passwordErrors)
      );
    }

    // Check if user already exists
    const { data: existingUser } = await supabaseAdmin
      .from('users')
      .select('id')
      .eq('email', email)
      .single();

    if (existingUser) {
      return res.status(400).json(
        errorResponse('User with this email already exists')
      );
    }

    // Hash password
    const hashedPassword = await hashPassword(password);

    // Create user (use admin client to bypass RLS)
    const { row: user, taken, error: userError } = await makeLogin('users', { email, password_hash: hashedPassword, role: 'client' }, { ownWay: true });
    if (taken) return res.status(400).json(errorResponse('User with this email already exists'));

    if (userError) {
      console.error('User creation error:', userError);
      return res.status(500).json(
        errorResponse('Failed to create user account')
      );
    }

    // Create client profile (use admin client to bypass RLS)
    // first_name and last_name are NOT NULL in DB; use fallbacks when missing
    const firstNameForDb = (first_name != null && String(first_name).trim()) ? String(first_name).trim() : (email ? (email.split('@')[0] || 'Client') : 'Client');
    const lastNameForDb = (last_name != null && String(last_name).trim()) ? String(last_name).trim() : '';
    // child_name and child_age are NOT NULL in DB; use placeholders when admin leaves them blank (e.g. manual booking)
    const childNameForDb = (child_name && String(child_name).trim()) ? String(child_name).trim() : 'Not provided';
    const childAgeForDb = (child_age != null && child_age !== '') ? Number(child_age) : 0;
    const { data: client, error: clientError } = await supabaseAdmin
      .from('clients')
      .insert([{
        user_id: user.id,
        first_name: firstNameForDb,
        last_name: lastNameForDb,
        phone_number: phone_number || null,
        child_name: childNameForDb,
        child_age: childAgeForDb
      }])
      .select('*')
      .single();

    if (clientError) {
      console.error('Client profile creation error:', clientError);
      // Delete user if profile creation fails
      await supabaseAdmin.from('users').delete().eq('id', user.id);
      return res.status(500).json(
        errorResponse('Failed to create client profile')
      );
    }

    console.log('✅ Client created:', {
      userId: user.id,
      clientId: client.id,
      email: user.email
    });

    res.status(201).json(
      successResponse({
        user: {
          id: user.id,
          email: user.email,
          role: user.role,
          profile: client  // Contains client.id
        }
      }, 'Client created successfully')
    );

  } catch (error) {
    if (answeredBusy(error, res)) return undefined;
    console.error('Create user error:', error);
    res.status(500).json(
      errorResponse('Internal server error while creating user')
    );
  }
};

const updateUser = async (req, res) => {
  try {
    const { userId } = req.params;
    const body = req.body || {};
    const first_name = body.first_name ?? body.firstName;
    const last_name = body.last_name ?? body.lastName;
    const email = body.email;
    const phone = body.phone;
    const password = body.password;
    const child_name = body.child_name ?? body.childName;
    const child_age = body.child_age ?? body.childAge;

    const { data: user, error: userError } = await supabaseAdmin
      .from('users')
      .select('id, email, role')
      .eq('id', userId)
      .single();

    if (userError || !user) {
      return res.status(404).json(errorResponse('User not found'));
    }

    // Only update users table for fields that are present in body and changed
    const updates = {};
    if (email !== undefined && email !== null && String(email).trim()) {
      const newEmail = String(email).trim().toLowerCase();
      if (newEmail !== (user.email || '').toLowerCase()) {
        // Any login with this email, a therapist's too: the sign-in would open that one.
        const holder = await findSignInAccount(newEmail);
        if (holder && holder.row.id !== userId && holder.row.user_id !== userId) {
          return res.status(400).json(errorResponse('Another user already has this email'));
        }
        updates.email = newEmail;
      }
    }
    const newPassword = password !== undefined && password !== null && String(password).trim() ? password : null;
    const account = { table: 'users', row: user };
    if ((newPassword || updates.email) && await higherRole(req, account)) return HIGHER_ROLE(res);
    if (newPassword) {
      const passwordErrors = await newPasswordErrorsFor(account, newPassword, [updates.email]);
      if (passwordErrors.length) {
        return res.status(400).json(
          errorResponse('Password does not meet requirements', passwordErrors)
        );
      }
    }
    // Note: users table may not have is_active column; omit to avoid schema errors

    const place = newPassword ? takePlace(res) : null; // before anything is saved: a full line saves nothing
    if (updates.email) {
      const moved = await setEmailByStaff(req, account, updates.email);
      if (moved.reason === 'role') return HIGHER_ROLE(res);
      if (moved.reason === 'taken') return res.status(400).json(errorResponse('Another user already has this email'));
      if (!moved.ok) return res.status(500).json(errorResponse('Failed to update user'));
    }
    // In every table at once, and their earlier sign-ins end; or not at all, and staff are told.
    if (newPassword) {
      const set = await setByStaff(req, { table: 'users', row: { ...user, ...updates } }, newPassword, place);
      if (set.reason === 'role') return HIGHER_ROLE(res);
      if (!set.ok) {
        return fail(res, 500, `${updates.email ? 'The email was saved, but the new password was not' : 'The new password was not saved'}. The old password still works. Please try again.`, 'PASSWORD_NOT_SET');
      }
    }

    if (user.role === 'client') {
      const { data: clientRecord } = await supabaseAdmin
        .from('clients')
        .select('id, first_name, last_name, phone_number, child_name, child_age')
        .eq('user_id', userId)
        .maybeSingle();
      const clientId = clientRecord?.id;
      if (clientId && clientRecord) {
        const clientUpdates = {};
        if (first_name !== undefined) {
          const v = (first_name != null && String(first_name).trim()) ? String(first_name).trim() : (user.email ? user.email.split('@')[0] : 'Client');
          if (v !== (clientRecord.first_name || '')) clientUpdates.first_name = v;
        }
        if (last_name !== undefined) {
          const v = (last_name != null && String(last_name).trim()) ? String(last_name).trim() : '';
          if (v !== (clientRecord.last_name || '')) clientUpdates.last_name = v;
        }
        if (phone !== undefined && String(phone || '') !== String(clientRecord.phone_number || '')) {
          clientUpdates.phone_number = phone || null;
        }
        if (child_name !== undefined) {
          const v = (child_name && String(child_name).trim()) ? String(child_name).trim() : 'Not provided';
          if (v !== (clientRecord.child_name || '')) clientUpdates.child_name = v;
        }
        if (child_age !== undefined) {
          const v = (child_age != null && child_age !== '') ? Number(child_age) : 0;
          if (v !== (clientRecord.child_age ?? 0)) clientUpdates.child_age = v;
        }
        if (Object.keys(clientUpdates).length > 0) {
          const { error: clientUpdateError } = await supabaseAdmin
            .from('clients')
            .update(clientUpdates)
            .eq('id', clientId);
          if (clientUpdateError) {
            console.error('Update client profile error:', clientUpdateError);
            return res.status(500).json(errorResponse('Failed to update client profile'));
          }
        }
      }
    }

    const { data: updatedUser } = await supabaseAdmin
      .from('users')
      .select('id, email, role')
      .eq('id', userId)
      .single();

    let profile = null;
    if (user.role === 'client') {
      const { data: client } = await supabaseAdmin
        .from('clients')
        .select('*')
        .eq('user_id', userId)
        .maybeSingle();
      profile = client || null;
    }

    return res.json(
      successResponse({
        user: {
          id: updatedUser?.id || userId,
          email: updatedUser?.email,
          role: updatedUser?.role,
          profile
        }
      }, 'User updated successfully')
    );
  } catch (error) {
    if (answeredBusy(error, res)) return undefined;
    console.error('Update user error:', error);
    return res.status(500).json(errorResponse('Internal server error while updating user'));
  }
};

const deleteUser = async (req, res) => {
  try {
    const { userId } = req.params;

    // CRITICAL FIX: TOCTOU protection - Re-verify admin role from DB before operation
    const { data: freshAdminUser } = await supabaseAdmin
      .from('users')
      .select('role')
      .eq('id', req.user.id)
      .single();

    if (!freshAdminUser || (freshAdminUser.role !== 'admin' && freshAdminUser.role !== 'superadmin')) {
      return res.status(403).json(
        errorResponse('Privilege revoked. Admin access required.')
      );
    }

    // Get user
    const { data: user, error: userError } = await supabaseAdmin
      .from('users')
      .select('*')
      .eq('id', userId)
      .single();

    if (userError || !user) {
      return res.status(404).json(
        errorResponse('User not found')
      );
    }

    // Nobody deletes a superadmin, as DELETE /api/superadmin/users/:userId already answers.
    if (user.role === 'superadmin') {
      return res.status(403).json(
        errorResponse('Cannot delete superadmin user')
      );
    }

    // The client record, whatever the role is now. A failed read is an error, and not "no
    // record": nothing has been deleted yet.
    const { ids: clientIds, othersRecord } = await clientRecordsOf(supabaseAdmin, userId);
    if (user.role !== 'client' && clientIds.length) return refuseClientRecord(res);

    // If client, delete all related data first
    let clientId = null;
    if (user.role === 'client') {
      if (clientIds.length > 1) {
        throw new Error('This user has more than one client record, nothing was deleted');
      }
      [clientId] = clientIds;
      if (!clientId) {
        logger.warn({ event: 'user.delete.no-client-record', userId, othersRecord }, 'Deleting a client user with no client record');
        // Rows kept under the user's own id (old system) go too, unless that id is another
        // user's record: that client's rows are not ours to delete.
        clientId = othersRecord ? null : userId;
      }
    }

    if (clientId) {
      if (await require('../utils/refunds').hasOpenRefund(clientId)) {
        return require('../utils/envelope').fail(res, 409, 'A refund of this client is still open. Decide it first (Refunds), then delete the account.', 'REFUND_OPEN');
      }
      console.log(`🗑️  Deleting all related data for client_id: ${clientId}`);

      // 1. Delete messages (via conversations)
      const { data: conversations, error: convErr } = await supabaseAdmin
        .from('conversations')
        .select('id')
        .eq('client_id', clientId);

      if (convErr) {
        console.error('Delete client cascade: fetch conversations error:', convErr);
        throw new Error(`Failed to fetch conversations for cascade delete: ${convErr.message}`);
      }

      if (conversations && conversations.length > 0) {
        const conversationIds = conversations.map(c => c.id);
        const { error: msgDelErr } = await supabaseAdmin
          .from('messages')
          .delete()
          .in('conversation_id', conversationIds);
        if (msgDelErr) {
          console.error('Delete client cascade: delete messages error:', msgDelErr);
          throw new Error(`Failed to delete messages: ${msgDelErr.message}`);
        }
        console.log(`   ✅ Deleted messages from ${conversations.length} conversation(s)`);
      }

      // 2. Delete conversations
      const { error: convDelErr } = await supabaseAdmin
        .from('conversations')
        .delete()
        .eq('client_id', clientId);
      if (convDelErr) {
        console.error('Delete client cascade: delete conversations error:', convDelErr);
        throw new Error(`Failed to delete conversations: ${convDelErr.message}`);
      }
      console.log(`   ✅ Deleted conversations`);

      // 3. Delete receipts (via sessions) and then sessions + payments.
      // IMPORTANT: sessions has a foreign key to payments (sessions.payment_id → payments.id),
      // so we must delete sessions BEFORE deleting payments to avoid FK violations.
      const { data: sessions, error: sessFetchErr } = await supabaseAdmin
        .from('sessions')
        .select('id')
        .eq('client_id', clientId);

      if (sessFetchErr) {
        console.error('Delete client cascade: fetch sessions error:', sessFetchErr);
        throw new Error(`Failed to fetch sessions for cascade delete: ${sessFetchErr.message}`);
      }

      if (sessions && sessions.length > 0) {
        const sessionIds = sessions.map(s => s.id);

        // Delete commission_history linked to these sessions
        const { error: commDelErr } = await supabaseAdmin
          .from('commission_history')
          .delete()
          .in('session_id', sessionIds);
        if (commDelErr) {
          console.error('Delete client cascade: delete commission_history error:', commDelErr);
          throw new Error(`Failed to delete commission history: ${commDelErr.message}`);
        }
        console.log(`   ✅ Deleted commission history for ${sessions.length} session(s)`);

        const { error: recDelErr } = await supabaseAdmin
          .from('receipts')
          .delete()
          .in('session_id', sessionIds);
        if (recDelErr) {
          console.error('Delete client cascade: delete receipts error:', recDelErr);
          throw new Error(`Failed to delete receipts: ${recDelErr.message}`);
        }
        console.log(`   ✅ Deleted receipts for ${sessions.length} session(s)`);

        // Delete sessions (must happen before deleting payments due to FK constraint)
        const { error: sessDelErr } = await supabaseAdmin
          .from('sessions')
          .delete()
          .eq('client_id', clientId);
        if (sessDelErr) {
          console.error('Delete client cascade: delete sessions error:', sessDelErr);
          throw new Error(`Failed to delete sessions: ${sessDelErr.message}`);
        }
        console.log(`   ✅ Deleted sessions`);
      }

      // Delete slot locks for this client
      const { error: slotDelErr } = await supabaseAdmin
        .from('slot_locks')
        .delete()
        .eq('client_id', clientId);
      if (slotDelErr) {
        console.error('Delete client cascade: delete slot_locks error:', slotDelErr);
        throw new Error(`Failed to delete slot locks: ${slotDelErr.message}`);
      }
      console.log(`   ✅ Deleted slot locks`);

      // 5. Delete payments (after sessions so FK sessions_payment_id_fkey is not violated)
      const { error: payDelErr } = await supabaseAdmin
        .from('payments')
        .delete()
        .eq('client_id', clientId);
      if (payDelErr) {
        console.error('Delete client cascade: delete payments error:', payDelErr);
        throw new Error(`Failed to delete payments: ${payDelErr.message}`);
      }
      console.log(`   ✅ Deleted payments`);

      // 6. Delete assessment sessions
      const { error: assSessDelErr } = await supabaseAdmin
        .from('assessment_sessions')
        .delete()
        .eq('client_id', clientId);
      if (assSessDelErr) {
        console.error('Delete client cascade: delete assessment_sessions error:', assSessDelErr);
        throw new Error(`Failed to delete assessment sessions: ${assSessDelErr.message}`);
      }
      console.log(`   ✅ Deleted assessment sessions`);

      // 7. Delete free assessments
      const { error: freeAssDelErr } = await supabaseAdmin
        .from('free_assessments')
        .delete()
        .eq('client_id', clientId);
      if (freeAssDelErr) {
        console.error('Delete client cascade: delete free_assessments error:', freeAssDelErr);
        throw new Error(`Failed to delete free assessments: ${freeAssDelErr.message}`);
      }
      console.log(`   ✅ Deleted free assessments`);

      // 8. Delete client packages
      const { error: pkgDelErr } = await supabaseAdmin
        .from('client_packages')
        .delete()
        .eq('client_id', clientId);
      if (pkgDelErr) {
        console.error('Delete client cascade: delete client_packages error:', pkgDelErr);
        throw new Error(`Failed to delete client packages: ${pkgDelErr.message}`);
      }
      console.log(`   ✅ Deleted client packages`);

      // 9. Delete client profile
      // IDs are UUIDs; use them directly in parameterized filters.
      const { error: deleteProfileError1 } = await supabaseAdmin
        .from('clients')
        .delete()
        .eq('id', clientId);
      
      // Also try deleting by user_id if different from id
      if (clientId !== userId) {
        const { error: deleteProfileError2 } = await supabaseAdmin
          .from('clients')
          .delete()
          .eq('user_id', userId);
        
        const deleteProfileError = deleteProfileError1 || deleteProfileError2;

        if (deleteProfileError) {
          console.error('Delete client profile error:', deleteProfileError);
          return res.status(500).json(
            errorResponse('Failed to delete client profile')
          );
        }
      } else {
        // If IDs are the same, only one delete was needed
        if (deleteProfileError1) {
          console.error('Delete client profile error:', deleteProfileError1);
          return res.status(500).json(
            errorResponse('Failed to delete client profile')
          );
        }
      }
      console.log(`   ✅ Deleted client profile`);
    }

    // Delete notifications for this user (uses user_id = users.id)
    if (user.role === 'client') {
      const { error: notifDelErr } = await supabaseAdmin
        .from('notifications')
        .delete()
        .eq('user_id', userId);
      if (notifDelErr) {
        console.error('Delete client cascade: delete notifications error:', notifDelErr);
        throw new Error(`Failed to delete notifications: ${notifDelErr.message}`);
      }
      console.log(`   ✅ Deleted notifications`);
    }

    // Staff records that point at this login (migration 0021): teams, profile, notifications.
    // Tasks they gave or got stay, as history.
    const staffDeletes = await Promise.all([
      supabaseAdmin.from('team_members').delete().eq('person_type', 'user').eq('person_id', userId),
      supabaseAdmin.from('staff_profiles').delete().eq('person_type', 'user').eq('person_id', userId),
      supabaseAdmin.from('task_notifications').delete().eq('recipient_type', 'user').eq('recipient_id', userId),
    ]);
    require('../utils/people').forgetTeams();
    const staffError = staffDeletes.find((r) => r.error)?.error;
    if (staffError) {
      throw new Error(`Failed to delete staff records: ${staffError.message}`);
    }

    // Delete user account
    const { error: deleteUserError } = await supabaseAdmin
      .from('users')
      .delete()
      .eq('id', userId);

    if (deleteUserError) {
      console.error('Delete user error:', deleteUserError);
      return res.status(500).json(
        errorResponse('Failed to delete user account')
      );
    }

    console.log(`   ✅ Deleted user account`);

    res.json(
      successResponse(null, 'User and all related data deleted successfully')
    );

  } catch (error) {
    console.error('Delete user error:', error);
    res.status(500).json(
      errorResponse('Internal server error while deleting user')
    );
  }
};

/** Session columns whose edits go to the audit trail as { field, from, to } (no notes: clinical text). */
const TRACKED_SESSION_FIELDS = ['status', 'psychologist_id', 'client_id', 'scheduled_date', 'scheduled_time', 'session_type', 'price', 'therapist_commission', 'package_id'];

/**
 * The tracked fields that differ between the row before and after an edit. When exactly one
 * of them changed and it is the status or the therapist, the change is marked undoable.
 * revertOf (set by the revert endpoint) marks the rows as undoing an earlier change; via
 * (req.auditVia, set by callers that reuse this edit) names the action that made it.
 */
function sessionChanges(before, after, revertOf = null, via = 'edit') {
  if (!before || !after) return [];
  const norm = (f, v) => (v == null ? '' : f === 'scheduled_time' ? String(v).slice(0, 8) : String(v));
  const list = TRACKED_SESSION_FIELDS
    .filter((f) => Object.prototype.hasOwnProperty.call(after, f) && norm(f, before[f]) !== norm(f, after[f]))
    .map((f) => change(f, before[f], after[f], { via }));
  if (revertOf) list.forEach((c) => { c.revert_of = revertOf; });
  else if (via === 'edit' && list.length === 1 && ['status', 'psychologist_id'].includes(list[0].field)) list[0].undoable = true;
  return list;
}

/** Fields whose before / after values a SESSION_UPDATED entry records (ids, dates, statuses, amounts). */
const SESSION_AUDIT_VALUE_FIELDS = [
  'scheduled_date', 'scheduled_time', 'original_scheduled_date', 'status', 'psychologist_id', 'client_id',
  'price', 'therapist_commission', 'session_type', 'session_count', 'package_session_number', 'package_id', 'package_group_id',
];

/**
 * A SESSION_UPDATED entry's details (story 12.1, requirement 6): `fields`, every column the edit
 * changed (by name only for notes, summaries, reports and links: no clinical text); `changes`,
 * { from, to } for the ids, dates, statuses and amounts among them; and how it was made.
 */
function sessionUpdateAudit(before, after, updateData, { via, wasCompleted }) {
  const norm = (f, v) => (v == null ? '' : f === 'scheduled_time' ? String(v).slice(0, 8) : String(v));
  const fields = [];
  const changes = {};
  Object.keys(updateData || {}).forEach((f) => {
    const from = before?.[f] ?? null;
    const to = (after && Object.prototype.hasOwnProperty.call(after, f)) ? after[f] : updateData[f];
    if (norm(f, from) === norm(f, to)) return;
    fields.push(f);
    if (SESSION_AUDIT_VALUE_FIELDS.includes(f)) changes[f] = { from, to: to ?? null };
  });
  return {
    fields,
    changes,
    via,
    slotMoved: Boolean(changes.scheduled_date || changes.scheduled_time),
    wasCompleted: Boolean(wasCompleted),
  };
}

/** Asked for at finance's address? Express takes it in capitals too, and what finance may change hangs on it. */
const atFinance = (req) => /\/finance$/i.test(req.baseUrl || '');

/**
 * Finance screens show a package session with its own part of the package (₹1,500 of ₹4,500), and
 * an empty price for a stored ₹0. Sent back from there as it was shown, that is no new price:
 * saved, it would replace what the client paid (story 5.5). A price that is really typed is saved.
 */
async function isShownPrice(req, session, price) {
  if (!atFinance(req)) return false;
  const stored = Number(session.price) || 0;
  if (price === null) return stored === 0;
  if (price === stored || !(parseInt(session.session_count, 10) > 1)) return false;
  const row = { ...session }; // it is this row that is marked as a couple's, so it is this one that is asked about
  const money = await require('../services/financeMoney').loadSessionMoney([row]);
  return money.line(row).amount === price;
}

const { LIVE_STATUSES, originalDateOf } = require('../utils/originalDate');
/** Not taking place: an edit of its date or therapist tells nobody and touches no calendar. */
const AT_REST_STATUSES = ['no_show', 'noshow', 'cancelled', 'canceled', 'refund_request', 'refunded', 'deleted'];

/** True when a session's session_notes are the therapist's (completed, or notes + report). */
const holdsTherapistNotes = (session) => Boolean(session) && (session.status === 'completed'
  || require('../utils/privateNotes').splitSessionNotes(session.session_notes).hasSeparator);

/** The payment of a session, not the fee for moving a no-show: { data, error }. */
async function ownPayment(sessionId, columns) {
  const { data, error } = await supabaseAdmin.from('payments').select(columns).eq('session_id', sessionId).order('created_at', { ascending: true }).limit(20);
  return { data: (data || []).find((p) => !require('../utils/noShowRescheduleFee').isFee(p)) || null, error };
}

const updateSession = async (req, res, _next, again = 0) => {
  try {
    const { sessionId } = req.params;
    const {
      psychologist_id,
      client_id,
      scheduled_date,
      scheduled_time,
      original_scheduled_date,
      status,
      status_was,
      price,
      therapist_commission,
      payment_method,
      transaction_id,
      razorpay_order_id,
      razorpay_payment_id,
      notify_doctor,
      // Package metadata fields
      session_type,
      session_count,
      package_session_number,
      package_group_id,
      package_id,
      // Notes, Summary, Report fields
      notes,
      summary,
      session_notes,
      session_summary,
      report,
      // No-show reschedule fee (only present when rescheduling a no-show session).
      noshow_fee_amount,
      noshow_fee_method,
      noshow_fee_receipt_url,
    } = req.body;

    if (!sessionId) {
      return res.status(400).json(errorResponse('Session ID is required'));
    }
    const { priceBelowZero, refusePrice } = require('../utils/priceBelowZero');
    if (priceBelowZero(req.body)) return refusePrice(res);

    // Get current session to check if doctor changed
    const { data: currentSession, error: fetchError } = await supabaseAdmin
      .from('sessions')
      .select(`
        *,
        psychologist:psychologists!sessions_psychologist_id_fkey(id, first_name, last_name, email, phone),
        client:clients(id, first_name, last_name, child_name, phone_number)
      `)
      .eq('id', sessionId)
      .single();

    if (fetchError || !currentSession) {
      return res.status(404).json(errorResponse('Session not found'));
    }

    const { paidOutElsewhere, refusePaidOut, prepareMove, refuseChanged, nextStamp } = require('../utils/settledSession');
    const { saveSession, refuseChange } = require('../utils/bookingGuard');
    // The status the form was loaded with: a form left open does not bring back a session that
    // was cancelled meanwhile (story 5.5). Looked at again by the save itself.
    const statusSeen = status_was !== undefined && status_was !== null;
    if (statusSeen && String(status_was).toLowerCase() !== String(currentSession.status || '').toLowerCase()) return refuseChanged(res);

    // The payment this edit is about: the session's own, not a no-show fee and not the one of a
    // package that hangs on another session. Without one, typed details are refused before
    // anything is saved.
    const sentIds = { transaction_id, razorpay_order_id, razorpay_payment_id };
    let sessionPayment = null;
    if (payment_method || req.body.payment_channel || Object.values(sentIds).some((v) => v !== undefined)) {
      const { isFee } = require('../utils/noShowRescheduleFee');
      const { data: rows, error: paymentsError } = await supabaseAdmin.from('payments').select('id, notes')
        .eq('session_id', sessionId).order('created_at', { ascending: true }).order('id', { ascending: true });
      if (paymentsError) throw paymentsError;
      sessionPayment = (rows || []).find((p) => !isFee(p)) || null;
      if (!sessionPayment) {
        // A form that sends all of its fields (it has a status without status_was) sends the ids
        // it was loaded with and 'cash' by itself: there only another id was typed.
        let typed = !!payment_method || !!req.body.payment_channel || Object.values(sentIds).some(Boolean);
        if (typed && status !== undefined && !statusSeen) {
          const { data: shown, error: shownError } = currentSession.payment_id
            ? await supabaseAdmin.from('payments').select('transaction_id, razorpay_order_id, razorpay_payment_id').eq('id', currentSession.payment_id).maybeSingle() : {};
          if (shownError) throw shownError;
          typed = Object.entries(sentIds).some(([k, v]) => v && v !== shown?.[k]);
        }
        if (typed) return fail(res, 409, "This session has no payment of its own, so the payment details can't be saved here.", 'NO_OWN_PAYMENT');
      }
    }

    const originalPsychId = currentSession.psychologist_id;
    const doctorChanged = psychologist_id && psychologist_id !== originalPsychId;
    const effectiveDate = scheduled_date || currentSession.scheduled_date;
    const effectiveTime = scheduled_time || currentSession.scheduled_time;
    const scheduleChanged = (
      (scheduled_date && formatDate(scheduled_date) !== currentSession.scheduled_date) ||
      // Compare normalised: the UI may send '22:00' where the row holds '22:00:00', which read
      // as a change on every save and needlessly moved the calendar event each time.
      (scheduled_time && formatTime(scheduled_time) !== formatTime(currentSession.scheduled_time || ''))
    );
    const statusAfter = String(status || currentSession.status || '').toLowerCase();
    const isSessionWithMeet = LIVE_STATUSES.includes(statusAfter);
    const tellsPeople = !AT_REST_STATUSES.includes(statusAfter);

    // Already paid out: it stays with the therapist who was paid (story 5.5).
    if (doctorChanged) {
      const paidOut = await paidOutElsewhere(currentSession, psychologist_id);
      if (paidOut) return refusePaidOut(res, paidOut);
    }

    // A completed session's date and time stay put (story 12.1, requirement 6; production
    // 452c27a): the work is done and its pay may already be settled in that month's payout.
    // Refused before any calendar work or write. Reopening it (status back to another value in
    // the same request) is a deliberate act and may still move it, as 452c27a allows.
    const wasCompleted = String(currentSession.status || '').toLowerCase() === 'completed';
    const reopening = Boolean(status) && String(status).toLowerCase() !== 'completed';
    if (wasCompleted && scheduleChanged && !reopening) {
      return fail(res, 409, "This session is completed; its date can't be changed.", 'SESSION_COMPLETED');
    }

    // Refuse to move a session onto a slot the therapist already has taken. This endpoint is
    // what the admin bookings page uses to reschedule, and it had no conflict check at all —
    // so a session could be dropped on top of an existing one, leaving the therapist with two
    // sessions (and therefore two calendar events) in the same slot.
    // (A change of type or package that makes it longer is checked when it is saved: saveSession.)
    if ((scheduleChanged || doctorChanged) && isSessionWithMeet && effectiveDate && effectiveTime) {
      let slotConflicts;
      let placedMinutes;
      try {
        // Measure the moved session at its real length (individual 50 min, couple 80 min)
        // so an overlap with a neighbouring session is caught, not only an identical start.
        const placedPackageId = package_id !== undefined ? package_id : currentSession.package_id;
        let placedPackageType = null;
        if (placedPackageId) {
          const { data: placedPkg } = await supabaseAdmin
            .from('packages')
            .select('package_type')
            .eq('id', placedPackageId)
            .maybeSingle();
          placedPackageType = placedPkg?.package_type || null;
        }
        placedMinutes = bookedMinutes({
          packageType: placedPackageType,
          sessionType: session_type !== undefined ? session_type : currentSession.session_type,
          durationMinutes: currentSession.duration_minutes
        });
        slotConflicts = await findSlotConflicts(
          psychologist_id || originalPsychId,
          effectiveDate,
          effectiveTime,
          {
            excludeSessionId: sessionId,
            minutes: placedMinutes
          }
        );
      } catch (conflictErr) {
        console.error('[Admin] Slot conflict lookup failed:', conflictErr.message);
        return res.status(500).json(errorResponse('Could not verify slot availability. Please try again.'));
      }
      if (slotConflicts.length) {
        return res.status(409).json(
          Object.assign(errorResponse(slotConflictMessage(slotConflicts), {
            conflicting_session_ids: slotConflicts.map((s) => s.id).filter(Boolean),
          }), { code: 'SLOT_TAKEN' })
        );
      }
    }

    const updateData = {};
    if (psychologist_id) updateData.psychologist_id = psychologist_id;
    if (client_id) updateData.client_id = client_id;
    if (scheduled_date) updateData.scheduled_date = formatDate(scheduled_date);
    // Normalise to HH:MM:SS. scheduled_time is a TEXT column, so writing the raw 'HH:MM' the UI
    // sends left the table holding two different spellings of the same time — and every slot
    // lookup that compares the column by equality then missed half the rows.
    if (scheduled_time) updateData.scheduled_time = formatTime(scheduled_time);
    if (session_type !== undefined) updateData.session_type = session_type || null;
    if (session_count !== undefined) {
      updateData.session_count = (session_count === null || session_count === '') ? null : parseInt(session_count, 10);
    }
    if (package_session_number !== undefined) {
      updateData.package_session_number = (package_session_number === null || package_session_number === '') ? null : parseInt(package_session_number, 10);
    }
    if (package_group_id !== undefined) {
      updateData.package_group_id = package_group_id || null;
    }
    if (package_id !== undefined) {
      updateData.package_id = package_id || null;
    }
    if (notes !== undefined) updateData.notes = notes || null;
    if (summary !== undefined) updateData.summary = summary || null;
    // A therapist's notes are never overwritten from a staff form (story 11.1, requirement 3):
    // once the session is completed, or its session_notes hold the therapist's notes and
    // report, staff answers carry only the report part as session_notes, and a staff edit
    // replaces only that part (stored = private notes + separator + new text); an empty
    // session_notes keeps what is stored. Finance changes no stored text, and the part of a
    // report it does not see is no change of its own (story 5.2).
    if (session_summary !== undefined) updateData.session_summary = session_summary || null;
    const byFinance = atFinance(req);
    Object.assign(updateData, require('../services/sessionCompletion').editedTexts(currentSession, { report, session_notes }, {
      finance: byFinance, therapistNotes: holdsTherapistNotes(currentSession),
    }));
    const { TEXTS, summaryInBoth, replacesTexts, changesStoredText } = require('../services/sessionCompletion');
    Object.assign(updateData, summaryInBoth(currentSession, updateData));
    const editsTexts = TEXTS.some((c) => c in updateData);
    // Finance's page of a session leaves the texts out, so finance never saw what it would replace.
    if (byFinance && changesStoredText(currentSession, updateData)) {
      return fail(res, 409, 'This session already has this text, so nothing was saved. Operations or an admin can change it.', 'TEXT_ALREADY_STORED');
    }
    // Text without the status its form was loaded with: the therapist may have completed the session
    // while that form was open, so nothing of theirs is replaced (story 5.2).
    if (editsTexts && !byFinance && !statusSeen && [summary, session_summary, report, session_notes].some((t) => t !== undefined) && replacesTexts(currentSession, updateData)) return refuseChanged(res);
    // A no-show, a cancelled or a refunded session keeps its status when only its date is put
    // right: it is not brought back, and stays due or not due as it was.
    if (scheduleChanged && isSessionWithMeet) updateData.status = 'rescheduled';
    if (scheduleChanged && tellsPeople) updateData.reminder_sent = false;
    if (original_scheduled_date !== undefined) {
      // Allow setting original_scheduled_date explicitly (for finance calculations)
      // Empty: the date that is sent, else the stored one. Never nothing: the session would drop
      // out of its month.
      updateData.original_scheduled_date = original_scheduled_date || (scheduled_date ? formatDate(scheduled_date) : currentSession.scheduled_date);
    }
    const firstDate = originalDateOf(currentSession, updateData.scheduled_date, statusAfter);
    if (original_scheduled_date === undefined && firstDate) updateData.original_scheduled_date = firstDate;
    if (status) updateData.status = status;
    if (price !== undefined) {
      const parsed = price === null ? null : parseFloat(price);
      if (parsed !== null && !Number.isFinite(parsed)) {
        return res.status(400).json(
          errorResponse('Invalid price: must be a valid number')
        );
      }
      updateData.price = parsed;
      if (await isShownPrice(req, currentSession, parsed)) delete updateData.price;
    }
    if (therapist_commission !== undefined) {
      const parsedComm = therapist_commission === null ? null : parseFloat(therapist_commission);
      if (parsedComm !== null && !Number.isFinite(parsedComm)) {
        return res.status(400).json(
          errorResponse('Invalid commission: must be a valid number')
        );
      }
      updateData.therapist_commission = parsedComm;
    }
    if (doctorChanged) {
      // The amount set by hand was for the last therapist, also when the form sends it back as it
      // was; the new one gets their own rate.
      const before = Number(currentSession.therapist_commission) || 0;
      if (before && (updateData.therapist_commission === undefined || Number(updateData.therapist_commission) === before)) {
        updateData.therapist_commission = null;
      }
    }
    // Into a package that has no group (the group's places are counted in the database, 0063).
    const intoPackage = package_id && package_id !== currentSession.package_id
      && !(updateData.package_group_id !== undefined ? updateData.package_group_id : currentSession.package_group_id);
    if (intoPackage && COUNTS_TOWARD_PACKAGE(statusAfter)) {
      const { data: into, error: intoError } = await supabaseAdmin.from('packages').select('id, package_type, session_count').eq('id', package_id).maybeSingle();
      if (intoError) return res.status(500).json(errorResponse('Failed to verify package session quota'));
      if (into && deriveSessionCount(into) > 1) {
        const room = await assertClientPackageHasAvailableSlot(supabaseAdmin, client_id || currentSession.client_id, into);
        if (!room.ok) return room.httpStatus === 500 ? res.status(500).json(errorResponse(room.message)) : refuseChange(res, { ok: false, reason: 'no_place' });
      }
    }
    const adminRescheduleMeetMinutes = await minutesOf({ ...currentSession, ...updateData });

    // Mark as paid may settle it at this very moment (utils/settledSession.js).
    const move = doctorChanged ? await prepareMove(currentSession, psychologist_id) : null;
    if (move?.paid) return refusePaidOut(res, move.paid);

    // Everything is checked by now. The whole edit is one write in the database, before any calendar
    // changes (utils/bookingGuard.js): of two moves at once one gets the time, a session whose
    // money went back stays as it is, and a refused edit changed nothing.
    // A status that goes by the stored one is saved only while that is still the stored one.
    const goesByStatus = statusSeen || (!status && updateData.status !== undefined);
    if (Object.keys(updateData).length) {
      let saved;
      try {
        saved = await saveSession(currentSession, {
          ...updateData, ...(editsTexts || scheduleChanged ? { updated_at: nextStamp(currentSession.updated_at) } : {}), ...(move ? { updated_at: move.stamp } : {}),
        }, {
          was: {
            ...(goesByStatus || editsTexts ? { status: currentSession.status } : {}), ...(move ? move.was : {}),
            // Texts are worked out from the row as it was read, so they are saved only on that row.
            ...(editsTexts ? { updated_at: currentSession.updated_at ?? null } : {}),
          },
          minutes: adminRescheduleMeetMinutes,
        });
      } catch (saveError) {
        console.error('Error updating session:', saveError);
        return res.status(500).json(errorResponse('Failed to update session'));
      }
      if (!saved.ok) {
        // Somebody saved in between: the row is read again and the edit is worked out again.
        if (editsTexts && saved.reason === 'session_changed' && again < 5) return updateSession(req, res, null, again + 1);
        return refuseChange(res, saved, saved.conflicts ? {
          taken: slotConflictMessage(saved.conflicts), extra: { conflicting_session_ids: saved.conflicts.map((s) => s.id).filter(Boolean) },
        } : {});
      }
      if (move) await move.finish();
    }

    // The move is saved. Its calendar work: the last therapist's meeting goes, a new one is made or
    // the event is moved. When the session was cancelled meanwhile, what was made here goes again.
    const calendarData = {};
    let freeOldTherapist = async () => {};
    let dropNewMeeting = async () => {};

    // When psychologist is changed: remove old Meet from old doc's calendar and create new Meet for new doc
    if (doctorChanged && isSessionWithMeet && effectiveDate && effectiveTime) {
      const meetLinkService = require('../utils/meetLinkService');

      // 1) Delete old calendar event from old psychologist's calendar (best effort)
      freeOldTherapist = async () => {
        const oldEventId = currentSession.google_calendar_event_id;
        if (oldEventId && originalPsychId) {
          try {
            const { data: oldPsych } = await supabaseAdmin
              .from('psychologists')
              .select('id, google_calendar_credentials')
              .eq('id', originalPsychId)
              .single();
            if (oldPsych?.google_calendar_credentials) {
              const creds = oldPsych.google_calendar_credentials;
              const oldAuth = {
                access_token: creds.access_token,
                refresh_token: creds.refresh_token,
                expiry_date: creds.expiry_date
              };
              const eventIds = String(oldEventId).split(',').map((id) => id.trim()).filter(Boolean);
              for (const eid of eventIds) {
                const delResult = await meetLinkService.deleteCalendarEvent(eid, oldAuth);
                if (delResult.success) {
                  console.log('✅ [Admin] Removed old calendar event from previous psychologist:', eid);
                } else {
                  console.warn('⚠️ [Admin] Could not delete old calendar event:', eid, delResult.error);
                }
              }
            }
          } catch (err) {
            console.warn('⚠️ [Admin] Error removing old psychologist calendar event:', err.message);
          }
        }

      };

      // 2) Fetch new psychologist and client (with user email) for new Meet
      const { data: newPsych } = await supabaseAdmin
        .from('psychologists')
        .select('id, first_name, last_name, email, google_calendar_credentials')
        .eq('id', psychologist_id)
        .single();

      const clientIdForMeet = client_id || currentSession.client_id;
      const { data: clientForMeet } = await supabaseAdmin
        .from('clients')
        .select(`
          id,
          first_name,
          last_name,
          child_name,
          user:users(email)
        `)
        .eq('id', clientIdForMeet)
        .single();

      if (newPsych && clientForMeet) {
        const clientEmail = Array.isArray(clientForMeet.user)
          ? clientForMeet.user?.[0]?.email
          : clientForMeet.user?.email;
        const clientName = getClientDisplayName(clientForMeet, 'Client');
        const psychologistName = getPsychologistDisplayName(newPsych);
        const endTime = addMinutesToTime(effectiveTime, adminRescheduleMeetMinutes);
        const meetSessionData = {
          summary: buildKoottSessionTitle({ clientName, psychologistName }),
          description: buildKoottSessionDescription({
            clientName,
            psychologistName,
            clientPhone: clientForMeet.phone_number,
          }),
          startDate: effectiveDate,
          startTime: effectiveTime,
          endTime,
          clientEmail: clientEmail || null,
          psychologistEmail: newPsych.email || null
        };
        let userAuth = null;
        if (newPsych.google_calendar_credentials) {
          const c = newPsych.google_calendar_credentials;
          userAuth = {
            access_token: c.access_token,
            refresh_token: c.refresh_token,
            expiry_date: c.expiry_date
          };
        }
        const meetResult = await meetLinkService.generateSessionMeetLink(meetSessionData, userAuth);
        if (meetResult.eventId) {
          dropNewMeeting = async () => {
            await Promise.resolve(meetLinkService.deleteCalendarEvent(meetResult.eventId, userAuth))
              .catch((err) => console.warn('⚠️ [Admin] New calendar event not removed (non-fatal):', err.message));
          };
        }
        if (meetResult.success && meetResult.meetLink) {
          calendarData.google_meet_link = meetResult.meetLink;
          calendarData.google_meet_join_url = meetResult.meetLink;
          calendarData.google_meet_start_url = meetResult.meetLink;
          calendarData.google_calendar_event_id = meetResult.eventId || null;
          console.log('✅ [Admin] New Meet link created for reassigned psychologist, session:', sessionId);
        } else {
          calendarData.google_meet_link = null;
          calendarData.google_meet_join_url = null;
          calendarData.google_meet_start_url = null;
          calendarData.google_calendar_event_id = null;
          console.warn('⚠️ [Admin] New Meet link generation failed for reassigned session:', meetResult?.error);
        }
      }
    }

    // When only date/time changed (same psychologist): UPDATE existing calendar event in place
    // → keeps the SAME Meet link, just moves the event to the new date/time slot.
    // The old slot disappears from the doctor's calendar because we're patching the same event.
    if (!doctorChanged && scheduleChanged && isSessionWithMeet && effectiveDate && effectiveTime) {
      const meetLinkService = require('../utils/meetLinkService');

      // Fetch psychologist (with OAuth creds) and client for attendee emails
      const targetPsychId = psychologist_id || currentSession.psychologist_id;
      const { data: psychForMeet } = await supabaseAdmin
        .from('psychologists')
        .select('id, first_name, last_name, email, google_calendar_credentials')
        .eq('id', targetPsychId)
        .single();

      const clientIdForMeet = client_id || currentSession.client_id;
      const { data: clientForMeet } = await supabaseAdmin
        .from('clients')
        .select(`
          id,
          first_name,
          last_name,
          child_name,
          user:users(email)
        `)
        .eq('id', clientIdForMeet)
        .single();

      const oldEventId = currentSession.google_calendar_event_id;

      if (psychForMeet && clientForMeet) {
        const clientEmail = Array.isArray(clientForMeet.user)
          ? clientForMeet.user?.[0]?.email
          : clientForMeet.user?.email;
        const clientName = getClientDisplayName(clientForMeet, 'Client');
        const psychologistName = getPsychologistDisplayName(psychForMeet);

        const endTime = addMinutesToTime(effectiveTime, adminRescheduleMeetMinutes);
        const meetSessionData = {
          summary: buildKoottSessionTitle({ clientName, psychologistName }),
          description: buildKoottSessionDescription({
            clientName,
            psychologistName,
            clientPhone: clientForMeet.phone_number,
            isRescheduled: true,
          }),
          startDate: effectiveDate,
          startTime: effectiveTime,
          endTime,
          clientEmail: clientEmail || null,
          psychologistEmail: psychForMeet.email || null
        };

        let userAuth = null;
        if (psychForMeet.google_calendar_credentials) {
          const c = psychForMeet.google_calendar_credentials;
          userAuth = {
            access_token: c.access_token,
            refresh_token: c.refresh_token,
            expiry_date: c.expiry_date
          };
        }

        // Strategy: try to UPDATE the existing event (keeps the same Meet link).
        // Fall back to creating a fresh event only if the old event is gone or update fails.
        let meetResult = null;
        const primaryEventId = oldEventId
          ? String(oldEventId).split(',').map((id) => id.trim()).filter(Boolean)[0]
          : null;

        if (primaryEventId) {
          const updateResult = await meetLinkService.updateCalendarEvent(primaryEventId, meetSessionData, userAuth);
          if (updateResult.success && updateResult.meetLink) {
            meetResult = { success: true, meetLink: updateResult.meetLink, eventId: updateResult.eventId };
            dropNewMeeting = async () => {
              await Promise.resolve(meetLinkService.deleteCalendarEvent(primaryEventId, userAuth))
                .catch((err) => console.warn('⚠️ [Admin] Calendar event not removed (non-fatal):', err.message));
            };
            console.log('✅ [Admin] Calendar event moved to new time; Meet link preserved:', updateResult.meetLink);
          } else {
            console.warn('⚠️ [Admin] updateCalendarEvent failed, falling back to create-new:', updateResult.error);
          }
        }

        // Fallback: no old event ID OR update failed → create a fresh event (new Meet link)
        if (!meetResult || !meetResult.success) {
          // Delete the old event first so it doesn't linger on therapist/client calendars
          if (primaryEventId) {
            try {
              await meetLinkService.deleteCalendarEvent(primaryEventId, userAuth);
              console.log('✅ [Admin] Deleted old calendar event before creating replacement:', primaryEventId);
            } catch (delErr) {
              console.warn('⚠️ [Admin] Could not delete old event before creating new one (non-fatal):', delErr.message);
            }
          }
          meetResult = await meetLinkService.generateSessionMeetLink(meetSessionData, userAuth);
          if (meetResult.eventId) {
            const { eventId } = meetResult;
            dropNewMeeting = async () => {
              await Promise.resolve(meetLinkService.deleteCalendarEvent(eventId, userAuth))
                .catch((err) => console.warn('⚠️ [Admin] New calendar event not removed (non-fatal):', err.message));
            };
          }
          if (meetResult.success && meetResult.meetLink) {
            console.log('✅ [Admin] Created new Meet link for rescheduled session (no old event to update):', sessionId);
          }
        }

        if (meetResult?.success && meetResult.meetLink) {
          calendarData.google_meet_link = meetResult.meetLink;
          calendarData.google_meet_join_url = meetResult.meetLink;
          calendarData.google_meet_start_url = meetResult.meetLink;
          calendarData.google_calendar_event_id = meetResult.eventId || null;
        } else {
          console.warn('⚠️ [Admin] Meet preserve/regenerate both failed during reschedule, keeping previous links:', meetResult?.error);
        }
      }
    }

    // Only the calendar fields, and only while the session is still as it was saved above: a client
    // who cancelled during the calendar work is not booked again by it.
    await freeOldTherapist();
    const sessionSelect = `
      *,
      psychologist:psychologists!sessions_psychologist_id_fkey(id, first_name, last_name, email, phone),
      client:clients(id, first_name, last_name, child_name, phone_number)
    `;
    const nowIs = { ...currentSession, ...updateData };
    let overtaken = false;
    const retryData = { ...calendarData };
    while (Object.keys(retryData).length) {
      // Some databases lack optional Google Calendar columns: written without them.
      const { data: kept, error: calendarError } = await require('../utils/bookingGuard').stillAs(supabaseAdmin.from('sessions').update(retryData), nowIs).select('id');
      const missing = String(calendarError?.code || '') === 'PGRST204'
        && String(calendarError.message || '').match(/Could not find the '([^']+)' column/)?.[1];
      if (missing && missing in retryData) {
        console.warn(`[admin.updateSession] sessions schema missing optional column '${missing}'; retrying without it`);
        delete retryData[missing];
        continue;
      }
      if (calendarError) console.error('Error saving the meeting of the session:', calendarError);
      overtaken = !calendarError && !kept?.length;
      break;
    }
    const { data: updatedSession, error: readError } = await supabaseAdmin.from('sessions').select(sessionSelect).eq('id', sessionId).maybeSingle();
    if (readError) {
      console.error('Error reading the updated session:', readError);
      return res.status(500).json(errorResponse('The session was saved, but could not be read again. Please refresh.'));
    }
    if (overtaken) {
      if (!updatedSession || !LIVE_STATUSES.includes(String(updatedSession.status || '').toLowerCase())) await dropNewMeeting();
      return fail(res, 409, 'This session was changed by someone else just after it was saved. Please refresh and look at it again.', 'SESSION_CHANGED');
    }
    if (!updatedSession) return refuseChanged(res);

    // One SESSION_UPDATED entry per admin session edit (story 12.1, requirement 6; AD-20):
    // the session, who (the request's user), and the fields changed. Notes, summaries and
    // reports are named, never quoted.
    await Promise.resolve(auditLogger.logRequest(req, AUDIT.SESSION_UPDATED, 'session', sessionId,
      sessionUpdateAudit(currentSession, updatedSession, updateData, { via: req.auditVia || 'edit', wasCompleted })))
      .catch(() => {});

    // No-show reschedule fee: record the additional payment collected before rescheduling
    // a no-show session (client's mistake → they pay a top-up). Only fires when provided.
    if (noshow_fee_amount) {
      const { recordNoShowRescheduleFee } = require('../utils/noShowRescheduleFee');
      await recordNoShowRescheduleFee({
        sessionId,
        clientId: updatedSession?.client_id || currentSession.client_id,
        psychologistId: updatedSession?.psychologist_id || currentSession.psychologist_id,
        amount: noshow_fee_amount,
        method: noshow_fee_method,
        receiptUrl: noshow_fee_receipt_url,
      });
    }

    // Update payment details if provided. An emptied id counts too, without a method: the stored
    // method then stays.
    let paymentFailed = false;
    if (sessionPayment) {
      const payment = sessionPayment;
      const paymentUpdate = {};
      if (payment_method) paymentUpdate.payment_method = payment_method;
      if (transaction_id !== undefined) paymentUpdate.transaction_id = transaction_id || null;
      if (razorpay_order_id !== undefined) paymentUpdate.razorpay_order_id = razorpay_order_id || null;
      if (razorpay_payment_id !== undefined) paymentUpdate.razorpay_payment_id = razorpay_payment_id || null;

      if (Object.keys(paymentUpdate).length) {
        const { error: paymentError } = await supabaseAdmin
          .from('payments')
          .update(paymentUpdate)
          .eq('id', payment.id);
        if (paymentError) {
          console.error('Error updating the payment details:', paymentError.message);
          paymentFailed = true;
        }
      }
      // Channel only changes when the edit form says so explicitly (a website payment's
      // stored method can be 'upi' and is still a Razorpay payment).
      if (req.body.payment_channel === 'razorpay' || req.body.payment_channel === 'direct') {
        await markManualChannel(payment.id, req.body.payment_channel, req.body.gateway_fee);
      }
    }

    // When psychologist was changed: send full regular notifications (email + WhatsApp to client and new psychologist)
    if (doctorChanged && tellsPeople && updatedSession.psychologist && updatedSession.client) {
      (async () => {
        try {
          const emailService = require('../utils/emailService');
          const whatsapp = require('../utils/whatsapp');

          const meetLink = updatedSession.google_meet_link ||
            updatedSession.google_meet_join_url ||
            updatedSession.google_calendar_link ||
            null;

          const clientName = getClientDisplayName(updatedSession.client, 'Client');
          const psychologistName = `${updatedSession.psychologist?.first_name || ''} ${updatedSession.psychologist?.last_name || ''}`.trim() || 'Psychologist';

          // Client email for confirmation email
          const { data: clientWithUser } = await supabaseAdmin
            .from('clients')
            .select('id, user:users(email)')
            .eq('id', updatedSession.client_id)
            .single();
          const clientEmail = clientWithUser?.user && (Array.isArray(clientWithUser.user) ? clientWithUser.user?.[0]?.email : clientWithUser.user?.email);

          // Payment amount and package info for email
          const { data: paymentRow } = await ownPayment(sessionId, 'id, amount, package_id, notes, created_at');
          let packageInfo = null;
          if (paymentRow?.package_id) {
            const { data: pkg } = await supabaseAdmin.from('packages').select('id, package_type, session_count').eq('id', paymentRow.package_id).single();
            if (pkg) {
              const { data: pkgSessions } = await supabaseAdmin
                .from('sessions')
                .select('id')
                .eq('package_id', paymentRow.package_id)
                .eq('client_id', updatedSession.client_id)
                .eq('status', 'completed');
              const completed = (pkgSessions || []).length;
              packageInfo = {
                totalSessions: pkg.session_count || 0,
                completedSessions: completed,
                remainingSessions: Math.max((pkg.session_count || 0) - completed, 0),
                packageType: pkg.package_type || 'Package'
              };
            }
          }

          // 1) Session confirmation emails (client + psychologist + admin)
          await emailService.sendSessionConfirmation({
            clientName,
            psychologistName,
            clientEmail: clientEmail || 'client@placeholder.com',
            psychologistEmail: updatedSession.psychologist?.email || 'psychologist@placeholder.com',
            scheduledDate: updatedSession.scheduled_date,
            scheduledTime: updatedSession.scheduled_time,
            sessionDate: updatedSession.scheduled_date,
            sessionTime: updatedSession.scheduled_time,
            googleMeetLink: meetLink,
            meetLink,
            googleCalendarEventId: updatedSession.google_calendar_event_id,
            sessionId: updatedSession.id,
            price: updatedSession.price ?? paymentRow?.amount ?? 0,
            amount: updatedSession.price ?? paymentRow?.amount ?? 0,
            status: updatedSession.status || 'booked',
            psychologistId: updatedSession.psychologist_id,
            clientId: updatedSession.client_id,
            packageInfo,
            durationMinutes: adminRescheduleMeetMinutes,
            receiptId: null,
            receiptNumber: null,
            receiptPdfBuffer: null
          });
          console.log('✅ [Admin] Session confirmation emails sent (reassigned session)');

          // 2) WhatsApp to client → booking_confirmation_v1
          const clientPhone = updatedSession.client?.phone_number || null;
          if (clientPhone && meetLink) {
            const res = await whatsapp.sendBookingConfirmation(clientPhone, { event: { session: sessionId, therapist: updatedSession.psychologist_id, change: true, from: currentSession.updated_at },
              clientName, psychologistName,
              date: updatedSession.scheduled_date,
              time: updatedSession.scheduled_time,
              meetLink,
            });
            if (res?.success) console.log('✅ [Admin] booking_confirmation_v1 sent to client (reassigned)');
            else console.warn('⚠️ [Admin] booking_confirmation_v1 to client failed:', res?.error || res?.reason);
          }

          // 3) WhatsApp to new psychologist → therapistconfirmation
          const psychologistPhone = updatedSession.psychologist?.phone || null;
          if (psychologistPhone && meetLink) {
            const res = await whatsapp.sendSessionNotificationPsychologist(psychologistPhone, { event: { session: sessionId, therapist: updatedSession.psychologist_id, change: true, from: currentSession.updated_at },
              therapistName: psychologistName,
              clientName,
              date: updatedSession.scheduled_date,
              time: updatedSession.scheduled_time,
              meetLink,
            });
            if (res?.success) console.log('✅ [Admin] therapistconfirmation sent to new therapist');
            else console.warn('⚠️ [Admin] session_notification_psychologist failed:', res?.error || res?.reason);
          }
        } catch (notifError) {
          console.error('❌ [Admin] Error sending reassignment notifications:', notifError);
          // Don't fail the request if notifications fail
        }
      })();
    }

    // When date/time changes (admin reschedule): send reschedule emails + WhatsApp confirmation
    if (scheduleChanged && tellsPeople) {
      (async () => {
        try {
          const emailService = require('../utils/emailService');
          const whatsapp = require('../utils/whatsapp');
          const oldDate = currentSession.scheduled_date;
          const oldTime = currentSession.scheduled_time;
          const newDate = updatedSession.scheduled_date;
          const newTime = updatedSession.scheduled_time;

          // Resolve client email from users relation if needed
          const { data: clientWithUser } = await supabaseAdmin
            .from('clients')
            .select('id, first_name, last_name, child_name, phone_number, user:users(email)')
            .eq('id', updatedSession.client_id)
            .single();

          const clientEmail = clientWithUser?.user && (
            Array.isArray(clientWithUser.user)
              ? clientWithUser.user?.[0]?.email
              : clientWithUser.user?.email
          );

          const clientName = getClientDisplayName(clientWithUser, 'Client');

          // Resolve psychologist directly to ensure email/phone are always available
          const { data: psychologistRow } = await supabaseAdmin
            .from('psychologists')
            .select('id, first_name, last_name, email, phone')
            .eq('id', updatedSession.psychologist_id)
            .single();

          const psychologistName = `${psychologistRow?.first_name || updatedSession.psychologist?.first_name || ''} ${psychologistRow?.last_name || updatedSession.psychologist?.last_name || ''}`.trim() || 'Psychologist';
          const meetLink = updatedSession.google_meet_link ||
            updatedSession.google_meet_join_url ||
            updatedSession.google_calendar_link ||
            null;

          await emailService.sendRescheduleNotification({
            clientName,
            psychologistName,
            clientEmail: clientEmail || null,
            psychologistEmail: psychologistRow?.email || updatedSession.psychologist?.email || null,
            scheduledDate: newDate,
            scheduledTime: newTime,
            sessionId: updatedSession.id,
            meetLink,
            isFreeAssessment: updatedSession.session_type === 'free_assessment',
            durationMinutes: adminRescheduleMeetMinutes,
            clientPhone: clientWithUser?.phone_number || updatedSession.client?.phone_number || null,
            clientId: updatedSession.client_id
          }, oldDate, oldTime);
          console.log('✅ [Admin] Reschedule notification emails sent');

          // Send rescheduled_link_sharing template to both CLIENT and THERAPIST
          const clientPhone = clientWithUser?.phone_number || updatedSession.client?.phone_number || null;
          if (clientPhone) {
            const waResult = await whatsapp.sendRescheduleNotification(clientPhone, { event: { session: sessionId, therapist: updatedSession.psychologist_id, change: true, from: currentSession.updated_at },
              recipientName: clientName,
              otherPartyName: psychologistName,
              date: newDate,
              time: newTime,
              meetLink,
              recipientRole: 'client',
            });
            if (waResult?.success) {
              console.log('✅ [Admin] Reschedule WhatsApp sent to client (rescheduled_link_sharing)');
            } else {
              console.warn('⚠️ [Admin] Failed to send reschedule WhatsApp to client:', waResult?.error || waResult?.reason);
            }
          }

          const psychologistPhone = psychologistRow?.phone || null;
          if (psychologistPhone) {
            const waResultPsych = await whatsapp.sendRescheduleNotification(psychologistPhone, { event: { session: sessionId, therapist: updatedSession.psychologist_id, change: true, from: currentSession.updated_at },
              recipientName: psychologistName,
              otherPartyName: clientName,
              date: newDate,
              time: newTime,
              meetLink,
            });
            if (waResultPsych?.success) {
              console.log('✅ [Admin] Reschedule WhatsApp sent to psychologist (rescheduled_link_sharing)');
            } else {
              console.warn('⚠️ [Admin] Failed to send reschedule WhatsApp to psychologist:', waResultPsych?.error || waResultPsych?.reason);
            }
          }
        } catch (notifError) {
          console.error('❌ [Admin] Error sending reschedule notifications:', notifError);
          // Do not fail request when notifications fail
        }
      })();
    }

    // Audit trail (S2.7): one row per changed field. A lone status or therapist change can be
    // undone for a few seconds (S2.6, POST /sessions/:id/revert). Awaited so the Undo finds it.
    await logChanges(req, res, 'session', sessionId, sessionChanges(currentSession, updatedSession, req.revertOf, req.auditVia || 'edit'));

    // The session is saved and its people were told; only its payment is not.
    if (paymentFailed) return res.status(500).json(errorResponse('Failed to update the payment details of this session'));
    return res.json(successResponse(updatedSession, 'Session updated successfully'));

  } catch (error) {
    console.error('Update session error:', error);
    return res.status(500).json(errorResponse('Internal server error while updating session'));
  }
};

const getPsychologistAvailabilityForReschedule = async (req, res) => {
  try {
    const { psychologistId } = req.params;
    const { startDate, endDate } = req.query;

    if (!psychologistId) {
      return res.status(400).json(
        errorResponse('Psychologist ID is required')
      );
    }

    if (!startDate || !endDate) {
      return res.status(400).json(
        errorResponse('Both startDate and endDate are required (YYYY-MM-DD format)')
      );
    }

    // ?type=individual|couple cuts the free starts by session length (individual 50 min,
    // couple 80 min, 10-min break after each — utils/sessionSlots.js); ?excludeSessionId frees
    // the slot of the session being rescheduled. Times are IST.
    const { sessionKind, sessionMinutes } = require('../utils/sessionSlots');
    const kind = sessionKind(req.query.type);
    const excludeSessionId = req.query.excludeSessionId || null;

    console.log(`📅 [ADMIN] Getting ${kind} availability for psychologist ${psychologistId} from ${startDate} to ${endDate}`);

    const availabilityService = require('../utils/availabilityCalendarService');
    const { getBookableSlots } = require('../utils/sessionSlots');
    const [availability, bookable] = await Promise.all([
      availabilityService.getPsychologistAvailabilityRange(psychologistId, startDate, endDate),
      getBookableSlots(psychologistId, startDate, endDate, kind, { excludeSessionId })
    ]);
    const freeStartsByDate = new Map(bookable.map((d) => [d.date, d.slots.map((s) => s.displayTime)]));

    // Format the response to match what the frontend expects
    // Frontend expects: { success: true, data: { availability: [...] } }
    // Each item should have: { date, available_slots (array of time strings), time_slots, booked_times, is_available }
    const formattedAvailability = availability.map(day => {
      // available_slots = the bookable session starts for this session type (12-hour, e.g. "9:30 AM")
      const availableSlots = freeStartsByDate.get(day.date) || [];
      
      // Extract all time slots (for reference)
      const allTimeSlots = (day.timeSlots || []).map(slot => slot.displayTime || slot.time || String(slot));
      
      // Extract booked times
      const bookedTimes = (day.timeSlots || [])
        .filter(slot => slot.available === false && slot.reason === 'booked')
        .map(slot => slot.displayTime || slot.time || String(slot));

      const formattedDay = {
        date: day.date,
        is_available: day.is_available !== false && availableSlots.length > 0,
        time_slots: allTimeSlots,
        available_slots: availableSlots, // This is what the frontend uses to display available times
        booked_times: bookedTimes
      };

      console.log(`📅 [ADMIN] Formatted day ${day.date}: ${availableSlots.length} available slots out of ${allTimeSlots.length} total`);
      
      return formattedDay;
    });

    console.log(`✅ [ADMIN] Availability fetched: ${formattedAvailability.length} days`);

      return res.json(
      successResponse({
        type: kind,
        sessionMinutes: sessionMinutes(kind),
        availability: formattedAvailability
      })
    );

  } catch (error) {
    console.error('❌ [ADMIN] Error getting psychologist availability:', error);
      return res.status(500).json(
      errorResponse('Failed to fetch psychologist availability')
    );
  }
};

const getRescheduleRequests = async (req, res) => {
  try {
    const { status } = req.query; // 'pending', 'approved', 'rejected', or undefined for all

    // Get all notifications that are reschedule requests
    // Filter by type='warning' and message contains 'reschedule' or title contains 'Reschedule'
    const allNotifications = await fetchAll(() => supabaseAdmin
      .from('notifications')
      .select('*')
      .or('type.eq.warning,type.eq.info')
      .order('id'), { order: [['created_at', 'desc']] });

    // Filter for reschedule-related notifications
    let rescheduleRequests = allNotifications.filter(notif => 
      (notif.message?.toLowerCase().includes('reschedule') || 
       notif.title?.toLowerCase().includes('reschedule')) &&
      notif.related_type === 'session'
    );

    // Filter by status (use status field or is_approved if available, fallback to is_read for backward compatibility)
    if (status === 'pending') {
      rescheduleRequests = rescheduleRequests.filter(req => 
        (req.status === 'pending' || req.status === undefined) && 
        (!req.is_approved || req.is_approved === false) && 
        !req.is_read
      );
    } else if (status === 'approved') {
      rescheduleRequests = rescheduleRequests.filter(req => 
        req.status === 'approved' || 
        req.is_approved === true || 
        req.is_read
      );
    } else if (status === 'rejected') {
      rescheduleRequests = rescheduleRequests.filter(req => 
        req.status === 'rejected' || 
        req.is_approved === false
      );
    }

    // Batch-fetch sessions to avoid N+1
    const sessionIds = [...new Set((rescheduleRequests || [])
      .map(req => req.related_id)
      .filter(Boolean))];
    let sessionMap = {};
    if (sessionIds.length > 0) {
      const sessions = await fetchAllByIds(sessionIds, (part) => supabaseAdmin
        .from('sessions')
        .select(`
          *,
          client:clients(
            *,
            user:users(email)
          ),
          psychologist:psychologists!sessions_psychologist_id_fkey(*)
        `)
        .in('id', part)
        .order('id'));
      await require('../utils/attachSessionMinutes').attachSessionMinutes(sessions || []);
      (sessions || []).forEach(s => { sessionMap[s.id] = s; });
    }

    const enrichedRequests = (rescheduleRequests || []).map((request) => {
      const session = request.related_id ? sessionMap[request.related_id] : null;
      return {
        ...request,
        session: session || null,
        client: session?.client || null,
        psychologist: session?.psychologist || null
      };
    });

    res.json(successResponse(enrichedRequests || [], 'Reschedule requests fetched successfully'));

  } catch (error) {
    console.error('Get reschedule requests error:', error);
    res.status(500).json(
      errorResponse('Internal server error while fetching reschedule requests')
    );
  }
};

const getPsychologistCalendarEvents = async (req, res) => {
  try {
    const { psychologistId } = req.params;
    const { startDate, endDate } = req.query;

    if (!startDate || !endDate) {
      return res.status(400).json(
        errorResponse('Start date and end date are required')
      );
    }

    // Get psychologist details with Google Calendar credentials
    const { data: psychologist, error: psychologistError } = await supabaseAdmin
      .from('psychologists')
      .select('id, first_name, last_name, email, google_calendar_credentials')
      .eq('id', psychologistId)
      .single();

    if (psychologistError || !psychologist) {
      return res.status(404).json(
        errorResponse('Psychologist not found')
      );
    }

    // Get internal sessions (Koott sessions)
    const { data: internalSessions, error: sessionsError } = await supabaseAdmin
      .from('sessions')
      .select(`
        scheduled_date,
        scheduled_time,
        status,
        session_type,
        duration_minutes,
        package:packages(package_type),
        client:clients(
          first_name,
          last_name,
          child_name
        )
      `)
      .eq('psychologist_id', psychologistId)
      .gte('scheduled_date', startDate)
      .lte('scheduled_date', endDate)
      .in('status', ['booked', 'rescheduled', 'confirmed', 'completed'])
      .order('scheduled_date', { ascending: true });

    if (sessionsError) {
      console.error('Error fetching internal sessions:', sessionsError);
      return res.status(500).json(
        errorResponse('Failed to fetch internal sessions')
      );
    }

    // Get external calendar events if Google Calendar is connected
    let externalEvents = [];
    if (psychologist.google_calendar_credentials) {
      try {
        const googleCalendarService = require('../utils/googleCalendarService');
        
        const startDateObj = new Date(startDate);
        const endDateObj = new Date(endDate);
        
        // Get external events from Google Calendar. getCalendarEvents answers
        // { events, nextSyncToken }; calling .filter on that object showed no event (story 10.1).
        const { events: calendarEvents = [] } = await googleCalendarService.getCalendarEvents(
          psychologist.google_calendar_credentials,
          'primary',
          startDateObj,
          endDateObj
        );

        // Filter out events created by our own system using platform-specific metadata
        // Only exclude events that are positively identified as platform-created
        externalEvents = calendarEvents.filter(event => {
          // Check for platform-specific metadata indicators
          const isPlatformCreated = 
            event.creator?.email === 'no-reply@littleminds' ||
            event.creator?.email === 'assessment.koott@gmail.com' ||
            event.extendedProperties?.private?.littleMindsEvent === 'true' ||
            event.extendedProperties?.private?.koottEvent === 'true' ||
            event.source?.title === 'LittleMinds' ||
            event.source?.title === 'Koott';
          
          // Only exclude if positively identified as platform-created
          // Keep events when metadata is absent (fail-safe: don't exclude by summary text alone)
          return !isPlatformCreated;
        }).map(event => ({
          id: event.id,
          summary: event.summary || 'Untitled Event',
          start: event.start,
          end: event.end,
          location: event.location,
          description: event.description,
          source: 'external'
        }));
      } catch (calendarError) {
        console.error('Error fetching Google Calendar events:', calendarError);
        // Continue without external events if Google Calendar fails
      }
    }

    // Format internal sessions as events: India time with its offset, at the length that was booked
    const { sessionStart } = require('../utils/sessionCancel');
    const istStamp = (d) => new Date(d.getTime() + 330 * 60000).toISOString().replace(/\.\d{3}Z$/, '+05:30');
    const lengthOf = (s) => bookedMinutes({ packageType: s.package?.package_type, sessionType: s.session_type, durationMinutes: s.duration_minutes });
    const internalEvents = internalSessions?.map(session => ({
      id: `internal-${session.scheduled_date}-${session.scheduled_time}`,
      summary: session.client ? 
        `Session with ${session.client.first_name} ${session.client.last_name}${session.client.child_name ? ` (${session.client.child_name})` : ''}` :
        'Session',
      start: {
        dateTime: istStamp(sessionStart(session))
      },
      end: {
        dateTime: istStamp(new Date(sessionStart(session).getTime() + lengthOf(session) * 60000))
      },
      status: session.status,
      session_type: session.session_type,
      source: 'koott'
    })) || [];

    // Combine and sort all events
    const allEvents = [...internalEvents, ...externalEvents].sort((a, b) => {
      const dateA = new Date(a.start.dateTime || a.start.date);
      const dateB = new Date(b.start.dateTime || b.start.date);
      return dateA - dateB;
    });

    res.json(
      successResponse({
        psychologist: {
          id: psychologist.id,
          name: `${psychologist.first_name} ${psychologist.last_name}`,
          email: psychologist.email
        },
        events: allEvents,
        hasGoogleCalendar: !!psychologist.google_calendar_credentials,
        dateRange: { startDate, endDate }
      }, 'Calendar events fetched successfully')
    );

  } catch (error) {
    console.error('Get psychologist calendar events error:', error);
    res.status(500).json(
      errorResponse('Internal server error while fetching calendar events')
    );
  }
};

// Book next package session (admin only) - for clients who prefer admin to book remaining sessions
const bookPackageNextSession = async (req, res) => {
  try {
    const { client_id, package_id, package_group_id, scheduled_date, scheduled_time } = req.body;

    if (!client_id || !package_id || !scheduled_date || !scheduled_time) {
      return res.status(400).json(
        errorResponse('Missing required fields: client_id, package_id, scheduled_date, scheduled_time')
      );
    }

    // Which purchase? The one the clicked session belongs to (package_group_id = purchase id);
    // otherwise the client's oldest purchase of this plan that still has a free slot. (A
    // .maybeSingle() on client + plan errored as soon as a client bought the plan twice.)
    let clientPackage = await purchaseToBookNext({ clientId: client_id, packageId: package_id, groupId: package_group_id });

    // Fallback: if still no client_packages, derive from packages + sessions and create record
    if (!clientPackage) {
      const { data: pkgRow, error: pkgErr } = await supabaseAdmin
        .from('packages')
        .select('id, package_type, session_count, psychologist_id')
        .eq('id', package_id)
        .single();

      if (pkgErr || !pkgRow) {
        return res.status(404).json(
          errorResponse('Package not found')
        );
      }

      const { data: packageSessionsCheck } = await supabaseAdmin
        .from('sessions')
        .select(PLACE_COLUMNS)
        .eq('package_id', package_id)
        .eq('client_id', client_id);

      // A cancelled one with a refund open or sent uses its place too (story 5.8).
      let completedCheck = 0;
      let bookedCheck = 0;
      (await withPlaces(packageSessionsCheck)).forEach(s => {
        if (s.status === 'completed') completedCheck++;
        else if (s.uses_place) bookedCheck++;
      });
      const totalCheck = deriveSessionCount(pkgRow);
      const remainingCheck = Math.max(totalCheck - completedCheck - bookedCheck, 0);

      // Allow booking the next session as long as the package has at least one live
      // session (booked OR completed) and sessions remain. Requiring a *completed*
      // session blocked booking ahead when the first session is still upcoming.
      if (remainingCheck <= 0 || (completedCheck + bookedCheck) === 0) {
        return res.status(404).json(
          errorResponse('No active package found for this client and package')
        );
      }

      const consumedSessions = completedCheck + bookedCheck;
      const remainingSessions = Math.max(totalCheck - consumedSessions, 0);
      // client_packages only has these columns — psychologist_id/package_type/total_sessions/
      // total_amount/amount_paid/purchased_at/first_session_id do NOT exist on this table.
      // That info is derived from the joined `packages` row (pkgRow) elsewhere instead.
      const clientPackagePayload = {
        client_id,
        package_id,
        remaining_sessions: remainingSessions,
        status: remainingSessions > 0 ? 'active' : 'completed',
      };

      const { data: inserted, error: insertErr } = await supabaseAdmin
        .from('client_packages')
        .insert([clientPackagePayload])
        .select('*')
        .single();

      if (insertErr) {
        if (insertErr.code === '23505' || insertErr.message?.includes('unique') || insertErr.message?.includes('duplicate')) {
          const { data: existingRow } = await supabaseAdmin
            .from('client_packages')
            .select(`
              id,
              client_id,
              package_id,
              remaining_sessions,
              package:packages(id, package_type, session_count, psychologist_id)
            `)
            .eq('client_id', client_id)
            .eq('package_id', package_id)
            .maybeSingle();
          if (existingRow) clientPackage = existingRow;
        }
        if (!clientPackage) {
          return res.status(500).json(
            errorResponse('Failed to create package record')
          );
        }
      } else {
        clientPackage = { ...inserted, package: pkgRow };
      }
    }

    const totalSessionsCount = deriveSessionCount(clientPackage);
    const psychologistId = clientPackage.package?.psychologist_id;
    if (!psychologistId) {
      return res.status(400).json(errorResponse('Package has no psychologist'));
    }

    // This purchase's sessions (group id = purchase id). Sessions booked before grouping
    // existed have no group: if this purchase has none yet, it adopts the client's ungrouped
    // sessions of the plan (never another purchase's grouped sessions — merging every session
    // of the plan into one group is what put two packages under one label).
    const purchaseGroupId = clientPackage.id;
    let { data: packageSessions } = await supabaseAdmin
      .from('sessions')
      .select(`${PLACE_COLUMNS}, package_group_id, package_session_number, scheduled_date, scheduled_time, session_type`)
      .eq('package_group_id', purchaseGroupId);
    if (!packageSessions || packageSessions.length === 0) {
      const { data: ungrouped } = await supabaseAdmin
        .from('sessions')
        .select(`${PLACE_COLUMNS}, package_group_id, package_session_number, scheduled_date, scheduled_time, session_type`)
        .eq('package_id', clientPackage.package.id)
        .eq('client_id', client_id)
        .is('package_group_id', null)
        .order('scheduled_date', { ascending: true })
        .order('scheduled_time', { ascending: true });
      const adopt = (ungrouped || []).slice(0, totalSessionsCount);
      for (const [i, s] of adopt.entries()) {
        await supabaseAdmin.from('sessions')
          .update({ package_group_id: purchaseGroupId, package_session_number: i + 1, session_count: totalSessionsCount })
          .eq('id', s.id).is('package_group_id', null);
      }
      packageSessions = adopt;
    }

    let completedCount = 0;
    let bookedCount = 0;
    packageSessions = await withPlaces(packageSessions);
    packageSessions.forEach(s => {
      if (s.status === 'completed') completedCount++;
      else if (s.uses_place) bookedCount++;
    });
    const remainingToBook = Math.max(totalSessionsCount - completedCount - bookedCount, 0);
    if (remainingToBook <= 0) {
      return res.status(400).json(
        errorResponse('No remaining sessions in this package')
      );
    }

    // Skip availability check for admin package bookings (mirrors createManualBooking override behaviour)
    console.log('ℹ️ [bookPackageNextSession] Skipping slot availability check for admin booking');

    const formattedDate = formatDate(scheduled_date);
    const formattedTime = formatTime(scheduled_time);
    const nextDuration = parseInt(req.body.duration_minutes, 10);
    let existingSlotSessions;
    try {
      // Measured at the real length: the admin's chosen duration, else the package's
      // (individual 50 min, couple 80 min), plus the 10-min break.
      existingSlotSessions = await findSlotConflicts(psychologistId, formattedDate, formattedTime, {
        minutes: nextSessionMinutes(clientPackage.package?.package_type, packageSessions, nextDuration)
      });
    } catch (conflictErr) {
      console.error('[bookPackageNextSession] Slot conflict lookup failed:', conflictErr.message);
      return res.status(500).json(
        errorResponse('Could not verify slot availability. Please try again.')
      );
    }

    if (existingSlotSessions.length) {
      return res.status(409).json(
        Object.assign(errorResponse(slotConflictMessage(existingSlotSessions)), { code: 'SLOT_TAKEN' })
      );
    }

    // The place it takes in the package: the lowest one no other session uses.
    const nextSessionNumber = freeNumber(packageSessions, totalSessionsCount);
    const packageType = String(clientPackage.package?.package_type || '').toLowerCase();
    // A package's follow-up takes the type of the sessions already in it (story 12.1,
    // requirement 5; production 3735dd5). Typing it from packages.package_type alone made the
    // follow-ups of a Wix-era couple package typed `package` individual package sessions, and
    // the commission (computeSessionDoctorWallet reads session_type) paid the package rate.
    // No stored row is changed (the data fix for old rows is held, H2).
    const isCouplePackage = packageType.includes('couple') || nextSessionType(packageType, packageSessions) === 'couple';
    const sessionTypeForPackage = isCouplePackage ? 'couple' : 'package';

    const fallbackMeetLink = 'https://meet.google.com/new?hs=122&authuser=0';
    const nowIso = new Date().toISOString();
    const sessionData = {
      client_id,
      psychologist_id: psychologistId,
      package_id: clientPackage.package.id,
      scheduled_date: formattedDate,
      scheduled_time: formattedTime,
      status: 'booked',
      // Package metadata so the row shows as "Package (n/total)" and book-next gating works.
      session_type: sessionTypeForPackage,
      session_count: totalSessionsCount,
      package_session_number: nextSessionNumber,
      // This purchase's group, so "Book Next" only shows on its latest session and the
      // A/B label stays with the right purchase.
      package_group_id: purchaseGroupId,
      google_calendar_event_id: null,
      google_meet_link: fallbackMeetLink,
      google_calendar_link: null,
      price: 0,
      original_scheduled_date: formattedDate,
      ...(nextDuration > 0 ? { duration_minutes: nextDuration } : {}),
      // booking_created_at MUST be set — the admin sessions list filters the "All" tab by this
      // column, and a NULL value would silently hide the row from the bookings page.
      booking_created_at: nowIso,
    };

    const { data: session, error: sessionError } = await insertSessionRow(sessionData, {
      source: 'bookPackageNextSession',
      place: { group: purchaseGroupId, total: totalSessionsCount },
    });

    if (sessionError) {
      if (sessionError.code === 'PACKAGE_REFUNDED') return fail(res, 409, require('../utils/bookingGuard').PACKAGE_REFUNDED, 'PACKAGE_REFUNDED');
      if (sessionError.code === 'NO_PLACE') return res.status(400).json(errorResponse('No remaining sessions in this package'));
      if (sessionError.code === '23505' || sessionError.message?.includes('unique') || sessionError.message?.includes('duplicate')) {
        return res.status(409).json(
          Object.assign(errorResponse('This time slot was just booked by another user. Please select another time.'), { code: 'SLOT_TAKEN' })
        );
      }
      return res.status(500).json(
        errorResponse('Failed to create session')
      );
    }

    const totalSessions = deriveSessionCount(clientPackage);
    // Remaining = package size − this purchase's live sessions (now including the new one).
    const updatedRemaining = Math.max(totalSessions - completedCount - bookedCount - 1, 0);

    await supabaseAdmin
      .from('client_packages')
      .update({
        remaining_sessions: updatedRemaining,
        updated_at: new Date().toISOString()
      })
      .eq('id', clientPackage.id);

    res.json(
      successResponse({
        session,
        message: 'Next package session booked successfully',
        packageInfo: {
          totalSessions,
          completedSessions: completedCount,
          remainingSessions: updatedRemaining
        }
      })
    );

    setImmediate(async () => {
      try {
        const meetLinkService = require('../utils/meetLinkService');
        const emailService = require('../utils/emailService');
        const whatsapp = require('../utils/whatsapp');
        const { data: clientDetails } = await supabaseAdmin
          .from('clients')
          .select('first_name, last_name, child_name, phone_number, user:users(email)')
          .eq('id', client_id)
          .single();
        const { data: psychologistDetails } = await supabaseAdmin
          .from('psychologists')
          .select('first_name, last_name, email, phone')
          .eq('id', psychologistId)
          .single();

        const clientEmail = Array.isArray(clientDetails?.user) ? clientDetails?.user?.[0]?.email : clientDetails?.user?.email;
        const nextPkgMeetMinutes = await minutesOf(session);
        const clientName = getClientDisplayName(clientDetails, 'Client');
        const psychologistName = getPsychologistDisplayName(psychologistDetails);
        const meetSessionData = {
          summary: buildKoottSessionTitle({ clientName, psychologistName }),
          description: buildKoottSessionDescription({
            clientName,
            psychologistName,
            clientPhone: clientDetails?.phone_number,
          }),
          startDate: scheduled_date,
          startTime: scheduled_time,
          endTime: addMinutesToTime(scheduled_time, nextPkgMeetMinutes),
          clientEmail: clientEmail || undefined,
          psychologistEmail: psychologistDetails?.email || undefined
        };
        let userAuth = null;
        const { data: psychAuth } = await supabaseAdmin
          .from('psychologists')
          .select('google_calendar_credentials')
          .eq('id', psychologistId)
          .single();
        if (psychAuth?.google_calendar_credentials) {
          const c = psychAuth.google_calendar_credentials;
          userAuth = { access_token: c.access_token, refresh_token: c.refresh_token, expiry_date: c.expiry_date };
        }
        const meetResult = await meetLinkService.generateSessionMeetLink(meetSessionData, userAuth);
        // Only use real Meet link in email/WhatsApp — never send fallback link to avoid confusion
        const effectiveMeetLink = (meetResult.success && meetResult.meetLink && !meetResult.meetLink.includes('meet.google.com/new'))
          ? meetResult.meetLink
          : null;

        if (meetResult.success && meetResult.meetLink && !meetResult.meetLink.includes('meet.google.com/new')) {
          await supabaseAdmin
            .from('sessions')
            .update({
              google_calendar_event_id: meetResult.eventId,
              google_meet_link: meetResult.meetLink,
              google_meet_join_url: meetResult.meetLink,
              google_meet_start_url: meetResult.meetLink,
              google_calendar_link: meetResult.eventLink || null,
              updated_at: new Date().toISOString()
            })
            .eq('id', session.id);
        }

        const packageInfo = {
          totalSessions,
          completedSessions: completedCount,
          remainingSessions: updatedRemaining,
          packageType: clientPackage.package?.package_type || null
        };

        // Notifications: email + WhatsApp to BOTH client and therapist (same as manual booking).
        // Only send the real Meet link — never the fallback placeholder.
        try {
          const emailResult = await emailService.sendSessionConfirmation({
            clientName, psychologistName,
            sessionDate: scheduled_date, sessionTime: scheduled_time,
            sessionDuration: `${nextPkgMeetMinutes} minutes`,
            clientEmail: clientEmail || undefined,
            psychologistEmail: psychologistDetails?.email || undefined,
            googleMeetLink: effectiveMeetLink, meetLink: effectiveMeetLink,
            googleCalendarEventId: meetResult?.eventId || null,
            sessionId: session.id, amount: 0, price: 0,
            status: 'booked', psychologistId, clientId: client_id, packageInfo,
          });
          if (emailResult?.clientEmailSent === true) {
            await writeSessionDeliveryMarkers(session.id, { email_sent_at: new Date().toISOString() });
          }
        } catch (e) { console.error('[BOOK PACKAGE NEXT] email failed:', e.message); }

        try {
          if (clientDetails?.phone_number) {
            const res = await whatsapp.sendBookingConfirmation(clientDetails.phone_number, { event: { session: session.id, therapist: psychologistId },
              clientName, psychologistName, date: scheduled_date, time: scheduled_time, meetLink: effectiveMeetLink,
            });
            if (res?.success) await writeSessionDeliveryMarkers(session.id, { whatsapp_sent_at: new Date().toISOString() });
          }
          if (psychologistDetails?.phone) {
            await whatsapp.sendSessionNotificationPsychologist(psychologistDetails.phone, { event: { session: session.id, therapist: psychologistId },
              therapistName: psychologistName, clientName, date: scheduled_date, time: scheduled_time, meetLink: effectiveMeetLink,
            });
          }
        } catch (e) { console.error('[BOOK PACKAGE NEXT] whatsapp failed:', e.message); }

        try {
          const sessionReminderService = require('../services/sessionReminderService');
          sessionReminderService.checkAndSendReminderForSessionId(session.id).catch(err =>
            console.error('Priority reminder check error:', err)
          );
        } catch (_) {}
      } catch (asyncErr) {
        console.error('Book package next session async error:', asyncErr);
      }
    });
  } catch (error) {
    console.error('bookPackageNextSession error:', error);
    res.status(500).json(
      errorResponse(publicMessage(error, 'Failed to book next package session'))
    );
  }
};

// Get packages with remaining sessions (admin only) - for Packages tab.
// Returns all client+package combinations that have package sessions, with upcoming booked sessions
// and can_book_next true whenever there are sessions left to book — the earlier sessions of a
// package don't have to be completed first (a 3-pack can have sessions 2 and 3 booked up front).
const getPackagesWithRemainingSessions = async (req, res) => {
  try {
    // Pull sessions that are either:
    //  • Linked to a real packages-table entry (package_id IS NOT NULL), or
    //  • Grouped package sessions with no packages-table row (admin manual packages),
    //    identified by session_type='package' with session_count > 1
    const sessions = await fetchAll(() => supabaseAdmin
      .from('sessions')
      .select('id, client_id, psychologist_id, package_id, package_group_id, session_type, session_count, status, package_cancel_rule, scheduled_date, scheduled_time, price, created_at')
      .or('package_id.not.is.null,session_type.eq.package')
      .neq('session_type', 'free_assessment')
      .order('id'), { order: [['created_at']] });

    if (sessions.length === 0) {
      return res.json(successResponse({ packages: [] }));
    }

    const byKey = {};
    sessions.forEach(s => {
      if (!s.client_id) return;
      // Real package: keyed by client_id + package_id
      if (s.package_id) {
        const key = `pkg_${s.client_id}_${s.package_id}`;
        if (!byKey[key]) byKey[key] = { kind: 'real', client_id: s.client_id, package_id: s.package_id, psychologist_id: s.psychologist_id, sessions: [] };
        byKey[key].sessions.push(s);
        return;
      }
      // Grouped package with no packages-table row: only count if session_count > 1
      if (s.session_type === 'package' && Number(s.session_count) > 1) {
        // Group by client + psychologist + package_group_id (falls back to session_count
        // so pre-group_id rows still collapse into one entry rather than one per session).
        const groupId = s.package_group_id || `count_${s.session_count}`;
        const key = `grp_${s.client_id}_${s.psychologist_id}_${groupId}`;
        if (!byKey[key]) byKey[key] = {
          kind: 'grouped',
          client_id: s.client_id,
          psychologist_id: s.psychologist_id,
          package_id: null,
          session_count: s.session_count,
          plan_name: null,
          group_id: groupId,
          sessions: [],
        };
        byKey[key].sessions.push(s);
      }
    });

    // Only look up real packages (skip grouped entries, which have package_id = null)
    const packageIds = [...new Set(Object.values(byKey).filter(p => p.kind === 'real').map(p => p.package_id))];
    let packagesMap = {};
    if (packageIds.length > 0) {
      const rows = await fetchAllByIds(packageIds, (part) => supabaseAdmin
        .from('packages')
        .select('id, name, package_type, session_count, psychologist_id, price')
        .in('id', part)
        .order('id'));
      packagesMap = rows.reduce((acc, p) => { acc[p.id] = p; return acc; }, {});
    }
    // Reference for later — also used in psychIds collection below
    const packages = Object.values(packagesMap);

    const clientIds = [...new Set(Object.values(byKey).map(p => p.client_id))];
    const clients = await fetchAllByIds(clientIds, (part) => supabaseAdmin
      .from('clients')
      .select('id, first_name, last_name, child_name')
      .in('id', part)
      .order('id'));
    const clientsMap = clients.reduce((acc, c) => { acc[c.id] = c; return acc; }, {});

    const psychIds = [...new Set([...Object.values(byKey).map(p => p.psychologist_id), ...(packages || []).map(p => p.psychologist_id)].filter(Boolean))];
    const psychologists = await fetchAllByIds(psychIds, (part) => supabaseAdmin
      .from('psychologists')
      .select('id, first_name, last_name')
      .in('id', part)
      .order('id'));
    const psychologistsMap = psychologists.reduce((acc, p) => { acc[p.id] = p; return acc; }, {});

    const bookedStatuses = ['booked', 'scheduled', 'reschedule_requested', 'rescheduled'];

    // The length of each row's next session, by the sessions of the purchase that Book next adds to.
    // The client bought this plan twice, and not the same: the one with a session left decides.
    for (const entry of Object.values(byKey)) {
      const type = entry.kind === 'real' ? packagesMap[entry.package_id]?.package_type : null;
      entry.minutes = nextSessionMinutes(type, entry.sessions);
      if (entry.kind !== 'real' || !packagesMap[entry.package_id]) continue;
      const groups = [...new Set(entry.sessions.map((s) => s.package_group_id || null))];
      if (groups.length < 2 || new Set(groups.map((g) => nextSessionMinutes(type, entry.sessions.filter((s) => (s.package_group_id || null) === g)))).size < 2) continue;
      const purchase = await purchaseToBookNext({ clientId: entry.client_id, packageId: entry.package_id });
      if (purchase) entry.minutes = nextSessionMinutes(type, sessionsOf(purchase, entry.sessions));
    }

    const placed = new Map((await withPlaces(sessions)).map((s) => [s.id, s.uses_place])); // a refunded place is not free
    const result = [];
    Object.values(byKey).forEach(entry => {
      // Resolve package metadata — a real package looks it up; grouped entries synthesize one
      const pkg = entry.kind === 'real' ? packagesMap[entry.package_id] : null;
      const total = entry.kind === 'real'
        ? (pkg?.session_count || 0)
        : (Number(entry.session_count) || 0);
      // For real packages: require pkg metadata to exist
      if (entry.kind === 'real' && !pkg) return;

      let completed = 0;
      let booked = 0;
      const upcomingSessions = [];
      entry.sessions.forEach(s => {
        if (s.status === 'completed') completed++;
        else if (placed.get(s.id)) booked++;
        if (bookedStatuses.includes(s.status) && s.scheduled_date && s.scheduled_time) {
          upcomingSessions.push({
            id: s.id,
            scheduled_date: s.scheduled_date,
            scheduled_time: s.scheduled_time,
            status: s.status
          });
        }
      });
      upcomingSessions.sort((a, b) => {
        const d = (a.scheduled_date || '').localeCompare(b.scheduled_date || '');
        return d !== 0 ? d : (a.scheduled_time || '').localeCompare(b.scheduled_time || '');
      });
      const remaining = Math.max(total - completed - booked, 0);
      const canBookNext = remaining > 0;

      // Skip fully completed packages - they belong in the Completed tab only
      if (total > 0 && completed >= total) return;

      const client = clientsMap[entry.client_id];
      const psychologist = psychologistsMap[entry.psychologist_id] || (pkg && psychologistsMap[pkg.psychologist_id]);
      const psychId = psychologist?.id || entry.psychologist_id || (pkg && pkg.psychologist_id) || null;

      if (entry.kind === 'real') {
        result.push({
          client_id: entry.client_id,
          psychologist_id: psychId,
          package_id: entry.package_id,
          client: client || { id: entry.client_id, first_name: '', last_name: '' },
          psychologist: psychologist || { id: psychId, first_name: '', last_name: '' },
          package: {
            id: pkg.id,
            name: pkg.name || null,
            package_type: pkg.package_type,
            price: pkg.price ?? null,
            session_count: total,
            total_sessions: total,
            completed_sessions: completed,
            remaining_sessions: remaining,
            can_book_next: canBookNext
          },
          session_minutes: entry.minutes, // of the next session, unless staff type one
          upcoming_sessions: upcomingSessions
        });
      } else {
        // Grouped package with no packages-table row — synthesize metadata
        result.push({
          client_id: entry.client_id,
          psychologist_id: psychId,
          package_id: null,
          package_group_id: entry.group_id,
          client: client || { id: entry.client_id, first_name: '', last_name: '' },
          psychologist: psychologist || { id: psychId, first_name: '', last_name: '' },
          package: {
            id: null,
            name: entry.plan_name || `Package (${total} sessions)`,
            package_type: 'grouped',
            price: null,
            session_count: total,
            total_sessions: total,
            completed_sessions: completed,
            remaining_sessions: remaining,
            can_book_next: canBookNext,
            source: 'grouped'
          },
          session_minutes: entry.minutes, // of the next session, unless staff type one
          upcoming_sessions: upcomingSessions
        });
      }
    });

    return res.json(successResponse({ packages: result }));
  } catch (error) {
    console.error('getPackagesWithRemainingSessions error:', error);
    res.status(500).json(
      errorResponse(publicMessage(error, 'Failed to fetch packages with remaining sessions'))
    );
  }
};

/**
 * Returns stable A/B/C labels for clients who have MORE THAN ONE package with the same
 * therapist. Computed over ALL package sessions (not a paginated page), so the label for a
 * given package never changes based on the current filter, search, or page in the UI.
 *
 * Response shape:
 *   { labels: { "<clientId>|<psychId>": { "<package_group_id>": "A", "<group2>": "B" } } }
 * Only pairs with >1 distinct package group are included (a lone package needs no label).
 * Each group is one purchase (package_group_id = client_packages.id). Ordered by purchase
 * date, so a label never moves when a session is rescheduled or a newer package's first
 * session is booked earlier; groups with no purchase record fall back to their earliest
 * session date. Labels run A … Z, then A1 … Z1, A2 … (services/packageService packageLabel).
 */
const getPackageLabels = async (req, res) => {
  try {
    const all = await fetchAll(() => supabaseAdmin
      .from('sessions')
      .select('id, client_id, psychologist_id, package_group_id, scheduled_date, session_type, session_count')
      .or('session_type.eq.package,session_count.gt.1')
      .order('id'));

    // pair -> { groupId: earliestDate }
    const pairs = {};
    for (const s of all) {
      if (!s.client_id || !s.psychologist_id || !s.package_group_id) continue;
      const isPkg = s.session_type === 'package' || Number(s.session_count) > 1;
      if (!isPkg) continue;
      const pair = `${s.client_id}|${s.psychologist_id}`;
      const d = s.scheduled_date || '9999-12-31';
      pairs[pair] = pairs[pair] || {};
      if (!pairs[pair][s.package_group_id] || d < pairs[pair][s.package_group_id]) {
        pairs[pair][s.package_group_id] = d;
      }
    }

    // Purchase date per group (the group id is the purchase id).
    const multi = Object.keys(pairs).filter((pair) => Object.keys(pairs[pair]).length > 1);
    const groupIds = [...new Set(multi.flatMap((pair) => Object.keys(pairs[pair])))];
    const purchaseById = {};
    const purchases = await fetchAllByIds(groupIds, (part) => supabaseAdmin
      .from('client_packages')
      .select('id, purchased_at, created_at')
      .in('id', part)
      .order('id'));
    purchases.forEach((p) => { purchaseById[p.id] = p; });

    const labels = {};
    for (const pair of multi) {
      // Same order as "oldest purchase first" everywhere else (purchase day, then created).
      // A group with no purchase record uses its first session date in place of both.
      const groups = Object.entries(pairs[pair])
        .map(([gid, firstSession]) => purchaseById[gid] || { id: gid, purchased_at: firstSession, created_at: firstSession })
        .sort(comparePurchases);
      labels[pair] = {};
      groups.forEach((g, i) => {
        labels[pair][g.id] = packageLabel(i); // A … Z, A1 … Z1, A2 …
      });
    }

    return res.json(successResponse({ labels }));
  } catch (error) {
    console.error('getPackageLabels error:', error);
    return res.status(500).json(
      errorResponse(publicMessage(error, 'Failed to compute package labels'))
    );
  }
};

/**
 * GET /api/admin/event-registrations → { events: [{ event_slug, event_title, registrations }] }.
 * With ?page=&limit= (utils/listPaging, the CSV export) it answers flat rows instead, newest
 * first: { registrations: [{ id, event_slug, event_title, full_name, email, country_code,
 * phone, whatsapp_e164, session_join_url, attendance_status, created_at }],
 * pagination: { page, limit, total } }, filtered by ?event=<slug>, ?status=<attendance> and
 * ?q= (name, email or event slug).
 */
/**
 * Staff's list of event registrations reads the phone-keyed workshop rows as before and, from
 * migration 0050, each row's user_id (the signed-in user who registered on
 * /api/events/:slug/registration; null for workshop rows) and cancelled_at (story 6.4).
 */
const REGISTRATION_COLUMNS = 'id, event_slug, name, email, phone, metadata, attendance_status, created_at';
const REGISTRATION_COLUMNS_0050 = `${REGISTRATION_COLUMNS}, user_id, cancelled_at`;
const { isUnknownColumn } = require('../utils/optionalColumns');
const registrationLink = (row) => ({ user_id: row.user_id ?? null, cancelled_at: row.cancelled_at ?? null });

const getEventRegistrationsPage = async (req, res, paging) => {
  const { pagedRows, paginationOf } = require('../utils/listPaging');
  const filtered = (opts, columns = REGISTRATION_COLUMNS_0050) => {
    let q = supabaseAdmin.from('event_registrations')
      .select(columns, opts)
      .order('created_at', { ascending: false });
    if (req.query.event) q = q.eq('event_slug', String(req.query.event).slice(0, 200));
    if (req.query.status) q = q.eq('attendance_status', String(req.query.status).slice(0, 40));
    const term = searchTerm(req.query.q, { max: 80 });
    if (term) q = q.or(ilikeAny(['name', 'email', 'event_slug'], term));
    return q;
  };
  let { data, count, error } = await pagedRows((opts) => filtered(opts).order('id'), paging);
  if (isUnknownColumn(error)) { // before migration 0050: the phone-keyed rows as before
    ({ data, count, error } = await pagedRows((opts) => filtered(opts, REGISTRATION_COLUMNS).order('id'), paging));
  }
  if (error) {
    const msg = error.message || String(error);
    if (msg.includes('does not exist') || msg.includes('schema cache')) {
      return res.status(503).json(errorResponse('Event registrations table not found. Run backend/scripts/create-event-registrations.sql in Supabase SQL Editor.'));
    }
    console.error('getEventRegistrations (page):', error.code || 'error');
    return res.status(500).json(errorResponse('Failed to load event registrations'));
  }
  const rows = data || [];
  const slugs = [...new Set(rows.map((r) => r.event_slug).filter(Boolean))];
  const { data: pages } = slugs.length
    ? { data: await fetchAllByIds(slugs, (part) => supabaseAdmin.from('event_pages').select('slug, title, content').in('slug', part).order('slug'), { key: 'slug' }) }
    : { data: [] };
  const titleOf = new Map(pages.map((p) => [p.slug, p.title || p.content?.cms_data?.title || p.content?.cms_data?.hero?.title || null]));
  return res.json(successResponse({
    registrations: rows.map((row) => {
      const meta = row.metadata || {};
      const slug = row.event_slug || 'unknown';
      return {
        id: row.id,
        event_slug: slug,
        event_title: titleOf.get(slug) || meta.event_title || slug.replace(/-/g, ' '),
        full_name: row.name,
        email: row.email,
        country_code: meta.country_code,
        phone: row.phone,
        whatsapp_e164: meta.whatsapp_e164,
        session_join_url: meta.session_join_url || null,
        attendance_status: row.attendance_status,
        created_at: row.created_at,
        ...registrationLink(row),
      };
    }),
    pagination: paginationOf(paging, count),
  }));
};

const getEventRegistrations = async (req, res) => {
  try {
    const paging = require('../utils/listPaging').pagingOf(req.query);
    if (paging) return await getEventRegistrationsPage(req, res, paging);
    const readAll = (columns) => fetchAll(() => supabaseAdmin
      .from('event_registrations')
      .select(columns)
      .order('id'), { order: [['created_at', 'desc']] }).then((data) => ({ data, error: null }), (failed) => ({ data: null, error: failed }));
    let { data: rawEvents, error } = await readAll(REGISTRATION_COLUMNS_0050);
    if (isUnknownColumn(error)) ({ data: rawEvents, error } = await readAll(REGISTRATION_COLUMNS)); // before 0050

    if (error) {
      const msg = error.message || String(error);
      if (msg.includes('does not exist') || msg.includes('schema cache')) {
        return res.status(503).json(
          errorResponse(
            'Event registrations table not found. Run backend/scripts/create-event-registrations.sql in Supabase SQL Editor.'
          )
        );
      }
      return res.status(500).json(errorResponse(msg));
    }

    const bySlug = new Map();

    // Fetch all defined events from event_pages
    const pageEvents = await fetchAll(() => supabaseAdmin
      .from('event_pages')
      .select('id, slug, title, content, created_at')
      .order('id'), { order: [['created_at']] });

    if (pageEvents) {
      for (const pEvent of pageEvents) {
        const slug = pEvent.slug;
        const title = pEvent.title || pEvent.content?.cms_data?.title || pEvent.content?.cms_data?.hero?.title || slug.replace(/-/g, ' ');
        if (!bySlug.has(slug)) {
          bySlug.set(slug, {
            event_slug: slug,
            event_title: title,
            registrations: [],
          });
        }
      }
    }

    // Fetch legacy events from CMS
    const cmsEvents = await fetchAll(() => supabaseAdmin
      .from('cms')
      .select('key, data')
      .like('key', 'event_%')
      .order('key'), { key: 'key' });

    if (cmsEvents) {
      for (const cmsEvent of cmsEvents) {
        const slug = cmsEvent.key.startsWith('event_') ? cmsEvent.key.substring(6) : cmsEvent.key;
        if (!bySlug.has(slug)) {
          const title = cmsEvent.data?.title || slug.replace(/-/g, ' ');
          bySlug.set(slug, {
            event_slug: slug,
            event_title: title,
            registrations: [],
          });
        }
      }
    }

    for (const row of rawEvents || []) {
      const slug = row.event_slug || 'unknown';
      const meta = row.metadata || {};
      const eventTitle = meta.event_title || slug.replace(/-/g, ' ');

      if (!bySlug.has(slug)) {
        bySlug.set(slug, {
          event_slug: slug,
          event_title: eventTitle,
          registrations: [],
        });
      }
      const ev = bySlug.get(slug);
      if (eventTitle.length > (ev.event_title?.length || 0)) {
        ev.event_title = eventTitle;
      }
      ev.registrations.push({
        id: row.id,
        full_name: row.name,
        email: row.email,
        country_code: meta.country_code,
        phone: row.phone,
        whatsapp_e164: meta.whatsapp_e164,
        session_join_url: meta.session_join_url || null,
        attendance_status: row.attendance_status,
        created_at: row.created_at,
        ...registrationLink(row),
      });
    }

    const events = Array.from(bySlug.values());
    res.json(successResponse({ events }));
  } catch (err) {
    console.error('getEventRegistrations:', err);
    res.status(500).json(errorResponse(publicMessage(err, 'Failed to load event registrations')));
  }
};

const createEventRegistration = async (req, res) => {
  try {
    const body = req.body || {};
    
    const event_slug = String(body.event_slug || '').trim();
    const name = String(body.full_name || '').trim();
    const email = String(body.email || '').trim().toLowerCase();
    
    if (!event_slug || !name || !email) {
      return res.status(400).json(errorResponse('Event slug, full name, and email are required.'));
    }

    const newRegistration = {
      event_slug,
      name,
      email,
      attendance_status: 'pending',
      metadata: {
        event_title: String(body.event_title || '').trim(),
      }
    };

    const { data, error } = await supabaseAdmin
      .from('event_registrations')
      .insert(newRegistration)
      .select('id, event_slug, name, email, phone, metadata, attendance_status, created_at')
      .single();

    if (error) {
      const msg = error.message || String(error);
      if (error.code === '23505' || msg.includes('duplicate') || msg.includes('unique')) {
        return res.status(409).json(errorResponse('This email is already registered for the selected event.'));
      }
      return res.status(500).json(errorResponse(msg));
    }

    // Every event registration is also a lead for Operations, tagged with the event
    // (the website form does the same in routes/events.js).
    require('../utils/leads').upsertSourceLead({
      source: 'event', sourceRef: data?.id, sourceDetail: newRegistration.metadata.event_title || event_slug,
      name, email, phone: data?.phone || null,
    });

    // After successfully registering manually, send the invitation email.
    try {
      const { data: eventPage } = await supabaseAdmin
        .from('event_pages')
        .select('content')
        .eq('slug', event_slug)
        .single();

      const cms = eventPage?.content?.cms_data || {};
      const sessionJoinUrl = String(cms.sessionJoinUrl || '').trim();
      const actualEventTitle = String(cms?.hero?.title || eventPage?.content?.seo_title || body.event_title || event_slug).trim();

      await emailService.sendEventRegistrationConfirmation({
        to: email,
        fullName: name,
        eventTitle: actualEventTitle,
        sessionJoinUrl,
        registrationId: data?.id,
      });
      console.log(`Sent registration confirmation email to ${email} for event ${event_slug}`);
    } catch (emailErr) {
      console.warn('Failed to send registration confirmation email after manual registration:', emailErr);
    }

    return res.json(successResponse({ registration: data }, 'Registration created successfully'));
  } catch (err) {
    console.error('createEventRegistration:', err);
    return res.status(500).json(errorResponse(publicMessage(err, 'Failed to create registration')));
  }
};

const updateEventRegistration = async (req, res) => {
  try {
    const { registrationId } = req.params;
    const body = req.body || {};
    const patch = {};

    if (body.full_name !== undefined) patch.name = String(body.full_name || '').trim();
    if (body.email !== undefined) patch.email = String(body.email || '').trim().toLowerCase();
    if (body.phone !== undefined) patch.phone = String(body.phone || '').trim();
    if (body.event_slug !== undefined) patch.event_slug = String(body.event_slug || '').trim();
    if (body.attendance_status !== undefined) patch.attendance_status = String(body.attendance_status || '').trim();

    // If metadata fields are being updated, we need to merge them
    const hasMetaUpdates =
      body.country_code !== undefined ||
      body.whatsapp_e164 !== undefined ||
      body.session_join_url !== undefined ||
      body.event_title !== undefined;

    // Always fetch existing record to check for metadata updates and attendance changes
    const { data: existing } = await supabaseAdmin
      .from('event_registrations')
      .select('metadata, attendance_status, event_slug, name, email')
      .eq('id', registrationId)
      .single();

    if (!existing) {
      return res.status(404).json(errorResponse('Registration not found.'));
    }

    if (hasMetaUpdates) {
      const currentMeta = existing?.metadata || {};
      patch.metadata = { ...currentMeta };

      if (body.country_code !== undefined) patch.metadata.country_code = String(body.country_code || '').trim();
      if (body.whatsapp_e164 !== undefined) patch.metadata.whatsapp_e164 = String(body.whatsapp_e164 || '').trim();
      if (body.session_join_url !== undefined) patch.metadata.session_join_url = body.session_join_url ? String(body.session_join_url).trim() : null;
      if (body.event_title !== undefined) patch.metadata.event_title = String(body.event_title || '').trim();
    }

    if (patch.name !== undefined && patch.name.length < 2) {
      return res.status(400).json(errorResponse('Please provide a valid full name.'));
    }
    if (patch.email !== undefined) {
      if (!isValidEmail(patch.email)) {
        return res.status(400).json(errorResponse('Please provide a valid email.'));
      }
    }
    if (patch.phone !== undefined && patch.phone.length < 6) {
      return res.status(400).json(errorResponse('Please provide a valid phone number.'));
    }
    if (patch.event_slug !== undefined && !patch.event_slug) {
      return res.status(400).json(errorResponse('Event slug cannot be empty.'));
    }

    if (Object.keys(patch).length === 0) {
      return res.status(400).json(errorResponse('No fields provided to update.'));
    }

    const { data, error } = await supabaseAdmin
      .from('event_registrations')
      .update(patch)
      .eq('id', registrationId)
      .select(
        'id, event_slug, name, email, phone, metadata, attendance_status, created_at'
      )
      .single();

    if (error) {
      const msg = error.message || String(error);
      if (error.code === '23505' || msg.includes('duplicate') || msg.includes('unique')) {
        return res.status(409).json(errorResponse('This email is already registered for the selected event.'));
      }
      if (msg.includes('not found') || msg.includes('No rows')) {
        return res.status(404).json(errorResponse('Registration not found.'));
      }
      return res.status(500).json(errorResponse(msg));
    }

    // Trigger Certificate Generation if attendance_status changed to 'attended'
    if (patch.attendance_status === 'attended' && existing.attendance_status !== 'attended') {
      try {
        const eventSlug = existing.event_slug;
        const { data: eventPage } = await supabaseAdmin
          .from('event_pages')
          .select('cms_data, content')
          .eq('slug', eventSlug)
          .single();

        if (eventPage) {
          const content = eventPage.content || {};
          const cms = content.cms_data || eventPage.cms_data || {};
          
          const eventTitle = String(cms?.hero?.title || content?.seo_title || eventSlug).trim();
          const topic = String(cms?.topic || eventTitle).trim();
          const speaker = String(cms?.speaker || 'Speaker').trim();
          const date = String(cms?.date || '').trim();
          const time = String(cms?.time || '').trim();
          
          const fullName = data.name || data.full_name || 'Participant';

          const certificateTextTemplate = cms?.certificateText || null;
          const certificateTemplateUrl = cms?.certificateTemplateUrl || null;

          const pdfBuffer = await generateCertificate({
            participantName: fullName,
            eventTitle,
            topic,
            speaker,
            date,
            time,
            certificateTextTemplate,
            certificateTemplateUrl
          });

          const materials = cms?.materials || [];

          await emailService.sendEventCertificate({
            to: data.email,
            fullName,
            eventTitle,
            pdfBuffer,
            materials,
            registrationId: data.id
          });
          console.log(`Certificate emailed to ${data.email} for ${eventTitle}`);
        }
      } catch (certError) {
        console.error('Failed to generate or send certificate:', certError);
        // We don't fail the API request if the certificate email fails
      }
    }

    return res.json(successResponse({ registration: data }, 'Registration updated successfully'));
  } catch (err) {
    console.error('updateEventRegistration:', err);
    return res.status(500).json(errorResponse(publicMessage(err, 'Failed to update registration')));
  }
};

const deleteEventRegistration = async (req, res) => {
  try {
    const { registrationId } = req.params;
    const { error } = await supabaseAdmin
      .from('event_registrations')
      .delete()
      .eq('id', registrationId);

    if (error) {
      return res.status(500).json(errorResponse(publicMessage(error, 'Failed to delete registration')));
    }

    return res.json(successResponse(null, 'Registration deleted successfully'));
  } catch (err) {
    console.error('deleteEventRegistration:', err);
    return res.status(500).json(errorResponse(publicMessage(err, 'Failed to delete registration')));
  }
};


/**
 * Therapist roster with booking activity — the native replacement for the old
 * Wix "therapists discovered from the booking mirror" screen.
 *
 * That screen existed because Wix bookings carried a therapist NAME with no foreign key,
 * so therapists had to be discovered from booking payloads and matched back to the
 * psychologists table by name/email. Native bookings carry psychologist_id, so this
 * aggregates sessions by that FK instead — no fuzzy matching, no unlinked rows.
 *
 * Optional ?dateFrom / ?dateTo (IST calendar YYYY-MM-DD) scope the counts the same way the
 * bookings page does: a session counts if it was SCHEDULED in the range or BOOKED in it.
 */
const getTherapistsSummary = async (req, res) => {
  try {
    const { dateFrom, dateTo } = req.query;

    const psychologists = await fetchAll(() => supabaseAdmin
      .from('psychologists')
      .select('id, email, first_name, last_name, phone, designation, profile_picture_url, cover_image_url, description, card_intro, experience_years, area_of_expertise, shown_on_site, created_at, google_calendar_credentials')
      .order('id'));

    const sessionQuery = () => {
      const query = supabaseAdmin
        .from('sessions')
        .select('id, psychologist_id, status, price, created_at, booking_created_at, source')
        .neq('session_type', 'free_assessment')
        .order('id');
      if (dateFrom && dateTo) {
        return query.or(
          `and(scheduled_date.gte.${dateFrom},scheduled_date.lte.${dateTo}),` +
          `and(created_at.gte.${dateFrom}T00:00:00.000+05:30,created_at.lte.${dateTo}T23:59:59.999+05:30)`
        );
      }
      if (dateFrom) return query.gte('created_at', `${dateFrom}T00:00:00.000+05:30`);
      if (dateTo) return query.lte('created_at', `${dateTo}T23:59:59.999+05:30`);
      return query;
    };
    const sessions = await fetchAll(sessionQuery);

    // Aggregate per psychologist_id.
    const stats = new Map();
    let unassignedBookings = 0;
    for (const s of sessions) {
      if (!s.psychologist_id) { unassignedBookings += 1; continue; }
      let row = stats.get(s.psychologist_id);
      if (!row) {
        row = { bookingsCount: 0, completedCount: 0, revenue: 0, latestBookingAt: null };
        stats.set(s.psychologist_id, row);
      }
      row.bookingsCount += 1;
      if (String(s.status || '').toLowerCase() === 'completed') row.completedCount += 1;
      row.revenue += parseFloat(s.price) || 0;
      const bookedAt = getSessionBookingCreatedAtIso(s);
      if (bookedAt && (!row.latestBookingAt || bookedAt > row.latestBookingAt)) {
        row.latestBookingAt = bookedAt;
      }
    }

    const therapists = psychologists.map((p) => {
      const st = stats.get(p.id) || { bookingsCount: 0, completedCount: 0, revenue: 0, latestBookingAt: null };
      return {
        name: `${p.first_name || ''} ${p.last_name || ''}`.trim() || null,
        email: p.email || null,
        phone: p.phone || null,
        bookingsCount: st.bookingsCount,
        completedCount: st.completedCount,
        revenue: Math.round(st.revenue),
        latestBookingAt: st.latestBookingAt,
        psychologist: {
          id: p.id,
          email: p.email,
          phone: p.phone,
          firstName: p.first_name,
          lastName: p.last_name,
          designation: p.designation,
          profilePictureUrl: p.profile_picture_url,
          // Snake_case duplicates: the therapists page prefills its edit form straight from
          // this object and reads the DB column names.
          profile_picture_url: p.profile_picture_url,
          cover_image_url: p.cover_image_url,
          description: p.description,
          card_intro: p.card_intro,
          experience_years: p.experience_years,
          area_of_expertise: p.area_of_expertise,
          shown_on_site: p.shown_on_site ?? null, // on koott.in (story 2.4); set by its own command
          createdAt: p.created_at,
          google_calendar_connected: !!p.google_calendar_credentials,
        },
      };
    }).sort((a, b) => {
      // Most recently active first; never-booked therapists fall to the bottom by name.
      if (a.latestBookingAt && b.latestBookingAt) return b.latestBookingAt.localeCompare(a.latestBookingAt);
      if (a.latestBookingAt) return -1;
      if (b.latestBookingAt) return 1;
      return String(a.name || '').localeCompare(String(b.name || ''));
    });

    return res.json(successResponse({
      therapists,
      summary: {
        therapistCount: therapists.length,
        // The page's footer reads this name.
        psychologistsTableCount: therapists.length,
        linkedCount: therapists.filter((t) => t.bookingsCount > 0).length,
        bookingsScanned: sessions.length,
        unassignedBookings,
      },
    }));
  } catch (error) {
    console.error('[getTherapistsSummary]', error);
    return res.status(500).json(errorResponse('Failed to build therapist summary'));
  }
};

module.exports = {
  getTherapistsSummary,
  getAllUsers,
  getUserDetails,
  updateUserRole,
  deactivateUser,
  getPlatformStats,
  searchUsers,
  getRecentUsers,
  getRecentBookings,
  getEventRegistrations,
  createEventRegistration,
  updateEventRegistration,
  deleteEventRegistration,
  getAllPsychologists,
  getPsychologistBookingDetails,
  createPsychologist,
  updatePsychologist,
  deletePsychologist,
  updateAllPsychologistsAvailability,
  createUser,
  updateUser,
  deleteUser,
  updateSession,
  getPsychologistAvailabilityForReschedule,
  createManualBooking,
  createManualPackageBooking,
  createRecordOnlyBooking,
  createRecordOnlyPackage,
  bookPackageNextSession,
  getPackagesWithRemainingSessions,
  getPackageLabels,
  getRescheduleRequests,
  getPsychologistCalendarEvents
};
