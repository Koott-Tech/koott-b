/**
 * Audit Logger Service
 * 
 * Logs all admin actions for security and compliance purposes.
 * Stores audit logs in database for long-term retention.
 */

const { supabaseAdmin } = require('../config/supabase');
const env = require('../config/env');
const auditActions = require('./auditActions');
const { LIMITS, redactText, webAddress, browserName, newBudget, takeText, copyWithin, fitText, withoutSearch } = require('./redact');

/**
 * Redact PII from audit log object
 * @param {Object} auditLog - Audit log object
 * @returns {Object} Redacted audit log
 *
 * Bounded like every log line (story 5.9): utils/redact.js LIMITS. A text over the limit is
 * redacted as a log text is and cut with a mark, never passed on unchecked.
 */
/** A field that holds what a person, or a file of theirs, is called (first_name, clientName, fileName), or what somebody searched for. A bare "name" is an error's, a plan's or a page's. */
const PERSON_NAME = /^(?:first|last|full|display|client|user|patient|psychologist|therapist|employee|staff|customer|reviewer|author|lead|person|file|original)_?name$|^(?:search|query|q|term)$/i;

// Recursive PII redaction function
function redactPII(obj, depth = 0, visited = new WeakSet(), budget = newBudget()) {
  // Prevent infinite recursion
  if (depth > 10) return '[MAX_DEPTH]';
  
  // Handle null/undefined
  if (obj === null || obj === undefined) return obj;
  
  // Handle primitives
  if (typeof obj !== 'object') {
    // Check if string looks like email or IP
    if (typeof obj === 'string') {
      const max = takeText(obj, budget);
      if (obj.length > max) return redactText(obj, max);
      // Email pattern (the domain's first dot is found once: trying every dot is slow)
      if (/^[^\s@]+@[^\s@][^\s@.]*\.[^\s@]+$/.test(obj)) {
        const emailParts = obj.split('@');
        if (emailParts.length === 2) {
          const local = emailParts[0];
          const domain = emailParts[1];
          const maskedLocal = local.length > 2 
            ? local.substring(0, 1) + '***' + local.substring(local.length - 1)
            : '***';
          return `${maskedLocal}@${domain}`;
        }
        return '***@***';
      }
      // IP pattern
      if (/^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(obj)) {
        const ipParts = obj.split('.');
        if (ipParts.length === 4) {
          return `${ipParts[0]}.${ipParts[1]}.xxx.xxx`;
        }
        return 'xxx.xxx.xxx.xxx';
      }
    }
    return obj;
  }
  
  // Handle circular references
  if (visited.has(obj)) return '[CIRCULAR]';
  visited.add(obj);
  
  // Handle arrays
  if (Array.isArray(obj)) {
    return copyWithin(obj, budget, (item, _, room) => redactPII(item, depth + 1, visited, room));
  }
  
  // Handle objects
  const sensitiveKeys = ['user_email', 'email', 'ip_address', 'ip', 'user_id', 'password', 'token', 'secret'];
  
  return copyWithin(obj, budget, (value, key, room) => {
    if (PERSON_NAME.test(key) && value) return '[REDACTED]';
    const lowerKey = key.toLowerCase();
    if (!sensitiveKeys.some(sk => lowerKey.includes(sk.toLowerCase()))) {
      // Recursively redact nested objects
      return redactPII(value, depth + 1, visited, room);
    }
    // Redact sensitive keys
    if (lowerKey.includes('email')) {
      if (typeof value !== 'string' || value.length > takeText(value, room) || !value.includes('@')) return '[REDACTED]';
      const emailParts = value.split('@');
      if (emailParts.length !== 2) return '***@***';
      const local = emailParts[0];
      const maskedLocal = local.length > 2 
        ? local.substring(0, 1) + '***' + local.substring(local.length - 1)
        : '***';
      return `${maskedLocal}@${emailParts[1]}`;
    }
    if (lowerKey.includes('ip')) {
      if (typeof value === 'string' && /^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(value)) {
        const ipParts = value.split('.');
        return `${ipParts[0]}.${ipParts[1]}.xxx.xxx`;
      }
      return 'xxx.xxx.xxx.xxx';
    }
    return '[REDACTED]';
  });
}

/**
 * One console line: the label and the redacted value as JSON. When it is longer than a log
 * line may be, the long values get less room, so that the address, the browser and the time
 * behind a long `details` stay in it.
 */
function writeRedacted(write, label, value) {
  const max = LIMITS.text - label.length - 1;
  const render = (budget) => JSON.stringify(redactPII(value, 0, new WeakSet(), budget), null, 2);
  const budget = newBudget();
  const text = render(budget);
  write(label, budget.over || text.length > max ? fitText(render, max) : text);
}

