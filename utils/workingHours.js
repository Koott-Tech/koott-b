/**
 * Weekly working hours per therapist, set by admin (psychologists.working_hours,
 * migration 0006). All times IST, "HH:MM"; an end of "24:00" is midnight:
 *   { days: { mon: [{ start: '08:00', end: '17:00' }], …, sun: [] } }
 * A day may hold several shifts (e.g. 09:00–13:00 and 17:00–21:00); an empty
 * list is a day off. Therapists without a schedule keep the platform default,
 * 08:00–22:00 every day.
 *
 * availability.time_slots stays what the slot engine reads: each entry is one
 * hour of working time ("8:00 AM" = 8:00–9:00) and overlapping entries merge, so
 * a shift becomes hourly labels from its start plus one that ends exactly at its
 * end (08:00–17:30 → 8:00 … 4:00 PM, 4:30 PM). Psychiatrists keep a 15-minute grid.
 */

const { supabaseAdmin } = require('../config/supabase');
const { getRecurringBlocksForPsychologist, filterSlotsByRecurringBlocks } = require('./recurringBlocksHelper');
const sessionSlots = require('./sessionSlots');
const { bookedMinutes } = require('./sessionMeetDuration');

const { recordSlotChanges, lastSlotEvents, BY_BLOCK, FROM_WEEK } = require('./slotEvents');
const { hourOf, hoursOf, mayComeBack, UNCHECKED } = require('./dayHours');
const DAY_KEYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const DEFAULT_WORKING_HOURS = {
  days: Object.fromEntries(DAY_KEYS.map((k) => [k, [{ start: '08:00', end: '22:00' }]])),
};
const HORIZON_DAYS = 21; // the 3-week window the daily job keeps filled
const ACTIVE_STATUSES = sessionSlots.ACTIVE_SESSION_STATUSES
  || ['booked', 'scheduled', 'confirmed', 'rescheduled', 'reschedule_requested'];

const toMin = (hhmm) => {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(hhmm || '').trim());
  if (!m || +m[2] > 59) return null;
  const v = +m[1] * 60 + +m[2];
  return v <= 1440 ? v : null;
};
const toHHMM = (min) => `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`;
const toLabel = (min) => {
  const h = Math.floor(min / 60);
  return `${h % 12 || 12}:${String(min % 60).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`;
};
const isPsychiatrist = (p) => String(p?.designation || '').toLowerCase().includes('psychiatrist');
const missingColumn = (error) => /working_hours/.test(error?.message || '');

/** Validate and normalise a schedule. → { value } or { error } */
function normalizeWorkingHours(input) {
  const src = input?.days;
  if (!src || typeof src !== 'object') return { error: 'Working hours need a "days" object' };
  const days = {};
  for (const key of DAY_KEYS) {
    const ranges = [];
    for (const r of Array.isArray(src[key]) ? src[key] : []) {
      const s = toMin(r?.start);
      const e = toMin(r?.end);
      if (s == null || e == null) return { error: `${key}: times must be HH:MM (end up to 24:00)` };
      if (s % 30 || e % 30) return { error: `${key}: use whole or half hours` };
      if (e - s < 60) return { error: `${key}: each shift needs at least 1 hour` };
      ranges.push({ s, e });
    }
    ranges.sort((a, b) => a.s - b.s);
    for (let i = 1; i < ranges.length; i += 1) {
      if (ranges[i].s < ranges[i - 1].e) return { error: `${key}: shifts overlap` };
    }
    days[key] = ranges.map(({ s, e }) => ({ start: toHHMM(s), end: toHHMM(e) }));
  }
  return { value: { days } };
}

const storedSchedule = (wh) => (wh ? normalizeWorkingHours(wh).value || null : null);

/** time_slots labels for a list of shifts. */
function slotsForRanges(ranges, { psychiatrist = false } = {}) {
  const out = new Set();
  for (const r of ranges || []) {
    const s = toMin(r.start);
    const e = toMin(r.end);
    if (s == null || e == null || e <= s) continue;
    if (psychiatrist) {
      for (let t = s; t + 15 <= e; t += 15) out.add(t);
      continue;
    }
    let t = s;
    for (; t + 60 <= e; t += 60) out.add(t);
    if (t < e && e - 60 >= s) out.add(e - 60); // last block ends exactly at the shift end
  }
  return [...out].sort((a, b) => a - b).map(toLabel);
}

const dayKeyOf = (dateStr) => DAY_KEYS[new Date(`${dateStr}T12:00:00Z`).getUTCDay()];

/** Working-time labels for one date: the therapist's schedule, else the platform default. */
function slotsForDate(psych, dateStr) {
  const schedule = storedSchedule(psych?.working_hours) || DEFAULT_WORKING_HOURS;
  return slotsForRanges(schedule.days[dayKeyOf(dateStr)] || [], { psychiatrist: isPsychiatrist(psych) });
}

