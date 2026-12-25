const env = require('../config/env');
const { supabaseAdmin } = require('../config/supabase');
const googleCalendarService = require('../utils/googleCalendarService');
const { takesOut, daysBetween } = require('../utils/dayHours');
const { SYNC_RULES, keptToken, readBefore } = require('../utils/calendarSyncToken');

/** Only while the calendar is still connected as this run read it. By its time: a token in the filter would stand in the request's address, which logs keep. */
const sameLogin = ({ google_calendar_credentials: { connected_at: at } }, query) => (at
  ? query.eq('google_calendar_credentials->>connected_at', at)
  : query.is('google_calendar_credentials->>connected_at', null).not('google_calendar_credentials', 'is', null));

class CalendarSyncService {
  constructor() {
    this.isRunning = false;
    // Track last sync time per psychologist to avoid unnecessary syncs
    this.lastSyncTimes = new Map();
    // Sync interval in minutes (configurable via env, default 15 minutes)
    this.syncIntervalMinutes = env.CALENDAR_SYNC_INTERVAL_MINUTES;
  }

  /**
   * Sync calendar events for all psychologists with Google Calendar credentials.
   * { success: false, reason } when a calendar could not be taken over: an hour that is taken may still
   * be on sale. One that only its therapist can put right (connect again) is logged, and no failure.
   */
  async syncAllPsychologists() {
    this.isRunning = true;
    console.log('🔄 Starting calendar sync for all psychologists...');

    try {
      // Get all psychologists with Google Calendar credentials
      // Use supabaseAdmin to bypass RLS (backend service, proper auth already handled)
      const { data: psychologists, error } = await supabaseAdmin
        .from('psychologists')
        .select('id, first_name, last_name, google_calendar_credentials')
        .not('google_calendar_credentials', 'is', null);

      if (error) {
        console.error('Error fetching psychologists:', error);
        return { success: false, reason: 'the therapists could not be read' };
      }

      if (!psychologists || psychologists.length === 0) {
        console.log('ℹ️  No psychologists with Google Calendar credentials found');
        return;
      }

      console.log(`📅 Found ${psychologists.length} psychologists with Google Calendar credentials`);

      const syncResults = [];
      const errors = [];
      const skipped = [];

      // OPTIMIZATION: Process psychologists in parallel batches (concurrency limit: 3)
      // This is faster than sequential but still respects rate limits
      const concurrencyLimit = 3;
      const now = Date.now();
      const fiveMinutesAgo = now - (5 * 60 * 1000);
      
      // Filter out recently synced psychologists first
      const psychologistsToSync = psychologists.filter(psychologist => {
        const lastSync = this.lastSyncTimes.get(psychologist.id);
        if (lastSync && lastSync > fiveMinutesAgo) {
          const minutesSinceSync = Math.floor((now - lastSync) / (60 * 1000));
          skipped.push({
            psychologist: psychologist.id,
            reason: `Synced ${minutesSinceSync} minutes ago`
          });
          return false;
        }
        return true;
      });
      
      // Process in batches with concurrency limit
      for (let i = 0; i < psychologistsToSync.length; i += concurrencyLimit) {
        const batch = psychologistsToSync.slice(i, i + concurrencyLimit);
        
        // Process batch in parallel
        const batchPromises = batch.map(async (psychologist) => {
          try {
            const result = await this.syncPsychologistCalendar(psychologist);
            this.lastSyncTimes.set(psychologist.id, now);
            return { success: true, result };
          } catch (error) {
            console.error(`❌ Error syncing calendar for psychologist ${psychologist.id}:`, error.message);
            return { 
              success: false, 
              psychologist: psychologist.id,
              error: error.message,
              needsPerson: Boolean(error.needsPerson)
            };
          }
        });
        
        const batchResults = await Promise.all(batchPromises);
        
        // Process results
        batchResults.forEach((batchResult) => {
          if (batchResult.success) {
            syncResults.push(batchResult.result);
          } else {
            errors.push({
              psychologist: batchResult.psychologist,
              error: batchResult.error,
              needsPerson: batchResult.needsPerson
            });
          }
        });
        
        // Small delay between batches (reduced from 2s per psychologist to 1s per batch)
        if (i + concurrencyLimit < psychologistsToSync.length) {
          await new Promise(resolve => setTimeout(resolve, 1000));
        }
      }

      console.log(`✅ Calendar sync completed. ${syncResults.length} successful, ${skipped.length} skipped, ${errors.length} errors`);
      
      if (errors.length > 0) {
        console.error('❌ Sync errors:', errors);
      }
      
      if (skipped.length > 0) {
        console.log(`ℹ️  Skipped ${skipped.length} psychologists (recently synced)`);
      }

      const failed = errors.filter((e) => !e.needsPerson).length + syncResults.filter((r) => r.notSaved).length;
      if (failed) return { success: false, reason: `${failed} of ${psychologistsToSync.length} calendars could not be taken over` };

    } catch (error) {
      console.error('❌ Error in calendar sync service:', error);
      return { success: false, reason: 'the sync stopped' };
    } finally {
      this.isRunning = false;
    }
  }

