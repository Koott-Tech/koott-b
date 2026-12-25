/**
 * The rows that are not the same on both sides at this moment, by table and id (story 2.1). A
 * fingerprint of each row is worked out inside each database, so no value travels and none is
 * printed. What counts as the same value: look.js.
 *
 * This is the plain look, for commands that know that nothing is on its way: open, remove, repair.
 * A change still on its way counts as a difference here. What `copy.js compare` says, also while the
 * old side is written to, is report.js (story 2.2).
 *
 *   compare({ old, fresh, tables, ids })   { tables: [{ table, rows, missing, extra, differ, gone, ours }], equal }
 *       ids    only these rows, of the one table named
 *       gone   columns the copy brings and the old side no longer has: the new side then still holds
 *              what was there, so the two are not equal
 *       ours   the one row that is right to be only here: the category rules.js --on adds
 *
 * It opens no transaction of its own, because open runs it inside one.
 */
const { TABLES, PRODUCTION_COLUMNS, Say } = require('./sides');
const { FEES } = require('../production-upgrade/rules');
const { typesOf, scan, isTime } = require('./look');

const columnsOf = async (client, t) => [...(await typesOf(client, t)).keys()];
/** Of these ids of the new side's expense categories: the one rules.js --on added. */
const oursOf = async (fresh, ids) => (await fresh.query('select id::text as id from public.expense_categories where name = $1 and id::text = any($2)', [FEES, ids])).rows.map((r) => r.id);

async function compare({ old, fresh, tables = TABLES, ids = null }) {
  const out = [];
  for (const table of tables) {
    const [here, there] = [await typesOf(old, table), await typesOf(fresh, table)];
    const columns = [...here.keys()].sort();
    if (!columns.length) throw new Say(`the old side has no table ${table}`);
    const absent = columns.filter((c) => !there.has(c));
    if (absent.length) throw new Say(`the new side has no column ${absent.map((c) => `${table}.${c}`).join(', ')}, so the two cannot be compared`);
    const [a, b] = [await scan(old, table, columns, { types: here, ids, side: 'old' }), await scan(fresh, table, columns, { types: there, ids, side: 'new' })];
    const extra = [...b.keys()].filter((id) => !a.has(id)).sort();
    const ours = table === 'expense_categories' && extra.length ? await oursOf(fresh, extra) : [];
    out.push({
      table, rows: [a.size, b.size], columns: columns.length,
      missing: [...a.keys()].filter((id) => !b.has(id)).sort(), extra: extra.filter((id) => !ours.includes(id)), ours, gone: PRODUCTION_COLUMNS[table].filter((c) => !columns.includes(c)),
      differ: [...a].filter(([id, f]) => b.has(id) && b.get(id) !== f).map(([id]) => id).sort(),
    });
  }
  return { tables: out, equal: out.every((t) => !t.missing.length && !t.extra.length && !t.differ.length && !t.gone.length) };
}

module.exports = { compare, isTime, columnsOf, oursOf };
