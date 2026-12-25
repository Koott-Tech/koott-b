const env = require('../config/env');
const { google } = require('googleapis');
const { OAuth2Client } = require('google-auth-library');
const { isPublicHoliday, isAppointment } = require('./publicHoliday');
const { keptToken } = require('./calendarSyncToken');

/**
 * The parts of a Google Calendar event koott-b reads (story 13.4c; production fix 5637cd9).
 * events.list sends the whole event resource unless asked for less (names and addresses, reminders,
 * organizer, recurrence, iCalUID...), up to 2,500 events per therapist per sync.
 *
 *   id, status, summary, description, location, start, end, conferenceData   getBusyTimeSlots
 *   updated                                    change ordering
 *   hangoutLink                                Google's Meet link field (getBusyTimeSlots reads
 *                                              event.hangoutsLink, which Google never sends; left
 *                                              as it is so the link it uses does not change)
 *   creator/email, extendedProperties/private, source/title   adminController's "is this ours?"
 *   transparency, attendees(self,responseStatus)   closesOnlyEnds below. Never an attendee's name,
 *                                              address or comment: those are clients'
 *   eventType                                  isAppointment (publicHoliday.js)
 *   recurringEventId                           closedDays.js: one that repeats is told about once
 *   nextSyncToken, nextPageToken               incremental sync
 *
 * A field a reader needs must be added here, or it arrives undefined. A name Google does not
 * know makes the call fail with 400.
 */
const EVENT_LIST_FIELDS = [
  'nextSyncToken',
  'nextPageToken',
  `items(${[
    'id', 'status', 'summary', 'description', 'location', 'start', 'end', 'updated',
    'hangoutLink', 'conferenceData', 'creator/email', 'extendedProperties/private', 'source/title',
    'transparency', 'attendees(self,responseStatus)', 'eventType',
    'recurringEventId',
  ].join(',')})`,
].join(',');

/**
 * A declined invitation, or an event with times that is marked free, closes what it always closed: its
 * first and its last day, never the days between. Everything else closes every day it covers, whole days
 * marked free too: Google marks them so by itself, so a leave looks like that (the owner, 25 December
 * 2026). This is the only place that decides it; `onlyEnds` on the busy slot carries it to all who
 * close or hide hours.
 */
function closesOnlyEnds(event) {
  if ((event.attendees || []).some((a) => a.self && a.responseStatus === 'declined')) return true;
  return event.transparency === 'transparent' && !event.start?.date;
}

/** An event without its times, for the therapist or staff, who can find it by this. Never for a log: it has the title. */
function tellUntimed(events) {
  const { fmtIst, istDayOf } = require('./istDate');
  const named = events.slice(0, 3).map((e) => {
    const day = [e.start, e.end].map((t) => istDayOf(t?.dateTime || t?.date)).find(Boolean);
    return `${e.summary ? `"${e.summary}"` : 'an event without a title'} (${day ? fmtIst(day) : 'no day given'})`;
  });
  const more = events.length - named.length;
  return `The Google Calendar has no start or end for ${named.join(', ')}${more ? ` and ${more} more` : ''}. Please correct or delete it there.`;
}

/**
 * Did Google refuse for good, so that only connecting the calendar again helps? No permission, no such
 * calendar, a connection that was taken back or has run out. A quota, a fault at Google or no answer
 * passes by itself. Google says "403" for a quota too.
 */
function hasToBeConnectedAgain(error) {
  const status = Number(error.response?.status ?? error.code ?? error.status);
  const said = [error.message, ...[error.errors, error.response?.data?.error?.errors].flat().map((e) => e?.reason)].join(' ');
  if (/rate ?limit|quota|limit ?exceeded/i.test(said)) return false;
  return [401, 403, 404].includes(status) || /reconnect|refresh failed|invalid_grant|no refresh token/i.test(said);
}

class GoogleCalendarService {
  constructor() {
    this.calendar = google.calendar({ version: 'v3' });
  }

  /**
   * Create OAuth2 client for psychologist
   * @param {Object} credentials - Psychologist's Google OAuth credentials
   * @returns {OAuth2Client}
   */
  createOAuthClient(credentials) {
    const oauth2Client = new OAuth2Client(
      env.GOOGLE_CLIENT_ID,
      env.GOOGLE_CLIENT_SECRET,
      env.GOOGLE_REDIRECT_URI
    );

    oauth2Client.setCredentials({
      access_token: credentials.access_token,
      refresh_token: credentials.refresh_token,
      scope: credentials.scope
    });

    return oauth2Client;
  }

