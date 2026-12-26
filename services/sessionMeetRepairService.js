const env = require('../config/env');
const logger = require('../utils/logger');
const { supabaseAdmin } = require('../config/supabase');
const { istWallTime } = require('../utils/istDate');
const meetLinkService = require('../utils/meetLinkService');
const { addMinutesToTime } = require('../utils/helpers');
const { minutesOf, stillAs } = require('../utils/bookingGuard');
const { startsInPast, authOf } = require('../utils/pastStart');
const { emergencyContactFor } = require('../utils/emergencyContact');
const { eventIdOf } = require('../utils/calendarEventId');
const {
  buildKoottSessionDescription,
  buildKoottSessionTitle,
  getClientDisplayName,
  getPsychologistDisplayName,
} = require('../utils/sessionTitleFormatter');

/** The link that everybody gets who has none is no link. */
const realLink = (link) => (link && !link.includes('meet.google.com/new') ? link : null);
const LOG_PREFIX = '[meetRepair]';

/**
 * Silently (re)create the Google Calendar event + Meet link for ONE session — no emails,
 * no WhatsApp. Used by the daily crawler to self-heal sessions that ended up with a master
 * fallback link and no calendar event (e.g. calendar creation failed at booking time but
 * notified_at was still stamped, so the normal pipeline never retries them).
 *
 * The Meet link comes back too (story 12.3, port of production 288ec23): the crawler marks a
 * session repaired from it, and without it re-reported every repaired session as "Meet Link
 * missing". When the session row lost its event id but the client's invite is still on the
 * therapist's calendar, that invite is adopted instead of sending a second one.
 *
 * Google does send its own invitation for a new event. `quiet` (scripts/repair-bookings.js): it does not.
 * Then, as after a booking, a therapist without Google gets the event on the company's account, and an
 * event without a link is not saved: the next try finds it by its id.
 *
 * @returns {Promise<{ success: boolean, eventId?: string, meetLink?: string|null, adopted?: boolean, error?: string }>}
 */
/**
 * The Koott invite already on the therapist's calendar for this session's exact start, if
 * any: same start (±1 min), a Koott title, and the client's email among the guests (else the
 * client's name in the title), as production's 288ec23 matches it.
 * A calendar that cannot be read answers null: better a duplicate than no invite at all.
 */
async function findExistingSessionEvent({ session, userAuth, clientEmail, clientName }) {
  try {
    const startMs = istWallTime(session.scheduled_date, session.scheduled_time || '00:00').getTime();
    if (!Number.isFinite(startMs)) return null;
    const { google } = require('googleapis');
    const auth = new google.auth.OAuth2({ clientId: env.GOOGLE_CLIENT_ID, clientSecret: env.GOOGLE_CLIENT_SECRET, transporterOptions: { timeout: 25 * 1000 } });
    auth.setCredentials(userAuth);
    const { data } = await google.calendar({ version: 'v3', auth }).events.list({
      calendarId: 'primary',
      timeMin: new Date(startMs - 60000).toISOString(),
      timeMax: new Date(startMs + 60000).toISOString(),
      singleEvents: true,
      maxResults: 20,
    });
    const wanted = String(clientEmail || '').toLowerCase();
    const name = String(clientName || '').toLowerCase();
    const match = (data?.items || []).find((e) => {
      if (e.status === 'cancelled' || !e.start?.dateTime) return false;
      if (Math.abs(Date.parse(e.start.dateTime) - startMs) > 60000) return false;
      if (!/koott/i.test(e.summary || '')) return false;
      const guests = (e.attendees || []).map((a) => String(a.email || '').toLowerCase());
      if (wanted && guests.includes(wanted)) return true;
      return !!name && String(e.summary || '').toLowerCase().includes(name);
    });
    if (!match) return null;
    return { eventId: match.id, meetLink: match.hangoutLink || null };
  } catch (e) {
    logger.warn({ event: 'meet-repair.calendar-unreadable', sessionId: session.id }, 'Could not check the calendar before creating an event');
    return null;
  }
}

/** On the session only while it is where and how it was: it may be moved or cancelled while Google works. */
async function saveOn(session, fields) {
  const { data, error } = await stillAs(supabaseAdmin.from('sessions').update(fields), session).select('id');
  if (error) throw error;
  return Boolean(data?.length);
}

