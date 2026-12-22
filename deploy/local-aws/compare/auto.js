/**
 * Turns inventory.json into cases: one for each distinct query koott-b can send, with values
 * filled in from the made-up rows so that its filters match something.
 */
const seed = require('./seed.js');
const { col, cols, fks, pk, allowed, pools, row, uuid, size, BIG } = seed;

const FILTERS = new Set(['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'like', 'ilike', 'is', 'in', 'contains', 'containedBy', 'overlaps', 'not', 'filter']);
const WRITES = new Set(['insert', 'update', 'upsert', 'delete']);
const isU = (v) => v && typeof v === 'object' && ('u' in v || 'undef' in v);
const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v) && 'fields' in v;
const hasMark = (v) => typeof v === 'string' && v.includes('⟦');
// An empty text is what `String(x || '')` gives with nothing in x: treated as not known.
// A list written as [] is filled at run time: not known either.
const known = (v) => !(Array.isArray(v) && !v.length) && !isU(v) && !hasMark(v) && !isObj(v) && v !== '';

/** The embedded parts of a select: { name used in filters: table }, and each part's names. */
function embeds(select, table) {
  const out = {};
  (function walk(s, base) {
    let depth = 0; let item = ''; const items = [];
    for (const ch of `${s},`) { if (ch === '(') depth += 1; if (ch === ')') depth -= 1; if (ch === ',' && !depth) { items.push(item.trim()); item = ''; } else item += ch; }
    for (const it of items) {
      const m = it.replace(/\s+/g, ' ').match(/^(?:([\w]+) ?: ?)?([\w]+)((?:![\w]+)*) ?\(([\s\S]*)\)$/); if (!m) continue;
      const hint = (m[3] || '').split('!').filter((h) => h && h !== 'inner' && h !== 'left')[0];
      let target = seed.TABLES.includes(m[2]) ? m[2] : null;
      if (!target) for (const [c, f] of Object.entries(fks[base] || {})) if (c === m[2] || hint?.includes(c)) target = f.table;
      out[m[1] || m[2]] = target; if (target) out[m[2]] = target;
      if (target) walk(m[4], target);
    }
  }(select || '', table));
  return out;
}

/** Fixed choices an operation leaves open: one list of concrete operations per choice. */
function spread(ops) {
  const first = ops.map((o) => ({ ...o, args: o.args.map((opts, i) => pick(o, opts, i)[0]) }));
  const out = [first];
  ops.forEach((o, k) => o.args.forEach((opts, i) => {
    if (!['select', 'order', 'from', 'or'].includes(o.m) && !(FILTERS.has(o.m) && i === 0) && !(o.m === 'rpc') && !(i === 0 && WRITES.has(o.m))) return;
    pick(o, opts, i).slice(1).forEach((v) => { const copy = first.map((x) => ({ ...x, args: [...x.args] })); copy[k].args[i] = v; out.push(copy); });
  }));
  return out;
}
function pick(o, opts, i) {
  let vs = opts;
  if (i === 0 && (o.m === 'order' || FILTERS.has(o.m))) vs = vs.filter((v) => typeof v === 'string');
  if (o.m === 'or') vs = vs.filter((v) => typeof v === 'string' && !/\bnull\.(gte|lte)/.test(v)); // the "column not there" arm of getBookingTimeColumnKey
  const real = vs.filter(known); if (real.length && !WRITES.has(o.m) && o.m !== 'or') return real;
  return vs.length ? vs : [opts[0]];
}
/** Which optional filters are on: none, each one alone, all first arms, all second arms. */
function choices(ops) {
  const paths = [...new Set(ops.filter((o) => o.when).map((o) => o.when.join('|')))].map((s) => s.split('|'));
  if (!paths.length) return [ops];
  const on = (set) => ops.filter((o) => !o.when || o.when.every((w) => set.has(w)));
  const sets = [new Set(), ...paths.map((p) => new Set(p))];
  for (const last of [false, true]) {
    const arm = new Map(); // test -> arm taken
    for (const w of (last ? [...paths].reverse() : paths).flat()) { const [t, a] = w.split(':'); if (!arm.has(t)) arm.set(t, a); }
    sets.push(new Set([...arm].map(([t, a]) => `${t}:${a}`)));
  }
  const seen = new Set(); return sets.map(on).filter((l) => { const k = JSON.stringify(l.map((o) => [o.m, o.args])); if (seen.has(k)) return false; seen.add(k); return true; });
}

const skeleton = (v) => (isU(v) ? '?' : typeof v === 'string' ? v.replace(/⟦[^⟧]*⟧/g, '?') : isObj(v) ? `{${Object.keys(v.fields).sort().join()}${v.open ? ',...' : ''}}` : Array.isArray(v) ? (isObj(v[0]) ? `[${skeleton(v[0])}]` : '[]') : typeof v);
/** Two calls with the same shape differ only in the values they send. */
function shapeOf(ops) {
  return ops.map((o) => {
    if (['from', 'select', 'order', 'rpc'].includes(o.m)) return `${o.m}(${o.args.map((a) => (isObj(a) ? JSON.stringify(a.fields) : skeleton(a).replace(/\s+/g, ' '))).join(';')})`;
    if (FILTERS.has(o.m)) return `${o.m}(${o.args[0]}${o.m === 'not' ? `;${o.args[1]}` : ''}${o.args.some((a) => a === null) ? ';null' : ''})`;
    if (o.m === 'or') return `or(${skeleton(o.args[0])};${JSON.stringify(o.args[1] || '')})`;
    if (WRITES.has(o.m)) return `${o.m}(${o.args.map((a, i) => (i ? JSON.stringify(a) : skeleton(a))).join(';')})`;
    return `${o.m}()`;
  }).join('.');
}

/** Values koott-b compares text columns with, so the made-up rows hold them. */
function fillPools(list) {
  const add = (table, name, v) => { const c = col(table, name); const k = `${table}.${name}`; if (!c || c.type !== 'text' || allowed[k] || fks[table][name] || pk[table].includes(name) || typeof v !== 'string' || !v || hasMark(v) || seed.inUnique(table, name) || /email|name|phone|title|id$/.test(name)) return; (pools[k] ||= []); if (!pools[k].includes(v)) pools[k].push(v); };
  for (const s of list) {
    const table = s.ops[0].args[0];
    for (const o of s.ops) {
      if (['eq', 'neq'].includes(o.m)) add(table, o.args[0], o.args[1]);
      if (o.m === 'in' && Array.isArray(o.args[1])) o.args[1].forEach((v) => add(table, o.args[0], v));
      if (o.m === 'not' && typeof o.args[2] === 'string') o.args[2].replace(/^\(|\)$/g, '').split(',').forEach((v) => add(table, o.args[0], v.replace(/"/g, '')));
      if (o.m === 'or' && typeof o.args[0] === 'string') for (const m of o.args[0].matchAll(/(\w+)\.eq\.(\w+)(?=[,)]|$)/g)) add(table, m[1], m[2]);
      if (['insert', 'update', 'upsert'].includes(o.m)) for (const p of [o.args[0]].flat()) if (isObj(p)) for (const [k, v] of Object.entries(p.fields)) if (/status|type|source|role|kind/.test(k)) add(table, k, v);
    }
  }
  pools['users.role'] = [...new Set(['client', 'admin', 'superadmin', 'finance', 'psychologist', ...(pools['users.role'] || [])])];
}

function shapes(inventory) {
  const map = new Map();
  const sent = (ops) => ops.some((o) => o.m === 'select' || o.m === 'rpc' || WRITES.has(o.m)); // `const query = db.from('tasks')` alone sends nothing
  for (const c of inventory.calls) for (const v of c.variants.filter((x) => sent(x.ops) || !c.variants.some((y) => sent(y.ops)))) for (const some of choices(v.ops).filter((x) => sent(x) || !sent(v.ops))) for (const ops of spread(some)) {
    if (!known(ops[0].args[0])) ops[0].args[0] = null;
    const key = shapeOf(ops);
    if (!map.has(key)) map.set(key, { key, kind: c.kind, ops, sites: new Set() });
    map.get(key).sites.add(c.at);
  }
  return [...map.values()].map((s) => ({ ...s, sites: [...s.sites] }));
}

// Values ---------------------------------------------------------------------------------------
const FORMS = [[/^uuid/, /^[0-9a-f-]{36}$/i], [/^date/, /^\d{4}-\d\d-\d\d$/], [/^timestamp/, /^\d{4}-\d\d-\d\d/], [/^time /, /^\d\d?:\d\d/], [/^(int|bigint|numeric)/, /^-?\d+(\.\d+)?$/], [/^boolean/, /^(true|false)$/]];
/** Whether a value could be sent for a column of this type at all. */
const suits = (c, v) => { const f = c && FORMS.find(([ty]) => ty.test(c.type)); return !f || f[1].test(String(v)); };
/** The column a filter names: its table, column and type. */
function target(s, name) {
  const path = String(name).split(/->>?/)[0].split('.'); let table = s.ops[0].args[0];
  if (path.length > 1) table = s.embeds[path[path.length - 2]] || null;
  return { table, name: path[path.length - 1], json: /->/.test(name), c: table && col(table, path[path.length - 1]) };
}
/** Whether a row passes the query's fixed filters on its own table, and has a value for the others. */
function fits(s, r) {
  return s.ops.every((o) => {
    if (!FILTERS.has(o.m) || !(o.args[0] in r)) return true;
    const v = r[o.args[0]]; const op = o.m === 'not' ? o.args[1] : o.m; const want = o.m === 'not' ? o.args[2] : o.args[1];
    if (op === 'is') return o.m === 'not' ? v !== want : (v ?? null) === want;
    if (v === null || v === undefined) return false;
    if (!known(want) || want === null || (Array.isArray(want) && !known(want[0]))) return true;
    const list = Array.isArray(want) ? want : op === 'in' ? String(want).replace(/^\(|\)$/g, '').split(',').map((x) => x.replace(/"/g, '')) : [want];
    const hit = list.some((x) => String(x) === String(v));
    if (op === 'eq' || op === 'in') return o.m === 'not' ? !hit : hit;
    if (op === 'neq') return !hit;
    if (op === 'gt') return v > want; if (op === 'gte') return v >= want; if (op === 'lt') return v < want; if (op === 'lte') return v <= want;
    return true;
  });
}
/** Column values that make row i pass, for a query no ordinary row passes. */
function wants(s, i) {
  const set = {}; const table = s.ops[0].args[0]; const made = row(table, i);
  const ok = (c, v) => suits(c, v) && !(allowed[`${table}.${c.name}`] && !allowed[`${table}.${c.name}`].includes(v)) && !fks[table][c.name];
  for (const o of s.ops) {
    if (!FILTERS.has(o.m)) continue;
    const c = col(table, o.args[0]); if (!c || c.identity) continue; const n = c.name; const v = o.args[1];
    if (o.m === 'is') { if (v === null ? !c.notNull : true) set[n] = v; continue; }
    if (o.m === 'eq' && known(v) && v !== null && ok(c, v)) { set[n] = v; continue; }
    if (o.m === 'in' && Array.isArray(v) && known(v[0]) && v[0] !== null && ok(c, v[0])) { set[n] ??= v[0]; continue; }
    if (['neq', 'not'].includes(o.m)) {
      const last = o.args[o.args.length - 1]; const no = String(last).replace(/[()"]/g, '').split(',');
      if (last === null || made[n] == null || no.includes(String(made[n]))) { const other = (allowed[`${table}.${n}`] || pools[`${table}.${n}`] || []).find((x) => !no.includes(x)); const v2 = other ?? seed.sure(table, n, i); if (!(n in set) && v2 != null) set[n] = v2; }
      continue;
    }
    if (!(n in set) && made[n] == null) { const v2 = seed.sure(table, n, i); if (v2 != null) set[n] = v2; }
  }
  return set;
}
/** The branches of an or() text: [{ name, op, not, value }] or { and: [...] } / { or: [...] }. */
function logic(text) {
  let i = 0;
  const list = () => { const out = []; while (i < text.length && text[i] !== ')') { out.push(one()); if (text[i] === ',') i += 1; } return out; };
  const one = () => {
    const g = text.slice(i).match(/^(not\.)?(and|or)\(/);
    if (g) { i += g[0].length; const l = list(); i += 1; return { [g[2]]: l, not: Boolean(g[1]) }; }
    const h = text.slice(i).match(/^((?:"[^"]*"|[^.,()])+)\.(not\.)?([a-z]+)\./); if (!h) throw new Error(`or() text not understood: ${text.slice(i)}`);
    i += h[0].length; let value = '';
    if (text[i] === '"') { i += 1; while (text[i] !== '"') { if (text[i] === '\\') i += 1; value += text[i]; i += 1; } i += 1; } else if (text[i] === '(') { const e = text.indexOf(')', i); value = text.slice(i, e + 1); i = e + 1; } else while (i < text.length && !/[,)]/.test(text[i])) { value += text[i]; i += 1; }
    return { name: h[1], op: h[3], not: Boolean(h[2]), value };
  };
  return list();
}
/**
 * A row changed so that it passes every filter of a query whose values are filled in, or null
 * when no change does. The database's own rules may still refuse it.
 */
function match(s, ops, start) {
  const table = s.ops[0].args[0]; const r = { ...start }; const fixed = new Set();
  const num = (c) => /^(int|bigint|numeric)/.test(c.type); const time = (c) => /^timestamp/.test(c.type);
  const key = (c, v) => (time(c) ? Date.parse(v) : num(c) ? Number(v) : String(v));
  const parts = (v) => (Array.isArray(v) ? v : String(v).replace(/^\(|\)$/g, '').split(',').map((x) => x.replace(/^"|"$/g, '')));
  const holds = (c, op, v) => {
    const x = r[c.name]; if (op === 'is') return v === null || v === 'null' ? x == null : String(x) === String(v);
    if (x == null) return false;
    if (op === 'in') return parts(v).some((y) => key(c, y) === key(c, x)); if (op === 'eq') return key(c, x) === key(c, v); if (op === 'neq') return key(c, x) !== key(c, v);
    if (op === 'gt') return key(c, x) > key(c, v); if (op === 'gte') return key(c, x) >= key(c, v); if (op === 'lt') return key(c, x) < key(c, v); if (op === 'lte') return key(c, x) <= key(c, v);
    if (/like/.test(op)) { const p = String(v).replace(/[.*+?^${}()|[\]]/g, (m) => (m === '*' ? '%' : `\\${m}`)).replace(/\\([%_])/g, (_, m) => (m === '%' ? '\u0001' : '\u0002')).replace(/%/g, '[\\s\\S]*').replace(/_/g, '[\\s\\S]').replace(/\u0001/g, '%').replace(/\u0002/g, '_'); try { return new RegExp(`^${p}$`, op === 'ilike' ? 'i' : '').test(String(x)); } catch (_) { return false; } }
    return false;
  };
  const put = (c, v) => { if (fixed.has(c.name) || c.identity || v === undefined) return false; r[c.name] = v; return true; };
  const others = (c, i) => (allowed[`${table}.${c.name}`] || pools[`${table}.${c.name}`] || (c.type === 'boolean' ? [true, false] : [seed.sure(table, c.name, 900 + i)]));
  const pass = (name, op, v, not) => {
    const [path, ...inner] = String(name).split(/->>?/); if (path.includes('.')) return true; // on an embedded table: see the links
    const c = col(table, path.replace(/"/g, '')); if (!c) return false;
    if (inner.length) { if (op !== 'eq') return true; r[c.name] = { ...(r[c.name] || {}), [inner[0]]: v }; return true; }
    if (['cs', 'contains', 'ov', 'overlaps'].includes(op)) { const l = Array.isArray(v) ? v : typeof v === 'string' && /^\{.*\}$/.test(v) && c.type !== 'jsonb' ? v.slice(1, -1).split(',').map((x) => x.replace(/"/g, '')) : v; return put(c, c.type === 'jsonb' && l && !Array.isArray(l) && typeof l === 'object' ? { ...(r[c.name] || {}), ...l } : l); }
    if (holds(c, op, v) !== Boolean(not) && (r[c.name] != null || op === 'is')) { if (op === 'eq' && !not) fixed.add(c.name); return true; }
    const step = (d) => (time(c) ? new Date(Date.parse(v) + d * 1000).toISOString() : num(c) ? Number(v) + d : c.type === 'date' ? new Date(Date.parse(v) + d * 86400000).toISOString().slice(0, 10) : v);
    let want;
    if (not || op === 'neq') want = op === 'is' ? others(c, 0).find((x) => x != null) : others(c, 1).find((x) => x != null && !parts(v).includes(String(x)));
    else if (op === 'is') want = v === 'null' || v === null ? null : v === 'true' ? true : v === 'false' ? false : v;
    else if (op === 'in') want = parts(v)[0]; else if (op === 'gt') want = step(1); else if (op === 'lt') want = step(-1);
    else if (/like/.test(op)) want = String(v).replace(/\\(.)/g, '$1').replace(/[%*]/g, ''); else want = v;
    if (!put(c, want)) return false; if (op === 'eq' && !not) fixed.add(c.name); return holds(c, op, v) !== Boolean(not);
  };
  const branch = (b) => {
    if (b.name) return pass(b.name, b.op, b.value, b.not); if (b.not) return false;
    if (b.and) return b.and.every(branch);
    return b.or.some((x) => { const keep = { ...r }; if (branch(x)) return true; Object.assign(r, keep); return false; });
  };
  const step = (o) => (o.m === 'or' ? (o.args[1] ? true : branch({ or: logic(o.args[0]) })) : o.m === 'not' || o.m === 'filter' ? pass(o.args[0], o.args[1], o.args[2], o.m === 'not') : pass(o.args[0], o.m, o.args[1]));
  const all = ops.filter((o) => FILTERS.has(o.m) || o.m === 'or').sort((x, y) => (x.m === 'eq' ? 0 : 1) - (y.m === 'eq' ? 0 : 1));
  // Twice: a later filter may have moved what an earlier one had set.
  if (!(all.every(step) && all.every(step))) return null;
  return Object.keys(r).every((n) => r[n] == null || !allowed[`${table}.${n}`] || allowed[`${table}.${n}`].includes(r[n])) ? r : null;
}
/** A row of its own for one query: its fixed filters met, every link filled, to parents few others use. */
function lone(s, i) {
  const table = s.ops[0].args[0]; const r = row(table, i, wants(s, i));
  for (const [c, f] of Object.entries(fks[table])) if (f.table !== table && !((seed.inUnique(table, c) || `${table}.${c}` === 'clients.user_id') && r[c])) r[c] = uuidOf(f, i);
  return r;
}
/** The key of a parent row past the ones the ordinary rows point at (they use the first 40). */
const uuidOf = (f, i) => { const n = size(f.table); const from = n > 100 ? 950 : Math.floor(n / 2); return row(f.table, from + (i % Math.max(1, Math.min(n, 1050) - from)))[f.column]; };
const low = (list) => list[Math.floor(list.length * 0.1)]; const high = (list) => list[Math.floor(list.length * 0.9)];
const sortable = (rows, n) => rows.map((r) => r[n]).filter((v) => v != null).sort((a, b) => (typeof a === 'number' ? a - b : String(a) < String(b) ? -1 : 1));

/** A value for a filter whose value koott-b only knows at run time. ctx: { rows(table), anchor }. */
function valueFor(s, ctx, name, op) {
  const t = target(s, name); if (!t.c) return op === 'in' ? ['x'] : 'x';
  const own = t.table === s.ops[0].args[0]; const rows = ctx.rows(t.table);
  // The query's own row, or the row it points at.
  const up = !own && ctx.lone ? Object.entries(fks[s.ops[0].args[0]]).find(([c, f]) => f.table === t.table && ctx.anchor[c]) : null;
  const mine = up ? rows.find((r) => r[up[1].column] === ctx.anchor[up[0]])?.[t.name] ?? undefined : own && ctx.anchor ? ctx.anchor[t.name] : undefined;
  const some = mine ?? rows.find((r) => r[t.name] != null)?.[t.name];
  if (t.json) { const k = String(name).split(/->>?/)[1]; return some && typeof some === 'object' ? some[k] ?? 'x' : 'x'; }
  if (some == null) return op === 'in' ? [] : t.c.type === 'uuid' ? uuid('users', 0) : '0';
  if (op === 'in') return [...new Set([some, ...rows.slice(0, 40).map((r) => r[t.name]).filter((v) => v != null)])].slice(0, 6);
  if (op === 'neq') return rows.map((r) => r[t.name]).find((v) => v != null && v !== some) ?? some;
  if (op === 'gt' || op === 'gte') { const l = low(sortable(rows, t.name)); return mine != null && mine < l ? mine : l; }
  if (op === 'lt' || op === 'lte') { const h = high(sortable(rows, t.name)); return mine != null && mine > h ? mine : h; }
  if (op === 'like' || op === 'ilike') return String(some);
  // supabase-js sends a list for contains() without quotes, so a word with a comma never matches.
  if (op === 'contains') return Array.isArray(some) ? (some.length && !/[,"]/.test(some[0]) ? [some[0]] : (rows.map((r) => r[t.name]).find((v) => Array.isArray(v) && v.length && !/[,"]/.test(v[0])) || []).slice(0, 1)) : typeof some === 'object' ? Object.fromEntries(Object.entries(some).slice(0, 1)) : [some];
  return some;
}
/** Text with ⟦..⟧ parts: each one replaced by what fits its place. */
function fillText(s, ctx, text, name, op) {
  const parts = []; const flat = text.replace(/⟦[^⟧]*⟧/g, () => `§${parts.push(0) - 1}§`);
  return flat.replace(/in\.\(\)/g, `in.(${uuid('teams', 0)},${uuid('teams', 1)})`).replace(/§(\d+)§/g, (m, k, at) => {
    const before = flat.slice(0, at); const after = flat.slice(at + m.length);
    let n = name; let o = op; let list = false;
    if (!n) { const h = before.match(/([\w>-]+)\.(?:not\.)?(eq|neq|gte?|lte?|i?like|in|is|cs)\.(\()?"?[^(),"§]*$/); if (!h) return 'x'; [, n, o] = h; list = o === 'in'; }
    const v = valueFor(s, ctx, n, o); const t = target(s, n);
    if (list) return v.map((x) => (t.c?.type === 'text' ? `"${x}"` : x)).join(',');
    if (/^:00$/.test(after) && /^time /.test(t.c?.type || '')) return String(v).slice(0, 5);
    if (/^T\d\d/.test(after)) return String(v).slice(0, 10);
    if (/^-01$/.test(after)) return String(v).slice(0, 7);
    if (/like/.test(o || '')) { const w = String(v); return /[%*]$/.test(before) && !/^%/.test(after) ? w.slice(-10) : /%$/.test(before) ? w.slice(0, 4).replace(/[",()\\%_]/g, '') : w.replace(/([\\"])/g, '\\$1'); }
    if (/^timestamp/.test(t.c?.type || '') && before.endsWith('"') === false && /\+00:00$/.test(String(v))) return new Date(v).toISOString(); // as toISOString() sends it
    return String(v);
  });
}
/** One payload: fixed values where they are usable, made-up ones elsewhere. */
function payload(s, ctx, p, i) {
  const table = s.ops[0].args[0]; const made = row(table, i, {});
  const src = isObj(p) ? p : { fields: {}, open: true }; const out = {};
  for (const [k, v] of Object.entries(src.fields)) {
    const c = col(table, k);
    if (!c) { out[k] = 'x'; continue; } // a column the database does not have: both must refuse it
    const ok = known(v) && v !== '' && !Array.isArray(v) && (v === null ? !c.notNull : typeof v !== 'object') && !(allowed[`${table}.${k}`] && v !== null && !allowed[`${table}.${k}`].includes(v)) && !(seed.inUnique(table, k) && k !== 'account') && (c.type === 'text' || (c.type === 'boolean' && typeof v === 'boolean') || (/int|numeric/.test(c.type) && typeof v === 'number') || v === null);
    out[k] = ok ? v : made[k] ?? (v === null ? null : seed.sure(table, k, i));
    if (c.identity) delete out[k];
    if (fks[table][k] && !ok && out[k] == null) out[k] = made[k];
  }
  const verb = s.ops.find((o) => WRITES.has(o.m)).m;
  if (src.open && verb !== 'update') for (const c of cols[table]) if (!c.identity && !(c.name in out)) out[c.name] = made[c.name];
  // Fields taken from the request: every column the table has.
  if (src.open && verb === 'update') for (const c of cols[table]) if (!(c.name in out)) if (!pk[table].includes(c.name) && !fks[table][c.name] && !c.identity && !seed.inUnique(table, c.name)) out[c.name] = made[c.name];
  return out;
}

const paging = (v) => isU(v) && /pageSize|999|1000|PAGE|CHUNK/i.test(v.u);
/** The concrete operations for one target. ctx: { rows(table), anchor, next(table) }. */
function concrete(s, ctx, page = 0) {
  return s.ops.map((o) => {
    const a = o.args;
    if (o.m === 'from') return { m: o.m, args: [a[0]] };
    if (FILTERS.has(o.m)) {
      const op = o.m === 'not' || o.m === 'filter' ? a[1] : o.m; const at = o.m === 'not' || o.m === 'filter' ? 2 : 1;
      let v = a[at];
      if (hasMark(v)) { v = fillText(s, ctx, v, a[0], op); const c = target(s, a[0]).c; if (/^(date|timestamp)/.test(c?.type || '') && !Number.isFinite(Date.parse(v))) v = valueFor(s, ctx, a[0], op); } else if (isU(v) || v === undefined || v === '' || (v === null && op !== 'is')) v = valueFor(s, ctx, a[0], op);
      else if (Array.isArray(v)) v = !v.length || v.some((x) => !known(x)) ? valueFor(s, ctx, a[0], op) : v;
      const t = target(s, a[0]); if (t.c && !t.json && v !== null && !Array.isArray(v) && typeof v !== 'object' && op !== 'in' && op !== 'is' && !suits(t.c, v)) v = valueFor(s, ctx, a[0], op);
      if (o.m === 'not' && op === 'in' && Array.isArray(v)) v = `(${v.join(',')})`;
      return { m: o.m, args: at === 2 ? [a[0], op, v] : [a[0], v] };
    }
    if (o.m === 'or') return { m: 'or', args: [fillText(s, ctx, a[0]), ...(a[1] ? [bare(a[1])] : [])] };
    if (o.m === 'limit') return { m: 'limit', args: [typeof a[0] === 'number' ? a[0] : 20] };
    if (o.m === 'range') return { m: 'range', args: typeof a[0] === 'number' && typeof a[1] === 'number' ? [a[0], a[1]] : paging(a[1]) || typeof a[1] === 'number' ? [page * 1000, page * 1000 + 999] : [page * 20, page * 20 + 19] };
    if (o.m === 'insert' || o.m === 'upsert' || o.m === 'update') {
      const many = Array.isArray(a[0]) || (isU(a[0]) && /rows|list|slice|inserts|flatMap/.test(a[0].u)); const one = Array.isArray(a[0]) ? a[0].find(isObj) || a[0][0] : a[0];
      const table = s.ops[0].args[0]; const n = ctx.next(table);
      // A list made at run time gets two rows; one written out, or one whose answer must be a single row, just one.
      const two = many && !(Array.isArray(a[0]) && a[0].length === 1 && isObj(a[0][0])) && !s.ops.some((x) => ['single', 'maybeSingle'].includes(x.m));
      const body = two ? [payload(s, ctx, one, n), payload(s, ctx, one, ctx.next(table))] : many ? [payload(s, ctx, one, n)] : payload(s, ctx, one, n);
      return { m: o.m, args: [body, ...(a[1] ? [bare(a[1])] : [])] };
    }
    return { m: o.m, args: a.map(bare).filter((x) => x !== undefined) };
  });
}
/** An options object as plain JavaScript; a run-time true/false becomes true. */
function bare(v) {
  if (isObj(v)) return Object.fromEntries(Object.entries(v.fields).map(([k, x]) => [k, isU(x) ? true : bare(x)]));
  if (isU(v)) return undefined;
  if (Array.isArray(v)) return v.map(bare);
  return v;
}

/** Arguments for the functions koott-b calls. */
const RPC = { p_from: '2021-01-01', p_to: '2021-12-31', p_env: 'production', p_channel: null, p_device: null, p_psychologist: null, p_group: null, p_grain: 'day', p_stage: null, p_booked: null, p_limit: 100, p_offset: 0, p_anonymous_id: uuid('visitor_attribution', 500), p_client_id: uuid('clients', 1), p_coupon_id: uuid('coupons', 1), p_redemption_id: uuid('coupon_redemptions', 1), p_original_amount: 1500.5, p_discount_amount: 100.25, p_final_amount: 1400.25, p_email: 'person.lock@example.invalid', p_max_attempts: 5, p_lockout_duration_ms: 900000 };
function rpcArgs(s) {
  const f = s.ops[0].args[1]; if (!f) return undefined;
  return Object.fromEntries(Object.entries(f.fields).map(([k, v]) => [k, (Array.isArray(v) || known(v)) && v !== null ? v : k in RPC ? RPC[k] : isObj(v) ? bare(v) : 'made-up']));
}

function build(inventory) {
  const list = shapes(inventory);
  fillPools(list);
  for (const s of list) {
    s.write = s.ops.find((o) => WRITES.has(o.m))?.m || null;
    s.select = s.ops.find((o) => o.m === 'select')?.args[0];
    s.embeds = s.kind === 'from' ? embeds(typeof s.select === 'string' ? s.select : '', s.ops[0].args[0]) : {};
    const r = s.ops.find((o) => o.m === 'range');
    s.pages = r && !s.write && BIG[s.ops[0].args[0]] && !(typeof r.args[1] === 'number' && r.args[1] < 999) ? [0, 1] : [0];
    s.unresolved = s.ops.flatMap((o) => (['from', 'select', 'order'].includes(o.m) && !known(o.args[0]) ? [o.m] : FILTERS.has(o.m) && !known(o.args[0]) ? [o.m] : ['insert', 'upsert', 'update'].includes(o.m) && [o.args[0]].flat().some((p) => !isObj(p) || p.open) ? [`${o.m} fields`] : []));
  }
  // Rows made to pass the fixed filters of a query that no ordinary row passes.
  const extra = {}; const base = {};
  for (const s of list) {
    if (s.kind !== 'from' || s.write || !seed.TABLES.includes(s.ops[0].args[0])) continue;
    const table = s.ops[0].args[0];
    base[table] ||= Array.from({ length: size(table) }, (_, i) => row(table, i));
    if (base[table].some((r) => fits(s, r)) || table === 'google_oauth_tokens') continue;
    const set = wants(s, base[table].length); const made = row(table, base[table].length, set);
    const clash = pk[table].concat(seed.cols[table].map((c) => c.name).filter((n) => seed.inUnique(table, n))).some((n) => n in set && base[table].some((r) => r[n] === set[n]));
    if (!fits(s, made) || clash) continue; // its filters cannot all hold: it runs and finds nothing
    (extra[table] ||= []).push(set); base[table].push(made);
  }
  return { shapes: list, extra };
}

/** The same query without the columns, or the unique rule, that this database does not have. */
function without(s, code) {
  const table = s.ops[0].args[0]; const has = (n) => Boolean(col(table, n));
  const strip = (p) => (Array.isArray(p) ? p.map(strip) : isObj(p) ? { ...p, fields: Object.fromEntries(Object.entries(p.fields).filter(([k]) => has(k))) } : p);
  const ops = s.ops.filter((o) => !((FILTERS.has(o.m) || o.m === 'order') && /^\w+$/.test(o.args[0]) && !has(o.args[0]))).map((o) => {
    if (['insert', 'update', 'upsert'].includes(o.m)) return { ...o, args: [strip(o.args[0]), ...(code === '42P10' ? [] : o.args.slice(1))] };
    if (o.m === 'select' && typeof o.args[0] === 'string' && !o.args[0].includes('(')) return { ...o, args: [o.args[0].split(',').map((x) => x.trim()).filter((x) => x === '*' || has(x)).join(', ') || pk[table][0], ...o.args.slice(1)] };
    if (o.m === 'or') { const keep = logic(o.args[0].replace(/⟦[^⟧]*⟧/g, 'x')).map((b, i) => [b, i]).filter(([b]) => !b.name || has(b.name)); const all = o.args[0].split(/,(?=\w+\.)/); return keep.length && all.length > keep.length ? { ...o, args: [keep.map(([, i]) => all[i]).join(','), ...o.args.slice(1)] } : o; }
    return o;
  });
  return { ...s, ops };
}

module.exports = { without, build, fits, match, lone, wants, concrete, rpcArgs, embeds, target, FILTERS, WRITES };
