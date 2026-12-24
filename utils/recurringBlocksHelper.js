/**
 * The blocks a therapist puts on their own time, and how availability honours
 * them. Two shapes, both handled here so every caller gets both:
 *
 *   weekly  - "every Sunday", repeating for six months (day_of_week set)
 *   by date - "the 3rd of November", one date only (date set)
 *
 * getRecurringBlocksForPsychologist returns them together, and a slot is
 * unavailable if either kind covers it. Callers that already pass a date get
 * date blocks for free; the two that work from a weekday pass the date too.
 */

const { supabaseAdmin } = require('../config/supabase');
const { fetchAll, fetchAllByIds } = require('./fetchAll');

const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

/**
 * Get day of week from date string (YYYY-MM-DD). 0 = Sunday, 6 = Saturday (JavaScript convention).
 */
function getDayOfWeekFromDate(dateStr) {
  if (!dateStr) return null;
  const d = new Date(dateStr + 'T12:00:00');
  if (Number.isNaN(d.getTime())) return null;
  return d.getDay();
}

/**
 * Normalize time slot to 24h HH:MM for comparison.
 * Handles: "08:00", "8:00", "8:00 AM", "1:00 PM", "13:00", "21:00" etc.
 * Default availability stores 12h ("8:00 AM", "9:00 PM"); recurring blocks store 24h ("08:00", "21:00").
 */
function normalizeSlotTime(slot) {
  if (!slot) return null;
  const s = String(slot).trim();
  const match = s.match(/(\d{1,2}):(\d{2})(?::\d{2})?\s*(AM|PM)?/i);
  if (!match) return null;
  let h = parseInt(match[1], 10);
  const m = match[2];
  const period = (match[3] || '').toUpperCase();

  if (period === 'PM' && h !== 12) h += 12;
  else if (period === 'AM' && h === 12) h = 0;
  else if (!period && h >= 0 && h <= 23) { /* already 24h */ }
  else if (!period && h >= 1 && h <= 12) { /* assume 24h if no AM/PM, leave as-is */ }

  const hStr = String(h).padStart(2, '0');
  return `${hStr}:${m}`;
}

/**
 * Normalize an array of time_slots for storage (24h, two-digit hours).
 * Use when saving recurring blocks so only intended slots are blocked (e.g. 08:00-16:00, not 20:00).
 */
function normalizeTimeSlotsForStorage(slots) {
  if (!Array.isArray(slots) || slots.length === 0) return null;
  const out = slots.map(normalizeSlotTime).filter(Boolean);
  return out.length ? out : null;
}

/** Does this one block cover this slot? */
function blockCoversSlot(block, timeSlot) {
  if (!block) return false;
  if (block.block_entire_day) return true;
  const normalized = normalizeSlotTime(timeSlot);
  if (!normalized) return false;
  return (block.time_slots || []).some(s => normalizeSlotTime(s) === normalized);
}

/**
 * Is this slot blocked, by either kind of block?
 * @param {Array} blocks - From getRecurringBlocksForPsychologist
 * @param {number} dayOfWeek - 0-6 (Sunday-Saturday)
 * @param {string} timeSlot - e.g. "09:00" or "9:00 AM"
 * @param {string} [dateStr] - YYYY-MM-DD; without it only weekly blocks apply
 * @returns {boolean}
 */
function isSlotBlockedByRecurring(blocks, dayOfWeek, timeSlot, dateStr = null) {
  if (!blocks || blocks.length === 0) return false;

  // A date block is the more specific statement, so it is checked first.
  if (dateStr) {
    const onDate = blocks.find(b => b.date && String(b.date).slice(0, 10) === dateStr);
    if (blockCoversSlot(onDate, timeSlot)) return true;
  }
  const weekly = blocks.find(b => !b.date && b.day_of_week === dayOfWeek);
  return blockCoversSlot(weekly, timeSlot);
}

/** A table or column that the migration has not created yet. */
const notMigrated = (error) => error?.code === '42P01'
  || error?.code === 'PGRST205'
  || error?.code === '42703'
  || /does not exist/i.test(error?.message || '');

/** A failed read is an error: with no blocks, a blocked hour would show as free (story 5.6). */
async function readBlocks(table, psychologistId) {
  try {
    return await fetchAll(() => supabaseAdmin
      .from(table)
      .select('*')
      .eq('psychologist_id', psychologistId)
      .order('id'));
  } catch (error) {
    if (notMigrated(error)) return [];
    throw error;
  }
}

/**
 * Every block for a psychologist: weekly ones and dated ones together.
 *
 * The name is kept because seven call sites read availability through it; what
 * changed is that the list now carries date blocks as well, each with a `date`
 * where a weekly block has a `day_of_week`.
 * @param {string} psychologistId
 * @returns {Promise<Array>}
 */
