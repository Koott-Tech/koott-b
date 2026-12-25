const { supabaseAdmin } = require('../config/supabase');
const { getRecurringBlocksForPsychologist, getRecurringBlocksForPsychologists, filterSlotsByRecurringBlocks, getDayOfWeekFromDate } = require('./recurringBlocksHelper');
const { recordSlotChange, lastSlotEvents, therapistsWhoHadDay, BY_BLOCK } = require('./slotEvents');
const { fetchAll } = require('./fetchAll');
const { hourOf, hoursOf, tidy, isBlocked, changeDay, mayComeBack } = require('./dayHours');
// Each therapist's own weekly hours (set by admin) when they have them; the
// 8 AM–10 PM default below otherwise.
const { slotsForDate, loadPsychologistsForAvailability } = require('./workingHours');
// Every "today" here is India's calendar day, whatever zone the server runs in (story 12.3).
const { todayIst, addDaysYmd, istParts } = require('./istDate');

/**
 * Generate default working hours: continuous 1-hour blocks from 8:00 AM to 10:00 PM IST.
 * Each entry is an hour of WORKING TIME ("8:00 AM" = 8:00–9:00), not a session.
 * Sessions are cut from these hours when slots are read (utils/sessionSlots.js):
 * individual 50 min and couple 1 h 20 min, each followed by a 10-min break —
 * so 8 AM–10 PM gives individual starts 8:00, 9:00 … 21:00 and couple starts
 * 8:00, 9:30, 11:00 … 20:00.
 * Returns array of time strings in 12-hour format (e.g. "8:00 AM", "1:00 PM").
 *
 * Daily availability (addNextDayAvailability) uses these slots for regular psychologists.
 * Exact list added per day:
 * 8:00 AM, 9:00 AM, 10:00 AM, 11:00 AM, 12:00 PM, 1:00 PM, 2:00 PM, 3:00 PM,
 * 4:00 PM, 5:00 PM, 6:00 PM, 7:00 PM, 8:00 PM, 9:00 PM (14 slots; last ends at 10:00 PM).
 */
const generateDefaultTimeSlots = () => {
  const slots = [];

  // Generate 1-hour slots from 08:00 to 22:00 (end exclusive)
  // i.e. last slot starts at 21:00 and ends at 22:00 (10 PM)
  for (let hour = 8; hour < 22; hour++) {
    const period = hour < 12 ? 'AM' : 'PM';
    let displayHour = hour % 12;
    if (displayHour === 0) displayHour = 12; // 0 -> 12 AM/PM

    const label = `${displayHour}:00 ${period}`;
    slots.push(label);
  }

  return slots;
};

/**
 * Generate psychiatrist time slots: 15-minute grid from 8:00 AM to 10:00 PM IST.
 * This gives finer-grained availability for psychiatrists only.
 */
const generatePsychiatristTimeSlots = () => {
  const slots = [];

  // Start at 08:00 (480 minutes) and go up to but not including 22:00 (1320 minutes)
  for (let minutes = 8 * 60; minutes < 22 * 60; minutes += 15) {
    const hours24 = Math.floor(minutes / 60);
    const mins = minutes % 60;

    const period = hours24 < 12 ? 'AM' : 'PM';
    let displayHour = hours24 % 12;
    if (displayHour === 0) displayHour = 12;

    const label = `${displayHour}:${String(mins).padStart(2, '0')} ${period}`;
    slots.push(label);
  }

  return slots;
};

/**
 * Helper to choose the right default slots for a psychologist
 * - Psychiatrists: 15-minute grid
 * - Everyone else: 1-hour grid
 */
const getDefaultSlotsForPsychologist = (psychologist) => {
  const designation = (psychologist?.designation || '').toLowerCase();
  if (designation.includes('psychiatrist')) {
    return generatePsychiatristTimeSlots();
  }
  return generateDefaultTimeSlots();
};

/**
 * Generate availability records for a date range
 * @param {string} psychologistId - The psychologist ID
 * @param {Date} startDate - Start date (inclusive)
 * @param {Date} endDate - End date (inclusive)
 * @returns {Array} Array of availability records
 */
