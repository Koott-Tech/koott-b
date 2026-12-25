/**
 * A session whose start is before now, India time (story 5.3, criterion 10). Staff may save one, to
 * correct a record. Nobody is told: no email, WhatsApp, reminder or calendar event, now or later.
 *
 *   startsInPast(session)        its scheduled_date and scheduled_time are before now
 *   dropOldEvent(session, ...)   takes its old calendar event away without telling the guests
 *   NO_MEETING                   the columns of a session without event or Meet link
 */
const { istWallTime } = require('./istDate');
const { hhmm } = require('./sessionSlots');
const { supabaseAdmin } = require('../config/supabase');

const NO_MEETING = Object.freeze({
  google_calendar_event_id: null, google_calendar_link: null,
  google_meet_link: null, google_meet_join_url: null, google_meet_start_url: null,
});

const startsInPast = (session) => {
  if (!session?.scheduled_date || !session?.scheduled_time) return false;
  return istWallTime(String(session.scheduled_date).slice(0, 10), hhmm(session.scheduled_time)) < new Date();
};

/** The therapist's Google login, from what is stored. */
function authOf(therapist) {
  let creds = therapist?.google_calendar_credentials;
  if (typeof creds === 'string') { try { creds = JSON.parse(creds); } catch { creds = null; } }
  return creds?.access_token ? { access_token: creds.access_token, refresh_token: creds.refresh_token, expiry_date: creds.expiry_date } : null;
}

/**
 * true when no event is left. When Google refuses, the session keeps the event's id, so it can be found.
 * `only`: (Google's event) => may it go? (utils/calendarEntry.js)
 */
async function dropOldEvent(eventId, therapistId, { only } = {}) {
  if (!eventId) return true;
  try {
    const { data: therapist } = await supabaseAdmin.from('psychologists').select('google_calendar_credentials').eq('id', therapistId).maybeSingle();
    const ids = String(eventId).split(',').map((id) => id.trim()).filter(Boolean);
    const left = [];
    for (const id of ids) {
      const drop = (auth) => require('./meetLinkService').deleteCalendarEvent(id, auth, { quiet: true, ...(only && { only }) });
      let out = await drop(authOf(therapist));
      // Not in the therapist's own calendar, or only as a guest's copy: made on the company's account,
      // before they connected theirs. A copy whose owner is not found there stays, and that is said.
      if (only && (out?.alreadyDeleted || out?.copy) && authOf(therapist)) {
        const company = await drop(null);
        if (!/^No auth available/.test(company?.error || '') && !(out.copy && company?.alreadyDeleted)) out = company;
      }
      if (!out?.success) left.push(out?.error || 'no answer');
    }
    if (!left.length) return true;
    console.error('[pastStart] old calendar event not deleted:', left.join('; '));
  } catch (error) {
    console.error('[pastStart] old calendar event not deleted:', error?.message || error);
  }
  return false;
}

/**
 * What a session moved to a past start still holds: its event goes, and nothing sends for it later.
 * `before` is the row before the change (its therapist holds the event). Answers the columns written.
 */
async function quiet(session, before = session) {
  const { stillAs } = require('./bookingGuard');
  const write = (fields) => stillAs(supabaseAdmin.from('sessions').update(fields), session).select('id');
  const marks = { reminder_sent: true, ...(session.notified_at ? {} : { notified_at: new Date().toISOString() }) };
  const { data, error } = await write(marks);
  if (error) console.error('[pastStart] session not marked:', error.message);
  if (error || !data?.length) return {}; // changed by somebody else meanwhile: its event is theirs
  if (!before.google_calendar_event_id) return marks;
  if (!(await dropOldEvent(before.google_calendar_event_id, before.psychologist_id))) return marks;
  const { error: keptError } = await write(NO_MEETING);
  if (keptError) console.error('[pastStart] old event still noted:', keptError.message);
  return { ...marks, ...NO_MEETING };
}

module.exports = { startsInPast, dropOldEvent, authOf, quiet, NO_MEETING };
