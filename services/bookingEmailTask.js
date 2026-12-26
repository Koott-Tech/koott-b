/**
 * Tasks for Operations about a booking's messages (story 7.3). Told twice, it is one task.
 *
 *   tellNotKnown   koott-b was stopped while a booking email was going out: whether it arrived is not
 *                  known, so it is never sent again by itself
 *                  `moved`: the same for the email about a new time
 *   tellWhatsappNotKnown   the same for a WhatsApp message: one task for the booking, and one for each change of
 *                  its time, also back to an earlier one (`turn`: the session's version before the change),
 *                  whether it was for one or both people
 *   tellWhatsappNotSent    one certainly did not go, and nothing sends it later: one task in the same way
 *   tellNotDone    the session has begun, and somebody was not told of it, or it has no Meet link. Due at
 *                  once and by email, as other urgent tasks
 *   tellEntryStays people were told a new time with the link they had, and its calendar entry could not
 *                  be moved there. `turn`: the new time
 *   tellHalfDone   a booking ahead lacks something, found by the day's check (services/halfDoneBookings.js)
 */
const { istWallTime } = require('../utils/istDate');

const NAMES = { client: 'the client', therapist: 'the therapist', staff: 'staff' };

async function task({ title, details, key, now = false }) {
  const { createTask } = require('../controllers/tasksController');
  const { teamByName } = require('../utils/people');
  await createTask({
    title,
    details: details.join('\n'),
    assignee_type: 'team',
    assignee_id: (await teamByName('Operations')).id,
    priority: now ? 'urgent' : 'high',
    deadline: new Date(Date.now() + (now ? 0 : 24 * 3600e3)).toISOString(),
    deadline_has_time: now,
    auto_key: key,
  }, { type: 'system' }, { email: now });
}

const tellNotKnown = (sessionId, copies, { moved = false, turn = '' } = {}) => task({
  title: `Please check: did this ${moved ? 'reschedule' : 'booking'} email arrive?`,
  details: [
    `koott-b stopped while it was sending the ${moved ? 'reschedule' : 'booking'} email of session ${sessionId} to ${copies.map((who) => NAMES[who]).join(' and ')}.`,
    'It may have arrived. koott-b does not send it again by itself. Please look in the sent mail, or ask, before you send it.',
  ],
  key: `${moved ? 'reschedule' : 'booking'}_email_not_known:${sessionId}:${turn ? `${turn}:` : ''}${copies.join('+')}`,
});

/** Client and therapist hear of a booking by two types of message: one task. */
const ABOUT = {
  BOOKING_CONFIRMATION: ['booking', 'the booking'], SESSION_NOTIFICATION: ['booking', 'the booking'], RESCHEDULED: ['new-time', 'the new time'],
  SESSION_REMINDER: ['reminder', 'the reminder'], SESSION_FOLLOW_UP: ['follow-up', 'the completed session'],
};
const aboutOf = ({ type, startsAt, turn }) => {
  const [kind, words] = ABOUT[type] || ['other', 'the session'];
  return { key: `${kind}:${startsAt || '-'}${turn ? `:${turn}` : ''}`, words: `${words}${startsAt ? ` (${startsAt.replace('T', ' ')} IST)` : ''}` };
};

const tellWhatsappNotKnown = (sessionId, who, about) => task({
  title: 'Please check: did this WhatsApp message arrive?',
  details: [
    `koott-b does not know whether the WhatsApp message of session ${sessionId} about ${aboutOf(about).words} to ${NAMES[who] || who} arrived: it stopped while sending, or got no clear answer.`,
    'It may have arrived. koott-b does not send it again by itself. Please ask, or look in Interakt, before you send it.',
    'If the same message to the other person is not known either, no second task is made: the note on the session names them.',
  ],
  key: `whatsapp_not_known:${sessionId}:${aboutOf(about).key}`,
});

const tellWhatsappNotSent = (sessionId, who, about) => task({
  title: 'Please check: a WhatsApp message was not sent',
  details: [
    `koott-b could not send the WhatsApp message of session ${sessionId} about ${aboutOf(about).words} to ${NAMES[who] || who}: the database was away. It did not go out, and koott-b does not send it later by itself.`,
    'Please tell them by hand. If the same message to the other person was not sent either, no second task is made: the note on the session names them.',
  ],
  key: `whatsapp_not_sent:${sessionId}:${aboutOf(about).key}`,
});

const tellNotDone = (sessionId, missing, { moved = false } = {}) => {
  const people = missing.filter((x) => NAMES[x]).map((who) => NAMES[who]);
  return task({
    title: 'Please call: a session has begun and something is missing',
    details: [
      `Session ${sessionId} has begun.`,
      ...(people.length ? [`koott-b could not tell ${people.join(' and ')} about ${moved ? 'its new time' : 'the booking'}.`] : []),
      ...(missing.includes('link') ? ['It has no Google Meet link.'] : []),
      'koott-b does nothing more about it by itself. Please call them now.',
    ],
    key: `booking_not_done:${sessionId}`,
    now: true,
  });
};

/** Client and therapist were told the new time with the Meet link they had, and its entry could not go along. */
const tellEntryStays = (sessionId, { turn, soon }) => task({
  title: 'Please move the calendar entry of a session by hand',
  details: [
    `The client moved session ${sessionId}. Client and therapist know the new time, and they were sent the Meet link they already had.`,
    'koott-b could not move the Google Calendar entry with that link: it was changed or deleted, or Google gave no answer.',
    'Please ask the therapist to move that entry to the new time. Do not make a new one: it would have another link. If the entry is gone, send both of them a new link.',
  ],
  key: `moved_entry_stays:${sessionId}:${turn}`,
  now: soon,
});

/** `lacks`: in words, without names. One that starts within a day is urgent. */
const tellHalfDone = (session, lacks) => task({
  title: 'Please check: a booking is not finished',
  details: [
    `Session ${session.id} on ${String(session.scheduled_date).slice(0, 10)} at ${String(session.scheduled_time).slice(0, 5)} (India time):`,
    ...lacks.map((what) => `- ${what}.`),
    'Please look at it, and tell the client and the therapist by hand if they do not know. The technical team can repair links, payments and packages with scripts/repair-bookings.js, which tells nobody.',
  ],
  key: `booking_half_done:${session.id}`,
  now: istWallTime(String(session.scheduled_date).slice(0, 10), String(session.scheduled_time).slice(0, 5)).getTime() - Date.now() < 24 * 3600e3,
});

module.exports = { tellNotDone, tellNotKnown, tellWhatsappNotKnown, tellWhatsappNotSent, tellEntryStays, tellHalfDone };
