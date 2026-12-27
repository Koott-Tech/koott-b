/**
 * Where the night stands (story 2.3), for night.js. Read from the two databases each time, never from a file:
 *
 *   production_upgrade.switch_steps   in the new database: one row for each attempt of a step, with its beginning,
 *                                     its end and its exit code. No end: it was cut off, or it still runs
 *   production_upgrade.switch_stage   which system leads, for scripts/file-copy/stage.js too
 *   and what the pieces themselves leave: the copy's notes, the doors, the five rules, whether the old side is closed
 *
 *   read({ old, fresh })      everything as it is now. Writes nothing
 *   positionOf(facts, steps)  { way, steps: [{ step, done, row }], next, stuck }. Pure
 *
 * A step counts as done when its last attempt ended with 0, after the step before it, AND the databases still show
 * it: whoever lets the copy go on by hand is sent back to the step that stops it.
 */
const notes = require('../database-copy/notes');
const { takesWrites } = require('../database-copy/waiting');
const { differed } = require('../database-copy/history');
const { gate } = require('../database-copy/writes');
const { BACK, TABLES } = require('../database-copy/sides');
const { readNew } = require('../database-copy/state');
const rules = require('../production-upgrade/rules');

const MAKE = `create table if not exists production_upgrade.switch_stage (
    stage text not null, since timestamptz not null default clock_timestamp());
  create table if not exists production_upgrade.switch_steps (
    id bigint generated always as identity primary key, step text not null, began_at timestamptz not null default clock_timestamp(),
    ended_at timestamptz, code int, said jsonb not null default '{}')`;

const has = async (client, table) => (await client.query('select to_regclass($1) is not null as yes', [table])).rows[0].yes;

/** The attempts of this night, oldest first. A way back before the opening ends one night; the next begins after it. */
async function attempts(fresh) {
  if (!(await has(fresh, 'production_upgrade.switch_steps'))) return { rows: [], over: null };
  const { rows } = await fresh.query('select id::int as id, step, began_at, ended_at, code, said from production_upgrade.switch_steps order by id');
  const end = rows.findLastIndex((r) => r.step === 'go-back' && r.code === 0);
  // Another try needs a fresh database: this one is not filled again.
  if (end >= 0 && rows[end].said.over) return { rows, over: rows[end].said.over };
  return { rows: rows.slice(end + 1), over: null };
}

const begin = async (fresh, step) => (await fresh.query('insert into production_upgrade.switch_steps (step) values ($1) returning id::int as id, began_at', [step])).rows[0];
const finish = async (fresh, id, code, said) => (await fresh.query("update production_upgrade.switch_steps set ended_at = clock_timestamp(), code = $2, said = $3 where id = $1 returning extract(epoch from ended_at - began_at)::float8 as seconds", [id, code, JSON.stringify(said || {})])).rows[0].seconds;

/** A new row only when the word is another one, so that `since` stays the moment of the change. */
async function setStage(fresh, stage) {
  await fresh.query(`insert into production_upgrade.switch_stage (stage)
    select $1 where $1 is distinct from (select stage from production_upgrade.switch_stage order by since desc limit 1)`, [stage]);
}

/**
 * The last word on where to. `stay` counts only when it was done, again-look only when it found the old side untouched.
 * After again-look the old system can still be opened: then these two of the return are the turn (positionOf, `as`).
 */
const TO_OLD = ['back-remove', 'back-open-old'];
const TURNS = ['go-back', 'back-pause', 'stay', 'again-look', ...TO_OLD];
const lastTurn = (rows) => rows.findLast((r) => TURNS.includes(r.step) && !(['stay', 'again-look'].includes(r.step) && r.code !== 0));

async function read({ old, fresh }) {
  const { rows, over } = await attempts(fresh);
  const { rows: [stage] } = await has(fresh, 'production_upgrade.switch_stage') ? await fresh.query('select stage, since from production_upgrade.switch_stage order by since desc limit 1') : { rows: [] };
  const { rows: [doors] } = await has(fresh, 'public.switch_doors') ? await fresh.query('select bookings, jobs, bookings_since, first_job_at, first_job from public.switch_doors') : { rows: [] };
  const { rows: [feed] } = await fresh.query('select active from pg_replication_slots where slot_name = $1', [BACK]);
  const { rows: [{ now }] } = await fresh.query('select clock_timestamp() as now');
  const noted = await notes.noted(fresh);
  // back.js end writes `returned` also in the middle of go-back and of a return, by these steps or by hand: the old side
  // must still be opened after it. night.js says "finished" when the last step of the return is done.
  const inside = lastTurn(rows) && lastTurn(rows).step !== 'stay';
  return {
    rows, over: over || (noted.returned && !inside ? 'a way back ended here after the opening, so this database is kept as it is' : null), now,
    stage: stage || null, doors: doors || null, feed: feed || null, notes: noted, differed: await differed(fresh), opening: await notes.opening(fresh),
    rulesOn: (await rules.state(fresh)).every((r) => r.on), copy: await readNew(fresh), gate: await gate(fresh), loaded: await notes.loaded(fresh, TABLES),
    // null: closed. Without the old database nobody knows, and no step that needs it runs then.
    oldWrites: old ? await takesWrites(old, undefined, fresh) : 'it could not be reached',
  };
}

const last = (rows, step) => rows.findLast((r) => r.step === step && r.code === 0) || null;

/**
 * The whole comparisons that said differ since the gates of this night began, whoever made them and whatever came after:
 * the step compare asks for a decision about each. Those before belong to the daily rule (history.js), which the gates ask
 * again after a go-back.
 */
