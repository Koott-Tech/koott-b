/**
 * Undo for reversible session actions (admin redesign S2.6).
 *
 *   POST /api/admin/sessions/:sessionId/revert
 *   body     { field: 'status' | 'psychologist_id', to: <the value before the change> }
 *   200 →    { success: true, data: { session: { id, status, psychologist_id }, reverted: { field, from, to, change_id },
 *                                     meetLinkRecreated?: boolean } }
 *   409 →    { success: false, message, code: 'nothing_to_undo' | 'already_undone' | 'too_late'
 *                                            | 'not_previous_value' | 'changed_since' | 'slot_taken' | 'not_undoable'
 *                                            | 'commission_paid' }
 *
 * The frontend's Undo toast (8 s) calls it. Which changes can be undone is decided when they
 * are made: they write an audit_logs row with details { field, from, to, undoable: true }
 * (utils/accessLog.js). Today that is
 *   - status  → no_show     PUT   /sessions/:id/no-show      (no_show_by is cleared again)
 *   - status  → on_hold     PATCH /sessions/:id/cancel-only  (a new Meet link and calendar event are made)
 *   - status  (inline edit) PUT   /sessions/:id with only status changed
 *   - therapist (inline)    PUT   /sessions/:id with only psychologist_id changed
 *                           (run through the same edit, so the calendar moves back and the
 *                           client and therapist are told, as for any reassignment)
 *   - status  → completed   POST  /sessions/:id/complete     (revertCompletion below)
 * Cancel & refund and transfer are not undoable (emails, refunds, fees): they log undoable false.
 *
 * Undoing a completion (body { field: 'status', to: <status before completing> }) puts back
 * everything completing did that can be put back, in an order that stays consistent if a step
 * fails:
 *   1. refuses with 409 'commission_paid' when a commission_history row of the session is
 *      settled (payment_status 'paid' or a payment_id): the therapist has been paid for it;
 *   2. refuses with 409 'slot_taken' when the session goes back to a slot-holding status and
 *      the slot was booked meanwhile;
 *   3. deletes the commission_history row this completion made (only while still unpaid; a
 *      completed session without one is a state finance already handles);
 *   4. puts status and completion_date back (only while still 'completed'); if that fails the
 *      commission is calculated again, so the session is never left completed-without-it by us
 *      nor un-completed-with-it;
 *   5. puts the free_assessments status back and deletes the client's "Session completed"
 *      in-app notification (best effort, failures logged).
 * Summary, notes and report typed in the completion form stay on the session (no data is lost;
 * completing again shows and overwrites them). No email or WhatsApp goes out on completion.
 * 200 then also carries completionUndone: { commissionRemoved, notificationRemoved, freeAssessmentRestored }.
 *
 * Guards: the latest change of that field on that session must be undoable, at most
 * REVERT_WINDOW_MS old, not itself an undo, and the session must still hold its `to` value;
 * `to` in the body must equal its `from`. Admins may undo anyone's change; other staff
 * (Operations share the bookings page) only their own. The undo is logged with
 * details { field, from, to, revert_of: <audit row id> }.
 */
const { supabaseAdmin } = require('../config/supabase');
const { logChanges, change } = require('../utils/accessLog');
const { isAdmin, UUID_RE } = require('../utils/staffRoles');
const { priceBefore, logReturn } = require('../utils/priceBack');
const { withTherapistLock } = require('../utils/therapistLock');
const { innerCall } = require('../utils/innerCall');

/** The toast shows Undo for 8 s; this leaves room for a slow phone network. */
const REVERT_WINDOW_MS = 60 * 1000;
const FIELDS = ['status', 'psychologist_id'];
/** Statuses an on_hold session can go back to, which need a Meet link again. */
const MEET_STATUSES = ['booked', 'rescheduled', 'reschedule_requested', 'scheduled', 'confirmed'];

const ok = (res, data) => res.status(200).json({ success: true, data });
// One error envelope for every failure (story 13.3, AD-10): { success: false, message, code }.
const { fail } = require('../utils/envelope');

/** The newest change of `field` on the session (audit_logs, written by utils/accessLog). */
async function latestChange(sessionId, field) {
  const { data, error } = await supabaseAdmin.from('audit_logs')
    .select('id, user_id, details, timestamp')
    .eq('resource', 'session').eq('resource_id', String(sessionId)).eq('action', 'RECORD_CHANGED')
    .eq('details->>field', field)
    .order('timestamp', { ascending: false }).limit(1);
  if (error) throw error;
  return (data || [])[0] || null;
}

const same = (a, b) => String(a ?? '') === String(b ?? '');

