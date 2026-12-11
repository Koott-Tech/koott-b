/**
 * Request ID Middleware
 *
 * Generates unique request ID for correlation and tracking
 * Adds X-Request-ID header to response
 *
 * Story 13.3: the rest of the request runs inside the logger's context, so every log line
 * written while it is handled (utils/logger.js, and console.* through the bridge) carries
 * this id, and utils/observability.js knows the request and the signed-in user.
 */

const crypto = require('crypto');
const { context } = require('../utils/logger');

const UUID_V4_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const requestIdMiddleware = (req, res, next) => {
  const incoming = req.headers['x-request-id'];
  const requestId = (incoming && typeof incoming === 'string' && UUID_V4_REGEX.test(incoming.trim()))
    ? incoming.trim()
    : crypto.randomUUID();
  
  // Attach to request for use in handlers
  req.requestId = requestId;
  
  // Add to response header
  res.setHeader('X-Request-ID', requestId);
  
  // Add to response locals for logging
  res.locals.requestId = requestId;
  
  context.run({ requestId, req, user: null }, next);
};

module.exports = requestIdMiddleware;
