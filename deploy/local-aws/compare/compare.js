#!/usr/bin/env node
/**
 * Runs every query koott-b can send against two databases on this machine and compares the
 * answers (story 1.2, criterion 3): rows, counts, status and errors. About half a minute.
 *
 * From koott-b's folder:
 *   node deploy/local-aws/stack.js start           B, the plain stack
 *   node deploy/local-aws/supabaseCopy.js start    A, the Supabase copy
 *   node deploy/local-aws/compare/compare.js
 *   node deploy/local-aws/compare/sql.js           structure, timeouts and schema reload, over SQL
 *   node deploy/local-aws/supabaseCopy.js remove
 *
 * Both must hold the migrations and no other rows, and nothing else may use them meanwhile: the
 * run puts its own made-up rows in and takes them out again. targets.js has the addresses.
 *
 *   --only=<text>   only the cases whose name holds the text
 *   --keep          leave the rows in place afterwards
 *   --all           print every difference in full, and the cases that both refuse
 *   --audit         count the rows each write reaches, and list the cases that compare nothing
 *   COMPARE_OUT=<file>   also write every result there, as JSON
 *
 * koott-b's queries are read from its code at each run. After a migration changes a table:
 *   node deploy/local-aws/compare/sql.js --schema  makes schema.json again, from the plain stack
 * and if it adds rows of its own, say how many in migration-rows.json.
 *
 * Exit 0: every answer is equal, or listed in known.js. 1: something differs, or waits for a
 * change to koott-b. 2: it could not run.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const seed = require('./seed.js');
const auto = require('./auto.js');
const hand = require('./hand.js');
const known = require('./known.js');
const { target, client, requests, fresh, description } = require('./targets.js');

const argv = process.argv.slice(2);
const flag = (n) => argv.includes(`--${n}`);
const ONLY = (argv.find((a) => a.startsWith('--only=')) || '').slice(7);
const MARK = { key: 'compare-databases', table: 'cms' }; // the row that says this database is ours
const ALL_ROWS = { uuid: 'c0de0000-0000-4000-8000-000000000000' };
const { TABLES, order, LATE, pk, row, size, col, fks } = seed;
/** The rows 0059's trigger adds, not the made-up ones. */
const LISTING = (q) => q.eq('table_name', 'psychologists').gte('changed_at', '2026-01-01');
const say = (s) => process.stdout.write(`${s}\n`);

// Comparing -----------------------------------------------------------------------------------
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const NOW = /^20(?:2[6-9]|[3-9]\d)-\d\d-\d\d(T\d\d:\d\d:\d\d(?:\.\d+)?)?(.*)$/;
/** A value with what may rightly differ taken out: ids and times the database made just now. */
function plain(v, ids) {
  if (typeof v === 'string') {
    if (UUID.test(v)) return seed.OURS.test(v) ? v : '<id>';
    const m = v.match(NOW); if (m && v.length < 40) return m[1] ? `<now>${m[2]}` : '<today>';
    return v;
  }
  if (Array.isArray(v)) return v.map((x) => plain(x, ids));
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, plain(x, ids)]));
  return v;
}
/** Ids counted up by the database (task_events, ...): the row's place, not the number. */
function counted(table, rows, map) {
  const c = seed.cols[table]?.find((x) => x.identity); if (!c || !rows) return rows;
  const one = (r) => (r && typeof r === 'object' && c.name in r ? { ...r, [c.name]: map.has(r[c.name]) ? `<row ${map.get(r[c.name])}>` : '<new row>' } : r);
  return Array.isArray(rows) ? rows.map(one) : one(rows);
}
const text = (v) => JSON.stringify(v);
/** The same value with the rows of each embedded list sorted (nobody asked for an order there). */
function loose(r, lists) {
  if (!r || typeof r !== 'object') return r;
  return Object.fromEntries(Object.entries(r).map(([k, v]) => [k, lists.has(k) && Array.isArray(v) ? v.map((x) => loose(x, lists)).sort((a, b) => (text(a) < text(b) ? -1 : 1)) : v && typeof v === 'object' && !Array.isArray(v) && lists.has(k) ? loose(v, lists) : v]));
}
function firstGap(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b)) return a && b && typeof a === 'object' ? Object.keys({ ...a, ...b }).filter((k) => text(a[k]) !== text(b[k])).slice(0, 4).map((k) => `${k}: ${short(a[k])} | ${short(b[k])}`).join('; ') : `${short(a)} | ${short(b)}`;
  if (a.length !== b.length) return `${a.length} rows | ${b.length} rows`;
  const i = a.findIndex((r, n) => text(r) !== text(b[n])); return `row ${i}: ${firstGap(a[i], b[i])}`;
}
const short = (v) => { const s = text(v) ?? 'undefined'; return s.length > 160 ? `${s.slice(0, 160)}…` : s; };

