#!/usr/bin/env node
/**
 * Lists every database call in koott-b by walking its parsed code (story 1.2, criterion 3).
 * Reads files only; needs no database.
 *
 *   node deploy/local-aws/compare/inventory.js <output file> [--why]    compare.js runs it itself
 *
 * A call is one `.from()` or `.rpc()` on a Supabase client. The walk follows the query through
 * variables (`q = q.eq(...)`), helpers that take or return a query (fetchAll, selectTolerant,
 * stillWas) and constants, across files. Text it cannot work out is kept as ⟦source⟧ and the
 * call is marked, so nothing is dropped.
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(process.env.KOOTT_B || path.join(__dirname, '..', '..', '..'));
const OUT = path.resolve(process.argv[2] || 'inventory.json');
const lib = (name) => require(require.resolve(name, { paths: [ROOT] }));
const parser = lib('@babel/parser');
const traverse = lib('@babel/traverse').default;
const t = lib('@babel/types');

const SKIP_DIRS = new Set(['node_modules', '__tests__', 'coverage', '.git', 'supabase', 'deploy']);
const MAX = 24; // most values one expression may stand for

const files = [];
(function walk(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name)) walk(path.join(dir, e.name)); } else if (/\.c?js$/.test(e.name)) files.push(path.join(dir, e.name));
  }
})(ROOT);

const mods = new Map();
const parseFailed = [];
for (const file of files) {
  const src = fs.readFileSync(file, 'utf8');
  try {
    const ast = parser.parse(src, { sourceType: 'unambiguous', allowReturnOutsideFunction: true, errorRecovery: false });
    const m = { file, rel: path.relative(ROOT, file), src, calls: [], exports: new Map(), exportAll: null };
    traverse(ast, {
      Program(p) { m.program = p; },
      CallExpression(p) { m.calls.push(p); },
      OptionalCallExpression(p) { m.calls.push(p); },
      AssignmentExpression(p) {
        const l = p.get('left');
        if (!l.isMemberExpression()) return;
        const txt = src.slice(l.node.start, l.node.end);
        if (txt === 'module.exports') m.exportAll = p.get('right');
        const e = txt.match(/^(?:module\.)?exports\.([A-Za-z_$][\w$]*)$/);
        if (e) m.exports.set(e[1], p.get('right'));
      },
    });
    mods.set(file, m);
  } catch (err) { parseFailed.push(`${path.relative(ROOT, file)}: ${err.message}`); }
}

const modOf = (p) => { const prog = p.scope.getProgramParent().path; for (const m of mods.values()) if (m.program === prog) return m; return null; };
const modCache = new WeakMap();
const mod = (p) => { const prog = p.scope.getProgramParent(); if (!modCache.has(prog)) modCache.set(prog, modOf(p)); return modCache.get(prog); };
const text = (p) => (p.node.start == null ? '?' : mod(p).src.slice(p.node.start, p.node.end));
const at = (p) => `${mod(p).rel}:${p.node.loc.start.line}`;
const isCall = (p) => p && (p.isCallExpression() || p.isOptionalCallExpression());
const isMember = (p) => p && (p.isMemberExpression() || p.isOptionalMemberExpression());
const isFn = (p) => p && p.isFunction && p.isFunction();
const propName = (p) => { const pr = p.get('property'); if (!p.node.computed && pr.isIdentifier()) return pr.node.name; if (pr.isStringLiteral()) return pr.node.value; return null; };

/** The file a require('./x') names, or null. */
function required(p) {
  if (!isCall(p) || !p.get('callee').isIdentifier({ name: 'require' })) return null;
  const a = p.get('arguments')[0];
  if (!a || !a.isStringLiteral() || !a.node.value.startsWith('.')) return null;
  const base = path.resolve(path.dirname(mod(p).file), a.node.value);
  for (const c of [base, `${base}.js`, path.join(base, 'index.js')]) if (mods.has(c)) return mods.get(c);
  return null;
}
function exported(m, name) {
  if (m.exports.has(name)) return def(m.exports.get(name));
  if (m.exportAll) { const o = def(m.exportAll); return o ? member(o, name) : null; }
  return null;
}
function member(o, name) {
  if (o.module) return exported(o.module, name);
  if (o.isObjectExpression && o.isObjectExpression()) {
    for (const pr of o.get('properties')) {
      if (pr.isSpreadElement()) { const s = def(pr.get('argument')); const r = s && member(s, name); if (r) return r; continue; }
      const k = pr.node.key.name ?? pr.node.key.value;
      if (k === name) return pr.isObjectMethod() ? pr : def(pr.get('value'));
    }
  }
  return null;
}
/** Where a value is defined: follows names, members and requires to an expression or function. */
function def(p, depth = 0) {
  if (!p || !p.node || depth > 12) return p;
  const m = required(p); if (m) return { module: m };
  if (p.isIdentifier()) {
    const b = p.scope.getBinding(p.node.name);
    if (!b) return p;
    const bp = b.path;
    if (bp.isFunctionDeclaration()) return bp;
    if (bp.isVariableDeclarator()) {
      const id = bp.get('id'); const init = bp.get('init');
      if (!init.node) return p;
      if (id.isIdentifier()) return b.constantViolations.length ? p : def(init, depth + 1);
      if (id.isObjectPattern()) {
        const o = def(init, depth + 1);
        for (const pr of id.get('properties')) {
          if (pr.isRestElement()) continue;
          const v = pr.get('value'); const local = v.isAssignmentPattern() ? v.get('left') : v;
          if (local.isIdentifier({ name: p.node.name })) { const r = o && member(o, pr.node.key.name ?? pr.node.key.value); return r || p; }
        }
      }
    }
    return p;
  }
  if (isMember(p)) { const n = propName(p); if (!n) return p; const o = def(p.get('object'), depth + 1); return (o && (o.module || o.isObjectExpression?.()) && member(o, n)) || p; }
  if (isCall(p) && isMember(p.get('callee')) && text(p.get('callee')) === 'Object.freeze') return def(p.get('arguments')[0], depth + 1);
  return p;
}