  /**
   * Sync calendar events for a specific psychologist
   * @param {Object} psychologist - Psychologist object with Google Calendar credentials
   */
  async syncPsychologistCalendar(psychologist) {
    // OPTIMIZATION: Use incremental sync with sync tokens
    // Get stored sync token from credentials (if exists)
    const storedSyncToken = keptToken(psychologist.google_calendar_credentials);
    
    // Date range only needed for full sync (when no sync token)
    // Sync for 3 weeks (21 days) to match availability window - daily availability service maintains 3 weeks
    const syncDays = env.CALENDAR_SYNC_DAYS;
    // Whole days in India, whatever zone the server runs in
    const { addDaysYmd, istWallTime, todayIst } = require('../utils/istDate');
    const startDate = istWallTime(todayIst(), '00:00');
    const endDate = istWallTime(addDaysYmd(todayIst(), syncDays), '23:59:59');

    // Sync calendar events (incremental if sync token exists, full sync otherwise)
    const syncResult = await googleCalendarService.syncCalendarEvents(
      psychologist,
      startDate,
      endDate,
      storedSyncToken
    );
    
    if (!syncResult.success) {
      // The events that could be read close their hours, whatever is wrong with another
      if (syncResult.externalEvents?.length || syncResult.forPeople) await this.takeOver(psychologist, syncResult);
      // Handle sync token expiration (410 error) - clear token and retry with full sync
      if (syncResult.error && (syncResult.error.includes('410') || syncResult.error.includes('Sync token'))) {
        console.warn(`⚠️ Sync token expired for psychologist ${psychologist.id}, clearing token and doing full sync`);
        
        // Clear sync token from credentials
        try {
          const clearedCredentials = { ...psychologist.google_calendar_credentials };
          delete clearedCredentials.syncToken;
          
          // Use supabaseAdmin to bypass RLS (backend service, proper auth already handled)
          const { data: clearData, error: clearError, count } = await sameLogin(psychologist, supabaseAdmin
            .from('psychologists')
            .update({ google_calendar_credentials: clearedCredentials })
            .eq('id', psychologist.id))
            .select('id');
          
          if (clearError) {
            console.error('❌ Error clearing sync token:', {
              psychologistId: psychologist.id,
              error: clearError.message,
              code: clearError.code,
              details: clearError
            });
            throw clearError; // Re-throw to be caught by outer catch
          } else if (!clearData || (count !== undefined && count === 0)) {
            console.warn('⚠️ Clear sync token update returned no rows:', {
              psychologistId: psychologist.id
            });
          }
        } catch (clearError) {
          console.error('❌ Failed to clear sync token:', {
            psychologistId: psychologist.id,
            error: clearError.message || clearError,
            code: clearError.code
          });
          // Continue with retry even if clearing failed
        }
        
        // Retry with full sync (no sync token)
        const retryResult = await googleCalendarService.syncCalendarEvents(
          psychologist,
          startDate,
          endDate,
          null // Full sync
        );
        
        // Use retry result
        if (!retryResult.success) {
          if (retryResult.externalEvents?.length || retryResult.forPeople) await this.takeOver(psychologist, retryResult);
          throw Object.assign(new Error(retryResult.error), { needsPerson: retryResult.needsPerson });
        }
        
        // Continue with retry result
        return this.takeOver(psychologist, retryResult);
      }
      
      // Handle token expiration gracefully
      if (syncResult.error && syncResult.error.includes('expired')) {
        console.warn('⚠️ Google Calendar sync skipped due to expired tokens for psychologist:', psychologist.id);
        console.warn('💡 Psychologist needs to reconnect Google Calendar in settings');
        return {
          success: true,
          message: 'Calendar sync skipped - Google Calendar connection expired',
          blockedSlots: [],
          errors: ['Google Calendar connection has expired. Please reconnect in settings.']
        };
      }
      throw Object.assign(new Error(syncResult.error), { needsPerson: syncResult.needsPerson });
    }
    
    return this.takeOver(psychologist, syncResult);
  }

