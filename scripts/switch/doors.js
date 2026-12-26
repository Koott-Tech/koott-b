#!/usr/bin/env node
/**
 * The two doors of the switch (parallel AWS story 2.3; migration 0087): may koott-b take changes
 * (bookings), and may the worker run jobs (jobs)?
 *
 *   DATABASE_URL=… node scripts/switch/doors.js status [--programs=<how many API programs run>]
 *   DATABASE_URL=… node scripts/switch/doors.js bookings shut    pages can be read; every change by a client, a
 *                                                                therapist or staff is refused; Razorpay's
 *                                                                notices are sent back, to come again
 *   DATABASE_URL=… node scripts/switch/doors.js bookings open
 *   DATABASE_URL=… node scripts/switch/doors.js jobs shut        no job begins, but listing-refresh
 *   DATABASE_URL=… node scripts/switch/doors.js jobs open        refused while bookings are shut
 *   DATABASE_URL=… node scripts/switch/doors.js stopped <program> --by=<initials>   see below
 *   (each with --allow-production on production; DATABASE_URL also from .env)
 *
 * A turn counts at once for what begins later. AFTER SHUTTING, ASK status UNTIL IT ENDS WITH 0: then nothing
 * that began before is still under way. For bookings: every API program has said that it knows of the shut
 * door and has no change in hand (utils/switchDoors.js), and none is still making the links and messages
 * of a booking (session_work). That takes at least 12 seconds, and as long as the longest request and 10
 * seconds more; a program that was killed just before is waited for, 2 minutes. For jobs: no job holds its
 * lock, and no worker says that it runs one (jobs/lock.js). Work that a stopped program left lying is said, and does not count: the job booking-sweeper
 * finishes it, so on a return shut bookings first, and jobs when none is left.
 *
 * A PROGRAM THAT IS NOT HEARD OF ANY MORE while its line names a job or a change: it was killed, or it is
 * cut off from the database and works on. Nobody can tell from here, so after 2 minutes status ends with 2
 * and names it, for as long as it takes. A person stops that program, looks that no task of it runs, and says
 * so: `stopped <program> --by=<initials>`. It takes the one name status gives, never a part of it or two; each
 * start of a program has a new name. Who said it, when and of what is kept (switch_door_stopped) and status
 * shows it. If the program is heard of after all, it counts again.
 *
 * A program that cannot ask about the doors, or an older koott-b, takes changes and is not heard of. So give
 * the number that runs: with another number heard of, status ends with 1. Without --programs it ends with 2
 * when bookings are shut and none is heard of; --programs=0 says that none should be.
 *
 * Exit codes
 *   0   done, or it was so already; status: nothing is under way behind a shut door
 *   1   refused, nothing was changed; status: something is still under way, see its lines
 *   2   it cannot tell: no database, no migration 0087, or an error. A turn may then have been made:
 *       ask status. status: bookings are shut and no API program was heard of (see --programs), or a
 *       program with work in hand is not heard of any more (see stopped)
 * status ends with one line of JSON for the switch script (summary(), below). Nothing printed says who
 * anybody is.
 *
 * The first turn that shuts makes the row; until then there is none and both are open. Before the
 * switch: `jobs shut` and `bookings shut`, then the worker may start. MAKE THE ROW EARLY, on a quiet day before
 * (`jobs shut`, `jobs open`), if a worker runs already: a job that began when there was no row stands in no line
 * for up to 5 seconds. Should it lose its connection just then, status can end with 0 while it runs.
 */
const path = require('path');
const { describeTarget, refusals } = require('../migrate');
const { JOBS, LOCK_SPACE } = require('../../jobs/registry');

const USAGE = 'usage: node scripts/switch/doors.js status [--programs=<n>] | bookings open|shut | jobs open|shut | stopped <program> --by=<initials>   [--allow-production]';
/** An API program writes every 2 seconds, a worker with a job every 5. One not heard of for this long is not counted. */
const GONE_AFTER_S = 120;
/**
 * No program lets a change in later than 10 seconds after the shutting (GOOD_FOR_MS), and each has been heard
 * of by then. Before that nobody heard of proves nothing: with the first row the programs only begin to write.
 */
const KNOWN_AFTER_S = 12;
const MAKE_ROW = 'insert into public.switch_doors default values on conflict do nothing';
const ROW = 'select * from public.switch_doors';
const PROGRAM = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const BY = /^--by=([A-Za-z]{2,5})$/;

const india = (at) => (at ? `${new Date(at).toLocaleString('en-GB', { timeZone: 'Asia/Kolkata', hour12: false })} (India)` : null);