// Who calls each function.
const sites = new Map();
for (const m of mods.values()) for (const c of m.calls) {
  const f = def(c.get('callee'));
  if (isFn(f)) { if (!sites.has(f.node)) sites.set(f.node, []); sites.get(f.node).push(c); }
}

const unk = (p) => ({ u: text(p).replace(/\s+/g, ' ').slice(0, 120) });
const isUnk = (v) => v && typeof v === 'object' && 'u' in v;
const asText = (v) => (isUnk(v) ? `⟦${v.u}⟧` : String(v));
const uniq = (vs) => { const seen = new Map(); for (const v of vs) { const k = JSON.stringify(v) ?? String(v); if (!seen.has(k)) seen.set(k, v); } return [...seen.values()].slice(0, MAX); };
const cross = (parts) => parts.reduce((acc, opts) => uniq(acc.flatMap((a) => opts.map((o) => a + asText(o)))), ['']);

/** The parameter a binding is, as { fn, index, key, dflt }, or null. */
function paramOf(b) {
  if (!b || b.kind !== 'param') return null;
  const fn = b.scope.path; if (!isFn(fn)) return null;
  const ps = fn.get('params');
  for (let i = 0; i < ps.length; i += 1) {
    let q = ps[i]; let whole = null;
    if (q.isRestElement()) { if (q.get('argument').node === b.identifier) return { fn, index: i, rest: true }; continue; }
    if (q.isAssignmentPattern()) { whole = q.get('right'); q = q.get('left'); }
    if (q.node === b.identifier) return { fn, index: i, dflt: whole };
    if (q.isObjectPattern()) for (const pr of q.get('properties')) {
      if (pr.isRestElement()) continue;
      let v = pr.get('value'); let d = null;
      if (v.isAssignmentPattern()) { d = v.get('right'); v = v.get('left'); }
      if (v.node === b.identifier) return { fn, index: i, key: pr.node.key.name ?? pr.node.key.value, dflt: d };
    }
  }
  return null;
}

const LIST_FNS = new Set(['map', 'forEach', 'flatMap', 'filter', 'some', 'every', 'find']);
/** The items a list callback is called with, when the list is known. */
function listItems(fn, env, depth) {
  const c = fn.parentPath;
  if (!isCall(c) || fn.listKey !== 'arguments' || fn.key !== 0 || !isMember(c.get('callee')) || !LIST_FNS.has(propName(c.get('callee')))) return null;
  const lists = ev(c.get('callee').get('object'), env, depth + 1).filter(Array.isArray);
  return lists.length ? lists.flat() : null;
}

