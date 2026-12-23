const express = require('express');
const router = express.Router();
const emailVerificationService = require('../utils/emailVerificationService');
const { successResponse, errorResponse } = require('../utils/helpers');
const { body, validationResult } = require('express-validator');
const { authenticateToken, requireAdmin } = require('../middleware/auth');
const logger = require('../utils/logger');
const { createEmailAddressLimiter } = require('../middleware/security');
const { emailField } = require('../utils/emailAddress');

/**
 * Sends per address (story 10.5, requirement 4; SB-18): 3 per 15 minutes across IPs,
 * send-otp and resend-otp together, the address lower-cased and trimmed. It runs after the
 * validation below, so a refused request spends none of an address's sends (server.js's
 * per-IP limit, 10 per 15 minutes across addresses, still counts it).
 */
const emailAddressLimiter = createEmailAddressLimiter();

/** Today's validation answer, as a step before the address limit. */
const rejectInvalid = (req, res, next) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return res.status(400).json(
      errorResponse('Validation failed', errors.array())
    );
  }
  return next();
};

/**
 * The public routes serve the registration flow only (story 10.5, requirement 2; SB-18).
 * The password-reset code is sent by POST /api/auth/forgot-password (clients only) and
 * checked by POST /api/auth/reset-password; no email-change screen exists. So
 * password_reset and email_change are refused here with the validation error they always
 * got for an unknown type ('Invalid verification type'): no email, no row.
 */
const PUBLIC_TYPES = ['registration'];
const verificationType = () => body('verification_type').optional().isIn(PUBLIC_TYPES).withMessage('Invalid verification type');

/**
 * POST /api/email-verification/send-otp
 * Send OTP to email for verification
 */
router.post('/send-otp', [
  emailField('email', 'Valid email is required'),
  verificationType(),
  body('user_role').optional().isIn(['client', 'psychologist', 'admin']).withMessage('Invalid user role')
], rejectInvalid, emailAddressLimiter, async (req, res) => {
  try {
    const { email, verification_type = 'registration', user_role = 'client' } = req.body;

    // Send OTP
    const result = await emailVerificationService.sendOTP(email, verification_type, user_role);

    if (!result.success) {
      return res.status(400).json(
        errorResponse(result.message, result.error)
      );
    }

    res.json(
      successResponse(result.data, result.message)
    );

  } catch (error) {
    logger.error({ event: 'email-code.send-route-failed', err: error }, 'Email code send failed');
    res.status(500).json(
      errorResponse('Internal server error while sending OTP')
    );
  }
});

/**
 * POST /api/email-verification/verify-otp
 * Verify OTP code
 */
router.post('/verify-otp', [
  emailField('email', 'Valid email is required'),
  body('otp').isLength({ min: 6, max: 6 }).isNumeric().withMessage('Valid 6-digit OTP is required'),
  verificationType()
], async (req, res) => {
  try {
    // Validate input
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json(
        errorResponse('Validation failed', errors.array())
      );
    }

    const { email, otp, verification_type = 'registration' } = req.body;

    // Verify OTP
    const result = await emailVerificationService.verifyOTP(email, otp, verification_type);

    if (!result.success) {
      return res.status(400).json(
        errorResponse(result.message, result.error, result.attemptsLeft ? { attemptsLeft: result.attemptsLeft } : undefined)
      );
    }

    res.json(
      successResponse(result.data, result.message)
    );

  } catch (error) {
    logger.error({ event: 'email-code.verify-route-failed', err: error }, 'Email code check failed');
    res.status(500).json(
      errorResponse('Internal server error while verifying OTP')
    );
  }
});

// GET /api/email-verification/check-status/:email is gone (story 10.3, requirement 7; SB-21):
// it told anyone whether an email had verified. Nothing called it; it now answers 404.

/**
 * POST /api/email-verification/resend-otp
 * Resend OTP to email
 */
router.post('/resend-otp', [
  emailField('email', 'Valid email is required'),
  verificationType(),
  body('user_role').optional().isIn(['client', 'psychologist', 'admin']).withMessage('Invalid user role')
], rejectInvalid, emailAddressLimiter, async (req, res) => {
  try {
    const { email, verification_type = 'registration', user_role = 'client' } = req.body;

    // A verified address gets the answer a fresh one gets, and no email (story 10.5,
    // requirement 5; SB-21): before, 400 'Email is already verified' told anyone which
    // addresses had verified. The expiry reads as a new code's would.
    const isVerified = await emailVerificationService.isEmailVerified(email, verification_type);
    if (isVerified) {
      const expiresAt = new Date(Date.now() + emailVerificationService.OTP_EXPIRY_MINUTES * 60 * 1000).toISOString();
      return res.json(
        successResponse({ email, expiresAt }, 'OTP resent successfully')
      );
    }

    // Send new OTP
    const result = await emailVerificationService.sendOTP(email, verification_type, user_role);

    if (!result.success) {
      return res.status(400).json(
        errorResponse(result.message, result.error)
      );
    }

    res.json(
      successResponse(result.data, 'OTP resent successfully')
    );

  } catch (error) {
    logger.error({ event: 'email-code.resend-route-failed', err: error }, 'Email code resend failed');
    res.status(500).json(
      errorResponse('Internal server error while resending OTP')
    );
  }
});

/**
 * DELETE /api/email-verification/cleanup
 * Clean up expired verifications: admin and superadmin only (story 10.5, requirement 1;
 * SB-22). No session is 401, any other role 403; before, it ran for anyone.
 */
router.delete('/cleanup', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const cleanedCount = await emailVerificationService.cleanupExpiredVerifications();

    res.json(
      successResponse({ cleanedCount }, `Cleaned up ${cleanedCount} expired verification records`)
    );

  } catch (error) {
    logger.error({ event: 'email-code.cleanup-failed', err: error }, 'Email code cleanup failed');
    res.status(500).json(
      errorResponse('Internal server error while cleaning up verifications')
    );
  }
});

module.exports = router;