/** Everything status says, read only. */
async function summary(client, { programs: expected = null } = {}) {
  const { rows: [row] } = await client.query(`select *, bookings_since > clock_timestamp() - make_interval(secs => $1) as young from public.switch_doors`, [KNOWN_AFTER_S]);
  const { rows: lines } = await client.query(`select program, turn, busy, jobs, seen_at as heard, extract(epoch from clock_timestamp() - seen_at)::int as ago,
    seen_at <= clock_timestamp() - make_interval(secs => $1) as silent from public.switch_door_programs order by seen_at`, [GONE_AFTER_S]);
  const { rows: stopped } = await client.query('select program, jobs, busy, heard_at as heard, said_at as at, said_by as by from public.switch_door_stopped order by said_at');
  const programs = lines.filter((l) => l.turn !== null && !l.silent);
  // Such a line does not get too old: what it names may still go on, and be written when the database is back.
  const lost = lines.filter((l) => l.silent && (l.turn === null || l.busy > 0 || (row?.bookings === 'shut' && l.turn !== row.turn)))
    .map((l) => ({ program: l.program, kind: l.turn === null ? 'worker' : 'api', jobs: l.jobs, busy: l.busy, heard: l.heard, ago: l.ago }));
  const said = new Set(lines.flatMap((l) => l.jobs));
  // A program that works on a booking says so every few seconds (work_until); a line nobody took yet is young.
  const { rows: [work] } = await client.query(`select count(*) filter (where now)::int as "inHand", count(*) filter (where not now)::int as left
    from (select coalesce(work_until > now(), false) or created_at > now() - interval '2 minutes' as now from public.session_work where finished_at is null) w`);
  // A job holds pg_try_advisory_lock(space, key) from before it asks for the door until its end.
  const { rows: locks } = await client.query(`select objid::bigint as key from pg_locks where locktype = 'advisory' and granted and objsubid = 2
    and classid::bigint = $1 and database = (select oid from pg_database where datname = current_database())`, [LOCK_SPACE]);
  const holds = JOBS.filter((j) => j.live && locks.some((l) => Number(l.key) === (j.lockKey[1] >>> 0))).map((j) => j.name);
  const jobsNow = [...new Set([...holds, ...lines.filter((l) => !l.silent).flatMap((l) => l.jobs)])].sort();
  const running = [...new Set([...jobsNow, ...said])].sort();
  const waitsFor = row ? programs.filter((p) => p.turn !== row.turn || p.busy > 0).map((p) => ({ busy: p.busy, knows: p.turn === row.turn, ago: p.ago })) : [];
  const shut = row?.bookings === 'shut';
  const otherNumber = shut && expected !== null && programs.length !== expected;
  const noneHeard = shut && !row.young && expected === null && !programs.length;
  const lostBehind = lost.some((l) => row?.[l.kind === 'api' ? 'bookings' : 'jobs'] === 'shut');
  const bookingsUnderWay = shut && (row.young || otherNumber || waitsFor.length > 0 || work.inHand > 0);
  const jobsUnderWay = row?.jobs === 'shut' && running.length > 0;
  return {
    event: 'switch.doors', row: Boolean(row), bookings: row?.bookings || 'open', bookingsSince: row?.bookings_since || null, jobs: row?.jobs || 'open', jobsSince: row?.jobs_since || null,
    firstJobAt: row?.first_job_at || null, firstJob: row?.first_job || null, programs: programs.length, programsExpected: expected, cannotTell: noneHeard || lostBehind, noneHeard, lost, stopped, waitsFor, tooEarly: shut && row.young, workInHand: work.inHand, workLeft: work.left, jobsRunning: running, jobsNow,
    underWay: bookingsUnderWay || jobsUnderWay || lostBehind,
  };
}

