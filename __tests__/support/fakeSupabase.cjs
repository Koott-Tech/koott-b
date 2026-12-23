/**
 * An in-memory stand-in for the Supabase client (config/supabase.js), for the money and
 * login journey tests. No network: every query runs against plain arrays.
 *
 * It understands the query-builder calls the payment, booking, refund and phone-login code
 * uses: select / insert / update / upsert / delete, the eq / neq / in / is / gt / gte / lt /
 * lte / not / match filters, order, limit, range, single, maybeSingle and count. Embedded
 * selects ("user:users(email)") are resolved by the <alias>_id or <table>_id column.
 * Anything it does not model (or, ilike, contains) is accepted and ignored; rpc runs the SQL
 * functions in RPC below and ignores any other.
 *
 * Kept as .cjs so jest's testMatch (**\/__tests__/**\/*.js) does not run it as a suite.
 *
 *   jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
 *   const fake = require('./support/fakeSupabase.cjs');
 *   fake.reset({ payments: [...], clients: [...] });
 *   fake.rows('sessions')        // what the code wrote
 *   fake.failNext('payments', 'insert', { message: 'boom' })
 */
const crypto = require('crypto');

let tables = {};
let failures = [];
const log = [];

// Column defaults the code relies on (from the migrations), applied on insert.
const DEFAULTS = {
  refund_requests: { status: 'pending', source: 'staff', currency: 'INR' }, // 0023_refund_requests.sql
  assessment_submissions: { email_attempts: 0, email_error: null, emailed_at: null, email_sent_to: [] }, // 0060
  tasks: { updated_at: new Date(0).toISOString() }, // 0006: now(), here one that is told apart from a later one
  phone_verifications: { attempts: 0, verified_at: null }, // 0009
};

// Unique keys the code relies on (from the migrations): an insert that repeats one answers
// 23505 as Postgres does, so a claim-by-insert guard can be tested.
const UNIQUE = {
  manual_booking_requests: ['request_key'], // 0051_manual_booking_request_key.sql (story 12.1)
  client_packages: ['payment_id'], // 0053_plan_purchases.sql (story 8.2): one plan purchase per payment
  assessment_submissions: ['request_key'], // 0060_assessment_submissions_one_shape.sql (story 5.1)
  blogs: ['wix_post_id'], // 0062_blog_wix_post_id.sql (story 8.2)
  receipts: ['receipt_number'], // 0001 receipts_receipt_number_key
};

const clone = (v) => (v == null ? v : JSON.parse(JSON.stringify(v)));
const table = (name) => (tables[name] = tables[name] || []);

function reset(seed = {}) {
  tables = {};
  failures = [];
  log.length = 0;
  buckets = new Map();
  Object.entries(seed).forEach(([name, rows]) => { tables[name] = clone(rows); });
}

