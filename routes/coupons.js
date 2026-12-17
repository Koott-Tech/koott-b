const express = require('express');
const router = express.Router();

const {
  listCoupons, createCoupon, updateCoupon, toggleCoupon,
  deleteCoupon, listRedemptions, checkCoupon,
} = require('../controllers/couponController');
const { authenticateToken, requireAdmin } = require('../middleware/auth');

/* Checkout: signed in so per-user redemption limits can be enforced. Every check counts
 * toward 10 per 15 minutes per client, successes included (story 12.2; SB-11), so codes
 * cannot be found by trying many. */
const validateLimiter = require('../middleware/security').createCouponValidateLimiter();
router.post('/validate', validateLimiter, authenticateToken, checkCoupon);

/* Admin dashboard. */
// ?format=csv: every coupon as a CSV download (admin redesign Phase 5)
router.get('/admin', authenticateToken, requireAdmin, require('../utils/csvExport').csvOr(listCoupons, require('../utils/adminCsvLists').couponsCsv), listCoupons);
router.post('/admin', authenticateToken, requireAdmin, createCoupon);
router.put('/admin/:id', authenticateToken, requireAdmin, updateCoupon);
router.patch('/admin/:id/toggle', authenticateToken, requireAdmin, toggleCoupon);
router.delete('/admin/:id', authenticateToken, requireAdmin, deleteCoupon);
router.get('/admin/:id/redemptions', authenticateToken, requireAdmin, listRedemptions);

module.exports = router;
