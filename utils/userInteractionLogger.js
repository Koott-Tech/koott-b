/**
 * User interaction log (booking, payment, receipt and reschedule steps).
 *
 * Story 13.3 (AD-21): the writer behind this module used to append each entry to a JSON
 * file per person in the Supabase Storage `logs` bucket (list, download and re-upload on
 * every call). That writer is retired: an entry is now one line through utils/logger.js on
 * stdout, redacted like every other line. The methods and their arguments are unchanged, so
 * the ~57 callers did not change. Nothing here reads the database or writes to storage.
 *
 * Each line: { event: 'user-interaction', action, status, userId, userRole, details, err }
 * at info level (warn when status is 'failure').
 */
const logger = require('./logger');

function write({ userId, userRole = 'client', action, status, details = {}, error = null }) {
  try {
    const fields = { event: 'user-interaction', action, status, userId, userRole, details };
    if (error) fields.err = error instanceof Error ? error : { message: error.message || String(error), code: error.code };
    const level = status === 'failure' ? 'warn' : 'info';
    logger[level](fields, `${action} ${status}`);
  } catch (_) { /* logging never breaks the request */ }
}

const userInteractionLogger = {
  /** One interaction. Returns a resolved promise, as the old fire-and-forget writer did. */
  logInteraction(entry) {
    write(entry || {});
    return Promise.resolve();
  },

  logBookingFlow({ userId, userRole = 'client', step, status, data = {}, error = null }) {
    return this.logInteraction({ userId, userRole, action: `booking_flow_${step}`, status, details: { step, ...data }, error });
  },

  logBooking({ userId, userRole = 'client', psychologistId, packageId, scheduledDate, scheduledTime, price, status, error = null, sessionId = null, detailedFlow = null }) {
    const details = { psychologistId, packageId, scheduledDate, scheduledTime, price, sessionId };
    if (detailedFlow && typeof detailedFlow === 'object') Object.assign(details, detailedFlow);
    return this.logInteraction({ userId, userRole, action: 'booking', status, details, error });
  },

  logPackageInteraction({ userId, userRole = 'client', packageId, packageType, action, status, error = null, details = {} }) {
    return this.logInteraction({ userId, userRole, action: `package_${action}`, status, details: { packageId, packageType, ...details }, error });
  },

  logReceipt({ userId, userRole = 'client', paymentId, sessionId, amount, status, error = null, action = 'view' }) {
    return this.logInteraction({ userId, userRole, action: `receipt_${action}`, status, details: { paymentId, sessionId, amount }, error });
  },

  logReschedule({ userId, userRole = 'client', sessionId, oldDate, oldTime, newDate, newTime, status, error = null }) {
    return this.logInteraction({ userId, userRole, action: 'reschedule', status, details: { sessionId, oldDate, oldTime, newDate, newTime }, error });
  },

  logMessage({ userId, userRole = 'client', sessionId, action, status, error = null, messageId = null }) {
    return this.logInteraction({ userId, userRole, action: `message_${action}`, status, details: { sessionId, messageId }, error });
  },
};

module.exports = userInteractionLogger;