// ── storage (story 11.2): buckets of objects in memory ─────────────────────────
// fake.seedStorage({ 'session-attachments': { public: false, objects: { 'a.pdf': 'bytes' } } })
// fake.bucket('session-attachments')  → { public, objects: Map(key → { body, contentType }) } | undefined
let buckets = new Map();
const NOT_FOUND_BUCKET = () => ({ statusCode: '404', message: 'Bucket not found' });
const NOT_FOUND_OBJECT = () => ({ statusCode: '404', message: 'Object not found' });
function seedStorage(spec = {}) {
  Object.entries(spec).forEach(([name, b]) => {
    const objects = new Map();
    Object.entries(b.objects || {}).forEach(([key, body]) => objects.set(key, { body: Buffer.from(String(body)), contentType: null }));
    buckets.set(name, { public: Boolean(b.public), allowed_mime_types: b.allowed_mime_types || null, file_size_limit: b.file_size_limit || null, objects });
  });
}
const bucket = (name) => buckets.get(name);
const storage = {
  createBucket: async (name, opts = {}) => {
    if (buckets.has(name)) return { data: null, error: { statusCode: '409', message: 'The resource already exists' } };
    buckets.set(name, { public: Boolean(opts.public), allowed_mime_types: opts.allowedMimeTypes || null, file_size_limit: opts.fileSizeLimit || null, objects: new Map() });
    return { data: { name }, error: null };
  },
  getBucket: async (name) => {
    const b = buckets.get(name);
    if (!b) return { data: null, error: NOT_FOUND_BUCKET() };
    return { data: { id: name, name, public: b.public, allowed_mime_types: b.allowed_mime_types, file_size_limit: b.file_size_limit }, error: null };
  },
  updateBucket: async (name, opts = {}) => {
    const b = buckets.get(name);
    if (!b) return { data: null, error: NOT_FOUND_BUCKET() };
    if (opts.public !== undefined) b.public = Boolean(opts.public);
    return { data: { message: 'Successfully updated' }, error: null };
  },
  from: (name) => ({
    upload: async (key, body, opts = {}) => {
      const b = buckets.get(name);
      if (!b) return { data: null, error: NOT_FOUND_BUCKET() };
      if (b.objects.has(key) && !opts.upsert) return { data: null, error: { statusCode: '409', message: 'The resource already exists' } };
      b.objects.set(key, { body: Buffer.isBuffer(body) ? body : Buffer.from(String(body)), contentType: opts.contentType || null });
      return { data: { path: key }, error: null };
    },
    download: async (key) => {
      const o = buckets.get(name)?.objects.get(key);
      if (!o) return { data: null, error: NOT_FOUND_OBJECT() };
      return { data: new Blob([o.body]), error: null };
    },
    createSignedUrl: async (key, seconds) => {
      const o = buckets.get(name)?.objects.get(key);
      if (!o) return { data: null, error: NOT_FOUND_OBJECT() };
      return { data: { signedUrl: `http://127.0.0.1:54321/storage/v1/object/sign/${name}/${key}?token=fake-signed&expires_in=${seconds}` }, error: null };
    },
    // As supabase-js: built from the project URL, whether or not the object exists (story 3.13).
    getPublicUrl: (key) => ({ data: { publicUrl: `http://127.0.0.1:54321/storage/v1/object/public/${name}/${key}` } }),
    remove: async (keys) => {
      const b = buckets.get(name);
      (keys || []).forEach((k) => b?.objects.delete(k));
      return { data: [], error: null };
    },
    list: async (prefix = '') => {
      const b = buckets.get(name);
      if (!b) return { data: null, error: NOT_FOUND_BUCKET() };
      const p = prefix ? `${prefix}/` : '';
      const data = [...b.objects.entries()].filter(([k]) => k.startsWith(p) && !k.slice(p.length).includes('/'))
        .map(([k, o]) => ({ name: k.slice(p.length), id: k, created_at: '2026-12-11T00:00:00Z', metadata: { size: o.body.length, mimetype: o.contentType } }));
      return { data, error: null };
    },
  }),
};

const rows = (name) => clone(table(name));
const failNext = (tableName, op, error) => failures.push({ table: tableName, op, error });

