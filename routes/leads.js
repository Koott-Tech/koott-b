/**
 * /api/leads — Operations lead pipeline (controllers/leadsController.js).
 * Operations + Admin manage leads; Marketing reads the per-source numbers.
 * POST /inbound is public (rate-limited): the website contact form.
 */
const express = require('express');
const rateLimit = require('express-rate-limit');
const router = express.Router();
const { authenticateToken } = require('../middleware/auth');
const { allowRoles } = require('../utils/staffRoles');
const c = require('../controllers/leadsController');

// The website's contact form posts here from the Next server, so every visitor would share
// that server's IP (one spammer = no enquiries for anyone). The Next route passes on the
// X-Forwarded-For it received with a shared secret (x-koott-relay: CONTACT_RELAY_SECRET);
// only then is the visitor's address, read TRUST_PROXY_HOPS entries further left than
// req.ip, the key. Without the secret the caller's own IP is (utils/clientIp, story 13.3).
const { limiterKey } = require('../utils/clientIp');
const inboundLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, max: 10, standardHeaders: true, legacyHeaders: false,
  keyGenerator: (req) => limiterKey(req),
  message: { success: false, message: 'Too many requests, please try again later.' },
});
router.post('/inbound', inboundLimiter, c.inboundLead);

router.use(authenticateToken);
router.get('/sources', allowRoles('operations', 'marketing'), require('../utils/csvExport').csvOr(c.leadSources, require('../utils/adminCsvLists').leadSourcesCsv), c.leadSources);
router.get('/event-results', allowRoles('operations', 'marketing'), c.eventResults);
const { logOnSuccess } = require('../utils/accessLog');
const byId = (r) => r.params.id;
// ?format=csv: the whole filtered list as a CSV download (admin redesign S3.4, utils/csvExport.js)
const { csvOr } = require('../utils/csvExport');
const { leadsCsv, accessLogCsv } = require('../utils/adminCsvLists');
router.get('/', allowRoles('operations'), csvOr(c.listLeads, leadsCsv), c.listLeads);
router.post('/', allowRoles('operations'), logOnSuccess('created', 'lead'), c.createLead);
router.patch('/:id', allowRoles('operations'), logOnSuccess('changed', 'lead', byId), c.updateLead);
router.post('/:id/convert', allowRoles('operations'), logOnSuccess('converted', 'lead', byId), c.convertLead);
router.post('/:id/contact', allowRoles('operations'), logOnSuccess('changed', 'lead', byId), c.logContact);
// The lead panel was opened (record of access)
router.post('/:id/viewed', allowRoles('operations'), logOnSuccess('viewed', 'lead', byId), (req, res) => res.json({ success: true, data: {} }));
// Operations: one timeline per client (lead source, bookings, payments, tasks)
router.get('/client-timeline/:id', allowRoles('operations'), c.clientTimeline);
// Where a client came from (Instagram, Google Ads, direct…) — the client profile popup
router.get('/client-source/:id', allowRoles('operations'), c.clientSource);
// Admin: the record of access for clients, leads and sessions
router.get('/access-log', require('../utils/staffRoles').allowRoles(), csvOr(c.accessLog, accessLogCsv), c.accessLog);
// One lead by id (the lead drawer's ?lead=<id> links). Last, so it never shadows /leads/<word>.
router.get('/:id', allowRoles('operations'), c.getLead);

module.exports = router;
