#!/usr/bin/env node
/**
 * The copy from the old database into the new one, by Postgres itself (story 2.1).
 * What to do when something is wrong: ANSWERS.md beside this file.
 *
 *   node scripts/database-copy/copy.js <command> [--allow-production]
 *
 *   status       how the copy is, and which answer to follow. Changes nothing. Exit code 0 all is
 *                well, 1 somebody must look, 3 on its way, 2 it could not be looked at, 4 act now:
 *                the old side's disk holds too much for the copy, or for too long (waiting.js, LIMIT).
 *                Its last line is for the alarm: {"event":"copy.behind","seconds":<n>}, how long the
 *                oldest change that has not arrived has waited, 0 when all arrived. It also grows
 *                while the copy is stopped or stuck. NO line when it is not known: a database is away,
 *                the slot is lost, or the copy is at work and holds the slot (BEHIND), so let the alarm
 *                ring for some runs without a line, not for one. During the first load there is none either,
 *                so set the alarm once status says HEALTHY; and none after open, so take the alarm
 *                away before open. Rows that were skipped do not count: exit code 1 tells of them
 *   start        looks at both sides, closes the new side to other writes, starts the copy
 *   fill-in      gives copied rows the values only the new system has (fillIn.js)
 *   compare [t]  the rows that are not the same, by table and id. For a quiet moment. Without a
 *                table it is noted down on the new side, for open
 *   stop         holds the copy; the old side keeps every change
 *   resume       goes on from where it stopped
 *   skip         passes over the one transaction it stopped at
 *   repair [t i] makes the skipped rows, or one, what the old side has now; '*' for every row of a
 *                table that compare names: it says how many first, and does it with --yes --by=<initials>
 *   take-out t i removes a row of the new side that is in the way. Refused while other rows of the new
 *                side belong to it: it names them, by table and number
 *   add-column t.c   gives the new side a column the old one was given
 *   again        empties the copied tables of the new side and copies everything again
 *   remove       takes everything of the copy away, on both sides, and checks it
 *                (--old-side-only when the new database is gone). Refused while changes wait that
 *                never reached the new side, unless --leave=<how many>, or --leave=all, gives them up
 *   open         lets others write in the copied tables of the new side: at the switch, when the copy
 *                is stopped, everything is loaded and repaired, `compare` said EQUAL since, and the
 *                five rules are on (scripts/production-upgrade/rules.js --on). It names what is
 *                missing, and looks itself whether the old side is closed and whether anything came on the old side since the comparison
 *                (--old-side-gone when that database cannot be reached any more).
 *                --razorpay-holds=<rupees> --by=<initials>: as the next one, at once
 *   razorpay-holds <rupees> --by=<initials>
 *                what Razorpay had collected and not paid out at the moment of open, looked up there.
 *                Finance's page and the balance sheet count from it. Again to correct it
 *   close        only the copy writes there again
 *
 * Once the site was opened, start, resume, again, skip, repair, take-out and fill-in refuse: the rows are
 * the site's own. Back to the old system: resume or again with --old-system-leads-again. It says first
 * what would be lost, and does it with --yes.
 *
 * skip, take-out, again and repair t '*' without a yes only say what they would do, change nothing, and
 * end with exit code 1. In what is printed AB stands for your own initials.
 *
 * Settings: sides.js. Nothing printed holds a password, an address of a person or what a row says.
 */
const path = require('path');
const { problems, connect, leave, safeError, Say } = require('./sides');
const { describeTarget } = require('../migrate');

const BOTH = ['OLD_DATABASE_URL', 'DATABASE_URL'];
/** command → { needs, flags, words, run }. `words`: how many names it takes at most. */
/**
 * Once the site was opened, the rows of the new side are its own bookings and payments. `after` says
 * what a command that brings the old side's version back, or takes rows away, does then: 'never', or
 * 'back', only with this flag: Koott goes back to the old system.
 */