  /**
   * Closes the hours the events take, then keeps Google's sync token. Only in that order: Google tells of
   * a change once, so with the token kept first, an hour that could not be closed stayed on sale.
   * The first time with live jobs on it also marks the calendar as read (closedDaysSince in
   * utils/calendarSyncToken.js), with or without a token, and also when an event had no times.
   * Only while the login is still the one this run read: when it was removed or connected anew meanwhile,
   * nothing is kept, and the next sync does it.
   */
  async takeOver(psychologist, syncResult) {
    const done = await this.processSyncResult(psychologist, syncResult);
    const marks = env.LIVE_JOBS === true && syncResult.recorded && !readBefore(psychologist.google_calendar_credentials);
    if (done.notSaved || !(syncResult.nextSyncToken || marks)) return done;
    const now = new Date().toISOString();
    // Use supabaseAdmin to bypass RLS (backend service, proper auth already handled)
    const { error } = await sameLogin(psychologist, supabaseAdmin
      .from('psychologists')
      .update({
        google_calendar_credentials: {
          ...psychologist.google_calendar_credentials,
          ...(syncResult.nextSyncToken && { syncToken: syncResult.nextSyncToken, syncRules: SYNC_RULES, lastSyncAt: now }),
          ...(marks && { closedDaysSince: now })
        }
      })
      .eq('id', psychologist.id));
    if (error) {
      console.error(`❌ Failed to store the sync token for psychologist ${psychologist.id}:`, error.message);
      throw error;
    }
    return done;
  }

