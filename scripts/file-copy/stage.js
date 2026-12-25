/**
 * Has the new system opened? (parallel AWS story 3.2, criterion 7). The scripts of the switch (story 2.3)
 * keep the answer; this is the one place the file copy reads it.
 *
 * Story 2.3 makes and writes, in the new database, one row for each step it reaches:
 *   create table production_upgrade.switch_stage (
 *     stage text not null, since timestamptz not null default clock_timestamp());
 * with the stage's word: before (A), paused (B), switched (C), paused_back (D), gone_back (E). The latest
 * row counts. `switched` is written before the new system takes its first change, and `gone_back` only
 * after it took its last.
 */
const TABLE = 'production_upgrade.switch_stage';
const OLD_SYSTEM = ['before', 'paused', 'gone_back'];
const NEW_SYSTEM = ['switched', 'paused_back'];

/** The stage's word, or 'unknown': no table, no row, or a word nobody agreed on. */
async function readStage(client) {
  const { rows: [{ there }] } = await client.query(`select to_regclass('${TABLE}') is not null as there`);
  if (!there) return 'unknown';
  const { rows: [row] } = await client.query(`select stage from ${TABLE} order by since desc limit 1`);
  return [...OLD_SYSTEM, ...NEW_SYSTEM].includes(row?.stage) ? row.stage : 'unknown';
}

/**
 * May a copy go this way now? { ok } or { ok: false, why }. With `look`, it may only when no file on the
 * written side is newer: nobody says that the new system is still closed.
 */
function mayCopy(stage, from) {
  if (from === 'supabase') {
    if (NEW_SYSTEM.includes(stage)) return { ok: false, why: 'the new system has opened: a copy from Supabase would put an old version over a newer one' };
    return { ok: true, look: stage === 'unknown' };
  }
  if (NEW_SYSTEM.includes(stage)) return { ok: true };
  return { ok: false, why: stage === 'unknown' ? `nothing says that the new system has opened (${TABLE})` : 'the new system is not open: Supabase has the newer files' };
}

module.exports = { readStage, mayCopy, TABLE };
