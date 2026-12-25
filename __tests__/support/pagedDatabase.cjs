/**
 * An in-memory PostgREST for the finance suites (story 5.5): it answers the way the real one
 * does where the finance code used to go wrong. support/fakeSupabase.cjs has none of this: it
 * returns every row, ignores or() and has no missing columns.
 *
 *   · at most 1,000 rows a request, whatever is asked for
 *   · rows that tie on the order asked for come back in another order on every request, and
 *     without an order so do all of them
 *   · or(), ilike and column->>key filters work; `neq` and `in` leave out empty values, as SQL does
 *   · more than 400 ids in one in() fail, as an over-long address does
 *   · a column named in db.missingColumns fails the request with 42703, wherever it is named, and
 *     a save that writes it with PGRST204
 *   · select(…, { count: 'exact', head: true }) answers the count and no rows
 *   · only the columns asked for come back
 *   · an update without any value changes nothing and answers no row
 *   · every update of a session gives it a new updated_at, to the microsecond, as the trigger does.
 *     After db.withoutTrigger() it keeps what the code writes
 *   · db.oneRowASession() adds the unique key on commission_history.session_id that koott-b's own
 *     migrations have and production's database has not: a second row fails with 23505
 *   · settle_therapist_payout (migration 0061) runs whole or not at all. The SQL itself is
 *     checked on a real Postgres: scripts/finance-check/run.js
 *
 *   jest.mock('../config/supabase', () => require('./support/pagedDatabase.cjs').mockModule());
 *   const db = require('./support/pagedDatabase.cjs');
 *   db.load({ sessions: [...] });
 *   db.fail({ table: 'sessions', on: 2 });     the second read of sessions fails
 *   db.interrupt(5, what);                     before the fifth request, first do `what`
 *   db.answersRows('fn', (args) => rows)       a database function that answers rows
 *   db.requests                                every request made
 */
const crypto = require('crypto');

const PAGE = 1000;
let tables = {};
let failing = [];
let turn = 0;
const requests = [];
const missingColumns = {};
const missingTables = new Set();
const missingFunctions = new Set();
let hook = null;
/** Before request number `on` from now, first do `what`; its own requests are not counted. */
const interrupt = (on, what) => { hook = { on, what, seen: 0 }; return hook; };
let open = 0;
/** Until no request is under way: those of a handler that has answered with an error run on. */
async function quiet() {
  for (let calm = 0; calm < 20; calm = open ? 0 : calm + 1) await new Promise(setImmediate);
}
async function gate() {
  if (!hook || hook.fired) return;
  hook.seen += 1;
  if (hook.seen !== hook.on) return;
  hook.fired = true;
  await hook.what();
}
const clone = (v) => (v === undefined ? v : JSON.parse(JSON.stringify(v)));
const table = (name) => (tables[name] = tables[name] || []);

function load(seed = {}) {
  tables = Object.fromEntries(Object.entries(seed).map(([name, rows]) => [name, rows.map((r) => ({ ...r }))]));
  failing = [];
  trigger = true;
  uniqueLedger = false;
  hook = null;
  requests.length = 0;
  Object.keys(missingColumns).forEach((k) => delete missingColumns[k]);
  missingTables.clear();
  missingFunctions.clear();
}
/** Fail a request: { table, op = 'select', on = 1 (which one), where?: (request) => boolean, error? } */
const fail = (f) => failing.push({ op: 'select', on: 1, seen: 0, error: { code: '57014', message: 'canceling statement due to statement timeout' }, ...f });

function splitTop(text) {
  const out = [];
  let depth = 0; let quoted = false; let cur = '';
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quoted && ch === '\\') { cur += ch + text[i + 1]; i += 1; continue; }
    if (ch === '"') quoted = !quoted;
    if (!quoted && ch === '(') depth += 1;
    if (!quoted && ch === ')') depth -= 1;
    if (!quoted && ch === ',' && depth === 0) { out.push(cur.trim()); cur = ''; } else cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}
