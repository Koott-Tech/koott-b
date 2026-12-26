#!/usr/bin/env node
/**
 * Bookings that stayed half done (story 7.3), and the open work of bookings for a way back (story 2.3).
 *
 *   node scripts/repair-bookings.js              lists bookings ahead that lack something, and payments
 *                                                that have no session. Writes nothing
 *   node scripts/repair-bookings.js --apply      repairs what it can: the payment names its session, the
 *                                                package is recorded, link and calendar entry are made. Then
 *                                                it looks again. A second run finds nothing to change
 *   node scripts/repair-bookings.js work         lists the open lines of session_work: what koott-b has
 *                                                still to do for a session. Writes nothing
 *   node scripts/repair-bookings.js close <line> [<line> ...]
 *                                                closes these lines, and only these. Nothing is made or sent
 *                                                for them: look at each of those sessions by hand
 *   --allow-production                           needed for production
 *
 * Nobody is told of a repair: no email, no WhatsApp, no invitation from Google. A person tells them.
 * What each reason means, and what is left alone: services/halfDoneBookings.js. A payment without a session
 * is only listed: no booking is made up for it. A booked assessment without its link is only listed too: its
 * link is told in its messages, so a person makes and sends it.
 *
 * It runs with the settings of the worker, and --apply only where LIVE_JOBS is on: a system that only
 * stands beside another one makes nothing in Google. It does not repair either while a door of the switch is
 * shut (scripts/switch/doors.js). The other three work then too: a way back needs them.
 *
 * Exit code: 0 nothing on the list; 1 something is on it (after --apply: is left); 2 it could not look or was
 * not allowed to, so nothing is known. A list is whole only with its last line, "End of the list".
 * Printed are ids, reasons and moments: no name, address, number or link.
 */

/** A refusal or a failure in our own words. The text of any other error is not printed: it can hold a value. */
class Say extends Error {}

const USAGE = 'Usage: repair-bookings.js [--apply] | work | close <line> [<line> ...]   (production: --allow-production)';
const ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

function parseArgs(argv) {
  const allowProduction = argv.includes('--allow-production');
  const [first, ...rest] = argv.filter((a) => a !== '--allow-production');
  if (first === undefined) return { mode: 'list', allowProduction };
  if (['--apply', 'work'].includes(first) && !rest.length) return { mode: first === 'work' ? 'work' : 'apply', allowProduction };
  if (first === 'close' && rest.length) {
    const wrong = rest.filter((id) => !ID.test(id));
    if (wrong.length) throw new Say(`${wrong.length} of the lines to close is not an id of a line. Take them from: repair-bookings.js work`);
    return { mode: 'close', allowProduction, ids: [...new Set(rest.map((id) => id.toLowerCase()))] };
  }
  throw new Say(USAGE);
}

/** Is this production? By the settings, and by what the database says of itself. */
async function mayTouch(supabaseAdmin, settings, args) {
  const wrong = settings.dataProblems();
  if (wrong.length) throw new Say(wrong.map((p) => `${p.name}: ${p.problem}`).join('; '));
  const { throughApi } = require('../utils/databaseMark');
  const ask = throughApi(supabaseAdmin);
  const mark = await ask.mark();
  const named = settings.koottEnv();
  if (mark && named && mark !== named) throw new Say(`the database says that it is ${mark}, and KOOTT_ENV is ${named}`);
  if (!mark && !named && await ask.people({ unknownToo: true }) > 0) throw new Say('nothing says which system this is, and it holds people who are not made up. Set KOOTT_ENV to local, demo, staging or production');
  const production = named === 'production' || mark === 'production' || settings.atProduction().length > 0;
  if (production && !args.allowProduction) throw new Say('this is production. Only the user runs this there, with --allow-production');
  return production;
}

/** The doors of the switch (migration 0087). Without the table or its row they are open. */
async function mustBeOpen(supabaseAdmin) {
  if (!(await require('../utils/schemaReady').schemaReady('switch_doors', 'bookings, jobs', { strict: true }))) return;
  const { data, error } = await supabaseAdmin.from('switch_doors').select('bookings, jobs').maybeSingle();
  if (error) throw error;
  if (data && (data.bookings !== 'open' || data.jobs !== 'open')) throw new Say(`the doors of the switch are not open (bookings ${data.bookings}, jobs ${data.jobs}), so nothing more is repaired. Open them first (scripts/switch/doors.js)`);
}

const day = (s) => `${String(s.scheduled_date).slice(0, 10)} ${String(s.scheduled_time).slice(0, 5)}`;