/** Make a Meet link and calendar event again for a session put back from on_hold. */
async function recreateMeet(session) {
  const meetLinkService = require('../utils/meetLinkService');
  const { addMinutesToTime } = require('../utils/helpers');
  const { bookedMinutes } = require('../utils/sessionMeetDuration');
  const { buildKoottSessionTitle, buildKoottSessionDescription, getClientDisplayName, getPsychologistDisplayName } = require('../utils/sessionTitleFormatter');

  const [{ data: psych }, { data: client }, pkg] = await Promise.all([
    supabaseAdmin.from('psychologists').select('id, first_name, last_name, email, google_calendar_credentials').eq('id', session.psychologist_id).maybeSingle(),
    supabaseAdmin.from('clients').select('id, first_name, last_name, child_name, phone_number, emergency_contact, user:users(email)').eq('id', session.client_id).maybeSingle(),
    session.package_id ? supabaseAdmin.from('packages').select('package_type').eq('id', session.package_id).maybeSingle() : Promise.resolve({ data: null }),
  ]);
  if (!psych || !client) return false;
  const minutes = bookedMinutes({ packageType: pkg?.data?.package_type, sessionType: session.session_type, durationMinutes: session.duration_minutes });
  const clientName = getClientDisplayName(client, 'Client');
  const psychologistName = getPsychologistDisplayName(psych);
  const clientEmail = Array.isArray(client.user) ? client.user[0]?.email : client.user?.email;
  const c = psych.google_calendar_credentials;
  const userAuth = c ? { access_token: c.access_token, refresh_token: c.refresh_token, expiry_date: c.expiry_date } : null;
  const result = await meetLinkService.generateSessionMeetLink({
    summary: buildKoottSessionTitle({ clientName, psychologistName }),
    description: buildKoottSessionDescription({ clientName, psychologistName, clientPhone: client.phone_number, emergencyContact: require('../utils/emergencyContact').emergencyContactFor(session, client) }),
    startDate: session.scheduled_date,
    startTime: session.scheduled_time,
    endTime: addMinutesToTime(session.scheduled_time, minutes),
    clientEmail: clientEmail || null,
    psychologistEmail: psych.email || null,
  }, userAuth);
  if (!result?.success || !result.meetLink) return false;
  // Cancelled again while the meeting was being made: the meeting goes too.
  const { data: kept, error } = await require('../utils/bookingGuard').stillAs(supabaseAdmin.from('sessions').update({
    google_meet_link: result.meetLink,
    google_meet_join_url: result.meetLink,
    google_meet_start_url: result.meetLink,
    google_calendar_event_id: result.eventId || null,
  }), session).select('id');
  if (error) throw error;
  if (kept?.length) return true;
  if (result.eventId) await meetLinkService.deleteCalendarEvent(result.eventId, userAuth);
  return false;
}

/** Statuses that hold a therapist's slot (completed, cancelled, no-show and on_hold do not). */
const SLOT_STATUSES = ['booked', 'scheduled', 'confirmed', 'reschedule_requested', 'rescheduled'];

/** A busy-slot message when another session now holds this session's slot, else null. */
async function slotTakenMessage(session) {
  const { findOverlaps, busyLabel } = require('../utils/sessionSlots');
  const { formatDate, formatTime } = require('../utils/helpers');
  const conflicts = await findOverlaps({
    psychologistId: session.psychologist_id,
    date: formatDate(session.scheduled_date),
    time: formatTime(String(session.scheduled_time)),
    minutes: await require('../utils/bookingGuard').minutesOf(session),
    excludeSessionId: session.id,
  });
  return conflicts.length ? `The slot was taken (${busyLabel(conflicts[0])} IST), so this cannot be undone.` : null;
}

/** Why the guard refused an undo, in this route's words and codes. */
function refuseUndo(res, out) {
  const { busyLabel } = require('../utils/sessionSlots');
  if (out.conflicts) return fail(res, 409, `The slot was taken (${busyLabel(out.conflicts[0])} IST), so this cannot be undone.`, 'slot_taken');
  if (out.reason === 'refunded') return fail(res, 409, 'The money for this session was refunded, so it cannot be booked again.', 'changed_since');
  if (out.reason === 'purchase_refunded') return fail(res, 409, 'The payment for this package was refunded, so this cannot be undone.', 'changed_since');
  if (out.reason === 'no_place') return fail(res, 409, 'Every session of this package is booked or used by now, so this cannot be undone.', 'changed_since');
  return fail(res, 409, 'The session has changed since, so this cannot be undone.', 'changed_since');
}

const isSettled = (ch) => String(ch?.payment_status || '').toLowerCase() === 'paid' || !!ch?.payment_id;

