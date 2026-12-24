/**
 * Public proxy for Supabase Storage objects at /api/images/{bucket}/{key...}
 * Used by the Next app (next/image) and stored URLs. No auth: only public media buckets
 * (storage.PUBLIC_PROXY_BUCKETS) are served, through utils/storage (AD-17).
 *
 * Private buckets (session attachments, payment proofs) are not served here (story 11.2,
 * requirement 5; SB-10): a link stored before that story (report text, payments.receipt_url)
 * answers 308 to /api/files/{bucket}/{key}, which opens only for a signed-in, allowed person.
 */
const env = require('../config/env');
const express = require('express');
const path = require('path');
const storage = require('../utils/storage');
const logger = require('../utils/logger');

const router = express.Router();

const ALLOWED_BUCKETS = new Set(storage.PUBLIC_PROXY_BUCKETS);
/** Stored /api/images links to these move to the login-checked endpoint. */
const REDIRECTED_BUCKETS = new Set(storage.FILE_ENDPOINT_BUCKETS);

function contentTypeForFilename(filename) {
  const ext = path.extname(filename).toLowerCase();
  const map = {
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.png': 'image/png',
    '.webp': 'image/webp',
    '.gif': 'image/gif',
    '.svg': 'image/svg+xml',
    '.avif': 'image/avif',
    '.pdf': 'application/pdf',
    '.doc': 'application/msword',
    '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    '.ppt': 'application/vnd.ms-powerpoint',
    '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    '.txt': 'text/plain',
  };
  return map[ext] || 'application/octet-stream';
}

/** A key that leaves its bucket, however often its dots and slashes are encoded: no such picture. */
function climbsOut(key) {
  const plain = key.replace(/%(?:25)*2e/gi, '.').replace(/%(?:25)*(?:2f|5c)|\\/gi, '/');
  return path.posix.normalize(plain).split('/')[0] === '..';
}

async function serveImage(req, res) {
  try {
    let rel = req.path || '';
    if (!rel || rel === '/') {
      return res.status(400).json({ error: 'Path required' });
    }
    rel = rel.replace(/^\//, '');
    const firstSlash = rel.indexOf('/');
    if (firstSlash === -1) {
      return res.status(400).json({ error: 'Invalid path' });
    }

    const bucket = rel.slice(0, firstSlash);
    let objectKey = rel.slice(firstSlash + 1);
    if (!objectKey) {
      return res.status(400).json({ error: 'Object key required' });
    }

    if (climbsOut(objectKey)) return res.status(404).end();

    if (REDIRECTED_BUCKETS.has(bucket)) {
      // No file and no public cache: the key goes on as it came (still encoded).
      res.setHeader('Cache-Control', 'private, no-store');
      return res.redirect(308, `/api/files/${bucket}/${objectKey}`);
    }

    try {
      objectKey = decodeURIComponent(objectKey);
    } catch {
      return res.status(400).json({ error: 'Invalid encoding' });
    }

    if (!ALLOWED_BUCKETS.has(bucket)) {
      return res.status(403).json({ error: 'Bucket not allowed' });
    }

    const normalized = path.posix.normalize(objectKey);
    if (normalized.startsWith('..') || normalized.includes('/../')) {
      return res.status(400).json({ error: 'Invalid object key' });
    }

    const { data, error } = await storage.download(bucket, normalized);

    if (error || !data) {
      if (env.NODE_ENV === 'development') {
        logger.warn({ event: 'image-proxy.not-found', bucket }, 'Image proxy: object not found');
      }
      return res.status(404).end();
    }

    const buf = Buffer.from(await data.arrayBuffer());
    const ct = contentTypeForFilename(normalized);

    res.setHeader('Content-Type', ct);
    // Uploaded files get unique names (timestamp / id), so the CDN can keep them a week
    // and refresh in the background: each photo then skips the trip to this server.
    res.setHeader('Cache-Control', 'public, max-age=86400, s-maxage=604800, stale-while-revalidate=86400');
    res.setHeader('Content-Length', String(buf.length));

    if (req.method === 'HEAD') {
      return res.end();
    }
    return res.send(buf);
  } catch (e) {
    logger.error({ event: 'image-proxy.failed', err: e }, 'Image proxy failed');
    return res.status(500).end();
  }
}

// Express 4: use regex catch-all (plain '*' is not a reliable splat here)
router.get(/.*/, serveImage);
router.head(/.*/, serveImage);

module.exports = router;
