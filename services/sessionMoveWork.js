/**
 * What follows a client's move of a session (story 7.3, criterion 5): the calendar entry and Meet link
 * at the new time, the old entry gone, the receipt and a free assessment's hours, the notice, the emails
 * and the WhatsApp messages. The work is a line of kind 'moved' in session_work, saved with the new time;
 * services/sessionCreationService.js runs these in its queue, for the API and for the sweeper:
 *
 *   workOfMove(session, patch)   the line, from the session as it was and what the move writes
 *   makeEntry(hold, sessionId, holdMail)   the entry at the new time, once. Google gave no clear answer: hold.waits
 *                                is what the messages wait for, as after a booking (holdMail)
 *   dropOld(hold, sessionId, …)  the entries at the old time go, once the session no longer needs them
 *   tell(hold, sessionId, moves) the messages, each once; then the line is done. `moves`: all open ones
 *
 * Moved again before this was done: the later move tells the people, this one only clears up.
 *
 * While no new link can be made the session keeps its old one, and after the wait the messages go with
 * that. From then on it stays the session's link (step entry: 'kept', noted before the first message), or
 * client and therapist could sit in two rooms: no new entry is made, and the old one goes along to the new
 * time. When that cannot be done, Operations gets one task. The same when Google finds the entry the session
 * already had (moved away by staff and back by the client).
 */
const logger = require('../utils/logger');
const { supabaseAdmin } = require('../config/supabase');
const { istWallTime } = require('../utils/istDate');
const { hhmm } = require('../utils/sessionSlots');
const { addMinutesToTime } = require('../utils/helpers');
const { eventIdOf } = require('../utils/calendarEventId');
const { minutesOf, stillAs } = require('../utils/bookingGuard');
const { emergencyContactFor } = require('../utils/emergencyContact');
const { isBegun } = require('./sessionWork');
const { tellNotDone, tellNotKnown, tellEntryStays } = require('./bookingEmailTask');
const {
  buildKoottSessionDescription, buildKoottSessionTitle, getClientDisplayName, getPsychologistDisplayName,
} = require('../utils/sessionTitleFormatter');

const OVER = ['cancelled', 'canceled', 'refunded'];
const PEOPLE = ['client', 'therapist'];
const TO_SEND = 'not sent yet';
const NOT_KNOWN = 'may have arrived';
/** So long Google is asked to move the entry whose link stays; then, or an hour before the session, a person is. */
const MOVE_ENTRY_MS = 2 * 60 * 60 * 1000;
const SOON_MS = 60 * 60 * 1000;

const must = ({ data, error }) => { if (error) throw error; return data; };
const idsOf = (session) => String(session?.google_calendar_event_id || '').split(',').map((id) => id.trim()).filter(Boolean);
const placeOf = (s) => ({ date: String(s.scheduled_date).slice(0, 10), time: hhmm(s.scheduled_time), therapist: s.psychologist_id });
const isAt = (s, place) => { const now = placeOf(s); return ['date', 'time', 'therapist'].every((k) => now[k] === place[k]); };
const asRow = ({ date, time, therapist }) => ({ scheduled_date: date, scheduled_time: time, psychologist_id: therapist });
const isOver = (s) => OVER.includes(String(s.status || '').toLowerCase());
const hasBegun = (s) => istWallTime(String(s.scheduled_date).slice(0, 10), hhmm(s.scheduled_time)) <= new Date();
/** The link that everybody gets who has none is no link. */
const realLink = (link) => (link && !link.includes('meet.google.com/new') ? link : null);
const isFree = (s) => s.session_type === 'free_assessment';

const workOfMove = (session, patch) => ({
  kind: 'moved',
  turn: patch.updated_at,
  details: {
    was: session.updated_at || null, // names this move in the record of WhatsApp messages
    from: placeOf(session),
    to: placeOf({ ...session, ...patch }),
    // The booking may have made its entry a moment ago without saving it: its id follows from the booking
    entries: [...new Set([...idsOf(session), eventIdOf(session)])],
  },
});

const readNow = async (id) => must(await supabaseAdmin.from('sessions').select('*').eq('id', id).maybeSingle());

async function readPeople(session) {
  const [client, therapist] = await Promise.all([
    supabaseAdmin.from('clients').select('first_name, last_name, child_name, phone_number, emergency_contact, user:users(email)').eq('id', session.client_id).maybeSingle(),
    supabaseAdmin.from('psychologists').select('first_name, last_name, phone, email, user_id, google_calendar_credentials').eq('id', session.psychologist_id).maybeSingle(),
  ]).then((all) => all.map(must));
  if (!client || !therapist) throw new Error('Client or therapist of a moved session not found');
  return { client, therapist };
}