let steps = 0;
/** Every value an expression may have. env: Map(function node -> { call, env }). */
function ev(p, env = new Map(), depth = 0) {
  if (!p || !p.node) return [undefined];
  if (depth > 22 || (steps += 1) > 30000) return [unk(p)];
  const go = (q, e = env) => ev(q, e, depth + 1);
  if (p.isStringLiteral() || p.isNumericLiteral() || p.isBooleanLiteral()) return [p.node.value];
  if (p.isNullLiteral()) return [null];
  if (p.isIdentifier({ name: 'undefined' })) return [undefined];
  if (p.isTemplateLiteral()) {
    const parts = [];
    p.node.quasis.forEach((q, i) => { parts.push([q.value.cooked]); if (i < p.node.expressions.length) parts.push(go(p.get(`expressions.${i}`))); });
    return cross(parts);
  }
  if (p.isBinaryExpression({ operator: '+' })) {
    const a = go(p.get('left')); const b = go(p.get('right'));
    if ([...a, ...b].some((x) => typeof x === 'string')) return cross([a, b]);
    return [unk(p)];
  }
  if (p.isConditionalExpression()) return uniq([...go(p.get('consequent')), ...go(p.get('alternate'))]);
  if (p.isLogicalExpression()) {
    const l = go(p.get('left')).filter((v) => !(p.node.operator !== '&&' && (v === null || v === undefined)));
    return uniq([...(p.node.operator === '&&' ? [] : l), ...go(p.get('right'))]);
  }
  if (p.isUnaryExpression({ operator: '-' })) { const v = go(p.get('argument')); return v.every((x) => typeof x === 'number') ? v.map((x) => -x) : [unk(p)]; }
  if (p.isAwaitExpression()) return go(p.get('argument'));
  if (p.isArrayExpression()) {
    const items = p.get('elements').map((e) => (e.isSpreadElement() ? (go(e.get('argument')).find(Array.isArray) || [unk(e)]) : [go(e)[0]]));
    return [items.flat()];
  }
  if (p.isObjectExpression()) return [obj(p, env, depth)];
  if (p.isIdentifier()) {
    const b = p.scope.getBinding(p.node.name);
    if (!b) return [unk(p)];
    const pr = paramOf(b);
    if (pr) {
      if (b.constantViolations.length) return [unk(p)];
      const from = env.get(pr.fn.node);
      const items = !from && listItems(pr.fn, env, depth);
      if (items && pr.index === 0) return uniq(items.flatMap((v) => (pr.key ? (v && v.fields ? [v.fields[pr.key]] : [unk(p)]) : [v])));
      const calls = from ? [from] : (sites.get(pr.fn.node) || []).map((call) => ({ call, env: new Map() }));
      if (!calls.length) return pr.dflt ? uniq([...go(pr.dflt), unk(p)]) : [unk(p)];
      const out = [];
      for (const c of calls) {
        const a = c.call.get('arguments')[pr.index];
        if (pr.rest) { out.push(unk(p)); continue; }
        if (!a || !a.node) { out.push(...(pr.dflt ? go(pr.dflt) : [undefined])); continue; }
        if (!pr.key) { out.push(...ev(a, c.env, depth + 1)); continue; }
        const o = ev(a, c.env, depth + 1)[0];
        if (o && o.fields) { const v = o.fields[pr.key]; out.push(...(v === undefined ? (pr.dflt ? go(pr.dflt) : [undefined]) : [v])); } else out.push(unk(p));
      }
      return uniq(out);
    }
    const loop = b.path.isVariableDeclarator() ? b.path.parentPath.parentPath : null;
    if (loop && loop.isForOfStatement() && loop.get('left') === b.path.parentPath) { // for (const x of [..])
      const lists = go(loop.get('right')).filter(Array.isArray); const id = b.path.get('id');
      if (!lists.length || id.isArrayPattern()) return [unk(p)];
      const vals = lists.flat();
      if (id.isIdentifier()) return uniq(vals);
      const pr1 = id.get('properties').find((x) => !x.isRestElement() && x.node.value === b.identifier);
      return pr1 ? uniq(vals.map((v) => (v && v.fields ? v.fields[pr1.node.key.name ?? pr1.node.key.value] : unk(p)))) : [unk(p)];
    }
    if (b.path.isVariableDeclarator() && b.path.get('id').isIdentifier()) {
      const init = b.path.get('init'); const out = init.node ? go(init) : [];
      for (const v of b.constantViolations) if (v.isAssignmentExpression({ operator: '=' })) out.push(...go(v.get('right'))); else if (v.isAssignmentExpression({ operator: '+=' })) out.push(...cross([init.node ? go(init) : [''], go(v.get('right'))])); else out.push(unk(p));
      if (out.length === 1 && out[0] && out[0].fields) return [grown(b, out[0], env, depth)];
      if (out.length === 1 && Array.isArray(out[0])) return [pushed(b, out[0], env, depth)];
      return out.length ? uniq(out) : [unk(p)];
    }
    // const { value } = clean(req.body): the key of what the function returns
    if (b.path.isVariableDeclarator() && b.path.get('id').isObjectPattern() && b.path.get('init').node) {
      const pr0 = b.path.get('id').get('properties').find((x) => !x.isRestElement() && (x.get('value').isAssignmentPattern() ? x.node.value.left : x.node.value) === b.identifier);
      const init = b.path.get('init');
      if (pr0 && (isCall(init) || init.isAwaitExpression())) {
        const k = pr0.node.key.name ?? pr0.node.key.value;
        const vs = go(init).filter((v) => v && v.fields && k in v.fields && v.fields[k] !== undefined).map((v) => v.fields[k]);
        if (vs.length) return uniq(vs);
      }
    }
    const d = def(p); if (d && d !== p && !d.module && d.node) return isFn(d) ? [unk(p)] : go(d);
    return [unk(p)];
  }
  if (isMember(p)) {
    const n = propName(p); const d = def(p);
    if (d && d !== p && !d.module && !isFn(d)) return go(d);
    if (n) { const o = go(p.get('object')).filter((v) => v && v.fields && n in v.fields); if (o.length) return uniq(o.map((v) => v.fields[n])); }
    if (!n) { const o = def(p.get('object')); if (o?.isObjectExpression?.()) return uniq(o.get('properties').flatMap((x) => (x.isObjectProperty() ? go(x.get('value')) : [unk(x)]))); }
    return [unk(p)];
  }
  if (isCall(p)) {
    const c = p.get('callee');
    if (isMember(c)) {
      const n = propName(c);
      if (n === 'join') { const arrs = go(c.get('object')).filter(Array.isArray); const sep = p.get('arguments')[0] ? go(p.get('arguments')[0])[0] : ','; if (arrs.length) return uniq(arrs.map((a) => a.map(asText).join(sep))); }
      if (['trim', 'toLowerCase', 'toUpperCase'].includes(n)) { const s = go(c.get('object')); if (s.every((x) => typeof x === 'string' && !x.includes('⟦'))) return s.map((x) => x[n]()); }
      if (n === 'replace' && p.get('arguments').every((a) => a.isLiteral())) { const s = go(c.get('object')); if (s.every((x) => typeof x === 'string')) { const [a, b] = p.node.arguments; const from = a.type === 'RegExpLiteral' ? new RegExp(a.pattern, a.flags) : a.value; return uniq(s.map((x) => x.replace(from, b.value))); } }
      if (n === 'filter' && p.get('arguments')[0]) { const arrs = go(c.get('object')).filter(Array.isArray); if (arrs.length) return arrs; }
      if ((n === 'slice' || n === 'concat') && !p.get('arguments').some((a) => a.isStringLiteral())) { const arrs = go(c.get('object')).filter(Array.isArray); if (arrs.length) return arrs; }
      if (n === 'flat') { const arrs = go(c.get('object')).filter(Array.isArray); if (arrs.length) return arrs.map((a) => a.flat()); }
      if (n === 'map' || n === 'flatMap') { // rows.map((r) => ({...})) is a list of what the function returns
        const f = def(p.get('arguments')[0]);
        const arrs = go(c.get('object')).filter(Array.isArray);
        if (isFn(f)) { const r = returns(f).flatMap((x) => go(x)); const o = r.find((x) => x && x.fields); if (o) return [[o]]; if (arrs.length && r.length && r.every((x) => typeof x === 'string')) return [n === 'flatMap' ? r.flat() : r]; const l = r.filter(Array.isArray); if (n === 'flatMap' && l.length) return [l.flat()]; }
      }
      if (text(c) === 'Object.freeze') return go(p.get('arguments')[0]);
    }
    if (c.isIdentifier({ name: 'String' }) && p.get('arguments')[0]) return go(p.get('arguments')[0]);
    const f = def(c);
    if (isFn(f)) { const e = new Map(env); e.set(f.node, { call: p, env }); const r = returns(f).flatMap((x) => ev(x, e, depth + 1)); if (r.length) return uniq(r); }
    return [unk(p)];
  }
  if (p.isAssignmentExpression()) return go(p.get('right'));
  return [unk(p)];
}
/** What a function can return (its own returns, not those of functions inside it). */
function returns(f) {
  const b = f.get('body'); if (!b.isBlockStatement()) return [b];
  const out = []; b.traverse({ Function(q) { q.skip(); }, ReturnStatement(q) { if (q.node.argument) out.push(q.get('argument')); } });
  return out;
}
/** An object as { fields, open }: open when some keys could not be read. */
function obj(p, env, depth) {
  const keys = {}; let open = false;
  for (const pr of p.get('properties')) {
    if (pr.isSpreadElement()) {
      const a = pr.get('argument');
      const vs = ev(a.isLogicalExpression({ operator: '&&' }) ? a.get('right') : a, env, depth + 1);
      const os = vs.filter((v) => v && v.fields); if (!os.length) open = open || text(a).slice(0, 60);
      for (const v of os) { Object.assign(keys, v.fields); if (v.open) open = v.open; }
      continue;
    }
    if (pr.isObjectMethod()) continue;
    let ks = [pr.node.key.name ?? pr.node.key.value];
    if (pr.node.computed) ks = ev(pr.get('key'), env, depth + 1);
    for (const k of ks) { if (isUnk(k)) { open = open || `[${k.u}]`; continue; } const v = ev(pr.get('value'), env, depth + 1); keys[k] = v.length === 1 ? v[0] : (v.find((x) => !isUnk(x) && x != null) ?? v[0]); if (keys[k] === undefined) keys[k] = unk(pr.get('value')); }
  }
  return { fields: keys, open };
}
/** Adds `x.a = ..`, `x[k] = ..` and Object.assign(x, ..) made after the object was created. */
function grown(b, o, env, depth) {
  const keys = { ...o.fields }; let { open } = o;
  for (const r of b.referencePaths) {
    const m = r.parentPath;
    if (isMember(m) && r.key === 'object' && m.parentPath.isAssignmentExpression() && m.key === 'left') {
      const n = propName(m); const ks = n ? [n] : ev(m.get('property'), env, depth + 1);
      for (const k of ks) if (isUnk(k) || k === undefined) open = open || `[${text(m.get('property'))}]`; else if (!(k in keys)) { const v = ev(m.parentPath.get('right'), env, depth + 2); keys[k] = v.find((x) => !isUnk(x) && x != null) ?? v[0] ?? unk(m.parentPath.get('right')); }
    } else if (isCall(m) && text(m.get('callee')) === 'Object.assign' && m.get('arguments')[0] === r) {
      for (const a of m.get('arguments').slice(1)) { const v = ev(a, env, depth + 1)[0]; if (v && v.fields) Object.assign(keys, v.fields); else open = open || text(a).slice(0, 60); }
    }
  }
  return { fields: keys, open };
}
/** Adds x.push(..) made after the list was created. */
function pushed(b, list, env, depth) {
  const out = [...list];
  for (const r of b.referencePaths) {
    const m = r.parentPath;
    if (isMember(m) && r.key === 'object' && propName(m) === 'push' && isCall(m.parentPath)) for (const a of m.parentPath.get('arguments')) if (!a.isSpreadElement()) out.push(ev(a, env, depth + 1)[0]);
  }
  return uniq(out);
}