async function status(client, out, programs) {
  const s = await summary(client, { programs });
  if (!s.row) out('There is no row: koott-b takes bookings and runs jobs as if there were no doors.');
  else {
    out(`Bookings: ${s.bookings.toUpperCase()} since ${india(s.bookingsSince)}`);
    out(`Jobs:     ${s.jobs.toUpperCase()} since ${india(s.jobsSince)}`);
    out(s.firstJobAt ? `A job HAS RUN since bookings last opened: the first was ${s.firstJob}, ${india(s.firstJobAt)}` : 'No job has run since bookings last opened.');
    out(`API programs heard of: ${s.programs}. Work after bookings: ${s.workInHand} in hand, ${s.workLeft} left lying. Jobs running now: ${s.jobsNow.join(', ') || 'none'}.`);
    if (s.bookings === 'shut') {
      if (s.tooEarly) out(`  too early to tell: shut less than ${KNOWN_AFTER_S} s ago, a program may not know it yet`);
      s.waitsFor.forEach((p) => out(`  still under way: a program ${p.knows ? 'knows of the shut door' : 'has not said that it knows of the shut door'}, ${p.busy} change(s) in hand, heard of ${p.ago} s ago`));
      if (s.workInHand) out(`  still under way: the links and messages of ${s.workInHand} booking(s) or move(s)`);
      if (s.workLeft) out(`  ${s.workLeft} booking(s) or move(s) wait for the job booking-sweeper to finish their links and messages. It does so only while the jobs door is open`);
      if (s.programsExpected !== null && s.programs !== s.programsExpected) out(`  not the number that should run: ${s.programs} heard of in the last 2 minutes, ${s.programsExpected} expected. One too few takes changes without knowing of the doors, or cannot reach the database`);
      if (s.noneHeard) out('  CANNOT TELL: no API program has been heard of in the last 2 minutes. One that runs all the same does not know of the doors. If none should run: status --programs=0');
    }
    if (s.jobs === 'shut' && s.jobsNow.length) out('  still under way: the jobs named above');
    s.lost.forEach((l) => {
      const what = l.kind === 'worker' ? `the worker ${l.program} ran ${l.jobs.join(', ')}` : `the API program ${l.program} had ${l.busy} change(s) in hand${l.busy ? '' : ' but does not know of the shut door'}`;
      out(`  CANNOT TELL: ${what} when it was last heard of, ${india(l.heard)}. It was killed, or it is cut off from the database and still works.`);
      out('    If the database was away a moment ago, ask status again in 10 seconds. If this line stays:');
      out(`    1. Stop that program: set the desired count of its service to 0 (${l.kind === 'worker' ? 'the worker; a single run: stop its task' : 'the API'}), and look that no task of it runs any more.`);
      out(`    2. Then say so, with your own initials for AB:  doors.js stopped ${l.program} --by=AB`);
    });
  }
  s.stopped.forEach((p) => out(`Said to be stopped, by ${p.by}, ${india(p.at)}: ${p.program} (${p.jobs.length ? `ran ${p.jobs.join(', ')}` : `${p.busy} change(s) in hand`}, last heard of ${india(p.heard)})`));
  out(JSON.stringify(s));
  if (s.cannotTell) return 2;
  return s.underWay ? 1 : 0;
}

/** Tables the database itself still keeps shut (0077): a program would take a booking and fail in it. */
async function stillClosed(client) {
  const { rows: [{ n }] } = await client.query("select count(*)::int as n from pg_trigger where tgname = 'copy_refuses_writes' and not tgisinternal and tgenabled <> 'D'");
  return n;
}

async function turn(client, door, to, out) {
  await client.query('begin');
  try {
    await client.query("set local lock_timeout = '10s'");
    if (to === 'shut') await client.query(MAKE_ROW);
    const { rows: [row] } = await client.query(`${ROW} for update`);
    const no = async (text) => { await client.query('rollback'); out(`Refusing: ${text} Nothing was changed.`); return 1; };
    if (to === 'open' && door === 'jobs' && row?.bookings === 'shut') return await no('bookings are shut. A job could send or refund something that no way back recalls. First: doors.js bookings open.');
    if (to === 'open' && door === 'bookings') {
      const closed = await stillClosed(client);
      if (closed) return await no(`${closed} tables are still closed for everyone but the copy. First: scripts/database-copy/copy.js open.`);
    }
    if (!row) { await client.query('commit'); out(`There is no row, so ${door} are open already. Nothing was changed.`); return 0; }
    const isNew = row.turn === 1 && row.bookings === 'open' && row.jobs === 'open';
    if (row[door] === to) { await client.query('commit'); out(`The ${door} door was ${to} already, since ${india(row[`${door}_since`])}. Nothing was changed.`); return 0; }
    const { rows: [now] } = door === 'bookings'
      ? await client.query(`update public.switch_doors set bookings = $1, bookings_since = clock_timestamp(), turn = turn + 1,
          first_job_at = case when $1 = 'open' then null else first_job_at end, first_job = case when $1 = 'open' then null else first_job end returning *`, [to])
      : await client.query('update public.switch_doors set jobs = $1, jobs_since = clock_timestamp() returning *', [to]);
    // Old lines that name nothing. The others stay (summary(): lost).
    if (door === 'bookings') await client.query("delete from public.switch_door_programs where seen_at < now() - make_interval(secs => $1) and busy = 0 and jobs = '{}'", [GONE_AFTER_S]);
    await client.query('commit');
    out(`The ${door} door is ${to.toUpperCase()} now, ${india(now[`${door}_since`])}. Before: ${isNew ? 'no doors, all was open' : `${row[door]} since ${india(row[`${door}_since`])}`}.`);
    if (door === 'bookings' && to === 'open' && row.first_job_at) out(`Forgotten with this: the first job after the opening before, ${row.first_job}, ${india(row.first_job_at)}.`);
    if (to === 'shut') out('What began before may still be under way: doors.js status, until it ends with 0.');
    if (now.bookings === 'shut' && now.jobs === 'open') out('The jobs door is still open: doors.js jobs shut');
    if (door === 'bookings' && to === 'open') out(now.jobs === 'shut' ? 'The jobs are still held back: doors.js jobs open, when all is checked.' : 'The jobs door is open too.');
    return 0;
  } catch (err) {
    await client.query('rollback').catch(() => {});
    throw err;
  }
}