/**
 * How two answers compare: { same, how, gap }. how: '' exactly equal; 'set' the same rows in
 * another order, where none was asked; 'cut' other rows because the order asked leaves ties (or
 * none was asked) and the answer was cut off.
 */
function judge(a, b, info) {
  const words = (v) => (typeof v === 'string' ? v.replace(/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/g, (id) => (seed.OURS.test(id) ? id : '<id>')).replace(/20(2[6-9]|[3-9]\d)-\d\d-\d\d[ T]\d\d:\d\d:\d\d(\.\d+)?/g, '<now>') : v);
  // A request that never got an answer: the details name ports and sockets, which differ.
  const err = (r) => {
    if (!r.error) return r.error;
    const { code, message, details, hint } = r.error;
    if (!code) return { message: words(message), cause: String(details).match(/UND_ERR_\w+|E[A-Z]{5,}/)?.[0] };
    return { code, message: words(message), details: words(details), hint: words(hint) };
  };
  const ea = err(a); const eb = err(b);
  if (a.status !== b.status) return { gap: `status ${a.status} | ${b.status}${a.error || b.error ? ` (${short(ea)} | ${short(eb)})` : ''}` };
  if (text(ea) !== text(eb)) return { gap: `error ${short(ea)} | ${short(eb)}` };
  if (a.count !== b.count) return { gap: `count ${a.count} | ${b.count}` };
  if (text(a.data) === text(b.data)) return { same: true, how: '' };
  if (!Array.isArray(a.data) || !Array.isArray(b.data)) {
    if (text(loose(a.data, info.lists)) === text(loose(b.data, info.lists))) return { same: true, how: 'set' };
    // One row out of several, or an embedded list cut off at 1,000, with no order asked.
    const full = (r) => [...info.lists].filter((k) => Array.isArray(r?.[k]) && r[k].length === 1000).join();
    if (a.data && b.data && ((info.one && !info.order.length) || (full(a.data) && full(a.data) === full(b.data)))) return { same: true, how: 'cut', gap: firstGap(a.data, b.data) };
    return { gap: firstGap(a.data, b.data) };
  }
  const la = a.data.map((r) => text(loose(r, info.lists))); const lb = b.data.map((r) => text(loose(r, info.lists)));
  if (text(la) === text(lb)) return { same: true, how: 'set' };
  const keys = info.order; const seen = keys.filter((k) => a.data.concat(b.data).every((r) => r && k in r));
  const line = (rows) => text(rows.map((r) => seen.map((k) => r[k])));
  if (seen.length && line(a.data) !== line(b.data)) return { gap: `order by ${keys}: ${firstGap(a.data.map((r) => seen.map((k) => r[k])), b.data.map((r) => seen.map((k) => r[k])))}` };
  const blind = keys.length > seen.length && !info.probed;
  if (text([...la].sort()) === text([...lb].sort())) return blind ? { blind, gap: `order by ${keys} (not in the answer): ${firstGap(a.data, b.data)}` } : { same: true, how: 'set' };
  const cutOff = info.limited || a.data.length === 1000;
  if (cutOff && a.data.length === b.data.length) return blind ? { blind, gap: `order by ${keys} (not in the answer): ${firstGap(a.data, b.data)}` } : { same: true, how: 'cut', gap: firstGap(a.data, b.data) };
  return { gap: firstGap(a.data, b.data) };
}

// Running -------------------------------------------------------------------------------------
/** Every few reads at once; writes one after the other, on both databases side by side. */
async function pool(list, width, fn) { let i = 0; await Promise.all(Array.from({ length: width }, async () => { while (i < list.length) { const k = i; i += 1; await fn(list[k], k); } })); }

