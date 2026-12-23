/**
 * Can a client put a booking on this therapist's calendar?
 *
 * A therapist with psychologists.is_active = false can't be paid for, held or booked by a
 * client; neither can an id that doesn't exist. Anything else (true, or null on an older
 * row) is bookable, the same rule login and the rest of the code use. Therapists added
 * from the live koott.in pages (scripts/live-therapists) are is_active = false: their
 * public page still opens (with bookable: false), but every client booking path checks
 * here first, before any Razorpay order, slot lock, payment row or session is written.
 *
 * A new booking also needs a therapist who is shown on koott.in (psychologists.shown_on_site,
 * story 2.4; the free-assessment account aside). For work already paid for it does not matter.
 *
 * Two answers:
 *  - New bookings (payment create-order and cash, reserve-slot, assessment reserve-slot,
 *    slotLockService.holdSlot): 404 THERAPIST_NOT_BOOKABLE. A therapist who doesn't exist
 *    gets the same answer, so the response says nothing about which ids exist.
 *  - Work the client has already paid for (reschedule an existing session or assessment,
 *    book-remaining-session from a package, book-session-with-credit): 409
 *    THERAPIST_NO_LONGER_AVAILABLE, with a message that says what to do next (Change
 *    therapist on the session, or contact our team). The therapist here is the client's
 *    own, so nothing is given away.
 *
 * Staff/admin booking paths do not use it.
 */
const { supabaseAdmin } = require('../config/supabase');
const { isAssessmentAccount } = require('./shownOnSite');

const THERAPIST_NOT_BOOKABLE = 'THERAPIST_NOT_BOOKABLE';
const NOT_BOOKABLE_MESSAGE = 'This therapist is not taking bookings right now. Please choose another therapist, or talk to our team.';

const THERAPIST_NO_LONGER_AVAILABLE = 'THERAPIST_NO_LONGER_AVAILABLE';
/** Copy for clients who have already paid; keyed by the path that refused. */
const NO_LONGER_AVAILABLE_MESSAGES = {
  reschedule: 'Your therapist is no longer taking sessions. To keep this session, use Change therapist on it to move it to another therapist, or contact our team.',
  assessment: 'Your therapist is no longer taking sessions. Please contact our team to move your assessment to another therapist.',
  package: 'Your therapist is no longer taking sessions. Please contact our team to move your remaining sessions to another therapist.',
  credit: 'Your therapist is no longer taking sessions. Please contact our team to use your payment with another therapist.',
};

/** The rule itself, on a psychologists row. */
const isBookable = (row, { paid, reserved } = {}) => Boolean(row) && row.is_active !== false
  && (Boolean(paid || reserved) || row.shown_on_site !== false || isAssessmentAccount(row));

/**
 * @param {string} psychologistId
 * @param {{ paid?: 'reschedule'|'assessment'|'package'|'credit', reserved?: boolean }} [opts]
 *   paid: the client is using a session they have already paid for; refuse with
 *   THERAPIST_NO_LONGER_AVAILABLE and that path's message.
 *   reserved: the time was reserved before, under this check, so being shown is not asked again.
 * @returns {Promise<{ ok: true, psychologist: object } | { ok: false, status: number, body: object }>}
 *   body is the JSON to send: { success: false, code, message }.
 */
async function checkBookableTherapist(psychologistId, opts = {}) {
  const refuse = () => (opts.paid
    ? {
      ok: false,
      status: 409,
      body: {
        success: false,
        code: THERAPIST_NO_LONGER_AVAILABLE,
        message: NO_LONGER_AVAILABLE_MESSAGES[opts.paid] || NO_LONGER_AVAILABLE_MESSAGES.package,
      },
    }
    : { ok: false, status: 404, body: { success: false, code: THERAPIST_NOT_BOOKABLE, message: NOT_BOOKABLE_MESSAGE } });
  if (!psychologistId) return refuse();
  const { data, error } = await supabaseAdmin
    .from('psychologists')
    .select('id, email, is_active, shown_on_site')
    .eq('id', psychologistId)
    .maybeSingle();
  if (error) {
    // A malformed id (e.g. not a uuid) is the same as no such therapist.
    if (error.code === '22P02') return refuse();
    return { ok: false, status: 500, body: { success: false, message: 'Could not check the therapist. Please try again.' } };
  }
  if (!isBookable(data, opts)) return refuse();
  return { ok: true, psychologist: { id: data.id, is_active: data.is_active } };
}

/** Express helper: sends the refusal and returns false, or returns true when bookable. */
async function ensureBookableTherapist(res, psychologistId, opts) {
  const check = await checkBookableTherapist(psychologistId, opts);
  if (check.ok) return true;
  res.status(check.status).json(check.body);
  return false;
}

module.exports = {
  isBookable,
  checkBookableTherapist,
  ensureBookableTherapist,
  THERAPIST_NOT_BOOKABLE,
  NOT_BOOKABLE_MESSAGE,
  THERAPIST_NO_LONGER_AVAILABLE,
  NO_LONGER_AVAILABLE_MESSAGES,
};
