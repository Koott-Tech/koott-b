const express = require('express');
const router = express.Router();
const psychologistController = require('../controllers/psychologistController');
const therapistBlocksController = require('../controllers/therapistBlocksController');
const sessionController = require('../controllers/sessionController');
const { authenticateToken, requirePsychologist } = require('../middleware/auth');
const { 
  validateAvailability,
  validateAvailabilityChange
} = require('../utils/validation');
const multer = require('multer');
const path = require('path');
const storage = require('../utils/storage');
const logger = require('../utils/logger');

const memoryStorage = multer.memoryStorage();
const upload = multer({
  storage: memoryStorage,
  defParamCharset: 'utf8', // browsers send names so: a Malayalam one stays readable
  limits: { fileSize: 15 * 1024 * 1024 }, // 15MB
  fileFilter: (req, file, cb) => {
    const allowedMimes = [
      'image/jpeg', 'image/png', 'image/webp', 'image/gif',
      'application/pdf',
      'application/msword',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'text/plain'
    ];
    if (!file.mimetype || !allowedMimes.includes(file.mimetype)) {
      return cb(new Error('Only images, PDFs, DOC, DOCX, and TXT files are allowed'));
    }
    cb(null, true);
  }
});

// All routes require authentication and psychologist role
router.use(authenticateToken);
router.use(requirePsychologist);

// File upload for session attachments. The bucket is private (story 11.2, requirement 6;
// SB-10): the answer's url opens through GET /api/files/session-attachments/<key>, which
// checks the login and role and logs the opening (utils/storage; AD-17).
router.post('/upload/file', upload.single('file'), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ success: false, error: 'No file uploaded' });
    }

    const crypto = require('crypto');
    const uuid = crypto.randomUUID();
    const rawExt = path.extname(req.file.originalname).toLowerCase();
    const allowedExtensions = ['.jpg', '.jpeg', '.png', '.webp', '.gif', '.pdf', '.doc', '.docx', '.txt'];
    const ext = allowedExtensions.includes(rawExt) ? rawExt : '.bin';
    const objectPath = `${uuid}${ext}`;
    const bucket = 'session-attachments';

    // A missing bucket is created private (utils/storage).
    const { error: uploadError, bucketCreateFailed } = await storage.put(bucket, objectPath, req.file.buffer, {
      contentType: req.file.mimetype, upsert: false, create: { public: false },
    });
    if (bucketCreateFailed) {
      return res.status(500).json({ success: false, error: `Storage bucket "${bucket}" missing and could not be created` });
    }
    if (uploadError) {
      logger.error({ event: 'upload.attachment-failed', bucket, err: uploadError }, 'Session attachment upload failed');
      return res.status(500).json({ success: false, error: 'Failed to upload to storage' });
    }

    return res.json({
      success: true,
      url: storage.fileEndpointPath(bucket, objectPath),
      bucket,
      path: objectPath,
      filename: req.file.originalname
    });
  } catch (error) {
    logger.error({ event: 'upload.attachment-failed', err: error }, 'Session attachment upload failed');
    return res.status(500).json({ success: false, error: 'Failed to upload file' });
  }
});


// Profile management. Videos and articles go live at once, the rest waits for HR or Admin (utils/profileChanges.js).
const profileChanges = require('../controllers/profileChangesController');
const profileUploads = require('../utils/profileUploads');
router.get('/profile', psychologistController.getProfile);
router.get('/profile/own', profileChanges.getOwn);
router.put('/profile', require('../utils/revalidate').revalidateAfter(['therapists']), profileChanges.saveOwn);
router.post('/profile/image', ...profileUploads.image);
router.post('/profile/audio', ...profileUploads.audio);

// Session management
router.get('/sessions', psychologistController.getSessions);
router.get('/clients/:clientId/session-history', psychologistController.getClientSessionHistory);
router.get('/stats/monthly', psychologistController.getMonthlyStats);
router.put('/sessions/:sessionId', psychologistController.updateSession);
router.get('/sessions/:sessionId/completion-prefill', psychologistController.getSessionCompletionPrefill);
router.post('/sessions/:sessionId/complete', psychologistController.completeSession);
router.put('/sessions/:sessionId/no-show', sessionController.markSessionAsNoShow);
router.delete('/sessions/:sessionId', psychologistController.deleteSession);
// Assessment session scheduling
router.post('/assessment-sessions/:assessmentSessionId/schedule', psychologistController.scheduleAssessmentSession);
router.delete('/assessment-sessions/:assessmentSessionId', psychologistController.deleteAssessmentSession);

// Availability management
router.get('/availability', psychologistController.getAvailability);
router.post('/availability', validateAvailability, psychologistController.addAvailability);
router.put('/availability', validateAvailabilityChange, psychologistController.updateAvailability);
router.post('/availability/clean-duplicates', psychologistController.cleanDuplicateHours);
router.delete('/availability/:availabilityId', psychologistController.deleteAvailability);

// Time blocking, the two shapes a therapist can choose between.
// Weekly: "every Sunday", repeating for the next six months.
router.get('/recurring-blocks', psychologistController.getRecurringBlocks);
router.post('/recurring-blocks', psychologistController.addRecurringBlock);
router.delete('/recurring-blocks/:blockId', psychologistController.deleteRecurringBlock);
// By date: one calendar date, whole or in part.
router.get('/date-blocks', therapistBlocksController.getDateBlocks);
router.post('/date-blocks', therapistBlocksController.addDateBlock);
router.delete('/date-blocks/:blockId', therapistBlocksController.deleteDateBlock);
// The hours this therapist can block, cut from their own working hours.
router.get('/blocking-options', therapistBlocksController.getBlockingOptions);

// Private note password — per-therapist password; verify sets the koott_notes_unlock cookie
router.get('/private-notes/status', psychologistController.getPrivateNotePasswordStatus);
router.post('/private-notes/setup', psychologistController.setupPrivateNotePassword);
router.post('/private-notes/change', psychologistController.changePrivateNotePassword);
// 5 wrong passwords in 15 minutes for one therapist: 429 until the window passes (story
// 11.1, requirement 6). Keyed by the therapist, so spreading tries over addresses gains
// nothing; a right password does not count.
const rateLimit = require('express-rate-limit');
const notesVerifyLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, limit: 5, standardHeaders: true, legacyHeaders: false,
  skipSuccessfulRequests: true,
  keyGenerator: (req) => `notes-unlock:${req.user && req.user.id}`,
  message: { success: false, message: 'Too many wrong passwords. Please try again in 15 minutes.', code: 'RATE_LIMITED' },
});
router.post('/private-notes/verify', notesVerifyLimiter, psychologistController.verifyPrivateNotePassword);
// The private notes of one of the therapist's own sessions, after the unlock (utils/notesUnlock)
router.get('/sessions/:sessionId/private-notes', psychologistController.getSessionPrivateNotes);
router.post('/private-notes/reset', psychologistController.resetPrivateNotePassword);

module.exports = router;
