/**
 * Public proxy for Supabase Storage objects at /api/images/{bucket}/{key...}
 * Used by the Next app (next/image) and stored URLs. No auth: only public media buckets
 * (storage.PUBLIC_PROXY_BUCKETS) are served, through utils/storage (AD-17).
 *
 * Private buckets (session attachments, payment proofs) are not served here (story 11.2,
 * requirement 5; SB-10): a link stored before that story (report text, payments.receipt_url)
 * answers 308 to /api/files/{bucket}/{key}, which opens only for a signed-in, allowed person.
 *
 * Sound and video, and any request with Range, are read and sent in pieces of PIECE bytes, so that an
 * iPhone can play them and move the slider (story 8.3): 206 with the part asked for, 416 when it lies
 * behind the end. Range is answered for one range; several, or one we cannot read, get the whole file,
 * and so does If-Range when the file is not the one it names.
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
    '.mp3': 'audio/mpeg',
    '.m4a': 'audio/mp4',
    '.aac': 'audio/aac',
    '.ogg': 'audio/ogg',
    '.wav': 'audio/wav',
    '.mp4': 'video/mp4',
    '.m4v': 'video/mp4',
    '.mov': 'video/quicktime',
    '.webm': 'video/webm',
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

    if (req.headers.range || req.method === 'HEAD' || /^(audio|video)\//.test(contentTypeOf(bucket, normalized))) {
      return await serveParts(req, res, bucket, normalized);
    }

    const { data, error } = await storage.download(bucket, normalized);

    if (error || !data) {
      if (env.NODE_ENV === 'development') {
        logger.warn({ event: 'image-proxy.not-found', bucket }, 'Image proxy: object not found');
      }
      return none(res, 404);
    }

    const buf = Buffer.from(await data.arrayBuffer());
    const ct = pictureType(contentTypeOf(bucket, normalized), buf);

    res.setHeader('Content-Type', ct);
    res.setHeader('Cache-Control', KEEP);
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Content-Length', String(buf.length));
    return res.send(buf);
  } catch (e) {
    logger.error({ event: 'image-proxy.failed', err: e }, 'Image proxy failed');
    return res.headersSent ? res.destroy() : none(res, 500);
  }
}

/**
 * What a picture is, by its first bytes: some are named .jpg and are WebP (story 8.3). Only from one kind of
 * picture to another; a file that is no picture never becomes one, nor a picture something else.
 */
const PICTURES = [['image/jpeg', /^\xff\xd8\xff/], ['image/png', /^\x89PNG\r\n\x1a\n/], ['image/webp', /^RIFF[^]{4}WEBP/], ['image/gif', /^GIF8/], ['image/avif', /^[^]{4}ftypavi[fs]/]];
function pictureType(type, bytes) {
  if (!PICTURES.some(([t]) => t === type)) return type;
  const start = bytes.toString('latin1', 0, 12);
  return PICTURES.find(([, sign]) => sign.test(start))?.[0] || type;
}

/** A voice intro recorded in a browser is a .webm without a picture. */
const contentTypeOf = (bucket, key) => (bucket === 'therapist-voice' ? contentTypeForFilename(key).replace(/^video\//, 'audio/') : contentTypeForFilename(key));

// Uploaded files get unique names (timestamp / id), so the CDN can keep them a week
// and refresh in the background: each photo then skips the trip to this server.
const KEEP = 'public, max-age=86400, s-maxage=604800, stale-while-revalidate=86400';
const PIECE = 1024 * 1024;

/** No file, and nothing in front of us may remember that: it can be there a moment later. */
const none = (res, status) => res.status(status).set('Cache-Control', 'no-store').end();

/** The part a Range header asks for: { start, end }, 'outside' (416), or null: the whole file. */
function rangeOf(header, size) {
  const m = /^bytes=(\d{0,15})-(\d{0,15})$/i.exec(String(header || '').trim());
  if (!m || (!m[1] && !m[2])) return null;
  if (m[1] && m[2] && Number(m[1]) > Number(m[2])) return null;
  const start = m[1] ? Number(m[1]) : Math.max(size - Number(m[2]), 0);
  const end = m[1] && m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
  return start > end ? 'outside' : { start, end };
}

/** Waits until the visitor has taken what was sent; false when he is gone. */
const taken = (res) => new Promise((resolve) => {
  if (res.destroyed) { resolve(false); return; }
  const done = (ok) => () => { res.off('drain', go); res.off('close', gone); resolve(ok); };
  const go = done(true);
  const gone = done(false);
  res.once('drain', go).once('close', gone);
});

async function serveParts(req, res, bucket, key) {
  const { data: file, error } = await storage.parts(bucket, key);
  if (error || !file) return none(res, 404);
  const { size, etag } = file;
  res.setHeader('Accept-Ranges', 'bytes');
  if (etag) res.setHeader('ETag', etag);
  const unchanged = !req.headers['if-range'] || (etag && !etag.startsWith('W/') && req.headers['if-range'].trim() === etag);
  const part = req.method === 'GET' && unchanged ? rangeOf(req.headers.range, size) : null;
  if (part === 'outside') { res.setHeader('Content-Range', `bytes */${size}`); return none(res, 416); }
  const { start, end } = part || { start: 0, end: size - 1 };
  // The first piece before the first header: until then a fault can still be answered as one.
  const read = (from) => file.read(from, Math.min(from + PIECE - 1, end));
  if (req.fresh) return res.status(304).set('Cache-Control', KEEP).end();
  const first = req.method === 'GET' && size ? await read(start) : { data: null };
  if (first.error) return none(res, 404);
  let type = contentTypeOf(bucket, key);
  if (type.startsWith('image/') && size) {
    const top = start === 0 && first.data ? first : await file.read(0, Math.min(size, 12) - 1);
    if (top.error) return none(res, 404);
    type = pictureType(type, top.data);
  }

  res.status(part ? 206 : 200);
  res.setHeader('Content-Type', type);
  res.setHeader('Cache-Control', part ? `${KEEP}, no-transform` : KEEP); // a part must not be compressed
  res.setHeader('Content-Length', String(end - start + 1));
  if (part) res.setHeader('Content-Range', `bytes ${start}-${end}/${size}`);
  if (!first.data) return res.end();
  for (let at = start, piece = first; ;) {
    const flows = res.write(piece.data);
    at += piece.data.length;
    if (at > end) return res.end();
    if (!flows && !await taken(res)) return undefined; // eslint-disable-line no-await-in-loop
    if (res.destroyed) return undefined;
    piece = await read(at); // eslint-disable-line no-await-in-loop
    if (piece.error) return res.destroy(); // the length is promised: a cut line says that it is not all
  }
}

// Express 4: use regex catch-all (plain '*' is not a reliable splat here)
router.get(/.*/, serveImage);
router.head(/.*/, serveImage);

module.exports = router;
