const env = require('../config/env');
const express = require('express');
const { publicMessage, fail } = require('../utils/envelope');
const router = express.Router();
// One booking change at a time per therapist (utils/therapistLock.js)
const { serializeByTherapist } = require('../utils/therapistLock');
// Record of access: who viewed or changed a client / session (utils/accessLog.js)
const { logOnSuccess } = require('../utils/accessLog');
const adminController = require('../controllers/adminController');
const sessionController = require('../controllers/sessionController');
const psychologistController = require('../controllers/psychologistController');
const { authenticateToken, requireAdmin, requireEventOrganizer } = require('../middleware/auth');
const staffPasswordController = require('../controllers/staffPasswordController');
const { createRateLimiters } = require('../middleware/security');
const multer = require('multer');
const path = require('path');
const storage = require('../utils/storage');
const logger = require('../utils/logger');

// Admin-specific rate limiter (stricter than general API)
// Note: This runs BEFORE authentication, so we can only use IP
const adminLimiter = require('express-rate-limit')({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: env.NODE_ENV === 'development' ? 1000 : 100, // 1000 in dev, 100 in prod per 15 minutes per IP
  message: {
    error: 'Too many admin requests',
    message: 'Rate limit exceeded for admin operations. Please try again later.',
    retryAfter: '15 minutes'
  },
  standardHeaders: true,
  legacyHeaders: false,
  skipSuccessfulRequests: false, // Count all requests
  keyGenerator: (req) => {
    // Per signed-in person, not per IP: a whole office behind one address (Operations
    // working the bookings pages all day) must not share 100 requests / 15 min. The token
    // is not verified yet here, so it is only hashed into the key; forged tokens fail auth
    // and are counted by the general limiter (failed requests, per IP).
    const session = require('../utils/sessionCookie').sessionToken(req); // cookie, else Bearer (story 10.2)
    const who = session ? require('crypto').createHash('sha256').update(session).digest('hex').slice(0, 16) : 'anon';
    return `admin-${require('../utils/clientIp').clientIp(req)}-${who}`;
  }
});

// All routes require authentication and admin role
// Apply rate limiting first, then authentication, then authorization
// Note: IP filtering is handled by Cloudflare, not application-level
const validateCSRF = require('../middleware/csrf');
router.use(adminLimiter);
router.use(validateCSRF); // MEDIUM-RISK FIX: CSRF protection
router.use(authenticateToken);

// File uploads (admin & event organizer)
// Store in Supabase Storage bucket 'psychologists' and return public URL
const memoryStorage = multer.memoryStorage();
const upload = multer({
  storage: memoryStorage,
  defParamCharset: 'utf8', // browsers send names so: a Malayalam one stays readable
  limits: { fileSize: 15 * 1024 * 1024 }, // 15MB to accommodate high‑res formats
  fileFilter: (req, file, cb) => {
    // Which folder it is for is known only when the whole form is read: the rest is checked there.
    req.wrongFileType = !storage.ATTACHMENT_MIME_TYPES.includes(file.mimetype);
    cb(null, !req.wrongFileType);
  }
});
const IMAGE_MIME_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];
const wrongFileType = (res, message) => res.status(400).json({ success: false, error: message, message, code: 'UNSUPPORTED_FILE_TYPE' });

