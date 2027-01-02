const { body, validationResult } = require('express-validator');
const { emailField } = require('./emailAddress');

// Validation result handler
const handleValidationErrors = (req, res, next) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return res.status(400).json({
      error: 'Validation Error',
      message: 'Please check your input',
      details: errors.array()
    });
  }
  next();
};

// Client registration validation (only clients can register)
const validateClientRegistration = [
  emailField('email', 'Please provide a valid email address'),
  body('password')
    .isLength({ min: 6 })
    .withMessage('Password must be at least 6 characters long'),
  body('role')
    .optional()
    .equals('client')
    .withMessage('Only client accounts can be created through public registration'),
  handleValidationErrors
];

// User login validation
const validateUserLogin = [
  emailField('email', 'Please provide a valid email address'),
  body('password')
    .notEmpty()
    .withMessage('Password is required'),
  handleValidationErrors
];

// Client profile validation
// Partial update, only the fields that are
// actually sent are checked. The account screen saves one setting at a time — a time
// zone, a language, a reminder switch — and required first_name/phone_number made every
// one of those saves fail with "First name must be between 1 and 50 characters".
const validateClientProfile = [
  body('first_name')
    .optional()
    .trim()
    .isLength({ min: 1, max: 50 })
    .withMessage('First name must be between 1 and 50 characters'),
  body('last_name')
    .optional({ nullable: true, checkFalsy: true })
    .trim()
    .isLength({ max: 50 })
    .withMessage('Last name must be at most 50 characters'),
  body('phone_number')
    .optional()
    .matches(/^\+?[\d\s\-\(\)]+$/)
    .withMessage('Please provide a valid phone number'),
  body('preferred_language')
    .optional({ nullable: true, checkFalsy: true })
    .isIn(['Malayalam', 'English', 'Hindi', 'Tamil'])
    .withMessage('Please choose one of the languages offered'),
  body('time_zone')
    .optional({ nullable: true, checkFalsy: true })
    .isLength({ max: 64 })
    .withMessage('That time zone is not one we recognise'),
  // Child fields removed — not part of Koott therapy platform.
  // Any child_name/child_age in the request body is silently ignored downstream.
  handleValidationErrors
];

// Package validation
const validatePackage = [
  body('package_type')
    .isIn(['individual', 'package_2', 'package_4'])
    .withMessage('Invalid package type'),
  body('price')
    .isFloat({ min: 0 })
    .withMessage('Price must be a positive number'),
  body('description')
    .optional()
    .trim()
    .isLength({ max: 500 })
    .withMessage('Description must not exceed 500 characters'),
  handleValidationErrors
];

// Session booking validation
const validateSessionBooking = [
  body('psychologist_id')
    .isUUID()
    .withMessage('Invalid psychologist ID'),
  body('package_id')
    .isUUID()
    .withMessage('Invalid package ID'),
  body('scheduled_date')
    .isISO8601()
    .withMessage('Invalid date format'),
  body('scheduled_time')
    .matches(/^([01]?[0-9]|2[0-3]):[0-5][0-9]$/)
    .withMessage('Invalid time format (HH:MM)'),
  handleValidationErrors
];

// Session update validation
const validateSessionUpdate = [
  body('status')
    .optional()
    .isIn(['booked', 'noshow', 'rescheduled', 'canceled', 'completed'])
    .withMessage('Invalid session status'),
  body('feedback')
    .optional()
    .trim()
    .isLength({ max: 1000 })
    .withMessage('Feedback must not exceed 1000 characters'),
  body('session_summary')
    .optional()
    .trim()
    .isLength({ max: 2000 })
    .withMessage('Session summary must not exceed 2000 characters'),
  body('session_notes')
    .optional()
    .trim()
    .isLength({ max: 5000 })
    .withMessage('Session notes must not exceed 5000 characters'),
  handleValidationErrors
];

// Availability validation
const validateAvailability = [
  body('date')
    .isISO8601()
    .withMessage('Invalid date format'),
  body('time_slots')
    .isArray({ min: 1 })
    .withMessage('At least one time slot is required'),
  body('time_slots.*')
    .matches(/^([01]?[0-9]|2[0-3]):[0-5][0-9]$/)
    .withMessage('Invalid time slot format (HH:MM)'),
  handleValidationErrors
];

// PUT: the hours of the page (time_slots), or only what changes (add, remove)
const { hourOf } = require('./dayHours');
const validateAvailabilityChange = [
  body('date')
    .isISO8601()
    .withMessage('Invalid date format')
    .matches(/^\d{4}-\d{2}-\d{2}/)
    .withMessage('Invalid date format'),
  body().custom((change) => {
    const { time_slots, add, remove } = change || {};
    if (add === undefined && remove === undefined) {
      if (!Array.isArray(time_slots) || !time_slots.length) throw new Error('At least one time slot is required');
      if (!time_slots.every((slot) => /^([01]?[0-9]|2[0-3]):[0-5][0-9]$/.test(slot))) throw new Error('Invalid time slot format (HH:MM)');
      return true;
    }
    if (time_slots !== undefined) throw new Error('Send either time_slots, or add and remove');
    const lists = [add, remove].filter((list) => list !== undefined);
    if (!lists.every((list) => Array.isArray(list) && list.every((slot) => typeof slot === 'string' && hourOf(slot)))) throw new Error('add and remove are lists of times (HH:MM)');
    const removed = new Set((remove || []).map(hourOf));
    if ((add || []).some((slot) => removed.has(hourOf(slot)))) throw new Error('An hour cannot be added and removed at once');
    return true;
  }),
  handleValidationErrors
];

module.exports = {
  handleValidationErrors,
  validateClientRegistration,
  validateUserLogin,
  validateClientProfile,
  validatePackage,
  validateSessionBooking,
  validateSessionUpdate,
  validateAvailability,
  validateAvailabilityChange
};
