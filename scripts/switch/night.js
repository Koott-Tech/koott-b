#!/usr/bin/env node
/**
 * Switch night, step by step, and the way back (story 2.3). One command for each step, one step at a time.
 *
 *   node scripts/switch/night.js                      where we are, what is next, and what to type. Changes nothing
 *   node scripts/switch/night.js <step> [--word=…]    does that step. Refused when it is not the next one
 *   node scripts/switch/night.js go-back --yes=…      before the opening, at any moment: back to the old system
 *   node scripts/switch/night.js back-pause …         after the opening: the first step of the return
 *   node scripts/switch/night.js stay --yes=…         a return was begun and is not wanted: the new system goes on
 *   node scripts/switch/night.js again-look --yes=…   after the end of a return, when the old program does not start
 *                                                     (from there too back-remove, back-open-old or back-pause lead to the old one)
 *     each with --allow-production on production
 *
 * Exit code: 0 done; 1 not done, the lines say why and what to do; 2 it cannot tell. After 1 and 2, and when a step
 * was cut off at any moment: type the same command again.
 *
 * It asks nothing while it runs, so it can be a one-off task inside the closed network. What it knows it reads from the
 * two databases (nightState.js); the steps stand in nightSteps.js. Only one step runs at a time, whoever types it.
 *
 * At every moment one of go-back and back-pause is open: which, openedToAll() alone says. A word that gives something up
 * counts only when the step has said before what is lost (nightSteps.js, givesUp).
 *
 * Settings: those of the programs it calls: OLD_DATABASE_URL, DATABASE_URL, BACK_LOGIN_URL, FRESH_DATABASE_URL,
 * STORAGE_MODE, and for payments.js, repair-bookings.js and new-load.js the settings of the jobs. Printed are only
 * counts, ids and moments.
 */
const path = require('path');
const { problems, connect, leave, safeError, hosted, Say } = require('../database-copy/sides');
const { describeTarget } = require('../migrate');
const { koottEnv } = require('../../config/env');
const { MAKE, read, positionOf, openedToAll, wasOpened, openedByStep, last, begin, finish } = require('./nightState');
const { STEPS, ASIDE, TO_ZERO } = require('./nightSteps');

