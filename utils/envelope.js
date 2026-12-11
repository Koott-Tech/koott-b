/**
 * One error envelope for koott-b (story 13.3; AD-10, finding CH-17 / SB-23).
 *
 * Every JSON failure answers { success: false, message, code }:
 *   - message: safe to show; never an exception's text, a stack, a table or column name
 *     (that detail is logged with the request id instead).
 *   - code: the handler's own code if it sets one, else from the HTTP status (CODE_FOR_STATUS).
 *   - fields koott-f reads today stay: statusCode, error, details / errors (validation lists),
 *     retryAfter, attemptsLeft … (story 1.2 removes them when every caller uses its client).
 *
 *   const { fail } = require('../utils/envelope');
 *   return fail(res, 404, 'Session not found');                 // code NOT_FOUND
 *   return fail(res, 409, 'That slot is taken', 'SLOT_TAKEN');    // the handler's code
 *   return fail(res, 409, 'Nothing to undo', { reason: 'x' });   // extra fields
 *
 * envelopeMiddleware (server.js, first after the request id) puts every other failure body
 * (errorResponse, the limiters, hand-written { error, message } bodies) into the same shape.
 * publicMessage(err, fallback) is the only way a caught error's text may reach a response:
 * only when the error was thrown on purpose for the caller (a 4xx status or `expose`).
 */

const CODE_FOR_STATUS = {
  400: 'BAD_REQUEST',
  401: 'UNAUTHORIZED',
  403: 'FORBIDDEN',
  404: 'NOT_FOUND',
  409: 'CONFLICT',
  413: 'PAYLOAD_TOO_LARGE',
  422: 'VALIDATION_FAILED',
  429: 'RATE_LIMITED',
};
const codeForStatus = (status) => CODE_FOR_STATUS[status] || 'INTERNAL_ERROR';

const DEFAULT_MESSAGE = {
  400: 'The request could not be processed.',
  401: 'Please sign in to continue.',
  403: 'You do not have access to this.',
  404: 'Not found',
  409: 'This has changed since you opened it. Please refresh and try again.',
  413: 'The request is too large.',
  422: 'Please check your input.',
  429: 'Too many requests. Please try again later.',
};
const defaultMessage = (status) => DEFAULT_MESSAGE[status] || 'Something went wrong';

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v) && !Buffer.isBuffer(v);

/**
 * A failure body in the AD-10 shape. The handler's message and code win; `error` text is
 * the message when there is none (the old { error, message } bodies); stacks never go out.
 */
function toEnvelope(body, status) {
  const src = isPlainObject(body) ? body : { message: typeof body === 'string' ? body : undefined };
  const { stack: _stack, ...rest } = src;
  let message = typeof rest.message === 'string' && rest.message.trim() ? rest.message : undefined;
  if (!message && typeof rest.error === 'string' && rest.error.trim()) message = rest.error;
  if (!message) message = defaultMessage(status);
  const code = typeof rest.code === 'string' && rest.code.trim() ? rest.code : codeForStatus(status);
  return { ...rest, success: false, message, code };
}

/** Send a failure: fail(res, status, message, code?) or fail(res, status, message, extraFields?). */
function fail(res, status, message, codeOrExtra) {
  const extra = isPlainObject(codeOrExtra) ? codeOrExtra : (typeof codeOrExtra === 'string' ? { code: codeOrExtra } : {});
  return res.status(status).json(toEnvelope({ ...extra, message }, status));
}

/** Text of a caught error only when it was thrown for the caller (4xx or expose); else fallback. */
function publicMessage(err, fallback = 'Something went wrong') {
  if (!err || typeof err.message !== 'string' || !err.message) return fallback;
  if (err.expose === true) return err.message;
  // An HTTP client's error (axios, Google's gaxios) carries the other service's status, not
  // one we chose for our caller: its text stays in the log.
  if (err.config || err.response || err.request) return fallback;
  const status = Number(err.status || err.statusCode);
  return status >= 400 && status < 500 ? err.message : fallback;
}

/** Every res.json with a 4xx / 5xx status leaves in the AD-10 shape. */
function envelopeMiddleware(req, res, next) {
  const json = res.json.bind(res);
  res.json = (body) => {
    if (res.statusCode >= 400 && (isPlainObject(body) || body === undefined || body === null || typeof body === 'string')) {
      return json(toEnvelope(body, res.statusCode));
    }
    return json(body);
  };
  next();
}

module.exports = { CODE_FOR_STATUS, codeForStatus, defaultMessage, toEnvelope, fail, publicMessage, envelopeMiddleware };
