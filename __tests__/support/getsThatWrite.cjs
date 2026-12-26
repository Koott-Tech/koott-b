/**
 * Which GETs of koott-b can reach a line that writes to the database (story 2.3)? The bookings door lets
 * GETs through, so each of these has to be looked at by a person. Read from the source, not run:
 * from the handlers in routes/ and server.js, through every function they name, over files.
 *
 *   getsThatWrite()   Map 'routes/x.js /path' → ['utils/y.js update clients', …]; its `gets` is how many
 *                     GETs were read (what stands before a router's routes has a line of its own), `lost` the handlers that could not be found
 *
 * It follows names: `f(…)`, `f` handed on, `x.f(…)` of a required file, `require('./x').f`, `this.f(…)`.
 * It does not see a name put together while running, nor what a stored procedure does: each rpc counts.
 */
const fs = require('fs');
const path = require('path');
const { parse } = require('@babel/parser');
const traverse = require('@babel/traverse').default;

const ROOT = path.join(__dirname, '..', '..');
const WRITES = new Set(['insert', 'update', 'upsert', 'delete', 'rpc']);
const files = new Map();
const nameOf = (n) => (!n ? null : n.type === 'Identifier' ? n.name : n.type === 'StringLiteral' ? n.value : null);

/** The file a require names, when it is koott-b's own. */
function required(node, from) {
  if (node?.type !== 'CallExpression' || node.callee.name !== 'require' || !/^\./.test(node.arguments[0]?.value || '')) return null;
  const at = path.resolve(path.dirname(from), node.arguments[0].value);
  return [at, `${at}.js`, path.join(at, 'index.js')].find((f) => f.endsWith('.js') && fs.existsSync(f)) || null;
}

function read(file) {
  if (files.has(file)) return files.get(file);
  const f = { program: null, methods: new Map(), out: new Map(), whole: [] };
  files.set(file, f);
  const put = (map, name, p) => { if (name) map.set(name, [...(map.get(name) || []), p]); };
  traverse(parse(fs.readFileSync(file, 'utf8'), { sourceType: 'script', allowReturnOutsideFunction: true }), {
    Program(p) { f.program = p; },
    'ObjectMethod|ClassMethod': (p) => put(f.methods, nameOf(p.node.key), p),
    ObjectProperty(p) { if (p.get('value').isFunction()) put(f.methods, nameOf(p.node.key), p.get('value')); },
    AssignmentExpression(p) {
      const { left } = p.node;
      if (left.type !== 'MemberExpression') return;
      if (nameOf(left.property) === 'exports' && left.object.name === 'module') f.whole.push(p.get('right'));
      else if (left.object.name === 'exports' || (nameOf(left.object.property) === 'exports' && left.object.object.name === 'module')) put(f.out, nameOf(left.property), p.get('right'));
    },
  });
  return f;
}

/** What `name` of the value at `p` is: the places in the source where it stands. */
function member(file, p, name, seen) {
  if (!p?.node || seen.has(p.node)) return [];
  seen.add(p.node);
  const other = required(p.node, file);
  if (other) return exported(other, name, seen);
  if (p.isObjectExpression()) {
    return p.get('properties').flatMap((x) => {
      if (x.isSpreadElement()) return member(file, x.get('argument'), name, seen);
      return nameOf(x.node.key) === name ? [[file, x.isObjectProperty() ? x.get('value') : x]] : [];
    });
  }
  if (p.isIdentifier()) {
    const made = p.scope.getBinding(p.node.name)?.path;
    if (made?.isVariableDeclarator() && made.get('id').isIdentifier()) return member(file, made.get('init'), name, seen);
    if (made?.isVariableDeclarator()) return []; // taken out of something: known by its own name
    if (made?.isClassDeclaration()) return (read(file).methods.get(name) || []).map((x) => [file, x]);
    return [];
  }
  if (p.isMemberExpression()) return member(file, p.get('object'), nameOf(p.node.property), seen).flatMap(([at, x]) => member(at, x, name, seen));
  // Made by a class or by a function: whatever has that name in the file.
  if (p.isNewExpression() || p.isCallExpression()) return (read(file).methods.get(name) || []).map((x) => [file, x]);
  return [];
}
function exported(file, name, seen = new Set()) {
  const f = read(file);
  return [...(f.out.get(name) || []).map((p) => [file, p]), ...f.whole.flatMap((p) => member(file, p, name, seen))];
}