// Operations uploads payment proofs and "Attachments for Operations" from the bookings forms;
// the private buckets are the only ones it may write (story 11.2, requirement 6).
const OPERATIONS_UPLOAD_BUCKETS = storage.FILE_ENDPOINT_BUCKETS;
router.post('/upload/image', require('../utils/staffRoles').allowRoles('marketing', 'hr', 'operations'), upload.single('file'), async (req, res) => {
  try {
    // Caller can choose which bucket to upload into via ?bucket= or form-data field `bucket`.
    // Allowlist: only these buckets can be targeted from this endpoint. session-attachments and
    // manual-bookings are private (clinical files, payment proofs / IDs): their files open only
    // through GET /api/files/<bucket>/<key> (story 11.2; SB-10; AD-17).
    const requestedBucket = String(req.body?.bucket || req.query?.bucket || 'profile-pictures').toLowerCase();
    const bucket = storage.IMAGE_UPLOAD_BUCKETS.includes(requestedBucket) ? requestedBucket : 'profile-pictures';
    if (req.user?.role === 'operations' && !OPERATIONS_UPLOAD_BUCKETS.includes(bucket)) {
      return fail(res, 403, 'Your role does not have access to this.');
    }
    const isPrivate = storage.isPrivateBucket(bucket);

    // Payment proofs and attachments of a session: what a therapist may attach. Everywhere else pictures.
    if (req.wrongFileType || (req.file && !isPrivate && !IMAGE_MIME_TYPES.includes(req.file.mimetype))) {
      return wrongFileType(res, isPrivate ? 'Only images, PDFs, DOC, DOCX, and TXT files are allowed' : 'Only JPEG, PNG, WebP and GIF images are allowed');
    }
    if (!req.file) {
      return res.status(400).json({ success: false, error: 'No file uploaded' });
    }

    // HIGH-RISK FIX: Path traversal protection - generate UUID filename, ignore client-supplied name
    const crypto = require('crypto');
    const uuid = crypto.randomUUID();
    const isImage = IMAGE_MIME_TYPES.includes(req.file.mimetype);
    const allowedExtensions = isImage ? ['.jpg', '.jpeg', '.png', '.webp', '.gif'] : ['.pdf', '.doc', '.docx', '.txt'];
    const rawExt = path.extname(req.file.originalname).toLowerCase();
    const ext = allowedExtensions.includes(rawExt) ? rawExt : (isImage ? '.jpg' : '.bin');
    const objectPath = `${uuid}${ext}`; // flat path; change to folders if needed

    // Auto-heal: a missing bucket is created (a private one always private) and the upload retried once.
    const { error: uploadError, bucketCreateFailed } = await storage.put(bucket, objectPath, req.file.buffer, {
      contentType: req.file.mimetype,
      upsert: false,
      create: { public: !isPrivate, allowedMimeTypes: IMAGE_MIME_TYPES /* a private one has its own list, utils/storage */, fileSizeLimit: storage.LARGE_FILE_BYTES },
    });
    if (bucketCreateFailed) {
      return res.status(500).json({ success: false, error: `Storage bucket "${bucket}" missing and could not be created` });
    }
    if (uploadError) {
      logger.error({ event: 'upload.image-failed', bucket, err: uploadError }, 'Image upload failed');
      return res.status(500).json({ success: false, error: 'Failed to upload to storage' });
    }

    // Relative koott-b path (works in dev and production): private files through /api/files,
    // public media through the image proxy.
    const publicUrl = isPrivate ? storage.fileEndpointPath(bucket, objectPath) : storage.proxyPath(bucket, objectPath);

    return res.json({
      success: true,
      url: publicUrl,
      bucket,
      path: objectPath,
      filename: isPrivate ? req.file.originalname : objectPath // a report names its attachments by it
    });
  } catch (error) {
    logger.error({ event: 'upload.image-failed', err: error }, 'Image upload failed');
    return res.status(500).json({ success: false, error: 'Failed to upload file' });
  }
});
// File uploads for documents (materials, etc.)
const uploadDoc = multer({
  storage: memoryStorage,
  limits: { fileSize: 25 * 1024 * 1024 }, // 25MB for docs
  fileFilter: (req, file, cb) => {
    const allowedMimes = [
      'application/pdf', 
      'application/msword', 
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'application/vnd.ms-powerpoint',
      'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      'text/plain'
    ];
    if (!file.mimetype || !allowedMimes.includes(file.mimetype)) {
      return cb(new Error('Only PDF, DOC, DOCX, PPT, PPTX and TXT files are allowed'));
    }
    cb(null, true);
  }
});

