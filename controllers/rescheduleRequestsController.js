/**
 * Admin answers to clients' reschedule requests (the Rescheduling page, koott-f
 * src/components/admin/rescheduling). Restored from the handlers in adminController that
 * commit c3978ab ("test", Jan 2026) stubbed out and d728a02 ("blog cms") unmounted, adapted
 * to today's helpers.
 *
 *   PUT /api/admin/reschedule-requests/:notificationId
 *   body     { action: 'approve' | 'reject', reason?: string }
 *   200 →    { success: true, message, data: <session row> }
 *   400 →    bad action, or the request's dates cannot be read from it
 *   404 →    no such request, or its session is gone
 *   409 →    { success: false, message, code: 'already_handled' | 'session_closed' } or a slot
 *            conflict from the session edit ({ error: { conflicting_session_ids } })
 *
 * A client's request (clientController) writes one notification per admin, related_type
 * 'session', related_id = the session, and the dates in its message:
 * "… from YYYY-MM-DD at HH:MM:SS to YYYY-MM-DD at HH:MM …". Handling one marks that copy read
 * (with status / is_approved where the column exists), then the other copies of the same
 * request, so that it leaves the pending list for everybody (story 5.6).
 *
 * Approve moves the session through the admin session edit (adminController.updateSession,
 * one booking change at a time per therapist): the slot is checked against every session,
 * assessment and checkout hold; the Google Calendar event moves (same Meet link when it
 * can); status becomes 'rescheduled' and the reminder is reset; the client and therapist
 * get the reschedule email and WhatsApp; the audit trail gets { field, from, to,
 * via: 'reschedule-request' } rows. Then reschedule_count goes up by one, the receipt and a
 * free assessment row take the new date, and both get an in-app notification.
 * If another admin already moved the session to the requested time, this copy is only
 * marked read.
 *
 * Reject puts a 'reschedule_requested' session back to 'booked' (any other status is left
 * alone; a session cancelled, completed or no-show since is only marked read), tells the client in-app and by email (with the reason) and the therapist in-app,
 * and logs the status change. There is no WhatsApp template for a decline.
 *
 *   PUT /api/admin/reschedule-requests/assessment/:notificationId/approve
 *   body     { new_date?: 'YYYY-MM-DD', new_time?: 'HH:MM[:SS]' } (default: the request's)
 *   200 →    { success: true, message, data: <assessment_sessions row> }
 *
 * For an 'assessment_reschedule_request' notification (assessmentBookingController). Moves
 * the assessment session after an overlap check, status 'rescheduled', reschedule_count + 1,
 * marks the request read and logs the change (resource 'assessment_session'). Its
 * calendar entry moves along (utils/calendarEntry.js); as before, no one is notified.
 *
 * Logs carry ids only: never names, phones, emails or the reason.
 */
const { supabaseAdmin } = require('../config/supabase');
const { successResponse, errorResponse, formatDate, formatTime } = require('../utils/helpers');
const { logChanges, change } = require('../utils/accessLog');
const { withTherapistLock } = require('../utils/therapistLock');
const { innerCall } = require('../utils/innerCall');
const { UUID_RE } = require('../utils/staffRoles');
const { fetchAll } = require('../utils/fetchAll');

const VIA = 'reschedule-request';
/** Statuses a session can still be moved from. */
const MOVABLE = ['booked', 'scheduled', 'confirmed', 'reschedule_requested', 'rescheduled'];

// One error envelope for every failure (story 13.3, AD-10): { success: false, message, code }.
const { fail } = require('../utils/envelope');
const hhmmss = (t) => String(t || '').slice(0, 8).padEnd(8, ':00');
// The one HTML escaper (story 12.2, requirement 5).
const { escapeHtml } = require('../utils/escapeHtml');

/** '9:05 PM' | '21:05' | '21:05:00' → '21:05:00'; null when unreadable. */
function parseTime(raw) {
  const m = String(raw || '').trim().match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?\s*([AP]M)?$/i);
  if (!m) return null;
  let h = parseInt(m[1], 10);
  const ap = (m[4] || '').toUpperCase();
  if (ap === 'PM' && h !== 12) h += 12;
  if (ap === 'AM' && h === 12) h = 0;
  if (h > 23 || parseInt(m[2], 10) > 59) return null;
  return `${String(h).padStart(2, '0')}:${m[2]}:${m[3] || '00'}`;
}

