/**
 * Undo for reversible session actions (admin redesign S2.6).
 *
 *   POST /api/admin/sessions/:sessionId/revert
 *   body     { field: 'status' | 'psychologist_id', to: <the value before the change> }
 *   200 →    { success: true, data: { session: { id, status, psychologist_id }, reverted: { field, from, to, change_id },
 *                                     meetLinkRecreated?: boolean } }
 *   409 →    { success: false, message, code: 'nothing_to_undo' | 'already_undone' | 'too_late'
 *                                            | 'not_previous_value' | 'changed_since' | 'slot_taken' | 'not_undoable' }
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
 * Cancel & refund and transfer are not undoable (emails, refunds, fees): they log undoable false.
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
const { withTherapistLock } = require('../utils/therapistLock');
const { innerCall } = require('../utils/innerCall');

/** The toast shows Undo for 8 s; this leaves room for a slow phone network. */
const REVERT_WINDOW_MS = 60 * 1000;
const FIELDS = ['status', 'psychologist_id'];
/** Statuses an on_hold session can go back to, which need a Meet link again. */
const MEET_STATUSES = ['booked', 'rescheduled', 'reschedule_requested', 'scheduled', 'confirmed'];

const ok = (res, data) => res.status(200).json({ success: true, data });
const fail = (res, status, message, code) => res.status(status).json({ success: false, message, ...(code ? { code } : {}) });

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
  const { getMeetEventDurationMinutes } = require('../utils/sessionMeetDuration');
  const { buildKoottSessionTitle, buildKoottSessionDescription, getClientDisplayName, getPsychologistDisplayName } = require('../utils/sessionTitleFormatter');

  const [{ data: psych }, { data: client }, pkg] = await Promise.all([
    supabaseAdmin.from('psychologists').select('id, first_name, last_name, email, google_calendar_credentials').eq('id', session.psychologist_id).maybeSingle(),
    supabaseAdmin.from('clients').select('id, first_name, last_name, child_name, phone_number, user:users(email)').eq('id', session.client_id).maybeSingle(),
    session.package_id ? supabaseAdmin.from('packages').select('package_type').eq('id', session.package_id).maybeSingle() : Promise.resolve({ data: null }),
  ]);
  if (!psych || !client) return false;
  const minutes = session.session_type === 'free_assessment' ? 20 : getMeetEventDurationMinutes(pkg?.data?.package_type);
  const clientName = getClientDisplayName(client, 'Client');
  const psychologistName = getPsychologistDisplayName(psych);
  const clientEmail = Array.isArray(client.user) ? client.user[0]?.email : client.user?.email;
  const c = psych.google_calendar_credentials;
  const userAuth = c ? { access_token: c.access_token, refresh_token: c.refresh_token, expiry_date: c.expiry_date } : null;
  const result = await meetLinkService.generateSessionMeetLink({
    summary: buildKoottSessionTitle({ clientName, psychologistName }),
    description: buildKoottSessionDescription({ clientName, psychologistName, clientPhone: client.phone_number }),
    startDate: session.scheduled_date,
    startTime: session.scheduled_time,
    endTime: addMinutesToTime(session.scheduled_time, minutes),
    clientEmail: clientEmail || null,
    psychologistEmail: psych.email || null,
  }, userAuth);
  if (!result?.success || !result.meetLink) return false;
  await supabaseAdmin.from('sessions').update({
    google_meet_link: result.meetLink,
    google_meet_join_url: result.meetLink,
    google_meet_start_url: result.meetLink,
    google_calendar_event_id: result.eventId || null,
  }).eq('id', session.id);
  return true;
}

/** Status undo: a direct write (plus the clean-up no-show and cancel-only need). */
async function revertStatus(req, res, session, row) {
  const from = session.status;
  const to = row.details.from;
  let meetLinkRecreated;

  if (from === 'on_hold' && MEET_STATUSES.includes(String(to))) {
    // cancel-only freed the slot: someone may have taken it since.
    const { findOverlaps, busyLabel } = require('../utils/sessionSlots');
    const { formatDate, formatTime } = require('../utils/helpers');
    const conflicts = await findOverlaps({
      psychologistId: session.psychologist_id,
      date: formatDate(session.scheduled_date),
      time: formatTime(String(session.scheduled_time)),
      excludeSessionId: session.id,
    });
    if (conflicts.length) return fail(res, 409, `The slot was taken (${busyLabel(conflicts[0])} IST), so this cannot be undone.`, 'slot_taken');
  }

  const patch = { status: to, updated_at: new Date().toISOString() };
  if (from === 'no_show') patch.no_show_by = row.details.prev_no_show_by ?? null;
  if (from === 'on_hold') patch.locally_modified = true;
  let { error } = await supabaseAdmin.from('sessions').update(patch).eq('id', session.id).eq('status', from);
  if (error && patch.no_show_by !== undefined && (error.code === '42703' || error.code === 'PGRST204')) {
    delete patch.no_show_by; // before SQL 0025 the column does not exist
    ({ error } = await supabaseAdmin.from('sessions').update(patch).eq('id', session.id).eq('status', from));
  }
  if (error) throw error;

  if (from === 'on_hold' && MEET_STATUSES.includes(String(to))) {
    const { recordSlotBooking } = require('../utils/slotEvents');
    await recordSlotBooking({
      psychologistId: session.psychologist_id, date: session.scheduled_date, time: session.scheduled_time,
      event: 'booked', actor: 'admin', actorId: req.user?.id || null, source: 'sessionRevertController.revertStatus',
    });
    try {
      meetLinkRecreated = await recreateMeet(session);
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
        .select('id, status, psychologist_id, client_id, package_id, session_type, scheduled_date, scheduled_time')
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