const unquote = (v) => (/^".*"$/s.test(v) ? v.slice(1, -1).replace(/\\(.)/g, '$1') : v);

function parseSelect(select) {
  return splitTop(String(select || '*').replace(/\s+/g, ' ')).map((item) => {
    if (item === '*') return { path: '*' };
    const embed = /^(?:(\w+):)?(\w+)(?:!\w+)?\s*\((.*)\)$/s.exec(item);
    if (embed) return { embed: embed[2], alias: embed[1] || embed[2], inner: parseSelect(embed[3]) };
    const named = /^(?:(\w+):)?(\w+(?:->>?\w+)*)$/.exec(item);
    if (!named) throw new Error(`pagedDatabase: select not understood: ${item}`);
    const path = named[2];
    return { path, alias: named[1] || path.split('->').pop().replace(/^>/, '') };
  });
}
const get = (row, path) => {
  const [column, ...keys] = path.split(/->>?/);
  let v = row[column];
  for (const k of keys) v = v == null ? null : v[k];
  return v === undefined ? null : v;
};
const embedOf = (row, name, target) => {
  const singular = target.replace(/ies$/, 'y').replace(/s$/, '');
  const key = [`${name}_id`, `${singular}_id`].find((k) => k in row);
  return key ? table(target).find((r) => r.id === row[key]) || null : null;
};
function project(row, columns) {
  const out = {};
  for (const c of columns) {
    if (c.embed) { const hit = embedOf(row, c.alias, c.embed); out[c.alias] = hit ? project(hit, c.inner) : null; } else if (c.path === '*') Object.assign(out, row);
    else out[c.alias] = get(row, c.path);
  }
  return out;
}

