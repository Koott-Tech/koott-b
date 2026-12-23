/**
 * Bookable session slots — the one place the session-length rules live.
 *
 *   individual session   50 min
 *   couple session       80 min (1 h 20 min)
 *   psychiatry consult   15 min or 30 min (psychiatrists only; no couple)
 *   child specialist     60, 90 or 120 min, by its cs_* package type
 *   break                10 min after every session
 *
 * `availability.time_slots` holds a therapist's WORKING HOURS as hour blocks
 * ("8:00 AM" = 8:00–9:00 is working time). Contiguous blocks merge into a
 * working window, and sessions are cut from each window at read time:
 *
 *   window 8:00–17:00   individual  8:00, 9:00, 10:00 … 16:00   (60-min step)
 *                       couple      8:00, 9:30, 11:00 … 15:30   (90-min step)
 *
 * A session must finish inside its window. A start is dropped when it would
 * overlap, or leave less than the 10-min break around, any booked session,
 * assessment or live checkout hold — each measured with its own length, so a
 * couple booking at 9:30 correctly blocks the individual 10:00 and 11:00 starts.
 *
 * Used by: the booking flow and profile widget (public slots endpoint), client
 * reschedule, reserve-slot / create-order, and every admin booking and
 * reschedule path (overlap check via findOverlaps).
 *
 * Every date and time here is IST (Asia/Kolkata), as stored in the database.
 * `startsAt` is the absolute instant, for converting to the visitor's zone.
 */

const { supabaseAdmin } = require('../config/supabase');
const { addDaysYmd } = require('./istDate');
const {
  getRecurringBlocksForPsychologist,
  getRecurringBlocksForPsychologists,
  filterSlotsByRecurringBlocks,
  normalizeSlotTime,
} = require('./recurringBlocksHelper');

const { getMeetEventDurationMinutes, bookedMinutes } = require('./sessionMeetDuration');

const BREAK_MINUTES = 10;
const DAY_MINUTES = 1440;
const WORK_BLOCK_MINUTES = 60;          // one stored time_slots entry
const IST_OFFSET_MINUTES = 330;

// Every status that still occupies the therapist's time.
const ACTIVE_SESSION_STATUSES = [
  'booked', 'rescheduled', 'reschedule_requested', 'confirmed', 'scheduled', 'upcoming', 'pending',
];
const ACTIVE_ASSESSMENT_STATUSES = ['booked', 'reserved', 'rescheduled', 'reschedule_requested']; // as in 0063, claim_therapist_time
const ACTIVE_LOCK_STATUSES = ['SLOT_HELD', 'PAYMENT_PENDING', 'PAYMENT_SUCCESS'];

const isCoupleType = (packageType) => String(packageType || '').toLowerCase().startsWith('couple');

/**
 * Psychiatrist package types: 'psychiatry_15' (one 15-min consult), 'psychiatry_30'
 * (one 30-min consult), 'psychiatry_15_package_N' (N × 15-min consults).
 * -> 'psychiatry_15' | 'psychiatry_30' | null
 */
const psychiatryKind = (packageType) => {
  const m = /^psychiatry_(15|30)(?:_package_\d+)?$/.exec(String(packageType || '').toLowerCase());
  return m ? `psychiatry_${m[1]}` : null;
};
const isPsychiatryType = (packageType) => Boolean(psychiatryKind(packageType));

const CHILD_TYPE = /^cs_(init|fu_[^_]+)_(parent|child|family)$/;

/**
 * 'couple_package_6' -> 'couple'; 'psychiatry_15_package_3' -> 'psychiatry_15'; a child
 * specialist's type ('cs_init_family', 'cs_fu_basic_parent') -> itself; else 'individual'
 */
const sessionKind = (packageType) => {
  const type = String(packageType || '').trim().toLowerCase();
  return psychiatryKind(type) || (CHILD_TYPE.test(type) ? type : null) || (isCoupleType(type) ? 'couple' : 'individual');
};

const sessionMinutes = (kind) => getMeetEventDurationMinutes(kind);