const BACK = '--old-system-leads-again';
const COMMANDS = {
  status: { needs: BOTH, mayMiss: true, run: status },
  start: { after: 'back', needs: [...BOTH, 'COPY_LOGIN_URL'], flags: /^--(yes|old-system-leads-again)$/, run: (c) => require('./start').start(c) },
  again: { after: 'back', needs: [...BOTH, 'COPY_LOGIN_URL'], flags: /^--(yes|old-system-leads-again)$/, run: (c) => require('./start').again(c) },
  stop: { needs: BOTH, run: (c) => require('./start').stop(c) },
  resume: { after: 'back', needs: BOTH, flags: /^--(yes|old-system-leads-again)$/, run: (c) => require('./start').resume(c) },
  remove: { needs: BOTH, flags: /^--(old-side-only|leave=(\d+|all))$/, run: (c) => require('./start').remove(c) },
  skip: { after: 'never', needs: BOTH, flags: /^--(yes|by)=\S+$/, run: (c) => require('./repair').skip(c) },
  repair: { after: 'never', needs: BOTH, flags: /^--(yes|by=\S+)$/, words: 2, run: (c) => require('./repair').repair(c) },
  'take-out': { after: 'never', needs: BOTH, flags: /^--(yes|by=\S+)$/, words: 2, run: (c) => require('./repair').takeOut(c) },
  'add-column': { needs: BOTH, words: 1, run: (c) => require('./repair').addColumn(c) },
  compare: { needs: BOTH, words: 1, run: compare },
  'fill-in': { after: 'never', needs: ['DATABASE_URL'], flags: /^--(last|file)$/, words: 1, run: (c) => require('./fillIn').fillIn(c) },
  open: { needs: BOTH, flags: /^--(old-side-gone|razorpay-holds=\S*|by=\S+)$/, run: async (ctx) => {
    const { old, fresh, argv, out } = ctx;
    const given = argv.find((a) => a.startsWith('--razorpay-holds='))?.slice(17);
    const held = given === undefined ? null : heldBy(argv, given); // refused before anything is opened
    if (!old) out('The old side cannot be reached, so whatever came there after the comparison is not known and not here.');
    const { opened, counted, moved, before } = await require('./writes').open({ old, fresh });
    out(opened ? `Open: ${opened} tables of the new side take writes again. ${counted} number counters looked at, ${moved.length} moved on${moved.length ? ` (${moved.join(', ')})` : ''}.` : 'It was open already. Nothing was changed.');
    if (before) out(`It was open before, since ${before.moment} (India). What the site wrote since then stays, and that moment still counts.`);
    await razorpayHeld(ctx, held);
    return 0;
  } },
  'razorpay-holds': { needs: ['DATABASE_URL'], flags: /^--by=\S+$/, words: 1, run: async (ctx) => {
    await razorpayHeld(ctx, heldBy(ctx.argv, ctx.argv.find((a) => !a.startsWith('--')) || ''));
    return 0;
  } },
  close: { needs: ['DATABASE_URL'], run: async ({ fresh, out }) => {
    const closed = await require('./writes').close(fresh);
    out(closed ? `Closed: ${closed} tables of the new side take rows from the copy only.` : 'It was closed already. Nothing was changed.');
    return 0;
  } },
};

/** The amount and who says so, or a refusal. */
function heldBy(argv, text) {
  if (!/^\d{1,9}(\.\d{1,2})?$/.test(text)) throw new Say('say what Razorpay held in rupees, as digits only, such as 41250 or 41250.50');
  return { rupees: text, by: require('./repair').whoOf(argv) };
}

/** Writes the amount down when there is one, and says what counts now, or what is missing. */
async function razorpayHeld({ fresh, out }, held) {
  const notes = require('./notes');
  const was = await notes.opening(fresh);
  if (!was) throw new Say('the tables have not been opened with copy.js open, so there is no moment this amount could be for');
  if (held) await notes.noteHeld(fresh, held.rupees, held.by);
  const { held: now, moment, from_day: day } = await notes.opening(fresh);
  if (now === null) out(`MISSING: what Razorpay held for Koott at ${moment} (India), collected and in the bank on ${day} or later. Until it is there finance's page and the balance sheet cannot say what is still with Razorpay. Look it up at Razorpay, then: copy.js razorpay-holds <rupees> --by=<initials>. ANSWERS.md, 17`);
  else out(`Razorpay held ${now} rupees at ${moment} (India)${held && was.held !== null && was.held !== now ? `; before, ${was.held} was written down` : ''}. Payouts that reach the bank on ${day} or later are taken off that, so it must hold those Razorpay had sent already, and none that reached the bank before that day. ANSWERS.md, 17`);
}

