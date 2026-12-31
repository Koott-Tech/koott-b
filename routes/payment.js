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
const { holdSlotForReview } = require('../controllers/holdSlotController');
const { authenticateToken, requireClient } = require('../middleware/auth');
const rateLimit = require('express-rate-limit');
const { clientIp } = require('../utils/clientIp');

// Against trying order numbers, and against asking Razorpay without end (a payment that is still open is
// looked up there). Order numbers have 14 letters and digits, so 300 tries find none, and whoever is not
// the owner reads no time and no link (story 6.1). It has to be wide enough for people who have paid: one
// visit of the page after paying asks up to 21 times, and 6 times more to count the sale, and a family, an
// office or a mobile network shares one address. 300 is 11 visits in full. At 30, a reload soon after was
// refused, and the page told somebody who had paid to contact support.
const bookingStatusLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 300, // per address in these 15 minutes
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

// Hold a time while the client reads Review: no order, no money (controllers/holdSlotController.js).
// The general limit counts only what fails, as for create-order; this one counts every request of a client.
const holdSlotLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 40,
  message: { success: false, message: 'Too many requests. Please try again later.' },
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `hold:${req.user.id}`
});
router.post('/hold-slot', authenticateToken, requireClient, holdSlotLimiter, serializeByTherapist, holdSlotForReview);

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