/** psychologists rows (id, designation, working_hours) — without working_hours before migration 0006. */
async function loadPsychologistsForAvailability(id = null) {
  const run = (cols) => {
    let q = supabaseAdmin.from('psychologists').select(cols);
    if (id) q = q.eq('id', id);
    return q;
  };
  let { data, error } = await run('id, designation, working_hours, created_at');
  if (error && missingColumn(error)) ({ data, error } = await run('id, designation, created_at'));
  if (error) throw error;
  return data || [];
}

async function getWorkingHours(psychologistId) {
  let columnReady = true;
  const read = (cols) => supabaseAdmin.from('psychologists').select(cols).eq('id', psychologistId).maybeSingle();
  let { data, error } = await read('id, first_name, last_name, designation, working_hours');
  if (error && missingColumn(error)) {
    columnReady = false;
    ({ data, error } = await read('id, first_name, last_name, designation'));
  }
  if (error) throw error;
  if (!data) return { found: false };
  const custom = storedSchedule(data.working_hours);
  return {
    found: true,
    columnReady,
    isCustom: Boolean(custom),
    workingHours: custom || DEFAULT_WORKING_HOURS,
    psychiatrist: isPsychiatrist(data),
    name: `${data.first_name || ''} ${data.last_name || ''}`.trim(),
  };
}

/** Active sessions in [from, to] that no longer fit inside the working hours. Never modified. */
async function bookingsOutsideHours(psych, fromDate, toDate) {
  const { data, error } = await supabaseAdmin
    .from('sessions')
    .select('id, scheduled_date, scheduled_time, session_type, status, client_id, duration_minutes, package:packages(package_type)')
    .eq('psychologist_id', psych.id)
    .gte('scheduled_date', fromDate)
    .lte('scheduled_date', toDate)
    .in('status', ACTIVE_STATUSES);
  if (error || !data?.length) return [];

  const out = [];
  for (const s of data) {
    const start = sessionSlots.toMinutes(s.scheduled_time);
    if (start == null) continue;
    const minutes = bookedMinutes({ packageType: s.package?.package_type, sessionType: s.session_type, durationMinutes: s.duration_minutes });
    const windows = sessionSlots.workingWindows(slotsForDate(psych, s.scheduled_date));
    if (!windows.some((w) => start >= w.start && start + minutes <= w.end)) {
      out.push({
        sessionId: s.id,
        date: s.scheduled_date,
        time: String(s.scheduled_time).slice(0, 5),
        status: s.status,
        clientId: s.client_id,
      });
    }
  }

  const ids = [...new Set(out.map((c) => c.clientId).filter(Boolean))];
  if (ids.length) {
    const { data: clients } = await supabaseAdmin.from('clients').select('id, first_name, last_name').in('id', ids);
    const names = new Map((clients || []).map((c) => [c.id, `${c.first_name || ''} ${c.last_name || ''}`.trim()]));
    out.forEach((c) => { c.clientName = names.get(c.clientId) || 'Client'; });
  }
  return out.sort((a, b) => `${a.date} ${a.time}`.localeCompare(`${b.date} ${b.time}`));
}

const { todayIst: istYmd } = require('./istDate'); // IST 'YYYY-MM-DD' of an instant (story 12.3: one helper)

/**
 * Save a schedule, then rewrite today + the next 3 weeks of availability from
 * it (weekly blocks the therapist set still apply). Booked sessions are never
 * touched; any that now fall outside the hours come back as `conflicts`.
 */