/** The from / to date and time in a request's message, or null. */
function parseRequestMessage(message) {
  const at = (word) => String(message || '').match(new RegExp(`${word} (\\d{4}-\\d{2}-\\d{2}) at (\\d{1,2}:\\d{2}(?::\\d{2})?(?:\\s*[AP]M)?)`, 'i'));
  const from = at('from');
  const to = at('to');
  if (!from || !to) return null;
  const fromTime = parseTime(from[2]);
  const toTime = parseTime(to[2]);
  if (!fromTime || !toTime) return null;
  return { fromDate: from[1], fromTime, toDate: to[1], toTime };
}

const isSessionRequest = (n) => n && n.related_type === 'session' && n.related_id
  && /reschedule/i.test(`${n.title || ''} ${n.message || ''}`);

/**
 * Mark the handler's copy read. status / is_approved are written where the notifications
 * table has them (the GET list reads them); without those columns only is_read is set.
 */
async function markHandled(notificationId, outcome) {
  const full = { is_read: true, status: outcome, is_approved: outcome === 'approved', updated_at: new Date().toISOString() };
  let { error } = await supabaseAdmin.from('notifications').update(full).eq('id', notificationId);
  if (error && ['PGRST204', '42703'].includes(String(error.code || ''))) {
    ({ error } = await supabaseAdmin.from('notifications').update({ is_read: true }).eq('id', notificationId));
  }
  if (error) console.warn('[rescheduleRequests] could not mark request read:', notificationId, error.code || error.message);
}

/** The other unread copies of a handled request: same session, same dates asked for. */
async function markCopiesRead(notification) {
  const asked = JSON.stringify(parseRequestMessage(notification.message));
  try {
    const copies = await fetchAll(() => supabaseAdmin.from('notifications').select('id, title, message, related_id, related_type')
      .eq('related_id', notification.related_id).eq('related_type', 'session').eq('is_read', false).neq('id', notification.id).order('id'));
    const ids = copies.filter((n) => isSessionRequest(n) && JSON.stringify(parseRequestMessage(n.message)) === asked).map((n) => n.id);
    for (let i = 0; i < ids.length; i += 100) {
      const { error } = await supabaseAdmin.from('notifications').update({ is_read: true }).in('id', ids.slice(i, i + 100));
      if (error) throw error;
    }
  } catch (error) {
    console.warn('[rescheduleRequests] could not mark the other copies read:', notification.id, error?.code || error?.message);
  }
}

async function notify(rows) {
  const list = rows.filter((r) => r && r.user_id);
  if (!list.length) return;
  const now = new Date().toISOString();
  const { error } = await supabaseAdmin.from('notifications').insert(list.map((r) => ({
    related_type: 'session', is_read: false, created_at: now, ...r,
  })));
  if (error) console.warn('[rescheduleRequests] in-app notification failed:', error.code || error.message);
}

async function userIdsFor(session) {
  const [{ data: client }, { data: psych }] = await Promise.all([
    supabaseAdmin.from('clients').select('user_id').eq('id', session.client_id).maybeSingle(),
    supabaseAdmin.from('psychologists').select('user_id').eq('id', session.psychologist_id).maybeSingle(),
  ]);
  return { clientUserId: client?.user_id || null, psychUserId: psych?.user_id || null };
}

/** Receipt and free-assessment rows carry the session's date too (best effort). */
async function syncDependents(session, date, time) {
  try {
    const { data: receipt } = await supabaseAdmin.from('receipts').select('id, receipt_details').eq('session_id', session.id).maybeSingle();
    if (receipt) {
      await supabaseAdmin.from('receipts').update({
        receipt_details: { ...(receipt.receipt_details || {}), session_date: date, session_time: time },
        updated_at: new Date().toISOString(),
      }).eq('id', receipt.id);
    }
  } catch (e) {
    console.warn('[rescheduleRequests] receipt not updated:', session.id, e?.message);
  }
  if (session.session_type === 'free_assessment') {
    const { error } = await supabaseAdmin.from('free_assessments')
      .update({ scheduled_date: date, scheduled_time: time, status: 'rescheduled', updated_at: new Date().toISOString() })
      .eq('session_id', session.id);
    if (error) console.warn('[rescheduleRequests] free_assessments not updated:', session.id, error.code || error.message);
  }
}