/**
 * The row's `details`, no longer than a log line may be (story 5.9): what is over the limits is
 * cut with a mark, the short facts (field, from, to) first. Inside them, nothing changes.
 */
function boundedDetails(details) {
  const copy = (value, budget, depth = 0) => {
    if (typeof value === 'string') {
      const max = takeText(value, budget);
      return value.length > max ? redactText(value, max) : value;
    }
    if (value === null || typeof value !== 'object' || typeof value.toJSON === 'function') return value;
    return depth > 20 ? '[depth]' : copyWithin(value, budget, (v, _, room) => copy(v, room, depth + 1));
  };
  const budget = newBudget();
  const whole = copy(details, budget);
  return budget.over ? copy(details, newBudget({ items: 1000, fair: true })) : whole;
}

/**
 * What the row in audit_logs keeps, for as long as its action is kept (story 5.9).
 *   - Who did it, to which record, and what changed stay readable: the access log and a record's
 *     History show them (user_email, details), and a failed sign-in names the address tried.
 *   - The web address and the browser's name are shown on no screen and can hold what somebody
 *     typed (?search=..., ?email=...): emails, phone numbers and tokens are hidden there.
 *   - A text over its limit is cut with a mark.
 */
const ROW_TEXT = Object.freeze({ email: 320, id: 200 });
const upTo = (max) => (v) => (typeof v === 'string' && v.length > max ? redactText(v, max) : v);
function rowOf(entry) {
  return {
    ...entry,
    user_email: upTo(ROW_TEXT.email)(entry.user_email),
    resource_id: upTo(ROW_TEXT.id)(entry.resource_id),
    endpoint: webAddress(entry.endpoint),
    ip_address: upTo(ROW_TEXT.id)(entry.ip_address),
    user_agent: browserName(entry.user_agent),
    details: boundedDetails(entry.details),
  };
}

/**
 * A log line never names a private file (parallel AWS story 3.1, criterion 7). For these resources the
 * file's key is the resource_id and stands in the endpoint: when the row cannot be written, the lines
 * say the folder only, and of the database's error its code, because its text can repeat the row.
 */
const PRIVATE_FILES = Object.freeze(['session_attachment', 'payment_proof']);
function forLog(row) {
  const entry = { ...row, endpoint: row.endpoint && withoutSearch(row.endpoint) };
  if (!PRIVATE_FILES.includes(entry.resource)) return entry;
  const [before, folder, ...file] = String(entry.endpoint || '').split('/'); // "/<folder>/<key>", see routes/files.js
  return { ...entry, resource_id: '[file]', endpoint: before === '' && file.length ? `/${folder}/[file]` : '[file]' };
}
const errorForLog = (entry, error) => (PRIVATE_FILES.includes(entry.resource) ? { code: error?.code || error?.name || 'unknown' } : error);