/** The therapist's Google login, while it can be used; else the company's account makes the entry. */
function loginOf(therapist) {
  const auth = require('../utils/pastStart').authOf(therapist);
  if (!auth) return null;
  const until = auth.expiry_date ? new Date(auth.expiry_date).getTime() : null;
  return !until || until > Date.now() + 5 * 60 * 1000 || auth.refresh_token ? auth : null;
}

async function makeEntry(hold, sessionId, holdMail) {
  const { steps, details } = hold.line;
  if (['made', 'kept'].includes(steps.entry)) return;
  const session = await readNow(sessionId);
  if (!session || isOver(session) || !isAt(session, details.to) || hasBegun(session)) return;
  const { client, therapist } = await readPeople(session);
  const names = { clientName: getClientDisplayName(client, 'Client'), psychologistName: getPsychologistDisplayName(therapist) };
  const time = hhmm(session.scheduled_time);
  const meetLinkService = require('../utils/meetLinkService');
  const auth = loginOf(therapist);
  await hold.check();
  const made = await meetLinkService.generateSessionMeetLink({
    summary: isFree(session) ? `Free Assessment - ${names.clientName}` : buildKoottSessionTitle(names),
    description: isFree(session) ? 'Rescheduled free 20-minute assessment session' : buildKoottSessionDescription({
      ...names, clientPhone: client.phone_number, emergencyContact: emergencyContactFor(session, client), isRescheduled: true,
    }),
    startDate: String(session.scheduled_date).slice(0, 10),
    startTime: time,
    endTime: addMinutesToTime(time, await minutesOf(session)),
    eventId: eventIdOf(session), // a repeat, and the booking's work if it still runs, find this one
    psychologistEmail: therapist.email,
    attendees: therapist.email ? [therapist.email] : [],
  }, auth);
  if (!(made?.success && made.meetLink)) {
    hold.waits = holdMail(hold, session, Boolean(made?.unclear || (made?.success && made.eventId)));
    // The messages go now, with the link there is: from here on it stays
    if (!hold.waits && realLink(session.google_meet_link)) await hold.note('entry', 'kept');
    return;
  }
  const saved = must(await stillAs(supabaseAdmin.from('sessions').update({
    google_meet_link: made.meetLink, google_meet_join_url: made.meetLink, google_meet_start_url: made.meetLink,
    google_calendar_event_id: made.eventId || null,
    ...(made.eventLink && { google_calendar_link: made.eventLink }),
  }), session).select('id'));
  if (!saved?.length) {
    // Cancelled or moved again while Google made it: this one is not the session's
    if (made.eventId) await meetLinkService.deleteCalendarEvent(made.eventId, auth);
    throw new Error('The session was changed while its Meet link was made');
  }
  // Its id follows from the time, so Google may have given the entry the session already had: staff moved it
  // away, and the client moved it back. That one still stands at the other time and has to go along
  await hold.note('entry', details.entries.includes(made.eventId) ? 'kept' : 'made');
}

/** Has a move that came after these brought the session to where it is now, and is its work still to do? */
const anotherIsOpen = async (sessionId, moves) => must(await supabaseAdmin.from('session_work').select('id').eq('session_id', sessionId).eq('kind', 'moved').is('finished_at', null))
  .some((line) => !moves.some((move) => move.line.id === line.id));

/** `seen`: the entries looked at in this run already, by an earlier move of the same session. */
async function dropOld(hold, sessionId, seen, moves) {
  const { steps, details } = hold.line;
  if (steps.old === 'gone') return;
  const session = await readNow(sessionId);
  if (!session) return;
  const used = idsOf(session);
  // It still has the old entry, because there is no new one yet (moved away and back, the old one is right)
  const isOld = (id) => details.entries.includes(id) && !id.startsWith(eventIdOf(session));
  // Staff brought it to another time since, or a later move is done: the entry it has is right
  const isRight = async () => !moves.some((move) => isAt(session, move.line.details.to)) && !(await anotherIsOpen(sessionId, moves));
  if (!isOver(session) && !hasBegun(session) && used.some(isOld) && !(await isRight())) return;
  await hold.check();
  const { removeMovedEntries } = require('../utils/calendarEntry');
  await removeMovedEntries({ ...session, ...asRow(details.from) }, details.entries.filter((id) => !seen.has(id)));
  details.entries.forEach((id) => seen.add(id));
  // Made at the new time, not saved, and then cancelled: nothing else knows of it
  if (isOver(session)) await removeMovedEntries({ ...session, ...asRow(details.to) }, [eventIdOf({ id: session.id, ...asRow(details.to) })]);
  await hold.note('old', 'gone');
}

