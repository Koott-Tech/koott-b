/**
 * GET /api/files/:bucket/:key — private files open only here (story 11.2, requirement 4;
 * SB-10; AD-17, AD-20).
 *
 *   session-attachments   therapist "Message to Operations" attachments and admin "Attachments
 *                         for Operations": psychologist, admin, superadmin, operations
 *   manual-bookings       payment proofs, no-show and transfer fee receipts: finance, admin,
 *                         superadmin, operations
 *
 * Signed out 401; a role whose screens don't open the bucket 403; any other bucket, a bad or
 * missing key 404; otherwise 302 to a signed link valid storage.MAX_PRIVATE_LINK_SECONDS (300 s).
 * Every answer: Cache-Control: private, no-store. Each opening writes one audit entry, with no
 * file content: an attachment SESSION_ATTACHMENT_OPENED (reads of clinical data), a proof
 * PAYMENT_PROOF_OPENED (personal-data lifecycle). The roles follow today's screens, not the
 * session (Assumed 2026-12-11, story 11.2): attachment keys are random UUIDs linked to a
 * session only inside report text.
 */
const express = require('express');
const { authenticateToken } = require('../middleware/auth');
const { fail } = require('../utils/envelope');
const storage = require('../utils/storage');
const auditLogger = require('../utils/auditLogger');
const logger = require('../utils/logger');
const { A: AUDIT } = require('../utils/auditActions');
const { logClinicalRead } = require('../utils/clinicalReadAudit');

const router = express.Router();

const ROLES_BY_BUCKET = Object.freeze({
  'session-attachments': ['psychologist', 'admin', 'superadmin', 'operations'],
  'manual-bookings': ['finance', 'admin', 'superadmin', 'operations'],
});
const LINK_SECONDS = storage.MAX_PRIVATE_LINK_SECONDS;

const noStore = (req, res, next) => { res.setHeader('Cache-Control', 'private, no-store'); next(); };

/** { bucket, key } from the request path, or null (key decoded, normalised, never climbing out). */
function target(req) {
  const rel = String(req.path || '').replace(/^\//, '');
  const slash = rel.indexOf('/');
  if (slash < 1) return null;
  const bucket = rel.slice(0, slash);
  let key = rel.slice(slash + 1);
  try { key = decodeURIComponent(key); } catch { return { bucket, key: null }; }
  const clean = storage.sanitizeFilePath(key);
  return { bucket, key: clean.valid ? clean.normalizedPath : null };
}

async function audit(req, bucket, key) {
  if (bucket === 'session-attachments') {
    await logClinicalRead(req, AUDIT.SESSION_ATTACHMENT_OPENED, 'session_attachment', key, { bucket });
    return;
  }
  try {
    await auditLogger.logRequest(req, AUDIT.PAYMENT_PROOF_OPENED, 'payment_proof', key, { bucket });
  } catch (err) {
    logger.error({ event: 'audit.payment-proof-failed', err }, 'A payment proof opening could not be audited');
  }
}

async function openFile(req, res) {
  try {
    const t = target(req);
    if (!t || !Object.prototype.hasOwnProperty.call(ROLES_BY_BUCKET, t.bucket)) return fail(res, 404, 'File not found.');
    if (!ROLES_BY_BUCKET[t.bucket].includes(req.user?.role)) return fail(res, 403, 'You do not have access to this file.');
    if (!t.key) return fail(res, 404, 'File not found.');
    const { url } = await storage.signedUrl(t.bucket, t.key, LINK_SECONDS);
    if (!url) return fail(res, 404, 'File not found.');
    await audit(req, t.bucket, t.key);
    return res.redirect(302, url);
  } catch (err) {
    logger.error({ event: 'files.open-failed', err }, 'A private file could not be opened');
    return fail(res, 500, 'The file could not be opened.');
  }
}

router.use(noStore);
router.use(authenticateToken);
router.get(/.*/, openFile);

module.exports = router;
module.exports.ROLES_BY_BUCKET = ROLES_BY_BUCKET;
