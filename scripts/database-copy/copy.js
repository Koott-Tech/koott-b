#!/usr/bin/env node
/**
 * The copy from the old database into the new one, by Postgres itself (story 2.1).
 * What to do when something is wrong: ANSWERS.md beside this file.
 *
 *   node scripts/database-copy/copy.js <command> [--allow-production]
 *
 *   status       how the copy is, and which answer to follow. Changes no row. Exit code 0 all is
 *                well, 1 somebody must look, 3 on its way, 2 it could not be looked at, 4 act now:
 *                the old side's disk holds too much for the copy, or for too long (waiting.js, LIMIT).
 *                Before that a line for a check that runs every five minutes: "Health: healthy", or
 *                "Health: problem: <the cause>" (health.js). Two limits of it can be set:
 *                --behind-minutes=5 and --held-percent=50, of what the old side may keep for the copy
 *                Its last line is for the alarm: {"event":"copy.behind","seconds":<n>}, how long the
 *                oldest change that has not arrived has waited, 0 when all arrived. It also grows
 *                while the copy is stopped or stuck. NO line when it is not known: a database is away,
 *                the slot is lost, or it is the first look while the copy is at work and holds the slot
 *                (BEHIND; from the second look on it is known, too little by the time between two looks at most), so let the alarm
 *                ring for some runs without a line, not for one. During the first load there is none either,
 *                so set the alarm once status says HEALTHY; and none after open, so take the alarm
 *                away before open. Rows that were skipped do not count: exit code 1 tells of them
 *   start        looks at both sides, closes the new side to other writes, starts the copy
 *   fill-in      gives copied rows the values only the new system has (fillIn.js)
 *   compare [t]  are the two sides the same? Its last line begins with the answer (report.js):
 *                  match               exit code 0: every value of every row, but for accepted differences
 *                  differ              exit code 1: the table, the id and the column of each
 *                  could not compare   exit code 2, with the reason. Never taken for one of the others
 *                Also while people book: a change still on its way is waited for. Without a table it is
 *                noted down on the new side, for open and for history
 *   accept t i c --reason="…" --by=<initials>   takes one difference as it is, until either side changes.
 *                c is the column, or '*' for a row only one side has or of a skipped transaction
 *   history      every whole comparison with its answer, how many clean days in a row, and whether all since the
 *                copy started are clean, which the switch asks for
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
 *                never reached the new side, unless --leave=<how many>, or --leave=all, gives them up. When
 *                back.js mark ran and the site is not open yet, it also asks for --end-short-way-back
 *   open         lets others write in the copied tables of the new side: at the switch, when the copy
 *                is stopped, everything is loaded and repaired, `compare` said match since, and the
 *                five rules are on (scripts/production-upgrade/rules.js --on). It names what is
 *                missing, and looks itself whether the old side is closed and whether anything came on the old side since the comparison
 *                (--old-side-gone --by=<initials> --seen="<what you saw>" when that database is gone: nobody then checks it). When back.js mark ran, the
 *                return feed must run by then (back.js start); without a mark it says that there is no way back
 *                After a way back ended here it needs the old database, closed and as it was then: the old system
 *                may have taken a booking. Only when that database was destroyed for good, and a person decided so:
 *                --old-side-destroyed --by=<initials> --seen="<what you saw>". Neither word is taken when a server
 *                answered: a wrong password or name is no lost database. mayOpen.js decides all of it
 *                Open before: the rows of the old side have the last word. --looked-at=<number> --by=<initials>: so
 *                many that are not the same there were looked at by a person. 0 when it names none and still refuses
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
const { NAME, problems, connect, leave, safeError, Say } = require('./sides');
const { describeTarget } = require('../migrate');

const BOTH = ['OLD_DATABASE_URL', 'DATABASE_URL'];
/** command → { needs, flags, words, run }. `words`: how many names it takes at most. `unnamed`: its output goes into logs and reports, so it does not say where the databases are. */
/**
 * Once the site was opened, the rows of the new side are its own bookings and payments. `after` says
 * what a command that brings the old side's version back, or takes rows away, does then: 'never', or
 * 'back', only with this flag: Koott goes back to the old system.
 */