function send(db, ops) {
  let q = db; for (const o of ops) { if (typeof q[o.m] !== 'function') throw new Error(`supabase-js has no ${o.m} here`); q = q[o.m](...o.args); }
  return q;
}
async function answer(work) {
  try { const r = await work(); return { data: r.data ?? null, error: r.error ?? null, count: r.count ?? null, status: r.status }; } catch (e) { return { data: null, error: { code: 'THROWN', message: String(e.message || e) }, count: null, status: 0 }; }
}
const must = async (q, what) => { const r = await q; if (r.error) throw new Error(`${what}: ${r.error.code || ''} ${r.error.message}`); return r; };

async function allRows(db, table) {
  const out = [];
  for (let from = 0; ; from += 1000) {
    let q = db.from(table).select('*'); for (const k of pk[table]) q = q.order(k);
    const { data } = await must(q.range(from, from + 999), `reading ${table}`); out.push(...data);
    if (data.length < 1000) return out;
  }
}
/** Delete every row of a table, with a filter (Supabase refuses a delete without one). */
const empty = (db, table) => must(db.from(table).delete().not(pk[table][0], 'is', null), `emptying ${table}`);

/**
 * Makes the target ours: refuses it when it holds rows other than the migrations' own. Those
 * are kept in the marker row and put back at the end.
 */
async function claim(t) {
  const { db } = t; const mark = await must(db.from(MARK.table).select('data').eq('key', MARK.key).maybeSingle(), `${t.name}: reading ${MARK.table}`);
  if (mark.data) { // JSON keeps its keys in another order than the columns
    t.own = Object.fromEntries(Object.entries(mark.data.data.own).map(([n, rows]) => [n, rows.map((r) => Object.fromEntries(seed.cols[n].map((c) => [c.name, r[c.name]])))])); await clean(t); return; }
  const own = {}; const foreign = [];
  const mine = JSON.parse(fs.readFileSync(path.join(__dirname, 'migration-rows.json'), 'utf8'));
  await pool(TABLES, 8, async (table) => {
    const { count } = await must(db.from(table).select(pk[table][0], { count: 'exact', head: true }), `${t.name}: counting ${table}`);
    if (!count) return;
    if (count > (mine[table] || 0)) foreign.push(`${table} (${count}${mine[table] ? `, the migrations add ${mine[table]}` : ''})`); else own[table] = await allRows(db, table);
  });
  if (foreign.length) throw new Error(`${t.name} holds rows this run did not create: ${foreign.sort().join(', ')}. Give it a database with the migrations and nothing else`);
  t.own = own;
  await must(db.from(MARK.table).insert({ key: MARK.key, data: { own } }), `${t.name}: marking it`);
}
async function clean(t) {
  for (const table of [...order].reverse()) if (table !== MARK.table) await empty(t.db, table);
  await must(t.db.from(MARK.table).delete().neq('key', MARK.key), `emptying ${MARK.table}`);
}
async function restore(t) {
  await clean(t);
  for (const table of order) if (t.own[table]?.length) {
    const rows = col(table, pk[table][0]).identity ? t.own[table].map(({ [pk[table][0]]: _, ...r }) => r) : t.own[table];
    await must(t.db.from(table).insert(rows), `putting back ${table}`);
  }
  await must(t.db.from(MARK.table).delete().eq('key', MARK.key), 'taking the mark off');
}

/** The made-up rows, the same on both. Keeps what each table holds, for filling in filters. */
async function load(t, extra) {
  t.rows = {}; t.ids = {}; t.next = {};
  // The migrations' own rows would stand in the way of unique values: they come back at the end.
  for (const table of [...order].reverse()) if (t.own[table] && table !== MARK.table) await empty(t.db, table);
  for (const table of order) {
    const n = size(table); const late = LATE[table] || [];
    const rows = Array.from({ length: n }, (_, i) => row(table, i)).concat((extra[table] || []).map((set, i) => row(table, n + i, set)));
    const first = late.length ? rows.map((r) => ({ ...r, ...Object.fromEntries(late.map((c) => [c, null])) })) : rows;
    const id = seed.cols[table].find((c) => c.identity);
    t.ids[table] = new Map(); t.next[table] = rows.length; t.rows[table] = rows;
    for (let i = 0; i < first.length; i += 500) {
      const part = first.slice(i, i + 500);
      if (!id) await must(t.db.from(table).insert(part), `${t.name}: loading ${table}`);
      else { const { data } = await must(t.db.from(table).insert(part).select(id.name), `${t.name}: loading ${table}`); data.forEach((r, k) => { t.ids[table].set(r[id.name], i + k); rows[i + k][id.name] = r[id.name]; }); }
    }
    if (late.length) t.late = (t.late || []).concat({ table, late, rows: rows.slice(0, 60).filter((r) => late.some((c) => r[c])) });
  }
  for (const l of t.late || []) for (const r of l.rows) await must(t.db.from(l.table).update(Object.fromEntries(l.late.map((c) => [c, r[c]]))).eq('id', r.id), `${t.name}: linking ${l.table}`);
}

