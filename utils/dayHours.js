/**
 * The hours of a therapist's day (availability.time_slots): which of them their own page does not
 * show at the moment, and changing a day without losing any.
 *
 * GET /api/psychologists/availability leaves out hours that are booked, blocked by a weekly or date
 * block, or taken in the Google Calendar. They still belong to the day: a list that comes back
 * without them must not close them. So reading and saving both ask here.
 */
const { supabaseAdmin } = require('../config/supabase');
const { fetchAll } = require('./fetchAll');
const { istWallTime } = require('./istDate');
const { recordSlotChange, BY_BLOCK } = require('./slotEvents');
const { normalizeSlotTime, getDayOfWeekFromDate, getRecurringBlocksForPsychologist, isSlotBlockedByRecurring, withOwnBlocks } = require('./recurringBlocksHelper');

const HOUR = 60 * 60000;

/** "9:00 AM", "09:00" and "9:00:00" are all "09:00"; an entry that is no time is null. */
function hourOf(entry) {
  const text = String(entry ?? '').trim();
  const hour = /^\d{1,2}:\d{2}(:\d{2})?\s*(AM|PM)?$/i.test(text) ? normalizeSlotTime(text) : null;
  return hour && /^([01]\d|2[0-3]):[0-5]\d$/.test(hour) ? hour : null;
}
const hoursOf = (entries) => new Set((entries || []).map(hourOf).filter(Boolean));

/** Each hour once, written "09:00", in order of time; entries that are no time stay, at the end. */
const tidy = (entries) => [...[...hoursOf(entries)].sort(), ...(entries || []).filter((e) => !hourOf(e))];

/** The booked hours by day, and the blocks, between two dates (all without them). A failed read is an error. */
async function bookedAndBlocked(psychologistId, { from, to } = {}) {
  const read = (table, statuses) => fetchAll(() => {
    let query = supabaseAdmin.from(table).select('id, scheduled_date, scheduled_time').eq('psychologist_id', psychologistId).in('status', statuses);
    if (from) query = query.gte('scheduled_date', from);
    if (to) query = query.lte('scheduled_date', to);
    return query.order('id');
  });
  const [sessions, assessments, blocks] = await Promise.all([
    read('sessions', ['booked', 'rescheduled', 'confirmed']),
    read('assessment_sessions', ['booked', 'reserved', 'rescheduled', 'reschedule_requested']),
    getRecurringBlocksForPsychologist(psychologistId),
  ]);
  const booked = new Map();
  [...sessions, ...assessments].forEach((s) => {
    const hour = hourOf(s.scheduled_time);
    if (!s.scheduled_date || !hour) return;
    if (!booked.has(s.scheduled_date)) booked.set(s.scheduled_date, new Set());
    booked.get(s.scheduled_date).add(hour);
  });
  return { booked, blocks };
}

/**
 * What the Google Calendar says is taken between two days (public holidays are not).
 * `state`: 'none' (not connected), 'read', 'disconnected' (the therapist has to connect it again)
 * or 'failed' (it could not be read just now).
 */
async function calendarEvents(psychologistId, from, to) {
  let busy;
  try {
    const { data, error } = await supabaseAdmin.from('psychologists').select('google_calendar_credentials').eq('id', psychologistId).maybeSingle();
    if (error) throw error;
    if (!data?.google_calendar_credentials) return { state: 'none', events: [] };
    const result = await require('./googleCalendarService')
      .getBusyTimeSlots(data.google_calendar_credentials, istWallTime(from, '00:00'), istWallTime(to, '23:59:59'));
    if (result.failed) return { state: result.failed, events: [] };
    busy = (result.busySlots || []).filter((e) => e.status !== 'cancelled'
      && !/holiday|festival|celebration|observance/i.test(e.title || ''));
  } catch (error) {
    console.error('Google Calendar could not be read:', error.message);
    return { state: 'failed', events: [] };
  }
  return { state: 'read', events: withOwnBlocks(busy, await getRecurringBlocksForPsychologist(psychologistId)) };
}

const isBlocked = (blocks, date, hour) => isSlotBlockedByRecurring(blocks, getDayOfWeekFromDate(date), hour, date);