router.post('/upload/document', require('../utils/staffRoles').allowRoles('marketing', 'hr'), uploadDoc.single('file'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ success: false, error: 'No file uploaded' });

    const crypto = require('crypto');
    const uuid = crypto.randomUUID();
    const allowedExtensions = ['.pdf', '.doc', '.docx', '.ppt', '.pptx', '.txt'];
    const rawExt = path.extname(req.file.originalname).toLowerCase();
    const ext = allowedExtensions.includes(rawExt) ? rawExt : '.pdf';
    const filename = `${uuid}${ext}`;
    
    // Always store materials in the event-materials bucket
    const bucket = 'event-materials';
    const objectPath = filename;

    const { error: uploadError, bucketCreateFailed } = await storage.put(bucket, objectPath, req.file.buffer, {
      contentType: req.file.mimetype, upsert: false, create: { public: true, fileSizeLimit: 25 * 1024 * 1024 },
    });
    if (bucketCreateFailed) return res.status(500).json({ success: false, error: `Bucket "${bucket}" creation failed` });
    if (uploadError) return res.status(500).json({ success: false, error: 'Failed to upload document' });

    const publicUrl = storage.proxyPath(bucket, objectPath);

    return res.json({
      success: true,
      url: publicUrl,
      bucket,
      path: objectPath,
      filename: req.file.originalname
    });
  } catch (error) {
    console.error('Document upload error:', error);
    return res.status(500).json({ success: false, error: 'Failed to upload document' });
  }
});

// The therapist's voice intro (story 3.13, requirement 2; P5): the roles that may save a therapist
// (PUT /psychologists/:id: admins and HR). audio/mpeg, mp4, x-m4a, aac, ogg, webm up to 10 MB (the
// first bytes must be that audio); stored under a generated name in the public `therapist-voice`
// bucket (created public on first use, through utils/storage) and answered with its address on the site,
// which the staff form saves as voice_intro_url. Any other type or a bigger file: 400, nothing stored.
const voiceIntro = require('../utils/voiceIntro');
const uploadAudio = multer({ storage: memoryStorage, limits: { fileSize: voiceIntro.MAX_AUDIO_BYTES, files: 1 } });
const AUDIO_ONLY = 'Upload an MP3, M4A, AAC, OGG or WebM audio file.';
router.post('/upload/audio', require('../utils/staffRoles').allowRoles('hr'),
  (req, res, next) => uploadAudio.single('file')(req, res, (err) => {
    if (!err) return next();
    if (err.code === 'LIMIT_FILE_SIZE') return fail(res, 400, 'Audio files can be up to 10 MB.', 'FILE_TOO_LARGE');
    return fail(res, 400, AUDIO_ONLY, 'UNSUPPORTED_FILE_TYPE');
  }),
  async (req, res) => {
    try {
      if (!req.file) return fail(res, 400, 'No file uploaded', 'NO_FILE');
      const mimetype = String(req.file.mimetype || '').toLowerCase();
      const ext = voiceIntro.AUDIO_TYPES[mimetype];
      if (!ext || !voiceIntro.audioMatches(mimetype, req.file.buffer)) return fail(res, 400, AUDIO_ONLY, 'UNSUPPORTED_FILE_TYPE');

      const bucket = voiceIntro.VOICE_BUCKET;
      const objectPath = `${require('crypto').randomUUID()}${ext}`; // never the client's file name
      const { error: uploadError, bucketCreateFailed } = await storage.put(bucket, objectPath, req.file.buffer, {
        contentType: mimetype,
        upsert: false,
        cacheControl: '31536000', // a generated name is never reused
        create: { public: true, allowedMimeTypes: Object.keys(voiceIntro.AUDIO_TYPES), fileSizeLimit: voiceIntro.MAX_AUDIO_BYTES },
      });
      if (bucketCreateFailed || uploadError) {
        logger.error({ event: 'upload.audio-failed', bucket, err: uploadError || undefined }, 'Voice intro upload failed');
        return fail(res, 500, 'The audio could not be uploaded. Please try again.');
      }
      return res.json({ success: true, url: storage.proxyPath(bucket, objectPath), bucket, path: objectPath });
    } catch (error) {
      logger.error({ event: 'upload.audio-failed', err: error }, 'Voice intro upload failed');
      return fail(res, 500, 'The audio could not be uploaded. Please try again.');
    }
  });

