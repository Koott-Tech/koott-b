/**
 * The rows that are not the same on both sides, by table and id (story 2.1). Every value of every
 * column the old side has counts, as text; a fingerprint of each row is worked out inside each
 * database, so no value travels and none is printed. Story 2.2 builds the full report on this.
 *
 *   compare({ old, fresh, tables, ids })   { tables: [{ table, rows, missing, extra, differ, gone, ours }], equal }
 *       ids    only these rows, of the one table named
 *       gone   columns the copy brings and the old side no longer has: the new side then still holds
 *              what was there, so the two are not equal
 *       ours   the one row that is right to be only here: the category rules.js --on adds
 *
 * Empty and no value at all are two different things.
 * A time without seconds on the old side is the same time with :00 on the new one; as text, so
 * that `10:30 IST` is not. It means something only when the old side is quiet and the copy has
 * caught up: a change still on its way counts as a difference.
 */
const { TABLES, PRODUCTION_COLUMNS, Say, q, keyColumn } = require('./sides');
const { TIME_COLUMNS } = require('../production-upgrade/times');
const { FEES } = require('../production-upgrade/rules');

const isTime = (t, c) => TIME_COLUMNS.some(([a, b]) => a === t && b === c);
const columnsOf = async (client, t) => (await client.query("select attname::text as c from pg_attribute where attrelid = to_regclass('public.' || quote_ident($1)) and attnum > 0 and not attisdropped order by attnum", [t])).rows.map((r) => r.c);

/** id → fingerprint. The columns by name, so their order in the table does not matter. */
async function fingerprints(client, t, columns, { oldTimes = false, ids = null } = {}) {
  const value = (c) => (oldTimes && isTime(t, c) ? `case when ${q(c)} ~ '^[0-9]{2}:[0-9]{2}$' then ${q(c)} || ':00' else ${q(c)} end` : `${q(c)}::text`);
  const { rows } = await client.query(`select ${q(keyColumn(t))}::text as id, md5(${columns.map((c) => `coalesce(md5(${value(c)}), '-')`).join(' || ')}) as f from public.${q(t)}${ids ? ` where ${q(keyColumn(t))}::text = any($1)` : ''}`, ids ? [ids] : []);
  return new Map(rows.map((r) => [r.id, r.f]));
}

async function compare({ old, fresh, tables = TABLES, ids = null }) {
  const out = [];
  for (const table of tables) {
    const columns = (await columnsOf(old, table)).sort();
    if (!columns.length) throw new Say(`the old side has no table ${table}`);
    const lacks = columns.filter((c) => !PRODUCTION_COLUMNS[table].includes(c));
    const there = await columnsOf(fresh, table);
    const absent = columns.filter((c) => !there.includes(c));
    if (absent.length) throw new Say(`the new side has no column ${absent.map((c) => `${table}.${c}`).join(', ')}, so the two cannot be compared`);
    const [a, b] = [await fingerprints(old, table, columns, { oldTimes: true, ids }), await fingerprints(fresh, table, columns, { ids })];
    const extra = [...b.keys()].filter((id) => !a.has(id)).sort();
    const ours = table === 'expense_categories' && extra.length ? (await fresh.query('select id::text as id from public.expense_categories where name = $1 and id::text = any($2)', [FEES, extra])).rows.map((r) => r.id) : [];
    out.push({
      table, rows: [a.size, b.size], columns: columns.length, newColumns: lacks,
      missing: [...a.keys()].filter((id) => !b.has(id)).sort(), extra: extra.filter((id) => !ours.includes(id)), ours, gone: PRODUCTION_COLUMNS[table].filter((c) => !columns.includes(c)),
      differ: [...a].filter(([id, f]) => b.has(id) && b.get(id) !== f).map(([id]) => id).sort(),
    });
  }
  return { tables: out, equal: out.every((t) => !t.missing.length && !t.extra.length && !t.differ.length && !t.gone.length) };
}

module.exports = { compare, isTime, columnsOf };
