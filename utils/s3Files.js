/**
 * koott-b's files in S3, with the calls and the answers of utils/storage.js (parallel AWS story 3.1).
 * Loaded by utils/storage.js, and only when STORAGE_MODE is both or s3.
 *
 * Two S3 buckets: one private, one for public media. A folder ("bucket" in Supabase's words) is the
 * first part of the key: manual-bookings/2027/a.png. place() alone chooses between the two, and a
 * folder that is not on the public list goes to the private one.
 *
 * Errors are { message, statusCode } like Supabase's, never with a file's name:
 *   404 not there · 409 exists · 413 / 415 too big / wrong type · 403 and others refused
 *   no statusCode: S3 did not answer, and nobody knows whether a save or a delete took hold
 */
const crypto = require('crypto');
const { withoutEndSlashes } = require('./linearText');
const { cleanKey, plainKey } = require('./fileNames');

/**
 * How long each question may take, tries again included. A silent S3 must not keep a person waiting, nor
 * keep the library's 50 connections: whoever gives up earlier passes a `signal`, and that ends the call.
 */
const LIMITS_MS = Object.freeze({ HeadObject: 5000, ListObjectsV2: 10000, DeleteObject: 10000, GetObject: 5000, PutObject: 30000 });
const BODY_MS = 30000; // for a file's content, once S3 has begun to answer
const ASK_MS = 3000; // is S3 there at all, before a file is sent
const PAGE = 1000;
const HEADS_AT_ONCE = 10;
/** What Supabase gives a file saved without them. */
const DEFAULT_TYPE = 'text/plain;charset=UTF-8';
const DEFAULT_CACHE = '3600';

const problem = (message, statusCode) => Object.assign(new Error(message), { name: 'StorageError', statusCode });
const notFound = () => problem('Object not found', '404');
const notThere = (err) => { if (err.statusCode === '404') return null; throw problem('File storage did not answer', undefined); };
const answer = (data) => ({ data, error: null });
const refused = (error) => ({ data: null, error });

const encodeKey = (key) => key.split('/').map(encodeURIComponent).join('/');

async function toBuffer(body) {
  if (Buffer.isBuffer(body)) return body;
  if (typeof Blob !== 'undefined' && body instanceof Blob) return Buffer.from(await body.arrayBuffer());
  return Buffer.from(body);
}

/** What went wrong, without the library's own text (it can hold a file's name or a link). */
function plainError(err) {
  if (err?.name === 'StorageError') return err;
  const status = err?.$metadata?.httpStatusCode;
  const name = String(err?.name || '');
  if (name === 'NoSuchBucket') return problem('File storage refused: a bucket is missing', '403');
  if (name === 'PreconditionFailed' || name === 'ConditionalRequestConflict') return problem('The resource already exists', '409');
  if (status === 404 || name === 'NoSuchKey' || name === 'NotFound') return notFound();
  if (status >= 400 && status < 500) return problem('File storage refused the request', '403');
  if (status >= 500) return problem('File storage failed', String(status));
  return problem('File storage did not answer. Please try again in a few minutes', undefined);
}

async function inTurns(items, atOnce, fn) {
  const out = [];
  for (let i = 0; i < items.length; i += atOnce) out.push(...await Promise.all(items.slice(i, i + atOnce).map(fn))); // eslint-disable-line no-await-in-loop
  return out;
}

const SORTS = {
  name: (f) => f.name,
  created_at: (f) => f.created_at || '',
  updated_at: (f) => f.updated_at || '',
  last_accessed_at: (f) => f.last_accessed_at || '',
};
/** One page of a list, sorted as Supabase sorts it. */
function pageOf(entries, { limit = 100, offset = 0, sortBy } = {}) {
  const by = SORTS[sortBy?.column] || SORTS.name;
  const way = sortBy?.order === 'desc' ? -1 : 1;
  const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
  return [...entries].sort((a, b) => way * compare(by(a), by(b)) || compare(a.name, b.name)).slice(offset, offset + limit);
}

/**
 * s3: utils/s3Client.js. isPrivate(folder), isClosed(folder) (not there for anybody), limitsOf(folder, create) → { allowedMimeTypes, fileSizeLimit }
 * and maxLinkSeconds come from utils/storage.js, which holds those rules.
 */