/** Undo of POST /sessions/:id/complete — see the steps in the header. */
async function revertCompletion(req, res, session, row) {
  const d = row.details;
  const to = d.from;
  const tag = `[sessionRevert] completion undo ${session.id}`;

  // 1. Money first: a settled commission means the therapist was paid for this session.
  const { data: commissions, error: chErr } = await supabaseAdmin.from('commission_history')
    .select('id, payment_status, payment_id').eq('session_id', session.id);
  if (chErr) throw chErr;
  if ((commissions || []).some(isSettled)) {
    return fail(res, 409, 'The therapist has already been paid for this session, so completing it cannot be undone here. Ask Finance.', 'commission_paid');
  }

  // 2. Going back to a slot-holding status: the freed slot may have been booked since.
  if (SLOT_STATUSES.includes(String(to))) {
    const msg = await slotTakenMessage(session);
    if (msg) return fail(res, 409, msg, 'slot_taken');
  }

  // 3. Remove the commission row this completion made (only while still unpaid).
  let commissionRemoved = false;
  if (d.commission_id && (commissions || []).some((c) => same(c.id, d.commission_id))) {
    const { data: gone, error: delErr } = await supabaseAdmin.from('commission_history')
      .delete()
      .eq('id', d.commission_id).eq('session_id', session.id)
      .is('payment_id', null).or('payment_status.is.null,payment_status.neq.paid')
      .select('id');
    if (delErr) throw delErr;
    if (!gone || !gone.length) {
      return fail(res, 409, 'The therapist has already been paid for this session, so completing it cannot be undone here. Ask Finance.', 'commission_paid');
    }
    commissionRemoved = true;
  }

  // 4. Status and completion date back, only while the session is still completed.
  const unpriced = priceBefore(session, row); // the price that came back with it goes again (story 5.8)
  const patch = { status: to, completion_date: d.prev_completion_date ?? null, updated_at: new Date().toISOString(), ...unpriced?.patch };
  let flipped = null;
  let upErr = null;
  try { flipped = await require('../utils/bookingGuard').saveSession(session, patch, { was: { status: 'completed', ...unpriced?.was } }); } catch (e) { upErr = e; }
  if (!flipped?.ok) {
    if (commissionRemoved) {
      // Put the commission back so the session is not left completed without it.
      try {
        await require('../services/commissionCalculationService').calculateAndRecordCommission(session.id);
      } catch (e) {
        console.error(`${tag}: commission not recalculated after a failed status write:`, e?.code || e?.message);
      }
    }
    if (upErr) throw upErr;
    return refuseUndo(res, flipped);
  }

  // 5. Best effort: the free-assessment record and the client's in-app notification.
  let freeAssessmentRestored;
  if (session.session_type === 'free_assessment' && d.prev_free_assessment_status) {
    const { error } = await supabaseAdmin.from('free_assessments')
      .update({ status: d.prev_free_assessment_status }).eq('session_id', session.id).eq('status', 'completed');
    freeAssessmentRestored = !error;
    if (error) console.warn(`${tag}: free_assessments status not restored:`, error.code || error.message);
  }
  let notificationRemoved = false;
  if (d.notification_id) {
    const { error } = await supabaseAdmin.from('notifications')
      .delete().eq('id', d.notification_id).eq('related_id', String(session.id));
    notificationRemoved = !error;
    if (error) console.warn(`${tag}: notification not removed:`, error.code || error.message);
  }

  if (unpriced) await logReturn(req, session, { status: to, ...unpriced.patch }, null, 'revert');
  await logChanges(req, res, 'session', session.id, [change('status', 'completed', to, {
    via: 'revert', revert_of: row.id, commission_removed: commissionRemoved,
  })]);
  require('../services/therapistSheets').writeSoon(session.id); // its row shows the present status (story 5.2)
  return ok(res, {
    session: { id: session.id, status: to, psychologist_id: session.psychologist_id },
    reverted: { field: 'status', from: 'completed', to, change_id: row.id },
    completionUndone: {
      commissionRemoved,
      notificationRemoved,
      ...(freeAssessmentRestored !== undefined ? { freeAssessmentRestored } : {}),
    },
  });
}

