/**
 * Error reporting for koott-b (story 13.3; AD-21). The tracker is AWS CloudWatch: an error
 * is one redacted JSON line with "event": "exception" on stdout, which CloudWatch Logs
 * collects (metric filters and alarms are E17's). No vendor SDK, no AWS call from here.
 *
 *   const { captureException, setUser } = require('../utils/observability');
 *   captureException(err, { status: 502, jobName: 'session-reminders' });
 *   setUser(req.user.id, req.user.role);   // middleware/auth.js does this
 *
 * Off unless ERROR_TRACKING=on: then nothing is written here (the caller's ordinary error
 * log line still is). Controllers, routes and services report errors only through this
 * file (a test checks it).
 *
 * The line: event, err { name, message, stack }, requestId, method, route (the pattern, e.g.
 * /api/sessions/:id, never the URL or its query), status, userId, role; then any context
 * fields, all through utils/redact.js. setUser keeps an id and a role only, never a name,
 * phone or email.
 */
const logger = require('./logger');

const enabled = () => String(process.env.ERROR_TRACKING || '').trim().toLowerCase() === 'on';

/** The signed-in person for the rest of this request: an id and a role, nothing else. */
function setUser(id, role) {
  const store = logger.getContext();
  if (!store) return;
  store.user = id ? { id: String(id), role: role ? String(role) : undefined } : null;
}

/**
 * The route pattern of a request (/api/sessions/:id): no path values, no query. Inside a
 * router req.baseUrl holds the mount path; in the app-level error handler Express has reset
 * it, so the mount path is the request path minus as many segments as the route pattern has.
 */
function routePattern(req) {
  if (!req || !req.route || typeof req.route.path !== 'string') return undefined;
  const pattern = req.route.path;
  if (req.baseUrl) return `${req.baseUrl}${pattern}`;
  const pathOnly = String(req.originalUrl || req.url || '').split('?')[0];
  if (/[{*(]/.test(pattern)) return pattern; // wildcard / optional parts: segment count varies
  const patternSegments = pattern.split('/').filter(Boolean).length;
  const segments = pathOnly.split('/').filter(Boolean);
  if (segments.length < patternSegments) return pattern;
  const base = segments.slice(0, segments.length - patternSegments).join('/');
  return `${base ? `/${base}` : ''}${pattern === '/' && base ? '' : pattern}` || '/';
}

function captureException(err, context = {}) {
  if (!enabled()) return false;
  const error = err instanceof Error ? err : new Error(typeof err === 'string' ? err : 'Non-error thrown');
  const store = logger.getContext() || {};
  const req = context.req || store.req;
  const user = store.user || null;
  const { req: _drop, ...extra } = context;
  const line = {
    event: 'exception',
    err: error,
    ...(req ? { method: req.method, route: routePattern(req) } : {}),
    ...(user ? { userId: user.id, role: user.role } : {}),
    ...extra,
  };
  if (!line.requestId && req && req.requestId && !store.requestId) line.requestId = req.requestId;
  logger.error(line, error.message);
  return true;
}

/**
 * Process-level last resorts, registered by server.js. An unhandled rejection is reported
 * and the process keeps serving (as before); an uncaught exception is reported and the
 * process exits so the process manager restarts it cleanly (as before).
 */
function handleUnhandledRejection(reason) {
  logger.error({ err: reason instanceof Error ? reason : { message: String(reason) } }, 'Unhandled promise rejection');
  captureException(reason, { kind: 'unhandledRejection' });
}

function handleUncaughtException(err, exit = (code) => process.exit(code)) {
  logger.fatal({ err }, 'Uncaught exception, exiting');
  captureException(err, { kind: 'uncaughtException' });
  exit(1);
}

module.exports = { captureException, setUser, routePattern, enabled, handleUnhandledRejection, handleUncaughtException };
