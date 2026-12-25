/**
 * Every whole comparison that was made, and the streak of clean days (story 2.2, criterion 8).
 *
 *   begin(fresh)                 one row for this run. Until it is done it says that it was interrupted
 *   finish(fresh, run, { … })    its answer, counts and time
 *   history(fresh, out)          what copy.js history says
 *   streakOf(days, today)        how many clean days in a row
 *
 * Days are India's. A clean day has a whole comparison that said "match", and none that said
 * "differ": one that could not compare is made good by another the same day, a difference is not. A
 * day without a run ends the streak; today does so only when it is over.
 *
 * The rows are notes on the new side (notes.js), with counts only. They stay when the copy starts again.
 */
const { note, beginning, clock } = require('./notes');

const WORD = 'run';
async function begin(fresh, at) {
  const run = { what: `${WORD} ${at}`, at };
  await note(fresh, run.what, { answer: 'could not compare', reason: 'it was interrupted' }, at);
  return run;
}
const finish = (fresh, run, details) => note(fresh, run.what, details, run.at);

const isClean = (runs) => runs.some((r) => r.answer === 'match') && !runs.some((r) => r.answer === 'differ');
const dayBefore = (day) => new Date(Date.parse(`${day}T00:00:00Z`) - 86400000).toISOString().slice(0, 10);

/** @param {Map<string, object[]>} days  day → its runs */
function streakOf(days, today) {
  let n = 0;
  for (let day = days.has(today) ? today : dayBefore(today); days.has(day) && isClean(days.get(day)); day = dayBefore(day)) n += 1;
  return n;
}

const lineOf = (r) => [`${r.day} ${r.time}`, r.answer, r.rows && `${r.rows[0]} rows on the old side, ${r.rows[1]} on the new`, r.differences !== undefined && `${r.differences} difference(s)`,
  r.accepted ? `${r.accepted} accepted` : null, r.seconds !== undefined && `${r.seconds} s`, r.reason].filter(Boolean).join('; ');

async function history(fresh, out) {
  const runs = await beginning(fresh, WORD);
  if (!runs.length) { out('No whole comparison was made yet: copy.js compare'); return 0; }
  runs.forEach((r) => out(lineOf(r)));
  const days = new Map();
  for (const r of runs) days.set(r.day, [...(days.get(r.day) || []), r]);
  const { rows: [{ today }] } = await fresh.query("select to_char(clock_timestamp() at time zone 'Asia/Kolkata', 'YYYY-MM-DD') as today");
  out(`Clean days in a row until now: ${streakOf(days, today)}. A clean day has a comparison without a difference and none with one; a day without a run ends the row. Days in India.`);
  return 0;
}

module.exports = { begin, finish, history, streakOf, clock };
