/**
 * The calendar event's own id for a session at one time with one therapist. Google takes an id only
 * once, so making the event again finds the first one (utils/meetLinkService.js, insertEvent). Its
 * letters are Google's: a to v and digits.
 */
const crypto = require('crypto');

function eventIdOf({ id, psychologist_id: therapist, scheduled_date: date, scheduled_time: time }) {
  const what = [id, therapist, String(date).slice(0, 10), String(time).slice(0, 5)].join('|');
  return `koott${crypto.createHash('sha256').update(what).digest('hex').slice(0, 40)}`;
}

module.exports = { eventIdOf };