class AuditLogger {
  /**
   * Log an admin action
   * @param {Object} params
   * @param {string} params.userId - Admin user ID
   * @param {string} params.userEmail - Admin user email
   * @param {string} params.userRole - Admin user role
   * @param {string} params.action - Action performed (e.g., 'UPDATE_USER_ROLE', 'DELETE_USER')
   * @param {string} params.resource - Resource affected (e.g., 'user', 'session', 'payment')
   * @param {string} params.resourceId - ID of affected resource
   * @param {string} params.endpoint - API endpoint called
   * @param {string} params.method - HTTP method
   * @param {Object} params.details - Additional details about the action
   * @param {string} params.ip - IP address of requester
   * @param {string} params.userAgent - User agent string
   */
  async logAction({
    userId,
    userEmail,
    userRole,
    action,
    resource,
    resourceId,
    endpoint,
    method,
    details = {},
    ip,
    userAgent
  }) {
    try {
      // Every action is listed in utils/auditActions.js (AD-20), which decides how long it is
      // kept; a test scans every write. An unlisted one is still written (a record is never
      // dropped) and said once here, so it can be added to the list.
      if (!auditActions.isKnown(action)) {
        console.warn(`⚠️ Audit action not in utils/auditActions.js: ${String(action).slice(0, 60)} (kept ${env.AUDIT_LOG_RETENTION_DAYS} days as a general entry)`);
      }
      // Handle null userId for failed authentication attempts
      // For failed logins, userId will be null, but we still want to log the attempt
      // If user_id column has NOT NULL constraint, we'll skip the insert but log to console
      const auditLog = {
        user_id: userId,
        user_email: userEmail,
        user_role: userRole,
        action: action,
        resource: resource,
        resource_id: resourceId,
        endpoint: endpoint,
        method: method,
        details: details,
        ip_address: ip,
        user_agent: userAgent,
        timestamp: new Date().toISOString()
      };

      // Try to insert into audit_logs table if it exists
      // SECURITY: Fail secure - if audit logging fails, we should know about it
      try {
        // Note: user_id column is nullable, so failed login attempts (null user_id) 
        // can be inserted into the database. This is the expected behavior.
        // If schema changes to require user_id, we'll catch the error and log to console as fallback.
        const { error } = await supabaseAdmin
          .from('audit_logs')
          .insert([rowOf(auditLog)]);

        if (error) {
          // Handle NOT NULL constraint violation for user_id (fallback for schema changes)
          // Note: Currently user_id is nullable, so this shouldn't happen, but kept as safety net
          if (error.code === '23502' && error.message.includes('user_id')) {
            // user_id is required but we don't have it (failed login attempt)
            // Log to console for security monitoring, but don't fail the request
            writeRedacted(console.warn, '⚠️ Audit log skipped (null user_id):', {
              action,
              user_email: userEmail,
              user_role: userRole,
              endpoint: forLog(auditLog).endpoint,
              ip_address: ip,
              reason: 'user_id is null (failed authentication attempt)'
            });
            // Return success since we've logged it to console
            return { success: true, loggedToConsole: true };
          }
          
          // Table might not exist - this is a critical security issue
          if (error.code === '42P01') { // Table doesn't exist
            console.error('🚨 CRITICAL: audit_logs table not found! Run migration: create_audit_logs_table.sql');
            writeRedacted(console.error, '🚨 Audit log (console only, redacted):', forLog(auditLog));
            // Don't throw - allow request to continue, but log critical error
            // In production, you might want to send alert to monitoring system
            return { success: false, error: 'Audit logs table not found', fallbackLogged: true };
          } else {
            // Other database errors - log and alert
            const shown = errorForLog(auditLog, error);
            console.error('🚨 CRITICAL: Failed to write audit log:', shown.message || shown);
            writeRedacted(console.error, '🚨 Audit log (console only, redacted):', forLog(auditLog));
            writeRedacted(console.error, '🚨 Error details (redacted):', shown);
            // Consider sending alert to monitoring system
            return { success: false, error: error.message || 'Failed to write audit log', fallbackLogged: true };
          }
        } else {
          // Success - return success only after successful DB insert
          console.log(`📋 Audit logged: ${action} by ${userId || 'unknown'} (${userRole})`);
          return { success: true };
        }
      } catch (dbError) {
        // Critical error - log and alert
        const shown = errorForLog(auditLog, dbError);
        console.error('🚨 CRITICAL: Exception writing audit log:', shown.message || shown);
        writeRedacted(console.error, '🚨 Audit log (console only, redacted):', forLog(auditLog));
        writeRedacted(console.error, '🚨 Error details (redacted):', shown);
        // In production, send alert to monitoring system
        // Don't throw - allow request to continue, but ensure monitoring is aware
        return { success: false, error: dbError.message || 'Exception writing audit log', fallbackLogged: true };
      }
    } catch (error) {
      console.error('❌ Error logging audit:', error);
      // Don't throw - audit logging failure shouldn't break the request
      return { success: false, error: error.message, fallbackLogged: true };
    }
  }

  /**
   * Log admin action from request object
   * Convenience method that extracts info from req object
   */
  async logRequest(req, action, resource, resourceId, details = {}) {
    if (!req.user) {
      return { success: false, error: 'No user in request' };
    }

    // MEDIUM-RISK FIX: Include request ID for correlation
    const requestId = req.requestId || req.headers['x-request-id'] || 'unknown';
    const enrichedDetails = {
      ...details,
      requestId: requestId
    };

    return this.logAction({
      userId: req.user.id,
      userEmail: req.user.email,
      userRole: req.user.role,
      action: action,
      resource: resource,
      resourceId: resourceId,
      endpoint: req.path || req.url,
      method: req.method,
      details: enrichedDetails,
      ip: (() => {
        const xff = req.headers['x-forwarded-for'];
        if (xff) {
          const first = String(xff).split(',')[0].trim();
          if (first) return first;
        }
        return req.ip || req.socket?.remoteAddress || null;
      })(),
      userAgent: req.headers['user-agent'] || 'Unknown'
    });
  }
}

// Singleton instance
const auditLogger = new AuditLogger();

module.exports = auditLogger;


