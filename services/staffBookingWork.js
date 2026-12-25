/**
 * What follows a staff booking (services/staffBookings.js): one calendar event with a Meet link per
 * session, then the email and the WhatsApp messages. Read from the database, so the program that
 * booked it and one that goes on after a stop do the same. A session that starts in the past, or was
 * cancelled meanwhile, gets nothing.
 */
const { supabaseAdmin } = require('../config/supabase');
const { addMinutesToTime } = require('../utils/helpers');
const { bookedMinutes } = require('../utils/sessionMeetDuration');
const { ACTIVE_SESSION_STATUSES, hhmm } = require('../utils/sessionSlots');
const { startsInPast, authOf } = require('../utils/pastStart');
const { eventIdOf } = require('../utils/calendarEventId');
const { emergencyContactFor } = require('../utils/emergencyContact');
const { stillAs } = require('../utils/bookingGuard');
const {
  buildKoottSessionDescription, buildKoottSessionTitle, getClientDisplayName, getPsychologistDisplayName,
} = require('../utils/sessionTitleFormatter');

const one = (v) => (Array.isArray(v) ? v[0] : v) || null;
const realLink = (link) => (link && !link.includes('meet.google.com/new') ? link : null);

async function readSessions(ids) {
  const { data, error } = await supabaseAdmin.from('sessions').select(`
    *,
    client:clients(id, first_name, last_name, child_name, phone_number, user:users(email)),
    psychologist:psychologists!sessions_psychologist_id_fkey(id, first_name, last_name, email, phone, google_calendar_credentials),
    package:packages(package_type)
  `).in('id', ids);
  if (error) throw error;
  return ids.map((id) => (data || []).find((s) => s.id === id))
    .filter((s) => s && s.client && s.psychologist && ACTIVE_SESSION_STATUSES.includes(s.status) && !startsInPast(s))
    .map((s) => ({
      ...s,
      minutes: bookedMinutes({ packageType: s.package?.package_type, sessionType: s.session_type, durationMinutes: s.duration_minutes }),
      time: hhmm(s.scheduled_time),
      clientName: getClientDisplayName(s.client, 'Client'),
      psychologistName: getPsychologistDisplayName(s.psychologist),
      clientEmail: one(s.client.user)?.email || null,
    }));
}

/** `again`: a program that stopped may have made the event already; that one is taken. */
async function makeEvents(sessions, hold, { again = false } = {}) {
  const meetLinkService = require('../utils/meetLinkService');
  for (const s of sessions) {
    if (s.google_calendar_event_id) continue;
    await hold.renew(); // throws when another program has this booking now
    try {
      const userAuth = authOf(s.psychologist);
      const found = again && userAuth && await require('./sessionMeetRepairService')
        .findExistingSessionEvent({ session: s, userAuth, clientEmail: s.clientEmail, clientName: s.clientName });
      const made = found || await meetLinkService.generateSessionMeetLink({
        summary: buildKoottSessionTitle(s),
        description: buildKoottSessionDescription({ ...s, clientPhone: s.client.phone_number, emergencyContact: emergencyContactFor(s, s.client) }),
        startDate: s.scheduled_date,
        startTime: s.time,
        endTime: addMinutesToTime(s.time, s.minutes),
        clientEmail: s.clientEmail,
        psychologistEmail: s.psychologist.email || null,
        eventId: eventIdOf(s), // a repeat finds the first one
      }, userAuth);
      const link = realLink(made?.meetLink);
      const calendarLink = made?.eventLink || made?.calendarLink;
      const fields = {
        ...(made?.eventId ? { google_calendar_event_id: made.eventId } : {}),
        ...(link ? { google_meet_link: link, google_meet_join_url: link, google_meet_start_url: link } : {}),
        ...(calendarLink ? { google_calendar_link: calendarLink } : {}),
      };
      if (!Object.keys(fields).length) continue;
      const { data, error } = await stillAs(supabaseAdmin.from('sessions').update(fields), s).select('id');
      if (error) throw error;
      if (data?.length) Object.assign(s, fields);
      else {
        // Moved or cancelled during the calendar work: this event is not its own.
        s.gone = true;
        if (made.eventId) await meetLinkService.deleteCalendarEvent(made.eventId, userAuth);
      }
    } catch (error) {
      console.error('[staffBooking] calendar event failed (non-fatal):', error?.message || error);
    }
  }
}

async function mark(sessionId, fields) {
  const { error } = await supabaseAdmin.from('sessions').update(fields).eq('id', sessionId);
  if (error) console.warn('[staffBooking] delivery not noted:', error.message);
}

async function sendMessages(sessions, hold) {
  const emailService = require('../utils/emailService');
  const whatsapp = require('../utils/whatsapp');
  for (const s of sessions.filter((x) => !x.gone)) {
    const { clientName, psychologistName } = s;
    const meetLink = realLink(s.google_meet_link);
    const [size, number] = [Number(s.session_count) || 1, Number(s.package_session_number) || 1];
    if (await hold.step(`email:${s.id}`)) {
      try {
        const sent = await emailService.sendSessionConfirmation({
          clientName, psychologistName, sessionDate: s.scheduled_date, sessionTime: s.time,
          durationMinutes: s.minutes, sessionDuration: `${s.minutes} minutes`,
          clientEmail: s.clientEmail, psychologistEmail: s.psychologist.email,
          googleMeetLink: meetLink, meetLink, googleCalendarEventId: s.google_calendar_event_id,
          sessionId: s.id, amount: s.price, price: s.price, status: 'booked',
          psychologistId: s.psychologist_id, clientId: s.client_id,
          packageInfo: size > 1 ? {
            totalSessions: size, completedSessions: number - 1, remainingSessions: Math.max(size - number, 0),
            packageType: s.package?.package_type || `${s.session_type === 'couple' ? 'couple_' : ''}package_${size}`,
          } : null,
        });
        if (sent?.clientEmailSent === true) await mark(s.id, { email_sent_at: new Date().toISOString() });
      } catch (error) { console.error('[staffBooking] email failed:', error?.message || error); }
    }
    const words = { event: { session: s.id, therapist: s.psychologist_id }, date: s.scheduled_date, time: s.time, meetLink };
    if (s.client.phone_number && await hold.step(`whatsapp-client:${s.id}`)) {
      try {
        const sent = await whatsapp.sendBookingConfirmation(s.client.phone_number, { clientName, psychologistName, ...words });
        if (sent?.success) await mark(s.id, { whatsapp_sent_at: new Date().toISOString() });
      } catch (error) { console.error('[staffBooking] whatsapp to the client failed:', error?.message || error); }
    }
    if (s.psychologist.phone && await hold.step(`whatsapp-therapist:${s.id}`)) {
      try {
        await whatsapp.sendSessionNotificationPsychologist(s.psychologist.phone, { therapistName: psychologistName, clientName, ...words });
      } catch (error) { console.error('[staffBooking] whatsapp to the therapist failed:', error?.message || error); }
    }
    await mark(s.id, { notified_at: new Date().toISOString() });
    // A session that starts soon: its reminder now. It notes by itself what it sent.
    try { Promise.resolve(require('./sessionReminderService').checkAndSendReminderForSessionId(s.id)).catch(() => {}); } catch { /* a reminder is not the booking */ }
  }
}

module.exports = { readSessions, makeEvents, sendMessages };