/** The receipt shows the new time, and a free assessment gives its old hour back. Safe to run again. */
async function writeRecords(session, { from, to }) {
  const now = placeOf(session);
  const receipt = must(await supabaseAdmin.from('receipts').select('id, receipt_details').eq('session_id', session.id).order('id').limit(1))[0];
  if (receipt) {
    must(await supabaseAdmin.from('receipts').update({
      receipt_details: { ...receipt.receipt_details, session_date: now.date, session_time: session.scheduled_time }, updated_at: new Date().toISOString(),
    }).eq('id', receipt.id));
  }
  if (!isFree(session)) return;
  must(await supabaseAdmin.from('free_assessments').update({
    scheduled_date: session.scheduled_date, scheduled_time: session.scheduled_time, status: 'rescheduled', updated_at: new Date().toISOString(),
  }).eq('session_id', session.id));
  const change = async (date, hours) => {
    const day = must(await supabaseAdmin.from('free_assessment_date_configs').select('time_slots').eq('date', date).maybeSingle());
    if (Array.isArray(day?.time_slots)) must(await supabaseAdmin.from('free_assessment_date_configs').update({ time_slots: hours(day.time_slots) }).eq('date', date));
  };
  await change(from.date, (hours) => (hours.some((h) => hhmm(h) === from.time) ? hours : [...hours, `${from.time}:00`].sort()));
  await change(to.date, (hours) => hours.filter((h) => hhmm(h) !== to.time));
}

/** The therapist's notice in koott-b. */
async function writeNotice(session, { from, to }, names, therapist) {
  let userId = therapist.user_id;
  if (!userId && therapist.email) {
    userId = must(await supabaseAdmin.from('users').select('id').eq('email', therapist.email).maybeSingle())?.id;
    if (userId) await supabaseAdmin.from('psychologists').update({ user_id: userId, updated_at: new Date().toISOString() }).eq('id', session.psychologist_id);
  }
  if (!userId) return;
  must(await supabaseAdmin.from('notifications').insert([{
    user_id: userId,
    title: 'Session Rescheduled',
    message: `${names.clientName} has rescheduled their session from ${from.date} at ${from.time}:00 to ${to.date} at ${to.time}:00`,
    type: 'info', related_id: session.id, related_type: 'session', is_read: false, created_at: new Date().toISOString(),
  }]));
}

/** People have the link of the old entry: it goes along to the new time, or a person is asked to. */
async function takeEntryAlong(hold, session, moves) {
  const { details, created_at: since } = hold.line;
  await hold.check();
  const { moveSessionEntry, removeMovedEntries } = require('../utils/calendarEntry');
  const how = await moveSessionEntry(session, moves.map((move) => asRow(move.line.details.from)));
  if (how !== 'no answer') await removeMovedEntries({ ...session, ...asRow(details.from) }, details.entries); // others of this session
  if (how !== 'moved') {
    const start = istWallTime(details.to.date, details.to.time).getTime();
    if (how === 'no answer' && Date.now() < Math.min(Date.parse(since) + MOVE_ENTRY_MS, start - SOON_MS)) throw new Error('The calendar entry of a moved session is still at its old time');
    await tellEntryStays(session.id, { turn: `${details.to.date}:${details.to.time}`, soon: start - Date.now() < 24 * SOON_MS });
  }
  await hold.note('old', 'gone');
  return hold.end('done');
}

