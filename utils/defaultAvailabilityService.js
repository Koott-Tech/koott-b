const { supabaseAdmin } = require('../config/supabase');
const { getRecurringBlocksForPsychologist, getRecurringBlocksForPsychologists, filterSlotsByRecurringBlocks } = require('./recurringBlocksHelper');
const { recordSlotChange } = require('./slotEvents');
// Each therapist's own weekly hours (set by admin) when they have them; the
// 8 AM–10 PM default below otherwise.
const { slotsForDate, loadPsychologistsForAvailability } = require('./workingHours');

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
  const currentDate = new Date(startDate);
  
  while (currentDate <= endDate) {
    const year = currentDate.getFullYear();
    const month = String(currentDate.getMonth() + 1).padStart(2, '0');
    const day = String(currentDate.getDate()).padStart(2, '0');
    const dateString = `${year}-${month}-${day}`;
    
    records.push({
      psychologist_id: psychologistId,
      date: dateString,
      time_slots: timeSlots,
      is_available: true,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString()
    });
    
    currentDate.setDate(currentDate.getDate() + 1);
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

    const today = new Date();
    today.setHours(0, 0, 0, 0);
    
    // Calculate end date (3 weeks from today)
    const endDate = new Date(today);
    endDate.setDate(endDate.getDate() + 21); // 3 weeks = 21 days
    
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
      .gte('date', today.toISOString().split('T')[0])
      .lte('date', endDate.toISOString().split('T')[0]);
    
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

/**
 * Add next day availability (called daily at 12 AM)
 * Adds availability for the day that is 3 weeks from today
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
    
    // Calculate the date that is 3 weeks from today
    const targetDate = new Date();
    targetDate.setDate(targetDate.getDate() + 21);
    targetDate.setHours(0, 0, 0, 0);
    
    const year = targetDate.getFullYear();
    const month = String(targetDate.getMonth() + 1).padStart(2, '0');
    const day = String(targetDate.getDate()).padStart(2, '0');
    const dateString = `${year}-${month}-${day}`;
    
    let successCount = 0;
    let skipCount = 0;
    
    // Which therapists already have the day: one read for all of them (was one per therapist,
    // story 13.4c, CH-18). A failed read counts as "none have it", as a failed per-row read did.
    const ids = psychologists.map((p) => p.id);
    const haveDay = new Set();
    for (let i = 0; i < ids.length; i += 100) {
      const { data: rows, error: existingError } = await supabaseAdmin
        .from('availability')
        .select('psychologist_id')
        .in('psychologist_id', ids.slice(i, i + 100))
        .eq('date', dateString);
      if (!existingError) (rows || []).forEach((r) => haveDay.add(r.psychologist_id));
    }
    const toAdd = psychologists.filter((p) => !haveDay.has(p.id));
    skipCount = psychologists.length - toAdd.length;
    // Recurring and date blocks for all of them: one read per table.
    const blocksById = toAdd.length ? await getRecurringBlocksForPsychologists(toAdd.map((p) => p.id)) : new Map();

    // Apply recurring blocks: full-day block -> empty slots; partial block -> filtered slots; no block -> full default
    const rowsToInsert = [];
    for (const psych of toAdd) {
      const recurringBlocks = blocksById.get(psych.id) || [];
      const baseSlots = slotsForDate(psych, dateString);
      const timeSlotsToInsert = filterSlotsByRecurringBlocks([...baseSlots], dateString, recurringBlocks);
      // The nightly job is the biggest single source of open slots, so it is
      // recorded as 'system'. Reports separate it from therapist action, or
      // "slots opened" would mostly be measuring the cron.
      await recordSlotChange({
        psychologistId: psych.id,
        date: dateString,
        before: [],
        after: timeSlotsToInsert,
        actor: 'system',
        source: 'defaultAvailabilityService.addNextDayAvailability',
        isNewDay: true,
      });
      const stamp = new Date().toISOString();
      rowsToInsert.push({
        psychologist_id: psych.id,
        date: dateString,
        time_slots: timeSlotsToInsert,
        is_available: true,
        created_at: stamp,
        updated_at: stamp
      });
    }

    // One insert for every row; if it fails, each row on its own, as before, so one bad row
    // does not cost the others their day.
    if (rowsToInsert.length) {
      const { error: batchError } = await supabaseAdmin.from('availability').insert(rowsToInsert);
      if (!batchError) {
        successCount = rowsToInsert.length;
      } else {
        for (const row of rowsToInsert) {
          const { error: insertError } = await supabaseAdmin.from('availability').insert(row);
          if (insertError) {
            console.error(`Error adding availability for psychologist ${row.psychologist_id}:`, insertError);
          } else {
            successCount++;
          }
        }
      }
    }
    
    console.log(`✅ Daily availability update: ${successCount} added, ${skipCount} skipped`);
    return { 
      success: true, 
      message: `Updated ${successCount} psychologists, ${skipCount} already had availability`,
      updated: successCount,
      skipped: skipCount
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
 * Sync future availability rows for a psychologist for a given day-of-week to match recurring blocks.
 * Called when a recurring block is added/updated (so blocked days get empty/reduced slots in DB)
 * or deleted (so that day gets default slots back).
 * @param {string} psychologistId - Psychologist ID
 * @param {number} dayOfWeek - 0-6 (Sunday-Saturday)
 * @param {{ useDefaultSlots?: boolean }} options - If true (e.g. after block delete), refill from default slots; else filter existing slots
 * @returns {Promise<{ updated: number }>}
 */
const syncFutureAvailabilityForRecurringBlockDay = async (psychologistId, dayOfWeek, options = {}) => {
  const { useDefaultSlots = false } = options;
  try {
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const todayStr = today.toISOString().split('T')[0];
    const recurringBlocks = await getRecurringBlocksForPsychologist(psychologistId);

    // Fetch psychologist once to decide which default grid to use
    let psych = null;
    try {
      [psych] = await loadPsychologistsForAvailability(psychologistId);
    } catch (psychError) {
      console.error('Error fetching psychologist for recurring block sync:', psychError);
    }
    if (!psych) return { updated: 0 };

    const { data: rows, error } = await supabaseAdmin
      .from('availability')
      .select('id, date, time_slots')
      .eq('psychologist_id', psychologistId)
      .gte('date', todayStr);
    if (error || !rows || rows.length === 0) return { updated: 0 };
    const getDayOfWeek = (dateStr) => {
      const d = new Date(dateStr + 'T12:00:00');
      return Number.isNaN(d.getTime()) ? null : d.getDay();
    };
    let updated = 0;
    for (const row of rows) {
      if (getDayOfWeek(row.date) !== dayOfWeek) continue;
      const baseSlots = useDefaultSlots ? slotsForDate(psych, row.date) : (row.time_slots || []);
      const newSlots = filterSlotsByRecurringBlocks(baseSlots, row.date, recurringBlocks);
      if (JSON.stringify(newSlots) === JSON.stringify(row.time_slots || [])) continue;
      const { error: updateErr } = await supabaseAdmin
        .from('availability')
        .update({ time_slots: newSlots, updated_at: new Date().toISOString() })
        .eq('id', row.id);
      if (!updateErr) updated++;
    }
    return { updated };
  } catch (err) {
    console.error('Error syncing future availability for recurring block day:', err);
    return { updated: 0 };
  }
};

module.exports = {
  generateDefaultTimeSlots,
  generateAvailabilityRecords,
  setDefaultAvailability,
  addNextDayAvailability,
  cleanupPastAvailability,
  updateAllPsychologistsAvailability,
  syncFutureAvailabilityForRecurringBlockDay
};

