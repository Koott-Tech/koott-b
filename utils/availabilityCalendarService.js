const { calendar } = require('./googleOAuthClient');
const { supabaseAdmin } = require('../config/supabase');
const { istWallTime, istParts } = require('./istDate');

/** 'HH:MM:00' of an instant, in India time (therapists' hours and sessions are stored so). */
const istTimeOf = (value) => {
  const { hour, minute } = istParts(value);
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:00`;
};
const { early, late } = require('./queryOverlap');
const googleCalendarService = require('./googleCalendarService');
const {
  getRecurringBlocksForPsychologist,
  isSlotBlockedByRecurring,
  getDayOfWeekFromDate
} = require('./recurringBlocksHelper');

class AvailabilityCalendarService {
  constructor() {
    this.calendar = calendar();
  }

  /**
   * Get psychologist's availability from Google Calendar
   * This checks for existing sessions and blocks those time slots
   */
  async getPsychologistAvailability(psychologistId, date) {
    // One day of the range read — the availability table plus bookings, the
    // same source the range endpoint and the booking flow use. The Google
    // version below never worked here: `calendar()` is async and was not
    // awaited, so `this.calendar.events` was undefined and every call 500'd.
    const [day] = await this.getPsychologistAvailabilityRange(psychologistId, date, date);
    return day || {
      date,
      psychologistId,
      timeSlots: [],
      totalSlots: 0,
      availableSlots: 0,
      blockedSlots: 0
    };
  }

  /**
   * Legacy: availability straight from Google Calendar. Unused — kept for
   * reference until the calendar client is awaited properly.
   */
  async getPsychologistAvailabilityFromGoogle(psychologistId, date) {
    try {
      console.log(`🔍 Getting availability for psychologist ${psychologistId} on ${date}`);
      
      // Get psychologist details
      // Use supabaseAdmin to bypass RLS (backend service, proper auth already handled)
      const { data: psychologist, error: psychError } = await supabaseAdmin
        .from('psychologists')
        .select('email')
        .eq('id', psychologistId)
        .single();
      
      if (psychError || !psychologist) {
        throw new Error('Psychologist not found');
      }

      // Get existing sessions from database for this date (include all active session statuses)
      // Use supabaseAdmin to bypass RLS (backend service, proper auth already handled)
      const { data: existingSessions, error: sessionsError } = await supabaseAdmin
        .from('sessions')
        .select('scheduled_time, status, id')
        .eq('psychologist_id', psychologistId)
        .eq('scheduled_date', date)
        .in('status', ['booked', 'rescheduled', 'confirmed']);
      
      if (sessionsError) {
        console.error('Error fetching existing sessions:', sessionsError);
        throw sessionsError;
      }

      // Also get booked assessment sessions for this date
      const { data: existingAssessmentSessions, error: assessmentSessionsError } = await supabaseAdmin
        .from('assessment_sessions')
        .select('scheduled_time, status, id')
        .eq('psychologist_id', psychologistId)
        .eq('scheduled_date', date)
        .in('status', ['booked', 'reserved', 'rescheduled', 'reschedule_requested']); // Include reserved as they're also blocked

      if (assessmentSessionsError) {
        console.error('Error fetching existing assessment sessions:', assessmentSessionsError);
      }

      // Combine both types of sessions
      const allExistingSessions = [
        ...(existingSessions || []),
        ...(existingAssessmentSessions || [])
      ];

      console.log(`📊 Found ${existingSessions?.length || 0} regular sessions and ${existingAssessmentSessions?.length || 0} assessment sessions for ${date}`);

      // Get Google Calendar events for this date
      const startOfDay = istWallTime(date, '00:00:00');
      const endOfDay = istWallTime(date, '23:59:59');
      
      const { data: calendarEvents, error: calendarError } = await this.calendar.events.list({
        calendarId: 'primary',
        timeMin: startOfDay.toISOString(),
        timeMax: endOfDay.toISOString(),
        singleEvents: true,
        orderBy: 'startTime'
      });

      if (calendarError) {
        console.error('Error fetching calendar events:', calendarError);
        // Continue with database-only approach if calendar fails
      }

      // Combine database sessions, calendar events, and blocked time slots
      const blockedSlots = new Set();
      
      // Add database sessions (both regular and assessment)
      allExistingSessions.forEach(session => {
        const timeSlot = session.scheduled_time;
        blockedSlots.add(timeSlot);
        const sessionType = existingAssessmentSessions?.some(s => s.id === session.id) ? 'assessment' : 'regular';
        console.log(`   🚫 Blocked slot from DB: ${timeSlot} (${session.status}, ${sessionType}, ID: ${session.id})`);
      });

      // Add calendar events (if available)
      if (calendarEvents && calendarEvents.items) {
        calendarEvents.items.forEach(event => {
          // Check if this is a blocked time slot (marked with 🚫 BLOCKED)
          const isBlockedSlot = event.summary && event.summary.includes('🚫 BLOCKED');
          
          if (event.start && event.start.dateTime) {
            const timeSlot = istTimeOf(event.start.dateTime); // HH:MM:SS
            
            if (isBlockedSlot) {
              blockedSlots.add(timeSlot);
              console.log(`   🚫 Blocked slot from Calendar: ${timeSlot} (${event.summary})`);
            } else {
              // Regular calendar event - also block this slot
              blockedSlots.add(timeSlot);
              console.log(`   📅 Blocked slot from Calendar Event: ${timeSlot} (${event.summary})`);
            }
          } else if (event.start && event.start.date) {
            // All-day event (like blocked whole day)
            if (isBlockedSlot) {
              console.log(`   🚫 Whole day blocked from Calendar: ${event.summary}`);
              // Block all time slots for whole day events
              for (let hour = 9; hour < 18; hour++) {
                const timeSlot = `${hour.toString().padStart(2, '0')}:00:00`;
                blockedSlots.add(timeSlot);
              }
            }
          }
        });
      }

      // Generate available time slots (9 AM to 6 PM, 1-hour slots)
      const availableSlots = [];
      const startHour = 9; // 9 AM
      const endHour = 18; // 6 PM
      
      for (let hour = startHour; hour < endHour; hour++) {
        const timeSlot = `${hour.toString().padStart(2, '0')}:00:00`;
        if (!blockedSlots.has(timeSlot)) {
          availableSlots.push({
            time: timeSlot,
            available: true,
            displayTime: `${hour}:00 ${hour < 12 ? 'AM' : 'PM'}`
          });
        } else {
          availableSlots.push({
            time: timeSlot,
            available: false,
            displayTime: `${hour}:00 ${hour < 12 ? 'AM' : 'PM'}`,
            reason: 'Booked'
          });
        }
      }

      console.log(`✅ Generated ${availableSlots.length} time slots for ${date}`);
      console.log(`   🟢 Available: ${availableSlots.filter(slot => slot.available).length}`);
      console.log(`   🔴 Blocked: ${availableSlots.filter(slot => !slot.available).length}`);

      return {
        date,
        psychologistId,
        timeSlots: availableSlots,
        totalSlots: availableSlots.length,
        availableSlots: availableSlots.filter(slot => slot.available).length,
        blockedSlots: availableSlots.filter(slot => !slot.available).length
      };

    } catch (error) {
      console.error('Error getting psychologist availability:', error);
      throw error;
    }
  }

  /**
   * Check if a specific time slot is available
   */
  async isTimeSlotAvailable(psychologistId, date, time) {
    try {
      console.log(`🔍 isTimeSlotAvailable: Checking ${date} at ${time} for psychologist ${psychologistId}`);
      
      // Use the same data source as the frontend - the availability table
      // Use limit(1) instead of single() to handle cases where multiple records exist
      // Use supabaseAdmin to bypass RLS (backend service, proper auth already handled)
      const { data: availabilityRecords, error: availabilityError } = await supabaseAdmin
        .from('availability')
        .select('*')
        .eq('psychologist_id', psychologistId)
        .eq('date', date)
        .limit(1);

      // If there's a DB error, don't hard‑fail the slot – fall back to treating it as available.
      if (availabilityError) {
        console.error('Error fetching availability for isTimeSlotAvailable:', availabilityError);
        return true;
      }

      // Get first record if multiple exist (shouldn't happen, but handle gracefully)
      const availabilityData = availabilityRecords && availabilityRecords.length > 0 ? availabilityRecords[0] : null;
      
      if (availabilityRecords && availabilityRecords.length > 1) {
        console.warn(`⚠️ Multiple availability records found for psychologist ${psychologistId} on ${date}, using first one`);
      }

      // If there is no explicit availability record for this date, fall back to default behaviour:
      // the therapist profile calendar still shows default working hours (9–18), so we treat
      // the slot as potentially available here and let the conflict check on sessions handle collisions.
      if (!availabilityData) {
        return true;
      }

      // If there is an explicit record and the day is marked unavailable, respect that.
      if (!availabilityData.is_available) {
        return false;
      }

      // Convert time to 12-hour format for comparison (handle both 12-hour and 24-hour input)
      let timeToMatch = time;
      
      // Check if time is already in 12-hour format (contains AM/PM)
      const is12Hour = /AM|PM/i.test(time);
      
      if (!is12Hour && time.includes(':')) {
        // Convert 24-hour format to 12-hour format
        const [hour, minute] = time.split(':');
        const hourNum = parseInt(hour);
        const min = minute || '00';
        
        if (hourNum === 0) {
          timeToMatch = `12:${min} AM`;
        } else if (hourNum === 12) {
          timeToMatch = `12:${min} PM`;
        } else if (hourNum > 12) {
          timeToMatch = `${hourNum - 12}:${min} PM`;
        } else {
          timeToMatch = `${hourNum}:${min} AM`;
        }
      } else if (is12Hour) {
        // Already in 12-hour format, normalize spacing
        timeToMatch = time.trim().replace(/\s+/g, ' ');
      }

      // Check if the converted time slot exists in the time_slots array
      // Also check for format variations (with/without spaces, different casing)
      const timeSlots = availabilityData.time_slots || [];
      
      // Normalize time slots for comparison (remove extra spaces, normalize case)
      const normalizedTimeSlots = timeSlots.map(slot => 
        String(slot).trim().replace(/\s+/g, ' ')
      );
      const normalizedTimeToMatch = timeToMatch.trim().replace(/\s+/g, ' ');
      
      // Check exact match
      if (!normalizedTimeSlots.includes(normalizedTimeToMatch)) {
        // Also check case-insensitive match
        const lowerTimeSlots = normalizedTimeSlots.map(s => s.toLowerCase());
        const lowerTimeToMatch = normalizedTimeToMatch.toLowerCase();
        if (!lowerTimeSlots.includes(lowerTimeToMatch)) {
          console.log(`🔍 isTimeSlotAvailable result: ❌ Not available (not in availability)`);
          return false;
        }
      }

      // Recurring blocks (e.g. block every Sunday) - only this psychologist
      const recurringBlocks = await getRecurringBlocksForPsychologist(psychologistId);
      const dayOfWeek = getDayOfWeekFromDate(date);
      if (dayOfWeek != null && isSlotBlockedByRecurring(recurringBlocks, dayOfWeek, time, date)) {
        console.log(`🔍 isTimeSlotAvailable result: ❌ Not available (recurring block)`);
        return false;
      }

      const isAvailable = true;
      
      console.log(`🔍 isTimeSlotAvailable result: ${isAvailable ? '✅ Available' : '❌ Not available'}`);
      console.log(`   - Input time: ${time}`);
      console.log(`   - Converted to: ${timeToMatch}`);
      console.log(`   - Available slots: ${normalizedTimeSlots.join(', ')}`);
      
      return isAvailable;
    } catch (error) {
      console.error('Error checking time slot availability:', error);
      // On unexpected errors, don't block rescheduling entirely – let later conflict checks handle it.
      return true;
    }
  }

  /**
   * Get psychologist availability for a date range - USING AVAILABILITY TABLE + GOOGLE CALENDAR
   */
  async getPsychologistAvailabilityRange(psychologistId, startDate, endDate) {
    try {
      const startTime = Date.now();
      console.log(`🚀 Getting availability range for psychologist ${psychologistId} from ${startDate} to ${endDate}`);
      
      // Every read below needs only the id and the dates: all are sent now and read in the
      // original order (so a missing therapist or availability error surfaces as before).
      const availabilityP = early(supabaseAdmin
        .from('availability')
        .select('id, psychologist_id, date, time_slots, is_available')
        .eq('psychologist_id', psychologistId)
        .gte('date', startDate)
        .lte('date', endDate)
        .order('date', { ascending: true }));
      const bookedP = Promise.allSettled([
        supabaseAdmin
          .from('sessions')
          .select('scheduled_date, scheduled_time, status')
          .eq('psychologist_id', psychologistId)
          .gte('scheduled_date', startDate)
          .lte('scheduled_date', endDate)
          .in('status', ['booked', 'rescheduled', 'confirmed']),
        supabaseAdmin
          .from('assessment_sessions')
          .select('scheduled_date, scheduled_time, status')
          .eq('psychologist_id', psychologistId)
          .gte('scheduled_date', startDate)
          .lte('scheduled_date', endDate)
          .in('status', ['booked', 'reserved', 'rescheduled', 'reschedule_requested']) // Include reserved as they're also blocked
      ]);
      const recurringBlocksP = early(getRecurringBlocksForPsychologist(psychologistId));

      // Get psychologist details including Google Calendar credentials
      // Use supabaseAdmin to bypass RLS (backend service, proper auth already handled)
      const { data: psychologist, error: psychError } = await supabaseAdmin
        .from('psychologists')
        .select('id, first_name, last_name, google_calendar_credentials')
        .eq('id', psychologistId)
        .single();
      
      if (psychError || !psychologist) {
        throw new Error('Psychologist not found');
      }

      // SINGLE QUERY: Get availability from availability table (optimized - select only needed columns)
      const { data: availabilityData, error: availabilityError } = await late(availabilityP);
      
      if (availabilityError) {
        console.error('Error fetching availability:', availabilityError);
        throw availabilityError;
      }

      console.log(`📊 Found ${availabilityData.length} availability records in date range`);

      // Get all booked sessions in the date range to filter them out (optimized - parallel queries)
      // Check both regular therapy sessions and assessment sessions
      const [sessionsResult, assessmentSessionsResult] = await bookedP;

      const bookedSessions = sessionsResult.status === 'fulfilled' ? sessionsResult.value.data : null;
      const sessionsError = sessionsResult.status === 'fulfilled' ? sessionsResult.value.error : sessionsResult.reason;
      const bookedAssessmentSessions = assessmentSessionsResult.status === 'fulfilled' ? assessmentSessionsResult.value.data : null;
      const assessmentSessionsError = assessmentSessionsResult.status === 'fulfilled' ? assessmentSessionsResult.value.error : assessmentSessionsResult.reason;

      if (sessionsError) {
        console.error('Error fetching booked sessions:', sessionsError);
      }

      if (assessmentSessionsError) {
        console.error('Error fetching booked assessment sessions:', assessmentSessionsError);
      }

      // Combine both types of booked sessions
      const allBookedSessions = [
        ...(bookedSessions || []),
        ...(bookedAssessmentSessions || [])
      ];

      console.log(`🔒 Found ${bookedSessions?.length || 0} booked regular sessions and ${bookedAssessmentSessions?.length || 0} booked assessment sessions in date range`);

      // Recurring blocks (e.g. block every Sunday) - only this psychologist
      const recurringBlocks = await late(recurringBlocksP);

      // SKIP Google Calendar check entirely to prevent any blocking
      // The scheduled cron job (every 10 minutes) will handle syncing and updating the database
      // Availability will be shown from the database, which is updated by the background sync
      // This ensures the page loads instantly without any Google Calendar API calls
      let googleCalendarEvents = [];
      
      // REMOVED: Google Calendar real-time check - was causing page to hang
      // REMOVED: Background sync trigger - was causing infinite logs
      // The scheduled cron job (every 10 minutes) will handle all Google Calendar syncing
      // Users will see availability from the database, which is kept up-to-date by the cron job

      // Helper function to convert 24-hour format to 12-hour format
      const convertTo12Hour = (time24) => {
        // Handle if time is already in 12-hour format
        if (time24.includes('AM') || time24.includes('PM')) {
          return time24;
        }
        
        const [hours, minutes] = time24.split(':');
        const hour = parseInt(hours);
        const minute = minutes || '00';
        
        if (hour === 0) {
          return `12:${minute} AM`;
        } else if (hour < 12) {
          return `${hour}:${minute} AM`;
        } else if (hour === 12) {
          return `12:${minute} PM`;
        } else {
          return `${hour - 12}:${minute} PM`;
        }
      };

      // Create a map of booked sessions by date (convert to 12-hour format to match availability)
      // Store multiple format variations to ensure matching
      const bookedSlotsByDate = {};
      allBookedSessions.forEach(session => {
        if (!bookedSlotsByDate[session.scheduled_date]) {
          bookedSlotsByDate[session.scheduled_date] = new Set();
        }
        
        const time12Hour = convertTo12Hour(session.scheduled_time);
        if (time12Hour) {
          // Add multiple format variations for reliable matching
          bookedSlotsByDate[session.scheduled_date].add(time12Hour); // "9:00 PM"
          bookedSlotsByDate[session.scheduled_date].add(time12Hour.replace(' ', '')); // "9:00PM"
          // Also add with padded hour
          if (time12Hour.includes(':')) {
            const [hour, rest] = time12Hour.split(':');
            const paddedHour = hour.padStart(2, '0');
            bookedSlotsByDate[session.scheduled_date].add(`${paddedHour}:${rest}`); // "09:00 PM"
            bookedSlotsByDate[session.scheduled_date].add(`${paddedHour}:${rest.replace(' ', '')}`); // "09:00PM"
          }
          // Also add the original 24-hour format for matching
          const time24 = session.scheduled_time.substring(0, 5); // "21:00"
          bookedSlotsByDate[session.scheduled_date].add(time24);
        }
        
        const sessionType = session.status === 'reserved' ? 'assessment (reserved)' : 
                           bookedSessions?.some(s => s.id === session.id) ? 'regular therapy' : 'assessment';
        console.log(`   🚫 Blocked: ${session.scheduled_date} at ${session.scheduled_time} → ${time12Hour} (${session.status}, ${sessionType})`);
      });

      // Create a map of Google Calendar events by date
      const googleCalendarSlotsByDate = {};
      googleCalendarEvents.forEach(event => {
        const { dateStr } = istParts(event.start);
        
        if (!googleCalendarSlotsByDate[dateStr]) {
          googleCalendarSlotsByDate[dateStr] = new Set();
        }
        
        // Convert Google Calendar event time to 12-hour format
        const eventTime = istTimeOf(event.start); // HH:MM:SS
        const time12Hour = convertTo12Hour(eventTime);
        googleCalendarSlotsByDate[dateStr].add(time12Hour);
        console.log(`   📅 Google Calendar Blocked: ${dateStr} at ${time12Hour} (${event.title})`);
      });

      // Create availability for each date in range
      const availability = [];
      const currentDate = new Date(startDate);
      const end = new Date(endDate);
      
      while (currentDate <= end) {
        // Use local date formatting to avoid timezone conversion issues
        const year = currentDate.getFullYear();
        const month = String(currentDate.getMonth() + 1).padStart(2, '0');
        const day = String(currentDate.getDate()).padStart(2, '0');
        const dateStr = `${year}-${month}-${day}`;
        
        // Find availability record for this date
        const dayAvailability = availabilityData.find(avail => avail.date === dateStr);
        
        if (dayAvailability && dayAvailability.is_available) {
          // Use the time slots from availability table
          const timeSlots = dayAvailability.time_slots || [];
          const bookedSlots = bookedSlotsByDate[dateStr] || new Set();
          const googleCalendarSlots = googleCalendarSlotsByDate[dateStr] || new Set();
          
          // Create formatted time slots showing both available and blocked (including Google Calendar)
          // Use flexible matching to handle format variations
          const formattedTimeSlots = timeSlots.map(timeString => {
            const timeStr = typeof timeString === 'string' ? timeString.trim() : String(timeString).trim();
            const timeNormalized = timeStr.toLowerCase();
            
            // Check if this slot is booked (try multiple format variations)
            let isBooked = bookedSlots.has(timeStr);
            if (!isBooked) {
              // Try variations: with/without spaces, padded/unpadded hour
              isBooked = Array.from(bookedSlots).some(booked => {
                const bookedStr = String(booked).trim().toLowerCase();
                const timeNoSpace = timeNormalized.replace(/\s+/g, '');
                const bookedNoSpace = bookedStr.replace(/\s+/g, '');
                // Exact match
                if (timeNormalized === bookedStr || timeNoSpace === bookedNoSpace) return true;
                // Match time portion (e.g., "9:00" from "9:00 PM" or "21:00")
                const timeMatch = timeStr.match(/(\d{1,2}):(\d{2})/);
                const bookedMatch = String(booked).match(/(\d{1,2}):(\d{2})/);
                if (timeMatch && bookedMatch) {
                  // Convert both to 24-hour for comparison
                  const timeHour = parseInt(timeMatch[1], 10);
                  const timeMin = timeMatch[2];
                  const bookedHour = parseInt(bookedMatch[1], 10);
                  const bookedMin = bookedMatch[2];
                  
                  const timePeriod = timeStr.match(/(AM|PM)/i)?.[1]?.toUpperCase();
                  const bookedPeriod = String(booked).match(/(AM|PM)/i)?.[1]?.toUpperCase();
                  
                  let timeHour24 = timeHour;
                  let bookedHour24 = bookedHour;
                  
                  // Convert to 24-hour
                  if (timePeriod === 'PM' && timeHour !== 12) timeHour24 = timeHour + 12;
                  else if (timePeriod === 'AM' && timeHour === 12) timeHour24 = 0;
                  
                  if (bookedPeriod === 'PM' && bookedHour !== 12) bookedHour24 = bookedHour + 12;
                  else if (bookedPeriod === 'AM' && bookedHour === 12) bookedHour24 = 0;
                  
                  // If booked is already 24-hour (no period), use it directly
                  if (!bookedPeriod && bookedHour >= 0 && bookedHour <= 23) bookedHour24 = bookedHour;
                  
                  return timeHour24 === bookedHour24 && timeMin === bookedMin;
                }
                return false;
              });
            }
            
            const isGoogleCalendarBlocked = googleCalendarSlots.has(timeStr);
            const dayOfWeek = getDayOfWeekFromDate(dateStr);
            const isRecurringBlocked = dayOfWeek != null && isSlotBlockedByRecurring(recurringBlocks, dayOfWeek, timeString, dateStr);
            const isBlocked = isBooked || isGoogleCalendarBlocked || isRecurringBlocked;
            
            let reason = 'available';
            if (isBooked) reason = 'booked';
            else if (isGoogleCalendarBlocked) reason = 'google_calendar_blocked';
            else if (isRecurringBlocked) reason = 'recurring_block';
            
            return {
              time: timeString,
              available: !isBlocked,
              displayTime: timeString,
              status: reason,
              reason: reason
            };
          });
          
          const availableTimeSlots = formattedTimeSlots.filter(slot => slot.available);
          const blockedTimeSlots = formattedTimeSlots.filter(slot => !slot.available);
          
          // Debug: Log booked slots for this date
          const bookedForDate = bookedSlotsByDate[dateStr];
          if (bookedForDate && bookedForDate.size > 0) {
            console.log(`   🔍 Debug ${dateStr}: Booked slots in Set:`, Array.from(bookedForDate));
            console.log(`   🔍 Debug ${dateStr}: Available slots from DB:`, timeSlots);
            const blockedSlots = formattedTimeSlots.filter(s => !s.available);
            if (blockedSlots.length > 0) {
              console.log(`   🔍 Debug ${dateStr}: Blocked slots found:`, blockedSlots.map(s => s.time));
            } else {
              console.log(`   ⚠️  Debug ${dateStr}: No blocked slots found, but booked sessions exist!`);
            }
          }
          
          const dayData = {
            date: dateStr,
            psychologistId,
            timeSlots: formattedTimeSlots,
            totalSlots: timeSlots.length,
            availableSlots: availableTimeSlots.length,
            blockedSlots: blockedTimeSlots.length,
            googleCalendarBlocked: blockedTimeSlots.filter(slot => slot.reason === 'google_calendar_blocked').length
          };
          
          console.log(`📅 ${dateStr}: ${timeSlots.length} total, ${availableTimeSlots.length} available, ${dayData.blockedSlots} blocked (${dayData.googleCalendarBlocked} from Google Calendar)`);
          availability.push(dayData);
        } else {
          // No availability record - skip this date entirely
          // Only show dates that actually have availability records
          console.log(`📅 ${dateStr}: No availability record - skipping`);
          // Don't add this date to availability array
        }
        
        currentDate.setDate(currentDate.getDate() + 1);
      }
      
      const endTime = Date.now();
      console.log(`✅ Generated availability for ${availability.length} days in ${endTime - startTime}ms`);
      return availability;
      
    } catch (error) {
      console.error('Error getting availability range:', error);
      throw error;
    }
  }

  /**
   * Give an hour back to a therapist's day after its session was cancelled or moved away, but only
   * one that an older booking took out of it (koott-b before story 5.8 did that; now a booking
   * leaves the hours alone). It took it out when the hour belongs to the therapist's week and
   *   · the last thing written about it is that it was opened (slot_events), not closed; or
   *   · nothing was written about it, and it is a lone gap: the hours beside it are there. A lunch
   *     break or a closed afternoon stays as it is.
   * A day off, a day without hours and is_available are never touched.
   * @returns {Promise<boolean>} true when the hour is in the day
   */
  async restoreAvailabilitySlot(psychologistId, date, time) {
    try {
      const { toMinutes, toLabel, toTimeString } = require('./sessionSlots');
      const start = toMinutes(time);
      const ymd = String(date).slice(0, 10);
      if (start == null || ymd < require('./istDate').todayIst()) return false;
      for (let i = 0; i < 3; i += 1) {
        const { data, error } = await supabaseAdmin
          .from('availability').select('id, time_slots, is_available, updated_at')
          .eq('psychologist_id', psychologistId).eq('date', ymd).limit(1);
        if (error) throw error;
        const day = (data || [])[0];
        if (!day || day.is_available === false) return false;
        const hours = (day.time_slots || []).map(toMinutes).filter((m) => m != null).sort((a, b) => a - b);
        if (hours.includes(start)) return true;
        if (!hours.length) return false;

        const { loadPsychologistsForAvailability, slotsForDate } = require('./workingHours');
        const { getRecurringBlocksForPsychologist, filterSlotsByRecurringBlocks } = require('./recurringBlocksHelper');
        const [therapist] = await loadPsychologistsForAvailability(psychologistId);
        if (!therapist) return false;
        const week = filterSlotsByRecurringBlocks(slotsForDate(therapist, ymd), ymd, await getRecurringBlocksForPsychologist(psychologistId)).map(toMinutes);
        if (!week.includes(start)) return false;
        const { data: events, error: eventsError } = await supabaseAdmin
          .from('slot_events').select('event').eq('psychologist_id', psychologistId).eq('slot_date', ymd).eq('slot_time', toTimeString(start))
          .in('event', ['created', 'opened', 'closed']).order('occurred_at', { ascending: false }).limit(1);
        if (eventsError && !require('./schemaReady').isMissing(eventsError)) throw eventsError;
        const last = (events || [])[0]?.event;
        const step = hours.some((m, n) => n > 0 && m - hours[n - 1] === 15) ? 15 : 60;
        if (last ? last === 'closed' : !(hours.includes(start - step) && hours.includes(start + step))) return false;

        const same = supabaseAdmin.from('availability')
          .update({ time_slots: [...day.time_slots, toLabel(start)], updated_at: new Date().toISOString() }).eq('id', day.id);
        const { data: saved, error: updateError } = await (day.updated_at ? same.eq('updated_at', day.updated_at) : same).select('id');
        if (updateError) throw updateError;
        if (saved?.length) return true;
        // The day was changed in between: read it again.
      }
      return false;
    } catch (error) {
      console.error('Error restoring availability slot:', error);
      return false;
    }
  }

  /**
   * Get psychologist's working hours and preferences
   */
  async getPsychologistWorkingHours(psychologistId) {
    try {
      // Default working hours (can be customized per psychologist)
      return {
        startHour: 9, // 9 AM
        endHour: 18, // 6 PM
        slotDuration: 60, // 60 minutes
        workingDays: [1, 2, 3, 4, 5], // Monday to Friday
        timezone: 'Asia/Kolkata'
      };
    } catch (error) {
      console.error('Error getting working hours:', error);
      // Return default working hours
      return {
        startHour: 9,
        endHour: 18,
        slotDuration: 60,
        workingDays: [1, 2, 3, 4, 5],
        timezone: 'Asia/Kolkata'
      };
    }
  }
}

module.exports = new AvailabilityCalendarService();