  /**
   * Fetch calendar events for a specific time range
   * @param {Object} credentials - Psychologist's Google OAuth credentials
   * @param {string} calendarId - Calendar ID (default: 'primary')
   * @param {Date} timeMin - Start time
   * @param {Date} timeMax - End time
   * @param {string} syncToken - Optional sync token for incremental sync
   * @param {number} retryCount - Internal retry counter (prevents infinite recursion)
   * @returns {Promise<Object>} Object with events array and nextSyncToken
   */
  async getCalendarEvents(credentials, calendarId = 'primary', timeMin, timeMax, syncToken = null, retryCount = 0) {
    try {
      const oauth2Client = this.createOAuthClient(credentials);
      
      const requestParams = {
        auth: oauth2Client,
        calendarId: calendarId,
        singleEvents: true,
        orderBy: 'startTime',
        showDeleted: true, // Include deleted events when using sync token
        maxResults: 2500,
        fields: EVENT_LIST_FIELDS, // only what koott-b reads (above)
      };

      // If syncToken provided, use incremental sync (only changes)
      if (syncToken) {
        requestParams.syncToken = syncToken;
        delete requestParams.orderBy; // Google answers 400 to an order together with a sync token
      } else {
        // Full sync: use time range
        requestParams.timeMin = timeMin.toISOString();
        requestParams.timeMax = timeMax.toISOString();
        requestParams.showDeleted = false;
      }
      
      const response = await this.calendar.events.list(requestParams);

      return {
        events: (response.data.items || []).filter(isAppointment),
        nextSyncToken: response.data.nextSyncToken || null
      };
    } catch (error) {
      console.error('Error fetching calendar events:', error);
      
      // The sync token has expired (410), or Google does not take it with this request (400): read all.
      if (syncToken && [400, 410].includes(Number(error.code))) {
        console.warn(`⚠️ Google refused the sync token (${error.code}), falling back to full sync`);
        // Validate and normalize timeMin/timeMax before retry
        const safeTimeMin = timeMin && timeMin instanceof Date ? timeMin : new Date(Date.now() - 365 * 24 * 60 * 60 * 1000); // 1 year ago
        const safeTimeMax = timeMax && timeMax instanceof Date ? timeMax : new Date(); // Now
        // Retry without sync token (full sync)
        return this.getCalendarEvents(credentials, calendarId, safeTimeMin, safeTimeMax, null, retryCount);
      }
      
      // Handle token refresh if needed (with retry guard)
      if (error.code === 401) {
        if (retryCount >= 1) {
          // Already retried once - prevent infinite recursion
          console.error('❌ Token refresh retry limit reached, aborting');
          throw new Error('Token refresh failed after retry');
        }
        const updatedCredentials = await this.refreshAccessToken(credentials);
        // Retry the request with refreshed credentials
        return this.getCalendarEvents(updatedCredentials, calendarId, timeMin, timeMax, syncToken, retryCount + 1);
      }
      
      throw error;
    }
  }

  /**
   * Refresh access token if expired
   * @param {Object} credentials - Psychologist's Google OAuth credentials
   * @returns {Promise<Object>} Updated credentials
   */
  async refreshAccessToken(credentials) {
    try {
      const oauth2Client = this.createOAuthClient(credentials);
      const { credentials: newCredentials } = await oauth2Client.refreshAccessToken();
      
      // Validate that newCredentials exists and has access_token
      if (!newCredentials || !newCredentials.access_token) {
        throw new Error('Token refresh returned invalid credentials');
      }
      
      return {
        ...credentials,
        access_token: newCredentials.access_token,
        refresh_token: newCredentials.refresh_token || credentials.refresh_token,
        expiry_date: newCredentials.expiry_date || credentials.expiry_date
      };
    } catch (error) {
      console.error('Error refreshing access token:', error);
      
      // Handle specific token expiration errors
      if (error.message && error.message.includes('invalid_grant')) {
        console.error('🚨 Google Calendar refresh token has expired or been revoked');
        console.error('💡 The psychologist needs to reconnect their Google Calendar');
        throw new Error('Google Calendar connection has expired. Please reconnect your Google Calendar in settings.');
      }
      
      throw error;
    }
  }

  /**
   * Check if a specific time slot conflicts with existing calendar events
   * @param {Object} credentials - Psychologist's Google OAuth credentials
   * @param {Date} startTime - Session start time
   * @param {Date} endTime - Session end time
   * @param {string} calendarId - Calendar ID (default: 'primary')
   * @returns {Promise<boolean>} True if there's a conflict
   */
  async hasTimeConflict(credentials, startTime, endTime, calendarId = 'primary') {
    try {
      const events = await this.getCalendarEvents(credentials, calendarId, startTime, endTime);
      
      return events.some(event => {
        const eventStart = new Date(event.start.dateTime || event.start.date);
        const eventEnd = new Date(event.end.dateTime || event.end.date);
        
        // Check for overlap
        return (startTime < eventEnd && endTime > eventStart);
      });
    } catch (error) {
      console.error('Error checking time conflict:', error);
      // If we can't check, assume no conflict to avoid blocking legitimate bookings
      return false;
    }
  }

