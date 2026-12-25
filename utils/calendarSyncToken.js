/**
 * Google tells of a calendar event once, and after that only when it changes. So its sync token is good
 * only for the rules it was kept under: count SYNC_RULES up when an event closes other hours than before
 * (closesOnlyEnds in googleCalendarService.js), and each calendar is read whole once more. A token that
 * came from the old system has no number, so the first sync here reads everything too.
 */
const SYNC_RULES = 2;

/** The token to go on from, or null: read all. */
const keptToken = (credentials) => (credentials?.syncRules === SYNC_RULES && credentials.syncToken) || null;

module.exports = { SYNC_RULES, keptToken };
