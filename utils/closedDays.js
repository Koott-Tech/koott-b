/**
 * The days a Google Calendar closed are written down (story 5.12, table calendar_closed_days), so that
 * the therapist can be told (services/closedDayNotices.js). The hours go in takesOut (utils/dayHours.js),
 * for both calendar syncs; what it took comes here.
 *
 * A day counts when no hour is left that a client can book, and
 *   - one event covers all its hours, the booked ones too, or
 *   - several events do so together, and nothing is booked on it.
 * Koott's own entries (the copies of blocks, and sessions) never count, nor a day closed in Koott.
 *
 * What an event says stays in Google: only a one-way code of its id is kept, its days, and whether it
 * repeats. Nothing here logs an event.
 */
const crypto = require('crypto');
const { supabaseAdmin } = require('../config/supabase');
const { fetchAll, fetchAllByIds } = require('./fetchAll');
const { addDaysYmd, istWallTime, todayIst } = require('./istDate');
const { readBefore } = require('./calendarSyncToken');
const { hoursOf, bookedAndBlocked, eventsByDay, ymdAt, isBlocked } = require('./dayHours');

const DAYS = 'calendar_closed_days';
/** The id koott-b gives an entry it makes for a session (utils/calendarEventId.js). */
const OWN_ID = /^koott[0-9a-f]{40}/;

const sha = (text) => crypto.createHash('sha256').update(text).digest('hex');
const startOf = (date) => istWallTime(date, '00:00').getTime();
const must = ({ data, error }) => { if (error) throw error; return data; };

/** The ids of the calendar entries of sessions between two days, whatever became of the session. */
async function sessionEntries(psychologistId, from, to) {
  const read = (table) => fetchAll(() => supabaseAdmin.from(table).select('id, google_calendar_event_id')
    .eq('psychologist_id', psychologistId).gte('scheduled_date', from).lte('scheduled_date', to)
    .not('google_calendar_event_id', 'is', null).order('id'));
  const rows = (await Promise.all([read('sessions'), read('assessment_sessions')])).flat();
  return new Set(rows.flatMap((r) => String(r.google_calendar_event_id).split(',').map((id) => id.trim())));
}

/** An event as it is needed here, without anything it says. */
function eventOf(psychologistId, { start, end, onlyEnds, eventId, repeats, seriesId }) {
  const [from, to] = [new Date(start).getTime(), new Date(end).getTime()];
  const days = eventsByDay([{ start: from, end: to, onlyEnds }]);
  const [first, last] = [from, Math.max(from, to - 1)].map(ymdAt);
  const takes = (date, hour) => first <= date && date <= last && days.takes(date, hour);
  return {
    eventId, onlyEnds, repeats: Boolean(repeats), from, to, first, last,
    code: sha(`${psychologistId}:${seriesId || eventId}`),
    takes,
    covers: (date, hours) => hours.length > 0 && hours.every((hour) => takes(date, hour)),
    wholeDay: (date) => !onlyEnds && from <= startOf(date) && to >= startOf(addDaysYmd(date, 1)),
  };
}

/**
 * The first and last day to name for an event: its whole days, and a day it only begins or ends on when
 * that was closed too (`closed`). One that closes only its ends has no days between them, so there each
 * day stands for itself. Null when nothing is closed by it.
 */
function spanOf(event, closed) {
  const days = closed.filter((date) => event.first <= date && date <= event.last);
  const first = event.wholeDay(event.first) ? event.first : addDaysYmd(event.first, 1);
  const last = event.wholeDay(event.last) ? event.last : addDaysYmd(event.last, -1);
  if (first <= last) days.push(first, last);
  days.sort();
  return days.length ? { first_day: days[0], last_day: days[days.length - 1] } : null;
}

const longest = (events) => [...events].sort((a, b) => (b.to - b.from) - (a.to - a.from) || (a.code < b.code ? -1 : 1))[0];

/** The events that closed one day (`before`, `after`: the day around it), or null: no closed day. */
function closedBy({ date, before, after }, events, { booked, blocks }) {
  if (after.is_available === false) return null; // closed in Koott
  const taken = booked.get(date) || new Set();
  const open = (day) => [...hoursOf(day.time_slots)].filter((hour) => !isBlocked(blocks, date, hour));
  const [had, left] = [open(before), open(after)];
  if (left.some((hour) => !taken.has(hour))) return null;
  if (!events.some((e) => had.some((hour) => !left.includes(hour) && e.takes(date, hour)))) return null;
  const whole = events.filter((e) => e.covers(date, [...new Set([...had, ...taken])]));
  if (whole.length) return [longest(whole)];
  if (taken.size || !had.every((hour) => events.some((e) => e.takes(date, hour)))) return null;
  return events.filter((e) => had.some((hour) => e.takes(date, hour)));
}

/**
 * First reading of a calendar: the days that the old system had already closed have no hour left to
 * take. Those with a session on them count when one event covers the therapist's usual hours.
 * → [{ date, by: [event] }]
 */
