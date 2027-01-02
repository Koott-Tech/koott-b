/**
 * An in-memory stand-in for the Supabase client (config/supabase.js), for the money and
 * login journey tests. No network: every query runs against plain arrays.
 *
 * It understands the query-builder calls the payment, booking, refund and phone-login code
 * uses: select / insert / update / upsert / delete, the eq / neq / in / is / gt / gte / lt /
 * lte / not / match filters, order, limit, range, single, maybeSingle and count. Embedded
 * selects ("user:users(email)") are resolved by the <alias>_id or <table>_id column.
 * Anything it does not model (or, contains) is accepted and ignored; rpc runs the SQL
 * functions in RPC below and ignores any other.
 *
 * Kept as .cjs so jest's testMatch (**\/__tests__/**\/*.js) does not run it as a suite.
 *
 *   jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
 *   const fake = require('./support/fakeSupabase.cjs');
 *   fake.reset({ payments: [...], clients: [...] });
 *   fake.rows('sessions')        // what the code wrote (a copy)
 *   fake.table('sessions')[0].status = 'booked' // changes the stored row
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
  get unknown_payments() { const now = new Date().toISOString(); return { first_seen_at: now, last_seen_at: now, ended_at: null, ended: null }; }, // 0090
};

// Unique keys the code relies on (from the migrations): an insert that repeats one answers
// 23505 as Postgres does, so a claim-by-insert guard can be tested.
const UNIQUE = {
  notifications: ['id'], // the primary key: a notice with an id of its own is made once (story 5.12)
  calendar_closed_notices: ['id', 'psychologist_id,event_code,kind,about_day'], // story 5.12: one row per message
  manual_booking_requests: ['request_key'], // 0051_manual_booking_request_key.sql (story 12.1)
  client_packages: ['payment_id'], // 0053_plan_purchases.sql (story 8.2): one plan purchase per payment
  assessment_submissions: ['request_key'], // 0060_assessment_submissions_one_shape.sql (story 5.1)
  daily_report_sends: ['report_date'], // 0071_daily_tools.sql (story 5.3): one row per date
  blogs: ['wix_post_id'], // 0062_blog_wix_post_id.sql (story 8.2)
  receipts: ['receipt_number'], // 0001 receipts_receipt_number_key
  whatsapp_messages: ['event'], // 0073_whatsapp_messages.sql (story 7.1)
};

const sorted = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sorted(v[k])])) : Array.isArray(v) ? v.map(sorted) : v);
const sameJson = (a, b) => JSON.stringify(sorted(a)) === JSON.stringify(sorted(b)); // as jsonb compares
const profileValue = (v) => (v === undefined || v === '' || (Array.isArray(v) && !v.length) ? null : v);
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
    setHeader(_, value) { this.range = value; return this; },
    async download(key) {
      const o = buckets.get(name)?.objects.get(key);
      if (!o) return { data: null, error: NOT_FOUND_OBJECT() };
      const [, from, to] = /^bytes=(\d+)-(\d+)$/.exec(this.range || '') || [];
      return { data: new Blob([from ? o.body.subarray(Number(from), Number(to) + 1) : o.body]), error: null };
    },
    info: async (key) => {
      const o = buckets.get(name)?.objects.get(key);
      if (!o) return { data: null, error: NOT_FOUND_OBJECT() };
      return { data: { name: key, size: o.body.length, contentType: o.contentType, createdAt: '2026-12-11T00:00:00Z', etag: `"${require('crypto').createHash('md5').update(o.body).digest('hex')}"` }, error: null };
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
  // As PostgREST: % and * are anything, _ is one character, a backslash takes the next one as it is.
  ilike: (v, x) => v != null && new RegExp(`^${String(x).replace(/\\(.)|[\s\S]/g, (c, plain) => (
    plain === undefined && '%*'.includes(c) ? '[\\s\\S]*' : plain === undefined && c === '_' ? '[\\s\\S]' : (plain || c).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))}$`, 'i').test(String(v)),
};

function builder(name) {
  const st = { op: 'select', filters: [], select: null, returning: false, payload: null, mode: null, order: null, limit: null, count: null, onConflict: null };
  const q = {};
  const filter = (kind) => (col, val) => { st.filters.push({ kind, col, val }); return q; };
  ['eq', 'neq', 'in', 'is', 'gt', 'gte', 'lt', 'lte', 'ilike'].forEach((k) => { q[k] = filter(k); });
  q.not = (col, op, val) => { st.filters.push({ kind: 'not', col, op, val }); return q; };
  q.match = (obj) => { Object.entries(obj).forEach(([c, v]) => st.filters.push({ kind: 'eq', col: c, val: v })); return q; };
  q.filter = (col, op, val) => { if (TESTS[op]) st.filters.push({ kind: op, col, val }); return q; };
  // Of `like` only 'the start%', which is what the code asks for (the email task, story 5.9).
  q.like = (col, val) => (/^[^%_]*(_[^%_]*)*%$/.test(val) ? filter('like')(col, val) : q);
  ['or', 'contains', 'overlaps', 'textSearch', 'abortSignal', 'returns'].forEach((k) => { q[k] = () => q; });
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
    const [col, key] = String(f.col).split('->>'); // a field of a json column
    const [parent, field] = col.split('.'); // a field of the row it points to ("session.status")
    const v = field ? table(`${parent}s`).find((r) => r.id === row[`${parent}_id`])?.[field] : key ? row[col]?.[key] : row[col];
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
    const clash = st.op === 'insert' && (UNIQUE[name] || []).find((key) => {
      const cols = key.split(',');
      return items.some((item) => cols.every((col) => item[col] != null) && t.some((r) => cols.every((col) => TESTS.eq(r[col], item[col]))));
    });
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
  // 0094_price_and_plans_together.sql; the function itself is tried on Postgres: deploy/local-aws/guardsPlans.js
  save_therapist_plans: ({ p_therapist, p_price, p_plans, p_delete }) => {
    const num = (v) => (v == null ? null : Number(v));
    const therapist = table('psychologists').find((t) => t.id === p_therapist);
    if (!therapist) return { saved: false, reason: 'therapist_gone' };
    const [from, to, now] = [num(p_price?.from), num(p_price?.to), num(therapist.individual_session_price)];
    if (p_price && now !== from && now !== to) return { saved: false, reason: 'price_changed' };
    const plan = (planId) => table('packages').find((p) => p.id === planId && p.psychologist_id === p_therapist);
    if ((p_plans || []).some((s) => s.id && !plan(s.id))) return { saved: false, reason: 'plan_gone' };
    const removed = RPC.take_plans_away({ p_therapist, p_ids: p_delete });
    const chosen = [];
    for (const { id: planId, ...sent } of p_plans || []) {
      if (!planId) { chosen.push(crypto.randomUUID()); table('packages').push({ id: chosen.at(-1), psychologist_id: p_therapist, is_active: true, validity_days: null, ...sent }); continue; }
      if (sent.price != null && num(sent.price) !== num(plan(planId).price)) chosen.push(planId);
      Object.assign(plan(planId), sent);
    }
    const single = () => table('packages').filter((p) => p.psychologist_id === p_therapist && p.package_type === 'individual' && p.is_active !== false && (p.session_count || 1) === 1);
    const moved = [];
    if (p_price && from !== to) {
      chosen.push(...RPC.plans_with_own_price(p_therapist, to));
      therapist.individual_session_price = to;
      single().filter((p) => to > 0 && !chosen.includes(p.id) && num(p.price) !== to && (!(p.price > 0) || num(p.price) === from) && !/couple|cpl/i.test(p.name || '') && (p.currency || 'INR').toUpperCase() === 'INR')
        .forEach((p) => { p.price = to; moved.push(p.id); });
    }
    return { saved: true, plans: single().map((p) => ({ id: p.id, name: p.name, price: p.price, ...(p.currency && { currency: p.currency }), changed: moved.includes(p.id), chosen: chosen.includes(p.id) })), removed };
  },
  // 0063_refund_and_booking_guards.sql
  purchase_refunded: ({ p_group }) => {
    const purchase = table('client_packages').find((c) => c.id === p_group);
    const first = table('sessions').find((x) => x.id === purchase?.first_session_id) || table('sessions').find((x) => x.package_group_id === p_group && x.payment_id);
    const payment = purchase?.payment_id || first?.payment_id;
    return table('payments').some((p) => p.status === 'refunded' && (payment ? p.id === payment : Boolean(first) && p.session_id === first.id));
  },
  // 0097_bought_plans_stay.sql; the functions themselves are tried on Postgres: deploy/local-aws/guardsRemove.js
  plans_with_own_price: (t, to) => {
    const all = table('price_suggestions').filter((s) => s.psychologist_id === t);
    const next = all.find((s) => s.kind === 'therapist_price' && s.status === 'open' && s.new_value.price === to);
    return !next ? [] : table('packages').filter((p) => p.psychologist_id === t && all.some((s) => s.status === 'approved' && s.suggested_at >= next.suggested_at && s.new_value.price === Number(p.price)
      && (s.kind === 'plan_price' ? s.package_id === p.id : s.kind === 'new_plan' && s.plan.package_type === p.package_type && s.plan.name.toLowerCase() === String(p.name).toLowerCase()))).map((p) => p.id);
  },
  take_plans_away: ({ p_therapist, p_ids }) => table('packages').filter((p) => p.psychologist_id === p_therapist && (p_ids || []).includes(p.id)).map((p) => {
    const paid = table('payments').filter((x) => x.package_id === p.id || (!x.package_id && x.razorpay_params?.notes?.packageId === p.id));
    const bought = [...table('sessions'), ...table('client_packages')].some((x) => x.package_id === p.id) || paid.some((x) => !['pending', 'created', 'failed', 'cancelled', 'canceled', 'expired'].includes(x.status || 'pending'));
    const used = bought || paid.length > 0;
    const was_on = p.is_active !== false;
    if (used) p.is_active = false; else tables.packages = table('packages').filter((x) => x !== p);
    let why = used ? 'ordered' : null;
    if (bought) why = 'bought';
    return { id: p.id, name: p.name, result: used ? 'switched_off' : 'deleted', why, was_on };
  }),
  save_and_remove_plans: ({ p_remove, ...rest }) => (table('packages').some((p) => (p_remove || []).includes(p.id) && p.psychologist_id !== rest.p_therapist)
    ? { saved: false, reason: 'plan_of_another' } : RPC.save_therapist_plans({ ...rest, p_delete: p_remove })),
  // 0096_price_suggestions.sql; the functions themselves are tried on Postgres: deploy/local-aws/guardsSuggest.js
  price_now: (t, kind, packageId, plan) => {
    const num = (v) => (Number(v) > 0 ? Number(v) : null);
    const mine = table('packages').filter((p) => p.psychologist_id === t.id);
    if (kind === 'therapist_price') return { price: num(t.individual_session_price) };
    if (kind === 'new_plan') return { same: mine.filter((p) => p.package_type === plan.package_type && String(p.name).toLowerCase() === plan.name.toLowerCase() && p.is_active !== false).map((p) => Number(p.price)) };
    if (kind !== 'psychiatry_prices') { const p = mine.find((x) => x.id === packageId); return p ? { price: num(p.price), sessions: p.session_count || 1, active: p.is_active !== false } : null; }
    const live = mine.filter((p) => p.is_active !== false);
    const own = (type) => num(live.find((p) => p.package_type === type)?.price);
    return {
      price15: own('psychiatry_15') ?? num(t.psychiatrist_15min_price), price30: own('psychiatry_30') ?? num(t.psychiatrist_30min_price),
      bundles: live.filter((p) => /^psychiatry_15_package_\d+$/.test(p.package_type)).map((p) => ({ sessions: p.session_count, price: Number(p.price) })).sort((x, y) => x.sessions - y.sessions),
      configured: live.some((p) => /^psychiatry_(15|30)/.test(p.package_type)), psychiatrist: /psychiatr/i.test(t.designation || ''),
    };
  },
  plans_it_switches_off: (t, kind, plan) => (kind !== 'psychiatry_prices' ? [] : table('packages')
    .filter((p) => p.psychologist_id === t.id && p.is_active !== false && !plan.rows.some((r) => r.package_type === p.package_type))
    .map((p) => ({ id: p.id, name: p.name || 'a plan without a name', sessions: p.session_count || 1, price: Number(p.price) || null }))),
  plans_that_follow: (t, to) => (!(to > 0) || Number(t.individual_session_price || 0) === to ? [] : table('packages')
    .filter((p) => p.psychologist_id === t.id && p.package_type === 'individual' && p.is_active !== false && (p.session_count || 1) === 1 && Number(p.price) !== to && !RPC.plans_with_own_price(t.id, to).includes(p.id)
      && (!(p.price > 0) || Number(p.price) === Number(t.individual_session_price)) && !/couple|cpl/i.test(p.name || '') && (p.currency || 'INR').toUpperCase() === 'INR')
    .map((p) => ({ id: p.id, name: p.name || 'a plan without a name', old: Number(p.price) || null, new: to }))),
  suggest_prices: ({ p_therapist, p_by, p_items, p_plans }) => {
    const at = new Date().toISOString(); // one save, one time: now() of its transaction
    const t = table('psychologists').find((x) => x.id === p_therapist);
    if (!t) return { saved: false, reason: 'therapist_gone' };
    const now = (i) => RPC.price_now(t, i.kind, i.package_id, i.plan);
    if (p_items.some((i) => !now(i))) return { saved: false, reason: 'plan_gone' };
    if (p_plans?.length) { const saved = RPC.save_therapist_plans({ p_therapist, p_price: null, p_plans, p_delete: null }); if (!saved.saved) return saved; }
    const ids = [];
    for (const i of p_items) {
      const was = now(i);
      const { active: _a, psychiatrist: _p, ...price } = was;
      if (sameJson(price, i.new_value) && !RPC.plans_it_switches_off(t, i.kind, i.plan).length) continue;
      const open = table('price_suggestions').find((s) => s.psychologist_id === p_therapist && s.subject === i.subject && s.status === 'open');
      if (open && open.kind === i.kind && [[open.new_value, i.new_value], [open.old_value, was], [open.plan, i.plan]].every(([a, b]) => sameJson(a, b))) { ids.push(open.id); continue; }
      if (open) Object.assign(open, { status: 'replaced', decided_at: new Date().toISOString() });
      const row = { id: crypto.randomUUID(), psychologist_id: p_therapist, ...clone(i), old_value: was, status: 'open', suggested_by: p_by, suggested_at: at, decided_by: null, decided_at: null, replaces: open?.id || null };
      table('price_suggestions').push(row);
      ids.push(row.id);
    }
    return { saved: true, ids };
  },
  decide_price_suggestion: ({ p_id, p_approve, p_by, p_switches_off }) => {
    const s = table('price_suggestions').find((x) => x.id === p_id);
    if (!s) return { done: false, reason: 'gone' };
    if (s.status !== 'open') return { done: false, reason: 'decided' };
    const at = new Date().toISOString();
    const decided = (status, one = s) => Object.assign(one, { status, decided_by: p_by, decided_at: at });
    if (!p_approve) { decided('refused'); return { done: true, plans: [], switched_off: 0 }; }
    const t = table('psychologists').find((x) => x.id === s.psychologist_id);
    const was = RPC.price_now(t, s.kind, s.package_id, s.plan);
    if (!was) return { done: false, reason: 'plan_gone' };
    if (!sameJson(was, s.old_value)) return { done: false, reason: 'price_changed' };
    const off = RPC.plans_it_switches_off(t, s.kind, s.plan).map((p) => p.id);
    if (!sameJson([...off].sort(), [...new Set(p_switches_off || [])].sort())) return { done: false, reason: 'plans_changed' };
    const save = (more) => RPC.save_therapist_plans({ p_therapist: t.id, p_price: null, p_plans: null, p_delete: null, ...more });
    const v = s.new_value;
    let done = { saved: true, plans: [] };
    if (s.kind === 'therapist_price') {
      const standing = table('price_suggestions').filter((o) => o !== s && o.psychologist_id === t.id && o.status === 'open' && sameJson(RPC.price_now(t, o.kind, o.package_id, o.plan), o.old_value));
      done = save({ p_price: { from: t.individual_session_price ?? null, to: v.price } });
      const moved = (done.plans || []).filter((p) => p.changed).map((p) => p.id);
      const cameTo = (o) => { const { active: _, ...plan } = RPC.price_now(t, o.kind, o.package_id, o.plan); return sameJson(plan, o.new_value); };
      table('price_suggestions').filter((o) => o.status === 'open' && o.kind === 'plan_price' && moved.includes(o.package_id) && cameTo(o)).forEach((o) => decided('approved', o));
      if (moved.length) standing.filter((o) => o.status === 'open' && (moved.includes(o.package_id) || o.kind === 'new_plan')).forEach((o) => { o.old_value = RPC.price_now(t, o.kind, o.package_id, o.plan); });
    }
    if (s.kind === 'plan_price') done = save({ p_plans: [{ id: s.package_id, session_count: v.sessions, ...(v.price && { price: v.price }), ...(s.plan.package_type && { package_type: s.plan.package_type }) }] });
    if (s.kind === 'new_plan') done = save({ p_plans: [{ ...s.plan, price: v.price, session_count: v.sessions }] });
    if (s.kind === 'delete_plan') done = save({ p_delete: [s.package_id] });
    if (s.kind === 'psychiatry_prices') {
      Object.assign(t, { psychiatrist_15min_price: v.price15, psychiatrist_30min_price: v.price30 });
      const mine = () => table('packages').filter((p) => p.psychologist_id === t.id);
      s.plan.rows.forEach((r) => { const p = mine().find((x) => x.package_type === r.package_type); if (p) Object.assign(p, r, { is_active: true }); else table('packages').push({ id: crypto.randomUUID(), psychologist_id: t.id, ...r, is_active: true }); });
      mine().filter((p) => off.includes(p.id)).forEach((p) => { p.is_active = false; });
    }
    if (!done.saved) return { done: false, reason: done.reason };
    decided('approved');
    return { done: true, plans: done.plans, switched_off: off.length };
  },
  price_suggestions_now: ({ p_ids }) => table('price_suggestions').filter((s) => p_ids.includes(s.id) && s.status === 'open').map((s) => {
    const t = table('psychologists').find((x) => x.id === s.psychologist_id);
    return { id: s.id, outdated: !sameJson(RPC.price_now(t, s.kind, s.package_id, s.plan), s.old_value), switches_off: RPC.plans_it_switches_off(t, s.kind, s.plan), also_changes: s.kind === 'therapist_price' ? RPC.plans_that_follow(t, s.new_value.price) : [] };
  }),
  // 0098_profile_changes.sql
  save_own_profile: ({ p_therapist, p_live, p_wanted }) => {
    const t = table('psychologists').find((x) => x.id === p_therapist);
    if (!t) return { saved: false, reason: 'therapist_gone' };
    const at = new Date().toISOString();
    Object.assign(t, clone(p_live));
    const open = (field) => table('profile_changes').find((c) => c.psychologist_id === t.id && c.status === 'open' && (!field || c.field === field));
    for (const [field, value] of Object.entries(p_wanted)) {
      const stored = profileValue(t[field]);
      const was = open(field);
      if (was && sameJson(profileValue(was.new_value), profileValue(value)) && sameJson(profileValue(was.old_value), stored)) continue;
      const same = sameJson(stored, profileValue(value));
      if (was) Object.assign(was, { status: same ? 'withdrawn' : 'replaced', decided_at: at });
      if (!same) table('profile_changes').push({ id: crypto.randomUUID(), psychologist_id: t.id, field, old_value: clone(t[field] ?? null), new_value: clone(value), status: 'open', suggested_at: at, decided_by: null, decided_at: null, note: null });
    }
    return { saved: true, waiting: table('profile_changes').filter((c) => c.psychologist_id === t.id && c.status === 'open').length };
  },
  decide_profile_changes: ({ p_ids, p_approve, p_by, p_note }) => {
    const ids = [...new Set(p_ids)];
    const rows = table('profile_changes').filter((c) => ids.includes(c.id) && c.status === 'open');
    if (rows.length !== ids.length) return { done: false, reason: 'decided' };
    const of = (c) => table('psychologists').find((t) => t.id === c.psychologist_id);
    if (p_approve && rows.some((c) => !sameJson(profileValue(of(c)[c.field]), profileValue(c.old_value)))) return { done: false, reason: 'changed' };
    rows.forEach((c) => {
      if (p_approve) Object.assign(of(c), { [c.field]: clone(c.new_value) }, c.field === 'cover_image_url' && { profile_picture_url: c.new_value });
      Object.assign(c, { status: p_approve ? 'approved' : 'refused', decided_by: p_by, decided_at: new Date().toISOString(), note: p_approve ? null : p_note });
    });
    return { done: true };
  },
  // 0082_rates_and_missing_columns.sql
  save_therapist_rates: (a) => {
    const mine = table('doctor_commissions').filter((r) => r.psychologist_id === a.p_therapist);
    let sheet = mine.find((r) => String(r.effective_from).slice(0, 10) === a.p_from);
    if (!sheet) {
      sheet = { id: crypto.randomUUID(), psychologist_id: a.p_therapist, effective_from: a.p_from, commission_percentage: 0, commission_amounts: {}, doctor_commission_packages: {}, created_by: a.p_by, created_at: new Date().toISOString() };
      table('doctor_commissions').push(sheet);
    }
    mine.filter((r) => r !== sheet && r.is_active !== false).forEach((r) => Object.assign(r, { is_active: false, effective_to: a.p_today }));
    Object.assign(sheet, a.p_rates, { is_active: true, effective_to: null, updated_at: new Date().toISOString() });
    return clone(sheet);
  },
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
  // 0063_refund_and_booking_guards.sql
  ...require('./guardsModel.cjs').guards({
    table,
    insert: (name, row) => {
      const out = run(name, { op: 'insert', filters: [], payload: [row], select: '*', returning: true });
      if (out.error) throw out.error;
      return table(name).at(-1);
    },
  }),
};

// 0065_known_passwords_and_sign_in_limits.sql. These say the same as the
// SQL for the plain cases; locks and rollback are Postgres's own and are not modelled.
const sameEmail = (a, b) => String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase();
const dropRows = (name, gone) => { tables[name] = table(name).filter((r) => !gone(r)); };
const endSignIns = (ids, reason, cutoff) => {
  dropRows('revoked_users', (r) => ids.includes(r.user_id) && r.created_at <= cutoff);
  ids.forEach((id) => table('revoked_users').push({
    id: crypto.randomUUID(), user_id: id, reason, created_at: cutoff, expires_at: new Date(Date.parse(cutoff) + 30 * 86400000).toISOString(),
  }));
};
const endCodes = (emails) => dropRows('email_verifications', (r) => r.verification_type === 'password_reset' && !r.is_verified && emails.some((e) => e && sameEmail(e, r.email)));
const resetCodes = (email) => table('email_verifications').filter((r) => r.verification_type === 'password_reset' && !r.is_verified && sameEmail(r.email, email));
const laterOf = (cutoff) => Math.max(Date.parse(cutoff), Date.now());
const rowOfKind = (r) => table(r.kind).find((x) => x.id === r.row_id);
const signInRows = (name, id, everyLinked) => {
  const plain = (email) => String(email || '').trim().toLowerCase();
  const of = (kind) => (r) => ({ kind, row_id: r.id, email: plain(r.email), role: kind === 'users' ? r.role || '' : kind === 'clients' ? 'client' : 'psychologist', user_id: r.user_id });
  const logins = [...table('users').map(of('users')), ...table('psychologists').map(of('psychologists'))];
  const own = [...logins, ...(name === 'clients' ? table('clients').map(of('clients')) : [])].find((r) => r.kind === name && r.row_id === id);
  if (!own) return [];
  const linked = logins.filter((l) => (own.kind === 'psychologists' && l.kind === 'users' && l.row_id === own.user_id) || (own.kind === 'users' && l.kind === 'psychologists' && l.user_id === own.row_id))
    .filter((l) => everyLinked || l.email === own.email || (l.kind === 'users' ? l : own).role === 'psychologist');
  const alike = logins.filter((l) => own.email && l.email === own.email && l !== own && !linked.includes(l));
  return [...[own, ...linked].map((r) => ({ ...r, gets: true })), ...alike.map((r) => ({ ...r, gets: false }))];
};
const emailHolder = (email, but = [], sameTherapist = true) => {
  const key = (e) => { const plain = String(e || '').trim().toLowerCase(); return plain.endsWith('@gmail.com') ? `${plain.slice(0, -10).replace(/\./g, '')}@gmail.com` : plain; };
  return ['psychologists', 'users', 'clients'].find((n) => table(n).some((r) => key(r.email) === key(email) && !but.includes(r.id)
    && (sameTherapist || n !== 'psychologists' || !sameEmail(r.email, email))
    && (n !== 'clients' || (!r.user_id && r.password_hash)))) || null;
};
// 0074: google_mailbox, google_address_held and google_id_stored.
const googleMailbox = (email) => {
  const plain = String(email || '').trim().toLowerCase();
  const gmail = /^([^@]+)@(?:gmail|googlemail)\.com$/.exec(plain);
  return gmail ? `${gmail[1].replace(/\./g, '')}@gmail.com` : plain;
};
const addressHeld = (email) => {
  const same = (r) => googleMailbox(email) && googleMailbox(r.email) === googleMailbox(email);
  const all = [
    ...table('psychologists').filter(same).map((r) => ({ kind: 'therapist', id: r.id })),
    ...table('users').filter(same).map((r) => ({ kind: 'login', id: r.id })),
    ...table('clients').filter(same).map((r) => ({ kind: r.user_id ? 'client' : 'contact', id: r.user_id || r.id })),
  ];
  return all.filter((h, i) => all.findIndex((x) => x.id === h.id) === i);
};
const googleIdStored = (subject) => ['users', 'clients', 'psychologists'].some((t) => table(t).some((r) => r.google_id && r.google_id === subject));
const takeTry = (key, max, ms, slide) => {
  const now = Date.now();
  let row = table('sign_in_limits').find((r) => r.key === key);
  if (!row) table('sign_in_limits').push(row = { key, tries: 0, until: 0 });
  const over = Date.parse(row.until) <= now || !row.until;
  if (over || (slide && row.tries < max)) row.until = new Date(now + ms).toISOString();
  row.tries = over ? 1 : Math.min(row.tries + 1, max + 1);
  return row.tries > max ? row.until : null;
};
// 0070_session_answers_and_therapist_sheets.sql
Object.assign(RPC, {
  take_sheet_writer: (a) => {
    const now = Date.now();
    const [held] = table('sheet_writer');
    if (held && Date.parse(held.until) > now) return false;
    tables.sheet_writer = [{ id: true, holder: a.p_holder, until: new Date(now + a.p_ms).toISOString() }];
    return true;
  },
  free_sheet_writer: (a) => { tables.sheet_writer = table('sheet_writer').filter((w) => w.holder !== a.p_holder); return null; },
});

Object.assign(RPC, {
  sign_in_try: (a) => {
    const address = a.p_address ? takeTry(a.p_address, a.p_address_max, a.p_address_ms, false) : null;
    if (address) return { blocked: 'address', until: address };
    const until = takeTry(a.p_account, a.p_account_max, a.p_account_ms, true);
    return until ? { blocked: 'account', until } : { blocked: null };
  },
  sign_in_ok: (a) => {
    dropRows('sign_in_limits', (r) => r.key === a.p_account);
    const row = table('sign_in_limits').find((r) => r.key === a.p_address);
    if (row) row.tries = Math.max(row.tries - 1, 0);
    return null;
  },
  close_known_password: (a) => {
    const row = table(a.p_table).find((r) => TESTS.eq(r.id, a.p_id) && r.password_hash && r.password_hash === a.p_expected);
    if (!row) return false;
    row.password_hash = a.p_closed;
    endSignIns([row.id], 'known_password', a.p_cutoff);
    endCodes([row.email]);
    dropRows('password_links', (r) => r.account_id === row.id);
    return true;
  },
  claim_password_help: (a) => {
    const account = `${a.p_table}:${a.p_id}`;
    const sent = table('password_help_sent').find((r) => r.account === account);
    if (sent && Date.parse(sent.sent_at) > Date.now() - 86400000) return false;
    dropRows('password_help_sent', (r) => r.account === account);
    table('password_help_sent').push({ account, sent_at: new Date().toISOString() });
    table('password_links').push({ token_hash: a.p_link, account_table: a.p_table, account_id: a.p_id, expires_at: a.p_expires });
    return true;
  },
  sign_in_rows: (a) => signInRows(a.p_table, a.p_id, a.p_all),
  password_unchanged: (a) => {
    const row = table(a.p_table).find((r) => TESTS.eq(r.id, a.p_id));
    return Boolean(row && a.p_hash && row.password_hash === a.p_hash);
  },
  set_account_password: (a) => {
    let [name, id] = [a.p_table, a.p_id];
    if (a.p_link) {
      const link = table('password_links').find((r) => r.token_hash === a.p_link && Date.parse(r.expires_at) > Date.now());
      if (!link) return { ok: false, reason: 'link' };
      [name, id] = [link.account_table, link.account_id];
    }
    const row = table(name).find((r) => TESTS.eq(r.id, id));
    if (!row) return { ok: false, reason: 'not_found' };
    if (a.p_check && (row.password_hash || null) !== (a.p_expected || null)) return { ok: false, reason: 'changed' };
    if (a.p_code && !resetCodes(row.email).some((c) => c.otp_hash === a.p_code && Date.parse(c.expires_at) > Date.now())) return { ok: false, reason: 'code' };
    const found = signInRows(name, id, Boolean(a.p_roles)).filter((r) => r.kind !== 'clients');
    if (a.p_roles && found.some((r) => !a.p_roles.includes(r.role))) return { ok: false, reason: 'role' };
    const old = table('clients').filter((r) => r !== row && r.password_hash && (found.some((u) => u.row_id === r.user_id) || (!r.user_id && sameEmail(r.email, row.email))));
    found.forEach((f) => { rowOfKind(f).password_hash = f.gets ? a.p_hash : null; });
    if (name === 'clients') row.password_hash = a.p_hash;
    old.forEach((r) => { r.password_hash = null; });
    const ids = [...found.map((f) => f.row_id), ...(name === 'clients' ? [row.id] : []), ...old.map((r) => r.id)];
    const cutoff = laterOf(a.p_cutoff);
    endSignIns(ids, a.p_reason, new Date(cutoff).toISOString());
    endCodes([row.email, ...found.map((f) => f.email)]);
    dropRows('password_links', (r) => ids.includes(r.account_id));
    return { ok: true, ids, cutoff };
  },
  make_login: (a) => {
    const taken = emailHolder(a.p_row.email, [], !a.p_own_way);
    if (taken) return { ok: false, taken };
    const row = { id: crypto.randomUUID(), created_at: new Date().toISOString(), ...(DEFAULTS[a.p_table] || {}), ...clone(a.p_row) };
    table(a.p_table).push(row);
    return { ok: true, row };
  },
  set_account_email: (a) => {
    const all = signInRows(a.p_table, a.p_id, true);
    const own = all.find((r) => r.kind === a.p_table && r.row_id === a.p_id);
    if (!own) return { ok: false, reason: 'not_found' };
    if (all.some((r) => !a.p_roles.includes(r.role))) return { ok: false, reason: 'role' };
    const email = a.p_email.trim().toLowerCase();
    if (emailHolder(email, all.map((x) => x.row_id))) return { ok: false, reason: 'taken' };
    const mine = signInRows(a.p_table, a.p_id, false).filter((r) => r.gets);
    const login = mine.find((r) => r.kind === 'users');
    mine.filter((r) => r === own || r.row_id === own.row_id || (login && login.role === 'psychologist' && r.email === own.email)).forEach((r) => { rowOfKind(r).email = email; });
    const ids = mine.map((r) => r.row_id);
    const cutoff = laterOf(a.p_cutoff);
    endSignIns(ids, 'email_changed_by_staff', new Date(cutoff).toISOString());
    endCodes([own.email]);
    dropRows('password_links', (r) => ids.includes(r.account_id));
    return { ok: true, ids, cutoff };
  },
  // 0074_everyone_keeps_their_account.sql, the plain cases.
  change_account_email: (a) => {
    const was = googleMailbox((table(a.p_table).find((r) => r.id === a.p_id) || {}).email);
    const done = RPC.set_account_email(a);
    if (!done.ok) return done;
    [...table('users'), ...table('psychologists')].filter((r) => done.ids.includes(r.id) && r.google_id).forEach((r) => { r.google_id = null; });
    table('clients').filter((c) => done.ids.includes(c.user_id)).forEach((c) => {
      c.google_id = null;
      const login = table('users').find((u) => u.id === c.user_id);
      if (was && googleMailbox(c.email) === was && login && login.email === a.p_email.trim().toLowerCase()) c.email = login.email;
    });
    return done;
  },
  google_new_client: (a) => {
    if (googleIdStored(a.p_subject)) return { ok: false, stored: true };
    const held = addressHeld(a.p_email);
    if (held.length) {
      const why = { contact: 'email-of-a-past-contact', client: 'email-on-a-client-row' };
      return { ok: false, accounts: held.map((h) => h.id), reason: held.length > 1 ? 'email-on-several-accounts' : why[held[0].kind] || 'email-has-a-login' };
    }
    const created_at = new Date().toISOString();
    const user = {
      id: crypto.randomUUID(), email: a.p_email.trim().toLowerCase(), role: 'client', google_id: a.p_subject, profile_picture_url: a.p_picture, is_active: true, created_at,
    };
    const client = {
      id: crypto.randomUUID(), user_id: user.id, first_name: a.p_first_name || '', last_name: a.p_last_name || '', phone_number: '+91', child_name: 'Pending', child_age: 1, google_id: a.p_subject, created_at,
    };
    table('users').push(user);
    table('clients').push(client);
    return { ok: true, user: clone(user), client: clone(client) };
  },
  google_connect: (a) => {
    const user = table('users').find((r) => TESTS.eq(r.id, a.p_user));
    const own = table('clients').filter((c) => c.user_id === a.p_user);
    const others = addressHeld(a.p_email).filter((h) => h.id !== a.p_user);
    const mine = user && googleMailbox(user.email);
    const reason = (() => {
      if (!user || user.role !== 'client') return 'link-not-a-client';
      if (user.is_active === false) return 'switched-off';
      if (table('revoked_users').some((r) => r.user_id === a.p_user && r.created_at >= a.p_signed_in_at)) return 'link-session-ended';
      if (user.google_id || own.some((c) => c.google_id)) return 'link-account-has-a-google-id';
      if (googleIdStored(a.p_subject)) return 'link-google-id-on-another-account';
      if (mine && mine !== googleMailbox(a.p_email)) return 'link-another-email';
      if (!mine && !a.p_runs) return 'link-email-not-run-by-google';
      return others.some((h) => !mine || ['therapist', 'login'].includes(h.kind)) ? 'link-email-on-another-account' : null;
    })();
    if (reason) return { ok: false, reason };
    user.google_id = a.p_subject;
    if (own[0]) own[0].google_id = a.p_subject;
    return { ok: true, user: clone(user), client: clone(own[0] || null) };
  },
  claim_reset_email: (a) => {
    const account = `${a.p_table}:${a.p_id}`;
    const hourAgo = Date.now() - 3600000;
    dropRows('password_reset_sent', (r) => Date.parse(r.sent_at) <= hourAgo);
    const sent = table('password_reset_sent').filter((r) => r.account === account).length;
    if (sent >= a.p_max_emails) return null;
    table('password_reset_sent').push({ account, sent_at: new Date().toISOString() });
    const tries = Math.max(0, ...resetCodes(a.p_email).filter((r) => Date.parse(r.expires_at) > hourAgo).map((r) => r.attempts || 0));
    if (tries >= a.p_max_tries || sent === a.p_max_emails - 1) {
      table('password_links').push({ token_hash: a.p_link, account_table: a.p_table, account_id: a.p_id, expires_at: a.p_link_expires });
      return 'link';
    }
    endCodes([a.p_email]);
    table('email_verifications').push({
      id: crypto.randomUUID(), email: a.p_email, otp_hash: a.p_code, verification_type: 'password_reset', user_role: a.p_role, is_verified: false,
      attempts: tries, expires_at: new Date(Date.now() + a.p_code_ms).toISOString(), created_at: new Date().toISOString(),
    });
    return 'code';
  },
  use_reset_code: (a) => {
    const row = resetCodes(a.p_email).filter((r) => Date.parse(r.expires_at) > Date.now()).pop();
    if (!row || (row.attempts || 0) >= a.p_max_tries) return false;
    row.attempts = (row.attempts || 0) + 1;
    return row.otp_hash === a.p_code;
  },
});

async function rpc(fn, args = {}) {
  log.push({ table: `rpc:${fn}`, op: 'rpc', filters: [], payload: clone(args), select: null });
  const fi = failures.findIndex((f) => f.table === `rpc:${fn}` && f.op === 'rpc');
  if (fi >= 0) {
    const [f] = failures.splice(fi, 1);
    return { data: null, error: f.error };
  }
  try {
    return { data: RPC[fn] ? RPC[fn](args) : null, error: null };
  } catch (error) {
    if (error instanceof Error) throw error;
    return { data: null, error }; // a write the function made was refused (a unique rule, or failNext)
  }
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

module.exports = { reset, rows, table, failNext, log, mockModule, stubModule, seedStorage, bucket };
