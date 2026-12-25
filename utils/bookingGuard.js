/**
 * One time of a therapist goes to one client (story 5.8, criterion 10).
 *
 * Every hold, booking and move of a session is written here. What is already there is read and
 * measured with the one table of lengths; the database then takes the therapist's lock, refuses
 * when anything is there that this read had not seen, and otherwise writes, all in one step
 * (0063, claim_therapist_time). Refused, the times are read again and decided again. So it holds
 * between two clients in one program, and between the API and the worker.
 *
 *   claimTime({ psychologistId, date, time, minutes, ignore, write, work })
 *     work: what follows this session, saved in the same step (0076; services/sessionWork.js)
 *     → { ok: true, row }                        written
 *     → { ok: false, conflicts: [busy entry] }   the time is taken, nothing written
 *     → { ok: false, reason }                    'no_place' (its package has no session left) or
 *                                                'purchase_refunded' (that payment went back) or
 *                                                'session_changed' (moved or cancelled meanwhile) or
 *                                                'payment_used', 'payment_refunding' (a new session with a
 *                                                payment that has its session, or whose money goes back) or
 *                                                'package_changed' (0079: read the package again)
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
 * A session that holds its therapist's private notes or the answers of a completion is not given to
 * another therapist, by any route: 'therapist_texts' (story 5.2; services/sessionCompletion.js).
 *
 * Private notes that stand alone in session_notes read as a booking note once the session is no longer
 * completed. Every change here that takes it out of "completed" marks them as private in the same write
 * (utils/privateNotes.js, keepPrivate). For a write that does not go through here:
 *
 *   keepNotesPrivate(sessionId)                  marks them first; throws when it cannot
 *
 * After a change that frees a time, the hour an older booking took out of the therapist's hours
 * is given back (utils/availabilityCalendarService.js, restoreAvailabilitySlot).
 */
const { supabaseAdmin } = require('../config/supabase');
const { addDaysYmd } = require('./istDate');
const { bookedMinutes, getMeetEventDurationMinutes } = require('./sessionMeetDuration');
const { keepPrivate } = require('./privateNotes');
const { readBusy, overlapsIn, hhmm, toMinutes, ACTIVE_SESSION_STATUSES, ACTIVE_LOCK_STATUSES } = require('./sessionSlots');

// Each new reading means somebody else's booking for this therapist landed in between.
const MAX_READS = 12;

async function claimTime({ psychologistId, date, time, minutes, ignore = () => false, write, work = null }) {
  const [from, to] = [addDaysYmd(date, -1), addDaysYmd(date, 1)];
  for (let i = 0; i < MAX_READS; i += 1) {
    const now = new Date().toISOString();
    const busy = await readBusy(psychologistId, from, to);
    const conflicts = overlapsIn(busy.filter((b) => !ignore(b)), { date, time, minutes });
    if (conflicts.length) return { ok: false, conflicts };
    const args = {
      p_therapist: psychologistId,
      p_from: from,
      p_to: to,
      p_session_statuses: ACTIVE_SESSION_STATUSES,
      p_lock_statuses: ACTIVE_LOCK_STATUSES,
      p_now: now,
      p_seen: busy.map((b) => b.key),
      p_write: write,
    };
    // The next session of a package without a plan puts that package in order in the same step (0079).
    // It saves no work yet: nothing asks for both.
    const claim = write.numbers ? 'claim_next_session' : 'claim_therapist_time';
    let { data, error } = await supabaseAdmin.rpc(claim, work ? { ...args, p_work: work } : args);
    if (work && error?.code === 'PGRST202') {
      console.warn('[bookingGuard] the work after this booking is not saved: run migration 0076');
      ({ data, error } = await supabaseAdmin.rpc(claim, args));
    }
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

async function readWhole(id) {
  const { data, error } = await supabaseAdmin.from('sessions').select('*').eq('id', id).maybeSingle();
  if (error) throw error;
  return data;
}

/**
 * What the therapist wrote, before a change of therapist or a way out of "completed", with the session
 * read anew: { ok: false, reason: 'therapist_texts' } while another therapist would get it, else
 * { patch, was }: the private notes marked as such, and the moment the session was read, so that a
 * completion in between is noticed by the save.
 */
async function withTexts(session, patch, was) {
  const handsOver = 'psychologist_id' in patch && session.psychologist_id && String(patch.psychologist_id) !== String(session.psychologist_id);
  // Which status the write itself insists on; unknown when it insists on none.
  const from = was.status_in ? was.status_in.includes('completed') : [undefined, 'completed'].includes(was.status);
  const leaves = from && patch.status !== undefined && patch.status !== 'completed' && !('session_notes' in patch);
  if (!handsOver && !leaves) return { patch, was };
  const now = await readWhole(session.id);
  if (handsOver && now && require('../services/sessionCompletion').holdsTherapistTexts(now)) return { ok: false, reason: 'therapist_texts' };
  return { patch: leaves ? { ...patch, ...keepPrivate(now) } : patch, was: { updated_at: now?.updated_at ?? null, ...was } };
}

async function keepNotesPrivate(sessionId) {
  for (let i = 0; i < MAX_READS; i += 1) {
    const now = await readWhole(sessionId);
    const kept = now ? keepPrivate(now) : {};
    if (!kept.session_notes) return;
    const saving = supabaseAdmin.from('sessions').update(kept).eq('id', sessionId).eq('status', 'completed');
    const { data, error } = await (now.updated_at == null ? saving.is('updated_at', null) : saving.eq('updated_at', now.updated_at)).select('id');
    if (error) throw error;
    if (data?.length) return;
  }
  throw new Error('private notes not marked: the session keeps changing');
}

async function moveSession(session, patch, { ignore = () => false, was = {}, minutes = null } = {}) {
  const texts = await withTexts(session, patch, { ...wasOf(session), ...was });
  if (texts.reason) return texts;
  const next = { ...session, ...patch };
  const length = minutes || await minutesOf(next);
  const out = await withoutMissing(texts.patch, (row) => claimTime({
    psychologistId: next.psychologist_id,
    date: next.scheduled_date,
    time: next.scheduled_time,
    minutes: length,
    ignore: (b) => b.id === session.id || ignore(b),
    write: { table: 'sessions', id: session.id, row, was: texts.was },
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
  const texts = await withTexts(session, patch, was);
  if (texts.reason) return texts;
  const out = await withoutMissing(texts.patch, (row) => callChange({ p_id: session.id, p_patch: row, p_was: texts.was, p_delete: false }, session));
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
  therapist_texts: ['SESSION_HOLDS_THERAPIST_NOTES', "This session holds its therapist's notes or answers, so it stays with this therapist. Please book a new session with the other one."],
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

module.exports = { PACKAGE_REFUNDED, claimTime, moveSession, moveAssessment, changeSession, saveSession, removeSession, keepNotesPrivate, refuseChange, stillAs, minutesOf, freed };