// The curated reviews on the public site (story 3.13, requirement 6; H3): admins and marketing
// only, initials only, every write audited (REVIEW_*) and clearing koott-f's `pages` tag once it
// answers 2xx (utils/revalidate). Data and rules: controllers/curatedReviewsController.
const curatedReviews = require('../controllers/curatedReviewsController');
const reviewsStaff = require('../utils/staffRoles').allowRoles('marketing');
const clearsPages = require('../utils/revalidate').revalidateAfter(['pages']);
router.get('/reviews', reviewsStaff, curatedReviews.adminList);
router.post('/reviews', reviewsStaff, clearsPages, curatedReviews.create);
router.put('/reviews/:id', reviewsStaff, clearsPages, curatedReviews.update);
router.delete('/reviews/:id', reviewsStaff, clearsPages, curatedReviews.remove);

// Psychologists accessible by both Admin and Event Organizer (for dropdowns)
router.get('/psychologists', require('../utils/staffRoles').allowRoles('operations', 'hr', 'marketing', 'finance'), adminController.getAllPsychologists);

// Therapist roster with booking activity (replaces the old Wix therapist-discovery screen)
router.get('/therapists/summary', require('../utils/staffRoles').allowRoles('operations', 'hr', 'marketing'), adminController.getTherapistsSummary);

// The remaining routes: admins, plus the roles that share a page with Admin
// (Operations: bookings, clients, sessions; HR: therapist onboarding) — utils/staffRoles.js
router.use(require('../utils/staffRoles').adminRouteGate);
router.use(require('../utils/staffRoles').clientsOnly);

// Admin shell (redesign Phase 1): sidebar badges, bell inbox, ⌘K search — admin and superadmin only
const adminShellController = require('../controllers/adminShellController');
router.get('/nav-counts', requireAdmin, adminShellController.navCounts);
router.get('/inbox', requireAdmin, adminShellController.getInbox);
router.post('/inbox/seen', requireAdmin, adminShellController.markInboxSeen);
router.get('/search', requireAdmin, adminShellController.search);

// Home (redesign S3.3): KPIs vs the previous period, the funnel, therapist utilisation — admins only
router.get('/metrics', requireAdmin, require('../controllers/adminMetricsController').getMetrics);

// The client drawer (redesign S3.2): one bundle per client. Admins and Operations, client records only
// (adminRouteGate + clientsOnly); the controller logs the 'viewed' 'client' access.
router.get('/clients/:id/summary', require('../controllers/adminClientSummaryController').clientSummary);

// Saved views on the admin lists (redesign S2.3): each person's own, plus shared presets
const adminViewsController = require('../controllers/adminViewsController');
router.get('/views', adminViewsController.listViews);
router.post('/views', adminViewsController.createView);
router.patch('/views/:id', adminViewsController.updateView);
router.delete('/views/:id', adminViewsController.deleteView);

// ?format=csv on the admin lists (redesign S2.1): the whole filtered set as a CSV download
const { csvOr } = require('../utils/csvExport');
const { bookingsCsv, usersCsv } = require('../utils/adminCsvLists');

// User management
router.get('/users', csvOr(adminController.getAllUsers, usersCsv), adminController.getAllUsers);
router.get('/users/:userId', logOnSuccess('viewed', 'client', (r) => r.params.userId), adminController.getUserDetails);
router.put('/users/:userId/role', adminController.updateUserRole);
router.put('/users/:userId/deactivate', adminController.deactivateUser);