// ── select-string parsing (embeds only; columns are not projected) ─────────────
function splitTop(s) {
  const out = [];
  let depth = 0;
  let cur = '';
  for (const ch of s) {
    if (ch === '(') depth += 1;
    if (ch === ')') depth -= 1;
    if (ch === ',' && depth === 0) { out.push(cur.trim()); cur = ''; } else cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

function parseEmbeds(select) {
  if (!select || typeof select !== 'string') return [];
  return splitTop(select.replace(/\s+/g, ' ')).map((item) => {
    const m = item.match(/^(?:(\w+):)?(\w+)(?:!\w+)?\s*\((.*)\)$/s);
    if (!m) return null;
    return { alias: m[1] || m[2], table: m[2], inner: m[3] };
  }).filter(Boolean);
}

const singular = (t) => t.replace(/ies$/, 'y').replace(/s$/, '');

function resolveEmbeds(row, select, fromTable) {
  const embeds = parseEmbeds(select);
  if (!embeds.length) return row;
  const out = { ...row };
  embeds.forEach(({ alias, table: t, inner }) => {
    const fk = [`${alias}_id`, `${singular(t)}_id`].find((k) => k in row);
    if (fk) {
      const hit = table(t).find((r) => r.id === row[fk]);
      out[alias] = hit ? resolveEmbeds(clone(hit), inner, t) : null;
    } else {
      const back = `${singular(fromTable)}_id`;
      out[alias] = table(t).filter((r) => r[back] === row.id).map((r) => resolveEmbeds(clone(r), inner, t));
    }
  });
  return out;
}

// ── filters ───────────────────────────────────────────────────────────────────
const parseList = (v) => (Array.isArray(v) ? v : String(v).replace(/^\(|\)$/g, '').split(',').map((x) => x.trim().replace(/^"|"$/g, '')));
const cmp = (a, b) => (a == null || b == null ? NaN : (a > b ? 1 : a < b ? -1 : 0));

const TESTS = {
  eq: (v, x) => v === x || (v != null && x != null && String(v) === String(x)),
  neq: (v, x) => !TESTS.eq(v, x),
  in: (v, list) => parseList(list).some((x) => TESTS.eq(v, x)),
  is: (v, x) => (x === null || x === 'null' ? v == null : v === x),
  gt: (v, x) => cmp(v, x) > 0,
  gte: (v, x) => cmp(v, x) >= 0,
  lt: (v, x) => cmp(v, x) < 0,
  lte: (v, x) => cmp(v, x) <= 0,
  like: (v, x) => v != null && String(v).startsWith(String(x).slice(0, -1)),
};

function builder(name) {
  const st = { op: 'select', filters: [], select: null, returning: false, payload: null, mode: null, order: null, limit: null, count: null, onConflict: null };
  const q = {};
  const filter = (kind) => (col, val) => { st.filters.push({ kind, col, val }); return q; };
  ['eq', 'neq', 'in', 'is', 'gt', 'gte', 'lt', 'lte'].forEach((k) => { q[k] = filter(k); });
  q.not = (col, op, val) => { st.filters.push({ kind: 'not', col, op, val }); return q; };
  q.match = (obj) => { Object.entries(obj).forEach(([c, v]) => st.filters.push({ kind: 'eq', col: c, val: v })); return q; };
  q.filter = (col, op, val) => { if (TESTS[op]) st.filters.push({ kind: op, col, val }); return q; };
  // Of `like` only 'the start%', which is what the code asks for (the email task, story 5.9).
  q.like = (col, val) => (/^[^%_]*(_[^%_]*)*%$/.test(val) ? filter('like')(col, val) : q);
  ['or', 'ilike', 'contains', 'overlaps', 'textSearch', 'abortSignal', 'returns'].forEach((k) => { q[k] = () => q; });
  q.select = (cols, opts) => {
    if (st.op === 'select') st.select = cols; else { st.returning = true; st.select = cols; }
    if (opts?.count) st.count = opts.count;
    return q;
  };
  q.insert = (payload) => { st.op = 'insert'; st.payload = payload; return q; };
  q.upsert = (payload, opts) => { st.op = 'upsert'; st.payload = payload; st.onConflict = opts?.onConflict || 'id'; st.leaveExisting = Boolean(opts?.ignoreDuplicates); return q; };
  q.update = (payload) => { st.op = 'update'; st.payload = payload; return q; };
  q.delete = () => { st.op = 'delete'; return q; };
  // Several .order() calls sort by each in turn, as PostgREST does (story 8.1).
  q.order = (col, opts = {}) => { st.orders = [...(st.orders || []), { col, asc: opts.ascending !== false }]; st.order = st.orders[0]; return q; };
  q.limit = (n) => { st.limit = n; return q; };
  q.range = (from, to) => { st.limit = to - from + 1; st.offset = from; return q; };
  q.single = () => { st.mode = 'single'; return q; };
  q.maybeSingle = () => { st.mode = 'maybe'; return q; };
  q.csv = () => q;
  q.then = (resolve, reject) => Promise.resolve().then(() => run(name, st)).then(resolve, reject);
  q.catch = (reject) => q.then(undefined, reject);
  return q;
}

function matches(row, filters) {
  return filters.every((f) => {
    const v = row[f.col];
    if (f.kind === 'not') return !(TESTS[f.op] || TESTS.eq)(v, f.val);
    return TESTS[f.kind](v, f.val);
  });
}

function run(name, st) {
  log.push({ table: name, op: st.op, filters: st.filters, payload: clone(st.payload), select: st.select });
  const fi = failures.findIndex((f) => f.table === name && f.op === st.op);
  if (fi >= 0) {
    const [f] = failures.splice(fi, 1);
    return { data: null, error: f.error, count: null };
  }

  const t = table(name);
  let out = [];
  const now = new Date().toISOString();

  if (st.op === 'insert' || st.op === 'upsert') {
    const items = Array.isArray(st.payload) ? st.payload : [st.payload];
    const clash = st.op === 'insert' && (UNIQUE[name] || []).find((col) => items.some((item) => item[col] != null && t.some((r) => TESTS.eq(r[col], item[col]))));
    if (clash) return { data: null, error: { code: '23505', message: `duplicate key value violates unique constraint "${name}_${clash}_key"` }, count: null };
    items.forEach((item) => {
      const keys = String(st.onConflict || 'id').split(',').map((k) => k.trim());
      const existing = st.op === 'upsert' && t.find((r) => keys.every((k) => item[k] !== undefined && TESTS.eq(r[k], item[k])));
      if (existing && st.leaveExisting) return; // on conflict do nothing: it is not returned
      if (existing) { Object.assign(existing, clone(item)); out.push(existing); return; }
      const row = { id: crypto.randomUUID(), created_at: now, ...(DEFAULTS[name] || {}), ...clone(item) };
      t.push(row);
      out.push(row);
    });
    if (!st.returning) return { data: null, error: null };
  } else {
    let hit = t.filter((r) => matches(r, st.filters));
    if (st.op === 'update') {
      hit.forEach((r) => Object.assign(r, clone(st.payload)));
      if (!st.returning) return { data: null, error: null };
    } else if (st.op === 'delete') {
      tables[name] = t.filter((r) => !hit.includes(r));
      if (!st.returning) return { data: null, error: null };
    } else if (st.order) {
      hit = [...hit].sort((a, b) => {
        for (const { col, asc } of st.orders) {
          const c = (cmp(a[col], b[col]) || 0) * (asc ? 1 : -1);
          if (c) return c;
        }
        return 0;
      });
    }
    const count = hit.length;
    if (st.offset) hit = hit.slice(st.offset);
    if (st.limit != null) hit = hit.slice(0, st.limit);
    out = hit;
    if (st.count && st.op === 'select' && !st.mode) {
      return { data: out.map((r) => resolveEmbeds(clone(r), st.select, name)), error: null, count };
    }
  }

  const data = out.map((r) => resolveEmbeds(clone(r), st.select, name));
  if (st.mode === 'single') {
    if (data.length !== 1) return { data: null, error: { code: 'PGRST116', message: `JSON object requested, ${data.length} rows returned` } };
    return { data: data[0], error: null };
  }
  if (st.mode === 'maybe') {
    if (data.length > 1) return { data: null, error: { code: 'PGRST116', message: 'multiple rows returned' } };
    return { data: data[0] || null, error: null };
  }
  return { data, error: null };
}

// SQL functions the code relies on (from the migrations), run against the in-memory tables.
// Each runs without an await inside, so two calls never interleave: the same guarantee the
// real function's row lock gives (story 12.2). Any other rpc is accepted and ignored.
// fake.failNext('rpc:redeem_coupon', 'rpc', { code: 'PGRST202', message: '…' }) fails one call.
const RPC = {
  // 0052_coupon_redeem_function.sql
  redeem_coupon: (a) => {
    const coupon = table('coupons').find((c) => TESTS.eq(c.id, a.p_coupon_id));
    if (!coupon) return { ok: false, reason: 'not_found' };
    const used = table('coupon_redemptions').filter((r) => TESTS.eq(r.coupon_id, a.p_coupon_id));
    if (coupon.max_redemptions != null && used.length >= coupon.max_redemptions) return { ok: false, reason: 'limit_reached' };
    if (a.p_client_id != null && coupon.per_user_limit != null
      && used.filter((r) => TESTS.eq(r.client_id, a.p_client_id)).length >= coupon.per_user_limit) {
      return { ok: false, reason: 'user_limit_reached' };
    }
    const row = {
      id: crypto.randomUUID(), coupon_id: a.p_coupon_id, client_id: a.p_client_id ?? null, order_id: null, payment_id: null,
      session_id: null, original_amount: a.p_original_amount, discount_amount: a.p_discount_amount, final_amount: a.p_final_amount,
      redeemed_at: new Date().toISOString(),
    };
    table('coupon_redemptions').push(row);
    coupon.redemption_count = (coupon.redemption_count || 0) + 1;
    return { ok: true, redemption_id: row.id };
  },
  release_coupon_redemption: (a) => {
    const t = table('coupon_redemptions');
    const hit = t.find((r) => TESTS.eq(r.id, a.p_redemption_id));
    if (!hit) return false;
    tables.coupon_redemptions = t.filter((r) => r !== hit);
    const coupon = table('coupons').find((c) => TESTS.eq(c.id, hit.coupon_id));
    if (coupon) coupon.redemption_count = Math.max((coupon.redemption_count || 0) - 1, 0);
    return true;
  },
};

async function rpc(fn, args = {}) {
  log.push({ table: `rpc:${fn}`, op: 'rpc', filters: [], payload: clone(args), select: null });
  const fi = failures.findIndex((f) => f.table === `rpc:${fn}` && f.op === 'rpc');
  if (fi >= 0) {
    const [f] = failures.splice(fi, 1);
    return { data: null, error: f.error };
  }
  return { data: RPC[fn] ? RPC[fn](args) : null, error: null };
}

const client = {
  from: (name) => builder(name),
  rpc,
  auth: { getUser: async () => ({ data: { user: null }, error: { message: 'not a Supabase token (test)' } }) },
  storage,
};

/** The shape of require('../config/supabase'): the anon client, with .supabaseAdmin on it. */
function mockModule() {
  const mod = { ...client };
  mod.supabaseAdmin = client;
  mod.supabase = client;
  return mod;
}

/** A module whose every export is an async no-op (emails, WhatsApp, Meet links, loggers). */
function stubModule(overrides = {}) {
  const made = { ...overrides };
  return new Proxy(made, {
    get(target, prop) {
      if (prop === '__esModule' || prop === 'then' || typeof prop === 'symbol') return undefined;
      if (!(prop in target)) target[prop] = jest.fn(async () => ({ success: true }));
      return target[prop];
    },
  });
}

module.exports = { reset, rows, failNext, log, mockModule, stubModule, seedStorage, bucket };