const ME = 'node scripts/switch/night.js';
/** People who type these steps do not know this word, so its first mention on each screen says what it is. */
const SENDER = /(?<![-\w])((?:the|no) sender)\b(?!['’])/i;
const WHAT_IT_IS = ' (a small program at Amazon that brings what the new system writes to the old database)';
const LOCK = "hashtextextended('koott switch night', 0)";
const TIMES = { again: 3000, quiet: 3 * 60e3, arrive: 10 * 60e3 };
/** The programs with the checks. Loaded when they are needed: some read their settings while they load. */
const PIECES = {
  copy: () => require('../database-copy/copy').run, back: () => require('../database-copy/back').run,
  doors: () => require('./doors').run, payments: () => require('./payments').run,
  rules: () => require('../production-upgrade/rules').run, check: () => require('../production-upgrade/check').run, times: () => require('../production-upgrade/times').run,
  newLoad: () => require('../wix-backup/new-load').run, repair: () => require('../repair-bookings').run, oldSide: () => require('./old-side').run,
  shown: () => async ({ out }) => { const { code, said } = await require('../release-task').shown(); said.split('\n').forEach((l) => out(l)); return code; },
};
/** Between the end of the feed and the old system at work both are down: here the way forward again is named. */
const AFTER_END = ['back-remove', 'back-open-old'];
const [LOOK, PAUSE] = ['again-look', 'back-pause'].map((n) => STEPS.find((s) => s.name === n));
const [GO_BACK, STAY] = ASIDE;
const NAMES = { oldSide: 'switch/old-side.js', copy: 'database-copy/copy.js', back: 'database-copy/back.js', doors: 'switch/doors.js', payments: 'switch/payments.js', rules: 'production-upgrade/rules.js', check: 'production-upgrade/check.js', times: 'production-upgrade/times.js', newLoad: 'wix-backup/new-load.js', repair: 'repair-bookings.js', shown: 'release-task.js shown' };

const india = (at) => new Date(at).toLocaleTimeString('en-GB', { timeZone: 'Asia/Kolkata', hour12: false });
const long = (s) => (s < 90 ? `${s < 10 ? s.toFixed(1) : Math.round(s)} s` : `${Math.floor(s / 60)} min ${Math.round(s % 60)} s`);

/** Words of a command line: { words } or { wrong }. */
function wordsOf(step, argv) {
  const known = { ...step.needs, ...step.may, ...(step.yes && { yes: { form: new RegExp(`^${step.yes}$`) } }) };
  const words = {};
  for (const a of argv) {
    const [, name, value] = /^--([a-z-]+)(?:=(.*))?$/s.exec(a) || [];
    const word = Object.hasOwn(known, name || '') ? known[name] : null;
    if (!word) return { wrong: `unknown argument ${a.split('=')[0].replace(/\d/g, '#')}` }; // never its value: it may be somebody's number
    if (word.form ? !word.form.test(value ?? '') : value !== undefined) return { wrong: name === 'yes' ? `the word behind --yes= is not the one of this step` : `--${name}${word.form ? '= has not the form it needs' : ' takes nothing behind it'}` };
    if (word.many) (words[name] ||= []).push(value);
    else if (name in words) return { wrong: `--${name} is there twice` };
    else words[name] = word.form ? value : true;
  }
  return { words };
}
/** The words it needs here: always, and as things stand (`also`). */
const needed = (step, f) => ({ ...step.needs, ...Object.fromEntries(((f && step.also?.(f)) || []).map((n) => [n, step.may[n]])) });
/** The whole line a person types. */
function typed(step, production, f = null) {
  const word = (name, w) => ` --${name}=${w.show}`;
  return `${ME} ${step.name}${Object.entries(needed(step, f)).map(([n, w]) => word(n, w)).join('')}${(step.typed || []).map((n) => word(n, step.may[n])).join('')}${step.yes ? ` --yes=${step.yes}` : ''}${production ? ' --allow-production' : ''}`;
}

function showNext(c, step) {
  const { out } = c;
  const hand = (typeof step.hand === 'function' ? step.hand(c) : step.hand) || [];
  out('');
  out(`NEXT: ${step.name}. ${step.what}`);
  if (hand.length) { out('By hand first:'); hand.forEach((l) => out(`  - ${l}`)); }
  Object.entries(needed(step, c.facts)).forEach(([n, w]) => out(`--${n}: ${w.why}.`));
  if (step.yes) out('It cannot simply be taken back. So it has a word of its own, and needs the yes of the person who decides.');
  const line = typed(step, c.production, c.facts);
  out(`Then type${/=AB\b/.test(line) ? ', with your own initials for AB' : ''}:`);
  out(`  ${line}`);
}

function showPosition(c, { short = false } = {}) {
  const { out, facts: f, position: p } = c;
  const says = { there: 'the switch, from the old system to the new one', back: 'the return to the old system, after the opening', again: 'the new system opens again, after a return whose old program did not start', 'going back': 'the simple way back, begun and not finished', over: 'this database is not used any more' }[p.way];
  if (!short) {
    out(`Where we are: ${says}`);
    out(`Stage: ${f.stage ? `${f.stage.stage}, since ${india(f.stage.since)} (India)` : 'none yet'}. Old database: ${f.oldWrites === null ? 'closed for writing' : c.old ? 'takes writes' : 'COULD NOT BE REACHED'}. Doors: ${f.doors ? `bookings ${f.doors.bookings}, jobs ${f.doors.jobs}` : 'none yet'}.`);
    for (const { step, done, row, stale } of p.steps) {
      const tried = p.rows.filter((r) => r.step === step.name);
      const seconds = tried.reduce((n, r) => n + (r.ended_at ? (r.ended_at - r.began_at) / 1000 : 0), 0);
      const lastTry = tried.at(-1);
      const state = done ? `done   ${india(row.ended_at)}  ${long(seconds)}${tried.length > 1 ? `, in ${tried.length} tries` : ''}`
        : stale ? 'AGAIN  it was done, and something before it or in the databases has changed since'
          : lastTry ? `${lastTry.ended_at ? 'NOT DONE' : c.running === undefined ? 'CUT OFF or still running' : c.running && p.rows.findLast((r) => !r.ended_at) === lastTry ? 'STILL RUNNING' : 'CUT OFF, type it again'}, begun ${india(lastTry.began_at)}` : '-';
      out(`  ${step.name.padEnd(14)} ${state}`);
    }
  }
  if (f.over) {
    out('');
    out(`FINISHED HERE: ${f.over}.`);
    if (f.notes.returned) out(`Only when the old system is not in use yet, because the return was ended by hand: ${typed(PAUSE, c.production)}`);
    return;
  }
  // Half of what is known comes from the old side. What needs nothing of it is named all the same.
  if (!c.old && !p.next?.withoutOld) {
    out('');
    out('CANNOT TELL what is next: the old database could not be reached. Look at its page at Supabase, and at OLD_DATABASE_URL. Then type this again. Until then nothing is changed.');
    if (openedToAll(f) && f.gate.on.length) out('Only when its page says that the old database is gone for good, and Koott stays with the new system: no step here goes on without it. The person who decides reads ANSWERS.md, 14: copy.js open --old-side-gone --by=<initials> --seen="<what you saw>" (after a return --old-side-destroyed), then node scripts/switch/doors.js bookings open, and jobs open.');
    oldIsAway(c);
    if (openedToAll(f) && p.way !== 'back') out(`When something is wrong with the new system, this works without it: ${typed(PAUSE, c.production)}`);
    return;
  }
  if (p.way === 'there' && f.doors?.bookings === 'open' && p.rows.some((r) => r.step === 'prepare' && r.code === 0) && !wasOpened(f) && !openedByStep(f)) {
    out('');
    out(`Bookings are open, and not by the step open, so nobody has asked what that step asks. The way back to it: node scripts/switch/doors.js bookings shut${c.production ? ' --allow-production' : ''}   Then type this again.`);
  }
  if (p.stuck) { const back = openedToAll(f) ? PAUSE : GO_BACK; out(''); out(`STOP: ${p.stuck}.${back === GO_BACK ? ' Another try begins after:' : ' The way to the old system:'}`); showNext(c, back); return; }
  if (p.way === 'going back') { showNext(c, GO_BACK); return; }
  if (!p.next) {
    out('');
    if (p.way === 'back') { out('The return is done. This database is kept as it is; another switch begins with a freshly made one.'); return; }
    out('The switch is done. Every day: node scripts/database-copy/back.js status');
    out(`If Koott has to go back: ${typed(PAUSE, c.production)}`);
    out('Only when Koott stays for good, after the 14 days, and the CEO and founder have said so: node scripts/database-copy/back.js end --never-going-back. After that nothing leads back.');
    return;
  }
  showNext(c, p.next);
  otherWays(c);
}

/** After a return: has the new way back begun, or has the new system its tables again? Until then the old system is only to be opened. */
const newFeed = (f) => Boolean(f.notes.back_marked || f.feed || !f.gate.on.length);
const asReturn = (c) => positionOf(c.facts, STEPS, 'back');
/** Rows there may be the old system's, or it was open already: then the new system never opens again here (mayOpen.js). */
const mayLook = (f) => !['open', 'unsure'].includes(f.notes.returned?.old_was);

/**
 * A return without the old database: until back-stopped the steps go on, and stay cannot look whether the old side is
 * closed and what it took. By hand the new system may be opened only where its tables are its own and `open` had asked everything.
 */
function oldIsAway(c) {
  const { out, facts: f, position: p } = c;
  if (c.old || p.way !== 'back' || !p.next) return;
  const door = (name) => `node scripts/switch/doors.js ${name} open${c.production ? ' --allow-production' : ''}`;
  out(`The old database does not answer. Wait until it does, then type the same again.${p.next.withoutOld ? ` The step ${p.next.name} works without it, and so do the others until back-stopped.` : ''}`);
  out(f.doors?.bookings === 'open' ? `Bookings are open on the new system, by hand. When the old database answers again: ${typed(STAY, c.production)}` : 'Until then the new system stays paused: nobody can book, and nothing that was booked is lost. If it lasts, the CEO and founder decide.');
  const no = !wasOpened(f) ? 'it was never opened by the step open, so nobody has asked what that step asks' : f.notes.returned || f.gate.on.length ? 'its tables are closed, so nobody could book there, and it may hold the old texts' : null;
  if (no) out(`Do NOT open the new system by hand: ${no}.`);
  else if (f.doors?.bookings !== 'open') out(`They may open the new system by hand, and only when nobody has opened the old database or started the old program since the pause. The API runs at AWS, then: ${door('bookings')}   and with the jobs running: ${door('jobs')}   When the old database answers again, the step stay looks at what nobody can look at now.`);
}

/** Every other way that is open from here. Also said after a step that failed. */
function otherWays(c) {
  const { out, facts: f, position: p } = c;
  const line = (step) => typed(step, c.production);
  oldIsAway(c);
  if (c.old && p.way === 'back' && AFTER_END.includes(p.next?.name) && mayLook(f)) out(`Only when the old program does not start, and nothing was booked there: ${line(LOOK)}`);
  if (c.old && p.way === 'back' && p.next && !STAY.refuse(c)) out(`Not back after all: ${line(STAY)}`);
  if (p.way === 'there' && openedToAll(f)) out(`Something is wrong with the new system: ${line(PAUSE)}`);
  else if (p.way === 'there' && p.rows.length) out(`Something is wrong and cannot be put right: ${f.opening || p.rows.some((r) => r.step === 'programs') ? `first ${TO_ZERO}. Then: ` : ''}${line(GO_BACK)}`);
  if (p.way === 'again') out(`To the old system after all: ${line(newFeed(f) ? PAUSE : asReturn(c).next || PAUSE)}`);
}

/** Why this step may not run now, in words; or { already: true }. */
function mayRun(c, step) {
  const { facts: f, position: p } = c;
  if (!c.old && !step.withoutOld) return { why: 'the old database could not be reached, so nobody can tell where we are', code: 2 };
  if (ASIDE.includes(step)) {
    if (p.way === 'over' && step.name === 'go-back') return { why: f.over };
    const why = step.refuse(c);
    return why ? { why } : null;
  }
  const forward = STAY.refuse(c) ? `It goes on step by step: night.js ${p.next?.name}` : 'Forward again: night.js stay';
  if (p.way === 'over') return step === PAUSE && f.notes.returned ? null : { why: f.over };
  if (p.way === 'going back') return { why: 'the way back was begun and is not finished. First: night.js go-back' };
  if (step === LOOK) {
    if (p.way === 'back' && last(p.rows, 'back-end')) return null;
    if (p.way !== 'again') return { why: `no return has ended here.${p.way === 'back' ? ` ${forward}` : ''}` };
  }
  if (step.way === 'back' && p.way === 'again') {
    if (newFeed(f)) return step === PAUSE ? null : { why: 'a new way back has begun here. To the old system it goes from its beginning: night.js back-pause' };
    // Nothing begins anew: the return that ended here goes on to its last steps.
    const as = asReturn(c);
    if (as.next === step && AFTER_END.includes(step.name)) { c.position = as; return null; }
    return { why: `the return ended here already. To the old system: night.js ${as.next?.name}` };
  }
  if (p.way === 'back' && !p.next && step.way !== 'back') return { why: 'a way back ended here after the opening, so this database is kept as it is and not used any more. Another switch begins with a freshly made one' };
  if (step === PAUSE && p.way === 'there') return openedToAll(f) ? null : { why: 'the new system was not opened yet. Before the opening the way back is: night.js go-back' };
  if (step.way !== p.way) return { why: p.way === 'again' ? 'the new system opens again after a return: only the steps that begin with again- lead on' : p.way === 'back' ? `a return has begun. ${forward}` : 'no return has begun. It begins with: night.js back-pause' };
  if (p.stuck) return { why: p.stuck };
  const at = p.steps.find((s) => s.step === step);
  if (at.done && !step.repeat) return { already: at.row };
  if (at.done || p.next === step) return null;
  return { why: `it is not its turn. First: ${p.next.name}` };
}

/** `pieces`, `times`, `fetch`, `now`, `sleep`, `at`: for the proofs. `at(moment)` is told of every moment a kill could hit. */
async function run({ argv, env, out: print, Client, pieces = {}, times = {}, fetch = globalThis.fetch, now = Date.now, sleep = (ms) => new Promise((r) => { setTimeout(r, ms); }), readReport, at = () => {} }) {
  const production = argv.includes('--allow-production');
  let told = false;
  const out = (line) => {
    const first = !told && !line.startsWith('    ') && SENDER.test(line); // four spaces: the words of another program, or lines to paste
    told ||= first;
    print(first ? line.replace(SENDER, `$1${WHAT_IT_IS}`) : line);
  };
  const rest = argv.filter((a) => a !== '--allow-production');
  const name = rest[0] || '';
  const step = [...STEPS, ...ASIDE].find((s) => s.name === name);
  if (name && !step) { out(`There is no step ${name}. ${ME}   without a word says what is next.`); return 1; }
  const { words, wrong } = step ? wordsOf(step, rest.slice(1)) : { words: {} };
  if (wrong) { out(`Nothing was done: ${wrong}. It is typed like this:`); out(`  ${typed(step, production)}`); return 1; }
  const refused = problems({ env, allowProduction: production, needs: ['OLD_DATABASE_URL', 'DATABASE_URL', 'BACK_LOGIN_URL'] });
  if (refused.length) { refused.forEach((r) => out(`Refusing: ${r}`)); return 2; }

  const target = koottEnv(env) || 'local';
  const c = {
    env, out, words, step: name, Client, now, sleep, fetch, production: target === 'production', isHosted: hosted(env, ['OLD_DATABASE_URL', 'DATABASE_URL']).length > 0, times: { ...TIMES, ...times }, said: {}, old: null, fresh: null,
    target: `--target ${target}${target === 'production' ? ' --approve LOAD-NEW-PRODUCTION' : ''}`,
    readReport: readReport || (async (dir, file) => require('../file-copy/papers').openPapers({ dir, stores: '', inImage: false }).named(file)),
  };
  /** Runs one of the programs and keeps what it says: { code, lines, text }. Nothing goes on when our lock is gone. */
  c.ask = async (piece, args, more = {}) => {
    const lines = [];
    const load = piece === 'newLoad';
    const its = { ...env, ...more };
    await at(`${name}:before ${piece} ${args[0] || ''}`.trim());
    const code = await (pieces[piece] || PIECES[piece]())({ argv: [...args, ...(load ? c.target.split(' ') : production ? ['--allow-production'] : [])], env: its, out: (l) => lines.push(String(l)), ...(Client && { Client }) });
    await at(`${name}:after ${piece} ${args[0] || ''}`.trim());
    await c.fresh.query('select 1'); // the connection that holds the lock
    return { code, lines, text: lines.join('\n'), called: `${NAMES[piece]} ${args.join(' ')}`.trim() };
  };
  /** This command once more, with these words too. */
  c.line = (more) => `${ME} ${name}${Object.entries({ ...words, ...more }).flatMap(([n, v]) => [v].flat().map((x) => (x === true ? ` --${n}` : ` --${n}=${x}`))).join('')}${production ? ' --allow-production' : ''}`;
  c.moment = (what) => at(`${name}:${what}`);
  c.show = (r) => { out(`  ${r.called}   (exit code ${r.code})`); r.lines.forEach((l) => out(`    ${l}`)); };
  c.call = async (...a) => { const r = await c.ask(...a); c.show(r); return r; };

  let row = null;
  let locked = false;
  try {
    out(`Old side: ${describeTarget(env.OLD_DATABASE_URL)}`);
    out(`New side: ${describeTarget(env.DATABASE_URL)}`);
    try { c.old = await connect(env.OLD_DATABASE_URL, { Client }); } catch (err) { out(`Old side: ${safeError(err)}`); }
    c.fresh = await connect(env.DATABASE_URL, { Client });
    if (!(await require('../production-upgrade/command').isUpgraded(c.fresh))) throw new Say('DATABASE_URL is not the new database of the switch: it did not start as production\'s structure');
    const look = async () => { c.facts = await read(c); c.position = positionOf(c.facts, STEPS); };
    if (!step) {
      await look();
      c.running = (await c.fresh.query(`select 1 from pg_locks where locktype = 'advisory' and granted and objsubid = 1 and database = (select oid from pg_database where datname = current_database())
        and ((classid::bigint << 32) | objid::bigint) = ${LOCK}`)).rows.length > 0;
      showPosition(c);
      return c.old ? 0 : 2;
    }

    // A task whose machine is gone gives the lock free within a minute.
    await c.fresh.query("select set_config('tcp_keepalives_idle', '20', false), set_config('tcp_keepalives_interval', '5', false), set_config('tcp_keepalives_count', '4', false)");
    locked = (await c.fresh.query(`select pg_try_advisory_lock(${LOCK}) as mine`)).rows[0].mine;
    await look();
    if (!locked) {
      const other = c.facts.rows.findLast((r) => !r.ended_at);
      out(`Nothing was done: somebody else runs ${other ? `the step ${other.step}, since ${india(other.began_at)} (India)` : 'a step'} at this moment. Wait for it. If that task is gone, this one can begin after a minute.`);
      return 1;
    }
    const no = mayRun(c, step);
    if (no?.already) { out(`${step.name} was done at ${india(no.already.ended_at)} (India), and still holds. Nothing was changed.`); showPosition(c, { short: true }); return 0; }
    if (no) { out(`Nothing was done: ${no.why}.`); showPosition(c, { short: true }); return no.code || 1; }
    const lacks = [...Object.keys(needed(step, c.facts)).filter((n) => !(n in words)), ...(step.yes && !words.yes ? ['yes'] : [])];
    if (lacks.length) { out(`Nothing was done: ${lacks.map((n) => `--${n}=`).join(' and ')} is missing.`); showNext(c, step); return 1; }

    await c.fresh.query(MAKE);
    row = await begin(c.fresh, step.name);
    if (Object.keys(words).length) c.said.typed = words; // who said what: initials and roles, never a name or a whole number
    c.remember = async (what) => { Object.assign(c.said, what); await c.fresh.query('update production_upgrade.switch_steps set said = $2 where id = $1', [row.id, JSON.stringify(c.said)]); await c.moment(`remembered ${Object.keys(what)}`); };
    await at(`${name}:begun`);
    out(`${step.name.toUpperCase()}: ${step.what}. Begun ${india(row.began_at)} (India)`);
    const code = await step.run(c);
    await at(`${name}:ran`);
    const seconds = await finish(c.fresh, row.id, code, c.said);
    row = null;
    out('');
    out(`${{ 0: 'DONE', 1: 'NOT DONE', 2: 'CANNOT TELL' }[code]}: ${step.name}, ${long(seconds)}`);
    if (code !== 0) out('Type the same command again when the reason above is gone.');
    // Which ways are open now. When that cannot be read, the step has ended all the same.
    try { await look(); if (code === 0) showPosition(c, { short: true }); else otherWays(c); } catch (err) { out(`What is next could not be read: ${safeError(err)}. Type: ${ME}`); }
    return code;
  } catch (err) {
    out(`CANNOT TELL: ${safeError(err)}. ${row ? 'The step was begun, and may have done a part. Type the same command again.' : 'Nothing was done.'}`);
    if (row) await finish(c.fresh, row.id, 2, c.said).catch(() => {});
    if (c.position) otherWays(c); // as it was before the step: a return is open whatever failed
    return 2;
  } finally {
    await Promise.all([c.old, c.fresh].map((x) => x && leave(x)));
  }
}

module.exports = { run, wordsOf, typed, mayRun, showPosition, LOCK };

if (require.main === module) {
  require('dotenv').config({ path: path.join(__dirname, '..', '..', '.env'), quiet: true });
  process.env.LOG_LEVEL = 'silent'; // the services some programs use tell more than ids
  run({ argv: process.argv.slice(2), env: process.env, out: (line) => console.log(line) }).then((code) => { process.stdout.write('', () => process.exit(code)); });
}
