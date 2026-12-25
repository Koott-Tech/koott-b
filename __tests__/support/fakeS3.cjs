/**
 * An S3 in memory, in the place of utils/s3Client.js (parallel AWS story 3.1): send(command, input) and
 * signedGet(input, seconds), with S3's own answers and error names.
 *
 *   const s3 = createFakeS3(['private', 'public']);
 *   s3.state.mode = 'refuse' | 'hang' | 'dead' | null     every call from now on (null: works)
 *   s3.state.afterSave = 'hang' | 'cut'                     the file is saved, the answer never comes
 *   s3.files('private')                                    Map(key → { body, type, cacheControl, metadata, at })
 *   s3.open(url, now)                                      what a visitor gets at a link: status and body
 */
const crypto = require('crypto');

const awsError = (name, status) => Object.assign(new Error(`${name}: a-secret-file-name.png`), { name, $metadata: { httpStatusCode: status } });
const etagOf = (body) => `"${crypto.createHash('md5').update(body).digest('hex')}"`;

function createFakeS3(bucketNames) {
  const buckets = new Map(bucketNames.map((b) => [b, new Map()]));
  const state = { mode: null, afterSave: null, calls: [], pageSize: 1000 };
  const secret = crypto.randomBytes(8).toString('hex');
  const hang = (signal) => new Promise((_, reject) => { signal?.addEventListener('abort', () => reject(signal.reason)); });
  const inBucket = (name) => { const b = buckets.get(name); if (!b) throw awsError('NoSuchBucket', 404); return b; };

  const COMMANDS = {
    PutObject: async (i, signal) => {
      const files = inBucket(i.Bucket);
      if (i.IfNoneMatch === '*' && files.has(i.Key)) throw awsError('PreconditionFailed', 412);
      const body = Buffer.from(i.Body);
      if (i.ChecksumSHA256 !== crypto.createHash('sha256').update(body).digest('base64')) throw awsError('BadDigest', 400);
      files.set(i.Key, { body, type: i.ContentType, cacheControl: i.CacheControl, metadata: i.Metadata, at: new Date() });
      if (state.afterSave === 'hang') return hang(signal);
      if (state.afterSave === 'cut') throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
      return {};
    },
    HeadObject: async (i) => {
      const f = buckets.get(i.Bucket)?.get(i.Key);
      if (!f) throw awsError('NotFound', 404); // also for a bucket that is not there
      return { ContentLength: f.body.length, ContentType: f.type, CacheControl: f.cacheControl, Metadata: f.metadata, LastModified: f.at, ETag: etagOf(f.body) };
    },
    GetObject: async (i) => {
      const f = inBucket(i.Bucket).get(i.Key);
      if (!f) throw awsError('NoSuchKey', 404);
      const [, from, to] = /^bytes=(\d+)-(\d+)$/.exec(i.Range || '') || [];
      if (from && Number(from) >= f.body.length) throw awsError('InvalidRange', 416);
      const body = from ? f.body.subarray(Number(from), Number(to) + 1) : f.body;
      return { ContentType: f.type, ContentLength: body.length, ETag: etagOf(f.body), Body: { transformToByteArray: async () => new Uint8Array(body) } };
    },
    DeleteObject: async (i) => { inBucket(i.Bucket).delete(i.Key); return {}; },
    ListObjectsV2: async (i) => {
      const names = [...inBucket(i.Bucket).keys()].filter((k) => k.startsWith(i.Prefix || '')).sort();
      const entries = [];
      const folders = new Set();
      names.forEach((k) => {
        const cut = i.Delimiter ? k.indexOf(i.Delimiter, i.Prefix.length) : -1;
        if (cut < 0) entries.push(k); else folders.add(k.slice(0, cut + 1));
      });
      const from = Number(i.ContinuationToken || 0);
      const size = Math.min(i.MaxKeys || 1000, state.pageSize);
      return {
        Contents: entries.slice(from, from + size).map((Key) => ({ Key, Size: inBucket(i.Bucket).get(Key).body.length, ETag: crypto.createHash('md5').update(inBucket(i.Bucket).get(Key).body).digest('hex'), LastModified: inBucket(i.Bucket).get(Key).at })),
        CommonPrefixes: from ? [] : [...folders].map((Prefix) => ({ Prefix })),
        IsTruncated: from + size < entries.length,
        NextContinuationToken: from + size < entries.length ? String(from + size) : undefined,
      };
    },
  };

  const sign = (path, end) => crypto.createHmac('sha256', secret).update(`${path}|${end}`).digest('hex');
  return {
    state,
    files: (name) => buckets.get(name),
    send: async (name, input, { signal } = {}) => {
      state.calls.push([name, input]);
      if (state.mode === 'refuse') throw awsError('AccessDenied', 403);
      if (state.mode === 'dead') throw Object.assign(new Error('connect ECONNREFUSED'), { name: 'Error', code: 'ECONNREFUSED' });
      if (state.mode === 'hang') return hang(signal);
      return COMMANDS[name](input, signal);
    },
    signedGet: async ({ Bucket, Key }, seconds) => {
      const path = `/${Bucket}/${Key.split('/').map(encodeURIComponent).join('/')}`;
      const end = Date.now() + seconds * 1000;
      return `http://127.0.0.1:55999${path}?end=${end}&signature=${sign(path, end)}`;
    },
    /** Public access is blocked on both buckets: only a link with a true signature opens a file. */
    open: (link, now = Date.now()) => {
      const u = new URL(link);
      const end = u.searchParams.get('end');
      if (u.searchParams.get('signature') !== sign(u.pathname, end) || now > Number(end)) return { status: 403 };
      const [, bucket, ...key] = u.pathname.split('/');
      const f = buckets.get(bucket)?.get(key.map(decodeURIComponent).join('/'));
      return f ? { status: 200, body: f.body, type: f.type } : { status: 404 };
    },
  };
}

module.exports = { createFakeS3, awsError };