async function tell(hold, sessionId, moves) {
  const { steps, details } = hold.line;
  const email = (who) => `email:${who}`;
  const message = (who) => `whatsapp:${who}`;
  const session = await readNow(sessionId);
  if (!session) return hold.end('gone');
  const stopped = PEOPLE.filter((who) => isBegun(steps[email(who)]));
  if (stopped.length) {
    // A program stopped while these went out. Staff first: noted, nobody would ask again
    await tellNotKnown(session.id, stopped, { moved: true, turn: `${details.to.date}:${details.to.time}` });
    for (const who of stopped) await hold.note(email(who), NOT_KNOWN);
  }
  const over = isOver(session);
  if (over || !isAt(session, details.to)) {
    if (steps.old !== 'gone') throw new Error('The old calendar entry of a moved session is still there');
    return hold.end(over ? 'cancelled' : 'done');
  }
  if (steps.records !== 'done') {
    await writeRecords(session, details);
    await hold.note('records', 'done');
  }
  if (hasBegun(session)) {
    logger.warn({ event: 'move-work.past', session: session.id }, 'The session has begun before what follows its move was done');
    const unheard = PEOPLE.filter((who) => !['sent', NOT_KNOWN].includes(steps[email(who)]) && steps[message(who)] !== 'sent');
    const missing = [...unheard, ...(steps.entry === 'made' || realLink(session.google_meet_link) ? [] : ['link'])];
    if (missing.length) await tellNotDone(session.id, missing, { moved: true });
    return hold.end('past');
  }

  const { client, therapist } = await readPeople(session);
  const clientName = getClientDisplayName(client, 'Client');
  const psychologistName = `${therapist.first_name || ''} ${therapist.last_name || ''}`.trim();
  const meetLink = realLink(session.google_meet_link);
  let later = null;

  if (!steps.notice && await hold.begin('notice')) {
    try { await writeNotice(session, details, { clientName }, therapist); } catch (error) {
      logger.warn({ event: 'move-work.notice', session: session.id, code: error?.code }, 'The therapist has no notice of a move');
    }
    await hold.note('notice', 'done');
  }

  const clientEmail = (Array.isArray(client.user) ? client.user[0] : client.user)?.email;
  const address = { client: clientEmail, therapist: therapist.email };
  const toSend = (who) => address[who] && (!steps[email(who)] || steps[email(who)] === TO_SEND);
  const owed = PEOPLE.filter(toSend);
  if (owed.length) {
    await require('../utils/emailService').sendRescheduleNotification({
      clientName, psychologistName, clientEmail, psychologistEmail: therapist.email,
      scheduledDate: session.scheduled_date, scheduledTime: session.scheduled_time, sessionId: session.id, meetLink,
      isFreeAssessment: isFree(session), durationMinutes: await minutesOf(session), clientPhone: client.phone_number || null, clientId: session.client_id,
      sendOnly: owed, own: 'if that is before the session',
      begin: (who) => hold.begin(email(who)),
      ended: async (who, how) => {
        if (how === NOT_KNOWN) await require('./emailDownTask').settled(); // staff hear of it there; written first
        await hold.note(email(who), how);
      },
    }, details.from.date, `${details.from.time}:00`);
    await hold.check(); // another program took over: it reads what was noted, and goes on
    if (owed.some((who) => toSend(who) || isBegun(steps[email(who)]))) later = new Error('A reschedule email could not be sent yet');
  }

  const whatsapp = require('../utils/whatsapp');
  const people = {
    client: { phone: client.phone_number, words: { recipientName: clientName, otherPartyName: psychologistName, recipientRole: 'client' } },
    therapist: { phone: therapist.phone, words: { recipientName: psychologistName, otherPartyName: clientName } },
  };
  for (const who of PEOPLE) {
    const { phone, words } = people[who];
    if (!phone || steps[message(who)]) continue;
    await hold.check();
    // Its record has a line before it leaves (utils/whatsapp), so a repeat after a stop sends nothing twice
    const r = await whatsapp.sendRescheduleNotification(phone, {
      event: { session: session.id, therapist: session.psychologist_id, change: true, from: details.was, retried: true },
      ...words, date: session.scheduled_date, time: session.scheduled_time, meetLink,
    });
    if (r?.later || r?.reason === 'no_record') later = later || new Error('A WhatsApp message could not be sent yet');
    else await hold.note(message(who), r?.success ? 'sent' : r?.unknown ? NOT_KNOWN : 'not sent');
  }
  if (later) throw later;
  // A session that starts soon: its reminder now. It notes by itself what it sent
  if (!steps.reminder) {
    await hold.note('reminder', 'asked');
    try { Promise.resolve(require('./sessionReminderService').checkAndSendReminderForSessionId(session.id)).catch(() => {}); } catch { /* the hourly job has it */ }
  }
  if (steps.entry === 'kept') return takeEntryAlong(hold, session, moves);
  if (steps.entry !== 'made') throw new Error('A moved session has no new Meet link yet (Google Calendar)');
  if (steps.old !== 'gone') throw new Error('The old calendar entry of a moved session is still there');
  return hold.end('done');
}

module.exports = { workOfMove, makeEntry, dropOld, tell, realLink };