async function status({ old, fresh, out, log, waitMs, limit }) {
  const { look } = require('./state');
  const { words, exitCode } = require('./words');
  out('Looking. After a stop, or while the copy is stuck, this can take about 15 seconds.');
  const s = await look({ old, fresh, log, waitMs });
  s.opening = fresh && await require('./notes').opening(fresh);
  s.keptAside = s.opening && await require('./notes').keptAside(fresh);
  s.warning = await require('./waiting').warning({ old, s, limit });
  words(s).forEach((line) => out(line));
  const seconds = await require('./waiting').behind({ old, s });
  if (seconds !== null) out(JSON.stringify({ event: 'copy.behind', seconds })); // read by the alarm (9.1)
  return exitCode(s);
}

async function compare({ old, fresh, argv, out }) {
  const table = argv.find((a) => !a.startsWith('--'));
  const { TABLES } = require('./sides');
  if (table && !TABLES.includes(table)) throw new Say(`${table} is not one of the ${TABLES.length} copied tables`);
  const notes = require('./notes');
  const began = await notes.clock(fresh);
  if (!table) await notes.forget(fresh, 'compared'); // until this one is done, there is none
  const result = await require('./compare').compare({ old, fresh, tables: table ? [table] : undefined });
  const some = (ids) => `${ids.slice(0, 100).join(', ')}${ids.length > 100 ? ` and ${ids.length - 100} more` : ''}`;
  for (const t of result.tables) {
    if (t.missing.length) out(`${t.table}: ${t.missing.length} row(s) are missing on the new side: ${some(t.missing)}`);
    if (t.extra.length) out(`${t.table}: ${t.extra.length} row(s) are only on the new side: ${some(t.extra)}`);
    if (t.gone.length) out(`${t.table}: the old side no longer has the column(s) ${t.gone.join(', ')}, and the new side still holds what was in them`);
    if (t.ours.length) out(`${t.table}: the row ${t.ours[0]} is only on the new side, as it should be: rules.js --on added it. It does not count`);
    if (t.differ.length) out(`${t.table}: ${t.differ.length} row(s) differ: ${some(t.differ)}`);
  }
  const waiting = await notes.unrepaired(fresh);
  const rows = result.tables.reduce((n, t) => n + t.rows[0], 0);
  if (waiting.length) out(`${waiting.length} skipped row(s) are not repaired yet, so the two sides do not count as equal: copy.js repair`);
  const equal = result.equal && !waiting.length;
  if (!table) await notes.note(fresh, 'compared', { equal }, began);
  if (equal) { out(`EQUAL: ${rows} rows in ${result.tables.length} table(s), every value.`); return 0; }
  const open = await notes.opening(fresh);
  if (open) { out(`NOT EQUAL. The site was opened on ${open.moment} (India), so what is only here, or not the same, can be its own bookings and payments. Do not repair. What came late on the old side: ANSWERS.md, 15.`); return 1; }
  out('NOT EQUAL. A change that is still on its way counts too: run it again at a quiet moment, then copy.js repair <table> <id> for each. ANSWERS.md, 13.');
  return 1;
}

