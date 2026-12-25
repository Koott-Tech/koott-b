/**
 * koott-b's one way to stored files (story 11.2, requirement 3; AD-17). Nothing else in
 * koott-b calls `.storage` or `getPublicUrl` (__tests__/storageModule.test.js scans for it).
 *
 * STORAGE_MODE says where the files are (parallel AWS story 3.1). Callers do not change:
 *   supabase (default)  Supabase only, at STORAGE_URL when set, else SUPABASE_URL (config/supabase.js)
 *   both                S3 and Supabase; one store being down does not stop an upload (utils/filesInBoth.js)
 *   s3                  S3 only (utils/s3Files.js)
 * The last two are loaded only in their modes.
 *
 *   const storage = require('../utils/storage');
 *   await storage.put(bucket, key, buffer, { contentType, create: { allowedMimeTypes, fileSizeLimit } })
 *   await storage.remove(bucket, [key, ...])
 *   await storage.download(bucket, key)                 → { data: Blob | null, error }
 *   await storage.parts(bucket, key)                    → { data: { size, etag, read(start, end) }, error }: one file read
 *                                                       piece by piece; read → { data: Buffer, error }, both ends included,
 *                                                       and an error when the file was replaced meanwhile
 *   await storage.list(bucket, prefix, { limit, offset, sortBy })
 *   await storage.signedUrl(bucket, key, seconds)       → { url | null, error }
 *   storage.publicUrl(bucket, key)                      → { url | null, error } (public buckets only)
 *   await storage.ensureBucket(bucket, opts)            creates it when missing (private buckets private)
 *   await storage.setBucketPrivate(bucket)              the bucket stops serving public URLs
 *   await storage.look(bucket, key)                     → { data: { size, type, … }, error }, without the content
 *   storage.withClient(client)                          the same calls on another Supabase client
 *                                                       (scripts that target another project), in every mode
 *   storage.inBoth()                                    mode both only, else null: waitingRepairs(), repairCounts(),
 *                                                       repairFile(bucket, key), repairDue(ms), and for
 *                                                       scripts/file-copy (story 3.2) side('s3' | 'supabase')
 *                                                       and copyOne(bucket, key, { from, to })
 *
 * Every call answers { data, error } like supabase-js (signedUrl: { url, error }) and never throws,
 * except signedUrl for a private bucket asked for more than MAX_PRIVATE_LINK_SECONDS (a coding
 * error, thrown so no caller can hand out a long-lived link to a private file).
 *
 * A bucket is private unless it is on the short list PUBLIC_BUCKETS: one nobody listed is private.
 * Private ones hold clinical files and personal papers. They open only through a koott-b endpoint that checks the login (GET /api/files/:bucket/:key for session attachments and
 * payment proofs; the task-file and staff-document endpoints) and hands out a signed link of at
 * most 5 minutes. A missing private bucket is always created private.
 *
 * The blog / counselling image helpers that lived in utils/storageService.js are here too.
 */
const crypto = require('crypto');
const path = require('path');
const { plainKey } = require('./fileNames');
const env = require('../config/env');

/**
 * The only buckets whose files anyone may see. Every other one is private: never a public address,
 * signed links of at most 5 minutes, and in S3 always the private bucket. Production's `static` is not
 * `static-files` and is private there.
 */
const PUBLIC_BUCKETS = Object.freeze([
  'blog-images', 'counselling-images', 'profile-pictures', 'static-files', 'event-materials', 'therapist-voice',
  'events-poster', 'certificate-templates', // the image upload has always made these two public
]);
/** The folders production's old system has. Only these go to Supabase as well when STORAGE_MODE is both. */
const OLD_SYSTEM_BUCKETS = Object.freeze(['blog-images', 'counselling-images', 'event-materials', 'profile-pictures', 'manual-bookings', 'session-attachments', 'static']);
/** The private buckets GET /api/files/:bucket/:key opens (story 11.2, requirement 4). */
const FILE_ENDPOINT_BUCKETS = Object.freeze(['session-attachments', 'manual-bookings']);
/** Public media served (and cached) by the image proxy at /api/images/:bucket/:key. */
const PUBLIC_PROXY_BUCKETS = Object.freeze(['blog-images', 'counselling-images', 'profile-pictures', 'static-files', 'event-materials', 'therapist-voice']);
/**
 * A first part of a key in the private S3 bucket that is no folder of files: the reports of scripts/file-copy
 * (story 3.2) hold file names. Every call below answers "not found" for it, in every STORAGE_MODE.
 */
