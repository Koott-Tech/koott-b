/**
 * A staff manual booking's request key (story 12.1, requirement 4; production 9df1da3;
 * migration 0051 manual_booking_requests).
 *
 * koott-f's ManualBookingForm sends one `request_key` per opened form (a new one after a
 * success). createManualBooking claims it before any payment or calendar work, so the same
 * form submitted twice (a retry after a slow answer, a double click, two tabs) books once:
 *
 *   validKey(key)                 8–128 letters, digits, '.', '_', ':' or '-'
 *   claim(key, userId)            → { claimed: true }          this request books
 *                                 → { replay: sessionId }      the first submit booked it
 *                                 → { used: true }             the first booking is gone (deleted)
 *                                 → { inProgress: true }       still being booked after WAIT_MS
 *                                 → { unavailable: true }      no 0051 table (or another error):
 *                                                              book as before, unguarded
 *   complete(key, sessionId)      the booking was made: a repeat now gets it back
 *   release(key)                  the booking failed: the form may try again with the same key
 *
 * The unique request_key does the guarding: of two submits at the same moment only one insert
 * succeeds; the other waits (polling) for the first one's session.
 */
const { supabaseAdmin } = require('../config/supabase');
const logger = require('../utils/logger');

const TABLE = 'manual_booking_requests';
const KEY_PATTERN = /^[A-Za-z0-9._:-]{8,128}$/;
const WAIT_MS = 15000;
const POLL_MS = 150;

const validKey = (key) => typeof key === 'string' && KEY_PATTERN.test(key);
const isDuplicate = (error) => error?.code === '23505';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function claim(key, userId) {
  const deadline = Date.now() + WAIT_MS;
  for (;;) {
    const { error } = await supabaseAdmin.from(TABLE).insert([{ request_key: key, created_by: userId || null }]);
    if (!error) return { claimed: true };
    if (!isDuplicate(error)) {
      // A database before 0051 (42P01 / PGRST205), or any other failure: book as before.
      logger.warn({ event: 'manual-booking.request-key-unavailable', code: error.code }, 'manual_booking_requests unavailable — run migration 0051; booking without the repeat guard');
      return { unavailable: true };
    }
    const { data: row } = await supabaseAdmin.from(TABLE).select('request_key, session_id, completed_at').eq('request_key', key).maybeSingle();
    if (row?.session_id) return { replay: row.session_id };
    if (row?.completed_at) return { used: true };
    if (!row) continue; // the first attempt failed and released the key: claim it now
    if (Date.now() >= deadline) return { inProgress: true };
    await sleep(POLL_MS);
  }
}

async function complete(key, sessionId) {
  const { error } = await supabaseAdmin.from(TABLE)
    .update({ session_id: sessionId, completed_at: new Date().toISOString() })
    .eq('request_key', key);
  if (error) logger.warn({ event: 'manual-booking.request-key-not-completed', code: error.code }, 'manual booking request key not completed');
}

async function release(key) {
  const { error } = await supabaseAdmin.from(TABLE).delete().eq('request_key', key).is('session_id', null);
  if (error) logger.warn({ event: 'manual-booking.request-key-not-released', code: error.code }, 'manual booking request key not released');
}

module.exports = { validKey, claim, complete, release, KEY_PATTERN, WAIT_MS };
