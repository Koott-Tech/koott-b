/**
 * What stands in a calendar and closes no hours.
 *
 * Public holidays that somebody typed or copied into a therapist's calendar close no hours: Koott works
 * on them. They are known by a word in the title. A busy event of more than one day is the therapist's
 * own leave, whatever it is called ("Family holiday, 5 days"), and closes its days as any other.
 */
const WORDS = /holiday|festival|celebration|observance/i;
const DAY = 24 * 60 * 60 * 1000;

/** A busy slot of utils/googleCalendarService.js. `onlyEnds`: marked free, or declined. */
function isPublicHoliday({ title, start, end, onlyEnds }) {
  return WORDS.test(title || '') && !(!onlyEnds && new Date(end) - new Date(start) > DAY);
}

/**
 * A friend's birthday and "working from home" are entries of Google's own kinds and no appointments: they
 * close nothing. The type has to be asked for (EVENT_LIST_FIELDS). An event without one closes as any other.
 */
const NO_APPOINTMENTS = ['birthday', 'workingLocation'];
const isAppointment = (event) => !NO_APPOINTMENTS.includes(event?.eventType);

module.exports = { isPublicHoliday, isAppointment };