// Platform statistics
router.get('/stats/platform', adminController.getPlatformStats);
router.get('/stats/dashboard', adminController.getPlatformStats); // Alias for dashboard

// User search
router.get('/search/users', adminController.searchUsers);

// Recent data for dashboard
router.get('/recent-users', adminController.getRecentUsers);
router.get('/recent-bookings', adminController.getRecentBookings);

// Workshop / marketing event registrations (Supabase table event_registrations)
// Moved to eventRegistrationsAdmin.js (Marketing and Operations use it too)

// Psychologist management (GET moved above requireAdmin)
// A save shows on the public pages at once (koott-f's `therapists` tag, utils/revalidate).
const clearsTherapists = require('../utils/revalidate').revalidateAfter(['therapists']);
router.post('/psychologists', clearsTherapists, adminController.createPsychologist);
router.put('/psychologists/:psychologistId', clearsTherapists, adminController.updatePsychologist);
router.post('/psychologists/:psychologistId/new-password', requireAdmin, staffPasswordController.giveTherapistPassword);
router.delete('/psychologists/:psychologistId', adminController.deletePsychologist);
router.get('/psychologists/:psychologistId/booking-details', adminController.getPsychologistBookingDetails);

// Availability management
router.post('/availability/update-all', adminController.updateAllPsychologistsAvailability);

// User management
router.post('/users', adminController.createUser);
router.put('/users/:userId', logOnSuccess('changed', 'client', (r) => r.params.userId), adminController.updateUser);
router.post('/users/:userId/new-password', requireAdmin, staffPasswordController.giveUserPassword);
router.delete('/users/:userId', adminController.deleteUser);

// Session management
router.get('/sessions/all', csvOr(sessionController.getAllSessions, bookingsCsv), sessionController.getAllSessions);
router.get('/sessions/:sessionId', logOnSuccess('viewed', 'session', (r) => r.params.sessionId), sessionController.getSessionById);

// Session rescheduling
router.put('/sessions/:sessionId', serializeByTherapist, logOnSuccess('changed', 'session', (r) => r.params.sessionId), adminController.updateSession);
router.put('/sessions/:sessionId/no-show', sessionController.markSessionAsNoShow);
// Undo a no-show, cancel-only, Mark complete, or inline status / therapist change within a minute (redesign S2.6)
router.post('/sessions/:sessionId/revert', require('../controllers/sessionRevertController').revertSession);
// The session's WhatsApp message once more, after a person said yes (story 7.3)
router.post('/sessions/:sessionId/whatsapp-again', require('../controllers/whatsappAgainController').sendAgain);
router.post('/sessions/:sessionId/complete', sessionController.completeSession);
router.patch('/sessions/:sessionId/cancel-refund', sessionController.cancelRefundSession);
router.patch('/sessions/:sessionId/cancel-only', sessionController.cancelOnlySession);
router.patch('/sessions/:sessionId/verify-payment', sessionController.verifyPayment);
router.post('/sessions/:sessionId/transfer', serializeByTherapist, sessionController.transferSession);
router.delete('/sessions/:sessionId', sessionController.deleteSession);
router.get('/psychologists/:psychologistId/availability', adminController.getPsychologistAvailabilityForReschedule);

// Weekly working hours per therapist (IST) — bookable slots are cut from these
const workingHoursController = require('../controllers/workingHoursController');
router.get('/psychologists/:psychologistId/working-hours', workingHoursController.getWorkingHours);
router.put('/psychologists/:psychologistId/working-hours', workingHoursController.updateWorkingHours);