/** A person says that one program, which is not heard of any more, is stopped. Its line goes, the word stays. */
async function stopped(client, program, by, out) {
  const { rows: [line] } = await client.query(`with gone as (delete from public.switch_door_programs where program = $1 and seen_at <= clock_timestamp() - make_interval(secs => $2) returning *)
    insert into public.switch_door_stopped (program, jobs, busy, heard_at, said_by) select program, jobs, busy, seen_at, $3 from gone returning *`, [program, GONE_AFTER_S, by]);
  if (line) {
    out(`Noted: ${program} is stopped, says ${by}, ${india(line.said_at)}. It ${line.jobs.length ? `ran ${line.jobs.join(', ')}` : `had ${line.busy} change(s) in hand`}. This is said of no other program. Now: doors.js status`);
    return 0;
  }
  const { rows: [there] } = await client.query('select extract(epoch from clock_timestamp() - seen_at)::int as ago from public.switch_door_programs where program = $1', [program]);
  out(there ? `Refusing: ${program} was heard of ${there.ago} s ago, so it may well run. Stop it, and say so when status calls it CANNOT TELL (after ${GONE_AFTER_S} s). Nothing was changed.`
    : `Refusing: no line has the name ${program}. Take the name from doors.js status. Nothing was changed.`);
  return 1;
}

async function run({ argv, env, out = console.log, Client = require('pg').Client }) {
  const number = /^--programs=(\d{1,3})$/;
  const given = argv.filter((a) => number.test(a));
  const by = argv.filter((a) => BY.test(a));
  const words = argv.filter((a) => a !== '--allow-production' && !number.test(a) && !BY.test(a));
  const [door, to] = words;
  const known = door === 'stopped' ? words.length === 2 && PROGRAM.test(to) && by.length === 1 && !given.length : !by.length && ((words.length === 1 && door === 'status' && given.length < 2) || (!given.length && words.length === 2 && ['bookings', 'jobs'].includes(door) && ['open', 'shut'].includes(to)));
  if (!known) { out(USAGE); return 1; }
  if (!env.DATABASE_URL) { out('DATABASE_URL is not set.'); return 2; }
  out(`Target: ${describeTarget(env.DATABASE_URL)}`);
  const refused = refusals({ connectionString: env.DATABASE_URL, allowProduction: argv.includes('--allow-production'), source: env });
  if (refused.length) { refused.forEach((reason) => out(`Refusing: ${reason}`)); return 1; }
  const client = new Client({ connectionString: env.DATABASE_URL, application_name: 'koott-doors', connectionTimeoutMillis: 10000, query_timeout: 30000 });
  client.on('error', () => {});
  try {
    await client.connect();
    if (door === 'stopped') return await stopped(client, to, BY.exec(by[0])[1], out);
    return door === 'status' ? await status(client, out, given.length ? Number(number.exec(given[0])[1]) : null) : await turn(client, door, to, out);
  } catch (err) {
    out(err.code === '42P01' ? 'CANNOT TELL: migration 0087 has not run on this database: node scripts/migrate.js' : `CANNOT TELL: ${err.code || err.message}. A door may have been turned: doors.js status`);
    return 2;
  } finally {
    await client.end().catch(() => {});
  }
}

module.exports = { run, summary, turn, GONE_AFTER_S };

if (require.main === module) {
  require('dotenv').config({ path: path.join(__dirname, '..', '..', '.env'), quiet: true });
  run({ argv: process.argv.slice(2), env: process.env }).then((code) => { process.exitCode = code; });
}
