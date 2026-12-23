const express = require('express');
const router = express.Router();
const availabilityController = require('../controllers/availabilityController');
const { authenticateToken } = require('../middleware/auth');
const { ADMINS, ADMIN_ROUTE_RULES } = require('../utils/staffRoles');
const { fail } = require('../utils/envelope');
const { hiddenAsUnknown } = require('../utils/shownOnSite');

// Reading, for anyone signed in: a therapist who is not shown on koott.in is answered as unknown,
// except to staff and to that therapist's own clients (story 2.4).
const shownOrOwn = hiddenAsUnknown('psychologist_id', 'query');

// Who may change a therapist's availability (story 12.2, requirement 2; SB-06; AD-12): the
// therapist themselves, or staff whose job it is: admins plus the roles of utils/staffRoles'
// "Therapist availability" area (HR and operations today), as on the admin calendar screens.
const AVAILABILITY_STAFF_ROLES = [...new Set([
  ...ADMINS,
  ...ADMIN_ROUTE_RULES.filter((r) => r.area === 'Therapist availability').flatMap((r) => r.roles),
])];

const NOT_YOURS = 'You can only change your own availability.';

/** The four writes: a therapist or availability staff; anyone else 403, nothing changed. */
const therapistOrStaff = (req, res, next) => {
  const role = req.user?.role;
  if (role === 'psychologist' || AVAILABILITY_STAFF_ROLES.includes(role)) return next();
  return fail(res, 403, 'Your role does not have access to this.', 'FORBIDDEN');
};

/**
 * A therapist acts only for themselves: psychologist_id is their login's, never the body's.
 * Naming another therapist answers 403; leaving it out acts for themselves. Staff name the
 * therapist in the body, as before. (DELETE checks the row's therapist in the controller.)
 */
const ownTherapist = (req, res, next) => {
  if (req.user?.role !== 'psychologist') return next();
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const named = body.psychologist_id;
  if (named != null && named !== '' && String(named) !== String(req.user.id)) {
    return fail(res, 403, NOT_YOURS, 'NOT_YOUR_AVAILABILITY');
  }
  req.body = { ...body, psychologist_id: req.user.id };
  return next();
};

// Google Calendar integration routes

/**
 * POST /api/availability/sync-google-calendar
 * Sync Google Calendar events and block conflicting times
 */
router.post('/sync-google-calendar', authenticateToken, therapistOrStaff, ownTherapist, availabilityController.syncGoogleCalendar);

/**
 * GET /api/availability/google-calendar-busy-times
 * When one therapist is busy in Google Calendar: { start, end } per period, at most 14 days,
 * to any signed-in user (the booking pages check for a clash). Never what the event is.
 */
router.get('/google-calendar-busy-times', authenticateToken, shownOrOwn, availabilityController.getGoogleCalendarBusyTimes);

/**
 * POST /api/availability/set
 * Set psychologist availability (with Google Calendar conflict checking)
 */
router.post('/set', authenticateToken, therapistOrStaff, ownTherapist, availabilityController.setAvailability);

/**
 * GET /api/availability/get
 * Get psychologist availability
 */
router.get('/get', authenticateToken, shownOrOwn, availabilityController.getAvailability);

/**
 * GET /api/availability/time-slots
 * Get available time slots for a specific date
 */
router.get('/time-slots', authenticateToken, shownOrOwn, availabilityController.getAvailableTimeSlots);

/**
 * DELETE /api/availability/:availabilityId
 * Delete availability
 */
router.delete('/:availabilityId', authenticateToken, therapistOrStaff, availabilityController.deleteAvailability);

/**
 * POST /api/availability/bulk-set
 * Set bulk availability for multiple dates
 */
router.post('/bulk-set', authenticateToken, therapistOrStaff, ownTherapist, availabilityController.setBulkAvailability);

module.exports = router;
module.exports.AVAILABILITY_STAFF_ROLES = AVAILABILITY_STAFF_ROLES;