/** A made-up row that passes every filter of a query, or the reason there is none. */
function own(s, ctx, i) {
  const start = auto.lone(s, i); const made = auto.match(s, auto.concrete(s, { ...ctx, next: () => i, anchor: start, lone: true }), start);
  return made ? { row: made, start } : { why: 'no row the database allows passes all its filters' };
}
/** One read again, on both, with a row of its own there: for a query that found nothing, or too much. */
async function alone(s, targets) {
  const table = s.ops[0].args[0]; const i = targets[0].next[table]; for (const t of targets) t.next[table] = i + 1;
  const ctx = { rows: (n) => targets[0].rows[n] || [], next: () => i };
  const start = auto.lone(s, i); const made = own(s, ctx, i); if (!made.row) return made;
  const id = seed.cols[table].find((c) => c.identity);
  const put = await Promise.all(targets.map((t) => t.db.from(table).insert(made.row).select(id ? id.name : pk[table].join())));
  try {
    if (put.some((r) => r.error)) return { why: put.map((r) => `${r.error?.code} ${r.error?.message}`)[0] };
    if (id) targets.forEach((t, k) => t.ids[table].set(put[k].data[0][id.name], i));
    return { answers: await Promise.all(targets.map((t) => runShape(s, t, 0, start).then(settle))) };
  } finally { await Promise.all(targets.map((t, k) => (put[k].error ? null : must(pk[table].reduce((q, c) => q.eq(c, put[k].data[0][c]), t.db.from(table).delete()), `removing a row of ${table}`)))); }
}

/** One case from the code, on one target. */
async function runShape(s, t, page, alone) {
  if (s.ops[0].args[0] === 'analytics_claim_outbox') { const r = await answer(() => t.db.rpc('analytics_claim_outbox', auto.rpcArgs(s))); return { ...r, data: counted('analytics_outbox', r.data, t.ids.analytics_outbox) }; }
  if (s.kind === 'rpc') return answer(() => t.db.rpc(s.ops[0].args[0], auto.rpcArgs(s), ...(s.ops[0].args[2] ? [s.ops[0].args[2]] : [])));
  const table = s.ops[0].args[0]; const known = seed.TABLES.includes(table);
  const ctx = { rows: (n) => t.rows[n] || [], next: (n) => { const i = t.next[n] ?? 0; t.next[n] = i + 1; return i; } };
  if (known) {
    ctx.anchor = t.rows[table].find((r) => auto.fits(s, r)) || t.rows[table][1];
    if (alone) { ctx.anchor = alone; ctx.lone = true; } else if (s.write === 'update' || s.write === 'delete') { // a row of its own to change
      const i = ctx.next(table); if (table === 'google_oauth_tokens') ctx.anchor = t.rows[table][i % 2];
      else {
        const mine = own(s, ctx, i); const fresh = mine.row || row(table, i, auto.wants(s, i));
        const id = seed.cols[table].find((c) => c.identity);
        const put = (r) => t.db.from(table)[id ? 'insert' : 'upsert'](r).select(id ? id.name : pk[table].join());
        let made = await put(fresh); ctx.lone = !made.error; ctx.anchor = mine.row ? mine.start : fresh; // the values come from the row as it was before it was made to match
        if (made.error) { ctx.anchor = row(table, i, auto.wants(s, i)); made = await must(put(ctx.anchor), `${t.name}: a row to change for ${s.sites[0]} in ${table}`); }
        if (id) ctx.anchor[id.name] = made.data[0][id.name];
      }
    }
  }
  const ops = auto.concrete(s, ctx, page);
  if (flag('audit') && ['update', 'delete'].includes(s.write)) { const o = ops.find((x) => x.m === s.write); o.args = [...o.args.slice(0, s.write === 'update' ? 1 : 0), { ...(o.args[s.write === 'update' ? 1 : 0] || {}), count: 'exact' }]; }
  const r = await answer(() => send(t.db, ops));
  if (s.write === 'upsert') { const again = await answer(() => send(t.db, ops)); r.again = again; } // the second time it meets its own row
  if (known) { r.data = counted(table, r.data, t.ids[table]); if (r.again) r.again.data = counted(table, r.again.data, t.ids[table]); }
  return r;
}
/** The sort columns of a query's rows, in the order they come. */
async function sorted(s, t, page) {
  const keys = s.ops.filter((o) => o.m === 'order').map((o) => o.args[0]);
  const probe = { ...s, ops: s.ops.map((o) => (o.m === 'select' ? { ...o, args: [[o.args[0], ...keys.map((k, i) => `probe${i}:${k}`)].join(', '), ...o.args.slice(1)] } : o)) };
  const r = await runShape(probe, t, page); return r.error || r.data.map((x) => keys.map((k, i) => x[`probe${i}`]));
}
const settle = (r) => ({ ...r, data: plain(r.data) });

