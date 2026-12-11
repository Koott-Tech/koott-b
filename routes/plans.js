/**
 * The plans on sale (story 8.1; R8; AD-5, AD-8). Open: plan names, prices and what each
 * includes, with nobody's data in them; the Pricing page reads it before anyone signs in.
 * `buyable` is decided here (services/planService), never in the browser. Staff edit plans on
 * /api/admin/plans (routes/admin.js); each write clears this cache and koott-f's `plans` tag.
 */
const express = require('express');
const router = express.Router();
const { cachePublic } = require('../utils/cache');
const { publicList } = require('../controllers/plansController');

router.get('/', cachePublic(10 * 60 * 1000), publicList);

module.exports = router;