async function show(out) {
  const { findHalfDone, findAssessments, findPaidOnly, WANTS, REPAIRS } = require('../services/halfDoneBookings');
  const { bookings, working, from } = await findHalfDone();
  const assessments = await findAssessments({ from });
  const paid = await findPaidOnly({ from });
  out(from ? `What the old system made before ${new Date(from).toISOString()} is left alone.` : 'No switch from an old system is noted (old_system_handover), so nothing is left out for it.');
  if (working) out(`${working} booking(s) are so new that koott-b may still work on them. They are not on this list.`);
  out(`Bookings ahead that lack something: ${bookings.length}`);
  for (const b of bookings) {
    out(`  session ${b.id}  ${day(b.session)} India time`);
    b.wants.forEach((w) => out(`      ${w.padEnd(9)} ${WANTS[w]}${REPAIRS.includes(w) && !b.wants.includes('work') ? '  [--apply repairs it]' : ''}`));
  }
  out(`Booked assessments ahead without a Google Meet link: ${assessments.length}`);
  assessments.forEach((a) => out(`  assessment ${a.id}  ${day(a)} India time`));
  out(`Payments that succeeded and have no session: ${paid.length}`);
  paid.forEach((p) => out(`  payment ${p.id}  ${p.told ? 'Finance has or had a task for it' : 'nobody has a task for it yet'}`));
  return { bookings, from, open: bookings.length + assessments.length + paid.length };
}

const end = (out, n, left = '') => { out(n ? `End of the list: ${n}${left}.` : 'End of the list: nothing.'); return n ? 1 : 0; };

async function apply(out, { production }, supabaseAdmin) {
  const settings = require('../config/env');
  if (settings.LIVE_JOBS !== true) throw new Say('LIVE_JOBS is not on here, so this system makes nothing in Google. Run it with the settings of the worker that is live');
  await mustBeOpen(supabaseAdmin);
  const { repair, REPAIRS } = require('../services/halfDoneBookings');
  const before = await show(out);
  if (production && !before.from) throw new Say('the moment of the switch is not noted in old_system_handover, so bookings of the old system cannot be told apart');
  const todo = before.bookings.filter((b) => !b.wants.includes('work') && b.wants.some((w) => REPAIRS.includes(w)));
  out(`Repairing ${todo.length}. Nobody is told of it.`);
  let changed = 0;
  for (const b of todo) {
    await mustBeOpen(supabaseAdmin); // shut meanwhile: what is begun is finished, no other begins
    const { done, notDone } = await repair(b);
    changed += done.length ? 1 : 0;
    [...done.map((d) => `done: ${d}`), ...notDone.map((d) => `NOT done: ${d}`)].forEach((line) => out(`  session ${b.id}  ${line}`));
  }
  out(`${changed} booking(s) changed. Looking again.`);
  return end(out, (await show(out)).open, ' left for a person');
}

async function work(out) {
  const lines = await require('../services/sessionWork').openWork();
  out(`Open lines of session_work: ${lines.length}`);
  // Which session, too: who closes a line has to look at it by hand
  lines.forEach((l) => out(`  line ${l.id}  ${l.kind.padEnd(6)}  session ${l.session_id}  since ${new Date(l.created_at).toISOString()}`));
  return end(out, lines.length, ' open');
}

async function close(out, { ids }, supabaseAdmin) {
  const { withWork } = require('../services/sessionWork');
  const { fetchAllByIds } = require('../utils/fetchAll');
  const lines = await fetchAllByIds(ids, (part) => supabaseAdmin.from('session_work').select('id, session_id, kind, finished_at').in('id', part).order('id'));
  const known = new Map(lines.map((l) => [l.id, l]));
  let left = 0;
  for (const id of ids) {
    const line = known.get(id);
    let said = line?.finished_at ? 'was closed already' : null;
    if (!line) { left += 1; said = 'NOT closed: there is no such line'; }
    if (!said) {
      // Through the same door as the jobs: nothing is closed while a program works on it.
      const { done, value, reason } = await withWork(line.session_id, async (holds) => {
        const hold = holds.find((h) => h.line.id === id);
        if (hold) await hold.end('done');
        return Boolean(hold);
      });
      if (!done && reason === 'busy') { left += 1; said = 'NOT closed: koott-b works on it now. Stop the worker and the API, wait 90 seconds, and try again'; } else said = value ? 'closed' : 'was closed already';
    }
    out(`  line ${id}  ${line ? `${line.kind.padEnd(6)}  session ${line.session_id}  ` : ''}${said}`);
  }
  out('Nothing was made or sent for them. Look at each of these sessions by hand: its calendar entry, its link, and who was told.');
  return end(out, left, ' not closed');
}

async function run({ argv, out }) {
  try {
    const args = parseArgs(argv);
    const settings = require('../config/env');
    const { supabaseAdmin } = require('../config/supabase');
    const production = await mayTouch(supabaseAdmin, settings, args);
    if (args.mode === 'list') return end(out, (await show(out)).open);
    return await { apply, work, close }[args.mode](out, { ...args, production }, supabaseAdmin);
  } catch (error) {
    out(`Could not finish, so nothing is known: ${error instanceof Say ? error.message : `code ${error?.code || error?.name}`}`);
    return 2;
  }
}

module.exports = { run };

if (require.main === module) {
  require('dotenv').config({ path: require('path').join(__dirname, '..', '.env'), quiet: true });
  process.env.LOG_LEVEL = 'silent'; // the services tell more than ids
  const say = console.log.bind(console);
  ['log', 'info', 'warn', 'error', 'debug'].forEach((name) => { console[name] = () => {}; });
  run({ argv: process.argv.slice(2), out: say }).then((code) => { process.stdout.write('', () => process.exit(code)); });
}
