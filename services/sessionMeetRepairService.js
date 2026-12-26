const env = require('../config/env');
const logger = require('../utils/logger');
const { supabaseAdmin } = require('../config/supabase');
const { istWallTime } = require('../utils/istDate');
const meetLinkService = require('../utils/meetLinkService');
const { addMinutesToTime } = require('../utils/helpers');
const { minutesOf } = require('../utils/bookingGuard');
const { ACTIVE_SESSION_STATUSES } = require('../utils/sessionSlots');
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
const CHANGED = 'the session was changed meanwhile';
const SECOND = 'it has a calendar entry without a Meet link, and koott-b would make a second one';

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
 * event without a link is not saved: the next try finds it by its id. It makes none when the calendar
 * cannot be read, or has an entry of this session without a link: that would be a second one.
 *
 * @returns {Promise<{ success: boolean, eventId?: string, meetLink?: string|null, adopted?: boolean, error?: string }>}
 */
/**
 * The Koott invite already on the therapist's calendar for this session's exact start, if
 * any: same start (±1 min), a Koott title, and the client's email among the guests (else the
 * client's name in the title), as production's 288ec23 matches it.
 * A calendar that cannot be read answers null: better a duplicate than no invite at all. `quiet`: it
 * throws, and without a therapist's Google it looks in the company's calendar, where the event is made then.
 */
async function findExistingSessionEvent({ session, userAuth, clientEmail, clientName, quiet = false }) {
  try {
    const startMs = istWallTime(session.scheduled_date, session.scheduled_time || '00:00').getTime();
    if (!Number.isFinite(startMs)) return null;
    const { google } = require('googleapis');
    let calendar;
    if (userAuth) {
      const auth = new google.auth.OAuth2({ clientId: env.GOOGLE_CLIENT_ID, clientSecret: env.GOOGLE_CLIENT_SECRET, transporterOptions: { timeout: 25 * 1000 } });
      auth.setCredentials(userAuth);
      calendar = google.calendar({ version: 'v3', auth });
    } else calendar = await meetLinkService.companyCalendar();
    if (!calendar) return null; // the service account's own is not searched: only its fixed ids keep it from a second one
    const { data } = await calendar.events.list({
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
    if (quiet) throw e;
    return null;
  }
}

/**
 * On the session only while it is on, with this therapist at this time, and nobody else gave it an entry:
 * it may be moved, cancelled or finished while Google works. Another status alone (the client asks for
 * another time, staff decline it) changes nothing about its entry.
 */
async function saveOn(session, fields) {
  const query = supabaseAdmin.from('sessions').update(fields).eq('id', session.id).eq('psychologist_id', session.psychologist_id)
    .eq('scheduled_date', session.scheduled_date).eq('scheduled_time', session.scheduled_time).in('status', ACTIVE_SESSION_STATUSES);
  const had = session.google_calendar_event_id;
  const { data, error } = await (had == null ? query.is('google_calendar_event_id', null) : query.eq('google_calendar_event_id', had)).select('id');
  if (error) throw error;
  return Boolean(data?.length);
}

/**
 * The session was not as it was: the new entry goes, unless the session names it now. Another program can
 * have found the same one by its id and saved it, and staff can have moved it. Not read: it stays.
 */
async function dropUnused(sessionId, eventId, creds, { quiet }) {
  const { data: now, error } = await supabaseAdmin.from('sessions').select('google_calendar_event_id, google_meet_link').eq('id', sessionId).maybeSingle();
  if (error) throw error;
  if (String(now?.google_calendar_event_id || '').split(',').some((id) => id.trim() === eventId)) return { success: true, eventId, meetLink: now.google_meet_link || null };
  await meetLinkService.deleteCalendarEvent(eventId, creds, { quiet });
  return { success: false, error: CHANGED };
}

async function regenerateSessionMeet(sessionId, { quiet = false } = {}) {
  const { data: session, error: sErr } = await supabaseAdmin
    .from('sessions')
    .select('id, client_id, psychologist_id, scheduled_date, scheduled_time, status, session_type, package_id, duration_minutes, emergency_contact, booked_by, google_meet_link, google_calendar_event_id')
    .eq('id', sessionId)
    .maybeSingle();
  if (sErr || !session) return { success: false, error: sErr?.message || 'session not found' };
  const link = realLink(session.google_meet_link);
  // Its own id, or one with a number behind it (insertEvent): making it again finds it. Any other: not
  const isOurs = (eventId) => eventId.startsWith(eventIdOf(session));
  if (quiet && session.google_calendar_event_id && !link && !isOurs(session.google_calendar_event_id)) return { success: false, error: SECOND };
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
  let adopted = null;
  if (creds || quiet) {
    try { adopted = await findExistingSessionEvent({ session, userAuth: creds, clientEmail, clientName, quiet }); } catch {
      return { success: false, error: 'the calendar could not be read, so a second entry could be made' };
    }
  }
  if (quiet && adopted && !adopted.meetLink && !isOurs(adopted.eventId)) return { success: false, error: SECOND };
  if (adopted && (adopted.meetLink || !quiet)) {
    const saved = await saveOn(session, {
      google_calendar_event_id: adopted.eventId,
      ...(adopted.meetLink ? {
        google_meet_link: adopted.meetLink,
        google_meet_join_url: adopted.meetLink,
        google_meet_start_url: adopted.meetLink,
      } : {}),
    });
    if (!saved) return { success: false, error: CHANGED };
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
    if (!saved) return await dropUnused(sessionId, meetResult.eventId, creds, { quiet });
    console.log(`${LOG_PREFIX} 🔧 regenerated calendar event for ${sessionId} → ${meetResult.eventId}`);
    return { success: true, eventId: meetResult.eventId, meetLink: meetResult.meetLink || session.google_meet_link || null };
  } catch (e) {
    return { success: false, error: e?.message || String(e) };
  }
}

module.exports = { regenerateSessionMeet, findExistingSessionEvent };