const REPORTS_FOLDER = 'file-copy-reports';
const isClosed = (bucket) => String(bucket).split('/')[0] === REPORTS_FOLDER;
const MAX_PRIVATE_LINK_SECONDS = 300;
const LIST_PAGE = 1000;

/** The buckets POST /api/admin/upload/image may write to. */
const IMAGE_UPLOAD_BUCKETS = Object.freeze(['profile-pictures', 'manual-bookings', 'session-attachments', 'blog-images', 'counselling-images', 'events-poster', 'certificate-templates']);
/**
 * Every bucket the four upload addresses for files up to 15 MB write to (story 5.9; the `files` routes
 * in middleware/bodyLimits.js). Whoever creates one gives it this limit, whatever its own files need.
 * One that exists keeps its limit: scripts/check-upload-limits.js lists those that are too low.
 */
const LARGE_FILE_BYTES = 15 * 1024 * 1024;
const LARGE_FILE_BUCKETS = Object.freeze([...IMAGE_UPLOAD_BUCKETS, 'task-files', 'staff-documents']);

/** How a missing private bucket is created (whichever route makes it first). */
const ATTACHMENT_MIME_TYPES = Object.freeze([
  'image/jpeg', 'image/png', 'image/webp', 'image/gif',
  'application/pdf',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'text/plain',
]);
const PRIVATE_BUCKET_OPTIONS = Object.freeze({
  'session-attachments': { allowedMimeTypes: ATTACHMENT_MIME_TYPES, fileSizeLimit: LARGE_FILE_BYTES },
  'manual-bookings': { allowedMimeTypes: ATTACHMENT_MIME_TYPES, fileSizeLimit: LARGE_FILE_BYTES },
  'task-files': { fileSizeLimit: LARGE_FILE_BYTES },
  'staff-documents': { fileSizeLimit: LARGE_FILE_BYTES },
});

const isPrivateBucket = (bucket) => !PUBLIC_BUCKETS.includes(bucket);

/** What a file of a bucket may be, for S3, which has no such settings: those the bucket is made with. */
const LIMITS = Object.freeze({
  ...PRIVATE_BUCKET_OPTIONS,
  'event-materials': { fileSizeLimit: 25 * 1024 * 1024 },
});
const limitsOf = (bucket, create = {}) => ({ ...(LIMITS[bucket] || {}), ...create, ...(PRIVATE_BUCKET_OPTIONS[bucket] || {}) });

// Lazy: scripts that only use withClient() need neither the app's client nor its settings.
const defaultClient = () => require('../config/supabase').supabaseAdmin;
const log = () => require('./logger');

const BLOG_IMAGES_BUCKET = 'blog-images';
const COUNSELLING_IMAGES_BUCKET = 'counselling-images';

/** True if a storage error means "bucket doesn't exist". */
function isBucketNotFoundError(err) {
  if (!err) return false;
  return String(err.statusCode) === '404' || /bucket not found/i.test(err.message || '');
}
const isAlreadyExists = (err) => /already exists|already_exists|duplicate/i.test(err?.message || '');

/**
 * Sanitize a key: reject empty / absolute, posix-normalize, refuse '..'.
 * @returns {{ valid: boolean, normalizedPath?: string, error?: string }}
 */