const BACK = '--old-system-leads-again';
const COMMANDS = {
  status: { needs: BOTH, flags: /^--(behind-minutes|held-percent)=\d+$/, mayMiss: true, unnamed: true, run: status },
  start: { after: 'back', needs: [...BOTH, 'COPY_LOGIN_URL'], flags: /^--(yes|old-system-leads-again)$/, run: (c) => require('./start').start(c) },
  again: { after: 'back', needs: [...BOTH, 'COPY_LOGIN_URL'], flags: /^--(yes|old-system-leads-again)$/, run: (c) => require('./start').again(c) },
  stop: { needs: BOTH, run: (c) => require('./start').stop(c) },
  resume: { after: 'back', needs: BOTH, flags: /^--(yes|old-system-leads-again)$/, run: (c) => require('./start').resume(c) },
  remove: { needs: BOTH, flags: /^--(old-side-only|end-short-way-back|leave=(\d+|all))$/, run: (c) => require('./start').remove(c) },
  skip: { after: 'never', needs: BOTH, flags: /^--(yes|by)=\S+$/, run: (c) => require('./repair').skip(c) },
  repair: { after: 'never', needs: BOTH, flags: /^--(yes|by=\S+)$/, words: 2, run: (c) => require('./repair').repair(c) },
  'take-out': { after: 'never', needs: BOTH, flags: /^--(yes|by=\S+)$/, words: 2, run: (c) => require('./repair').takeOut(c) },
  'add-column': { needs: BOTH, words: 1, run: (c) => require('./repair').addColumn(c) },
  compare: { needs: BOTH, words: 1, mayMiss: true, unnamed: true, run: (c) => require('./report').compareCommand(c) },
  accept: { needs: BOTH, flags: /^--(reason=.+|by=\S+)$/, words: 3, unnamed: true, run: (c) => require('./report').acceptCommand(c) },
  history: { needs: ['DATABASE_URL'], unnamed: true, run: (c) => require('./report').historyCommand(c) },
  'fill-in': { after: 'never', needs: ['DATABASE_URL'], flags: /^--(last|file)$/, words: 1, run: (c) => require('./fillIn').fillIn(c) },
  open: { needs: BOTH, flags: /^--(old-side-gone|old-side-destroyed|looked-at=\d+|razorpay-holds=\S*|by=\S+|seen=.+)$/, run: async (ctx) => {
    const { old, fresh, argv, out } = ctx;
    const given = argv.find((a) => a.startsWith('--razorpay-holds='))?.slice(17);
    const held = given === undefined ? null : heldBy(argv, given); // refused before anything is opened
    if (!old) out('The old side cannot be reached, so whatever came there after the comparison is not known and not here.');
    const [by, seen] = ['--by=', '--seen='].map((w) => argv.find((a) => a.startsWith(w))?.slice(w.length).trim());
    const word = ['destroyed', 'gone'].find((w) => argv.includes(`--old-side-${w}`)) || null;
    const looked = argv.find((a) => a.startsWith('--looked-at='))?.slice(12);
    if (looked) require('./repair').whoOf(argv); // a name, or a refusal
    const { opened, counted, moved, before, says, noWayBack } = await require('./writes').open({ old, fresh, fault: ctx.oldFault, word, by, seen, lookedAt: looked ? Number(looked) : null, tell: (how) => out(`Is the old side closed? ${how}`) });
    out(opened ? `Open: ${opened} tables of the new side take writes again. ${counted} number counters looked at, ${moved.length} moved on${moved.length ? ` (${moved.join(', ')})` : ''}.` : `It was open already. Nothing was changed. The old side was not looked at. This looks whether it has rows of its own: node scripts/database-copy/back.js compare${argv.includes('--allow-production') ? ' --allow-production' : ''}`);
    if (noWayBack) out('NO WAY BACK: no return feed was marked, so what the site takes from now on does not reach the old system. ANSWERS.md, 21');
    says.forEach((line) => out(line));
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

async function status({ old, fresh, argv, out, log, waitMs, limit }) {
  const { look } = require('./state');
  const { words, exitCode } = require('./words');
  const { health, secondsBehind, limitsOf } = require('./health');
  const limits = limitsOf(argv);
  out('Looking. After a stop, or while the copy is stuck, this can take about 15 seconds.');
  const s = await look({ old, fresh, log, waitMs });
  s.opening = fresh && await require('./notes').opening(fresh);
  s.keptAside = s.opening && await require('./notes').keptAside(fresh);
  s.warning = await require('./waiting').warning({ old, s, limit });
  words(s).forEach((line) => out(line));
  if (fresh && (await require('./notes').noted(fresh)).returned) out('KEPT AS IT IS. A way back to the old system ended here after the site had been opened, so this database is not filled again. ANSWERS.md, 18');
  const seconds = await secondsBehind({ old, fresh, s });
  const code = exitCode(s);
  const is = health({ s, seconds, limits, attention: code === 1 });
  if (is) out(`Health: ${is.word}${is.cause ? `${is.word === 'problem' ? ':' : ','} ${is.cause}` : ''}`);
  if (seconds !== null) out(JSON.stringify({ event: 'copy.behind', seconds })); // read by the alarm (9.1), always the last line
  return is?.word === 'problem' && code !== 4 ? 1 : code;
}

/** Before a command of `after` while the site has its tables: null to go on, or an exit code. */
async function siteWasOpened({ old, fresh, argv, out }, name, after) {
  const { returned } = await require('./notes').noted(fresh);
  if (returned && after === 'back') {
    throw new Say(`a way back to the old system ended here on ${returned.moment} (UTC), after the site had been opened. So this database holds what the site took, and it is kept as it is: neither emptied nor filled again, also with ${BACK}. Nothing was changed. For another try: a freshly made database, set as DATABASE_URL, and copy.js start there. ANSWERS.md, 18`);
  }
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

/**
 * Slot, publication and login have one name each, and a subscription belongs to one database of the new server. So from
 * another database there, a command would see parts of a copy without its subscription, call them leftovers and take them away.
 */
async function goesElsewhere(fresh) {
  const { rows: [other] } = await fresh.query(`select d.datname as db, current_database() as here from pg_subscription s join pg_database d on d.oid = s.subdbid
    where s.subname = '${NAME}' and d.datname <> current_database()`);
  if (other) throw new Say(`the copy that stands on this server goes into ${other.db}, not into ${other.here}. Nothing was changed. This command has to be given there (on the beta: node deploy/release/task.js copy <command> ${other.db === 'koott_next' ? 'with' : 'without'} --next)`);
}

/** Every command a line names, whole, so that it runs when it is pasted in the koott-b folder. */
const NAMED = new RegExp(`(?<![\\w/.])(copy|back)\\.js (${Object.keys(COMMANDS).join('|')}|mark|held|put-back|end)(?![\\w-])`, 'g');
const pasted = (line, production) => String(line).replace(NAMED, `node scripts/database-copy/$1.js $2${production ? ' --allow-production' : ''}`);

/** `way`: another direction for compare and accept than the copy of story 2.1 (way.js). `passMs`: how long the copy may need. */
async function run({ argv, env, out: print, Client, waitMs, slotMs, limit, way, passMs }) {
  const [name, ...rest] = argv;
  const out = (line) => print(pasted(line, rest.includes('--allow-production')));
  const command = Object.hasOwn(COMMANDS, name || '') ? COMMANDS[name] : null;
  if (!command) { out(`Say what to do: ${Object.keys(COMMANDS).join(', ')}. See the top of scripts/database-copy/copy.js`); return 2; }
  const wrong = rest.find((a) => a.startsWith('--') && a !== '--allow-production' && !command.flags?.test(a));
  if (wrong) { out(`unknown argument ${wrong}`); return 2; }
  const names = rest.filter((a) => !a.startsWith('--'));
  if (names.length > (command.words || 0)) { out(`${name} takes ${command.words || 'no'} name(s)`); return 2; }
  const refused = problems({ env, allowProduction: rest.includes('--allow-production'), needs: command.needs });
  if (refused.length) { refused.forEach((reason) => out(`Refusing: ${reason}`)); if (name === 'compare') out('could not compare: the settings above'); return 2; }

  const ctx = { env, argv: rest, out, Client, waitMs, slotMs, limit, way, passMs, log: env.COPY_LOG, old: null, fresh: null };
  try {
    for (const [side, setting, called] of [['old', 'OLD_DATABASE_URL', 'Old'], ['fresh', 'DATABASE_URL', 'New']]) {
      if (!command.needs.includes(setting) || (side === 'fresh' && rest.includes('--old-side-only'))) continue;
      if (!command.unnamed) out(`${called} side: ${describeTarget(env[setting])}`);
      try { ctx[side] = await connect(env[setting], { Client }); } catch (err) {
        if (!command.mayMiss && !(side === 'old' && name === 'open')) throw err;
        if (side === 'old') ctx.oldFault = err; // whether a server answered decides what the word is worth: mayOpen.js
        out(`${command.unnamed ? `${called} side:` : ' '} ${safeError(err)}`);
      }
    }
    if (name === 'status' && !ctx.old && !ctx.fresh) { out('PROBLEM. Neither database could be reached.'); out('Health: problem: neither database could be reached'); return 2; }
    const said = command.after ? await siteWasOpened(ctx, name, command.after) : null;
    if (said === null && ctx.fresh) await goesElsewhere(ctx.fresh);
    return said ?? await command.run(ctx);
  } catch (err) {
    out(name === 'compare' ? `could not compare: ${require('./look').why(err)}` : `${name} did not finish: ${safeError(err)}`);
    return name === 'status' || name === 'compare' ? 2 : 1;
  } finally {
    await Promise.all([ctx.old, ctx.fresh].map((c) => c && leave(c)));
  }
}

module.exports = { run, pasted, COMMANDS };

if (require.main === module) {
  require('dotenv').config({ path: path.join(__dirname, '..', '..', '.env'), quiet: true });
  if (process.argv[2] === 'compare') {
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.once(signal, () => { console.log('could not compare: it was interrupted'); process.exit(2); });
  }
  run({ argv: process.argv.slice(2), env: process.env, out: (line) => console.log(line) }).then((code) => process.exit(code));
}
