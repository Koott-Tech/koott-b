/**
 * Supabase's storage in memory, behind the client calls utils/storage.js makes, with the answers of the
 * real one (storage-api 1.90; deploy/local-aws/filesFlow.js runs the same steps on that). Beside
 * fakeSupabase.cjs, which has no faults and no limits.
 *
 *   state.mode: 'refuse' | 'hang' | 'dead' | 'late' (only saves hang) | null
 *   state.damage: a save loses its first byte; state.notAccepted: every file is too big; state.keeps: a delete
 *   says it worked and the file stays
 */
const crypto = require('crypto');

const error = (statusCode, message, code) => ({ data: null, error: { name: 'StorageApiError', message, status: Number(statusCode) || 400, statusCode: String(statusCode), code } });
const LIMITS = { 'manual-bookings': { types: ['image/jpeg', 'image/png', 'image/webp', 'image/gif'], size: 15 * 1024 * 1024 } };

const etagOf = (body) => `"${require('crypto').createHash('md5').update(body).digest('hex')}"`;
const partOf = (body, range) => { const [, from, to] = /^bytes=(\d+)-(\d+)$/.exec(range || '') || []; return from ? body.subarray(Number(from), Number(to) + 1) : body; };

function createFakeSupabaseStorage() {
  const folders = new Map();
  const made = [];
  const state = { mode: null, noBuckets: false, calls: [], hidden: [], page: (entries) => entries };
  const at = (folder) => { if (!folders.has(folder)) folders.set(folder, new Map()); return folders.get(folder); };
  const answers = (fn, save = false, name = fn.name) => async (...args) => {
    state.calls.push(name || 'call');
    if (state.mode === 'refuse') return error(403, 'new row violates row-level security policy', 'AccessDenied');
    if (state.mode === 'dead') return { data: null, error: { name: 'StorageUnknownError', message: 'fetch failed' } };
    if (state.mode === 'hang' || (state.mode === 'late' && save)) return new Promise(() => {});
    if (state.noBuckets) return error(404, 'Bucket not found', 'NoSuchBucket');
    if (typeof args[0] === 'string' && /%(?![0-9a-f]{2})/i.test(args[0])) return error(400, `'/object/${args[0]}' is not a valid url component`);
    if (save && /[^\w/!\-.*'() &$@=;:+,?]/.test(args[0])) return error(400, `Invalid key: ${args[0]}`, 'InvalidKey');
    return fn(...args);
  };
  const missing = () => error(404, 'Object not found', 'NoSuchKey');
  const from = (folder) => ({
    setHeader(name, value) { this.range = value; return this; },
    upload: answers((key, body, opts = {}) => {
      const limit = LIMITS[folder];
      if (state.notAccepted) return error(413, 'The object exceeded the maximum allowed size', 'EntityTooLarge');
      if (limit && !limit.types.includes(opts.contentType)) return error(415, `mime type ${opts.contentType} is not supported`, 'InvalidMimeType');
      if (limit && body.length > limit.size) return error(413, 'The object exceeded the maximum allowed size', 'EntityTooLarge');
      if (at(folder).has(key) && !opts.upsert) return error(409, 'The resource already exists', 'ResourceAlreadyExists');
      at(folder).set(key, { body: Buffer.from(state.damage ? body.subarray(1) : body), type: opts.contentType || 'text/plain;charset=UTF-8', cacheControl: `max-age=${opts.cacheControl || 3600}`, at: at(folder).get(key)?.at || new Date(), changed: new Date() });
      return { data: { path: key, id: 'id', fullPath: `${folder}/${key}` }, error: null };
    }, true, 'upload'),
    info: answers((key) => {
      const f = at(folder).get(key);
      return f ? { data: { name: key, size: f.body.length, contentType: f.type, cacheControl: f.cacheControl, createdAt: f.at.toISOString(), lastModified: (f.changed || f.at).toISOString(), etag: etagOf(f.body) }, error: null } : missing();
    }),
    download(...args) { return answers((key) => { const f = at(folder).get(key); return f ? { data: new Blob([partOf(f.body, this.range)], { type: f.type }), error: null } : missing(); })(...args); },
    remove: answers((keys) => ({ data: keys.filter((k) => !state.keeps && at(folder).delete(k)).map((name) => ({ name, bucket_id: folder })), error: null }), false, 'remove'),
    createSignedUrl: answers((key, seconds) => (at(folder).has(key) ? { data: { signedUrl: `http://127.0.0.1:55998/${folder}/${encodeURIComponent(key)}?end=${Date.now() + seconds * 1000}` }, error: null } : missing())),
    list: answers((prefix = '', { limit = 100, offset = 0 } = {}) => {
      const under = prefix ? `${prefix}/` : '';
      const names = [...at(folder).keys()].filter((k) => k.startsWith(under));
      const files = names.filter((k) => !k.slice(under.length).includes('/')).map((k) => {
        const f = at(folder).get(k);
        return { name: k.slice(under.length), id: k, created_at: f.at.toISOString(), updated_at: (f.changed || f.at).toISOString(), metadata: { size: f.body.length, mimetype: f.type, eTag: crypto.createHash('md5').update(f.body).digest('hex') } };
      });
      const inner = [...new Set(names.filter((k) => k.slice(under.length).includes('/')).map((k) => k.slice(under.length).split('/')[0]))].map((name) => ({ name, id: null, metadata: null }));
      return { data: [...inner, ...files].sort((a, b) => (a.name < b.name ? -1 : 1)).slice(offset, offset + limit), error: null };
    }),
    /** Every file by its whole name. state.page(answer, offset) alters what one page answers. */
    listV2: answers(({ limit = 1000, cursor } = {}) => {
      if (state.noListV2) return error(404, `Route POST:/object/list-v2/${folder} not found`, 'Not Found');
      const from = Number(cursor || 0);
      const keys = [...at(folder).keys()].sort();
      const objects = keys.slice(from, from + limit).map((k) => { const f = at(folder).get(k); return { name: k, id: k, created_at: f.at.toISOString(), updated_at: (f.changed || f.at).toISOString(), metadata: { size: f.body.length, mimetype: f.type, eTag: crypto.createHash('md5').update(f.body).digest('hex') } }; });
      const hasNext = keys.length > from + limit;
      return { data: state.page({ folders: [], objects, hasNext, ...(hasNext && { nextCursor: String(from + limit) }) }, from), error: null };
    }),
  });
  /** state.hidden: folders that are not there, or that the key may not see. */
  const getBucket = answers((folder) => (state.hidden.includes(folder) ? error(404, 'Bucket not found', 'NoSuchBucket') : { data: { name: folder }, error: null }));
  const listBuckets = answers(() => ({ data: [...folders.keys()].map((name) => ({ name })), error: null }));
  return {
    client: { storage: { from, getBucket, listBuckets, createBucket: async (name) => { made.push(name); return { data: { name }, error: null }; } } },
    state,
    made,
    clear: () => folders.clear(),
    file: (folder, key) => at(folder).get(key) || null,
    place: (folder, key, text, type) => (text === null ? at(folder).delete(key) : at(folder).set(key, { body: Buffer.from(text), type, at: new Date() })),
    open: (url) => { const u = new URL(url); return { status: Date.now() < Number(u.searchParams.get('end')) ? 200 : 400 }; },
  };
}

module.exports = { createFakeSupabaseStorage };