/** Status undo: a direct write (plus the clean-up no-show and cancel-only need). */
async function revertStatus(req, res, session, row) {
  const from = session.status;
  const to = row.details.from;
  let meetLinkRecreated;
  if (from === 'completed' && row.details.via === 'complete') return revertCompletion(req, res, session, row);

  if (from === 'on_hold' && MEET_STATUSES.includes(String(to))) {
    // cancel-only freed the slot: someone may have taken it since.
    const msg = await slotTakenMessage(session);
    if (msg) return fail(res, 409, msg, 'slot_taken');
  }

  const patch = { status: to, updated_at: new Date().toISOString() };
  if (from === 'no_show') patch.no_show_by = row.details.prev_no_show_by ?? null; // before SQL 0025 the column does not exist: left out
  if (from === 'on_hold') patch.locally_modified = true;
  // Through the one guard (utils/bookingGuard.js): not when its money went back, its package has
  // no place left or, before the session starts, its time was taken.
  const unpriced = priceBefore(session, row); // the price that came back with it goes again (story 5.8)
  const back = await require('../utils/bookingGuard').saveSession(session, { ...patch, ...unpriced?.patch }, unpriced ? { was: unpriced.was } : undefined);
  if (!back.ok) return refuseUndo(res, back);
  if (unpriced) await logReturn(req, session, { status: to, ...unpriced.patch }, null, 'revert');

  if (from === 'on_hold' && MEET_STATUSES.includes(String(to))) {
    const { recordSlotBooking } = require('../utils/slotEvents');
    await recordSlotBooking({
      psychologistId: session.psychologist_id, date: session.scheduled_date, time: session.scheduled_time,
      event: 'booked', actor: 'admin', actorId: req.user?.id || null, source: 'sessionRevertController.revertStatus',
    });
    // Its time has passed: no event, and nobody gets an invitation (story 5.3).
    if (!require('../utils/pastStart').startsInPast(session)) try {
      meetLinkRecreated = await recreateMeet({ ...session, status: to });
    } catch (e) {
      console.warn('[sessionRevert] Meet link not recreated:', e?.message);
      meetLinkRecreated = false;
    }
  }

  await logChanges(req, res, 'session', session.id, [change('status', from, to, { via: 'revert', revert_of: row.id })]);
  return ok(res, {
    session: { id: session.id, status: to, psychologist_id: session.psychologist_id },
    reverted: { field: 'status', from, to, change_id: row.id },
    ...(meetLinkRecreated !== undefined ? { meetLinkRecreated } : {}),
  });
}

/** Therapist undo: run the session edit again with the previous therapist. */
async function revertTherapist(req, res, session, row) {
  const adminController = require('./adminController');
  const from = session.psychologist_id;
  const to = row.details.from;
  const answer = await withTherapistLock([from, to], () => innerCall(adminController.updateSession, req, {
    body: { psychologist_id: to },
    revertOf: row.id,
  }));
  if (answer.status >= 400 || !answer.body || answer.body.success === false) {
    return res.status(answer.status >= 400 ? answer.status : 500).json(answer.body || { success: false, message: 'Could not undo.' });
  }
  const s = answer.body.data || {};
  return ok(res, {
    session: { id: session.id, status: s.status ?? session.status, psychologist_id: s.psychologist_id ?? to },
    reverted: { field: 'psychologist_id', from, to, change_id: row.id },
  });
}

async function revertSession(req, res) {
  const { sessionId } = req.params;
  const { field, to } = req.body || {};
  if (!UUID_RE.test(String(sessionId || ''))) return fail(res, 404, 'Session not found.');
  if (!FIELDS.includes(field)) return fail(res, 400, `field must be one of: ${FIELDS.join(', ')}.`);
  if (to === undefined || to === null || to === '') return fail(res, 400, 'to (the value before the change) is required.');
  if (field === 'psychologist_id' && !UUID_RE.test(String(to))) return fail(res, 400, 'to must be a therapist id.');
  if (field === 'status' && !/^[a-z_]{2,40}$/.test(String(to))) return fail(res, 400, 'to must be a session status.');

  try {
    const [row, { data: session, error: sErr }] = await Promise.all([
      latestChange(sessionId, field),
      supabaseAdmin.from('sessions')
        .select('id, status, psychologist_id, client_id, package_id, package_group_id, session_type, scheduled_date, scheduled_time, duration_minutes, emergency_contact, booked_by, report, session_notes, price, updated_at')
        .eq('id', sessionId).maybeSingle(),
    ]);
    if (sErr) throw sErr;
    if (!session) return fail(res, 404, 'Session not found.');
    const d = row?.details || null;
    if (!row || !d) return fail(res, 409, 'There is no recent change to undo.', 'nothing_to_undo');
    if (d.revert_of) return fail(res, 409, 'This change was already undone.', 'already_undone');
    if (d.undoable !== true) return fail(res, 409, 'This change cannot be undone here.', 'not_undoable');
    if (Date.now() - new Date(row.timestamp).getTime() > REVERT_WINDOW_MS) return fail(res, 409, 'Too late to undo this change.', 'too_late');
    if (!isAdmin(req.user) && !same(row.user_id, req.user?.id)) return fail(res, 403, 'Only an admin or the person who made the change can undo it.');
    if (!same(d.from, to)) return fail(res, 409, 'A change can only be undone back to the value it had before.', 'not_previous_value');
    if (!same(session[field], d.to)) return fail(res, 409, 'The session has changed since, so this cannot be undone.', 'changed_since');

    return field === 'status' ? await revertStatus(req, res, session, row) : await revertTherapist(req, res, session, row);
  } catch (error) {
    console.error('[sessionRevert] failed:', error?.code || error?.message);
    return fail(res, 500, 'Could not undo the change.');
  }
}

module.exports = { revertSession, REVERT_WINDOW_MS };
