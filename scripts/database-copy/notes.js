/**
 * What the copy's commands write down on the new side, for copy.js open to go by (story 2.1). Two
 * tables of migration 0077, the owner's alone, with ids and times and nothing a row says:
 *
 *   production_upgrade.copy_notes     `stopped`: since when the copy stands still, and the tables its
 *                                     first load had not finished when it was removed;
 *                                     `compared`: when the last comparison of every table began, and
 *                                     whether the two sides were equal
 *   production_upgrade.skipped_rows   the rows of a transaction that was passed over, and when each
 *                                     was repaired
 */
const there = async (fresh, table) => (await fresh.query('select to_regclass($1) is not null as yes', [`production_upgrade.${table}`])).rows[0].yes;

/** { stopped: { at, … }, compared: { at, equal, … } }: what is noted. */
async function noted(fresh) {
  if (!(await there(fresh, 'copy_notes'))) return {};
  const { rows } = await fresh.query('select what, at, at::text as moment, details from production_upgrade.copy_notes');
  return Object.fromEntries(rows.map((r) => [r.what, { ...r.details, at: r.at, moment: r.moment }]));
}
/** `at`: as this database's own clock gave it, or now. */
const note = (fresh, what, details = {}, at = null) => fresh.query(`insert into production_upgrade.copy_notes (what, at, details) values ($1, coalesce($2::timestamptz, clock_timestamp()), $3)
  on conflict (what) do update set at = excluded.at, details = excluded.details`, [what, at, JSON.stringify(details)]);
const forget = (fresh, ...what) => fresh.query('delete from production_upgrade.copy_notes where what = any($1)', [what]);
const clock = async (fresh) => (await fresh.query('select clock_timestamp()::text as now')).rows[0].now;

/** Rows of skipped transactions nobody repaired yet: [{ table, id, does }]. */
async function unrepaired(fresh) {
  if (!(await there(fresh, 'skipped_rows'))) return [];
  return (await fresh.query('select table_name as table, row_id as id, does from production_upgrade.skipped_rows where repaired_at is null order by id')).rows;
}

module.exports = { noted, note, forget, clock, unrepaired };
