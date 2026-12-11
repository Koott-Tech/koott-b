/**
 * Tell koott-f that cached pages are stale (AD-8; stories 6.1, 6.2, 6.3).
 *
 * koott-f's server reads public content with a 300 s revalidate and a cache tag
 * (lib/api/tags). Its webhook, POST /api/revalidate, expires tags at once:
 *
 *   POST  FRONTEND_REVALIDATE_URL            (koott-f: https://<site>/api/revalidate)
 *   x-revalidate-secret: FRONTEND_REVALIDATE_SECRET   (koott-f: REVALIDATE_SECRET)
 *   content-type: application/json
 *   { "tags": ["pages"] }                    each tag one of TAGS; one unknown tag → 400
 *
 *   no body                                  the therapist listing call (utils/listingChanged):
 *                                            koott-f expires `therapists` and rebuilds Home
 *
 * revalidateTags(tags)  — one call; resolves { skipped } | { status } | { error }, never
 *                         rejects: a failed or unset webhook never fails the write that
 *                         asked for it (the 300 s timer still applies). Before calling, it
 *                         clears koott-b's own public cache, so koott-f's next read is fresh.
 * revalidateAfter(tags) — route middleware: once the answer is sent with a 2xx status,
 *                         calls revalidateTags(tags). Put it before the handler.
 *
 * Logs carry the tags and the HTTP status only: no URL, secret, body or person.
 */
const env = require('../config/env');
const logger = require('./logger');
const { globalCache } = require('./cache');

/** koott-f's lib/api/tags, in its order. A tag koott-f doesn't know refuses the whole call. */
const TAGS = Object.freeze(['therapists', 'blog', 'events', 'careers', 'plans', 'pages']);
const TIMEOUT_MS = 5000;

async function revalidateTags(tags) {
  const listingCall = tags === undefined;
  if (!listingCall) {
    const bad = !Array.isArray(tags) || !tags.length || tags.some((t) => !TAGS.includes(t));
    if (bad) {
      logger.warn({ event: 'revalidate.bad-tags' }, 'Revalidate not sent: tags must be a non-empty list of known tags');
      return { skipped: true, reason: 'bad-tags' };
    }
  }
  const tagList = listingCall ? ['therapists'] : [...new Set(tags)];

  globalCache.clearPrefix('public:');

  const url = env.FRONTEND_REVALIDATE_URL;
  const secret = env.FRONTEND_REVALIDATE_SECRET;
  if (!url || !secret) return { skipped: true, reason: 'unset' };

  const headers = { 'x-revalidate-secret': secret };
  const init = { method: 'POST', headers, signal: AbortSignal.timeout(TIMEOUT_MS) };
  if (!listingCall) {
    headers['content-type'] = 'application/json';
    init.body = JSON.stringify({ tags: tagList });
  }
  try {
    const res = await fetch(url, init);
    if (!res.ok) logger.warn({ event: 'revalidate.refused', tags: tagList, status: res.status }, 'koott-f refused the revalidate call');
    return { status: res.status };
  } catch (e) {
    const reason = (e && (e.name === 'TimeoutError' || e.name === 'AbortError')) ? 'timeout' : 'unreachable';
    logger.warn({ event: 'revalidate.failed', tags: tagList, reason }, 'koott-f revalidate webhook unreachable');
    return { error: reason };
  }
}

function revalidateAfter(tags) {
  return function revalidateOnSuccess(req, res, next) {
    res.on('finish', () => {
      if (res.statusCode >= 200 && res.statusCode < 300) revalidateTags(tags);
    });
    next();
  };
}

module.exports = { revalidateTags, revalidateAfter, TAGS, TIMEOUT_MS };
