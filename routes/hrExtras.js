/**
 * /api/documents — staff document store with expiry (HR + the person themselves)
 * /api/safety     — urgent safety path to the clinical lead (controllers/hrExtrasController.js)
 */
const express = require('express');
const { publicMessage } = require('../utils/envelope');
const multer = require('multer');
const rateLimit = require('express-rate-limit');
const { authenticateToken } = require('../middleware/auth');
const { requireStaffMember, allowRoles } = require('../utils/staffRoles');
const c = require('../controllers/hrExtrasController');
// ?format=csv: the whole filtered list as a CSV download (admin redesign Phase 5)
const { csvOr } = require('../utils/csvExport');
const L = require('../utils/adminCsvLists');

const ALLOWED = /^(image\/(png|jpeg|webp)|application\/pdf|application\/(msword|vnd\.openxmlformats-officedocument\.wordprocessingml\.document))$/;
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 15 * 1024 * 1024 },
  fileFilter: (req, file, cb) => (ALLOWED.test(file.mimetype || '') ? cb(null, true) : cb(Object.assign(new Error('PDF, Word or image files only.'), { status: 400 }))),
});
const withFile = (req, res, next) => upload.single('file')(req, res, (err) => (err && err.code !== 'LIMIT_FILE_SIZE' // too large: server.js answers 413
  ? res.status(400).json({ success: false, message: publicMessage(err, 'The file could not be uploaded.') })
  : next(err)));

const documents = express.Router();
documents.use(authenticateToken, requireStaffMember);
documents.get('/', csvOr(c.listDocuments, L.documentsCsv), c.listDocuments);
documents.post('/', withFile, c.uploadDocument);
documents.get('/:id/file', c.openDocument);
documents.patch('/:id', c.updateDocument);
documents.delete('/:id', allowRoles('hr'), c.deleteDocument);

const safety = express.Router();
safety.use(authenticateToken, requireStaffMember);
safety.get('/lead', c.clinicalLead);
safety.put('/lead', c.setClinicalLead);
// Per person, not per IP: therapists sharing an office network must never block each
// other's URGENT safety alert. 10 in 10 minutes per person only stops a runaway script.
safety.post('/alerts', rateLimit({
  windowMs: 10 * 60 * 1000, max: 10, standardHeaders: true, legacyHeaders: false,
  keyGenerator: (req) => `safety-${req.user?.role === 'psychologist' ? 'p' : 'u'}:${req.user?.id}`,
  // JSON, so the 429 leaves in the AD-10 envelope (express-rate-limit's default is plain text).
  message: { success: false, message: 'Too many requests, please try again later.' },
}), c.raiseAlert);
// Each successful read of the alert list (JSON or the CSV export) writes one clinical-read
// audit entry: who, the list, the format and the status filter; never an alert's text
// (story 11.1, requirement 9; AD-20).
const { A: AUDIT } = require('../utils/auditActions');
const { auditClinicalReadOnSuccess } = require('../utils/clinicalReadAudit');
const alertListRead = auditClinicalReadOnSuccess(AUDIT.SAFETY_ALERTS_READ, 'safety_alert_list', null, (req) => ({
  format: String(req.query.format || '').toLowerCase() === 'csv' ? 'csv' : 'json',
  status: ['open', 'acknowledged', 'closed'].includes(req.query.status) ? req.query.status : 'all',
}));
safety.get('/alerts', alertListRead, csvOr(c.listAlerts, L.safetyAlertsCsv), c.listAlerts);
safety.patch('/alerts/:id', c.updateAlert);

module.exports = { documents, safety };