// Following a query --------------------------------------------------------------------------
const END = new Set(['then', 'catch', 'finally']);
/** The if/else/loop branches between a node and an outer node: the conditions it depends on. */
function branches(p, stop) {
  const out = [];
  for (let q = p; q && q.parentPath && q.node !== stop.node; q = q.parentPath) {
    const h = q.parentPath;
    if ((h.isIfStatement() || h.isConditionalExpression()) && q.key !== 'test') out.push(`${h.node.start}:${q.key}`);
    else if (h.isSwitchCase()) out.push(`${h.parentPath.node.start}:case${h.key}`);
    else if (h.isLogicalExpression() && q.key === 'right') out.push(`${h.node.start}:right`);
    else if ((h.isForOfStatement() || h.isForStatement() || h.isWhileStatement()) && q.key === 'body') out.push(`${h.node.start}:loop`);
    if (isFn(h) && h.node === stop.node) break;
  }
  return out;
}
/**
 * Climbs from an expression holding a query to where it is sent. Returns [{ ops, sent, notes }].
 * ops: [{ m, args: [path], env, when: [branch] }]
 */
function follow(p, ops, env, seen = new Set(), depth = 0) {
  if (depth > 40) return [{ ops, end: 'too deep', at: p }];
  const h = p.parentPath;
  if (isMember(h) && p.key === 'object') {
    const n = propName(h);
    if (isCall(h.parentPath) && h.key === 'callee') {
      if (END.has(n)) return [{ ops, sent: true, at: p }];
      return follow(h.parentPath, [...ops, { m: n, args: h.parentPath.get('arguments'), env }], env, seen, depth + 1);
    }
    return [{ ops, end: `property .${n}`, at: p }];
  }
  if (h.isAwaitExpression() || h.isYieldExpression()) return [{ ops, sent: true, at: p }];
  if (h.isParenthesizedExpression?.() || h.isConditionalExpression() || h.isLogicalExpression()) return follow(h, ops, env, seen, depth + 1);
  if (h.isVariableDeclarator() && p.key === 'init' && h.get('id').isIdentifier()) return variable(h.scope.getBinding(h.node.id.name), p, ops, env, seen, depth);
  if (h.isAssignmentExpression({ operator: '=' }) && p.key === 'right' && h.get('left').isIdentifier()) return variable(h.scope.getBinding(h.node.left.name), p, ops, env, seen, depth);
  if ((h.isArrowFunctionExpression() && p.key === 'body') || h.isReturnStatement()) return fromFunction(h.isReturnStatement() ? h.getFunctionParent() : h, ops, env, seen, depth, p);
  if (isCall(h) && p.listKey === 'arguments') {
    const f = def(h.get('callee'));
    if (isFn(f)) {
      const prm = f.get('params')[p.key]; const id = prm && (prm.isAssignmentPattern() ? prm.get('left') : prm);
      if (id && id.isIdentifier()) { const e = new Map(env); e.set(f.node, { call: h, env }); return variable(f.scope.getBinding(id.node.name), id, ops, e, seen, depth); }
    }
    return [{ ops, sent: true, at: p, note: `passed to ${text(h.get('callee')).slice(0, 40)}` }];
  }
  if (h.isArrayExpression() || h.isObjectProperty() || h.isExpressionStatement() || h.isSpreadElement() || h.isUnaryExpression({ operator: 'void' })) return [{ ops, sent: true, at: p, note: h.isExpressionStatement() ? 'not awaited' : 'in a list' }];
  return [{ ops, end: `used in ${h.type}`, at: p }];
}
/** A query leaves a function: go on from each place the function is called. */
function fromFunction(f, ops, env, seen, depth, p) {
  const known = env.get(f.node);
  if (known) return follow(known.call, ops, known.env, seen, depth + 1);
  const list = [];
  const h = f.parentPath;
  // The function is itself an argument: fetchAll(() => query)
  if (isCall(h) && f.listKey === 'arguments') {
    const g = def(h.get('callee'));
    if (isFn(g)) {
      const prm = g.get('params')[f.key]; const id = prm && (prm.isAssignmentPattern() ? prm.get('left') : prm);
      if (id && id.isIdentifier()) {
        const e = new Map(env); e.set(g.node, { call: h, env });
        for (const r of g.scope.getBinding(id.node.name).referencePaths) if (isCall(r.parentPath) && r.key === 'callee') { const e2 = new Map(e); e2.set(f.node, { call: r.parentPath, env: e }); list.push(...follow(r.parentPath, ops.map((o) => ({ ...o, env: merge(o.env, e2) })), e, seen, depth + 1)); }
        if (list.length) return list;
      }
    }
    return [{ ops, sent: true, at: p, note: `inside ${text(h.get('callee')).slice(0, 40)}` }];
  }
  for (const call of sites.get(f.node) || []) {
    const key = `${f.node.start}:${call.node.start}:${mod(call).rel}`; if (seen.has(key)) continue;
    const e = new Map([[f.node, { call, env: new Map() }]]);
    list.push(...follow(call, ops.map((o) => ({ ...o, env: merge(o.env, e) })), new Map(), new Set([...seen, key]), depth + 1));
  }
  return list.length ? list : [{ ops, sent: true, at: p, note: 'returned; no caller found' }];
}
const merge = (a, b) => new Map([...a, ...b]);
/** A query held in a variable: collects `q = q.x()` in order, then where it is sent. */
function variable(b, from, ops, env, seen, depth) {
  if (!b) return [{ ops, end: 'no binding', at: from }];
  const holder = from.getStatementParent() || from;
  const base = branches(holder, b.scope.path);
  let cur = ops; const out = [];
  const pos = from.node.start;
  const sameFn = (q) => q.getFunctionParent()?.node === from.getFunctionParent()?.node || from.listKey === 'params';
  const all = [...b.referencePaths, ...b.constantViolations.filter((v) => v.isAssignmentExpression())].filter((r) => r.node.start > pos || from.listKey === 'params').sort((x, y) => x.node.start - y.node.start);
  let dead = false;
  const inside = [];
  for (const r of all) {
    if (dead) break;
    const when = branches(r, b.scope.path).filter((w) => !base.includes(w));
    // Skip what sits in the other arm of an if this assignment is in.
    const clash = branches(r, b.scope.path).some((w) => base.some((x) => x.split(':')[0] === w.split(':')[0] && x !== w));
    if (clash) continue;
    if (r.isAssignmentExpression()) {
      const usesSelf = b.referencePaths.some((x) => x.node.start >= r.node.right.start && x.node.end <= r.node.right.end);
      if (!usesSelf && !when.length) dead = true; // a new query takes over
      continue;
    }
    if (inside.some((s) => r.node.start >= s[0] && r.node.end <= s[1])) continue;
    // Climb the methods on this reference.
    let q = r; const more = [];
    while (isMember(q.parentPath) && q.key === 'object' && isCall(q.parentPath.parentPath) && q.parentPath.key === 'callee' && !END.has(propName(q.parentPath))) { more.push({ m: propName(q.parentPath), args: q.parentPath.parentPath.get('arguments'), env, when }); q = q.parentPath.parentPath; }
    const dest = q.parentPath;
    let up = q; while (up.parentPath.isConditionalExpression() || up.parentPath.isLogicalExpression()) up = up.parentPath;
    const assigned = up.parentPath.isAssignmentExpression({ operator: '=' }) && up.key === 'right' && up.parentPath.get('left').isIdentifier({ name: b.identifier.name });
    if (q !== up && !assigned && q.key === 'test') continue;
    if (assigned) { cur = [...cur, ...more]; continue; }
    if (more.length && dest.isExpressionStatement()) { cur = [...cur, ...more]; continue; } // q.eq(..) alone still changes q
    if (!more.length && (dest.isIfStatement() || dest.isUnaryExpression())) continue;
    // q = helper(q, ...): the helper's changes, then q goes on
    if (!more.length && isCall(dest) && r.listKey === 'arguments') {
      let w = dest; while (w.parentPath.isConditionalExpression() || w.parentPath.isAwaitExpression()) w = w.parentPath;
      const back = w.parentPath.isAssignmentExpression() && w.parentPath.get('left').isIdentifier({ name: b.identifier.name });
      if (back) { const res = helperOps(def(dest.get('callee')), dest, r.key, env, when); if (res) { cur = [...cur, ...res]; continue; } out.push({ ops: cur, end: `helper ${text(dest.get('callee'))}`, at: r }); continue; }
    }
    void sameFn;
    const res = follow(q, [...cur, ...more], env, seen, depth + 1);
    out.push(...res);
    inside.push([r.node.start, q.node.end]);
  }
  return out.length ? out : [{ ops: cur, end: 'variable never sent', at: from }];
}
/** The methods a helper adds to the query it is given and returns. */
function helperOps(f, call, index, env, when) {
  if (!isFn(f)) return null;
  const prm = f.get('params')[index]; if (!prm || !prm.isIdentifier()) return null;
  const b = f.scope.getBinding(prm.node.name); const e = new Map(env); e.set(f.node, { call, env });
  const out = [];
  for (const r of [...b.referencePaths].sort((x, y) => x.node.start - y.node.start)) {
    let q = r; const w = [...when, ...branches(r, f)];
    while (isMember(q.parentPath) && q.key === 'object' && isCall(q.parentPath.parentPath)) { out.push({ m: propName(q.parentPath), args: q.parentPath.parentPath.get('arguments'), env: e, when: w }); q = q.parentPath.parentPath; }
  }
  return out;
}