async function closedBefore(psychologistId, events, { booked, blocks }, known) {
  const today = todayIst();
  const covering = (date, more = []) => events.filter((e) => e.covers(date, [...new Set([...booked.get(date), ...more])]));
  const dates = [...booked.keys()].filter((date) => date >= today && !known.has(date) && covering(date).length);
  if (!dates.length) return [];
  const { slotsForDate, loadPsychologistsForAvailability } = require('./workingHours');
  const [rows, [psychologist]] = await Promise.all([
    fetchAllByIds(dates, (part) => supabaseAdmin.from('availability').select('id, date, time_slots, is_available')
      .eq('psychologist_id', psychologistId).in('date', part).order('id')),
    loadPsychologistsForAvailability(psychologistId),
  ]);
  return dates.flatMap((date) => {
    const days = rows.filter((r) => r.date === date);
    if (!days.length || days.some((d) => d.is_available === false || hoursOf(d.time_slots).size)) return [];
    const usual = [...hoursOf(slotsForDate(psychologist, date))];
    if (usual.length && usual.every((hour) => isBlocked(blocks, date, hour))) return []; // blocked in Koott
    const whole = covering(date, usual).filter((e) => usual.length || e.wholeDay(date));
    return whole.length ? [{ date, by: [longest(whole)] }] : [];
  });
}

async function record(psychologistId, calendarEvents, changed, credentials) {
  const mine = calendarEvents.filter((e) => e.eventId && !e.ownBlock && !OWN_ID.test(e.eventId)).map((e) => eventOf(psychologistId, e));
  if (!mine.length) return;
  const today = todayIst();
  const first = !readBefore(credentials);
  const days = changed.filter((day) => day.date >= today);

  let closed = [];
  let events = mine;
  if (days.length || first) {
    const ends = [...mine.map((e) => e.last), ...days.map((d) => d.date), today].sort();
    const [state, entries] = await Promise.all([
      bookedAndBlocked(psychologistId, { from: today, to: ends[ends.length - 1] }),
      sessionEntries(psychologistId, today, ends[ends.length - 1]),
    ]);
    events = mine.filter((e) => !entries.has(e.eventId));
    closed = days.map((day) => ({ date: day.date, by: closedBy(day, events, state), anew: true })).filter(({ by }) => by);
    if (first) closed.push(...await closedBefore(psychologistId, events, state, new Set(days.map((d) => d.date))));
  }

  const kept = await fetchAll(() => supabaseAdmin.from(DAYS).select('closed_date, event_code, several, first_day, last_day, ends_on')
    .eq('psychologist_id', psychologistId).order('closed_date').order('event_code'), { key: ['closed_date', 'event_code'] });
  const closedDaysOf = (event) => [
    ...kept.filter((row) => row.event_code === event.code && !row.several).map((row) => row.closed_date),
    ...closed.filter(({ by }) => by.length === 1 && by[0].code === event.code).map(({ date }) => date),
  ];
  // Hours that went just now: closed now, also when the same event had closed the day before and it was
  // opened since. A day found closed at the first reading keeps the row it may have.
  for (const anew of [true, false]) {
    const found = closed.filter((day) => Boolean(day.anew) === anew);
    if (found.length) must(await supabaseAdmin.from(DAYS).upsert(found.map(({ date, by }) => {
      const several = by.length > 1;
      return {
        psychologist_id: psychologistId,
        closed_date: date,
        event_code: several ? sha([...new Set(by.map((e) => e.code))].sort().join(',')) : by[0].code,
        several,
        repeats: by.every((e) => e.repeats),
        ...(several || by[0].onlyEnds ? { first_day: date, last_day: date, ends_on: date } : { ...spanOf(by[0], closedDaysOf(by[0])), ends_on: by[0].last }),
        quiet: first,
        closed_at: new Date().toISOString(),
      };
    }), { onConflict: 'psychologist_id,closed_date,event_code', ignoreDuplicates: !anew }));
  }

  // The event was made longer or shorter: its other days say so too. Each repeat has its own days.
  for (const event of events.filter((e) => !e.repeats && !e.onlyEnds)) {
    const rows = kept.filter((row) => row.event_code === event.code && !row.several);
    const span = rows.length && spanOf(event, closedDaysOf(event));
    if (span && rows.some((row) => row.first_day !== span.first_day || row.last_day !== span.last_day || row.ends_on !== event.last)) {
      must(await supabaseAdmin.from(DAYS).update({ ...span, ends_on: event.last }).eq('psychologist_id', psychologistId).eq('event_code', event.code).eq('several', false));
    }
  }
}

/**
 * Called by takesOut's `record()` after the hours are gone.
 * @param {string} psychologistId
 * @param {Array} events       the busy slots of utils/googleCalendarService.js that close hours
 * @param {Array} changed      [{ date, before, after }]: the days that lost hours, as rows of availability
 * @param {object} credentials those the calendar was read with; without the mark of calendarSyncToken.js
 *                             this is its first reading
 * Never throws: the sync goes on, and the hours stay closed. → was it written down?
 */
async function recordClosedDays(psychologistId, events, changed, credentials) {
  try {
    await record(psychologistId, events, changed, credentials);
    return true;
  } catch (error) {
    console.error(`Closed days of psychologist ${psychologistId} could not be recorded:`, error.code || '', error.message);
    return false;
  }
}

module.exports = { recordClosedDays };
