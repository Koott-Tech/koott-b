/**
 * One made-up row for any table, worked out from the catalog (prove.js; story 1.2, requirement 1),
 * so "every table can be written" is checked on every table there is, not on a list kept by hand.
 *
 *   const tables = await readTables(client);   // parents before children
 *   rowFor(table, inserted)                     // the columns that must be given
 */
const TABLES = `
select c.relname as name,
  (select array_agg(a.attname::text order by k.n) from pg_index i cross join lateral unnest(i.indkey) with ordinality k(att, n)
     join pg_attribute a on a.attrelid = c.oid and a.attnum = k.att where i.indrelid = c.oid and i.indisprimary) as pk,
  (select json_agg(json_build_object('name', a.attname, 'type', format_type(a.atttypid, null), 'needed', a.attnotnull and not a.atthasdef and a.attidentity = '')
     order by a.attnum) from pg_attribute a where a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped) as columns,
  (select coalesce(json_agg(json_build_object('column', a.attname, 'parent', p.relname, 'parentColumn', pa.attname)), '[]') from pg_constraint f
     join pg_class p on p.oid = f.confrelid join pg_attribute a on a.attrelid = c.oid and a.attnum = f.conkey[1]
     join pg_attribute pa on pa.attrelid = p.oid and pa.attnum = f.confkey[1] where f.conrelid = c.oid and f.contype = 'f') as parents,
  (select coalesce(json_agg(pg_get_constraintdef(k.oid)), '[]') from pg_constraint k where k.conrelid = c.oid and k.contype = 'c') as checks
from pg_class c where c.relnamespace = 'public'::regnamespace and c.relkind = 'r' order by c.relname`;

async function readTables(client) {
  const { rows } = await client.query(TABLES);
  const left = new Map(rows.map((t) => [t.name, t]));
  const ordered = [];
  while (left.size) {
    const ready = [...left.values()].filter((t) => t.parents.every((p) => p.parent === t.name || !left.has(p.parent) || !needs(t, p.column)));
    if (!ready.length) throw new Error(`tables need each other: ${[...left.keys()].join(', ')}`);
    ready.forEach((t) => { ordered.push(t); left.delete(t.name); });
  }
  return ordered;
}

const needs = (table, column) => table.columns.find((c) => c.name === column).needed;

/** Values a rule asks for that the type alone does not tell. */
const SPECIAL = { 'curated_reviews.initials': 'A.' };

function valueFor(table, column) {
  const special = SPECIAL[`${table.name}.${column.name}`];
  if (special) return special;
  const listed = table.checks.map((c) => new RegExp(`\\(${column.name} = ANY \\(ARRAY\\['([^']+)'`).exec(c)).find(Boolean);
  if (listed) return listed[1];
  const t = column.type;
  if (t === 'uuid') return '00000000-0000-4000-8000-000000000001';
  if (t.endsWith('[]')) return [];
  if (/^(integer|bigint|smallint|numeric|double precision|real)$/.test(t)) return 1;
  if (t === 'boolean') return false;
  if (t === 'date') return '2030-01-01';
  if (/^timestamp/.test(t)) return '2030-01-01T00:00:00+00:00';
  if (/^time/.test(t)) return '10:00:00';
  if (/^jsonb?$/.test(t)) return {};
  return `sample-${column.name.replace(/_/g, '-')}`;
}

function rowFor(table, inserted) {
  return Object.fromEntries(table.columns.filter((c) => c.needed).map((c) => {
    const parent = table.parents.find((p) => p.column === c.name);
    return [c.name, parent ? inserted[parent.parent][parent.parentColumn] : valueFor(table, c)];
  }));
}

module.exports = { readTables, rowFor, valueFor };
