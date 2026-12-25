/**
 * Is the structure of both sides the one story 2.4 answered for? (story 2.2, criteria 1 and 4)
 *
 *   check({ old, fresh, tables })   { reasons, columns: { table: [column] }, types: { old, fresh } }
 *
 * `reasons` are in words; [] when nothing is unknown. The list itself is not here: the tables and
 * columns are production.json's, the tables that stay behind and the columns that change their type
 * are answers.js's, and what only the new side has is newColumns.js's.
 *
 * `columns` are those both sides have. One that nobody answered for is compared as well when both have
 * it, but the answer is then "could not compare": nobody has said whether it counts.
 */
const { TABLES, PRODUCTION_TABLES, PRODUCTION_COLUMNS } = require('./sides');
const { GROUPS } = require('../production-upgrade/answers');
const { NEW_COLUMNS } = require('../production-upgrade/newColumns');
const { loadProduction, readColumn } = require('../production-upgrade/structure');

const THERE = new Map(loadProduction().tables.flatMap((t) => t.columns.map((c) => { const { name, type } = readColumn(c); return [`${t.name}.${name}`, type]; })));
/** The new side's type: production's, unless 2.4's answer says the new one is taken. */
const HERE = new Map(THERE);
for (const g of GROUPS.filter((x) => x.here === 'new')) {
  for (const line of g.differences) {
    const m = /^type (\w+\.\w+): .+ -> (.+)$/.exec(line);
    if (m && THERE.has(m[1])) HERE.set(m[1], m[2]);
  }
}

const SQL = `select c.relname::text as t, a.attname::text as c, format_type(a.atttypid, a.atttypmod) as type
  from pg_class c join pg_attribute a on a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped
  where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p') and c.relname <> 'schema_migrations' order by c.relname, a.attnum`;
/** Map: table → Map: column → type. */
async function structureOf(client) {
  const out = new Map();
  for (const { t, c, type } of (await client.query(SQL)).rows) out.set(t, (out.get(t) || new Map()).set(c, type));
  return out;
}

function check({ old, fresh, tables = TABLES }) {
  const reasons = [];
  const columns = {};
  const list = (names) => names.join(', ');
  if (tables === TABLES) {
    const unknown = [...old.keys()].filter((t) => !PRODUCTION_TABLES.includes(t));
    if (unknown.length) reasons.push(`the old side has ${unknown.length} table(s) nobody has answered for: ${list(unknown)}`);
  }
  for (const t of tables) {
    const [here, there] = [old.get(t), fresh.get(t)];
    if (!here || !there) { reasons.push(`the ${here ? 'new' : 'old'} side has no table ${t}`); continue; }
    const at = (cs) => list(cs.map((c) => `${t}.${c}`));
    const ofProduction = PRODUCTION_COLUMNS[t];
    for (const [side, has] of [['old', here], ['new', there]]) {
      const gone = ofProduction.filter((c) => !has.has(c));
      if (gone.length) reasons.push(`the ${side} side has no column ${at(gone)}`);
    }
    const added = [...here.keys()].filter((c) => !ofProduction.includes(c));
    if (added.length) reasons.push(`the old side has a column nobody has answered for: ${at(added)}`);
    const own = [...there.keys()].filter((c) => !ofProduction.includes(c) && !here.has(c) && !NEW_COLUMNS[`${t}.${c}`]);
    if (own.length) reasons.push(`the new side has a column nobody has answered for: ${at(own)}`);
    for (const c of ofProduction.filter((x) => here.has(x) && there.has(x))) {
      for (const [side, has, wanted] of [['old', here, THERE], ['new', there, HERE]]) {
        const should = wanted.get(`${t}.${c}`);
        if (has.get(c) !== should) reasons.push(`${t}.${c} is ${has.get(c)} on the ${side} side, and should be ${should}`);
      }
    }
    columns[t] = [...here.keys()].filter((c) => there.has(c)).sort();
  }
  return { reasons, columns, types: { old, fresh } };
}

/** Every table and column marked for copying that these results leave out, in words; [] when none. */
const leftOut = (results) => {
  const seen = new Map(results.map((r) => [r.table, r.columns]));
  return TABLES.flatMap((t) => (seen.has(t) ? PRODUCTION_COLUMNS[t].filter((c) => !seen.get(t).includes(c)).map((c) => `${t}.${c}`) : [t]));
};

module.exports = { check, structureOf, leftOut };