function differedTonight(f) {
  const gates = last(f.rows, 'gates');
  return gates ? (f.differed || []).filter((r) => new Date(r.at).getTime() + (r.seconds || 0) * 1000 >= new Date(gates.began_at).getTime()) : [];
}

/**
 * Did anybody but us get a chance to book, or did a job work? Then the simple way back is over, and back-pause begins the
 * one that loses nothing. night.js goes by this answer alone for both, so that one of the two is always open.
 */
function openedToAll(f) {
  const prepared = f.rows.find((r) => r.step === 'prepare' && r.code === 0); // the first: typed again it hides nothing
  // The doors were not ours yet. The copied tables are closed, unless somebody gave them away without these steps.
  if (!prepared) return f.opening ? 'the tables were given to the new system without these steps' : null;
  // Before the tables are given away no job can write in them, and prepare forgets one of an earlier day.
  if (f.doors?.first_job_at && f.opening) return `a job has worked since (${f.doors.first_job})`;
  if (f.doors?.bookings !== 'shut' || new Date(f.doors.bookings_since) > new Date(prepared.ended_at)) return 'bookings were open to everybody';
  return null;
}

/**
 * Did a step ever open the new system to everybody, one that asked everything first? After a return too: then the tables
 * are closed, and copy.js open has the last word on what the old side took. `wasOpen`: back-pause wrote down that open had been cut off after it opened (openedByStep). Without it nothing
 * leads forward from a return by the step stay, which asks for none of that.
 */
const OPENINGS = ['open', 'again-open'];
const sinceLook = (rows) => rows.slice(rows.findLastIndex((r) => r.step === 'again-look' && r.code === 0) + 1);
const wasOpened = (f) => f.rows.some((r) => ([...OPENINGS, 'stay'].includes(r.step) && r.code === 0) || (r.step === 'back-pause' && r.said?.wasOpen));
/** The door was opened while such a step ran, whatever became of the step. */
const openedByStep = (f) => f.doors?.bookings === 'open' && sinceLook(f.rows).some((r) => OPENINGS.includes(r.step)
  && new Date(f.doors.bookings_since) >= new Date(r.began_at) && (!r.ended_at || new Date(f.doors.bookings_since) <= new Date(r.ended_at)));

/**
 * 'there', 'going back' (go-back was begun and not finished), 'back' (a return after the opening), 'again' (the new
 * system opens again, because the old one did not start after a return), or 'over'.
 */
function wayOf(f) {
  if (f.over) return 'over';
  const turn = lastTurn(f.rows);
  if (turn?.step === 'go-back') return 'going back';
  if (turn?.step === 'again-look') return 'again';
  return ['back-pause', ...TO_OLD].includes(turn?.step) ? 'back' : 'there';
}

/** `as`: where the steps of another way would stand, for a turn that was not taken yet. */
function positionOf(f, steps, as = null) {
  const way = as || wayOf(f);
  const mine = steps.filter((s) => s.way === (['back', 'again'].includes(way) ? way : 'there'));
  // A return begins anew after `stay`; what an earlier one did does not count. So it does when it was begun out of the
  // steps again-…; but the old system opened after again-look belongs to the return before it.
  const ended = (step) => f.rows.findLastIndex((r) => r.step === step && r.code === 0);
  const pause = f.rows.findLastIndex((r) => r.step === 'back-pause');
  const branch = f.rows.findLastIndex((r, i) => r.step === 'again-look' && r.code === 0 && i < pause);
  const from = way === 'back' ? Math.max(ended('stay'), ended('again-open'), branch) + 1 : way === 'again' ? ended('back-end') + 1 : 0;
  const rows = f.rows.slice(from);
  // Also when that step was cut off right after it had opened the door: the way back before the opening is over then.
  const opening = { there: 'open', again: 'again-open' }[way];
  const isOpen = opening && (last(rows, opening) || (f.doors?.bookings === 'open' && rows.some((r) => r.step === opening)));
  const opened = isOpen ? mine.findIndex((s) => s.name === opening) : -1;
  let before = 0;
  let next = null;
  const list = mine.map((step, i) => {
    const row = last(rows, step.name);
    // A step that may be repeated keeps its first place in the order, so that what came after it stays done.
    const place = step.repeat ? rows.find((r) => r.step === step.name && r.code === 0 && r.id > before) || row : row;
    // Once the site is open, what was true before the opening is history.
    const holds = Boolean(row) && (i < opened || (place.id > before && (!step.holds || step.holds(f, row, rows))));
    const done = holds && !next;
    if (done) before = place.id; else next ||= step;
    return { step, done, row, stale: Boolean(row) && !done };
  });
  // From the mark on the feed counts every change. What the old side took after it cannot be brought in between.
  const marked = way === 'there' && opened < 0 && f.notes.back_marked && next && mine.indexOf(next) < mine.findIndex((s) => s.name === 'mark');
  const lost = way === 'there' && !isOpen && f.opening && !rows.some((r) => r.step === 'prepare' && r.code === 0);
  const stuck = lost ? 'the tables belong to the new system already, and nothing is written down of the steps before that. Nothing leads forward from here'
    : marked ? `the step ${next.name} does not hold any more, and the point where the way back begins is fixed already. Nothing leads forward from here` : null;
  return { way, steps: list, next: way === 'over' || way === 'going back' || stuck ? null : next, stuck, rows };
}

module.exports = { MAKE, read, positionOf, wayOf, differedTonight, openedToAll, wasOpened, openedByStep, last, begin, finish, setStage };
