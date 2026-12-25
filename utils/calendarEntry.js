/**
 * The calendar entry koott-b made for a session, when that session goes or moves (story 7.3).
 *
 *   removeEntryOf(session)               a deleted session's entry goes, and its Meet link with it
 *   removeMovedEntries(before, ids)      the entries of a session at a time it was moved away from
 *   moveSessionEntry(session, places)    the entry whose Meet link people were told goes along to the new time
 *   moveAssessmentEntry(before, after)   an assessment's entry goes to the new time and keeps its link:
 *                                        nobody is told of a new one
 *
 * They run after the answer and never throw. They touch only an entry that is still as koott-b made
 * it (asMade): the title, the whole text, the time and the guests are what koott-b writes for these
 * two people, it stands alone (no series), and nothing was added to it. Another colour or another
 * reminder alone counts as unchanged: Google keeps those for each person. Anything else may be
 * somebody's own work and stays, also when only the client's phone number changed since. An entry
 * that another session still uses stays too. What stays for one of these reasons, or because Google
 * gave no answer, is named in one task for Operations.
 */
const logger = require('./logger');
const env = require('../config/env');
const { supabaseAdmin } = require('../config/supabase');
const { istWallTime } = require('./istDate');
const { hhmm } = require('./sessionSlots');
const { eventIdOf } = require('./calendarEventId');
const { buildKoottSessionTitle, buildKoottSessionDescription, getClientDisplayName, getPsychologistDisplayName } = require('./sessionTitleFormatter');
const { getMeetEventDurationMinutes } = require('./sessionMeetDuration');

/** What utils/meetLinkService.js writes below the text on the service account. */
const SERVICE_ACCOUNT_TAIL = '\nAttendees: see guest list in calendar.\nJoin via the Google Meet link above.';
const OVER = new Set(['cancelled', 'canceled', 'refunded']);

const instant = (at) => Date.parse(/(Z|[+-]\d\d:?\d\d)$/.test(at?.dateTime || '') ? at.dateTime : `${at?.dateTime}+05:30`);
const startOf = (s) => istWallTime(String(s.scheduled_date).slice(0, 10), hhmm(s.scheduled_time)).getTime();