async function approveSession(req, res, notification, session, when) {
  const date = formatDate(when.toDate);
  const time = when.toTime;
  const sameTime = session.scheduled_date === date && hhmmss(session.scheduled_time) === time;
  if (sameTime && session.status !== 'reschedule_requested') {
    // Another admin's copy of the same request was approved first.
    await markHandled(notification.id, 'approved');
    await markCopiesRead(notification);
    return res.json(successResponse(session, 'The session is already at the requested time'));
  }

  // The client asked for it, so it is no correction of the past (story 5.3, criterion 10).
  if (require('../utils/pastStart').startsInPast({ scheduled_date: date, scheduled_time: time })) {
    return fail(res, 409, 'The time the client asked for has passed. Decline the request, or reschedule the session to another time.', 'TIME_HAS_PASSED');
  }

  const adminController = require('./adminController');
  const answer = await withTherapistLock(session.psychologist_id, () => innerCall(adminController.updateSession, req, {
    params: { sessionId: session.id },
    body: { scheduled_date: date, scheduled_time: time, status: 'rescheduled' },
    auditVia: VIA,
  }));
  if (answer.status >= 400 || !answer.body || answer.body.success === false) {
    return res.status(answer.status >= 400 ? answer.status : 500)
      .json(answer.body || { success: false, message: 'Failed to reschedule session' });
  }

  const updated = { ...(answer.body.data || session) };
  const count = (parseInt(session.reschedule_count, 10) || 0) + 1;
  const { error: countErr } = await supabaseAdmin.from('sessions').update({ reschedule_count: count }).eq('id', session.id);
  if (countErr) console.warn('[rescheduleRequests] reschedule_count not updated:', session.id, countErr.code || countErr.message);
  else updated.reschedule_count = count;

  await syncDependents(session, date, time);
  await markHandled(notification.id, 'approved');
  await markCopiesRead(notification);

  const { clientUserId, psychUserId } = await userIdsFor(session);
  await notify([
    clientUserId && {
      user_id: clientUserId, type: 'success', title: 'Reschedule Approved', related_id: session.id,
      message: `Your reschedule request has been approved. Session moved to ${date} at ${time}`,
    },
    psychUserId && {
      user_id: psychUserId, type: 'success', title: 'Reschedule Approved by Admin', related_id: session.id,
      message: `Admin has approved the reschedule request. Session moved to ${date} at ${time}`,
    },
  ]);

  console.log('[rescheduleRequests] approved:', notification.id, 'session', session.id);
  return res.json(successResponse(updated, 'Reschedule request approved successfully'));
}

async function rejectSession(req, res, notification, session, reason) {
  if (!MOVABLE.includes(String(session.status || '').toLowerCase())) {
    // Cancelled, completed or no-show since: nothing to keep, so no one is told it "remains".
    await markHandled(notification.id, 'rejected');
    await markCopiesRead(notification);
    return res.json(successResponse(session, 'Reschedule request rejected'));
  }
  let updated = session;
  if (session.status === 'reschedule_requested') {
    const { changeSession, refuseChange } = require('../utils/bookingGuard');
    const kept = await changeSession(session, { status: 'booked', updated_at: new Date().toISOString() });
    if (kept.ok) {
      updated = kept.row;
      await logChanges(req, res, 'session', session.id, [change('status', 'reschedule_requested', 'booked', { via: `${VIA}-declined` })]);
    } else if (kept.reason !== 'session_changed') {
      return refuseChange(res, kept);
    }
  }
  await markHandled(notification.id, 'rejected');
  await markCopiesRead(notification);

  const when = `${session.scheduled_date} at ${session.scheduled_time}`;
  const { clientUserId, psychUserId } = await userIdsFor(session);
  await notify([
    clientUserId && {
      user_id: clientUserId, type: 'error', title: 'Reschedule Request Declined', related_id: session.id,
      message: `Your reschedule request has been declined.${reason ? ` Reason: ${reason}.` : ''} Your session remains scheduled for ${when}. For further communication, please contact our operations team via WhatsApp or call.`,
    },
    psychUserId && {
      user_id: psychUserId, type: 'info', title: 'Reschedule Declined by Admin', related_id: session.id,
      message: `Admin has declined the reschedule request. The session stays on ${when}.`,
    },
  ]);

  // Email the client in the background: the answer does not wait on the mail server.
  (async () => {
    const { data: client } = await supabaseAdmin.from('clients')
      .select('first_name, last_name, child_name, user:users(email)').eq('id', session.client_id).maybeSingle();
    const to = Array.isArray(client?.user) ? client.user[0]?.email : client?.user?.email;
    if (!to) return;
    const emailService = require('../utils/emailService');
    await emailService.sendEmail({ to, ...declinedMail({ client, session, reason }), about: { kind: 'Reschedule request declined, to the client', id: session.id } });
  })().catch((e) => console.warn('[rescheduleRequests] decline email failed:', session.id, e?.message));

  console.log('[rescheduleRequests] declined:', notification.id, 'session', session.id);
  return res.json(successResponse(updated, 'Reschedule request rejected'));
}

