/**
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

module.exports = { isPublicHoliday };
