/**
 * What a therapist reads when their Google Calendar closed days in Koott (story 5.12, The words), and the
 * task for Operations about sessions on such days. Only words: services/closedDayNotices.js decides
 * what is told, and when.
 *
 *   closedDayMessage({ firstName, kind, firstDay, lastDay, several, repeats, sessions })
 *       kind 'soon' (after the event) or 'evening' (before the closed day)
 *       → { title, text, html, link }: the app shows the text, the email has the link as well
 *   closedDaysTask({ name, days, sessions }) → { title, details }
 *       days: [{ first, last }]
 *
 * Days are 'YYYY-MM-DD' in India, sessions the rows with scheduled_date and scheduled_time. No client's
 * name and nothing about the event goes in, so neither can come out.
 */
const env = require('../config/env');
const { escapeHtml, safeHref } = require('./escapeHtml');

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

const yearOf = (ymd) => ymd.slice(0, 4);
const monthOf = (ymd) => MONTHS[Number(ymd.slice(5, 7)) - 1];
const weekday = (ymd) => WEEKDAYS[new Date(`${ymd}T12:00:00Z`).getUTCDay()];
/** "11 January", with the year when it is not the one the reader has in mind. */
const day = (ymd, year = yearOf(ymd)) => `${Number(ymd.slice(8, 10))} ${monthOf(ymd)}${yearOf(ymd) === year ? '' : ` ${yearOf(ymd)}`}`;
const longDay = (ymd, year) => `${weekday(ymd)}, ${day(ymd, year)}`;

/** "11 January", "11 to 15 January", "30 January to 2 February", "30 December 2026 to 2 January 2027". */
function shortDays(first, last) {
  if (first === last) return day(first);
  if (first.slice(0, 7) === last.slice(0, 7)) return `${Number(first.slice(8, 10))} to ${day(last)}`;
  return `${day(first, yearOf(last))} to ${day(last, yearOf(first))}`;
}

/** "Monday, 11 January to Friday, 15 January 2027": the year at the end, and at both when they differ. */
const longDays = (first, last) => (first === last
  ? longDay(first, null)
  : `${longDay(first, yearOf(last))} to ${longDay(last, null)}`);

function clock(time) {
  const [h, m] = String(time).split(':');
  return `${Number(h) % 12 || 12}:${m} ${Number(h) < 12 ? 'AM' : 'PM'}`;
}
const inOrder = (sessions) => [...sessions].sort((a, b) => `${a.scheduled_date} ${a.scheduled_time || ''}`.localeCompare(`${b.scheduled_date} ${b.scheduled_time || ''}`));
const sessionText = (s, year) => `${longDay(s.scheduled_date, year)}${s.scheduled_time ? ` at ${clock(s.scheduled_time)}` : ''}`;
const listed = (items) => (items.length < 2 ? items.join('') : `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`);

function bookedText(sessions, year) {
  if (!sessions.length) return 'Sessions that are already booked stay booked.';
  const when = listed(inOrder(sessions).map((s) => sessionText(s, year)));
  return sessions.length === 1
    ? `This session is still booked: ${when}. It stays as it is unless you ask us to move it. To have it moved, write to care@koott.in with its day and time.`
    : `These sessions are still booked: ${when}. They stay as they are unless you ask us to move them. To have one moved, write to care@koott.in with its day and time.`;
}

function closedDayMessage({ firstName, kind, firstDay, lastDay = firstDay, several = false, repeats = false, sessions = [] }) {
  const one = firstDay === lastDay;
  const days = one ? 'this day' : 'these days';
  const year = yearOf(firstDay);
  const evening = kind === 'evening';
  const opening = evening
    ? `Tomorrow, ${longDay(firstDay)}, clients cannot book you on Koott, because of your Google Calendar.${one ? '' : ` You are closed until ${longDay(lastDay, year)}.`}`
    : `${several ? 'An event or events in your Google Calendar cover' : 'An event in your Google Calendar covers'} ${days}, so clients cannot book you on Koott ${one ? 'on' : 'from'} ${longDays(firstDay, lastDay)}.`;
  const change = several
    ? 'delete the event or events, or move them to other days. Marking them as "free" is not enough.'
    : 'delete the event or move it to other days. Marking it as "free" is not enough.';
  const text = [
    `Hi ${String(firstName || '').trim() || 'there'},`,
    opening,
    ...(repeats && !evening ? ['This event repeats. Koott closes these days each time. We write again only if a client is still booked on one of them.'] : []),
    `If that is right, you don't need to do anything. ${bookedText(sessions, year)}`,
    [
      `If you want to work on ${days}:`,
      `1. In Google Calendar, ${change}`,
      '2. Then open Availability in Koott and add your hours again. They do not come back by themselves.',
    ].join('\n'),
  ].join('\n\n');
  const link = `${String(env.FRONTEND_URL || '').replace(/\/$/, '')}/psychologist/availability`;
  const html = `<div style="font-family:Arial,sans-serif;color:#24352f;max-width:560px;font-size:16px;line-height:1.5">${
    text.split('\n\n').map((p) => `<p>${escapeHtml(p).replace(/\n/g, '<br>')}</p>`).join('')
  }<p><a href="${safeHref(link)}" style="color:#025545">Open Availability</a></p></div>`;
  return {
    title: evening ? `You are closed on Koott tomorrow, ${weekday(firstDay)} ${day(firstDay)}` : `Koott closed ${shortDays(firstDay, lastDay)} for bookings`,
    text,
    html,
    link,
  };
}

/** The message as an email: the text has the link as well. */
const closedDayMail = (message) => ({ subject: message.title, text: `${message.text}\n\n${message.link}`, html: message.html });

function closedDaysTask({ name, days, sessions }) {
  const about = sessions.length === 1 ? 'A session is' : `${sessions.length} sessions are`;
  const one = days.length === 1 && days[0].first === days[0].last;
  return {
    title: `${about} booked on ${one ? 'a closed day' : 'closed days'}: ${name}`,
    details: [
      `Google Calendar closed ${one ? 'this day' : 'these days'} for ${name}: ${days.map((d) => longDays(d.first, d.last)).join('; ')}.`,
      `Still booked:\n${inOrder(sessions).map((s) => `- ${sessionText(s, null)}`).join('\n')}`,
      'Ask the therapist whether these sessions should be moved.',
    ].join('\n\n'),
  };
}

module.exports = { closedDayMessage, closedDayMail, closedDaysTask };
