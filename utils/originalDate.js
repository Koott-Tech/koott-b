/**
 * The date a session had before its first move (sessions.original_scheduled_date), by one rule for
 * the staff edit and the staff transfer. A client's own move records it the same way
 * (clientController.rescheduleSession). Finance counts a session in the month of this date.
 *
 * It is recorded when a session that takes place gets another date: it was live before the save
 * (also when the same save ends it), or the save brings it back. A date put right on a no-show, a
 * cancelled or a refunded session is no move. A stored date is never replaced.
 */
/** Moving a session with one of these statuses makes it 'rescheduled', when no status is sent. */
const LIVE_STATUSES = ['booked', 'rescheduled', 'reschedule_requested', 'scheduled', 'confirmed'];
const takesPlace = (status) => [...LIVE_STATUSES, 'pending'].includes(String(status || '').toLowerCase());

/** The date to record with this save, or null for none. newDate: 'YYYY-MM-DD', as it is saved. */
function originalDateOf(session, newDate, statusAfter) {
  if (session.original_scheduled_date || !session.scheduled_date || !newDate || newDate === session.scheduled_date) return null;
  return takesPlace(session.status) || takesPlace(statusAfter) ? session.scheduled_date : null;
}

module.exports = { LIVE_STATUSES, originalDateOf };