/** Google may keep the same text as HTML: its lines, without the spaces around them and the empty ones. */
const CHARACTERS = { nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'" };
const plain = (text) => String(text || '').replace(/<br\s*\/?>|<\/?p>/gi, '\n')
  .replace(/&(nbsp|amp|lt|gt|quot|#39);/g, (_all, name) => CHARACTERS[name])
  .split('\n').map((line) => line.replace(/\s+/g, ' ').trim()).filter(Boolean).join('\n');

/** What koott-b writes for a session of these two: { titles, texts }. Not every form of booking names the emergency contact. */
function sessionForms({ clientName, psychologistName, clientPhone, emergencyContacts }) {
  const texts = [true, false].flatMap((isRescheduled) => [null, ...emergencyContacts].map((emergencyContact) => (
    buildKoottSessionDescription({ clientName, psychologistName, clientPhone, emergencyContact, isRescheduled }))));
  return [
    { title: buildKoottSessionTitle({ clientName, psychologistName }), texts },
    { title: `Free Assessment - ${clientName}`, texts: ['Rescheduled free 20-minute assessment session'] },
  ];
}

/** Under koott-b's own id the names may be older ones: those in the title, when the text has the same. */
function olderNames(title) {
  const names = /^Koott - (.+)$/.exec(title)?.[1].split(' with ') || [];
  return names.slice(1).map((_name, i) => ({ clientName: names.slice(0, i + 1).join(' with '), psychologistName: names.slice(i + 1).join(' with ') }));
}

/** → (Google's entry) => is it koott-b's own, as koott-b made it, and on the account that owns it? */
const asMade = ({ session, minutes, people, forms }) => (event) => {
  if (!event || event.organizer?.self !== true) return false;
  if (event.recurrence?.length || event.recurringEventId || event.attachments?.length || event.location) return false;
  if (instant(event.start) !== startOf(session) || instant(event.end) !== startOf(session) + minutes * 60000) return false;
  const invited = (guest) => guest.self === true || guest.organizer === true || people.emails.has(String(guest.email || '').trim().toLowerCase());
  if (!(event.attendees || []).every(invited)) return false;
  const ownId = String(event.id || '').startsWith(eventIdOf(session));
  const all = ownId ? [...forms, ...olderNames(event.summary || '').flatMap((names) => sessionForms({ ...people, ...names }))] : forms;
  const text = plain(event.description);
  return all.some(({ title, texts }) => title === event.summary
    && texts.some((own) => text === plain(own) || text === plain(own + SERVICE_ACCOUNT_TAIL)));
};

/** The two people as koott-b knows them now: their names, the client's numbers, and who gets an invitation. */
async function peopleOf(session) {
  const read = async (table, columns, id) => {
    if (!id) return null;
    const { data, error } = await supabaseAdmin.from(table).select(columns).eq('id', id).maybeSingle();
    if (error) throw error;
    return data;
  };
  const [client, therapist] = await Promise.all([
    read('clients', 'first_name, last_name, child_name, phone_number, emergency_contact, email, user_id', session.client_id),
    read('psychologists', 'first_name, last_name, email, google_calendar_credentials', session.psychologist_id),
  ]);
  const user = await read('users', 'email', client?.user_id);
  return {
    clientName: getClientDisplayName(client, 'Client'),
    psychologistName: getPsychologistDisplayName(therapist),
    fullTherapistName: `${therapist?.first_name || ''} ${therapist?.last_name || ''}`.trim() || 'Psychologist',
    clientPhone: client?.phone_number,
    emergencyContacts: [session.emergency_contact, client?.emergency_contact].filter(Boolean),
    emails: new Set([user?.email, client?.email, therapist?.email, therapist?.google_calendar_credentials?.oauth_email, ...String(env.COMPANY_ADMIN_EMAIL || '').split(',')]
      .map((email) => String(email || '').trim().toLowerCase()).filter(Boolean)),
  };
}

/** Does another session or assessment that is still on have this entry? */
async function usedByAnother(eventId, session) {
  const found = await Promise.all(['sessions', 'assessment_sessions'].map(async (table) => {
    const { data, error } = await supabaseAdmin.from(table).select('id, status, google_calendar_event_id').ilike('google_calendar_event_id', `%${eventId}%`);
    if (error) throw error;
    return (data || []).some((row) => row.id !== session.id && !OVER.has(row.status) && row.google_calendar_event_id.split(',').some((id) => id.trim() === eventId));
  }));
  return found.includes(true);
}

/** One task for one entry. A session that is over leaves nothing anybody has to look at. */
async function tellLeft(session, what) {
  if (startOf(session) < Date.now()) return;
  const { createTask } = require('../controllers/tasksController');
  const { teamByName } = require('./people');
  await createTask({
    title: 'Please check: an old calendar entry may still be there',
    details: [
      `${what} ${session.id} was on ${String(session.scheduled_date).slice(0, 10)} at ${hhmm(session.scheduled_time)}, with therapist ${session.psychologist_id}.`,
      'koott-b left its Google Calendar entry alone: somebody changed the entry, another booking uses it, or Google gave no answer.',
      'While it is there, that hour may not be offered to clients. Please ask the therapist whether it can go.',
    ].join('\n'),
    assignee_type: 'team', assignee_id: (await teamByName('Operations')).id, priority: 'normal',
    deadline: new Date(Date.now() + 24 * 3600e3).toISOString(),
    auto_key: `calendar_entry_left:${session.id}:${String(session.scheduled_date).slice(0, 10)}:${hhmm(session.scheduled_time)}`,
  }, { type: 'system' }, { email: false });
}

/** Runs `work`; false or a fault: a person hears of it. */
async function orTell(session, what, work) {
  try {
    if (await work()) return;
  } catch (error) {
    logger.warn({ event: 'calendar-entry.failed', session: session.id, code: error?.code, message: error?.message }, 'An old calendar entry could not be looked at');
  }
  try { await tellLeft(session, what); } catch (error) {
    logger.error({ event: 'calendar-entry.left', session: session.id, code: error?.code, message: error?.message }, 'An old calendar entry stays, and no task could be written');
  }
}

const savedIds = (session) => String(session?.google_calendar_event_id || '').split(',').map((id) => id.trim()).filter(Boolean);

/** → (ids) => the entries of this session at its time are taken away, each only when it is as koott-b made it */
async function dropperOf(session) {
  const people = await peopleOf(session);
  const minutes = await require('./bookingGuard').minutesOf(session);
  return (ids) => require('./pastStart').dropOldEvent(ids, session.psychologist_id, { only: asMade({ session, minutes, people, forms: sessionForms(people) }) });
}

/** `before`: the session with the time and therapist it had. What it points to now, or would find again there, stays. */
const removeMovedEntries = (before, ids) => orTell(before, 'Session', async () => {
  const drop = await dropperOf(before);
  const free = [];
  for (const id of ids) if (!(await usedByAnother(id, before))) free.push(id);
  // Read last, right before Google is asked: the client may have moved it back within seconds
  const { data: now, error } = await supabaseAdmin.from('sessions').select('id, status, psychologist_id, scheduled_date, scheduled_time, google_calendar_event_id').eq('id', before.id).maybeSingle();
  if (error) throw error;
  // (a cancelled one's own entry is the cancellation's: its guests hear of that from Google)
  const go = free.filter((id) => !savedIds(now).includes(id) && (!now || OVER.has(now.status) || id !== eventIdOf(now)));
  return !go.length || drop(go.join(','));
});

/**
 * The entry this session points to goes from one of `places` (dates, times and therapists it was at) to
 * where the session is now, and keeps its link. One made for the new time meanwhile has another link: it
 * goes first. → 'moved'; 'changed': somebody changed it or it is gone, so asking again is no use;
 * 'no answer': try again.
 */
async function moveSessionEntry(session, places) {
  const [id, ...more] = savedIds(session);
  if (!id || more.length || await usedByAnother(id, session)) return 'changed';
  const newId = eventIdOf(session);
  if (id !== newId && !(await (await dropperOf(session))(newId))) return 'no answer';
  const people = await peopleOf(session);
  const minutes = await require('./bookingGuard').minutesOf(session);
  const looksAsAt = (place) => asMade({ session: { ...session, ...place }, minutes, people, forms: sessionForms(people) });
  const right = looksAsAt({});
  const old = places.filter((place) => place.psychologist_id === session.psychologist_id).map(looksAsAt);
  const { data: therapist, error: loginError } = await supabaseAdmin.from('psychologists').select('google_calendar_credentials').eq('id', session.psychologist_id).maybeSingle();
  if (loginError) throw loginError;
  // Read last, right before Google is asked
  const { data: now, error } = await supabaseAdmin.from('sessions').select('id, status, psychologist_id, scheduled_date, scheduled_time, google_calendar_event_id').eq('id', session.id).maybeSingle();
  if (error) throw error;
  if (!now || OVER.has(now.status) || eventIdOf(now) !== newId || now.google_calendar_event_id !== session.google_calendar_event_id) return 'no answer';
  const time = hhmm(session.scheduled_time);
  let isThere = false;
  const move = (auth) => require('./meetLinkService').updateCalendarEvent(id, {
    startDate: String(session.scheduled_date).slice(0, 10), startTime: time, endTime: require('./helpers').addMinutesToTime(time, minutes),
  }, auth, { quiet: true, only: (event) => { isThere = right(event); return !isThere && old.some((test) => test(event)); } });
  const auth = require('./pastStart').authOf(therapist);
  let out = await move(auth);
  // On the company's account, made before the therapist connected theirs (as pastStart.dropOldEvent)
  if (auth && !isThere && (out?.stays || out?.notFound)) {
    const company = await move(null);
    if (isThere || !/^No auth available/.test(company?.error || '')) out = company;
  }
  if (isThere || out?.success) return 'moved';
  return out?.stays || out?.notFound ? 'changed' : 'no answer';
}

const removeEntryOf = (session) => {
  if (!session?.scheduled_date || !session.scheduled_time) return Promise.resolve();
  return orTell(session, 'Session', async () => {
    const saved = savedIds(session);
    const drop = await dropperOf(session);
    if (!saved.length) {
      await drop(eventIdOf(session)); // made a moment ago and not saved yet: mostly there is none, so nobody is told
      return true;
    }
    const free = [];
    for (const id of saved) if (!(await usedByAnother(id, session))) free.push(id);
    return !free.length || drop(free.join(','));
  });
};

/** An assessment's entry is on the company's account (services/assessmentSessionService.js), whoever the therapist is. */
const moveAssessmentEntry = (before, after) => {
  if (!before?.google_calendar_event_id || !before.scheduled_date || !before.scheduled_time || startOf(before) === startOf(after)) return Promise.resolve();
  return orTell(before, 'Assessment session', async () => {
    // Read again: moved twice within seconds, the entry goes to where the session is now.
    const { data: now, error } = await supabaseAdmin.from('assessment_sessions').select('id, scheduled_date, scheduled_time, psychologist_id').eq('id', before.id).maybeSingle();
    if (error) throw error;
    if (!now?.scheduled_date || !now.scheduled_time) return true;
    if (await usedByAnother(before.google_calendar_event_id, before)) return false;
    const { data: kind, error: kindError } = await supabaseAdmin.from('assessments').select('hero_title, seo_title').eq('id', before.assessment_id).maybeSingle();
    if (kindError) throw kindError;
    const minutes = getMeetEventDurationMinutes();
    const { addMinutesToTime } = require('./helpers');
    const { entryOf } = require('../services/assessmentSessionService');
    const looks = async (session) => {
      const people = await peopleOf(session);
      const { summary, description } = entryOf({ assessment: kind, clientName: people.clientName, psychologistName: people.fullTherapistName });
      return { description, test: asMade({ session, minutes, people, forms: [{ title: summary, texts: [description] }] }) };
    };
    const made = await looks(before);
    const there = await looks({ ...before, ...now });
    const time = hhmm(now.scheduled_time);
    let isThere = false; // the other move of the two did it already
    const out = await require('./meetLinkService').updateCalendarEvent(before.google_calendar_event_id, {
      startDate: String(now.scheduled_date).slice(0, 10), startTime: time, endTime: addMinutesToTime(time, minutes),
      ...(there.description !== made.description && { description: there.description }), // it went to another therapist
    }, null, { quiet: true, only: (event) => { isThere = there.test(event); return !isThere && made.test(event); } });
    return isThere || out?.success || out?.notFound;
  });
};

module.exports = { removeEntryOf, removeMovedEntries, moveSessionEntry, moveAssessmentEntry, asMade, sessionForms, instant, startOf };