  /**
   * Process sync result and block conflicting slots
   * @param {Object} psychologist - Psychologist object
   * @param {Object} syncResult - Sync result from googleCalendarService
   * @returns {Promise<Object>} Processed sync result
   */
  async processSyncResult(psychologist, syncResult) {

    // Helper function to normalize time format to HH:MM (24-hour)
    const normalizeTimeTo24Hour = (timeStr) => {
      if (!timeStr) return null;
      
      // If already in HH:MM format (24-hour), return as is
      const hhmmMatch = String(timeStr).match(/^(\d{1,2}):(\d{2})$/);
      if (hhmmMatch) {
        return `${hhmmMatch[1].padStart(2, '0')}:${hhmmMatch[2]}`;
      }
      
      // If in HH:MM-HH:MM format, extract first part
      const rangeMatch = String(timeStr).match(/^(\d{1,2}):(\d{2})-/);
      if (rangeMatch) {
        return `${rangeMatch[1].padStart(2, '0')}:${rangeMatch[2]}`;
      }
      
      // If in 12-hour format (e.g., "2:30 PM" or "2:30PM")
      const ampmMatch = String(timeStr).match(/^(\d{1,2}):(\d{2})\s*(AM|PM)$/i);
      if (ampmMatch) {
        let hours = parseInt(ampmMatch[1], 10);
        const minutes = ampmMatch[2];
        const period = ampmMatch[3].toUpperCase();
        
        if (period === 'PM' && hours !== 12) hours += 12;
        if (period === 'AM' && hours === 12) hours = 0;
        
        return `${hours.toString().padStart(2, '0')}:${minutes}`;
      }
      
      // Try to extract HH:MM from any string
      const extractMatch = String(timeStr).match(/(\d{1,2}):(\d{2})/);
      if (extractMatch) {
        return `${extractMatch[1].padStart(2, '0')}:${extractMatch[2]}`;
      }
      
      return null;
    };

    // OPTIMIZATION: Batch fetch all availability records at once instead of one-by-one
    // Get all unique dates from events first
    const eventDates = new Set();
    const eventData = [];
    
    // An instant's IST day and minute: the one helper in utils/istDate (story 12.3).
    const toIST = require('../utils/istDate').istParts;
    const between = await daysBetween(psychologist.id, syncResult.externalEvents);

    for (const event of syncResult.externalEvents) {
      try {
        // Convert event start and end times to IST explicitly
        const eventStartIST = toIST(event.start);
        const eventEndIST = toIST(event.end);
        
        if (!eventStartIST || !eventEndIST) {
          console.warn(`⚠️ Could not convert an event of psychologist ${psychologist.id} to IST`);
          continue;
        }
        
        const eventDate = eventStartIST.dateStr;
        const eventStartMinutes = eventStartIST.minutesFromMidnight;
        let eventEndMinutes = eventEndIST.minutesFromMidnight;
        
        // Handle events that span midnight or multiple days (use IST date strings for correct day boundaries)
        const startDateStr = eventStartIST.dateStr;
        const endDateStr = eventEndIST.dateStr;
        const isMultiDayEvent = startDateStr !== endDateStr;
        
        if (isMultiDayEvent) {
          // Multi-day event: need to process for start date, end date and the days between, taken whole
          // For start date: event blocks from start time until end of day (23:59)
          // For end date: event blocks from start of day (00:00) until end time
          
          // Process start date
          const startDateEndMinutes = 24 * 60 - 1; // End of day (23:59)
          eventDates.add(eventStartIST.dateStr);
          eventData.push({
            date: eventStartIST.dateStr,
            time: `${String(eventStartIST.hour).padStart(2, '0')}:${String(eventStartIST.minute).padStart(2, '0')}`,
            title: event.title,
            startMinutes: eventStartMinutes, // Minutes from midnight (0-1439) in IST
            endMinutes: startDateEndMinutes, // Block until end of day
            startTime: new Date(event.start),
            endTime: new Date(event.end),
            isMultiDay: true,
            isStartDate: true
          });
          
          for (const date of between(event)) {
            eventDates.add(date);
            eventData.push({ date, time: '00:00', title: event.title, startMinutes: 0, endMinutes: 24 * 60, startTime: new Date(event.start), endTime: new Date(event.end), isMultiDay: true, isStartDate: false });
          }
          
          // Process end date (if different from start date)
          if (eventEndIST.dateStr !== eventStartIST.dateStr) {
            const endDateStartMinutes = 0; // Start of day (00:00)
            eventDates.add(eventEndIST.dateStr);
            eventData.push({
              date: eventEndIST.dateStr,
              time: `00:00`,
              title: event.title,
              startMinutes: endDateStartMinutes, // Block from start of day
              endMinutes: eventEndIST.minutesFromMidnight, // Until event end time
              startTime: new Date(event.start),
              endTime: new Date(event.end),
              isMultiDay: true,
              isStartDate: false
            });
          }
        } else {
          // Single-day event
          let normalizedEndMinutes = eventEndMinutes;
          let spansMidnight = false;
          
          if (eventEndMinutes < eventStartMinutes) {
            // Event spans midnight on same day (unusual but possible)
            spansMidnight = true;
            normalizedEndMinutes = eventEndMinutes + (24 * 60);
          }
        
          eventDates.add(eventDate);
          eventData.push({
            date: eventDate,
            time: `${String(eventStartIST.hour).padStart(2, '0')}:${String(eventStartIST.minute).padStart(2, '0')}`,
            title: event.title,
            startMinutes: eventStartMinutes, // Minutes from midnight (0-1439) in IST
            endMinutes: eventEndMinutes, // Keep original 0-1439 range
            normalizedEndMinutes: normalizedEndMinutes, // For overlap calculations when spans midnight
            spansMidnight: spansMidnight,
            startTime: new Date(event.start),
            endTime: new Date(event.end),
            isMultiDay: false
          });
        }
      } catch (error) {
        console.error(`Error processing an event of psychologist ${psychologist.id}:`, error);
        continue; // Skip invalid events
      }
    }
    
    // Batch fetch all availability records for all dates at once
    const availabilityMap = new Map();
    let notSaved = 0; // days the database did not read or change
    if (eventDates.size > 0) {
      const datesArray = Array.from(eventDates);
      for (let i = 0; i < datesArray.length; i += 100) {
        // Use supabaseAdmin to bypass RLS (backend service, proper auth already handled)
        const { data: availabilityRecords, error: availError } = await supabaseAdmin
          .from('availability')
          .select('id, date, time_slots, updated_at')
          .eq('psychologist_id', psychologist.id)
          .in('date', datesArray.slice(i, i + 100));
      
        if (availError) {
          console.error(`⚠️ Error batch fetching availability:`, availError.message);
          notSaved += 1;
        } else if (availabilityRecords) {
          // Create a map for O(1) lookup
          availabilityRecords.forEach(avail => {
            availabilityMap.set(avail.date, avail);
          });
        }
      }
    }
    
    // Process events and collect updates
    const blockedSlots = [];
    const errors = [];
    const updatesToApply = new Map(); // Map of availability.id -> updated time_slots
    
    for (const eventInfo of eventData) {
      try {
        const availability = availabilityMap.get(eventInfo.date);
        
        if (!availability) {
          // Removed verbose log - no availability record is expected for some dates
          continue; // No availability record for this date
        }
        
        // Check if we already have an update pending for this availability record
        let currentSlots = updatesToApply.has(availability.id) 
          ? updatesToApply.get(availability.id)
          : [...availability.time_slots];
        
        // Helper function to convert slot time to minutes from midnight
        const slotToMinutes = (slotStr) => {
          const normalizedSlot = normalizeTimeTo24Hour(slotStr);
          if (!normalizedSlot) {
            // Removed verbose log - slot normalization errors are handled silently
            return null;
          }
          
          const [hours, minutes] = normalizedSlot.split(':').map(Number);
          return hours * 60 + minutes;
        };
        
        // Remove ALL conflicting time slots that fall within the event duration
        const slotsToBlock = [];
        const updatedSlots = currentSlots.filter(slot => {
          const slotMinutes = slotToMinutes(slot);
          
          if (slotMinutes === null) {
            return true; // Keep slots we can't parse (shouldn't happen)
          }
          
          // Check if slot overlaps with event duration
          // Slots are typically 1 hour long (60 minutes)
          // We need to check if the slot INTERVAL overlaps with the event INTERVAL
          // Slot: [slotMinutes, slotMinutes + 60)
          // Event: [eventInfo.startMinutes, effectiveEnd)
          // Overlap occurs if: slotStart < eventEnd AND slotEnd > eventStart
          const SLOT_DURATION_MINUTES = 60; // 1-hour slots
          const slotEndMinutes = slotMinutes + SLOT_DURATION_MINUTES;
          
          // Use effective end minutes for midnight-spanning events
          const effectiveEnd = eventInfo.spansMidnight && eventInfo.normalizedEndMinutes !== undefined
            ? eventInfo.normalizedEndMinutes
            : eventInfo.endMinutes;
          
          const overlaps = slotMinutes < effectiveEnd && slotEndMinutes > eventInfo.startMinutes;
          
          if (overlaps) {
            slotsToBlock.push({
              slot,
              slotMinutes,
              eventStart: eventInfo.startMinutes,
              eventEnd: effectiveEnd
            });
            return false; // Remove this slot
          }
          
          return true; // Keep this slot
        });
        
        if (slotsToBlock.length > 0) {
          updatesToApply.set(availability.id, updatedSlots);
          
          // Add all blocked slots to the report
          slotsToBlock.forEach(({ slot }) => {
            blockedSlots.push({
              date: eventInfo.date,
              time: slot,
              reason: eventInfo.title
            });
          });
          
          // Removed verbose slot-by-slot logs - only keep summary at the end
        }
      } catch (error) {
        console.error(`Error processing an event of psychologist ${psychologist.id} on ${eventInfo.date}:`, error);
        errors.push({
          event: eventInfo.title,
          error: error.message
        });
      }
    }
    
    // OPTIMIZATION: Batch update all availability records at once
    const takeOut = takesOut(psychologist.id, syncResult.externalEvents, psychologist.google_calendar_credentials);
    if (updatesToApply.size > 0) {
      const updatePromises = [];
      for (const [availabilityId, updatedSlots] of updatesToApply.entries()) {
        // Use supabaseAdmin to bypass RLS (backend service, proper auth already handled)
        // Only the hours the events took: one that someone else put into the day meanwhile stays
        const read = [...availabilityMap.values()].find((day) => day.id === availabilityId);
        const taken = new Set(read.time_slots.filter((slot) => !updatedSlots.includes(slot)));
        updatePromises.push(
          takeOut(read, taken)
            .catch((error) => { notSaved += 1; errors.push({ event: read.date, error: error.message }); })
        );
      }
      
      // Execute all updates in parallel
      await Promise.all(updatePromises);
      
      if (blockedSlots.length > 0) {
        // Summary log only (no verbose details)
        console.log(`✅ Blocked ${blockedSlots.length} time slot(s) across ${updatesToApply.size} date(s) for psychologist ${psychologist.id}`);
      }
    }
    syncResult.recorded = await takeOut.record(); // for takeOver

    return {
      psychologistId: psychologist.id,
      psychologistName: `${psychologist.first_name} ${psychologist.last_name}`,
      syncedAt: syncResult.syncedAt,
      totalExternalEvents: syncResult.externalEvents.length,
      blockedSlots: blockedSlots,
      errors: errors,
      ...(notSaved && { notSaved })
    };
  }