/** Where one name leads: a function of this file, or one taken out of another. */
function named(file, p) {
  const made = p.scope.getBinding(p.node.name)?.path;
  if (!made) return [];
  if (made.isFunctionDeclaration()) return [[file, made]];
  if (!made.isVariableDeclarator() || !made.node.init) return [];
  const init = made.get('init');
  if (made.get('id').isObjectPattern()) {
    const taken = made.node.id.properties.find((x) => (x.value?.left || x.value)?.name === p.node.name);
    return taken ? member(file, init, nameOf(taken.key), new Set()) : [];
  }
  const other = required(init.node, file);
  if (other) return read(other).whole.map((x) => [other, x]).filter(([, x]) => x.isFunction() || x.isIdentifier() || x.isCallExpression());
  return [[file, init]];
}

function reach(start) {
  const writes = new Set();
  const seen = new Set();
  const todo = [...start];
  const look = (file, p) => {
    if (p.isIdentifier()) { if (p.isReferencedIdentifier()) todo.push(...named(file, p)); return; }
    if (p.isMemberExpression() || p.isOptionalMemberExpression()) {
      const name = nameOf(p.node.property);
      if (p.get('object').isThisExpression()) todo.push(...(read(file).methods.get(name) || []).map((x) => [file, x]));
      else todo.push(...member(file, p.get('object'), name, new Set()));
    }
    if (!p.isCallExpression() && !p.isOptionalCallExpression()) return;
    const what = nameOf(p.node.callee.property);
    if (!WRITES.has(what)) return;
    // Of a query: `….from('table').insert(…)`. A Map or a Set also has delete().
    let base = p.node.callee.object;
    while (base && (base.callee || base.object) && nameOf(base.callee?.property) !== 'from') base = base.callee || base.object;
    if (what !== 'rpc' && nameOf(base?.callee?.property) !== 'from') return;
    const on = what === 'rpc' ? p.node.arguments[0] : base.arguments[0];
    writes.add(`${path.relative(ROOT, file)} ${what} ${nameOf(on) || 'by a name made up there'}`);
  };
  while (todo.length) {
    const [file, p] = todo.shift();
    if (seen.has(p.node)) continue;
    seen.add(p.node);
    look(file, p);
    p.traverse({ enter: (x) => look(file, x) });
  }
  return [...writes].sort();
}

function getsThatWrite() {
  const out = new Map();
  let gets = 0;
  const lost = [];
  ['server.js', ...fs.readdirSync(path.join(ROOT, 'routes')).filter((x) => x.endsWith('.js')).map((x) => `routes/${x}`)].forEach((rel) => {
    const file = path.join(ROOT, rel);
    read(file).program.traverse({ CallExpression(p) {
      const { callee, arguments: given } = p.node;
      const own = nameOf(callee.property);
      if (!['get', 'all', 'use'].includes(own) || (own !== 'use' && given.length < 2)) return;
      const on = callee.object.type === 'Identifier' ? p.scope.getBinding(callee.object.name)?.path.node.init : null;
      if (!on?.callee || !/^(express|Router)$/.test(on.callee.name || nameOf(on.callee.property))) return;
      if (own !== 'use') gets += 1;
      const where = own === 'use' ? `${rel} before its routes` : `${rel} ${given[0].value ?? given[0].extra?.raw ?? p.get('arguments.0').toString()}`;
      const last = p.get('arguments').at(-1);
      if (last.isIdentifier() && !named(file, last).length) lost.push(where);
      if (last.isMemberExpression() && !member(file, last.get('object'), nameOf(last.node.property), new Set()).length) lost.push(where);
      const writes = reach(p.get('arguments').slice(own === 'use' ? 0 : 1).map((x) => [file, x]));
      if (writes.length) out.set(where, [...new Set([...(out.get(where) || []), ...writes])]);
    } });
  });
  return Object.assign(out, { gets, lost });
}

module.exports = { getsThatWrite };
