/**
 * Dates in India time — the one IST helper (story 12.3; AD conventions › IDs and dates).
 *
 * toISOString() is wrong here. It reports UTC, and India is UTC+5:30, so
 * anything submitted before 05:30 IST would be filed under the previous day.
 * The server's own clock is no better: koott-b runs in UTC on AWS, so
 * getDate() / getMonth() / setHours() read UTC there and IST on a laptop.
 * Every function here answers the same in both zones.
 *
 *   todayIst(d?)              'YYYY-MM-DD', the IST calendar day of d (default now)
 *   istDayOf(value)           'YYYY-MM-DD' of a stored day or moment, or null; isYmd(text)
 *   addDaysYmd(ymd, n)        'YYYY-MM-DD' n calendar days after ymd (pure arithmetic)
 *   istMonth(d?)              { year, month } of d in IST (month 1–12)
 *   previousIstMonth(d?)      { year, month } of the IST month before d's
 *   lastDayOfMonthYmd(y, m)   'YYYY-MM-DD' of month m's last day
 *   istWallTime(ymd, hh:mm)   the instant that is that wall time in India
 *   fmtIstTime(hh:mm, ymd?)   '10:30 am': a wall time as en-IN prints it in IST
 *   istParts(value)           { dateStr, year, month, day, hour, minute, minutesFromMidnight } in IST
 *   fmtIst / fmtIstStamp      the screenings' long date and consent stamp
 */

const IST = 'Asia/Kolkata';

/** Today in IST as YYYY-MM-DD. en-CA is the locale that formats that way. */
const todayIst = (d = new Date()) => d.toLocaleDateString('en-CA', { timeZone: IST });

/**
 * "14 March 1996" — the long form the report prints.
 *
 * A bare YYYY-MM-DD parses as UTC midnight. Rendering that in IST (which is
 * ahead of UTC) returns the same calendar day the client picked; rendering it
 * in UTC would be a day behind for most of the day.
 */
function fmtIst(value) {
  if (!value) return '';
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: IST });
}

/** "16 Oct 2026, 19:31 IST" — for the consent line in the email. */
function fmtIstStamp(value) {
  if (!value) return '';
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return '';
  const date = d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: IST });
  const time = d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: IST });
  return `${date}, ${time} IST`;
}

/**
 * The day a stored date is in India, 'YYYY-MM-DD' or null: a plain day as it is, a moment (an older
 * completion_date) by India's clock.
 */
function istDayOf(value) {
  if (!value) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : todayIst(d);
}

/** Is this a day of the calendar, written YYYY-MM-DD? (2027-02-30 is not.) */
const isYmd = (v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v)
  && !Number.isNaN(Date.parse(`${v}T00:00:00Z`)) && new Date(`${v}T00:00:00Z`).toISOString().slice(0, 10) === v;

const pad2 = (n) => String(n).padStart(2, '0');

/** 'YYYY-MM-DD' n days after ymd. Calendar arithmetic on UTC noon: no zone, no DST. */
function addDaysYmd(ymd, n) {
  const d = new Date(`${ymd}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** { year, month } (1–12) of d's IST calendar day. */
function istMonth(d = new Date()) {
  const [y, m] = todayIst(d).split('-').map(Number);
  return { year: y, month: m };
}

/** { year, month } of the IST month before d's. */
function previousIstMonth(d = new Date()) {
  const { year, month } = istMonth(d);
  return month === 1 ? { year: year - 1, month: 12 } : { year, month: month - 1 };
}

/** 'YYYY-MM-DD' of the last day of month (1–12) in year. */
function lastDayOfMonthYmd(year, month) {
  const days = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return `${year}-${pad2(month)}-${pad2(days)}`;
}

/** The instant that is `time` ('HH:MM' or 'HH:MM:SS') on `ymd` in India. */
function istWallTime(ymd, time) {
  const [h = '00', m = '00', sec = '00'] = String(time || '00:00').split(':');
  return new Date(`${ymd}T${pad2(parseInt(h, 10) || 0)}:${pad2(parseInt(m, 10) || 0)}:${pad2(parseInt(sec, 10) || 0)}+05:30`);
}

/** A wall time as en-IN prints it in IST ('10:30 am'); the date only matters for its own sake. */
function fmtIstTime(time, ymd = '2000-01-01') {
  return istWallTime(ymd, time).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', timeZone: IST });
}

/**
 * The IST calendar day and wall time of an instant (Date, ISO string or epoch ms), or null.
 * The shape the calendar syncs used (their local toIST copies).
 */
function istParts(value) {
  if (!value) return null;
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return null;
  const istString = d.toLocaleString('en-US', {
    timeZone: IST, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
  });
  const [datePart, timePart] = istString.split(', ');
  const [month, day, year] = datePart.split('/');
  const [hour, minute] = timePart.split(':');
  const hourNum = parseInt(hour, 10) % 24;
  const minuteNum = parseInt(minute, 10);
  return {
    dateStr: `${year}-${month}-${day}`,
    year,
    month,
    day,
    hour: hourNum,
    minute: minuteNum,
    minutesFromMidnight: hourNum * 60 + minuteNum,
  };
}

/**
 * An instant as India's clock writes it: 2026-12-24T01:00:00.000+05:30. A `date` column keeps the
 * day as written, so it keeps India's day; toISOString() would give it the day in London.
 */
const istNow = (d = new Date()) => `${new Date(d.getTime() + 330 * 60000).toISOString().slice(0, -1)}+05:30`;

module.exports = {
  IST, istNow, istDayOf, isYmd, todayIst, addDaysYmd, istMonth, previousIstMonth, lastDayOfMonthYmd,
  istWallTime, fmtIstTime, istParts, fmtIst, fmtIstStamp,
};