function createS3Files({ s3, privateBucket, publicBucket, mediaUrl, isPrivate, isClosed = () => false, limitsOf, maxLinkSeconds }) {
  const place = (folder, key) => {
    if (isClosed(folder)) throw notFound();
    return { Bucket: isPrivate(folder) ? privateBucket : publicBucket, Key: `${folder}/${cleanKey(key)}` };
  };
  const endsAt = (ms, signal) => (signal ? AbortSignal.any([signal, AbortSignal.timeout(ms)]) : AbortSignal.timeout(ms));
  const send = async (name, input, signal) => {
    try {
      return await s3.send(name, input, { signal: endsAt(LIMITS_MS[name], signal) });
    } catch (err) {
      throw plainError(err);
    }
  };
  /** Runs one call; its error becomes the answer. */
  const answered = async (fn) => {
    try { return answer(await fn()); } catch (err) { return refused(plainError(err)); }
  };

  /** Size, type and dates of one file; throws 404 only when the bucket itself says it is not there. */
  async function head(at, signal) {
    try {
      return await send('HeadObject', at, signal);
    } catch (err) {
      // HEAD says 404 for a missing bucket too: this asks the bucket, which names that fault.
      if (err.statusCode === '404') await send('ListObjectsV2', { Bucket: at.Bucket, Prefix: at.Key, MaxKeys: 1 }, signal);
      throw err;
    }
  }
  const facts = (h) => ({
    size: h.ContentLength ?? 0, type: h.ContentType || null, cacheControl: h.CacheControl || null, createdAt: h.Metadata?.created || new Date(h.LastModified || 0).toISOString(),
    savedAt: h.Metadata?.created || null, // only koott-b writes it: a file without it came from somewhere else
    changedAt: h.LastModified ? new Date(h.LastModified).toISOString() : null,
  });

  /** { size, type, cacheControl, createdAt } of one file, without its content. */
  const look = (folder, key, { signal } = {}) => answered(async () => facts(await head(place(folder, key), signal)));

  /** What Supabase's folder settings refuse, or null: S3 has none, so koott-b asks itself. */
  function overLimits(folder, size, contentType, create) {
    const { allowedMimeTypes, fileSizeLimit } = limitsOf(folder, create);
    const type = String(contentType || DEFAULT_TYPE).split(';')[0].trim().toLowerCase();
    const fits = (allowed) => allowed === type || (allowed.endsWith('/*') && type.startsWith(allowed.slice(0, -1)));
    if (allowedMimeTypes?.length && !allowedMimeTypes.some(fits)) return problem(`mime type ${type} is not supported`, '415');
    if (fileSizeLimit && size > fileSizeLimit) return problem('The object exceeded the maximum allowed size', '413');
    return null;
  }

  /**
   * `asked`: the caller has just had an answer from S3. Without it S3 is asked first, so that a silent one refuses soon.
   * `asItIs`: a file that is stored already is copied; today's limits are for new uploads.
   */
  function put(folder, key, body, { contentType, upsert = false, cacheControl, create, createdAt, signal, asked = false, asItIs = false } = {}) {
    return answered(async () => {
      const buffer = await toBuffer(body);
      const over = asItIs ? null : overLimits(folder, buffer.length, contentType, create);
      if (over) throw over;
      const at = place(folder, key);
      if (!asked) await head(at, endsAt(ASK_MS, signal)).catch((err) => { if (!err.statusCode) throw err; });
      const save = crypto.randomUUID();
      try {
        await send('PutObject', {
          ...at,
          Body: buffer,
          ContentType: contentType || DEFAULT_TYPE,
          CacheControl: isPrivate(folder) ? 'private, no-store' : `max-age=${cacheControl || DEFAULT_CACHE}`,
          ChecksumSHA256: crypto.createHash('sha256').update(buffer).digest('base64'), // S3 refuses anything else
          Metadata: { save, created: createdAt || new Date().toISOString() },
          ...(!upsert && { IfNoneMatch: '*' }),
        }, signal);
      } catch (err) {
        // The library tries again after a lost answer, and then finds its own first try. When S3 does not say whose
        // file it is, nothing is known: that is no "exists already", or a saved file would be in no list.
        const own = err.statusCode === '409' && (await head(at, signal).catch(notThere))?.Metadata?.save === save;
        if (!own) throw err;
      }
      return { path: cleanKey(key), fullPath: `${folder}/${cleanKey(key)}` };
    });
  }

  function remove(folder, keys, { signal } = {}) {
    return answered(async () => {
      const gone = [];
      for (const key of Array.isArray(keys) ? keys : [keys]) {
        const at = place(folder, key);
        // Supabase names the files it removed, and is content when one is not there.
        const there = await head(at, signal).catch((err) => { if (err.statusCode === '404') return null; throw err; }); // eslint-disable-line no-await-in-loop
        if (there) {
          await send('DeleteObject', at, signal); // eslint-disable-line no-await-in-loop
          gone.push({ name: cleanKey(key), bucket_id: folder });
        }
      }
      return gone;
    });
  }

  /** One limit until S3 begins to answer, then a longer one for the content: a large file on a slow line is no fault. */
  async function fetched(input, signal) {
    const slow = new AbortController();
    const end = signal ? AbortSignal.any([signal, slow.signal]) : slow.signal;
    // The library closes the connection when `end` comes; the content alone would not always notice.
    const ended = new Promise((_, reject) => { end.addEventListener('abort', () => reject(new Error('given up')), { once: true }); });
    ended.catch(() => {}); // it may come when nobody waits any more
    let timer = setTimeout(() => slow.abort(), LIMITS_MS.GetObject);
    try {
      const res = await Promise.race([s3.send('GetObject', input, { signal: end }), ended]);
      clearTimeout(timer);
      timer = setTimeout(() => slow.abort(), BODY_MS);
      return { bytes: await Promise.race([res.Body.transformToByteArray(), ended]), type: res.ContentType || '', etag: res.ETag };
    } finally {
      clearTimeout(timer);
    }
  }

  /** One file to be read piece by piece: { size, etag, read(start, end) }; utils/storage.js says how. */
  function parts(folder, key) {
    return answered(async () => {
      const at = place(folder, key);
      const { ContentLength: size = 0, ETag: etag = null } = await head(at);
      const read = (start, end) => answered(async () => {
        const got = await fetched({ ...at, Range: `bytes=${start}-${end}` });
        if (got.etag !== etag || got.bytes.length !== end - start + 1) throw problem('The file changed while it was read', '409');
        return Buffer.from(got.bytes);
      });
      return { size, etag, read };
    });
  }

  function download(folder, key, { signal } = {}) {
    return answered(async () => {
      const { bytes, type } = await fetched(place(folder, key), signal);
      return new Blob([bytes], { type });
    });
  }

  /** Every page of one S3 list. A list that says it goes on, and not where, is a fault: it would look complete. */
  async function eachPage(input, signal, use) {
    let next;
    do {
      const page = await send('ListObjectsV2', { ...input, MaxKeys: PAGE, ...(next && { ContinuationToken: next }) }, signal); // eslint-disable-line no-await-in-loop
      use(page);
      if (page.IsTruncated && (!page.NextContinuationToken || page.NextContinuationToken === next)) throw problem('File storage did not list everything', '500');
      next = page.IsTruncated ? page.NextContinuationToken : null;
    } while (next);
  }

  /**
   * Every file of a folder, inner folders too (story 3.2): { files: [{ key, size, changedAt, stamp }], odd }.
   * The stamp changes when the file does. odd: names no other call here can reach.
   */
  const walk = (folder, { signal } = {}) => answered(async () => {
    const { Bucket } = place(folder, '');
    const files = [];
    const odd = [];
    await eachPage({ Bucket, Prefix: `${folder}/` }, signal, (page) => (page.Contents || []).forEach((o) => {
      const key = o.Key.slice(folder.length + 1);
      if (key !== cleanKey(key) && key.endsWith('/') && !o.Size) return; // the console's mark for an empty folder, no file
      if (!plainKey(key)) odd.push(key);
      else files.push({ key, size: o.Size ?? null, changedAt: o.LastModified ? new Date(o.LastModified).toISOString() : null, stamp: `${o.ETag || ''} ${o.LastModified ? +new Date(o.LastModified) : ''} ${o.Size}` });
    }));
    return { files, odd };
  });

  /** The folders that hold something, in both buckets: [{ name, bucket, misplaced }]; loose: files in no folder. */
  const folders = ({ signal } = {}) => answered(async () => {
    const found = [];
    let loose = 0;
    for (const [bucket, Bucket] of [['private', privateBucket], ['public', publicBucket]]) {
      await eachPage({ Bucket, Prefix: '', Delimiter: '/' }, signal, (page) => { // eslint-disable-line no-await-in-loop
        loose += (page.Contents || []).length;
        (page.CommonPrefixes || []).forEach(({ Prefix }) => { const name = Prefix.slice(0, -1); if (!isClosed(name) || bucket !== 'private') found.push({ name, bucket, misplaced: isPrivate(name) !== (bucket === 'private') }); });
      });
    }
    return { folders: found, loose };
  });

  /** Files and inner folders directly under a prefix, as Supabase lists them. */
  function list(folder, prefix = '', { signal, ...opts } = {}) {
    return answered(async () => {
      const at = place(folder, prefix || '');
      const under = at.Key.endsWith('/') ? at.Key : `${at.Key}/`;
      const files = [];
      const folders = [];
      await eachPage({ Bucket: at.Bucket, Prefix: under, Delimiter: '/' }, signal, (page) => {
        (page.Contents || []).filter((o) => o.Key !== under).forEach((o) => files.push(o));
        (page.CommonPrefixes || []).forEach((p) => folders.push({ name: p.Prefix.slice(under.length, -1), id: null, updated_at: null, created_at: null, last_accessed_at: null, metadata: null }));
      });
      const found = opts.search ? (f) => f.name.toLowerCase().includes(String(opts.search).toLowerCase()) : () => true;
      const rough = files.map((o) => ({ name: o.Key.slice(under.length), id: o.Key, at: { Bucket: at.Bucket, Key: o.Key } }));
      const full = async (f) => {
        if (!f.at) return f;
        const h = await head(f.at, signal).catch((err) => { if (err.statusCode === '404') return null; throw err; });
        if (!h) return null; // deleted meanwhile
        const { size, type, cacheControl, createdAt } = facts(h);
        const updated = new Date(h.LastModified || createdAt).toISOString();
        return { name: f.name, id: f.id, updated_at: updated, created_at: createdAt, last_accessed_at: createdAt, metadata: { size, mimetype: type, cacheControl, contentLength: size, lastModified: updated } };
      };
      const all = [...folders, ...rough].filter(found);
      // The list itself has no type and no saving date. By name, only this page's files are asked for them.
      if (!opts.sortBy?.column || opts.sortBy.column === 'name') return (await inTurns(pageOf(all, opts), HEADS_AT_ONCE, full)).filter(Boolean);
      return pageOf((await inTurns(all, HEADS_AT_ONCE, full)).filter(Boolean), opts);
    });
  }

  /** A link to one file that is there; at most maxLinkSeconds for a private one. */
  async function signedUrl(folder, key, seconds) {
    const s = Number(seconds);
    if (!Number.isInteger(s) || s < 1) throw new RangeError('signedUrl: seconds must be a positive whole number');
    if (isPrivate(folder) && s > maxLinkSeconds) throw new RangeError(`signedUrl: a private bucket's link lasts at most ${maxLinkSeconds} seconds`);
    const res = await answered(async () => { const at = place(folder, key); await head(at); return s3.signedGet(at, s); });
    return { url: res.data, error: res.error };
  }

  /** The public media address, for a folder on the public list only (else it throws: a coding error). */
  function publicUrl(folder, key) {
    if (isPrivate(folder)) throw new RangeError('publicUrl: a private bucket has no public URL');
    return { url: `${withoutEndSlashes(mediaUrl)}/${folder}/${encodeKey(cleanKey(key))}`, error: null };
  }

  // A folder is only the first part of a key: there is nothing to make, and nobody can make it public.
  const ensureBucket = async (folder) => answer({ name: folder });
  const getBucket = async (folder) => {
    const { allowedMimeTypes, fileSizeLimit } = limitsOf(folder);
    return answer({ id: folder, name: folder, public: !isPrivate(folder), allowed_mime_types: allowedMimeTypes || null, file_size_limit: fileSizeLimit || null });
  };
  const setBucketPrivate = async (folder) => (isPrivate(folder)
    ? answer({ name: folder, public: false, changed: false })
    : refused(problem('This folder is on the public list (utils/storage.js)', '403')));

  return { put, remove, download, parts, list, look, walk, folders, signedUrl, publicUrl, ensureBucket, getBucket, setBucketPrivate, overLimits };
}

module.exports = { createS3Files, pageOf, cleanKey, toBuffer, problem, LIMITS_MS, BODY_MS, ASK_MS };