function sanitizeFilePath(filePath) {
  if (!filePath || typeof filePath !== 'string') {
    return { valid: false, error: 'Path is required' };
  }
  const trimmed = filePath.trim();
  if (trimmed === '' || path.isAbsolute(trimmed)) {
    return { valid: false, error: 'Empty or absolute path not allowed' };
  }
  let normalizedPath = trimmed.replace(/^\/+/, '');
  normalizedPath = path.posix.normalize(normalizedPath);
  const segments = normalizedPath.split('/');
  if (segments.includes('..') || normalizedPath === '.' || normalizedPath.startsWith('../')) {
    return { valid: false, error: 'Path traversal not allowed' };
  }
  return { valid: true, normalizedPath };
}

/** The koott-b path a private file is opened at (story 11.2, requirement 4). */
const fileEndpointPath = (bucket, key) => `/api/files/${bucket}/${key}`;
/** The image-proxy path of a public file. */
const proxyPath = (bucket, key) => `/api/images/${bucket}/${key}`;

/**
 * { bucket, key } from a stored koott-b file link (`/api/images/<bucket>/<key>` or
 * `/api/files/<bucket>/<key>`, relative or absolute), or null.
 */
function parseFileLink(url) {
  if (typeof url !== 'string') return null;
  const m = /\/api\/(?:images|files)\/([^/?#]+)\/([^?#]+)/.exec(url);
  if (!m) return null;
  let key = m[2];
  try { key = decodeURIComponent(key); } catch { return null; }
  const clean = sanitizeFilePath(key);
  return clean.valid ? { bucket: m[1], key: clean.normalizedPath } : null;
}

function makeStorage(getClient) {
  const st = () => getClient().storage;

  async function ensureBucket(bucket, options = {}) {
    const { public: isPublic = false, allowedMimeTypes, fileSizeLimit } = { ...options, ...(PRIVATE_BUCKET_OPTIONS[bucket] || {}) };
    try {
      const opts = { public: isPrivateBucket(bucket) ? false : Boolean(isPublic) };
      if (allowedMimeTypes) opts.allowedMimeTypes = allowedMimeTypes;
      if (fileSizeLimit) opts.fileSizeLimit = fileSizeLimit;
      const { error } = await st().createBucket(bucket, opts);
      if (error && !isAlreadyExists(error)) {
        log().warn({ event: 'storage.bucket-create-failed', bucket, err: error }, 'A storage bucket could not be created');
        return { data: null, error };
      }
      return { data: { name: bucket }, error: null };
    } catch (err) {
      log().warn({ event: 'storage.bucket-create-failed', bucket, err }, 'A storage bucket could not be created');
      return { data: null, error: err };
    }
  }

  async function getBucket(bucket) {
    try {
      return await st().getBucket(bucket);
    } catch (err) {
      return { data: null, error: err };
    }
  }

  /** Make a bucket private (no public URLs); creates it private when missing. */
  async function setBucketPrivate(bucket) {
    try {
      const got = await st().getBucket(bucket);
      if (got.error || !got.data) {
        if (!isBucketNotFoundError(got.error) && got.error) return { data: null, error: got.error };
        return ensureBucket(bucket, { public: false });
      }
      if (got.data.public === false) return { data: { name: bucket, public: false, changed: false }, error: null };
      const { error } = await st().updateBucket(bucket, {
        public: false,
        allowedMimeTypes: got.data.allowed_mime_types || undefined,
        fileSizeLimit: got.data.file_size_limit || undefined,
      });
      if (error) return { data: null, error };
      return { data: { name: bucket, public: false, changed: true }, error: null };
    } catch (err) {
      return { data: null, error: err };
    }
  }

  /**
   * Upload one object. opts: contentType, upsert (default false), cacheControl, and create
   * (bucket options: when the bucket is missing it is created with them and the upload tried
   * once more; a private bucket is always created private).
   */
  async function put(bucket, key, body, { contentType, upsert = false, cacheControl, create } = {}) {
    const upload = () => {
      const o = { upsert: Boolean(upsert) };
      if (contentType) o.contentType = contentType;
      if (cacheControl) o.cacheControl = cacheControl;
      return st().from(bucket).upload(key, body, o);
    };
    try {
      let res = await upload();
      if (res.error && create && isBucketNotFoundError(res.error)) {
        log().warn({ event: 'storage.bucket-missing', bucket }, 'Storage bucket missing; creating it');
        const made = await ensureBucket(bucket, create);
        if (made.error) return { data: null, error: made.error, bucketCreateFailed: true };
        res = await upload();
      }
      return { data: res.data ?? null, error: res.error ?? null };
    } catch (err) {
      return { data: null, error: err };
    }
  }

  async function remove(bucket, keys) {
    try {
      const res = await st().from(bucket).remove(Array.isArray(keys) ? keys : [keys]);
      return { data: res.data ?? null, error: res.error ?? null };
    } catch (err) {
      return { data: null, error: err };
    }
  }

  /** `fresh`: past every cache on the way, for a file that is compared (story 3.2). */
  async function download(bucket, key, { fresh = false } = {}) {
    try {
      const res = await (fresh ? st().from(bucket).download(key, { cacheNonce: crypto.randomUUID() }) : st().from(bucket).download(key));
      return { data: res.data ?? null, error: res.error ?? null };
    } catch (err) {
      return { data: null, error: err };
    }
  }

  /** Size, type and dates of one object, without its content. */
  async function look(bucket, key) {
    try {
      const { data, error } = await st().from(bucket).info(key);
      if (error || !data) return { data: null, error: error || { message: 'Object not found', statusCode: '404' } };
      return { data: { size: data.size, type: data.contentType || null, cacheControl: data.cacheControl || null, createdAt: data.createdAt || null, changedAt: data.lastModified || data.createdAt || null }, error: null };
    } catch (err) {
      return { data: null, error: err };
    }
  }

  /** One object to be read piece by piece. Its fingerprint is asked again after each piece. */
  async function parts(bucket, key) {
    try {
      const info = async () => {
        const { data, error } = await st().from(bucket).info(key);
        if (error || !data) throw error || Object.assign(new Error('Object not found'), { statusCode: '404' });
        return { size: Number(data.size) || 0, etag: data.etag || null };
      };
      const { size, etag } = await info();
      const read = async (start, end) => {
        try {
          const { data, error } = await st().from(bucket).setHeader('Range', `bytes=${start}-${end}`).download(key);
          if (error) return { data: null, error };
          const piece = Buffer.from(await data.arrayBuffer());
          if (piece.length !== end - start + 1 || (await info()).etag !== etag) throw Object.assign(new Error('The file changed while it was read'), { statusCode: '409' });
          return { data: piece, error: null };
        } catch (err) {
          return { data: null, error: err };
        }
      };
      return { data: { size, etag, read }, error: null };
    } catch (err) {
      return { data: null, error: err };
    }
  }

  async function list(bucket, prefix, opts) {
    try {
      const res = await st().from(bucket).list(prefix, opts);
      return { data: res.data ?? null, error: res.error ?? null };
    } catch (err) {
      return { data: null, error: err };
    }
  }

  /**
   * Every file of a folder, inner folders too: { files: [{ key, size, changedAt, stamp }], odd }, as in
   * utils/s3Files.js. By listV2: list() takes inner folders that differ only in capitals for one.
   */
  async function walk(bucket, { signal } = {}) {
    try {
      // A list answers "nothing" for a folder that is not there, or that this key may not see.
      const seen = await st().getBucket(bucket);
      if (seen.error || !seen.data) return { data: null, error: seen.error || { message: 'Bucket not found', statusCode: '404' } };
      const found = new Map();
      const cursors = new Set();
      let cursor;
      do {
        // Every page brings something new or is the last one: the list ends whatever the store says.
        const { data, error } = await st().from(bucket).listV2({ limit: LIST_PAGE, cursor }, { signal }); // eslint-disable-line no-await-in-loop
        // The folder is there, so what is "not found" is the call: a Supabase from before listV2.
        if (error) return { data: null, error: String(error.statusCode ?? error.status) === '404' ? Object.assign(new Error('This Supabase has no listV2'), { statusCode: '501', code: 'NoListV2' }) : error };
        const page = data?.objects;
        cursor = data?.hasNext ? data.nextCursor : null;
        if (!Array.isArray(page) || typeof data.hasNext !== 'boolean' || page.some((e) => found.has(e.name)) || (data.hasNext && (!cursor || cursors.has(cursor) || !page.length))) {
          return { data: null, error: Object.assign(new Error('File storage did not list everything'), { statusCode: '500' }) };
        }
        cursors.add(cursor);
        page.forEach((e) => found.set(e.name, e));
      } while (cursor);
      const all = [...found.values()];
      return {
        data: {
          files: all.filter((e) => plainKey(e.name)).map((e) => ({ key: e.name, size: e.metadata?.size ?? null, changedAt: e.updated_at || e.created_at || null, stamp: `${e.id} ${e.updated_at || ''} ${e.metadata?.eTag || ''} ${e.metadata?.size}` })),
          odd: all.filter((e) => !plainKey(e.name)).map((e) => e.name),
        },
        error: null,
      };
    } catch (err) {
      return { data: null, error: err };
    }
  }

  /** Every folder of the project: { folders: [{ name }], loose: 0 }, as in utils/s3Files.js. */
  async function folders() {
    try {
      const { data, error } = await st().listBuckets();
      return error || !data ? { data: null, error: error || new Error('File storage gave no list') } : { data: { folders: data.map((b) => ({ name: b.name || b.id })), loose: 0 }, error: null };
    } catch (err) {
      return { data: null, error: err };
    }
  }

  /** A signed link to one object; at most MAX_PRIVATE_LINK_SECONDS for a private bucket. */
  async function signedUrl(bucket, key, seconds) {
    const s = Number(seconds);
    if (!Number.isInteger(s) || s < 1) throw new RangeError('signedUrl: seconds must be a positive whole number');
    if (isPrivateBucket(bucket) && s > MAX_PRIVATE_LINK_SECONDS) {
      throw new RangeError(`signedUrl: a private bucket's link lasts at most ${MAX_PRIVATE_LINK_SECONDS} seconds`);
    }
    try {
      const { data, error } = await st().from(bucket).createSignedUrl(key, s);
      if (error || !data?.signedUrl) return { url: null, error: error || { message: 'No signed URL' } };
      return { url: data.signedUrl, error: null };
    } catch (err) {
      return { url: null, error: err };
    }
  }

  /**
   * The public URL of an object in a public bucket (story 3.13: the therapist voice intros, which
   * a browser's audio player fetches directly, with range requests). Never for a private bucket
   * (throws: a coding error). → { url | null, error }
   */
  function publicUrl(bucket, key) {
    if (isPrivateBucket(bucket)) throw new RangeError('publicUrl: a private bucket has no public URL');
    try {
      const { data } = st().from(bucket).getPublicUrl(key);
      if (!data?.publicUrl) return { url: null, error: { message: 'No public URL' } };
      return { url: data.publicUrl, error: null };
    } catch (err) {
      return { url: null, error: err };
    }
  }

  return { put, remove, download, parts, look, list, walk, folders, signedUrl, publicUrl, ensureBucket, getBucket, setBucketPrivate };
}

const supabaseFiles = makeStorage(defaultClient);

const plain = (value) => value && value.trim(); // the start check looks at them without spaces around
const s3Client = () => require('./s3Client').createS3Client({
  region: plain(env.S3_REGION),
  endpoint: plain(env.S3_ENDPOINT),
  credentials: env.S3_ACCESS_KEY_ID ? { accessKeyId: plain(env.S3_ACCESS_KEY_ID), secretAccessKey: plain(env.S3_SECRET_ACCESS_KEY) } : undefined,
});
/** Where scripts/file-copy/papers.js, and nothing else, keeps its reports: { s3, Bucket, folder }. */
const reportsInS3 = () => ({ s3: s3Client(), Bucket: plain(env.S3_PRIVATE_BUCKET), folder: REPORTS_FOLDER });

/** The stores for STORAGE_MODE both and s3, made on first use. */
let elsewhere = null;
function filesElsewhere(mode) {
  if (elsewhere?.mode === mode) return elsewhere.files;
  const problems = env.fileStoreProblems(); // scripts/ do not run env.check()
  if (problems.length) throw new Error(env.describe(problems));
  const { createS3Files } = require('./s3Files');
  const s3 = createS3Files({
    s3: s3Client(),
    privateBucket: plain(env.S3_PRIVATE_BUCKET),
    publicBucket: plain(env.S3_PUBLIC_BUCKET),
    mediaUrl: env.MEDIA_URL,
    isPrivate: isPrivateBucket,
    isClosed,
    limitsOf,
    maxLinkSeconds: MAX_PRIVATE_LINK_SECONDS,
  });
  const files = mode === 's3' ? s3 : require('./filesInBoth').createFilesInBoth({
    s3,
    supabase: supabaseFiles,
    rows: require('./fileRepairs'),
    mirrored: (bucket) => OLD_SYSTEM_BUCKETS.includes(bucket),
    mayCreate: () => env.koottEnv() !== 'production' && !env.atProduction().length,
    log,
  });
  elsewhere = { mode, files };
  return files;
}

/** The store of the mode set now. A wrong mode throws: files must not go where nobody looks for them. */
function files() {
  const mode = env.storageMode();
  return mode === 'supabase' ? supabaseFiles : filesElsewhere(mode);
}
/** walk and folders are one store's own; the copy asks for them by store: inBoth().side(store). */
const api = Object.fromEntries(Object.keys(supabaseFiles).filter((name) => !['walk', 'folders'].includes(name)).map((name) => [name, (bucket, ...args) => {
  if (!isClosed(bucket) || name === 'publicUrl') return files()[name](bucket, ...args); // no private folder has a public address
  return Promise.resolve({ data: null, url: null, error: Object.assign(new Error('Object not found'), { statusCode: '404' }) });
}]));
const inBoth = () => (env.storageMode() === 'both' ? files() : null);
const withClient = (client) => makeStorage(() => client);

/* ------------------------------------------------ blog and counselling images */

async function uploadBlogImage(fileBuffer, fileName, mimeType) {
  const { data, error } = await api.put(BLOG_IMAGES_BUCKET, fileName, fileBuffer, {
    contentType: mimeType, cacheControl: '3600', upsert: false, // never overwrite an existing file
    create: { public: true, allowedMimeTypes: ['image/jpeg', 'image/png', 'image/webp', 'image/gif'], fileSizeLimit: LARGE_FILE_BYTES },
  });
  if (error) {
    log().error({ event: 'storage.upload-failed', bucket: BLOG_IMAGES_BUCKET, err: error }, 'Blog image upload failed');
    return { success: false, error: error.message };
  }
  return { success: true, data };
}

async function deleteBlogImage(filePath) {
  const { error } = await api.remove(BLOG_IMAGES_BUCKET, [filePath]);
  if (error) {
    log().error({ event: 'storage.delete-failed', bucket: BLOG_IMAGES_BUCKET, err: error }, 'Blog image delete failed');
    return { success: false, error: error.message };
  }
  return { success: true };
}

function proxyUrlOf(bucket, filePath) {
  const result = sanitizeFilePath(filePath);
  if (!result.valid) {
    if (result.error && result.error.includes('traversal')) {
      log().warn({ event: 'storage.path-traversal', bucket }, 'Path traversal refused in an image path');
    }
    return null;
  }
  return proxyPath(bucket, result.normalizedPath);
}

/** The image-proxy URL of a blog image (public bucket). */
const getBlogImageUrl = (filePath) => proxyUrlOf(BLOG_IMAGES_BUCKET, filePath);

/** A signed URL for a blog image (public bucket, so any length). */
async function getBlogImageSignedUrl(filePath, expiresIn = 3600) {
  const result = sanitizeFilePath(filePath);
  if (!result.valid) return { success: false, error: result.error || 'Invalid file path' };
  const { url, error } = await api.signedUrl(BLOG_IMAGES_BUCKET, result.normalizedPath, expiresIn);
  if (error || !url) return { success: false, error: 'Failed to generate signed URL' };
  return { success: true, url };
}

function generateUniqueFileName(originalName, blogTitle) {
  const timestamp = Date.now();
  const extension = originalName.split('.').pop().toLowerCase();
  const slug = blogTitle
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/(^-|-$)/g, '')
    .substring(0, 30);
  return `blog-${slug}-${timestamp}.${extension}`;
}

function validateImageFile(file) {
  const allowedTypes = ['image/jpeg', 'image/jpg', 'image/png', 'image/webp', 'image/gif'];
  const maxSize = 5 * 1024 * 1024; // 5MB
  if (!file) return { valid: false, error: 'No file provided' };
  if (!allowedTypes.includes(file.mimetype)) {
    return { valid: false, error: 'Invalid file type. Only JPEG, PNG, WebP, and GIF are allowed' };
  }
  if (file.size > maxSize) return { valid: false, error: 'File too large. Maximum size is 5MB' };
  return { valid: true };
}

async function uploadCounsellingImage(fileBuffer, fileName, mimeType) {
  const { data, error } = await api.put(COUNSELLING_IMAGES_BUCKET, fileName, fileBuffer, {
    contentType: mimeType, cacheControl: '3600', upsert: true, // counselling pages overwrite
    create: { public: true, allowedMimeTypes: ['image/jpeg', 'image/png', 'image/webp', 'image/gif'], fileSizeLimit: LARGE_FILE_BYTES },
  });
  if (error) {
    log().error({ event: 'storage.upload-failed', bucket: COUNSELLING_IMAGES_BUCKET, err: error }, 'Counselling image upload failed');
    return { success: false, error: error.message };
  }
  return { success: true, data };
}

async function deleteCounsellingImage(filePath) {
  const { error } = await api.remove(COUNSELLING_IMAGES_BUCKET, [filePath]);
  if (error) {
    log().error({ event: 'storage.delete-failed', bucket: COUNSELLING_IMAGES_BUCKET, err: error }, 'Counselling image delete failed');
    return { success: false, error: error.message };
  }
  return { success: true };
}

const getCounsellingImageUrl = (filePath) => proxyUrlOf(COUNSELLING_IMAGES_BUCKET, filePath);

function generateCounsellingFileName(originalName, slug, imageType) {
  const timestamp = Date.now();
  const extension = originalName.split('.').pop().toLowerCase();
  const cleanSlug = slug
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/(^-|-$)/g, '');
  return `${cleanSlug}-${imageType}-${timestamp}.${extension}`;
}

module.exports = {
  ...api,
  withClient,
  reportsInS3,
  REPORTS_FOLDER,
  inBoth,
  PUBLIC_BUCKETS,
  OLD_SYSTEM_BUCKETS,
  FILE_ENDPOINT_BUCKETS,
  PUBLIC_PROXY_BUCKETS,
  IMAGE_UPLOAD_BUCKETS,
  LARGE_FILE_BUCKETS,
  LARGE_FILE_BYTES,
  MAX_PRIVATE_LINK_SECONDS,
  ATTACHMENT_MIME_TYPES,
  isPrivateBucket,
  limitsOf,
  isBucketNotFoundError,
  sanitizeFilePath,
  fileEndpointPath,
  proxyPath,
  parseFileLink,
  // blog and counselling images (were utils/storageService.js)
  uploadBlogImage,
  deleteBlogImage,
  getBlogImageUrl,
  getBlogImageSignedUrl,
  generateUniqueFileName,
  validateImageFile,
  uploadCounsellingImage,
  deleteCounsellingImage,
  getCounsellingImageUrl,
  generateCounsellingFileName,
};