// Blocking a therapist's time on their behalf. Same handlers the therapist
// dashboard uses; the therapist is named in the path rather than being the
// signed-in user. Unlike working hours above, which only an admin sets, these
// are available from both dashboards.
const therapistBlocksController = require('../controllers/therapistBlocksController');
router.get('/psychologists/:psychologistId/blocking-options', therapistBlocksController.getBlockingOptions);
router.get('/psychologists/:psychologistId/date-blocks', therapistBlocksController.getDateBlocks);
router.post('/psychologists/:psychologistId/date-blocks', therapistBlocksController.addDateBlock);
router.delete('/psychologists/:psychologistId/date-blocks/:blockId', therapistBlocksController.deleteDateBlock);
router.get('/psychologists/:psychologistId/recurring-blocks', psychologistController.getRecurringBlocks);
router.post('/psychologists/:psychologistId/recurring-blocks', psychologistController.addRecurringBlock);
router.delete('/psychologists/:psychologistId/recurring-blocks/:blockId', psychologistController.deleteRecurringBlock);

// The tag vocabulary: read every kind including the internal ones, and edit. An Expertise row's
// conditions decide every therapist's public `expertise` (story 3.13), so a save clears koott-f's
// `therapists` tag once it answers 2xx (utils/revalidate).
const tagOptionsController = require('../controllers/tagOptionsController');
router.get('/tags', tagOptionsController.adminTags);
router.post('/tags', require('../utils/revalidate').revalidateAfter(['therapists']), tagOptionsController.upsertTag);

// The plans Koott sells (story 8.1): admins and superadmins only (a plan's price is money;
// H38 keeps marketing out), never deleted, every write audited (PLAN_*) and clearing koott-f's
// `plans` tag once it answers 2xx (utils/revalidate; AD-8). Data and rules: services/planService.
const plansController = require('../controllers/plansController');
const clearsPlans = require('../utils/revalidate').revalidateAfter(['plans']);
router.get('/plans', requireAdmin, plansController.adminList);
router.post('/plans', requireAdmin, clearsPlans, plansController.create);
router.put('/plans/:id', requireAdmin, clearsPlans, plansController.update);
router.post('/plans/:id/retire', requireAdmin, clearsPlans, plansController.retire);

// Psychiatrist consultation pricing: 15 / 30 min + 15-min packages (packages rows)
const psychiatryPricingController = require('../controllers/psychiatryPricingController');
router.get('/psychologists/:psychologistId/psychiatry-pricing', psychiatryPricingController.getPricing);
router.put('/psychologists/:psychologistId/psychiatry-pricing', psychiatryPricingController.updatePricing);

// HR suggests a price, Admin approves it (story 5.3): utils/priceSuggestions.js
const priceSuggestions = require('../controllers/priceSuggestionsController');
router.get('/price-suggestions', priceSuggestions.list);
router.post('/price-suggestions/:id/approve', requireAdmin, priceSuggestions.approve);
router.post('/price-suggestions/:id/refuse', requireAdmin, priceSuggestions.refuse);

// Therapist groups (A, B, C …) — internal, for admin / finance reporting only
const therapistGroupsController = require('../controllers/therapistGroupsController');
router.get('/therapist-groups', therapistGroupsController.list);
router.post('/therapist-groups', therapistGroupsController.create);
router.put('/therapist-groups/:groupId', therapistGroupsController.update);
router.delete('/therapist-groups/:groupId', therapistGroupsController.remove);
router.put('/psychologists/:psychologistId/therapist-group', therapistGroupsController.assign);

// Booking-page card order: a repeating pattern of groups (A, B, B, C …)
const therapistListingController = require('../controllers/therapistListingController');
router.get('/therapist-listing-pattern', therapistListingController.getPattern);
router.put('/therapist-listing-pattern', therapistListingController.savePattern);

// Booking-flow leads (verified mobile numbers, booked or not)
router.get('/booking-leads', require('../controllers/bookingLeadsController').list);

// Manual booking (admin only - for edge cases)
router.post('/bookings/manual', serializeByTherapist, adminController.createManualBooking);

// Manual package booking (admin only): schedule ALL N sessions of a package upfront
router.post('/bookings/manual-package', serializeByTherapist, adminController.createManualPackageBooking);