/** PUT /api/admin/reschedule-requests/:notificationId { action, reason? } */
async function handleRescheduleRequest(req, res) {
  const { notificationId } = req.params;
  const { action } = req.body || {};
  const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim().slice(0, 1000) : '';
  if (!['approve', 'reject'].includes(action)) return fail(res, 400, 'Action must be either "approve" or "reject"');
  if (!UUID_RE.test(String(notificationId || ''))) return fail(res, 404, 'Reschedule request not found');

  try {
    const { data: notification, error } = await supabaseAdmin.from('notifications').select('*').eq('id', notificationId).maybeSingle();
    if (error) throw error;
    if (!notification) return fail(res, 404, 'Reschedule request not found');
    if (!isSessionRequest(notification)) return fail(res, 400, 'This notification is not a reschedule request');
    if (notification.is_read || ['approved', 'rejected'].includes(notification.status)) {
      return fail(res, 409, 'This reschedule request has already been handled', 'already_handled');
    }

    const when = parseRequestMessage(notification.message);
    if (!when) return fail(res, 400, 'Could not parse reschedule date/time from notification message');

    const { data: session, error: sErr } = await supabaseAdmin.from('sessions').select('*').eq('id', notification.related_id).maybeSingle();
    if (sErr) throw sErr;
    if (!session) return fail(res, 404, 'Session not found');

    if (action === 'reject') return await rejectSession(req, res, notification, session, reason);
    if (!MOVABLE.includes(String(session.status || '').toLowerCase())) {
      return fail(res, 409, `The session is ${session.status || 'closed'}, so it cannot be rescheduled`, 'session_closed');
    }
    return await approveSession(req, res, notification, session, when);
  } catch (error) {
    console.error('[rescheduleRequests] failed:', notificationId, error?.code || error?.message);
    return fail(res, 500, 'Internal server error while handling reschedule request');
  }
}