const ymdAt = (ms) => new Date(ms + 330 * 60000).toISOString().slice(0, 10); // India is always 5:30 ahead

/**
 * The events by the day in India they start or end on. Each is worked out once, however many days
 * and hours are asked about after that: a page of 1,000 days asks thousands of times.
 *   on(date)          the events of a day
 *   takes(date, hour) is this hour of this day taken by one of them?
 *   closes(date, hour) the same, without the copies of blocks that hide this hour themselves: when
 *                     such a block goes, its copy goes with it. One that was moved in Google counts.
 */
function eventsByDay(events) {
  const days = new Map();
  events.forEach(({ start, end, ownBlock }) => {
    const [from, to] = [new Date(start).getTime(), new Date(end).getTime()];
    new Set([from, to].filter((ms) => !Number.isNaN(ms)).map(ymdAt)).forEach((date) => {
      if (!days.has(date)) days.set(date, []);
      days.get(date).push({ from, to, ownBlock });
    });
  });
  const on = (date) => days.get(date) || [];
  const at = (date, hour) => {
    if (!days.has(date)) return [];
    const start = istWallTime(date, hour).getTime();
    return on(date).filter((e) => start < e.to && start + HOUR > e.from);
  };
  const takes = (date, hour) => at(date, hour).length > 0;
  const closes = (date, hour) => at(date, hour).some((e) => !(e.ownBlock && isBlocked(e.ownBlock, date, hour)));
  return { on, takes, closes };
}

/**
 * Change one day without writing over what someone else did to it meanwhile: the day is read,
 * `change(day)` answers what to save ({ time_slots, … }, or null for nothing), and it is saved only
 * if the day is still as it was read; if not, all of it again. `day` is null when there is none:
 * then what `change` answers becomes the new day.
 * @returns {Promise<{ before: object|null, after: object|null }>} the same row twice when nothing changed
 */
async function changeDay({ psychologistId, date, day: known }, change) {
  let day = known;
  for (let i = 0; i < 5; i += 1) {
    if (day === undefined) {
      const { data, error } = await supabaseAdmin.from('availability').select('*')
        .eq('psychologist_id', psychologistId).eq('date', date).order('created_at').order('id').limit(1); // the oldest row, when a day has two
      if (error) throw error;
      day = (data || [])[0] || null;
    }
    const values = await change(day);
    if (!values) return { before: day, after: day };
    // Later than the last change, also within one millisecond: it is what tells two changes apart
    const updated_at = new Date(Math.max(Date.now(), (Date.parse(day?.updated_at) || 0) + 1)).toISOString();
    if (day) {
      const same = supabaseAdmin.from('availability').update({ ...values, updated_at }).eq('id', day.id);
      const { data, error } = await (day.updated_at ? same.eq('updated_at', day.updated_at) : same).select('*');
      if (error) throw error;
      if (data?.length) return { before: day, after: data[0] };
    } else {
      const { data, error } = await supabaseAdmin.from('availability').insert([{ psychologist_id: psychologistId, date, ...values, updated_at }]).select('*');
      if (error && error.code !== '23505') throw error; // 23505: someone else made the day just now
      if (data?.length) return { before: null, after: data[0] };
    }
    day = undefined;
  }
  throw Object.assign(new Error('This day was changed by someone else at the same moment. Please try again.'), { status: 409, code: 'DAY_CHANGED', expose: true });
}

/**
 * A new list for a day (entries as they are to be stored), without closing hours its writer was not
 * shown: a stored hour that is missing in the list and hidden stays, and so does an entry that is no time.
 */
function keepHidden(stored, list, hidden) {
  const wanted = hoursOf(list);
  const kept = (stored || []).filter((entry) => { const hour = hourOf(entry); return hour ? !wanted.has(hour) && hidden(hour) : !list.includes(entry); });
  return kept.length ? tidy([...list, ...kept]) : list;
}

const unreadable = () => Object.assign(new Error('The Google Calendar could not be read just now, so nothing was saved. Please try again.'), { status: 503, code: 'CALENDAR_UNREADABLE', expose: true });

