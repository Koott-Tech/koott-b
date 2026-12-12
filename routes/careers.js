const express = require('express');
const router = express.Router();
const { allowRoles } = require('../utils/staffRoles');
const { authenticateToken, requireAdmin } = require('../middleware/auth');
const {
  getAllCareers,
  getCareerBySlug,
  getCareerById,
  createCareer,
  updateCareer,
  deleteCareer,
} = require('../controllers/careerController');

// Public routes
router.get('/', getAllCareers);
router.get('/slug/:slug', getCareerBySlug);

// Applications (controllers/jobApplicationsController.js): public apply, HR review
const applications = require('../controllers/jobApplicationsController');
const applyLimiter = require('express-rate-limit')({
  windowMs: 60 * 60 * 1000, max: 5, standardHeaders: true, legacyHeaders: false,
  keyGenerator: (req) => require('../utils/clientIp').clientIp(req), // IPv6 per /64 (story 13.3)
  message: { success: false, message: 'Too many requests, please try again later.' },
});
router.post('/slug/:slug/apply', applyLimiter, applications.apply);
// A general application, for no listed job (story 6.4, Q25): the same body, limiter and checks.
router.post('/apply', applyLimiter, applications.applyGeneral);
// ?format=csv&stage=&career_id=: every matching application as a CSV download (admin redesign Phase 5)
router.get('/admin/applications', authenticateToken, allowRoles('hr'), require('../utils/csvExport').csvOr(applications.list, require('../utils/adminCsvLists').applicationsCsv), applications.list);
router.patch('/admin/applications/:id', authenticateToken, allowRoles('hr'), applications.update);

// Admin routes
// A job saved or deleted tells koott-f to drop its cached `careers` reads (story 6.3; AD-8).
const clearsCareers = require('../utils/revalidate').revalidateAfter(['careers']);
router.get('/admin', authenticateToken, allowRoles('hr'), getAllCareers);
router.get('/admin/:id', authenticateToken, allowRoles('hr'), getCareerById);
router.post('/admin', authenticateToken, allowRoles('hr'), clearsCareers, createCareer);
router.put('/admin/:id', authenticateToken, allowRoles('hr'), clearsCareers, updateCareer);
router.delete('/admin/:id', authenticateToken, allowRoles('hr'), clearsCareers, deleteCareer);

module.exports = router;