const like = (pattern) => {
  let re = '';
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i];
    if (ch === '\\' && i + 1 < pattern.length) { i += 1; re += pattern[i].replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); } else if (ch === '%') re += '.*';
    else if (ch === '_') re += '.';
    else re += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`, 'is');
};
// To the microsecond, as Postgres keeps them. A JavaScript date alone stops at the millisecond.
const moment = (v) => Date.parse(v) + Number(`0.${(/\.\d{3}(\d{1,3})/.exec(v) || [])[1] || 0}`);
let tick = 0;
let trigger = true;
const withoutTrigger = () => { trigger = false; };
let uniqueLedger = false;
const oneRowASession = () => { uniqueLedger = true; };
const stampNow = () => { tick = (tick + 1) % 1000; return new Date().toISOString().replace('Z', `${String(tick).padStart(3, '0')}+00:00`); };
const comparable = (a, b) => {
  if (typeof a === 'number' || typeof b === 'number') return [Number(a), Number(b)];
  const text = (v) => (v !== null && typeof v === 'object' ? JSON.stringify(v) : String(v)); // jsonb
  const [x, y] = [text(a), text(b)];
  if (/^\d{4}-\d\d-\d\dT/.test(x) || /^\d{4}-\d\d-\d\dT/.test(y)) return [moment(x), moment(y)];
  return [x, y];
};
/** A value as `comparable` compares it with another of its own kind, worked out once a row and not at every comparison. */
const DATED = /^\d{4}-\d\d-\d\dT/;
const sortKey = (v) => {
  if (v == null || typeof v === 'number') return v;
  const text = typeof v === 'object' ? JSON.stringify(v) : String(v);
  return DATED.test(text) ? moment(text) : text;
};
/** A test for one filter. An empty value is neither equal nor different, as in SQL. */
function test(op, value) {
  if (op === 'is') return (v) => (value === null || value === 'null' ? v == null : String(v) === String(value));
  if (op === 'in') {
    const list = Array.isArray(value) ? value : splitTop(String(value).replace(/^\(|\)$/g, '')).map(unquote);
    if (list.length > 400) throw Object.assign(new Error('URI Too Long'), { code: '414' });
    const set = new Set(list.map(String));
    return (v) => v != null && set.has(String(v));
  }
  if (op === 'ilike' || op === 'like') { const re = like(String(value)); return (v) => v != null && re.test(String(v)); }
  const order = { eq: (a, b) => a === b, neq: (a, b) => a !== b, gt: (a, b) => a > b, gte: (a, b) => a >= b, lt: (a, b) => a < b, lte: (a, b) => a <= b }[op];
  if (!order) throw new Error(`pagedDatabase: filter not understood: ${op}`);
  if (typeof value === 'string' && !DATED.test(value)) { // most filters: text with text, at once
    return (v) => (typeof v === 'string' && v[10] !== 'T' ? order(v, value) : v != null && order(...comparable(v, value)));
  }
  return (v) => v != null && value != null && order(...comparable(v, value));
}
/** 'a.eq.1', 'not.is.null', 'and(…)' → { columns, match(row, embeds) } */
function condition(text) {
  const group = /^(not\.)?(and|or)\((.*)\)$/s.exec(text);
  if (group) {
    const parts = splitTop(group[3]).map(condition);
    const joined = (row, e) => (group[2] === 'and' ? parts.every((p) => p.match(row, e)) : parts.some((p) => p.match(row, e)));
    return { columns: parts.flatMap((p) => p.columns), match: (row, e) => (group[1] ? !joined(row, e) : joined(row, e)) };
  }
  const m = /^(\w+(?:->>?\w+)*)\.(not\.)?(\w+)\.(.*)$/s.exec(text);
  if (!m) throw new Error(`pagedDatabase: condition not understood: ${text}`);
  const [, column, not, op, raw] = m;
  let value = unquote(raw);
  if (op === 'ilike' || op === 'like') value = value.replace(/\*/g, '%');
  const passes = test(op, value);
  return { columns: [column], match: (row, e) => { const v = e && column in e ? e[column] : get(row, column); const r = passes(v); return not ? !r : r; } };
}

function builder(name) {
  const st = { op: 'select', select: '*', where: [], embedWhere: [], filters: [], orders: [], from: 0, to: null, mode: null, count: null, returning: false };
  const q = {};
  const where = (column, op, value, not = false) => {
    st.filters.push({ column, op: not ? `not.${op}` : op, value });
    st.where.push(() => {
      const passes = test(op, value);
      return { columns: [column], match: (row, e) => (not ? !passes(get(row, column)) : passes(get(row, column))) && (e || true) };
    });
    return q;
  };
  ['eq', 'neq', 'in', 'is', 'like', 'gt', 'gte', 'lt', 'lte'].forEach((op) => { q[op] = (column, value) => where(column, op, value); });
  q.ilike = (column, value) => {
    const [embed, inner] = column.split('.');
    if (inner) { st.embedWhere.push({ embed, column: inner, passes: test('ilike', value) }); return q; }
    return where(column, 'ilike', value);
  };
  q.not = (column, op, value) => where(column, op, value, true);
  q.or = (text) => { st.filters.push({ column: 'or', op: 'or', value: text }); st.where.push(() => condition(`or(${text})`)); return q; };
  q.select = (columns, opts = {}) => { st.select = columns || '*'; if (st.op !== 'select') st.returning = true; if (opts.count) st.count = opts.count; st.head = Boolean(opts.head); return q; };
  q.order = (column, { ascending = true } = {}) => { st.orders.push({ column, ascending }); return q; };
  q.limit = (n) => { st.to = st.from + n - 1; return q; };
  q.range = (from, to) => { st.from = from; st.to = to; return q; };
  q.single = () => { st.mode = 'single'; return q; };
  q.maybeSingle = () => { st.mode = 'maybe'; return q; };
  q.insert = (payload) => { st.op = 'insert'; st.payload = payload; return q; };
  q.update = (payload) => { st.op = 'update'; st.payload = payload; return q; };
  q.upsert = (payload, opts = {}) => { st.op = 'upsert'; st.payload = payload; st.onConflict = opts.onConflict || 'id'; st.leaveExisting = Boolean(opts.ignoreDuplicates); return q; };
  q.delete = () => { st.op = 'delete'; return q; };
  const answer = () => { open += 1; return gate().then(() => new Promise((resolve) => { setImmediate(() => { try { resolve(run(name, st)); } catch (error) { resolve({ data: null, count: null, error: { code: error.code || 'TEST', message: error.message } }); } }); })).finally(() => { open -= 1; }); };
  q.then = (ok, no) => answer().then(ok, no);
  q.catch = (no) => answer().catch(no);
  return q;
}

const hashes = new Map(); // of each id, once: these tables are read hundreds of times
const hashOf = (id) => {
  if (hashes.has(id)) return hashes.get(id);
  const text = String(id);
  let h = 2166136261;
  for (let i = 0; i < text.length; i += 1) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
  hashes.set(id, h);
  return h;
};
/** Another order on every request (`salt`), as the database gives rows that nothing orders. */
const shuffleKey = (row, salt) => {
  let h = Math.imul(hashOf(row.id) ^ Math.imul(salt, 2654435769), 2246822507);
  h = Math.imul(h ^ (h >>> 13), 3266489909);
  return (h ^ (h >>> 16)) >>> 0;
};
const compare = (a, b) => {
  if (a == null || b == null) return (a == null ? 1 : 0) - (b == null ? 1 : 0);
  const [x, y] = comparable(a, b);
  return x < y ? -1 : (x > y ? 1 : 0);
};

function failure(request) {
  for (const f of failing) {
    if (f.table !== request.table || f.op !== request.op || (f.where && !f.where(request))) continue;
    f.seen += 1;
    if (f.on === 'every' || f.seen === f.on) return f.error;
  }
  return null;
}

function run(name, st) {
  const request = { table: name.split('#')[0], op: st.op, select: st.select, filters: st.filters, from: st.from, to: st.to, payload: clone(st.payload), count: null };
  requests.push(request);
  if (missingTables.has(name)) return { data: null, count: null, error: { code: 'PGRST205', message: `Could not find the table 'public.${name}' in the schema cache` } };
  const failed = failure(request);
  if (failed) return { data: null, count: null, error: failed };
  const columns = parseSelect(st.select);
  const conditions = st.where.map((make) => make());
  const named = [...columns.filter((c) => c.path).map((c) => c.path), ...conditions.flatMap((c) => c.columns), ...st.orders.map((o) => o.column)].map((c) => c.split('->')[0]);
  const absent = (missingColumns[name] || []).find((c) => named.includes(c));
  if (absent) return { data: null, count: null, error: { code: '42703', message: `column ${name}.${absent} does not exist` } };

  const written = [st.payload].flat().filter(Boolean).flatMap((p) => Object.keys(p).filter((k) => p[k] !== undefined));
  const unknown = (missingColumns[name] || []).find((c) => written.includes(c));
  if (unknown) return { data: null, count: null, error: { code: 'PGRST204', message: `Could not find the '${unknown}' column of '${name}' in the schema cache` } };

  const rows = table(name);
  let hits;
  if (st.op === 'insert' || st.op === 'upsert') {
    if (st.op === 'insert' && uniqueLedger && name === 'commission_history' && [st.payload].flat().some((p) => rows.some((r) => r.session_id === p.session_id))) {
      return { data: null, count: null, error: { code: '23505', message: 'duplicate key value violates unique constraint "commission_history_session_uniq"' } };
    }
    const keys = String(st.onConflict || '').split(',').filter(Boolean);
    hits = (Array.isArray(st.payload) ? st.payload : [st.payload]).flatMap((item) => {
      const held = st.op === 'upsert' && rows.find((r) => keys.every((k) => String(r[k]) === String(item[k])));
      if (held && st.leaveExisting) return []; // on conflict do nothing: it is not returned
      if (held) return Object.assign(held, clone(item));
      const row = { id: crypto.randomUUID(), created_at: new Date().toISOString(), ...clone(item) };
      rows.push(row);
      return row;
    });
    if (!st.returning) return { data: null, error: null };
  } else {
    hits = rows.filter((row) => {
      let embeds = null;
      if (st.embedWhere.length) {
        embeds = {};
        columns.filter((c) => c.embed).forEach((c) => {
          const hit = embedOf(row, c.alias, c.embed);
          embeds[c.alias] = hit && st.embedWhere.filter((w) => w.embed === c.alias).every((w) => w.passes(get(hit, w.column))) ? hit : null;
        });
      }
      return conditions.every((c) => c.match(row, embeds));
    });
    if (st.op === 'update' && !Object.keys(st.payload || {}).length) hits = [];
    if (st.op === 'update') { hits.forEach((r) => Object.assign(r, clone(st.payload), name === 'sessions' && trigger ? { updated_at: stampNow() } : {})); if (!st.returning) return { data: null, error: null }; }
    if (st.op === 'delete') { tables[name] = rows.filter((r) => !hits.includes(r)); if (!st.returning) return { data: null, error: null }; }
  }
  turn += 1;
  const salt = turn;
  if (st.head) return { data: null, error: null, count: st.count ? hits.length : null };
  hits = hits.map((row) => ({ row, tie: shuffleKey(row, salt), keys: st.orders.map((o) => sortKey(get(row, o.column))) })).sort((a, b) => {
    for (let i = 0; i < st.orders.length; i += 1) {
      const [x, y] = [a.keys[i], b.keys[i]];
      let c;
      if (x == null || y == null || typeof x !== typeof y) c = compare(get(a.row, st.orders[i].column), get(b.row, st.orders[i].column));
      else c = x < y ? -1 : (x > y ? 1 : 0);
      if (c) return st.orders[i].ascending ? c : -c;
    }
    return a.tie - b.tie;
  }).map((x) => x.row);
  const total = hits.length;
  if (st.count && st.from > total) return { data: null, count: null, error: { code: 'PGRST103', message: 'Requested range not satisfiable' } };
  const asked = st.to === null ? PAGE : st.to - st.from + 1;
  hits = hits.slice(st.from, st.from + Math.min(PAGE, asked));
  request.rows = hits.length;
  const data = hits.map((r) => clone(project(r, columns)));
  if (st.mode) {
    if (data.length > 1 || (st.mode === 'single' && !data.length)) return { data: null, error: { code: 'PGRST116', message: `${data.length} rows returned` } };
    return { data: data[0] || null, error: null };
  }
  return { data, error: null, count: st.count ? total : null };
}

const cents = (v) => Math.round(Number(v) * 100);
const same = (a, b) => (a == null || b == null ? a == b : Math.abs(Number(a) - Number(b)) < 0.005);
const FUNCTIONS = {
  // 0063_refund_and_booking_guards.sql
  ...require('./guardsModel.cjs').guards({
    table,
    insert: (name, row) => {
      const out = { id: crypto.randomUUID(), created_at: new Date().toISOString(), ...row };
      table(name).push(out);
      return out;
    },
    stamp: () => (trigger ? stampNow() : new Date().toISOString()),
    keep: () => trigger,
  }),
  settle_therapist_payout(a) {
    const wanted = a.p_sessions || [];
    if (!wanted.length) return { ok: false, reason: 'nothing_to_pay' };
    const ledger = (x) => table('commission_history').filter((h) => h.session_id === x.id);
    const paid = wanted.filter((x) => ledger(x).some((h) => String(h.payment_status).toLowerCase() === 'paid')).length;
    if (paid === wanted.length) return { ok: false, reason: 'already_paid' };
    const stale = wanted.some((x) => {
      const s = table('sessions').find((r) => r.id === x.id);
      const h = ledger(x).find((r) => r.id === x.ledger_id);
      return !s || s.psychologist_id !== a.p_psychologist_id || !['completed', 'no_show', 'noshow'].includes(s.status) || s.scheduled_date !== x.scheduled_date
        || !same(s.price, x.price) || !same(s.therapist_commission, x.therapist_commission)
        || (x.ledger_id ? !h || !same(h.session_amount, x.ledger_amount) || !same(h.commission_amount, x.ledger_koott) : ledger(x).length > 0);
    });
    if (paid || stale) return { ok: false, reason: 'changed' };
    const koott = wanted.reduce((sum, x) => sum + cents(x.koott), 0);
    const therapist = wanted.reduce((sum, x) => sum + cents(x.amount) - cents(x.koott), 0);
    const tds = Math.round((therapist * a.p_tds_percent) / 100);
    const payout = {
      id: crypto.randomUUID(), psychologist_id: a.p_psychologist_id, payout_date: a.p_payout_date, total_commission: koott / 100, tds_amount: tds / 100,
      tds_percentage: a.p_tds_percent, net_payout: (therapist - tds) / 100, payment_method: 'other', status: 'paid', notes: a.p_notes, created_at: new Date().toISOString(),
    };
    table('payouts').push(payout);
    wanted.forEach((x) => {
      const h = ledger(x)[0];
      const values = { session_amount: x.amount, commission_amount: x.koott, psychologist_id: a.p_psychologist_id, payment_status: 'paid' };
      if (h) Object.assign(h, values); else table('commission_history').push({ id: crypto.randomUUID(), session_id: x.id, ...values });
    });
    wanted.forEach((x) => { table('sessions').find((s) => s.id === x.id).updated_at = stampNow(); });
    return { ok: true, payout: clone(payout), sessions: wanted.length, therapist_total: therapist / 100 };
  },
};
async function rpc(fn, args = {}) {
  await gate();
  const request = { table: `rpc:${fn}`, op: 'rpc', payload: clone(args), filters: [] };
  requests.push(request);
  await new Promise(setImmediate);
  // Writing a session is one of these two (0063), so a test that fails the write fails them.
  const writes = fn === 'change_session' || (fn === 'claim_therapist_time' && args.p_write?.table === 'sessions' && args.p_write.id);
  const failed = failure(request) || (writes && failure({ table: 'sessions', op: 'update', payload: request.payload, filters: [] }));
  if (failed) return { data: null, error: failed };
  if (missingFunctions.has(fn) || !FUNCTIONS[fn]) return { data: null, error: { code: 'PGRST202', message: `Could not find the function public.${fn}` } };
  try {
    return { data: FUNCTIONS[fn](args), error: null };
  } catch (error) {
    if (error instanceof Error) throw error;
    return { data: null, error }; // a unique rule refused it
  }
}

/** A function that answers rows: db.answersRows(name, (args) => rows). Paged, sorted and cut at 1,000 like a table. */
const rowFunctions = {};
let answered = 0;
const answersRows = (fn, make) => { rowFunctions[fn] = make; };
const call = (fn, args) => {
  if (!rowFunctions[fn]) return rpc(fn, args);
  // Each call its own rows: with one place for all, calls at the same moment got the answer of the last.
  const own = `rpc:${fn}#${answered += 1}`;
  tables[own] = rowFunctions[fn](args).slice(0, args.p_limit || undefined);
  return builder(own);
};
const client = { from: builder, rpc: call };
const mockModule = () => ({ ...client, supabase: client, supabaseAdmin: client });

module.exports = { load, fail, withoutTrigger, oneRowASession, interrupt, answersRows, quiet, requests, rows: (name) => clone(table(name)), table, missingColumns, missingTables, missingFunctions, mockModule };