/** Every database call in koott-b's code, as it is now. */
function readCode() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'compare-')); const file = path.join(dir, 'calls.json');
  try { execFileSync(process.execPath, [path.join(__dirname, 'inventory.js'), file], { stdio: ['ignore', 'ignore', 'inherit'] }); return JSON.parse(fs.readFileSync(file, 'utf8')); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

async function main() {
  const targets = ['A', 'B'].map(target);
  if (targets[0].url === targets[1].url) throw new Error('A and B are the same address');
  const started = Date.now(); const since = () => `${((Date.now() - started) / 1000).toFixed(0)} s`;
  const inventory = hand.resolve(readCode());
  const { shapes, extra } = auto.build(inventory);
  const results = []; const note = (name, group, a, b, info, sites) => {
    const rows = [a.data].flat().filter((r) => r != null);
    // Embedded parts that are empty in every row: their columns were never compared.
    const bare = [...info.lists].filter((k) => rows.length && rows.some((r) => typeof r === 'object' && k in r) && !rows.some((r) => (Array.isArray(r[k]) ? r[k].length : r[k])));
    // Columns of a function's answer that hold nothing in any row, for --audit.
    const flat = group === 'functions' && rows.length && typeof rows[0] === 'object' ? Object.keys(rows[0]).filter((k) => rows.every((r) => r[k] === null || r[k] === 0)) : [];
    results.push({ name, group, sites, flat, ...judge(a, b, info), code: a.error?.code, message: a.error?.message, count: a.count, rows: rows.length, bare, empty: !a.error && !rows.length && !a.count });
  };
  const pick = (name) => !ONLY || name.includes(ONLY);

  for (const t of targets) t.db = client(t);
  await Promise.all(targets.map(fresh));
  // What each API says it holds. A column missing on one side would spoil everything after it.
  const docs = await Promise.all(targets.map(description));
  const parts = docs.map((d) => ({ tables: d.definitions || {}, functions: Object.fromEntries(Object.entries(d.paths || {}).filter(([p]) => p.startsWith('/rpc/')).map(([p, x]) => [p, x.post?.parameters])) }));
  for (const kind of ['tables', 'functions']) for (const n of new Set(parts.flatMap((p) => Object.keys(p[kind])))) {
    const [a, b] = parts.map((p) => p[kind][n]); results.push({ name: `structure: ${n}`, group: 'structure', same: text(a) === text(b), how: '', rows: 0, bare: [], gap: a && b ? firstGap(a.properties || a, b.properties || b) : a ? 'only in A' : 'only in B' });
  }
  for (const [i, p] of parts.entries()) { const gone = Object.keys(p.tables).filter((n) => !seed.NOT_LOADED.includes(n) && (!TABLES.includes(n) || Object.keys(p.tables[n].properties).some((c) => !col(n, c)))).concat(TABLES.filter((n) => !p.tables[n] || seed.cols[n].some((c) => !p.tables[n].properties[c.name]))); if (gone.length) throw new Error(`${targets[i].name} does not match schema.json: ${gone.join(', ')}. Run the migrations, or make schema.json again (sql.js --schema)`); }

  for (const t of targets) await claim(t);
  for (const table of TABLES) note(`migration rows: ${table}`, 'migration rows', ...targets.map((t) => ({ status: 200, count: null, data: plain(counted(table, t.own[table] || [], new Map())) })), { lists: new Set(), order: [] });
  say(`Both databases are ready (${since()}). Loading made-up rows.`);
  try {
    await Promise.all(targets.map((t) => load(t, extra)));
    // Paid payments queued events as they were loaded: compared here, then removed, because they
    // share one creation time and which of them a worker takes first is not settled.
    const queued = await Promise.all(targets.map((t) => must(t.db.from('analytics_outbox').select('event_name, event_id, provider, payment_id, payload, status').gte('created_at', '2026-01-01').order('event_id').order('event_name').order('provider'), 'reading queued events')));
    note('triggers: paid payments queue events', 'triggers', ...queued.map((r) => ({ status: 200, count: null, data: plain(r.data) })), { lists: new Set(), order: [] });
    for (const t of targets) await must(t.db.from('analytics_outbox').delete().gte('created_at', '2026-01-01'), 'removing queued events');
    // So did therapists, for the listing: one waiting row each, only where pg_net is not there (0059).
    const waiting = await Promise.all(targets.map((t) => must(LISTING(t.db.from('listing_changes').select('table_name, op', { count: 'exact' })).limit(1), 'reading listing changes')));
    note('triggers: therapist changes wait in listing_changes', 'triggers', ...waiting.map((r) => ({ status: 200, count: r.count, data: r.data })), { lists: new Set(), order: [] });
    for (const t of targets) await must(LISTING(t.db.from('listing_changes').delete()), 'removing listing changes');
    say(`${Object.values(targets[0].rows).reduce((n, r) => n + r.length, 0)} rows in ${TABLES.length} tables on each (${since()}).`);

    const infoOf = (s) => ({ lists: new Set(Object.keys(s.embeds || {})), order: s.ops.filter((o) => o.m === 'order' && !o.args[1]?.fields?.referencedTable && !o.args[1]?.fields?.foreignTable).map((o) => o.args[0]), one: s.ops.some((o) => o.m === 'limit'), limited: s.ops.some((o) => ['limit', 'range', 'single', 'maybeSingle'].includes(o.m)) });
    const both = (fn) => Promise.all(targets.map(fn));
    const reads = shapes.filter((s) => !s.write && s.kind === 'from').flatMap((s) => s.pages.map((page) => ({ s, page, name: `${s.sites[0]} ${s.key}${page ? ' (second page)' : ''}` }))).filter((c) => pick(c.name));
    await pool(reads, 8, async ({ s, page, name }) => { const [a, b] = await both((t) => runShape(s, t, page).then(settle)); const info = infoOf(s);
      // The rows came in another order and the sort columns are not in the answer: ask for them.
      if (judge(a, b, info).blind) { const [x, y] = await both((t) => sorted(s, t, page)); info.probed = text(x) === text(y); }
      note(name, 'reads', a, b, info, s.sites); });
    const handInfo = { lists: new Set(['sessions', 'clients', 'client', 'user', 'psychologist']), order: [], limited: true };
    // By hand every order is stated in full, so the rows must come in the same order.
    const strict = (c) => ({ ...handInfo, limited: false, order: ['?'], unordered: /no order/.test(c.name) });
    const counts = (c) => c.name.match(/^every table: (\w+):/)?.[1] || (/analytics_claim_outbox/.test(c.name) ? 'analytics_outbox' : null); // ids the database counts up
    const runHand = async (c) => { const n = counts(c); const [a, b] = await both(async (t) => { const r = settle(await answer(() => c.run(t.db))); return n ? { ...r, data: counted(n, r.data, t.ids[n]) } : r; }); note(c.name, c.group, a, b, strict(c).unordered || c.group === 'functions' || c.group === 'page limit' ? handInfo : c.group === 'every table' ? { ...handInfo, limited: false } : strict(c)); };
    await pool(hand.cases.filter((c) => !c.write && pick(c.name)), 8, runHand);
    // A read that found no row, too many, or only empty embedded parts compared little: again, with a row made for it.
    const thin = (r) => r.same && ((r.empty && !r.code) || r.code === 'PGRST116' || r.bare.length);
    const byName = new Map(results.map((r) => [r.name, r]));
    for (const { s, page, name } of reads) {
      const r = byName.get(name);
      if (!page && r.same && r.code === '42703') { const less = auto.without(s, r.code); const [a, b] = await both((t) => runShape(less, t, 0).then(settle)); note(`${name} (without what the database lacks)`, 'reads', a, b, infoOf(s), s.sites); if (!a.error) r.redone = true; continue; }
      if (page || !thin(r) || !TABLES.includes(s.ops[0].args[0]) || s.ops[0].args[0] === 'google_oauth_tokens') continue;
      const got = await alone(s, targets); if (got.why) { r.why = got.why; continue; }
      note(`${name} (a row of its own)`, 'reads', ...got.answers, infoOf(s), s.sites); const n = results[results.length - 1]; if (n.rows || n.count) r.redone = true; else r.why = 'still nothing';
    }
    say(`Reads done (${since()}).`);

    const rank = { insert: 0, upsert: 1, update: 2, delete: 3 };
    const writes = shapes.filter((s) => s.write || s.kind === 'rpc').sort((x, y) => (rank[x.write] ?? 1.5) - (rank[y.write] ?? 1.5)
      // Deletes go from children to parents, so the rows a later case needs are still there.
      || (x.write === 'delete' ? order.indexOf(y.ops[0].args[0]) - order.indexOf(x.ops[0].args[0]) : 0)).map((s) => ({ s, name: `${s.sites[0]} ${s.key}` })).filter((c) => pick(c.name));
    for (const c of hand.cases.filter((x) => x.write && !x.last && pick(x.name))) await runHand(c);
    for (const { s, name } of writes) {
      const [a, b] = await both((t) => runShape(s, t, 0));
      note(name, s.kind === 'rpc' ? 'functions' : 'writes', settle(a), settle(b), infoOf(s), s.sites);
      // Refused for a column or a unique rule the database does not have: the rest of it is compared too.
      if (['PGRST204', '42703', '42P10'].includes(a.error?.code) && s.kind === 'from') {
        const less = auto.without(s, a.error.code); const [x, y] = await both((t) => runShape(less, t, 0));
        note(`${name} (without what the database lacks)`, 'writes', settle(x), settle(y), infoOf(s), s.sites); if (!x.error) results.find((r) => r.name === name).redone = true;
      }
      if (a.again || b.again) note(`${name} (again)`, 'writes', settle(a.again), settle(b.again), infoOf(s), s.sites);
    }
    say(`Writes done (${since()}).`);
    for (const t of targets) await must(LISTING(t.db.from('listing_changes').delete()), 'removing listing changes');
    // Everything the writes left behind, defaults and triggers included.
    if (!ONLY) await pool(TABLES, 6, async (table) => { const [a, b] = await both(async (t) => ({ status: 200, count: null, data: plain(counted(table, await allRows(t.db, table), t.ids[table])).filter((r) => r.key !== MARK.key) })); note(`left behind: ${table}`, 'left behind', a, b, { lists: new Set(), order: [] }); });
    for (const c of hand.cases.filter((x) => x.last && pick(x.name))) await runHand(c);
  } finally {
    if (flag('keep')) say('Made-up rows left in place (--keep); the next run takes them out.');
    else for (const t of targets) await restore(t).catch((e) => say(`${t.name}: could not clean up: ${e.message}`));
  }

  // The verdict.
  const used = new Set(); let unknown = 0; let waiting = 0;
  for (const r of results) if (!r.same) { const k = known.find((x) => x.case.test(r.name) && (!x.gap || x.gap.test(r.gap))); if (k) { r[k.waits ? 'waits' : 'known'] = k; used.add(k); if (k.waits) waiting += 1; } else unknown += 1; }
  const stale = ONLY ? [] : known.filter((k) => !used.has(k));
  const groups = [...new Set(results.map((r) => r.group))];
  say(''); say('group             cases  equal  other order  cut at ties  known  waiting  different');
  for (const g of groups) { const l = results.filter((r) => r.group === g); const n = (f) => String(l.filter(f).length); say(`${g.padEnd(16)}${String(l.length).padStart(7)}${n((r) => r.same && !r.how).padStart(7)}${n((r) => r.how === 'set').padStart(13)}${n((r) => r.how === 'cut').padStart(13)}${n((r) => r.known).padStart(7)}${n((r) => r.waits).padStart(9)}${n((r) => !r.same && !r.known && !r.waits).padStart(11)}`); }
  const different = results.filter((r) => !r.same && !r.known && !r.waits); const show = flag('all') ? different : different.slice(0, 60);
  if (show.length) { say('\nDifferent (A | B):'); for (const r of show) say(`- ${r.name.slice(0, flag('all') ? 2000 : 300)}\n    ${r.gap}${r.sites?.length > 1 ? `\n    also at ${r.sites.slice(1, 6).join(', ')}` : ''}`); if (show.length < different.length) say(`  ...and ${different.length - show.length} more (--all)`); }
  for (const k of known.filter((x) => used.has(x))) say(`${k.waits ? 'Waiting' : 'Known'}: ${k.why} (${results.filter((r) => (r.known || r.waits) === k).length})`);
  for (const k of stale) say(`No longer happens, take it out of known.js: ${k.case}`);
  if (flag('all')) { say('\nRefused by both:'); for (const r of results.filter((x) => x.same && x.code && ['reads', 'writes', 'functions'].includes(x.group))) say(`- ${r.code} ${r.name.slice(0, 200)}`); say('\nNo rows on either:'); for (const r of results.filter((x) => x.same && x.empty && x.group === 'reads')) say(`- ${r.name.slice(0, 200)}`); }
  const auto1 = results.filter((r) => ['reads', 'writes'].includes(r.group));
  say(`\n${inventory.calls.length} calls in the code, ${shapes.length} shapes, ${results.length} cases: ${results.filter((r) => r.same).length} equal, ${results.filter((r) => r.known).length} known, ${waiting} waiting, ${unknown} different. ${since()}, ${requests()} requests.`);
  say(`Of the ${auto1.length} from the code, ${auto1.filter((r) => r.group === 'reads' && r.empty).length} found no rows and ${auto1.filter((r) => r.code).length} were refused by both.`);
  if (flag('audit')) {
    const l = results.filter((r) => r.same); const list = (title, f) => { const x = l.filter(f); say(`\n${title}: ${x.length}`); for (const r of x) say(`- ${r.code ? `${r.code} ` : ''}${r.name.slice(0, 400)}${r.bare.length ? ` [${r.bare}]` : ''}${r.why ? ` -- ${r.why}` : ''}`); };
    list('Second pages past the end (the first page is compared)', (r) => r.group === 'reads' && r.empty && / \(second page\)$/.test(r.name));
    list('Thin at first, then compared with a row of its own', (r) => r.redone && r.group === 'reads');
    list('Reads that never found a row', (r) => r.group === 'reads' && !r.redone && (r.empty || r.code === 'PGRST116') && !/ \((second page|a row of its own)\)$/.test(r.name));
    list('Writes that reach no row', (r) => r.group === 'writes' && !r.code && r.count === 0);
    const seen = (r, k) => l.some((x) => x.sites?.[0] === r.sites?.[0] && x.rows && !x.bare.includes(k) && x.name.includes(k));
    list('Embedded parts empty in every case of that query', (r) => r.sites && r.bare.some((k) => !seen(r, k)));
    list('Writes that asked for one row and got none or several', (r) => r.group === 'writes' && r.code === 'PGRST116');
    list('Refused by both, from the code', (r) => r.sites && r.code && r.code !== 'PGRST116' && !r.redone);
    const fn = (r) => r.name.match(/mkt_\w+|\w+_\w+/)?.[0]; const filled = {}; for (const r of l.filter((x) => x.group === 'functions' && x.rows)) (filled[fn(r)] ||= []).push(r);
    say(`\nFunction columns that are empty in every case: ${Object.entries(filled).map(([n, x]) => [n, x[0].flat.filter((k) => x.every((r) => r.flat.includes(k)))]).filter(([, k]) => k.length).map(([n, k]) => `${n} (${k})`).join(', ') || 'none'}`);
    list('Functions with an empty answer', (r) => r.group === 'functions' && r.empty);
    list('By hand, refused or empty', (r) => !r.sites && !['structure', 'migration rows', 'left behind'].includes(r.group) && (r.code || (r.empty && r.count == null)));
  }
  if (process.env.COMPARE_OUT) fs.writeFileSync(process.env.COMPARE_OUT, JSON.stringify(results, null, 1));
  return unknown || waiting || stale.length ? 1 : 0;
}

main().then((code) => { process.exitCode = code; }, (e) => { say(`Could not compare: ${e.message}`); process.exitCode = 2; });