async function regenerateSessionMeet(sessionId, { quiet = false } = {}) {
  const { data: session, error: sErr } = await supabaseAdmin
    .from('sessions')
    .select('id, client_id, psychologist_id, scheduled_date, scheduled_time, status, session_type, package_id, duration_minutes, emergency_contact, booked_by, google_meet_link, google_calendar_event_id')
    .eq('id', sessionId)
    .maybeSingle();
  if (sErr || !session) return { success: false, error: sErr?.message || 'session not found' };
  const link = realLink(session.google_meet_link);
  if (quiet && session.google_calendar_event_id && !link && session.google_calendar_event_id !== eventIdOf(session)) {
    return { success: false, error: 'it has a calendar entry without a Meet link, and koott-b would make a second one' };
  }
  if (session.google_calendar_event_id && (link || !quiet)) return { success: true, eventId: session.google_calendar_event_id, meetLink: session.google_meet_link || null };
  if (startsInPast(session)) return { success: false, error: 'its time has passed, so no event is made' };
  if (!session.client_id || !session.psychologist_id) return { success: false, error: 'client/psychologist not resolved' };

  const { data: clientDetails } = await supabaseAdmin
    .from('clients')
    .select('id, email, first_name, last_name, child_name, phone_number, emergency_contact, user:users(id, email)')
    .eq('id', session.client_id).maybeSingle();
  const { data: psychologistDetails } = await supabaseAdmin
    .from('psychologists')
    .select('id, first_name, last_name, email, phone, google_calendar_credentials')
    .eq('id', session.psychologist_id).maybeSingle();
  if (!clientDetails || !psychologistDetails) return { success: false, error: 'client/psychologist row missing' };
  const creds = authOf(psychologistDetails);
  if (!creds && !quiet) return { success: false, error: 'therapist has no Google Calendar connected' };

  const clientName = getClientDisplayName(clientDetails, 'Client');
  const psychologistName = getPsychologistDisplayName(psychologistDetails, 'Therapist');
  const cu = Array.isArray(clientDetails.user) ? clientDetails.user?.[0] : clientDetails.user;
  const clientEmail = cu?.email || clientDetails.email || null;
  const clientPhone = clientDetails.phone_number || null;

  const meetDurationMinutes = await minutesOf(session);
  const endTime = addMinutesToTime(session.scheduled_time || '00:00', meetDurationMinutes);
  const oauthEmail = psychologistDetails.google_calendar_credentials?.oauth_email || null;

  const meetSessionData = {
    summary: buildKoottSessionTitle({ clientName, psychologistName }),
    description: buildKoottSessionDescription({ clientName, psychologistName, clientPhone, emergencyContact: emergencyContactFor(session, clientDetails) }),
    startDate: session.scheduled_date,
    startTime: session.scheduled_time,
    endTime,
    clientEmail: clientEmail || null,
    psychologistEmail: psychologistDetails.email || null,
    calendarOwnerEmail: oauthEmail || psychologistDetails.email || null,
    eventId: eventIdOf(session),
    ...(quiet && { quiet }),
  };

  // The row lost its event id, but the invite the client already holds is usually still on
  // the therapist's calendar: creating another sends a SECOND invite with a different Meet
  // link. Adopt it; create one only when there really is none.
  const changed = { success: false, error: 'the session was changed meanwhile' };
  const adopted = creds && await findExistingSessionEvent({ session, userAuth: creds, clientEmail, clientName });
  if (adopted && (adopted.meetLink || !quiet)) {
    const saved = await saveOn(session, {
      google_calendar_event_id: adopted.eventId,
      ...(adopted.meetLink ? {
        google_meet_link: adopted.meetLink,
        google_meet_join_url: adopted.meetLink,
        google_meet_start_url: adopted.meetLink,
      } : {}),
    });
    if (!saved) return changed;
    logger.info({ event: 'meet-repair.adopted', sessionId }, 'Re-linked the session to its existing calendar event');
    return { success: true, eventId: adopted.eventId, meetLink: adopted.meetLink || session.google_meet_link || null, adopted: true };
  }

  try {
    const meetResult = await meetLinkService.generateSessionMeetLink(meetSessionData, creds);
    if (!meetResult?.eventId) {
      return { success: false, error: meetResult?.error || 'calendar event not created (no eventId returned)' };
    }
    if (quiet && !realLink(meetResult.meetLink)) return { success: false, error: meetResult.error || 'the calendar entry has no Meet link yet' };
    const saved = await saveOn(session, {
      google_meet_link: meetResult.meetLink || session.google_meet_link,
      google_meet_join_url: meetResult.meetLink || session.google_meet_link,
      google_meet_start_url: meetResult.meetLink || session.google_meet_link,
      google_calendar_event_id: meetResult.eventId,
      google_calendar_id: meetResult.calendarId || null,
    });
    if (!saved) { // moved or cancelled while Google made it: this event is not the session's
      await meetLinkService.deleteCalendarEvent(meetResult.eventId, creds, { quiet });
      return changed;
    }
    console.log(`${LOG_PREFIX} 🔧 regenerated calendar event for ${sessionId} → ${meetResult.eventId}`);
    return { success: true, eventId: meetResult.eventId, meetLink: meetResult.meetLink || session.google_meet_link || null };
  } catch (e) {
    return { success: false, error: e?.message || String(e) };
  }
}

module.exports = { regenerateSessionMeet, findExistingSessionEvent };
