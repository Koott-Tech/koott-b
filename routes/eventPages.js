const express = require('express');
const router = express.Router();
const { authenticateToken, requireEventOrganizer } = require('../middleware/auth');
const validateCSRF = require('../middleware/csrf');
const {
  getPublicBySlug,
  listPublic,
  listAdmin,
  getByIdAdmin,
  createPage,
  updatePage,
  deletePage,
} = require('../controllers/eventPagesController');

router.get('/public', listPublic);
router.get('/public/:slug', getPublicBySlug);

const adminLimiter = require('express-rate-limit')({
  windowMs: 15 * 60 * 1000,
  max: 120,
  keyGenerator: (req) => require('../utils/clientIp').clientIp(req), // IPv6 per /64 (story 13.3)
  message: { error: 'Too many requests' },
});

router.use(adminLimiter);
router.use(validateCSRF);
router.use(authenticateToken);
// Event organizers and Marketing (events CMS is in the Marketing dashboard)
router.use(require('../utils/staffRoles').allowRoles('marketing'));

router.get('/admin', listAdmin);
router.get('/admin/:id', getByIdAdmin);
// An event page saved or deleted tells koott-f to drop its cached `events` reads (story 6.3; AD-8).
const clearsEvents = require('../utils/revalidate').revalidateAfter(['events']);
router.post('/admin', clearsEvents, createPage);
router.put('/admin/:id', clearsEvents, updatePage);
router.delete('/admin/:id', clearsEvents, deletePage);

module.exports = router;