async function saveWorkingHours(psychologistId, input) {
  const { value, error: invalid } = normalizeWorkingHours(input);
  if (invalid) return { success: false, status: 400, message: invalid };

  const now = Date.now();
  const dates = Array.from({ length: HORIZON_DAYS + 1 }, (_, i) => istYmd(new Date(now + i * 86400000)));
  const { data: found, error: findErr } = await supabaseAdmin.from('psychologists').select('id, designation').eq('id', psychologistId).maybeSingle();
  if (findErr) throw findErr;
  if (!found) return { success: false, status: 404, message: 'Psychologist not found' };
  const psych = { ...found, working_hours: value };

  const free = await mayComeBack(psychologistId, dates[0], dates[dates.length - 1]);
  const blocks = await getRecurringBlocksForPsychologist(psychologistId);
  const { data: rows, error: rowsErr } = await supabaseAdmin
    .from('availability')
    .select('id, date, time_slots')
    .eq('psychologist_id', psychologistId)
    .gte('date', dates[0])
    .lte('date', dates[dates.length - 1]);
  if (rowsErr) throw rowsErr;

  const idByDate = new Map((rows || []).map((r) => [r.date, r.id]));
  const slotsByDate = new Map((rows || []).map((r) => [r.date, Array.isArray(r.time_slots) ? r.time_slots : []]));
  const newDays = [];
  const stamp = new Date().toISOString();
  const fresh = [];
  let updatedDays = 0;
  // Existing days: one update per distinct (slots, open) shape, and their slot events in one
  // write (story 12.3, CH-18; was an update and an event write per day).
  const updateGroups = new Map(); // JSON shape -> { time_slots, is_available, days: [{ id, date }] }
  for (const date of dates) {
    const week = slotsForDate(psych, date);
    // A blocked hour is left out, but not taken out (and written down as closed) where the day has it:
    // it has to be there when the block goes. So a day that is only blocked is no day off either.
    // An hour that the calendar sync took out for an appointment stays out while that is there.
    const had = hoursOf(slotsByDate.get(date));
    const time_slots = week.filter((slot) => had.has(hourOf(slot))
      || (filterSlotsByRecurringBlocks([slot], date, blocks).length && free(date, hourOf(slot))));
    const is_available = week.length > 0;
    const id = idByDate.get(date);
    if (id) {
      const key = JSON.stringify([time_slots, is_available]);
      if (!updateGroups.has(key)) updateGroups.set(key, { time_slots, is_available, days: [] });
      updateGroups.get(key).days.push({ id, date });
    } else {
      fresh.push({ psychologist_id: psychologistId, date, time_slots, is_available, created_at: stamp, updated_at: stamp });
      newDays.push({ date, time_slots });
    }
  }
  // The week is saved after the days were worked out: when the calendar cannot be read, nothing is saved
  const { data: saved, error: saveErr } = await supabaseAdmin
    .from('psychologists')
    .update({ working_hours: value, updated_at: new Date().toISOString() })
    .eq('id', psychologistId)
    .select('id');
  if (saveErr) {
    if (missingColumn(saveErr)) {
      return {
        success: false,
        status: 409,
        message: 'The working_hours column is missing — run backend/supabase/migrations/0006_psychologist_working_hours.sql in the Supabase SQL editor first.',
      };
    }
    throw saveErr;
  }
  if (!saved?.length) return { success: false, status: 404, message: 'Psychologist not found' };

  const changes = [];
  for (const { time_slots, is_available, days } of updateGroups.values()) {
    const { error } = await supabaseAdmin
      .from('availability')
      .update({ time_slots, is_available, updated_at: stamp })
      .in('id', days.map((d) => d.id));
    if (error) console.error(`working hours: could not update ${days.length} day(s):`, error.message);
    else {
      updatedDays += days.length;
      // Changing working hours rewrites three weeks of days at once. Only the
      // hours that actually moved are recorded, so a day that was already
      // correct does not register as having been opened again.
      days.forEach(({ date }) => changes.push({
        psychologistId, date,
        before: slotsByDate.get(date) || [],
        after: time_slots,
        actor: 'admin',
        source: FROM_WEEK,
      }));
    }
  }
  // An hour a weekly block took out, and that is no longer in the week, does not come back with the block
  if (blocks.length) {
    const { last } = await lastSlotEvents(psychologistId, dates);
    for (const date of dates) {
      const week = hoursOf(slotsForDate(psych, date));
      const over = [...last].filter(([key, e]) => key.startsWith(`${date} `) && e.source === BY_BLOCK && e.event === 'closed' && !week.has(key.slice(11))).map(([key]) => key.slice(11));
      if (over.length) changes.push({ psychologistId, date, before: over, after: [], actor: 'admin', source: FROM_WEEK });
    }
  }
  if (changes.length) await recordSlotChanges(changes);
  let createdDays = 0;
  if (fresh.length) {
    const { error } = await supabaseAdmin.from('availability').insert(fresh);
    if (error) console.error('working hours: could not add days:', error.message);
    else {
      createdDays = fresh.length;
      await recordSlotChanges(newDays.map((day) => ({
        psychologistId,
        date: day.date,
        before: [],
        after: day.time_slots,
        actor: 'admin',
        source: FROM_WEEK,
        isNewDay: true,
      })));
    }
  }

  const conflicts = await bookingsOutsideHours(psych, dates[0], dates[dates.length - 1]);
  return {
    success: true,
    message: `Working hours saved — ${updatedDays + createdDays} upcoming days updated`,
    workingHours: value,
    updatedDays,
    createdDays,
    conflicts,
    ...(free.unchecked() && UNCHECKED),
  };
}

module.exports = {
  DAY_KEYS,
  DEFAULT_WORKING_HOURS,
  normalizeWorkingHours,
  slotsForRanges,
  slotsForDate,
  loadPsychologistsForAvailability,
  getWorkingHours,
  saveWorkingHours,
};