  /**
   * Get all busy time slots for a date range
   * @param {Object} credentials - Psychologist's Google OAuth credentials
   * @param {Date} timeMin - Start time
   * @param {Date} timeMax - End time
   * @param {string} calendarId - Calendar ID (default: 'primary')
   * @param {string} syncToken - Optional sync token for incremental sync
   * @returns {Promise<Object>} Object with busySlots array and nextSyncToken
   */
  async getBusyTimeSlots(credentials, timeMin, timeMax, calendarId = 'primary', syncToken = null) {
    try {
      const result = await this.getCalendarEvents(credentials, calendarId, timeMin, timeMax, syncToken);
      // A deleted event may come without its times. Any other without them: nobody knows what it takes.
      const events = result.events.filter((event) => event.status !== 'cancelled' || (event.start && event.end));
      // A whole day is that day in India; one that closes only its ends is read from 05:30 to 05:30, as always
      const at = (time, event) => new Date(time?.dateTime || (closesOnlyEnds(event) ? time?.date : `${time?.date}T00:00:00+05:30`));
      const isTimed = (event) => at(event.start, event) <= at(event.end, event);
      const timed = events.filter(isTimed);
      const untimed = events.filter((event) => !isTimed(event));

      const busySlots = timed.map(event => ({
        start: at(event.start, event),
        end: at(event.end, event),
        allDay: !event.start.dateTime,
        onlyEnds: closesOnlyEnds(event),
        title: event.summary || 'Busy',
        source: 'google_calendar',
        eventId: event.id,
        repeats: Boolean(event.recurringEventId),
        seriesId: event.recurringEventId || null, // the same for all repeats of one event
        hangoutsLink: event.hangoutsLink || null, // Google Meet link
        conferenceData: event.conferenceData || null, // Conference data (includes Meet links)
        location: event.location || null,
        description: event.description || null,
        status: event.status || null // 'confirmed', 'cancelled', etc.
      }));
      
      return {
        busySlots: busySlots,
        nextSyncToken: result.nextSyncToken,
        ...(untimed.length && { failed: 'failed', reason: `${untimed.length} event(s) in the calendar have no start or end`, forPeople: tellUntimed(untimed) })
      };
    } catch (error) {
      console.error('Error getting busy time slots:', error);
      return {
        busySlots: [],
        nextSyncToken: null,
        // Whoever saves something by it has to know that nothing was read
        failed: hasToBeConnectedAgain(error) ? 'disconnected' : 'failed',
        reason: error.message
      };
    }
  }

  /**
   * Sync calendar events and update psychologist's blocked times
   * @param {Object} psychologist - Psychologist object with Google credentials
   * @param {Date} startDate - Start date for sync
   * @param {Date} endDate - End date for sync
   * @returns {Promise<Object>} Sync result
   */
  /**
   * Sync calendar events and update psychologist's blocked times
   * Uses incremental sync with sync tokens for efficiency
   * @param {Object} psychologist - Psychologist object with Google credentials
   * @param {Date} startDate - Start date for sync (used for full sync only)
   * @param {Date} endDate - End date for sync (used for full sync only)
   * @param {string} syncToken - Optional sync token for incremental sync
   * @returns {Promise<Object>} Sync result with nextSyncToken
   */
  async syncCalendarEvents(psychologist, startDate, endDate, syncToken = keptToken(psychologist.google_calendar_credentials)) {
    try {
      if (!psychologist.google_calendar_credentials) {
        throw new Error('Psychologist has no Google Calendar credentials');
      }

      // Read before the calendar: a block that goes meanwhile is known when its event is still answered
      const { getRecurringBlocksForPsychologist, withOwnBlocks } = require('./recurringBlocksHelper');
      const blocks = await getRecurringBlocksForPsychologist(psychologist.id);

      const result = await this.getBusyTimeSlots(
        psychologist.google_calendar_credentials,
        startDate,
        endDate,
        'primary',
        syncToken
      );

      const busySlots = withOwnBlocks(result.busySlots, blocks);
      const nextSyncToken = result.nextSyncToken;

      // Filter logic:
      // 1. Block ALL events in Google Calendar (system events, external events, etc.)
      //    - If an event corresponds to a session in our database, it's already blocked by the session
      //    - If an event doesn't correspond to a session, it should still block (orphaned system event or external event)
      // 2. Exclude only public holidays
      // 3. Exclude cancelled/deleted events
      const externalEvents = busySlots.filter(slot => {
        // Skip cancelled or deleted events
        if (slot.status === 'cancelled') {
          return false;
        }

        // Everything else blocks. An appointment of our own is blocked by its session as well
        return !isPublicHoliday(slot);
      });

      // Failed, wholly or for some events: the events that could be read are answered all the same, and
      // the next sync starts where this one did
      return {
        success: !result.failed,
        // needsPerson: only the therapist can put it right (connect again, or give an event its times)
        ...(result.failed && { error: result.reason, forPeople: result.forPeople, needsPerson: result.failed === 'disconnected' || Boolean(result.forPeople) }),
        externalEvents: externalEvents,
        totalEvents: busySlots.length,
        syncedAt: new Date(),
        nextSyncToken: result.failed ? null : nextSyncToken,
        isIncremental: !!syncToken // Indicates if this was an incremental sync
      };
    } catch (error) {
      console.error('Error syncing calendar events:', error);
      return {
        success: false,
        error: error.message,
        externalEvents: [],
        totalEvents: 0,
        syncedAt: new Date(),
        nextSyncToken: null,
        isIncremental: false
      };
    }
  }
}

module.exports = new GoogleCalendarService();