/** Therapy and psychiatry: offered and booked on the grid cut from the working hours. */
const isStandardTherapyType = (packageType) => !packageType
  || /^(individual|couple)(_package_\d+)?$/.test(packageType)
  || /^package_\d+$/.test(packageType)
  || isPsychiatryType(packageType);

/** "9:00 AM" | "09:00" | "09:00:00" -> minutes after midnight (null if unreadable) */
function toMinutes(value) {
  const hhmm = normalizeSlotTime(value);
  if (!hhmm) return null;
  const [h, m] = hhmm.split(':').map(Number);
  return Number.isFinite(h) && Number.isFinite(m) ? h * 60 + m : null;
}

const pad = (n) => String(n).padStart(2, '0');

/** 570 -> "09:30:00" — the format the time columns store */
const toTimeString = (min) => `${pad(Math.floor(min / 60))}:${pad(min % 60)}:00`;

/** 570 -> "9:30 AM" */
function toLabel(min) {
  const h = Math.floor(min / 60);
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${h12}:${pad(min % 60)} ${h < 12 ? 'AM' : 'PM'}`;
}

/** IST wall-clock date + minutes -> ISO instant */
function istInstant(date, min) {
  const [y, m, d] = date.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d, 0, min) - IST_OFFSET_MINUTES * 60000).toISOString();
}

/** The least notice a session can be booked with: every therapist's next slot is at
    least this far ahead (user, 19 Dec: "a minimum wait of 15 mins"). */
const MIN_LEAD_MINUTES = 15;

/** The earliest bookable moment, now plus MIN_LEAD_MINUTES, as an IST date and the
    minutes elapsed in it (past midnight it is tomorrow's date). */
function nowInIst() {
  const ist = new Date(Date.now() + (IST_OFFSET_MINUTES + MIN_LEAD_MINUTES) * 60000);
  return { date: ist.toISOString().slice(0, 10), minutes: ist.getUTCHours() * 60 + ist.getUTCMinutes() };
}

/**
 * Stored blocks -> merged working windows [{start, end}] in minutes. Therapists'
 * hours are hour blocks; psychiatrists' are stored on a 15-minute grid
 * ("6:00 PM", "6:15 PM" … "11:45 PM"), so a day with 15-minute steps is read as
 * 15-minute blocks — otherwise the last one would add 45 minutes of phantom time.
 */
function workingWindows(timeSlots) {
  const starts = [...new Set((timeSlots || []).map(toMinutes).filter((n) => n != null))]
    .sort((a, b) => a - b);
  const block = starts.some((s, i) => i > 0 && s - starts[i - 1] === 15) ? 15 : WORK_BLOCK_MINUTES;
  const windows = [];
  starts.forEach((start) => {
    const end = start + block;
    const last = windows[windows.length - 1];
    if (last && start <= last.end) last.end = Math.max(last.end, end);
    else windows.push({ start, end });
  });
  return windows;
}

/** Session starts inside each window: session, break, session, … */
function cutSessions(windows, duration) {
  const starts = [];
  windows.forEach((w) => {
    for (let s = w.start; s + duration <= w.end; s += duration + BREAK_MINUTES) starts.push(s);
  });
  return starts;
}

/** Would a session at `start` overlap, or crowd the break of, anything in `busy`? */
const clashes = (start, duration, busy) => busy.some(
  (b) => start < b.start + b.minutes + BREAK_MINUTES && b.start < start + duration + BREAK_MINUTES,
);

const SESSION_COLUMNS = 'id, scheduled_date, scheduled_time, package_id, session_type, duration_minutes';
const LOCK_COLUMNS = 'id, scheduled_date, scheduled_time, order_id, client_id, status, session_minutes';

async function packageTypesById(ids) {
  if (!ids.length) return new Map();
  const { data, error } = await supabaseAdmin.from('packages').select('id, package_type').in('id', ids);
  if (error) throw error;
  return new Map((data || []).map((p) => [p.id, p.package_type]));
}

const hhmm = (time) => { const m = toMinutes(time); return m == null ? '' : `${pad(Math.floor(m / 60))}:${pad(m % 60)}`; };
const byDate = (entries) => {
  const busy = {};
  entries.forEach((e) => { (busy[e.date] = busy[e.date] || []).push(e); });
  return busy;
};

/** What is there on `date`, with the days beside it: a 23:50 session runs past midnight. */
const around = (busy, date) => [[-1, -DAY_MINUTES], [0, 0], [1, DAY_MINUTES]]
  .flatMap(([days, shift]) => (busy[addDaysYmd(date, days)] || []).map((b) => (shift ? { ...b, start: b.start + shift } : b)));

/**
 * Everything already occupying the therapist from startDate to endDate, as a list of
 * { date, start, minutes, source, id, key, clientId, status }. `key` is how the database names
 * the same row (0063, claim_therapist_time). Throws when any of it cannot be read: offering or
 * booking a time without knowing what is there invites double-booking.
 */
async function readBusy(psychologistId, startDate, endDate) {
  const [sessionsRes, assessmentsRes, locksRes] = await Promise.all([
    supabaseAdmin
      .from('sessions')
      .select(SESSION_COLUMNS)
      .eq('psychologist_id', psychologistId)
      .gte('scheduled_date', startDate)
      .lte('scheduled_date', endDate)
      .in('status', ACTIVE_SESSION_STATUSES),
    supabaseAdmin
      .from('assessment_sessions')
      .select('id, scheduled_date, scheduled_time')
      .eq('psychologist_id', psychologistId)
      .gte('scheduled_date', startDate)
      .lte('scheduled_date', endDate)
      .in('status', ACTIVE_ASSESSMENT_STATUSES),
    supabaseAdmin
      .from('slot_locks')
      .select(LOCK_COLUMNS)
      .eq('psychologist_id', psychologistId)
      .gte('scheduled_date', startDate)
      .lte('scheduled_date', endDate)
      .in('status', ACTIVE_LOCK_STATUSES)
      .gt('slot_expires_at', new Date().toISOString()),
  ]);
  const failed = sessionsRes.error || assessmentsRes.error || locksRes.error;
  if (failed) throw failed;
  const sessions = sessionsRes.data || [];
  const locks = locksRes.data || [];

  // A hold made before 0063 only knows its order; the order's payment row knows the package.
  const orderIds = locks.filter((l) => !l.session_minutes).map((l) => l.order_id).filter(Boolean);
  let packageByOrder = new Map();
  if (orderIds.length) {
    const { data, error } = await supabaseAdmin
      .from('payments')
      .select('razorpay_order_id, package_id')
      .in('razorpay_order_id', orderIds);
    if (error) throw error;
    packageByOrder = new Map((data || []).map((p) => [p.razorpay_order_id, p.package_id]));
  }

  const types = await packageTypesById([
    ...new Set([...sessions.map((s) => s.package_id), ...packageByOrder.values()].filter(Boolean)),
  ]);

  return buildBusy(sessions, assessmentsRes.data || [], locks, packageByOrder, types);
}

/**
 * readBusy by IST date, for free times:
 *   ignoreClientId    skip that client's own checkout holds, so retrying a
 *                     payment does not collide with the first attempt's hold
 *   excludeSessionId  skip the session being moved (reschedule)
 */
async function loadBusy(psychologistId, startDate, endDate, { ignoreClientId, excludeSessionId } = {}) {
  const entries = await readBusy(psychologistId, addDaysYmd(startDate, -1), addDaysYmd(endDate, 1));
  return byDate(entries.filter((e) => !(ignoreClientId && e.source === 'checkout_hold' && e.clientId === ignoreClientId)
    && !(excludeSessionId && e.id === excludeSessionId)));
}

/** The busy list from rows already read (shared by readBusy and getBookableSlotsMany). */
function buildBusy(sessions, assessments, locks, packageByOrder, types) {
  const entries = [];
  const add = (row, minutes, source, key, more = {}) => {
    const start = toMinutes(row.scheduled_time);
    if (!row.scheduled_date || start == null) return;
    entries.push({
      date: row.scheduled_date, start, minutes, source, id: row.id, ...more,
      key: [key, row.id, row.scheduled_date, hhmm(row.scheduled_time)].concat(key === 's' ? [row.package_id || '', row.session_type || '', row.duration_minutes ?? ''] : []).join('|'),
    });
  };
  sessions.forEach((s) => add(s, bookedMinutes({ packageType: types.get(s.package_id), sessionType: s.session_type, durationMinutes: s.duration_minutes }), 'session', 's'));
  (assessments || []).forEach((a) => add(a, getMeetEventDurationMinutes(), 'assessment', 'a'));
  locks.forEach((l) => add(l, l.session_minutes || getMeetEventDurationMinutes(types.get(packageByOrder.get(l.order_id))), 'checkout_hold', 'l',
    { clientId: l.client_id, status: l.status }));
  return entries;
}

/**
 * Free session starts for one therapist between two IST dates (inclusive).
 * `options` = { ignoreClientId, excludeSessionId } (see loadBusy).
 * @returns {Promise<Array<{date, slots: Array<{time, displayTime, startsAt}>}>>}
 *          only the days with at least one free start
 */
async function getBookableSlots(psychologistId, startDate, endDate, kind = 'individual', options = {}) {
  const duration = sessionMinutes(kind);

  const [availabilityRes, recurringBlocks, busy] = await Promise.all([
    supabaseAdmin
      .from('availability')
      .select('date, time_slots, is_available')
      .eq('psychologist_id', psychologistId)
      .gte('date', startDate)
      .lte('date', endDate)
      .order('date', { ascending: true }),
    getRecurringBlocksForPsychologist(psychologistId),
    loadBusy(psychologistId, startDate, endDate, options),
  ]);
  if (availabilityRes.error) throw availabilityRes.error;
  return daysFromRows(availabilityRes.data || [], recurringBlocks, busy, duration, nowInIst());
}

/** Free starts per day from rows already read (shared by getBookableSlots and getBookableSlotsMany). */
function daysFromRows(availabilityRows, recurringBlocks, busy, duration, now) {
  const days = [];
  availabilityRows.forEach((row) => {
    if (!row.is_available || row.date < now.date) return;
    const hours = filterSlotsByRecurringBlocks(row.time_slots || [], row.date, recurringBlocks);
    const starts = cutSessions(workingWindows(hours), duration)
      .filter((s) => row.date > now.date || s >= now.minutes)
      .filter((s) => !clashes(s, duration, around(busy, row.date)));
    if (!starts.length) return;
    days.push({
      date: row.date,
      slots: starts.map((s) => ({ time: toTimeString(s), displayTime: toLabel(s), startsAt: istInstant(row.date, s) })),
    });
  });
  return days;
}

/** Every row of a query, 1000 at a time (PostgREST caps a response at 1000 rows). */
async function readAllRows(build) {
  const rows = [];
  for (let from = 0; ; from += 1000) {
    const res = await build().range(from, from + 999);
    if (res.error) return { data: rows, error: res.error };
    rows.push(...(res.data || []));
    if (!res.data || res.data.length < 1000) return { data: rows, error: null };
  }
}

const groupBy = (rows, key) => {
  const out = new Map();
  (rows || []).forEach((r) => { const k = r[key]; if (!out.has(k)) out.set(k, []); out.get(k).push(r); });
  return out;
};

/**
 * getBookableSlots for many therapists at once: each table is read once for all of them
 * (instead of six queries per therapist) and every therapist's own rows go through the same
 * calculation. Returns Map(id → days, or an Error when that therapist's slots can't be
 * worked out, as getBookableSlots would have thrown).
 * `kindById`: Map(id → 'individual' | 'psychiatry_15' | …).
 */
async function getBookableSlotsMany(psychologistIds, startDate, endDate, kindById) {
  const ids = [...new Set(psychologistIds)];
  const result = new Map();
  if (!ids.length) return result;
  const nowIso = new Date().toISOString();
  const [dayBefore, dayAfter] = [addDaysYmd(startDate, -1), addDaysYmd(endDate, 1)];
  const [availabilityRes, blocksById, sessionsRes, assessmentsRes, locksRes] = await Promise.all([
    readAllRows(() => supabaseAdmin
      .from('availability')
      .select('psychologist_id, date, time_slots, is_available')
      .in('psychologist_id', ids)
      .gte('date', startDate)
      .lte('date', endDate)
      .order('date', { ascending: true })
      .order('id', { ascending: true })),
    getRecurringBlocksForPsychologists(ids),
    readAllRows(() => supabaseAdmin
      .from('sessions')
      .select(`psychologist_id, ${SESSION_COLUMNS}`)
      .in('psychologist_id', ids)
      .gte('scheduled_date', dayBefore)
      .lte('scheduled_date', dayAfter)
      .in('status', ACTIVE_SESSION_STATUSES)
      .order('id', { ascending: true })),
    readAllRows(() => supabaseAdmin
      .from('assessment_sessions')
      .select('id, psychologist_id, scheduled_date, scheduled_time')
      .in('psychologist_id', ids)
      .gte('scheduled_date', dayBefore)
      .lte('scheduled_date', dayAfter)
      .in('status', ACTIVE_ASSESSMENT_STATUSES)
      .order('id', { ascending: true })),
    readAllRows(() => supabaseAdmin
      .from('slot_locks')
      .select(`psychologist_id, ${LOCK_COLUMNS}`)
      .in('psychologist_id', ids)
      .gte('scheduled_date', dayBefore)
      .lte('scheduled_date', dayAfter)
      .in('status', ACTIVE_LOCK_STATUSES)
      .gt('slot_expires_at', nowIso)
      .order('id', { ascending: true })),
  ]);
  if (assessmentsRes.error) console.error('sessionSlots: assessment sessions unavailable:', assessmentsRes.error.message);
  if (locksRes.error) console.error('sessionSlots: slot locks unavailable:', locksRes.error.message);

  const locks = locksRes.error ? [] : locksRes.data;
  const sessions = sessionsRes.error ? [] : sessionsRes.data;
  const orderIds = [...new Set(locks.map((l) => l.order_id).filter(Boolean))];
  const paymentRows = [];
  for (let i = 0; i < orderIds.length; i += 100) {
    const { data } = await supabaseAdmin
      .from('payments')
      .select('razorpay_order_id, package_id')
      .in('razorpay_order_id', orderIds.slice(i, i + 100));
    paymentRows.push(...(data || []));
  }
  const allPackageByOrder = new Map(paymentRows.map((p) => [p.razorpay_order_id, p.package_id]));
  const pkgIds = [...new Set([...sessions.map((s) => s.package_id), ...allPackageByOrder.values()].filter(Boolean))];
  const allTypes = new Map();
  for (let i = 0; i < pkgIds.length; i += 100) {
    (await packageTypesById(pkgIds.slice(i, i + 100))).forEach((v, k) => allTypes.set(k, v));
  }

  const availabilityBy = groupBy(availabilityRes.data, 'psychologist_id');
  const sessionsBy = groupBy(sessions, 'psychologist_id');
  const assessmentsBy = groupBy(assessmentsRes.error ? [] : assessmentsRes.data, 'psychologist_id');
  const locksBy = groupBy(locks, 'psychologist_id');
  const now = nowInIst();
  ids.forEach((id) => {
    if (sessionsRes.error) { result.set(id, sessionsRes.error); return; }
    if (availabilityRes.error) { result.set(id, availabilityRes.error); return; }
    const mySessions = sessionsBy.get(id) || [];
    const myLocks = locksBy.get(id) || [];
    const packageByOrder = new Map();
    myLocks.forEach((l) => { if (l.order_id && allPackageByOrder.has(l.order_id)) packageByOrder.set(l.order_id, allPackageByOrder.get(l.order_id)); });
    const busy = byDate(buildBusy(mySessions, assessmentsBy.get(id) || [], myLocks, packageByOrder, allTypes));
    const duration = sessionMinutes(kindById.get(id) || 'individual');
    result.set(id, daysFromRows(availabilityBy.get(id) || [], blocksById.get(id) || [], busy, duration, now));
  });
  return result;
}

/**
 * Client-side guard (reserve-slot, create-order, client reschedule): is this
 * exact start still one of the bookable starts for this package's length?
 *
 * Therapy and psychiatry start on their own grid. A child specialist's session may start at any
 * time that fits the working hours whole: the site still offers those on the 50-minute grid.
 * So may one whose length staff typed (`durationMinutes`), and a change of therapist (`anyStart`),
 * for which the site offers 50-minute starts whatever was booked.
 */
async function checkSlotBookable({ psychologistId, date, time, packageType, durationMinutes, anyStart = false, ignoreClientId, excludeSessionId }) {
  const target = toMinutes(time);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date || '')) || target == null) {
    return { ok: false, message: 'Please pick a valid date and time.' };
  }

  const kind = sessionKind(packageType);
  const options = { ignoreClientId, excludeSessionId };
  const free = isStandardTherapyType(packageType) && !durationMinutes && !anyStart
    ? (await getBookableSlots(psychologistId, date, date, kind, options)).some((d) => d.slots.some((s) => toMinutes(s.time) === target))
    : await fitsWorkingHours(psychologistId, date, target, bookedMinutes({ packageType: kind, durationMinutes }), options);
  if (free) return { ok: true };
  return { ok: false, code: 'SLOT_TAKEN', message: 'That time is no longer available for this session. Please pick another slot.' };
}

async function fitsWorkingHours(psychologistId, date, start, minutes, options) {
  const [{ data, error }, recurringBlocks, busy] = await Promise.all([
    supabaseAdmin.from('availability').select('date, time_slots, is_available').eq('psychologist_id', psychologistId).eq('date', date),
    getRecurringBlocksForPsychologist(psychologistId),
    loadBusy(psychologistId, date, date, options),
  ]);
  if (error) throw error;
  const now = nowInIst();
  if (date < now.date || (date === now.date && start < now.minutes) || clashes(start, minutes, around(busy, date))) return false;
  return (data || []).some((row) => row.is_available
    && workingWindows(filterSlotsByRecurringBlocks(row.time_slots || [], date, recurringBlocks))
      .some((w) => start >= w.start && start + minutes <= w.end));
}

/** The entries of a busy list that a `minutes`-long session at date/time would overlap (break included). */
function overlapsIn(entries, { date, time, minutes }) {
  const start = toMinutes(time);
  const near = around(byDate(entries), date).filter((b) => clashes(start, minutes, [b]));
  return entries.filter((e) => near.some((b) => b.source === e.source && b.id === e.id));
}

/**
 * Admin guard: what would a `minutes`-long session at date/time overlap
 * (break included)? Admins may book outside the working-hours grid, but never
 * on top of another session, assessment or live checkout hold.
 * @returns {Promise<Array<{start, minutes, source, id}>>} empty when clear
 */
async function findOverlaps({ psychologistId, date, time, minutes, excludeSessionId }) {
  if (!psychologistId || !/^\d{4}-\d{2}-\d{2}$/.test(String(date || '')) || toMinutes(time) == null) return [];
  const length = Number(minutes) > 0 ? Number(minutes) : getMeetEventDurationMinutes();
  const busy = await loadBusy(psychologistId, date, date, { excludeSessionId });
  return overlapsIn(Object.values(busy).flat(), { date, time, minutes: length });
}

/** "HH:MM" of a busy entry, for error messages. */
const busyLabel = (b) => toLabel(b.start);

module.exports = {
  MIN_LEAD_MINUTES,
  BREAK_MINUTES,
  ACTIVE_SESSION_STATUSES,
  ACTIVE_LOCK_STATUSES,
  isPsychiatryType,
  sessionKind,
  sessionMinutes,
  isStandardTherapyType,
  toMinutes,
  toLabel,
  toTimeString,
  workingWindows,
  cutSessions,
  getBookableSlots,
  getBookableSlotsMany,
  checkSlotBookable,
  findOverlaps,
  readBusy,
  overlapsIn,
  hhmm,
  busyLabel,
};