const generateAvailabilityRecords = (psychologistId, startDate, endDate, timeSlotsOverride = null) => {
  const records = [];
  const timeSlots = timeSlotsOverride || generateDefaultTimeSlots();
  // 'YYYY-MM-DD' (IST days, story 12.3). A Date still means its local calendar day, as before.
  const ymd = (d) => (d instanceof Date
    ? `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
    : String(d).slice(0, 10));
  const last = ymd(endDate);

  for (let dateString = ymd(startDate); dateString <= last; dateString = addDaysYmd(dateString, 1)) {
    records.push({
      psychologist_id: psychologistId,
      date: dateString,
      time_slots: timeSlots,
      is_available: true,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString()
    });
  }
  
  return records;
};

/**
 * Set default availability for a psychologist (3 weeks from today)
 * @param {string} psychologistId - The psychologist ID
 * @returns {Promise<Object>} Result object with success status and message
 */
const setDefaultAvailability = async (psychologistId) => {
  try {
    // Pre-flight: verify time_slots column exists
    const { error: probeError } = await supabaseAdmin
      .from('availability')
      .select('time_slots')
      .limit(1);
    if (probeError && probeError.message && probeError.message.includes('time_slots')) {
      return { success: false, message: 'availability.time_slots column not found — migration required' };
    }

    // Fetch psychologist to determine designation (psychiatrist vs others)
    let psych = null;
    let psychError = null;
    try {
      [psych] = await loadPsychologistsForAvailability(psychologistId);
    } catch (err) {
      psychError = err;
    }

    if (psychError || !psych) {
      console.error('Error fetching psychologist for default availability:', psychError);
      return { success: false, message: 'Psychologist not found for default availability' };
    }

    // IST today through IST today + 21 (3 weeks), whatever zone the server runs in.
    const today = todayIst();
    const endDate = addDaysYmd(today, 21);
    
    // Generate availability records using appropriate default slots
    const baseSlots = getDefaultSlotsForPsychologist(psych);
    let availabilityRecords = generateAvailabilityRecords(psychologistId, today, endDate, baseSlots);
    
    if (availabilityRecords.length === 0) {
      return { success: false, message: 'No availability records to create' };
    }
    
    // Apply recurring blocks so blocked days have empty/reduced slots in the DB
    const recurringBlocks = await getRecurringBlocksForPsychologist(psychologistId);
    availabilityRecords = availabilityRecords.map((r) => ({
      ...r,
      time_slots: filterSlotsByRecurringBlocks(slotsForDate(psych, r.date), r.date, recurringBlocks)
    }));
    
    // Check which dates already exist
    const existingDates = new Set();
    // Use supabaseAdmin to bypass RLS (backend service, proper auth already handled)
    const { data: existingAvailability } = await supabaseAdmin
      .from('availability')
      .select('date')
      .eq('psychologist_id', psychologistId)
      .gte('date', today)
      .lte('date', endDate);
    
    if (existingAvailability) {
      existingAvailability.forEach(avail => {
        existingDates.add(avail.date);
      });
    }
    
    // Filter out dates that already exist
    const newRecords = availabilityRecords.filter(record => !existingDates.has(record.date));
    
    if (newRecords.length === 0) {
      return { success: true, message: 'All dates already have availability', created: 0 };
    }
    
    // Insert new availability records
    // Use supabaseAdmin to bypass RLS (backend service, proper auth already handled)
    const { error: insertError } = await supabaseAdmin
      .from('availability')
      .insert(newRecords);
    
    if (insertError) {
      console.error('Error inserting default availability:', insertError);
      return { success: false, message: 'Failed to create default availability', error: insertError };
    }
    
    console.log(`✅ Created ${newRecords.length} default availability records for psychologist ${psychologistId}`);
    return { success: true, message: `Created ${newRecords.length} availability records`, created: newRecords.length };
    
  } catch (error) {
    console.error('Error setting default availability:', error);
    return { success: false, message: 'Error setting default availability', error: error.message };
  }
};

/** The nightly job's own record in app_settings: { through }, the last date that every therapist got. */
const NIGHTLY = 'daily_availability';

/**
 * The dates tonight's run has to add: today + 21, and those that earlier nights missed, as the
 * record says. Without a record only today + 21: a date without a row may be one that a person deleted.
 */
async function datesToAdd() {
  const today = todayIst();
  const last = addDaysYmd(today, 21);
  const { data, error } = await supabaseAdmin.from('app_settings').select('value').eq('key', NIGHTLY).maybeSingle();
  if (error) throw error;
  const through = /^\d{4}-\d\d-\d\d$/.test(data?.value?.through || '') ? data.value.through : addDaysYmd(last, -1);
  const dates = [];
  for (let date = [today, addDaysYmd(through, 1)].sort()[1]; date <= last; date = addDaysYmd(date, 1)) dates.push(date);
  return dates;
}

/**
 * One date for every therapist who has no row for it. Not for one who had it: a person deleted it
 * then, so it stays closed. That is known from slot_events, and for the first three weeks of a new
 * therapist from the day they came (setDefaultAvailability). Answers { added, skipped, failed }.
 */
async function addDate(dateString, therapists) {
  let added = 0;
  let failed = 0;

  // Which therapists already have the day: one read for all of them (was one per therapist,
  // story 13.4c, CH-18). After a failed read the day is tried for all of them: one day per therapist
  // is the table's own rule, so it is never added twice.
  const ids = therapists.map((p) => p.id);
  const haveDay = new Set(therapists.filter((p) => p.created_at && dateString <= addDaysYmd(istParts(new Date(p.created_at)).dateStr, 21)).map((p) => p.id));
  for (let i = 0; i < ids.length; i += 100) {
    const { data: rows, error: existingError } = await supabaseAdmin
      .from('availability')
      .select('psychologist_id')
      .in('psychologist_id', ids.slice(i, i + 100))
      .eq('date', dateString);
    if (!existingError) (rows || []).forEach((r) => haveDay.add(r.psychologist_id));
  }
  if (haveDay.size < ids.length) (await therapistsWhoHadDay(dateString)).forEach((id) => haveDay.add(id));
  const toAdd = therapists.filter((p) => !haveDay.has(p.id));
  // Recurring and date blocks for all of them: one read per table.
  const blocksById = toAdd.length ? await getRecurringBlocksForPsychologists(toAdd.map((p) => p.id)) : new Map();

  // Apply recurring blocks: full-day block -> empty slots; partial block -> filtered slots; no block -> full default
  const stamp = new Date().toISOString();
  const rowsToInsert = toAdd.map((psych) => ({
    psychologist_id: psych.id,
    date: dateString,
    time_slots: filterSlotsByRecurringBlocks([...slotsForDate(psych, dateString)], dateString, blocksById.get(psych.id) || []),
    is_available: true,
    created_at: stamp,
    updated_at: stamp,
  }));

  // One insert for every row; if it fails, each row on its own, as before, so one bad row
  // does not cost the others their day.
  let done = rowsToInsert;
  if (rowsToInsert.length) {
    const { error: batchError } = await supabaseAdmin.from('availability').insert(rowsToInsert);
    if (batchError) {
      done = [];
      for (const row of rowsToInsert) {
        const { error: insertError } = await supabaseAdmin.from('availability').insert(row);
        if (!insertError) done.push(row);
        else {
          console.error(`Error adding availability for psychologist ${row.psychologist_id}:`, insertError);
          if (insertError.code !== '23505') failed += 1; // 23505: the day is there
        }
      }
    }
    added = done.length;
  }
  // The nightly job is the biggest single source of open slots, so it is recorded as 'system'.
  // Reports separate it from therapist action, or "slots opened" would mostly be measuring the job.
  // Only for days that were written: the record says who had the day.
  for (const row of done) {
    await recordSlotChange({
      psychologistId: row.psychologist_id,
      date: dateString,
      before: [],
      after: row.time_slots,
      actor: 'system',
      source: 'defaultAvailabilityService.addNextDayAvailability',
      isNewDay: true,
    });
  }
  return { added, skipped: therapists.length - toAdd.length, failed };
}

/**
 * Add next day availability (called daily at 12 AM, and when the worker starts): the day that is
 * 3 weeks from today, and the days of nights that failed or had no worker.
 * @returns {Promise<Object>} Result object
 */
const addNextDayAvailability = async () => {
  try {
    // Pre-flight: verify that the availability table has the 'time_slots' column.
    // If the column is missing (schema not migrated yet), skip silently to avoid
    // spamming hundreds of PGRST204 errors.
    const { error: probeError } = await supabaseAdmin
      .from('availability')
      .select('time_slots')
      .limit(1);
    if (probeError && probeError.message && probeError.message.includes('time_slots')) {
      console.warn('[dailyAvailability] ⚠️ availability.time_slots column missing — skipping. Run the schema migration first.');
      return { success: false, message: 'availability.time_slots column not found — migration required' };
    }

    // Get all active psychologists
    // Use supabaseAdmin to bypass RLS (backend service, proper auth already handled)
    let psychologists = [];
    let psychError = null;
    try {
      psychologists = await loadPsychologistsForAvailability();
    } catch (err) {
      psychError = err;
    }

    if (psychError) {
      console.error('Error fetching psychologists:', psychError);
      return { success: false, message: 'Failed to fetch psychologists' };
    }
    
    if (!psychologists || psychologists.length === 0) {
      return { success: true, message: 'No psychologists found', updated: 0 };
    }
    
    let successCount = 0;
    let skipCount = 0;
    let failCount = 0;
    const dates = await datesToAdd();
    for (const date of dates) {
      const { added, skipped, failed } = await addDate(date, psychologists);
      successCount += added;
      skipCount += skipped;
      failCount += failed;
    }
    // Not after a failure: the next run looks at the same dates again.
    if (dates.length && !failCount) {
      const { error } = await supabaseAdmin.from('app_settings')
        .upsert({ key: NIGHTLY, value: { through: dates[dates.length - 1] }, updated_at: new Date().toISOString() }, { onConflict: 'key' });
      if (error) throw error;
    }

    console.log(`✅ Daily availability update: ${successCount} added, ${skipCount} skipped`);
    return { 
      success: true, 
      message: `Updated ${successCount} psychologists, ${skipCount} already had availability`,
      updated: successCount,
      skipped: skipCount,
      ...(failCount && { failed: failCount })
    };
    
  } catch (error) {
    console.error('Error in addNextDayAvailability:', error);
    return { success: false, message: 'Error adding next day availability', error: error.message };
  }
};

/**
 * Clean up past availability records
 * Removes all availability records for dates before today
 * This should be run daily to prevent database bloat
 * @returns {Promise<Object>} Result object with deletion count
 */
/**
 * Past availability used to be deleted here every midnight.
 *
 * It is kept now. The marketing dashboard reports on how many slots existed on
 * a given day and how far ahead therapists opened them, and deleting the rows
 * made every past day unanswerable — a live check found zero rows dated before
 * today, so the history was being lost nightly rather than accumulating.
 *
 * The table grows by roughly one row per therapist per day, which is a few
 * thousand rows a year: small, and indexed on (psychologist_id, date). If it
 * ever needs trimming, archive beyond a retention window rather than deleting
 * outright, or the same reports go blank again.
 *
 * Kept as a no-op so the nightly job and the admin endpoint that call it
 * continue to work unchanged.
 */
const cleanupPastAvailability = async () => ({
  success: true,
  message: 'Past availability is kept — the marketing dashboard reports on it',
  deleted: 0,
});
/**
 * Update all existing psychologists with default availability
 * @returns {Promise<Object>} Result object
 */
const updateAllPsychologistsAvailability = async () => {
  try {
    // Use supabaseAdmin to bypass RLS (backend service, proper auth already handled)
    const { data: psychologists, error: psychError } = await supabaseAdmin
      .from('psychologists')
      .select('id');
    
    if (psychError) {
      console.error('Error fetching psychologists:', psychError);
      return { success: false, message: 'Failed to fetch psychologists' };
    }
    
    if (!psychologists || psychologists.length === 0) {
      return { success: true, message: 'No psychologists found', updated: 0 };
    }
    
    let successCount = 0;
    let errorCount = 0;
    
    for (const psych of psychologists) {
      const result = await setDefaultAvailability(psych.id);
      if (result.success) {
        successCount++;
      } else {
        errorCount++;
        console.error(`Failed to set availability for psychologist ${psych.id}:`, result.message);
      }
    }
    
    return {
      success: true,
      message: `Updated ${successCount} psychologists, ${errorCount} errors`,
      updated: successCount,
      errors: errorCount
    };
    
  } catch (error) {
    console.error('Error updating all psychologists availability:', error);
    return { success: false, message: 'Error updating all psychologists', error: error.message };
  }
};

/**
 * The hours of the days ahead after a block changed. `gone`: the block as it was before (deleted or
 * replaced); `next`: what will replace it, whose hours need not come back; `saved`: the weekly block
 * as it is now. What a block gives back is asked for before the block goes: until then these hours
 * are not shown, so if it fails nothing is lost and it can be tried again.
 *
 * A weekly block takes its hours out of the stored days. Each is written down in slot_events with the
 * source 'block', and that is how it comes back when the block goes, also an hour outside the
 * therapist's usual week. An hour that was never put into the day because the block was there comes
 * back from the therapist's week. One that a person closed stays closed, and is_available is not touched.
 * The calendar sync writes the hours of a block's own event down the same way (takesOut in
 * utils/dayHours.js). An hour with something else in the calendar does not come back.
 */
const followBlockChange = async (psychologistId, { gone, next, saved }) => {
  const block = saved || gone;
  const [psych] = await loadPsychologistsForAvailability(psychologistId);
  if (!psych) return { updated: 0 };
  const rows = await fetchAll(() => {
    const ahead = supabaseAdmin.from('availability').select('*').eq('psychologist_id', psychologistId).gte('date', todayIst());
    return (block.date ? ahead.eq('date', block.date) : ahead).order('id');
  });
  const days = rows.filter((row) => block.date || getDayOfWeekFromDate(row.date) === block.day_of_week);
  if (!days.length) return { updated: 0 };
  const { last, byHand } = await lastSlotEvents(psychologistId, days.map((row) => row.date));
  const covers = (one, date) => (hour) => Boolean(one) && isBlocked([one], date, hour);

  const dates = days.map((row) => row.date).sort();
  let free = null; // the calendar is asked once, and only when an hour is to come back

  let updated = 0;
  for (const row of days) {
    const { date } = row;
    const change = { psychologistId, date, source: BY_BLOCK };
    const weekHours = [...hoursOf(slotsForDate(psych, date))];
    const { before, after } = await changeDay({ psychologistId, date, day: row }, async (day) => {
      if (!day) return null;
      const have = hoursOf(day.time_slots);
      const takenOut = [...last].filter(([key, e]) => key.startsWith(`${date} `) && e.event === 'closed' && e.source === BY_BLOCK).map(([key]) => key.slice(11));
      // Never put in: a weekly block was there, or the day is younger than the block on this date.
      // On a day that a person made, an hour that is not there was never meant to be
      const leftOut = byHand.has(date) ? [] : !gone?.date || Date.parse(day.created_at) > Date.parse(gone.created_at)
        ? weekHours.filter((hour) => last.get(`${date} ${hour}`)?.event !== 'closed') : [];
      let back = [...new Set([...takenOut, ...leftOut])].filter((hour) => !have.has(hour) && covers(gone, date)(hour) && !covers(next, date)(hour));
      if (back.length) {
        free ||= await mayComeBack(psychologistId, dates[0], dates[dates.length - 1]);
        back = back.filter((hour) => free(date, hour));
      }
      const out = [...have].filter(covers(saved, date));
      if (!back.length && !out.length) return null;
      // Written down before they are taken out. If that fails they stay: a blocked hour is not offered anyway.
      if (out.length && (await recordSlotChange({ ...change, before: out, after: [] })).error) return null;
      return { time_slots: tidy([...(day.time_slots || []).filter((slot) => !out.includes(hourOf(slot))), ...back]) };
    });
    if (before === after) continue;
    updated += 1;
    const had = hoursOf(before.time_slots);
    const back = [...hoursOf(after.time_slots)].filter((hour) => !had.has(hour));
    if (back.length) await recordSlotChange({ ...change, before: [], after: back });
  }
  return { updated, unchecked: Boolean(free?.unchecked()) };
};

module.exports = {
  generateDefaultTimeSlots,
  generateAvailabilityRecords,
  setDefaultAvailability,
  addNextDayAvailability,
  cleanupPastAvailability,
  updateAllPsychologistsAvailability,
  followBlockChange
};

