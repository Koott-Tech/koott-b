/**
 * Can a client put a new booking on this therapist's calendar?
 *
 * Only a therapist with psychologists.is_active = true can be paid for, held or booked
 * by a client. Therapists added from the live koott.in pages (scripts/live-therapists)
 * are is_active = false: their public page still opens (with bookable: false), but every
 * client booking path checks here first, before any Razorpay order, slot lock, payment
 * row or session is written. A therapist who doesn't exist gets the same answer, so the
 * response says nothing about which ids exist.
 *
 * Used by: payment create-order and cash, client reserve-slot, package and credit
 * bookings, client reschedules (therapy and assessment), assessment reserve-slot, and
 * slotLockService.holdSlot itself. Staff/admin booking paths do not use it.
 */
const { supabaseAdmin } = require('../config/supabase');

const THERAPIST_NOT_BOOKABLE = 'THERAPIST_NOT_BOOKABLE';
const NOT_BOOKABLE_MESSAGE = 'This therapist is not taking bookings right now. Please choose another therapist, or talk to our team.';

/**
 * @returns {Promise<{ ok: true, psychologist: object } | { ok: false, status: number, body: object }>}
 *   body is the JSON to send: { success: false, code, message }.
 */
async function checkBookableTherapist(psychologistId) {
  const refuse = (status = 404) => ({
    ok: false,
    status,
    body: { success: false, code: THERAPIST_NOT_BOOKABLE, message: NOT_BOOKABLE_MESSAGE },
  });
  if (!psychologistId) return refuse();
  const { data, error } = await supabaseAdmin
    .from('psychologists')
    .select('id, is_active')
    .eq('id', psychologistId)
    .maybeSingle();
  if (error) {
    // A malformed id (e.g. not a uuid) is the same as no such therapist.
    if (error.code === '22P02') return refuse();
    return { ok: false, status: 500, body: { success: false, message: 'Could not check the therapist. Please try again.' } };
  }
  if (!data || data.is_active !== true) return refuse();
  return { ok: true, psychologist: data };
}

/** Express helper: sends the refusal and returns false, or returns true when bookable. */
async function ensureBookableTherapist(res, psychologistId) {
  const check = await checkBookableTherapist(psychologistId);
  if (check.ok) return true;
  res.status(check.status).json(check.body);
  return false;
}

module.exports = { checkBookableTherapist, ensureBookableTherapist, THERAPIST_NOT_BOOKABLE, NOT_BOOKABLE_MESSAGE };
