/**
 * Reads of clinical data by someone outside the care, written to the audit log (story 11.1,
 * requirement 9; AD-20). One entry per successful read, with a "reads of clinical data"
 * action from utils/auditActions.js (kept 365 days): who (the signed-in user), which record
 * (resource + id) and when. Never the content.
 *
 *   await logClinicalRead(req, A.PRIVATE_NOTES_READ, 'session', sessionId);
 *   router.get('/alerts', auditClinicalReadOnSuccess(A.SAFETY_ALERTS_READ, 'safety_alert_list'), …)
 *
 * Details may carry ids, counts, flags and short codes only (a format, a status filter): any
 * other value is dropped here, so no message text, summary, note, report or alert text can
 * reach an entry even if a caller passes one. Never throws and never fails the request.
 */
const auditLogger = require('./auditLogger');
const logger = require('./logger');
const { CLASSES, classOf } = require('./auditActions');

/** A value an entry may hold: a number, a boolean, null, or a short id-like code. */
const isSafeValue = (v) => v === null
  || typeof v === 'boolean'
  || (typeof v === 'number' && Number.isFinite(v))
  || (typeof v === 'string' && /^[A-Za-z0-9_.:-]{0,64}$/.test(v));

function safeDetails(details) {
  const out = {};
  Object.entries(details || {}).forEach(([k, v]) => { if (isSafeValue(v)) out[k] = v; });
  return out;
}

/** Write one clinical-read entry; resolves when written (or when the write failed). */
async function logClinicalRead(req, action, resource, resourceId, details) {
  try {
    if (classOf(action) !== CLASSES.CLINICAL_READ) {
      logger.warn({ event: 'audit.clinical-read-unlisted', action: String(action).slice(0, 60) }, 'Clinical read audited with an action outside the clinical-read class');
    }
    await auditLogger.logRequest(req, action, resource, resourceId == null ? null : String(resourceId), safeDetails(details));
  } catch (err) {
    logger.error({ event: 'audit.clinical-read-failed', err }, 'A clinical read could not be audited');
  }
}

/** Route middleware: once the request answered under 400, write the entry. */
const auditClinicalReadOnSuccess = (action, resource, idFrom, detailsFrom) => (req, res, next) => {
  res.on('finish', () => {
    if (res.statusCode >= 400) return;
    logClinicalRead(req, action, resource, idFrom ? idFrom(req) : null, detailsFrom ? detailsFrom(req) : undefined);
  });
  next();
};

module.exports = { logClinicalRead, auditClinicalReadOnSuccess, safeDetails };
