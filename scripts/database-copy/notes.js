/**
 * What the copy's commands write down on the new side, for copy.js open to go by (story 2.1). Two
 * tables of migration 0077, the owner's alone, with ids and times and nothing a row says:
 *
 *   production_upgrade.copy_notes     `stopped`: since when the copy stands still, and the tables its
 *                                     first load had not finished when it was removed;
 *                                     `compared`: when the last comparison of every table began, and
 *                                     whether the two sides were equal; `run <when>`: one for each
 *                                     comparison of every table (history.js); `accepted <table> <id>
 *                                     <column>`: a difference a person accepted (accepted.js). The last
 *                                     two stay when the copy starts again
 *   production_upgrade.skipped_rows   the rows of a transaction that was passed over, and when each
 *                                     was repaired
 *
 *                                     `copy_started`: since when this copy runs (start, again): history.js counts from there
 *                                     `returned`: { old_was, missing }: back.js end --going-back ran here after the site was opened, and what the old side
 *                                     was then. It stands until copy.js open lets the site in again (mayOpen.js):
 *                                     copy.js start, resume and again refuse from then on
 *                                     `old_side`: { was, left }: what the old side was when nothing of the new one went there any more
 *                                     (copy.js open without a feed, back.js end --never-going-back), and which rows may be the old
 *                                     system's; { unseen }: the end could not look or was cut off, the old side took writes, or
 *                                     not everything had arrived: onlyThere.js
 *                                     `was_opened`: the site was opened here and Koott went back without a marked
 *                                     feed (start.js, oldLeads). It stays for good: scripts/release-task.js, opened
 *                                     `back_sent`: since when the return feed's own sender may have written on the
 *                                     old side: copy.js resume then looks for that (start.js, passFeed)
 *   production_upgrade.back_refused   and back_kept: the return feed's (backSides.js); back_sender: its sender's
 *                                     (backSend.js)
 *
 * And one of migration 0081, which stays when production_upgrade is dropped:
 *
 *   public.old_system_handover        when open gave the tables to koott-b for the first time, and what
 *                                     Razorpay held then. koott-b reads it (utils/oldSystem.js). close
 *                                     leaves it; when Koott goes back to the old system (start, resume and
 *                                     again, with --old-system-leads-again) it is printed and goes
 */
const there = async (fresh, table) => (await fresh.query('select to_regclass($1) is not null as yes', [`production_upgrade.${table}`])).rows[0].yes;

const hasNotes = (fresh) => there(fresh, 'copy_notes');
/** { stopped: { at, … }, compared: { at, equal, … } }: what is noted. */
async function noted(fresh) {
  if (!(await there(fresh, 'copy_notes'))) return {};
  const { rows } = await fresh.query('select what, at, at::text as moment, details from production_upgrade.copy_notes');
  return Object.fromEntries(rows.map((r) => [r.what, { ...r.details, at: r.at, moment: r.moment }]));
}
/** `at`: as this database's own clock gave it, or now. */
const note = (fresh, what, details = {}, at = null) => fresh.query(`insert into production_upgrade.copy_notes (what, at, details) values ($1, coalesce($2::timestamptz, clock_timestamp()), $3)
  on conflict (what) do update set at = excluded.at, details = excluded.details`, [what, at, JSON.stringify(details)]);
/** What the old side may be after a way back ended: two only while put-back was cut off at its commit there. */
const oldWas = (returned) => [returned.old_was, returned.or].filter(Boolean);
const forget = (fresh, ...what) => fresh.query('delete from production_upgrade.copy_notes where what = any($1)', [what]);
/** The notes whose name begins so, oldest first, with their day and time in India: [{ what, at, day, time, …details }]. */
async function beginning(fresh, word) {
  if (!(await there(fresh, 'copy_notes'))) return [];
  const { rows } = await fresh.query(`select what, details, at, to_char(at at time zone 'Asia/Kolkata', 'YYYY-MM-DD') as day, to_char(at at time zone 'Asia/Kolkata', 'HH24:MI') as time
    from production_upgrade.copy_notes where starts_with(what, $1) order by at, what`, [`${word} `]);
  return rows.map((r) => ({ ...r.details, what: r.what, at: r.at, day: r.day, time: r.time }));
}
const clock = async (fresh) => (await fresh.query('select clock_timestamp()::text as now')).rows[0].now;

/** Rows of skipped transactions nobody repaired yet: [{ table, id, does, accepted }]. */
async function skipped(fresh) {
  if (!(await there(fresh, 'skipped_rows'))) return [];
  return (await fresh.query(`select table_name as table, row_id as id, does, exists (select 1 from production_upgrade.copy_notes n
      where n.what = 'accepted ' || s.table_name || ' ' || s.row_id || ' *' and n.details->>'void' is null) as accepted
    from production_upgrade.skipped_rows s where repaired_at is null order by id`)).rows;
}
/** Those a person has not accepted as they are either (accepted.js): they still count as a difference. */
const unrepaired = async (fresh) => (await skipped(fresh)).filter((r) => !r.accepted).map(({ accepted, ...r }) => r);

const OPENING = "select opened_at::text as at, to_char(opened_at at time zone 'Asia/Kolkata', 'YYYY-MM-DD HH24:MI') as moment, ((opened_at + interval '12 hours') at time zone 'Asia/Kolkata')::date::text as from_day, razorpay_held::text as held, razorpay_held_by as by from public.old_system_handover";
/** { at, moment, from_day, held, by } of the first open, in India's time, or null. from_day: utils/oldSystem.js, firstPayoutDay. */
const opening = async (fresh) => ((await fresh.query("select to_regclass('public.old_system_handover') is not null as yes")).rows[0].yes ? (await fresh.query(OPENING)).rows[0] || null : null);
const noteOpening = (fresh) => fresh.query('insert into public.old_system_handover (opened_at) values (clock_timestamp()) on conflict do nothing');
const forgetOpening = async (fresh) => ((await opening(fresh)) ? (await fresh.query('delete from public.old_system_handover')).rowCount : 0);
const noteHeld = (fresh, rupees, by) => fresh.query('update public.old_system_handover set razorpay_held = $1, razorpay_held_by = $2, razorpay_held_at = clock_timestamp()', [rupees, by]);

/** What must be said as long as production_upgrade.taken_out exists, or null. Whole rows, so clients' data. */
async function keptAside(fresh) {
  if (!(await there(fresh, 'taken_out'))) return null;
  const { rows: [{ n }] } = await fresh.query('select count(*)::int as n from production_upgrade.taken_out');
  return `PERSONAL DATA: the table production_upgrade.taken_out is still there, with ${n} whole row(s) of clients and others that were taken out of the new side. After the switch, once staff have looked at its rows and before the first client is deleted on the new system, somebody must drop it by hand: drop table if exists production_upgrade.taken_out;`;
}

/** The tables among these where what the content load wrote still stands (new-load.js; its undo empties the list). */
async function loaded(fresh, tables) {
  if (!(await fresh.query("select to_regclass('content_load.kept') is not null as there")).rows[0].there) return [];
  return (await fresh.query('select distinct table_name as t from content_load.kept where table_name = any($1) order by 1', [tables])).rows.map((r) => r.t);
}

module.exports = { hasNotes, keptAside, loaded, opening, noteOpening, forgetOpening, noteHeld, noted, note, oldWas, forget, beginning, clock, skipped, unrepaired };
