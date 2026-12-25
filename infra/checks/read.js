/**
 * Reads the finished templates of one environment as one whole (story 9.1): what a Ref, a Fn::GetAtt or
 * an import from another stack points at is found, so a rule can ask "who may reach the database".
 * It needs no package and works on any CloudFormation template.
 */
/** koott-staging-data → data, koott-account → account. */
const partOf = (stack) => stack.replace(/^koott-(?:staging-|production-)?/, '');

function readAll(templates) {
  const resources = [];
  const exported = new Map();
  for (const [stack, t] of Object.entries(templates)) {
    for (const [id, r] of Object.entries(t.Resources || {})) resources.push({ stack, part: partOf(stack), id, type: r.Type, props: r.Properties || {}, whole: r, at: `${stack}/${id}` });
    for (const o of Object.values(t.Outputs || {})) if (o.Export?.Name) exported.set(JSON.stringify(o.Export.Name), { stack, value: o.Value });
  }
  const find = (stack, id) => resources.find((r) => r.stack === stack && r.id === id);

  /** The resource a value points at, or null for a plain value. `from`: the resource the value stands in. */
  function target(value, from) {
    if (!value || typeof value !== 'object') return null;
    const stack = from.stack || from;
    if (value.Ref) return find(stack, value.Ref) || null;
    if (value['Fn::GetAtt']) return find(stack, [].concat(value['Fn::GetAtt'])[0].split('.')[0]) || null;
    const name = value['Fn::ImportValue'];
    if (name !== undefined) {
      const e = exported.get(JSON.stringify(name));
      if (!e) throw new Error(`An import names nothing that is exported: ${JSON.stringify(name)}`);
      return target(e.value, e.stack);
    }
    return null;
  }
  /** Every resource anywhere inside a value: in Fn::Join and Fn::Sub too. */
  function targets(value, from, found = new Set()) {
    if (Array.isArray(value)) value.forEach((v) => targets(v, from, found));
    else if (value && typeof value === 'object') {
      const t = target(value, from);
      if (t) found.add(t);
      else {
        if (value['Fn::Sub']) for (const [, id] of String([].concat(value['Fn::Sub'])[0]).matchAll(/\$\{([A-Za-z0-9]+)/g)) { const r = find(from.stack || from, id); if (r) found.add(r); }
        Object.values(value).forEach((v) => targets(v, from, found));
      }
    }
    return found;
  }
  const PSEUDO = { 'AWS::AccountId': '<account>', 'AWS::Partition': '<partition>', 'AWS::URLSuffix': '<suffix>', 'AWS::Region': '<region>' };
  /** A value in words: other parts as <stack/Part>, what a person gives as <given Name>, joined texts as one. */
  function say(value, from) {
    if (Array.isArray(value)) return value.map((v) => say(v, from));
    if (!value || typeof value !== 'object') return value;
    const t = target(value, from);
    if (t) return `<${t.part}/${t.id}>`;
    if (value.Ref) return PSEUDO[value.Ref] || `<given ${value.Ref}>`;
    if (value['Fn::Join']) return say(value['Fn::Join'][1], from).map((v) => (typeof v === 'string' ? v : JSON.stringify(v))).join(value['Fn::Join'][0]);
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, say(v, from)]));
  }
  return { resources, partOf, say, of: (type) => resources.filter((r) => r.type === type), target, targets: (v, from) => [...targets(v, from)] };
}

module.exports = { readAll };
