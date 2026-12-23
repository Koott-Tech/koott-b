/**
 * One time of a therapist goes to one client (story 5.8, criterion 10).
 *
 * Every hold, booking and move of a session is written here. What is already there is read and
 * measured with the one table of lengths; the database then takes the therapist's lock, refuses
 * when anything is there that this read had not seen, and otherwise writes, all in one step
 * (0063, claim_therapist_time). Refused, the times are read again and decided again. So it holds
 * between two clients in one program, and between the API and the worker.
 *
 *   claimTime({ psychologistId, date, time, minutes, ignore, write })
 *     → { ok: true, row }                        written
 *     → { ok: false, conflicts: [busy entry] }   the time is taken, nothing written
 *     → { ok: false, reason }                    'no_place' (its package has no session left) or
 *                                                'purchase_refunded' (that payment went back) or
 *                                                'session_changed' (moved or cancelled meanwhile) or
 *                                                'payment_used', 'payment_refunding' (a new session with a
 *                                                payment that has its session, or whose money goes back)
 *   Throws when the times cannot be read or written: never "free" by mistake.
 *
 *   moveSession(session, patch, { ignore, was, minutes })   claimTime for a session that is there already
 *   moveAssessment(assessment, patch)            the same for an assessment
 *   minutesOf(row)                               its booked length (utils/sessionMeetDuration.js)
 *
 * Every other change of a session's status or therapist, and every delete of one, goes through
 * the same guard in the database (0063, change_session), so no route brings back a session whose
 * money went back, frees the place of a refunded one, or books more than was bought:
 *
 *   changeSession(session, patch, { was })       was: what must still be so (default: its status)
 *   saveSession(session, patch, { was })         moveSession or changeSession, as the change needs
 *   removeSession(session, { was })
 *     → { ok: true, row } | { ok: false, reason }    'refunded', 'refund_open' (deletes only),
 *                                                'no_place', 'purchase_refunded', 'session_changed', 'not_found', or conflicts
 *   refuseChange(res, out, { taken })            answers that refusal
 *   stillAs(query, row)                          a calendar write only while the session is as saved
 *
 * After a change that frees a time, the hour an older booking took out of the therapist's hours
 * is given back (utils/availabilityCalendarService.js, restoreAvailabilitySlot).
 */
const { supabaseAdmin } = require('../config/supabase');
const { addDaysYmd } = require('./istDate');
const { bookedMinutes, getMeetEventDurationMinutes } = require('./sessionMeetDuration');
const { readBusy, overlapsIn, hhmm, toMinutes, ACTIVE_SESSION_STATUSES, ACTIVE_LOCK_STATUSES } = require('./sessionSlots');

// Each new reading means somebody else's booking for this therapist landed in between.
const MAX_READS = 12;

async function claimTime({ psychologistId, date, time, minutes, ignore = () => false, write }) {
  const [from, to] = [addDaysYmd(date, -1), addDaysYmd(date, 1)];
  for (let i = 0; i < MAX_READS; i += 1) {
    const now = new Date().toISOString();
    const busy = await readBusy(psychologistId, from, to);
    const conflicts = overlapsIn(busy.filter((b) => !ignore(b)), { date, time, minutes });
    if (conflicts.length) return { ok: false, conflicts };
    const { data, error } = await supabaseAdmin.rpc('claim_therapist_time', {
      p_therapist: psychologistId,
      p_from: from,
      p_to: to,
      p_session_statuses: ACTIVE_SESSION_STATUSES,
      p_lock_statuses: ACTIVE_LOCK_STATUSES,
      p_now: now,
      p_seen: busy.map((b) => b.key),
      p_write: write,
    });
    if (isTwin(error, write)) return { ok: false, conflicts: [twin({ date, time, minutes })] };
    if (error) throw error;
    if (data?.ok || data?.reason !== 'changed') return data || { ok: false, reason: 'no_answer' };
  }
  throw new Error('This therapist\'s times keep changing; nothing was booked.');
}

async function minutesOf(row) {
  let packageType = null;
  if (row.package_id) {
    const { data, error } = await supabaseAdmin.from('packages').select('package_type').eq('id', row.package_id).maybeSingle();
    if (error) throw error;
    packageType = data?.package_type;
  }
  return bookedMinutes({ packageType, sessionType: row.session_type, durationMinutes: row.duration_minutes });
}

/** The unique rule on start times (sessions_no_double_booking) caught what the lengths did not. */
const isTwin = (error, write) => error?.code === '23505' && write?.table === 'sessions' && Boolean(write.id);
const twin = ({ date, time, minutes = 0 }) => ({ source: 'session', id: null, date, start: toMinutes(time), minutes });

/** The write without the optional columns an older database lacks, one at a time. */
async function withoutMissing(patch, write) {
  const left = { ...patch };
  for (;;) {
    try {
      return await write(left);
    } catch (error) {
      const missing = ['42703', 'PGRST204'].includes(String(error?.code || ''))
        && (/Could not find the '([^']+)' column/.exec(error.message || '') || /column "?(?:v\.|t\.|sessions\.)?(\w+)"?/i.exec(error.message || ''))?.[1];
      if (!missing || !(missing in left)) throw error;
      console.warn(`[bookingGuard] sessions has no column '${missing}'; written without it`);
      delete left[missing];
    }
  }
}

/** The time a session held before this change, given back to its therapist's hours. Never throws. */
async function freed(before, after) {
  const holds = (s) => s && ACTIVE_SESSION_STATUSES.includes(s.status) && s.psychologist_id && s.scheduled_date && s.scheduled_time;
  if (!holds(before)) return;
  if (holds(after) && after.psychologist_id === before.psychologist_id && String(after.scheduled_date) === String(before.scheduled_date)
    && hhmm(after.scheduled_time) === hhmm(before.scheduled_time)) return;
  try {
    await require('./availabilityCalendarService').restoreAvailabilitySlot(before.psychologist_id, before.scheduled_date, before.scheduled_time);
  } catch (error) {
    console.warn('[bookingGuard] hour not given back:', error?.message || error);
  }
}

