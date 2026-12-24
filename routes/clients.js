const express = require('express');
const router = express.Router();
// One booking change at a time per therapist (utils/therapistLock.js)
const { serializeByTherapist } = require('../utils/therapistLock');
const clientController = require('../controllers/clientController');
const assessmentBookingController = require('../controllers/assessmentBookingController');
const { authenticateToken, requireClient } = require('../middleware/auth');
const { 
  validateClientProfile 
} = require('../utils/validation');
const { getClientReceipts, downloadReceipt, getReceiptByOrderId } = require('../controllers/receiptController');

// All routes require authentication and client role
router.use(authenticateToken);
router.use(requireClient);

// Profile management
router.get('/profile', clientController.getProfile);
router.put('/profile', validateClientProfile, clientController.updateProfile);

// Session management
router.get('/sessions', clientController.getSessions);
router.get('/sessions/:sessionId', clientController.getSession);
// SECURITY FIX: Direct booking endpoint disabled - all bookings must go through payment flow
// This prevents booking without payment and ensures consistent booking flow
// router.post('/book-session', clientController.bookSession); // DISABLED - Use payment flow instead
router.get('/sessions/:sessionId/refund', clientController.getSessionRefund);
router.put('/sessions/:sessionId/cancel', clientController.cancelSession);
router.post('/sessions/:sessionId/reschedule-request', clientController.requestReschedule);
// Less than 24 h (or a change the system can't make alone): a request to Operations (a task).
router.post('/sessions/:sessionId/change-request', clientController.requestSessionChange);
// 24 h or more before a single session: move it to another therapist (locks both therapists).
router.post('/sessions/:sessionId/switch-therapist', serializeByTherapist, clientController.switchTherapist);
router.put('/sessions/:sessionId/reschedule', serializeByTherapist, clientController.rescheduleSession);
router.post('/sessions/:sessionId/feedback', clientController.submitSessionFeedback);

// Psychologist discovery
// One of the client's own therapists, shown on koott.in or not (utils/shownOnSite.js)
router.get('/therapists/:key', require('../controllers/publicPsychologistsController').ofClient);
router.get('/psychologists', clientController.getAvailablePsychologists);
router.get('/psychologists/:psychologistId/packages', require('../utils/shownOnSite').hiddenAsUnknown('psychologistId'), clientController.getPsychologistPackages);

// Book remaining session from package
router.post('/book-remaining-session', serializeByTherapist, clientController.bookRemainingSession);

// Reserve time slot for payment
router.post('/reserve-slot', clientController.reserveTimeSlot);

// Assessment booking
router.post('/assessments/reserve-slot', assessmentBookingController.reserveAssessmentSlot);
router.post('/assessments/book', assessmentBookingController.bookAssessment);
router.get('/assessments/sessions', assessmentBookingController.getAssessmentSessions);
router.put('/assessments/sessions/:assessmentSessionId/reschedule', assessmentBookingController.rescheduleAssessmentSession);



// Get client packages
router.get('/packages', clientController.getClientPackages);
// The Koott 2.0 account screens: a session in their calendar, what they have paid, and
// the offers they can use (controllers/clientExtrasController.js).
const clientExtras = require('../controllers/clientExtrasController');
router.get('/sessions/:sessionId/calendar.ics', clientExtras.sessionCalendar);
router.get('/sessions/:sessionId/calendar', clientExtras.sessionCalendarLink);
router.get('/payments', clientExtras.getPayments);
router.get('/coupons', clientExtras.getCoupons);
router.get('/follow-up', clientExtras.getFollowUp);
// A note from the client to their therapist, on their own upcoming session (sessions.client_note).
router.put('/sessions/:sessionId/note', clientExtras.saveSessionNote);

// The client's own refunds, read-only (the admin queue lives at /refunds).
router.get('/refunds', clientController.getClientRefunds);

// Payment credit and booking with existing payment
router.get('/payment-credit/:transactionId', clientController.getPaymentCredit);
router.post('/book-session-with-credit', serializeByTherapist, clientController.bookSessionWithCredit);

// Get all receipts for a client
router.get('/receipts', getClientReceipts);

// Download a specific receipt as PDF
router.get('/receipts/:receiptId/download', downloadReceipt);

// Get receipt by Razorpay order ID
router.get('/receipts/order/:orderId', getReceiptByOrderId);

module.exports = router;