/** PUT /api/admin/reschedule-requests/assessment/:notificationId/approve { new_date?, new_time? } */
async function approveAssessmentRescheduleRequest(req, res) {
  const { notificationId } = req.params;
  if (!UUID_RE.test(String(notificationId || ''))) return fail(res, 404, 'Reschedule request not found');
  try {
    const { data: notification, error } = await supabaseAdmin.from('notifications').select('*')
      .eq('id', notificationId).eq('type', 'assessment_reschedule_request').maybeSingle();
    if (error) throw error;
    if (!notification) return fail(res, 404, 'Reschedule request not found');
    if (notification.is_read) return fail(res, 409, 'This reschedule request has already been handled', 'already_handled');

    const meta = notification.metadata || {};
    const rawDate = req.body?.new_date || meta.new_date || notification.new_date;
    const rawTime = req.body?.new_time || meta.new_time || notification.new_time;
    if (!rawDate || !rawTime) return fail(res, 400, 'New date and time are required');
    const time = parseTime(rawTime);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(rawDate)) || !time) return fail(res, 400, 'new_date must be YYYY-MM-DD and new_time HH:MM');
    const date = String(rawDate);

    const assessmentSessionId = notification.assessment_session_id;
    const { data: a, error: aErr } = assessmentSessionId
      ? await supabaseAdmin.from('assessment_sessions').select('*').eq('id', assessmentSessionId).maybeSingle()
      : { data: null, error: null };
    if (aErr) throw aErr;
    if (!a) return fail(res, 404, 'Assessment session not found');
    if (!MOVABLE.includes(String(a.status || '').toLowerCase())) {
      return fail(res, 409, `The assessment session is ${a.status || 'closed'}, so it cannot be rescheduled`, 'session_closed');
    }

    const psychologistId = notification.psychologist_id || a.psychologist_id;
    return await withTherapistLock([psychologistId, a.psychologist_id], async () => {
      const patch = {
        scheduled_date: date,
        scheduled_time: formatTime(time),
        status: 'rescheduled',
        reschedule_count: (parseInt(a.reschedule_count, 10) || 0) + 1,
        psychologist_id: psychologistId,
        updated_at: new Date().toISOString(),
      };
      const { moveAssessment, refuseChange } = require('../utils/bookingGuard');
      const { busyLabel } = require('../utils/sessionSlots');
      const moved = await moveAssessment(a, patch);
      if (!moved.ok) {
        return refuseChange(res, moved, moved.conflicts ? {
          taken: `Selected time slot is already booked (${busyLabel(moved.conflicts[0])} IST)`,
          extra: { conflicting_session_ids: moved.conflicts.map((b) => b.id).filter(Boolean) },
        } : {});
      }
      const updated = moved.row;

      await markHandled(notification.id, 'approved');
      await logChanges(req, res, 'assessment_session', a.id, ['scheduled_date', 'scheduled_time', 'status', 'psychologist_id']
        .filter((f) => String(f === 'scheduled_time' ? hhmmss(a[f]) : a[f] ?? '') !== String(f === 'scheduled_time' ? hhmmss(patch[f]) : patch[f] ?? ''))
        .map((f) => change(f, a[f], patch[f], { via: VIA })));

      console.log('[rescheduleRequests] assessment approved:', notification.id, 'assessment session', a.id);
      res.json(successResponse(updated, 'Assessment reschedule request approved and session rescheduled successfully'));
      require('../utils/calendarEntry').moveAssessmentEntry(a, updated); // after the answer; never throws
      return undefined;
    });
  } catch (error) {
    console.error('[rescheduleRequests] assessment approve failed:', notificationId, error?.code || error?.message);
    return fail(res, 500, 'Internal server error while approving reschedule request');
  }
}

/** What the client reads when a request is declined. */
function declinedMail({ client, session, reason }) {
  const { getClientDisplayName } = require('../utils/sessionTitleFormatter');
  const { formatTimeForDisplay } = require('../utils/helpers');
  const day = new Date(`${session.scheduled_date}T00:00:00+05:30`).toLocaleDateString('en-IN', {
    weekday: 'long', year: 'numeric', month: 'long', day: 'numeric', timeZone: 'Asia/Kolkata',
  });
  const html = `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
        <h2 style="color: #dc2626;">Reschedule Request Declined</h2>
        <p>Dear ${escapeHtml(getClientDisplayName(client, 'there'))},</p>
        <p>We are sorry, your reschedule request has been declined.</p>
        ${reason ? `<p><strong>Reason:</strong> ${escapeHtml(reason)}</p>` : ''}
        <p><strong>Your session is still scheduled:</strong></p>
        <ul>
          <li><strong>Date:</strong> ${escapeHtml(day)}</li>
          <li><strong>Time:</strong> ${escapeHtml(formatTimeForDisplay(String(session.scheduled_time || '')))} IST</li>
        </ul>
        <p>If you would like to talk about it, please contact our operations team via WhatsApp or call.</p>
        <p>Best regards,<br>Little Care Team</p>
      </div>`;
  return { subject: 'Reschedule Request Declined', html };
}

module.exports = { handleRescheduleRequest, declinedMail, approveAssessmentRescheduleRequest, parseRequestMessage, parseTime };