/** Before a command of `after` while the site has its tables: null to go on, or an exit code. */
async function siteWasOpened({ old, fresh, argv, out }, name, after) {
  const open = await require('./notes').opening(fresh);
  if (!open) return null;
  if (after === 'never' || !argv.includes(BACK)) {
    throw new Say(`the site was opened on ${open.moment} (India), and its bookings and payments are in these tables. This command could undo them. Nothing was changed. What came late on the old side: ANSWERS.md, 15. Only if Koott goes back to the old system: ANSWERS.md, 18, copy.js ${after === 'never' ? 'resume' : name} ${BACK}`);
  }
  out(`Going back to the old system. Since ${open.moment} (India) the site wrote here, and the old side does not have that:`);
  let result;
  try { result = await require('./compare').compare({ old, fresh }); } catch (err) {
    if (!(err instanceof Say)) throw err;
    out(`  It cannot be counted: ${err.message}`);
  }
  const some = (ids) => `${ids.slice(0, 100).join(', ')}${ids.length > 100 ? ` and ${ids.length - 100} more` : ''}`;
  const count = (kind) => (result?.tables || []).reduce((n, t) => n + t[kind].length, 0);
  for (const t of result?.tables || []) {
    if (t.extra.length) out(`  ${t.table}: ${t.extra.length} row(s) only on the new side: ${some(t.extra)}`);
    if (t.differ.length) out(`  ${t.table}: ${t.differ.length} row(s) not the same: ${some(t.differ)}`);
  }
  if (result) out(`WOULD BE LOST: ${count('extra')} row(s) only the new side has, and what differs in ${count('differ')}. Staff enter them in the old system first; keep this list.`);
  if (argv.includes('--yes')) return null;
  out('Nothing was changed. To go back:');
  out(`  copy.js ${name} ${BACK} --yes`);
  return 1;
}

/** Every command a line names, whole, so that it runs when it is pasted in the koott-b folder. */
const NAMED = new RegExp(`(?<![\\w/.])copy\\.js (${Object.keys(COMMANDS).join('|')})(?![\\w-])`, 'g');
const pasted = (line, production) => String(line).replace(NAMED, `node scripts/database-copy/copy.js $1${production ? ' --allow-production' : ''}`);

async function run({ argv, env, out: print, Client, waitMs, slotMs, limit }) {
  const [name, ...rest] = argv;
  const out = (line) => print(pasted(line, rest.includes('--allow-production')));
  const command = Object.hasOwn(COMMANDS, name || '') ? COMMANDS[name] : null;
  if (!command) { out(`Say what to do: ${Object.keys(COMMANDS).join(', ')}. See the top of scripts/database-copy/copy.js`); return 2; }
  const wrong = rest.find((a) => a.startsWith('--') && a !== '--allow-production' && !command.flags?.test(a));
  if (wrong) { out(`unknown argument ${wrong}`); return 2; }
  const names = rest.filter((a) => !a.startsWith('--'));
  if (names.length > (command.words || 0)) { out(`${name} takes ${command.words || 'no'} name(s)`); return 2; }
  const refused = problems({ env, allowProduction: rest.includes('--allow-production'), needs: command.needs });
  if (refused.length) { refused.forEach((reason) => out(`Refusing: ${reason}`)); return 2; }

  const ctx = { env, argv: rest, out, Client, waitMs, slotMs, limit, log: env.COPY_LOG, old: null, fresh: null };
  try {
    for (const [side, setting, called] of [['old', 'OLD_DATABASE_URL', 'Old'], ['fresh', 'DATABASE_URL', 'New']]) {
      if (!command.needs.includes(setting) || (side === 'fresh' && rest.includes('--old-side-only'))) continue;
      out(`${called} side: ${describeTarget(env[setting])}`);
      try { ctx[side] = await connect(env[setting], { Client }); } catch (err) {
        if (!command.mayMiss && !(side === 'old' && rest.includes('--old-side-gone'))) throw err;
        out(`  ${safeError(err)}`);
      }
    }
    if (command.mayMiss && !ctx.old && !ctx.fresh) { out('PROBLEM. Neither database could be reached.'); return 2; }
    const said = command.after ? await siteWasOpened(ctx, name, command.after) : null;
    return said ?? await command.run(ctx);
  } catch (err) {
    out(`${name} did not finish: ${safeError(err)}`);
    return name === 'status' || name === 'compare' ? 2 : 1;
  } finally {
    await Promise.all([ctx.old, ctx.fresh].map((c) => c && leave(c)));
  }
}

module.exports = { run, pasted, COMMANDS };

if (require.main === module) {
  require('dotenv').config({ path: path.join(__dirname, '..', '..', '.env'), quiet: true });
  run({ argv: process.argv.slice(2), env: process.env, out: (line) => console.log(line) }).then((code) => process.exit(code));
}