// The calls ----------------------------------------------------------------------------------
const VERBS = new Set(['select', 'insert', 'update', 'upsert', 'delete']);
const NOT_DB = /^(Array|Buffer|Uint8Array|Set|Object|String|Readable|stream\.Readable|Int8Array|Float32Array)$/;
const calls = []; const excluded = {}; const noVerb = [];

function plain(v) { // a value as JSON: ⟦..⟧ for what is only known at run time
  if (v === undefined) return { undef: true };
  if (isUnk(v)) return { u: v.u };
  if (Array.isArray(v)) return v.map(plain);
  if (v && v.fields) return { fields: Object.fromEntries(Object.entries(v.fields).map(([k, x]) => [k, plain(x)])), open: v.open || undefined };
  return v;
}
for (const m of mods.values()) for (const c of m.calls) {
  const cal = c.get('callee'); if (!isMember(cal)) continue;
  const kind = propName(cal); if (kind !== 'from' && kind !== 'rpc') continue;
  const recv = text(cal.get('object'));
  if (NOT_DB.test(recv)) { excluded[recv] = (excluded[recv] || 0) + 1; continue; }
  if (kind === 'from' && /storage|^st\(\)$/.test(recv)) { excluded['file storage'] = (excluded['file storage'] || 0) + 1; continue; }
  steps = 0;
  const paths = follow(c, [{ m: kind, args: c.get('arguments'), env: new Map() }], new Map());
  const variants = []; const seenV = new Set();
  // A name set by the enclosing function's arguments is read once per caller, so a table and its
  // columns stay together.
  const fnUp = c.getFunctionParent();
  for (const r of paths) {
    if (!r.ops.some((o) => VERBS.has(o.m)) && kind === 'from') { noVerb.push(`${at(c)} ${r.end || ''}`); }
    const needs = fnUp && isFn(fnUp) && (sites.get(fnUp.node) || []).length > 1 && r.ops.slice(0, 1).some((o) => o.args.some((a) => a.isIdentifier() && paramOf(a.scope.getBinding(a.node.name))?.fn.node === fnUp.node));
    const envs = needs && !r.ops[0].env.has(fnUp.node) ? sites.get(fnUp.node).map((call) => new Map([[fnUp.node, { call, env: new Map() }]])) : [new Map()];
    for (const e of envs) {
      steps = 0;
      const ops = r.ops.map((o) => ({ m: o.m, args: o.args.map((a) => uniq((steps = 0, ev)(a, merge(o.env, e))).map(plain)), when: o.when && o.when.length ? o.when : undefined }));
      const v = { ops, sent: !!r.sent, end: r.end, note: r.note, sentAt: r.at ? at(r.at) : undefined };
      const k = JSON.stringify(v.ops) + v.end; if (seenV.has(k)) continue; seenV.add(k); variants.push(v);
    }
  }
  calls.push({ at: at(c), kind, client: recv, fn: fnUp?.node.id?.name || (fnUp?.parentPath.isVariableDeclarator() ? fnUp.parentPath.node.id.name : null), variants });
}
calls.sort((a, b) => (a.at < b.at ? -1 : 1));
fs.writeFileSync(OUT, JSON.stringify({ files: files.length, parseFailed, excluded, calls }, null, 1));

const flags = { noEnd: [], openArg: [] };
for (const c of calls) for (const v of c.variants) {
  if (v.end) flags.noEnd.push(`${c.at} ${v.end}`);
}
console.log({ files: files.length, parseFailed, excluded, calls: calls.length, from: calls.filter((c) => c.kind === 'from').length, rpc: calls.filter((c) => c.kind === 'rpc').length, variants: calls.reduce((n, c) => n + c.variants.length, 0), noVerb: noVerb.length, notFollowed: flags.noEnd.length });
if (process.argv.includes('--why')) { console.log(noVerb.join('\n')); console.log(flags.noEnd.join('\n')); }
