/**
 * An in-memory stand-in for the Supabase client (config/supabase.js), for the money and
 * login journey tests. No network: every query runs against plain arrays.
 *
 * It understands the query-builder calls the payment, booking, refund and phone-login code
 * uses: select / insert / update / upsert / delete, the eq / neq / in / is / gt / gte / lt /
 * lte / not / match filters, order, limit, range, single, maybeSingle and count. Embedded
 * selects ("user:users(email)") are resolved by the <alias>_id or <table>_id column.
 * Anything it does not model (or, ilike, contains, rpc) is accepted and ignored.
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
  phone_verifications: { attempts: 0, verified_at: null }, // 0009
};

const clone = (v) => (v == null ? v : JSON.parse(JSON.stringify(v)));
const table = (name) => (tables[name] = tables[name] || []);

function reset(seed = {}) {
  tables = {};
  failures = [];
  log.length = 0;
  Object.entries(seed).forEach(([name, rows]) => { tables[name] = clone(rows); });
}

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
};

function builder(name) {
  const st = { op: 'select', filters: [], select: null, returning: false, payload: null, mode: null, order: null, limit: null, count: null, onConflict: null };
  const q = {};
  const filter = (kind) => (col, val) => { st.filters.push({ kind, col, val }); return q; };
  ['eq', 'neq', 'in', 'is', 'gt', 'gte', 'lt', 'lte'].forEach((k) => { q[k] = filter(k); });
  q.not = (col, op, val) => { st.filters.push({ kind: 'not', col, op, val }); return q; };
  q.match = (obj) => { Object.entries(obj).forEach(([c, v]) => st.filters.push({ kind: 'eq', col: c, val: v })); return q; };
  q.filter = (col, op, val) => { if (TESTS[op]) st.filters.push({ kind: op, col, val }); return q; };
  ['or', 'ilike', 'like', 'contains', 'overlaps', 'textSearch', 'abortSignal', 'returns'].forEach((k) => { q[k] = () => q; });
  q.select = (cols, opts) => {
    if (st.op === 'select') st.select = cols; else { st.returning = true; st.select = cols; }
    if (opts?.count) st.count = opts.count;
    return q;
  };
  q.insert = (payload) => { st.op = 'insert'; st.payload = payload; return q; };
  q.upsert = (payload, opts) => { st.op = 'upsert'; st.payload = payload; st.onConflict = opts?.onConflict || 'id'; return q; };
  q.update = (payload) => { st.op = 'update'; st.payload = payload; return q; };
  q.delete = () => { st.op = 'delete'; return q; };
  q.order = (col, opts = {}) => { st.order = { col, asc: opts.ascending !== false }; return q; };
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
    items.forEach((item) => {
      const keys = String(st.onConflict || 'id').split(',').map((k) => k.trim());
      const existing = st.op === 'upsert' && t.find((r) => keys.every((k) => item[k] !== undefined && TESTS.eq(r[k], item[k])));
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
      const { col, asc } = st.order;
      hit = [...hit].sort((a, b) => (cmp(a[col], b[col]) || 0) * (asc ? 1 : -1));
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

const client = {
  from: (name) => builder(name),
  rpc: async () => ({ data: null, error: null }),
  auth: { getUser: async () => ({ data: { user: null }, error: { message: 'not a Supabase token (test)' } }) },
  storage: { from: () => ({ upload: async () => ({ data: null, error: null }), download: async () => ({ data: null, error: null }) }) },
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

module.exports = { reset, rows, failNext, log, mockModule, stubModule };
