/**
 * A structure (structure.js) as single facts, so two of them can be compared one by one (story 2.4).
 *
 *   factsOf(structure)     Map: key → value
 *   lineOf(key, a, b)      a difference in words: 'type sessions.scheduled_time: text -> time …'
 *
 * Keys:  sort order | table t | column t.c | type t.c | required t.c | default t.c | primary key t
 *        unique t (columns) where … | check t expression | link t (columns) | index t …
 *        policy … | trigger … | function …
 * A rule or index counts by what it does, not by its name: two unique rules on the same columns
 * are one. Only a link's value has its name, because the API's requests name links.
 */
const { readColumn } = require('./structure');

const NONE = 'none';

function factsOf(structure) {
  const facts = new Map();
  const { provider, locale, encoding } = structure.sort_order;
  facts.set('sort order', `${provider} ${locale} ${encoding}`);
  const defaults = new Map(structure.defaults.map((d) => [`${d.table}.${d.column}`, d.default]));
  for (const t of structure.tables) {
    facts.set(`table ${t.name}`, `row security ${t.rls ? 'on' : 'off'}`);
    for (const text of t.columns) {
      const c = readColumn(text);
      const at = `${t.name}.${c.name}`;
      facts.set(`column ${at}`, 'yes');
      facts.set(`type ${at}`, text.slice(c.name.length + 1).replace(' not null', ''));
      facts.set(`required ${at}`, c.required ? 'yes' : 'no');
      facts.set(`default ${at}`, defaults.get(at) ?? NONE);
    }
  }
  for (const line of structure.constraints) {
    const [, table, name, rest] = /^(\S+): (\S+) (.+)$/.exec(line);
    const definition = rest.replace(/ NOT VALID$/, '');
    if (definition.startsWith('CHECK')) facts.set(`check ${table} ${definition.slice(6)}`, 'yes');
    if (definition.startsWith('PRIMARY KEY')) facts.set(`primary key ${table}`, definition.slice(12));
    const link = /^FOREIGN KEY (\([^)]+\)) (.+)$/.exec(definition);
    if (link) facts.set(`link ${table} ${link[1]}`, `${name} ${link[2]}`);
  }
  for (const line of structure.indexes) {
    const [, unique, name, table, how] = /^CREATE (UNIQUE )?INDEX (\S+) ON public\.(\S+) USING (.+)$/.exec(line);
    if (unique) facts.set(`unique ${table} ${how.replace(/^btree /, '')}`, 'yes');
    else facts.set(`index ${table} ${how}`, 'yes');
  }
  structure.policies.forEach((p) => facts.set(`policy ${p}`, 'yes'));
  structure.triggers.forEach((t) => facts.set(`trigger ${t}`, 'yes'));
  structure.functions.forEach((f) => facts.set(`function ${f}`, 'yes'));
  return facts;
}

const lineOf = (key, a, b) => `${key}: ${a ?? NONE} -> ${b ?? NONE}`;

/** The table a fact is about, or null; and the columns of `known` its text names. */
const tableOf = (key) => (/^(?:table|primary key|unique|check|link|index) (\S+)/.exec(key) || /^(?:column|type|required|default) ([^.]+)\./.exec(key) || [])[1] || null;
const namesColumn = (key, column) => new RegExp(`(^|[^a-z0-9_])${column}([^a-z0-9_]|$)`).test(key.replace(/^\w+( key)? \S+/, ''));

module.exports = { factsOf, lineOf, tableOf, namesColumn, NONE };
