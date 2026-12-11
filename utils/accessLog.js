/**
 * Record of access — "Log who viewed or changed a client or lead record"
 * (plans/Koott dashboards and tasks plan → Privacy and safety).
 *
 * Writes to the existing audit_logs table (utils/auditLogger) with resource
 * 'client' | 'lead' | 'session' and action 'VIEWED' | 'CHANGED' | 'CONVERTED' | 'CREATED'.
 * Never throws and never blocks the request.
 *
 * Changes carry `details: { field, from, to }` (admin redesign S2.7), one row per changed
 * field, so a drawer's History can read "Status changed booked → no_show by ops@… · 3 Dec".
 * Extra keys a change may carry:
 *   undoable: true      the change can be undone by POST /api/admin/sessions/:id/revert (S2.6)
 *   revert_of: <id>     this row undid the audit_logs row <id>
 *   via: '<action>'     which endpoint made it (no-show, cancel-only, transfer, …)
 * Values are statuses, ids, dates and amounts only: never names, phones, emails or notes.
 */
const auditLogger = require('./auditLogger');
const { RECORD_VERBS } = require('./auditActions');

/** Returns the write's promise (always resolves), so a caller may await it before answering. */
function logAccess(req, { action, resource, resourceId, details }) {
  try {
    const u = req.user || {};
    return Promise.resolve(auditLogger.logAction({
      userId: u.id || null,
      userEmail: u.email || null,
      userRole: u.role || null,
      // utils/auditActions.js lists the verbs (AD-20); an unlisted one is still written.
      action: RECORD_VERBS[action] || `RECORD_${String(action).toUpperCase()}`,
      resource,
      resourceId: resourceId ? String(resourceId) : null,
      endpoint: req.originalUrl,
      method: req.method,
      details: details || null,
      ip: req.ip || (req.headers && req.headers['x-forwarded-for']) || null,
      userAgent: (req.headers && req.headers['user-agent']) || null,
    })).catch(() => {});
  } catch (_) { /* never block */ return Promise.resolve(); }
}

/** One { field, from, to, ...extra } change; undefined becomes null so the JSON keeps the key. */
const change = (field, from, to, extra = {}) => ({ field, from: from ?? null, to: to ?? null, ...extra });

/**
 * Log each change as its own 'changed' row, and wait for the writes (so an Undo clicked
 * right after the answer finds the row). Marks the response so logOnSuccess does not add
 * a second, detail-less row for the same request.
 */
async function logChanges(req, res, resource, resourceId, changes) {
  const list = (changes || []).filter(Boolean);
  if (res && res.locals) res.locals.accessLogged = true;
  if (!list.length) {
    await logAccess(req, { action: 'changed', resource, resourceId });
    return;
  }
  await Promise.all(list.map((details) => logAccess(req, { action: 'changed', resource, resourceId, details })));
}

/** Route middleware: log once the request succeeded. idFrom(req) picks the record id. */
const logOnSuccess = (action, resource, idFrom) => (req, res, next) => {
  res.on('finish', () => {
    if (res.locals && res.locals.accessLogged) return; // the controller logged it with details
    if (res.statusCode < 400) logAccess(req, { action, resource, resourceId: idFrom ? idFrom(req) : null });
  });
  next();
};

module.exports = { logAccess, logOnSuccess, logChanges, change };