const wasOf = (session) => ({
  status: session.status, psychologist_id: session.psychologist_id,
  scheduled_date: session.scheduled_date, scheduled_time: hhmm(session.scheduled_time),
});

async function moveSession(session, patch, { ignore = () => false, was = {}, minutes = null } = {}) {
  const next = { ...session, ...patch };
  const length = minutes || await minutesOf(next);
  const out = await withoutMissing(patch, (row) => claimTime({
    psychologistId: next.psychologist_id,
    date: next.scheduled_date,
    time: next.scheduled_time,
    minutes: length,
    ignore: (b) => b.id === session.id || ignore(b),
    write: { table: 'sessions', id: session.id, row, was: { ...wasOf(session), ...was } },
  }));
  if (out.ok) await freed(session, out.row);
  return out;
}

/** An assessment booked or moved to a time of a therapist, under the same lock. */
async function moveAssessment(row, patch) {
  const next = { ...row, ...patch };
  const out = await claimTime({
    psychologistId: next.psychologist_id,
    date: next.scheduled_date,
    time: next.scheduled_time,
    minutes: getMeetEventDurationMinutes(),
    ignore: (b) => b.id === row.id,
    write: { table: 'assessment_sessions', id: row.id, row: patch, was: { ...wasOf(row), scheduled_time: hhmm(row.scheduled_time) || null } },
  });
  if (out.ok) await freed(row, out.row);
  return out;
}

async function callChange(args, session) {
  const { data, error } = await supabaseAdmin.rpc('change_session', args);
  if (error?.code === '23505' && /double_booking/.test(`${error.message || ''}${error.details || ''}`)) {
    return { ok: false, conflicts: [twin({ date: args.p_patch.scheduled_date || session.scheduled_date, time: args.p_patch.scheduled_time || session.scheduled_time })] };
  }
  if (error) throw error;
  if (!data) throw new Error('change_session gave no answer (migration 0063)');
  return data;
}

async function changeSession(session, patch, { was = { status: session.status } } = {}) {
  const out = await withoutMissing(patch, (row) => callChange({ p_id: session.id, p_patch: row, p_was: was, p_delete: false }, session));
  if (out.ok) await freed(session, out.row);
  return out;
}

/** Whichever of the two this change needs: moveSession when it takes a time of a therapist, or more of it, else changeSession. */
async function saveSession(session, patch, { was = { status: session.status }, ...options } = {}) {
  const next = { ...session, ...patch };
  const takes = ACTIVE_SESSION_STATUSES.includes(next.status) && next.psychologist_id && next.scheduled_date && next.scheduled_time;
  const other = next.psychologist_id !== session.psychologist_id || String(next.scheduled_date) !== String(session.scheduled_date)
    || hhmm(next.scheduled_time) !== hhmm(session.scheduled_time);
  const back = !ACTIVE_SESSION_STATUSES.includes(session.status) && require('./clientRequests').hoursUntil(next) > 0;
  const longer = takes && !other && !back && ['session_type', 'package_id', 'duration_minutes'].some((k) => k in patch && patch[k] !== session[k])
    && require('./clientRequests').hoursUntil(next) > 0 && await minutesOf(next) > await minutesOf(session);
  return takes && (other || back || longer) ? moveSession(session, patch, { was, ...options }) : changeSession(session, patch, { was });
}

async function removeSession(session, { was = { status: session.status } } = {}) {
  const out = await callChange({ p_id: session.id, p_patch: {}, p_was: was, p_delete: true }, session);
  if (out.ok) await freed(session, null);
  return out;
}

/** A later write of calendar fields, only while the session is as it was saved. */
function stillAs(query, row) {
  let q = query.eq('id', row.id);
  for (const column of ['status', 'psychologist_id', 'scheduled_date', 'scheduled_time']) {
    q = row[column] == null ? q.is(column, null) : q.eq(column, row[column]);
  }
  return q;
}

const PACKAGE_REFUNDED = 'The payment for this package was refunded, so no session can be added to it.';
const REFUSALS = {
  refunded: ['ALREADY_REFUNDED', 'The money for this session was refunded, or its refund is on its way, so it stays as it is.'],
  refund_open: ['REFUND_OPEN', 'This session has an open refund request. Decide that first (Refunds), then delete it.'],
  no_place: ['NO_PLACE', 'Every session of this package is already booked or used, so this one cannot be booked again.'],
  purchase_refunded: ['PACKAGE_REFUNDED', PACKAGE_REFUNDED],
  session_changed: ['SESSION_CHANGED', 'This session was changed by someone else just now, so nothing was saved. Please try again.'],
};

/** @param {string} [p.taken]  the sentence when its time is taken (code SLOT_TAKEN)
 * @param {string} [p.all]  one sentence for every refusal (a client's page: staff words stay out of it) */
function refuseChange(res, out, { taken = 'This time is taken by another session. Please pick another time.', all = null, extra = {} } = {}) {
  const { fail } = require('./envelope');
  if (out.conflicts) return fail(res, 409, all || taken, { code: 'SLOT_TAKEN', ...extra });
  if (out.reason === 'not_found') return fail(res, 404, 'Session not found');
  const [code, message] = REFUSALS[out.reason] || REFUSALS.session_changed;
  return fail(res, 409, all || message, code);
}

module.exports = { PACKAGE_REFUNDED, claimTime, moveSession, moveAssessment, changeSession, saveSession, removeSession, refuseChange, stillAs, minutesOf, freed };