  /**
   * Manually sync a specific psychologist's calendar
   * @param {string} psychologistId - Psychologist ID
   * @param {Date} startDate - Start date for sync
   * @param {Date} endDate - End date for sync
   */
  async syncPsychologistById(psychologistId, startDate, endDate) {
    try {
      // Use supabaseAdmin to bypass RLS (backend service, proper auth already handled)
      const { data: psychologist, error } = await supabaseAdmin
        .from('psychologists')
        .select('id, first_name, last_name, google_calendar_credentials')
        .eq('id', psychologistId)
        .single();

      if (error || !psychologist) {
        throw new Error('Psychologist not found');
      }

      if (!psychologist.google_calendar_credentials) {
        throw new Error('Psychologist has no Google Calendar credentials');
      }

      const result = await this.syncPsychologistCalendar(psychologist);
      
      // Update last sync time for manual syncs too
      this.lastSyncTimes.set(psychologistId, Date.now());
      
      return result;
    } catch (error) {
      console.error(`Error syncing psychologist ${psychologistId}:`, error);
      throw error;
    }
  }

  /**
   * Stop the calendar sync service
   */
  stop() {
    console.log('🛑 Stopping Google Calendar sync service...');
    cron.destroy();
  }
}

module.exports = new CalendarSyncService();