// Record-only booking (admin only): add session record only, no Meet creation, no notifications
router.post('/bookings/record-only', serializeByTherapist, adminController.createRecordOnlyBooking);
// Record-only PACKAGE (admin only): record N already-happened sessions of a package, rest bookable later
router.post('/bookings/record-only-package', serializeByTherapist, adminController.createRecordOnlyPackage);

// Book next package session (admin only - for clients who prefer admin to book remaining sessions)
router.post('/bookings/book-package-next-session', serializeByTherapist, adminController.bookPackageNextSession);

// Packages with remaining sessions (admin only - for Packages tab)
router.get('/bookings/packages-with-remaining', adminController.getPackagesWithRemainingSessions);

// Stable A/B/C labels for clients with multiple packages from the same therapist.
// Computed over ALL package sessions (not a paginated page) so labels are consistent
// regardless of the current filter/page.
router.get('/bookings/package-labels', adminController.getPackageLabels);

// Reschedule request handling
// Assessment sessions. deleteAssessmentSession already branches on an admin role
// (admins may delete any session, psychologists only their own), but its only route lived
// under /api/psychologists, which requirePsychologist blocks admins from — so the admin UI's
// delete button 404'd. This is the route it has always called.
router.delete('/assessment-sessions/:assessmentSessionId', psychologistController.deleteAssessmentSession);

router.get('/reschedule-requests', adminController.getRescheduleRequests);
// Approve / decline a client's reschedule request, and approve an assessment one. Lost in
// d728a02 ("blog cms"); restored in controllers/rescheduleRequestsController.js.
const rescheduleRequestsController = require('../controllers/rescheduleRequestsController');
router.put('/reschedule-requests/assessment/:notificationId/approve', rescheduleRequestsController.approveAssessmentRescheduleRequest);
router.put('/reschedule-requests/:notificationId', rescheduleRequestsController.handleRescheduleRequest);

// Assessment session rescheduling (admin can reschedule directly)

// Psychologist calendar events
router.get('/psychologists/:psychologistId/calendar-events', adminController.getPsychologistCalendarEvents);

// Manual trigger for session reminders (admin only, for testing)
router.post('/trigger-session-reminders', async (req, res) => {
  try {
    const sessionReminderService = require('../services/sessionReminderService');
    await sessionReminderService.triggerReminderCheck();
    res.json({
      success: true,
      message: 'Session reminder check triggered successfully'
    });
  } catch (error) {
    console.error('Error triggering session reminders:', error);
    res.status(500).json({
      success: false,
      error: publicMessage(error)
    });
  }
});

// Manual trigger for calendar conflict check (admin only, for testing)
router.post('/trigger-calendar-conflict-check', async (req, res) => {
  try {
    const dailyCalendarConflictAlert = require('../services/dailyCalendarConflictAlert');
    await dailyCalendarConflictAlert.triggerConflictCheck();
    res.json({
      success: true,
      message: 'Calendar conflict check triggered successfully'
    });
  } catch (error) {
    console.error('Error triggering calendar conflict check:', error);
    res.status(500).json({
      success: false,
      error: publicMessage(error)
    });
  }
});

// Manual trigger for the overbooking crawler (admin only, for testing).
// Scans all therapists for future same-slot double-bookings and emails ops if any found.
router.post('/trigger-overbooking-crawler', async (req, res) => {
  try {
    const overbookingCrawlerService = require('../services/overbookingCrawlerService');
    const result = await overbookingCrawlerService.trigger();
    res.json({
      success: true,
      message: result.clashes > 0
        ? `Found ${result.clashes} overbooked slot(s); alert email sent.`
        : 'No overbookings found; no email sent.',
      data: result,
    });
  } catch (error) {
    console.error('Error triggering overbooking crawler:', error);
    res.status(500).json({ success: false, error: publicMessage(error) });
  }
});

// End of admin routes

module.exports = router;
