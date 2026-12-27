/**
 * Every whole comparison that was made, and the streak of clean days (story 2.2, criterion 8).
 *
 *   begin(fresh)                 one row for this run. Until it is done it says that it was interrupted
 *   finish(fresh, run, { … })    its answer, counts and time
 *   history(fresh, out)          what copy.js history says
 *   differed(fresh)              the whole comparisons that said differ, each with what it named
 *   streakOf(days, today)        how many clean days in a row
 *   sinceStart(runs, from, today)   the gate of switch night: { clean, days, differ, none }
 *
 * Days are India's. A clean day has a whole comparison that said "match", and none that said
 * "differ": one that could not compare is made good by another the same day, a difference is not. A
 * day without a run ends the streak; today does so only when it is over.
 *
 * The switch asks for no number of days (decided on 26 December 2026): every whole comparison since the copy started must
 * be clean, and no day in between without one. How many days that were is said. The fresh one of the night is the caller's.
 *
 * The rows are notes on the new side (notes.js), with counts only. They stay when the copy starts again.
 */
const { note, noted, beginning, clock } = require('./notes');

const WORD = 'run';
async function begin(fresh, at) {
  const run = { what: `${WORD} ${at}`, at };
  await note(fresh, run.what, { answer: 'could not compare', reason: 'it was interrupted' }, at);
  return run;
}
const finish = (fresh, run, details) => note(fresh, run.what, details, run.at);

const differed = async (fresh) => (await beginning(fresh, WORD)).filter((r) => r.answer === 'differ' && !r.ofLoad);

const isClean = (runs) => runs.some((r) => r.answer === 'match') && !runs.some((r) => r.answer === 'differ');
const dayBefore = (day) => new Date(Date.parse(`${day}T00:00:00Z`) - 86400000).toISOString().slice(0, 10);

/** @param {Map<string, object[]>} days  day → its runs */
function streakOf(days, today) {
  let n = 0;
  for (let day = days.has(today) ? today : dayBefore(today); days.has(day) && isClean(days.get(day)); day = dayBefore(day)) n += 1;
  return n;
}

const dayAfter = (day) => new Date(Date.parse(`${day}T00:00:00Z`) + 86400000).toISOString().slice(0, 10);
/**
 * @param {object[]} runs  those since the copy started, each with its day
 * @param {string} from    the day it started. That one may be without a comparison, because the first load came first
 * @returns {{ clean: boolean, days: number, differ: string[], none: string[], today: boolean }} days: how many had a clean one
 */
function sinceStart(runs, from, today) {
  const of = (day, answer) => runs.some((r) => r.day === day && r.answer === answer);
  const is = { clean: false, days: 0, differ: [], none: [], today: of(today, 'match') };
  for (let day = from; day <= today; day = dayAfter(day)) {
    if (of(day, 'differ')) is.differ.push(day);
    else if (of(day, 'match')) is.days += 1;
    else if (day !== from && day !== today) is.none.push(day);
  }
  return { ...is, clean: is.days > 0 && !is.differ.length && !is.none.length };
}
function forTheSwitch(is, from) {
  if (is.clean) return `For the switch: CLEAN. Every whole comparison since ${from} said match, on ${is.days} day(s), and no day in between is without one.${is.today ? '' : ' There is none of today yet.'}`;
  return `For the switch: NOT CLEAN since ${from}.${is.differ.length ? ` A comparison said differ on ${is.differ.join(', ')}.` : ''}${is.none.length ? ` No whole comparison that was finished on ${is.none.join(', ')}.` : ''}${is.differ.length || is.none.length ? `\nThat stays so for this copy, also when the rows were repaired. First find out why: ANSWERS.md, 13 and 20. The way on is a new copy: copy.js again --yes\nIt empties the copied tables of the new side and copies everything again. When copy.js status ends with 0: copy.js fill-in   then copy.js compare   After that one clean day is enough.` : ' No whole comparison was finished yet: copy.js compare'}`;
}

const lineOf = (r) => [`${r.day} ${r.time}`, r.answer, r.ofLoad && `only in the tables of the content load (${r.ofLoad.join(', ')})`, r.rows && `${r.rows[0]} rows on the old side, ${r.rows[1]} on the new`, r.differences !== undefined && `${r.differences} difference(s)`,
  r.accepted ? `${r.accepted} accepted` : null, r.seconds !== undefined && `${r.seconds} s`, r.reason].filter(Boolean).join('; ');

const dayOf = async (fresh, at) => (await fresh.query("select to_char($1::timestamptz at time zone 'Asia/Kolkata', 'YYYY-MM-DD') as day", [at])).rows[0].day;

async function history(fresh, out) {
  const all = await beginning(fresh, WORD);
  if (!all.length) { out('No whole comparison was made yet: copy.js compare'); return 0; }
  all.forEach((r) => out(lineOf(r)));
  // Neither match nor differ: the switch itself had written there (report.js, newsOf).
  const runs = all.map((r) => (r.ofLoad ? { ...r, answer: 'the content load' } : r));
  if (all.some((r) => r.ofLoad)) out('One that differs only in the tables of the content load was made in the middle of a switch night. It counts neither for nor against its day, so that day needs another one.');
  const days = new Map();
  for (const r of runs) days.set(r.day, [...(days.get(r.day) || []), r]);
  const { rows: [{ today }] } = await fresh.query("select to_char(clock_timestamp() at time zone 'Asia/Kolkata', 'YYYY-MM-DD') as today");
  out(`Clean days in a row until now: ${streakOf(days, today)}. A clean day has a comparison without a difference and none with one; a day without a run ends the row. Days in India.`);
  // A copy that was started before this was noted: from the first comparison there is.
  const { copy_started: began } = await noted(fresh);
  const since = runs.filter((r) => !began || r.at >= began.at);
  const from = began ? await dayOf(fresh, began.at) : runs[0].day;
  if (!began) out('The day on which the copy started is not known here. It is counted from the first comparison, so a day before that without one is not seen.');
  forTheSwitch(sinceStart(since, from, today), began ? `the copy started (${from})` : `the first comparison (${from})`).split('\n').forEach((l) => out(l));
  return 0;
}

module.exports = { begin, finish, history, differed, streakOf, sinceStart, forTheSwitch, clock };
