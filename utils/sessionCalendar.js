/**
 * "Add to calendar" for a booked session (tracker K-177).
 *
 * The booking emails already carry a calendar invitation; the account screen had no way
 * to get one. This builds the same event as a file the browser can download, so the
 * client can put a session in whatever calendar they use.
 *
 * Times are stored IST (scheduled_date + scheduled_time, no zone), so each one is written
 * out in UTC — a calendar reading a UTC stamp puts it at the right moment wherever the
 * client is, which is the whole point for someone booking from the Gulf.
 */

const { getMeetEventDurationMinutes } = require('./sessionMeetDuration');

/**
 * How long a session runs, by the type of its package (`session.package.package_type`). With no
 * package type, its session_type says whether it is a couple's.
 */
const minutesOf = (session) => getMeetEventDurationMinutes(session.package?.package_type
  || (/couple|marital|relationship/i.test(String(session.session_type || '')) ? 'couple' : null));

/** Session row → the moment it starts, as a real Date (its stored time is IST). */
function startOf(session) {
  const date = String(session?.scheduled_date || '').slice(0, 10);
  const time = String(session?.scheduled_time || '00:00:00').slice(0, 8);
  if (!date) return null;
  const at = new Date(`${date}T${time}+05:30`);
  return Number.isNaN(at.getTime()) ? null : at;
}

/** 2026-11-27T09:30:00.000Z → 20261127T093000Z */
const stamp = (d) => d.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');

/**
 * A calendar's own escaping: commas, semicolons and backslashes are special, and a real
 * newline inside a value ends the line, so it has to be written as \n. It lives beside the
 * HTML escaper in utils/escapeHtml.js (story 12.2, requirement 5).
 */
const { escapeIcsText: esc } = require('./escapeHtml');

/**
 * A line longer than 75 octets has to be folded, or strict readers reject the file.
 * The continuation starts with a single space.
 */
function fold(line) {
  if (line.length <= 73) return line;
  const parts = [line.slice(0, 73)];
  let rest = line.slice(73);
  while (rest.length > 72) { parts.push(` ${rest.slice(0, 72)}`); rest = rest.slice(72); }
  if (rest) parts.push(` ${rest}`);
  return parts.join('\r\n');
}

/**
 * The .ics text for one session, with its `package` when it has one. `therapist` is optional and
 * only makes the title and the description read better.
 */
function sessionIcs(session, therapist = null) {
  const start = startOf(session);
  if (!start) return null;
  const end = new Date(start.getTime() + minutesOf(session) * 60000);
  const name = [therapist?.first_name, therapist?.last_name].filter(Boolean).join(' ').trim();
  const meet = session.google_meet_link || session.google_meet_join_url || '';

  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Koott//Session//EN',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    'BEGIN:VEVENT',
    `UID:session-${session.id}@koott.in`,
    `DTSTAMP:${stamp(new Date())}`,
    `DTSTART:${stamp(start)}`,
    `DTEND:${stamp(end)}`,
    `SUMMARY:${esc(name ? `Therapy session with ${name}` : 'Therapy session · Koott')}`,
    `DESCRIPTION:${esc(
      [
        name ? `Your session with ${name}.` : 'Your Koott session.',
        meet ? `Join here: ${meet}` : '',
        'Please be somewhere private, with a steady connection.',
      ].filter(Boolean).join('\n'),
    )}`,
    meet ? `LOCATION:${esc(meet)}` : 'LOCATION:Online',
    meet ? `URL:${esc(meet)}` : '',
    'STATUS:CONFIRMED',
    // A reminder a day before and one ten minutes before, like the booking emails say.
    'BEGIN:VALARM',
    'TRIGGER:-P1D',
    'ACTION:DISPLAY',
    `DESCRIPTION:${esc('Your Koott session is tomorrow')}`,
    'END:VALARM',
    'BEGIN:VALARM',
    'TRIGGER:-PT10M',
    'ACTION:DISPLAY',
    `DESCRIPTION:${esc('Your Koott session starts in 10 minutes')}`,
    'END:VALARM',
    'END:VEVENT',
    'END:VCALENDAR',
  ].filter(Boolean);

  return `${lines.map(fold).join('\r\n')}\r\n`;
}

/** The same event as a Google Calendar link, for "Add to Google Calendar". */
function googleCalendarLink(session, therapist = null) {
  const start = startOf(session);
  if (!start) return null;
  const end = new Date(start.getTime() + minutesOf(session) * 60000);
  const name = [therapist?.first_name, therapist?.last_name].filter(Boolean).join(' ').trim();
  const meet = session.google_meet_link || session.google_meet_join_url || '';
  const q = new URLSearchParams({
    action: 'TEMPLATE',
    text: name ? `Therapy session with ${name}` : 'Therapy session · Koott',
    dates: `${stamp(start)}/${stamp(end)}`,
    details: meet ? `Join here: ${meet}` : 'Your Koott session.',
    location: meet || 'Online',
  });
  return `https://calendar.google.com/calendar/render?${q.toString()}`;
}

module.exports = { sessionIcs, googleCalendarLink };
