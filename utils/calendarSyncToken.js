/**
 * Google tells of a calendar event once, and after that only when it changes. So its sync token is good
 * only for the rules it was kept under: count SYNC_RULES up when an event closes other hours than before
 * (closesOnlyEnds in googleCalendarService.js), and each calendar is read whole once more. A token that
 * came from the old system has no number, so the first sync here reads everything too.
 */
const SYNC_RULES = 2;

/** The token to go on from, or null: read all. */
const keptToken = (credentials) => (credentials?.syncRules === SYNC_RULES && credentials.syncToken) || null;

/**
 * closedDaysSince: when a sync with live jobs on had first read this calendar whole and written its closed
 * days down (story 5.12). Until then a day that it closes is quiet (utils/closedDays.js). It does not hang
 * on Google's token, which may never come. It lies with the login, so connecting again wipes it; code
 * that saves the login anew takes it along with keptMark.
 */
const readBefore = (credentials) => Boolean(credentials?.closedDaysSince);
const keptMark = (credentials) => (readBefore(credentials) ? { closedDaysSince: credentials.closedDaysSince } : {});

module.exports = { SYNC_RULES, keptToken, readBefore, keptMark };