/**
 * (date, hour) → may an hour that is not in the day be put into it? Not while the calendar has
 * something then: it would be offered to clients until the next calendar sync. When the calendar
 * could not be read that is not known, and the question is an error. A booked hour may: the booking
 * hides it. So may one that only the copy of its block takes: the block hides it, or is going.
 *
 * When the calendar has to be connected again, the hour may: nobody can look before that. `unchecked()`
 * says afterwards whether an hour was let through like that, for `calendar_error` in the answer.
 */
async function mayComeBack(psychologistId, from, to) {
  const [{ booked }, { state, events }] = await Promise.all([bookedAndBlocked(psychologistId, { from, to }), calendarEvents(psychologistId, from, to)]);
  const calendar = eventsByDay(events);
  let unchecked = false;
  const free = (date, hour) => {
    if (booked.get(date)?.has(hour)) return true;
    if (state === 'failed') throw unreadable();
    if (state === 'disconnected') unchecked = true;
    return !calendar.closes(date, hour);
  };
  return Object.assign(free, { unchecked: () => unchecked });
}

/** What an answer says, as when a block could not be copied into the calendar, if hours opened without a look into it. */
const UNCHECKED = { calendar_synced: false, calendar_error: 'Hours were opened without a look into the Google Calendar. Please connect it again.' };

/**
 * The calendar sync takes hours out of a day (`read`: the day as it read it). An hour that only the
 * copy of its block takes stays: the block hides it, and it is there when the block goes, also when
 * that happens during the sync. A copy that lies on another hour (it was moved, or the block is being
 * saved just now) takes it out, written down as taken out by a block; if that fails the hour stays.
 */
async function takeOut(psychologistId, read, taken, events) {
  const calendar = eventsByDay(events);
  const appointments = eventsByDay(events.filter((e) => !e.ownBlock));
  const goes = (slot) => taken.has(slot) && (!hourOf(slot) || calendar.closes(read.date, hourOf(slot)));
  return changeDay({ psychologistId, date: read.date, day: read }, async (day) => {
    let out = (day?.time_slots || []).filter(goes);
    const byBlock = out.filter((slot) => hourOf(slot) && !appointments.takes(read.date, hourOf(slot)));
    if (byBlock.length && (await recordSlotChange({ psychologistId, date: read.date, before: byBlock, after: [], source: BY_BLOCK })).error) {
      out = out.filter((slot) => !byBlock.includes(slot));
    }
    return out.length ? { time_slots: day.time_slots.filter((slot) => !out.includes(slot)) } : null;
  });
}

/**
 * (date, hour) → does the page not show it? When the calendar could not be read just now that is not
 * known, and an hour that nothing else hides is an error: better not saved than closed by mistake.
 */
function hiddenBy({ booked, blocks }, { state, events }) {
  const calendar = eventsByDay(events);
  return (date, hour) => {
    if (booked.get(date)?.has(hour) || isBlocked(blocks, date, hour)) return true;
    if (state === 'failed') throw unreadable();
    return calendar.takes(date, hour);
  };
}

/** hiddenBy for staff who set whole days: one read for all of them. */
async function hiddenHours(psychologistId, dates) {
  const days = [...dates].map((d) => String(d).slice(0, 10)).sort();
  const [from, to] = [days[0], days[days.length - 1]];
  return hiddenBy(...await Promise.all([bookedAndBlocked(psychologistId, { from, to }), calendarEvents(psychologistId, from, to)]));
}

/** Answers an error of changeDay or hiddenBy (409, 503); false for any other. */
function refused(res, error) {
  if (!['DAY_CHANGED', 'CALENDAR_UNREADABLE'].includes(error.code)) return false;
  const { fail, publicMessage } = require('./envelope');
  fail(res, error.status, publicMessage(error), error.code);
  return true;
}

module.exports = { hourOf, hoursOf, tidy, bookedAndBlocked, calendarEvents, eventsByDay, isBlocked, changeDay, keepHidden, hiddenBy, hiddenHours, mayComeBack, UNCHECKED, takeOut, refused };