async function getRecurringBlocksForPsychologist(psychologistId) {
  const [weekly, dated] = await Promise.all([
    readBlocks('psychologist_recurring_blocks', psychologistId),
    readBlocks('psychologist_date_blocks', psychologistId),
  ]);
  return [...weekly, ...dated];
}

/**
 * The same lists for many psychologists at once (each table read once, 1000 rows a page):
 * Map(psychologistId → [...weekly, ...dated]), as getRecurringBlocksForPsychologist gives
 * for each one. A failed read is an error, as it is there.
 */
async function getRecurringBlocksForPsychologists(psychologistIds) {
  const ids = [...new Set(psychologistIds)];
  const readMany = async (table) => {
    try {
      return await fetchAllByIds(ids, (part) => supabaseAdmin
        .from(table)
        .select('*')
        .in('psychologist_id', part)
        .order('id'));
    } catch (error) {
      if (notMigrated(error)) return [];
      throw error;
    }
  };
  const [weekly, dated] = ids.length ? await Promise.all([
    readMany('psychologist_recurring_blocks'),
    readMany('psychologist_date_blocks'),
  ]) : [[], []];
  const out = new Map(ids.map((id) => [id, []]));
  weekly.forEach((b) => out.get(b.psychologist_id)?.push(b));
  dated.forEach((b) => out.get(b.psychologist_id)?.push(b));
  return out;
}

/**
 * Filter availability time_slots for a single day by recurring blocks.
 * @param {Array<string>} timeSlots - e.g. ["09:00", "10:00", ...]
 * @param {string} dateStr - YYYY-MM-DD
 * @param {Array} recurringBlocks - From getRecurringBlocksForPsychologist
 * @returns {Array<string>} Filtered slots (excluding blocked)
 */
function filterSlotsByRecurringBlocks(timeSlots, dateStr, recurringBlocks) {
  if (!timeSlots || timeSlots.length === 0) return [];
  if (!recurringBlocks || recurringBlocks.length === 0) return timeSlots;

  const dayOfWeek = getDayOfWeekFromDate(dateStr);
  if (dayOfWeek == null) return timeSlots;

  return timeSlots.filter(slot => !isSlotBlockedByRecurring(recurringBlocks, dayOfWeek, slot, dateStr));
}

/**
 * What koott-b and the live site before it (also under its first name) write into the event of a
 * weekly or date block. "Time blocked by psychologist - …", from the time before there were blocks,
 * is not one of them: no block belongs to it that could go, so it counts as an appointment.
 */
const BLOCK_TEXT = /^(Blocked|Recurring block) by psychologist( \(e\.g\. leave\))? - [^]*Synced from (Koott|Little Care)\.$/;

/**
 * Calendar events (googleCalendarService.getBusyTimeSlots) with `ownBlock`: the block it is the copy of,
 * as a list ([] when it is known only by its text and there is no block), or null for an appointment.
 * Known by the event id stored with the block ("<id>_…" is one of its repeats), whatever the therapist
 * wrote into it since. By the text only when no block has its id: the block is being saved just now,
 * or its id was never stored. Then it may be of any block. A whole day that Koott blocked is that day in India.
 */
function withOwnBlocks(events, blocks) {
  const ids = blocks.flatMap((block) => String(block.google_calendar_event_id || '').split(',').map((id) => ({ id: id.trim(), block }))).filter(({ id }) => id);
  const known = (eventId) => ids.find(({ id }) => eventId === id || String(eventId).startsWith(`${id}_`))?.block;
  return events.map((e) => {
    const block = known(e.eventId);
    const ownBlock = block ? [block] : (BLOCK_TEXT.test(String(e.description || '').trim()) ? blocks : null);
    // A copy the therapist marked free is still the whole day in India
    const shift = ownBlock && e.onlyEnds && e.allDay ? 330 * 60000 : 0;
    return { ...e, ownBlock, ...(shift && { start: new Date(e.start - shift), end: new Date(e.end - shift) }) };
  });
}

/**
 * Get day name for display (0 -> "Sunday", etc.).
 */
function getDayName(dayOfWeek) {
  return DAYS[dayOfWeek] ?? '';
}

module.exports = {
  getDayOfWeekFromDate,
  normalizeSlotTime,
  normalizeTimeSlotsForStorage,
  isSlotBlockedByRecurring,
  getRecurringBlocksForPsychologist,
  getRecurringBlocksForPsychologists,
  filterSlotsByRecurringBlocks,
  withOwnBlocks,
  getDayName,
  DAYS
};
