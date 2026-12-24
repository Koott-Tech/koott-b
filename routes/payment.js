const express = require('express');
const router = express.Router();
// One booking change at a time per therapist (utils/therapistLock.js)
const { serializeByTherapist } = require('../utils/therapistLock');
const { 
  createPaymentOrder,
  createCashPayment,
  handlePaymentSuccess,
  handlePaymentFailure, 
  getPaymentStatus 
} = require('../controllers/paymentController');
const { handleRazorpayWebhook } = require('../controllers/razorpayWebhookController');
const { getBookingStatusByOrderId, verifyPaymentSignature } = require('../controllers/paymentStatusController');
const { authenticateToken } = require('../middleware/auth');
const rateLimit = require('express-rate-limit');
const { clientIp } = require('../utils/clientIp');

// Rate limiter for booking-status endpoint (prevent enumeration)
const bookingStatusLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 30, // 30 requests per 15 minutes per IP
  message: {
    success: false,
    message: 'Too many requests. Please try again later.'
  },
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => clientIp(req) // IPv4 as is, IPv6 per /64 (story 13.3)
});

// Rate limiter for verify-signature endpoint
const verifySignatureLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 50, // 50 requests per 15 minutes per IP
  message: {
    success: false,
    message: 'Too many requests. Please try again later.'
  },
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => clientIp(req) // IPv4 as is, IPv6 per /64 (story 13.3)
});

// Confirms payment + creates session (signature-verified; no JWT). Was missing from router — caused ~30s wait until booking-status poll reconciled via Razorpay.
const paymentSuccessLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 40,
  message: {
    success: false,
    message: 'Too many requests. Please try again later.'
  },
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => clientIp(req) // IPv4 as is, IPv6 per /64 (story 13.3)
});

// Create payment order (requires authentication)
router.post('/create-order', authenticateToken, serializeByTherapist, createPaymentOrder);

// Create cash payment (requires authentication)
router.post('/cash', authenticateToken, serializeByTherapist, createCashPayment);

// Razorpay webhook (PRIMARY SOURCE OF TRUTH - no authentication required)
// This is where sessions are created after payment
router.post('/webhook', handleRazorpayWebhook);

// Payment status endpoints (read-only, for frontend polling)
router.get('/booking-status/:orderId', bookingStatusLimiter, getBookingStatusByOrderId); // Public - used by success page. The time and the Meet link only for the signed-in owner (story 6.1)
router.post('/verify-signature', verifySignatureLimiter, verifyPaymentSignature); // Optional verification (doesn't create session)

router.post('/success', paymentSuccessLimiter, handlePaymentSuccess);

// The booking screens report a failed Razorpay attempt (koott-f checkoutApi.reportFailure, with
// the session cookie): signed in, and only for the payer's own order (story 12.2; SB-22).
router.post('/failure', authenticateToken, handlePaymentFailure);

// Get payment status (requires authentication)
router.get('/status/:transactionId', authenticateToken, getPaymentStatus);

module.exports = router;
