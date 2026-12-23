/**
 * POST /api/assessment-reports/{big-five | dass-21 | kalyana-raman}: a finished assessment from its
 * public page (story 5.1). Signed out; HEALTH DATA. The answers are stored, and the worker emails the
 * report to staff (services/assessmentReportService.js). Nothing here reads a submission back: no
 * route does, for any role.
 *
 * Body: { request_key, name, email, phone, dob: 'YYYY-MM-DD', sex, consent: { agreed: true, agreedAt },
 * answers, partner ('A' | 'B', Kalyana Raman only) }; utils/assessments/submission.js has the rules.
 *
 *   200 { success: true, message, data: { received: true } }: stored, now or by an earlier try with
 *       the same request_key and the same answers. It never says that the client gets a copy.
 *   400 VALIDATION_FAILED, errors: { field: message }     409 ALREADY_SUBMITTED: this key holds other
 *   400 BAD_REQUEST: not JSON                                 answers; change it to send these too
 *   413 PAYLOAD_TOO_LARGE     415 UNSUPPORTED_MEDIA_TYPE  429 RATE_LIMITED: every request counts
 *   503 or 408 NOT_SAVED: nothing was stored; try again with the same request_key
 *
 * Mounted before the app's own body parser. How large each body may be: middleware/bodyLimits.js.
 */
const express = require('express');
const logger = require('../utils/logger');
const { fail } = require('../utils/envelope');
const { createAssessmentLimiter } = require('../middleware/security');
const { PUBLIC_ROUTES, limitBody, fewValues, takeSubmission } = require('../middleware/bodyLimits');
const { readSubmission, SLUGS } = require('../utils/assessments/submission');
const { saveSubmission } = require('../services/assessmentReportService');

const router = express.Router();

const TOO_LONG = 'Your responses are too long to send. Please shorten the longest answers.';
const tooLong = (res) => fail(res, 413, TOO_LONG, 'PAYLOAD_TOO_LARGE');
const NOT_NOW = 'We could not save your responses just now. They are still on this page: please try again in a minute.';
const RECEIVED = 'Your responses have been received. Your psychologist will go through them with you.';

const jsonOnly = (req, res, next) => (req.is('application/json') ? next()
  : fail(res, 415, 'Please send the form as JSON.', 'UNSUPPORTED_MEDIA_TYPE'));

async function submit(slug, req, res) {
  const read = readSubmission(slug, req.body);
  if (!read.ok) return fail(res, 400, 'Please check your details and answers.', { code: 'VALIDATION_FAILED', errors: read.errors });
  let result;
  try {
    result = await saveSubmission(read.row);
  } catch (err) {
    logger.error({ event: 'assessment-reports.not-saved', assessment: slug, err }, 'An assessment submission could not be stored');
    return fail(res, 503, NOT_NOW, 'NOT_SAVED');
  }
  if (result.changed) return fail(res, 409, 'Your earlier responses were already received. To send these as well, please submit again.', 'ALREADY_SUBMITTED');
  return res.json({ success: true, message: RECEIVED, data: { received: true } });
}

router.use((req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
const limiter = createAssessmentLimiter(); // one count for the three pages
SLUGS.forEach((slug) => {
  const { max } = PUBLIC_ROUTES.find((r) => r.path === `/api/assessment-reports/${slug}`);
  router.post(`/${slug}`, limiter, jsonOnly, (req, res, next) => (limitBody(req, res, max, tooLong) ? undefined : next()),
    (req, res, next) => takeSubmission(req, res, next, (status) => fail(res, status, NOT_NOW, 'NOT_SAVED')),
    express.json({ limit: max, verify: fewValues }), (req, res) => (res.headersSent ? undefined : submit(slug, req, res)));
});

// The parser's error quotes the body it could not read, so it is neither logged nor passed on.
router.use((err, req, res, next) => {
  if (res.headersSent) return req.socket.destroy();
  if (err.type === 'entity.too.large' || err.type === 'too.many.values') return tooLong(res);
  if (err.status >= 400 && err.status < 500) return fail(res, 400, 'We could not read what was sent.', 'BAD_REQUEST');
  const safe = new Error('assessment submission failed');
  const name = String(err.name);
  if (name.length <= 40 && /^\w+$/.test(name)) safe.name = name;
  return next(safe);
});

module.exports = router;
