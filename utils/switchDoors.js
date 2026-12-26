/**
 * The bookings door (parallel AWS story 2.3, criterion 8). While it is shut koott-b reads and changes
 * nothing: the night of the switch, and a return. The row is in the database (migration 0087) and is
 * turned by scripts/switch/doors.js. Without the row, as on a laptop or the demo, nothing here happens.
 *
 *   const doors = require('./utils/switchDoors');
 *   doors.start();                  server.js: asks the database now, and then every 2 seconds
 *   app.use(doors.guard)            in front of every route
 *   const leave = doors.enter();    for the few GETs that also change something: null when shut,
 *   if (leave) try { … } finally { leave(); }                 else counted until leave()
 *
 * HOW A PROGRAM KNOWS. No request asks the database. An answer "open" counts for GOOD_FOR_MS from the
 * moment it was ASKED for; after that this program refuses changes until it has a newer one. So
 * GOOD_FOR_MS after the door was shut no program lets a change in, also one that lost the database
 * or stood still. Normally it takes 2 seconds.
 *
 * A change that was let in runs to its end, and is counted until 10 seconds after its answer. Each program
 * writes down how many it has and which change of the door it knows (switch_door_programs), so
 * `doors.js status` can say that nothing is under way any more. It takes that line away when it stops with
 * nothing left to do; the line of one that was killed with a change in hand stays for a person.
 *
 * THE ROW CANNOT BE READ. Changes are refused, though never on a database that is known to have no row:
 * a pause may have begun, and two systems that both take bookings are worse than a booking that has
 * to be tried again. The bookings themselves need the same database.
 *
 * WHAT PASSES THOUGH IT IS A POST: PASSES below. WHAT IS REFUSED THOUGH IT IS A GET: CHANGING_GETS.
 */
const crypto = require('crypto');
const logger = require('./logger');
const { fail } = require('./envelope');

const ASK_EVERY_MS = 2 * 1000;
const GOOD_FOR_MS = 10 * 1000;
/**
 * A change is counted this long after its answer: some handlers go on then (a lead, the email of an event,
 * a line in a log).
 */
const AFTER_ANSWER_MS = 10 * 1000;
/** A request whose browser went away and whose handler never answers is not waited for longer than this. */
const FORGET_MS = 2 * 60 * 1000;

/**
 * The one answer. koott-f shows `message` on every screen; these are its own words for a 503
 * (src/lib/api/request.ts). `NOT_SAVED` is the code its assessment pages need to believe that nothing
 * was stored (submission.js); every other page only shows the message.
 */
const REFUSAL = Object.freeze({ status: 503, message: 'Service temporarily unavailable. Please try again later.', code: 'NOT_SAVED' });

/**
 * POSTs that change no business data. Signing in and out must work, or staff cannot read. It writes
 * account_lockouts, user_sessions, audit_logs and revoked_tokens; what the database refuses of these
 * (0077) is logged, and the person is signed in or out all the same. With Google or a phone code
 * it is refused: those also make or change accounts, numbers and leads.
 */
const PASSES = new Set([
  '/api/auth/login', '/api/auth/logout',
  '/api/coupons/validate', '/api/payment/verify-signature', '/api/pages/score', // look and answer
  '/api/psychologists/private-notes/verify', // a therapist opens her notes to read them
  '/api/internal/listing-changed', // clears the cached list
  '/api/analytics/events', '/api/analytics/consent', '/api/analytics/identify', // the new system's own tables, never copied
]);
/** Google sends the browser back here with a GET, and the account's token is stored. */
const CHANGING_GETS = new Set(['/api/oauth2/callback']);
/** Staff start a job by hand: also refused while only the jobs door is shut. */
const JOBS_BY_HAND = new Set([
  '/api/admin/trigger-session-reminders', '/api/admin/trigger-calendar-conflict-check', '/api/admin/trigger-overbooking-crawler', '/api/tasks/auto/run',
]);

/** As Express matches: in any letter case, with or without a slash at the end. */
const pathOf = (req) => req.path.toLowerCase().replace(/(?<=[^/])\/$/, '');

const NO_FUNCTION = ['PGRST202', '42883']; // migration 0087 has not run here

/** The end of a program waits this long at most to take its line away. */
const GONE_MS = 2 * 1000;

function createDoors({ ask, forget = async () => ({}), log = logger, now = () => performance.now(), afterMs = AFTER_ANSWER_MS } = {}) {
  const program = crypto.randomUUID();
  let started = false;
  let known = null; // the last answer: { row: false } or { row: true, bookings, jobs, turn }
  let askedAt = -Infinity; // when it was asked for
  let busy = 0;
  let first = null;
  let timer = null;
  let said = null;
  let unwritten = false;

  const answerOf = ({ data, error }) => {
    if (error) {
      // Once there was a row, a function that is missing is a fault, not an open door.
      if (NO_FUNCTION.includes(error.code) && !known?.row) return { row: false };
      throw Object.assign(new Error('the doors could not be read'), { code: error.code });
    }
    if (data === null) return { row: false };
    if (!['open', 'shut'].includes(data?.bookings) || !['open', 'shut'].includes(data?.jobs)) throw new Error('the answer about the doors is not one');
    return { row: true, bookings: data.bookings, jobs: data.jobs, turn: data.turn };
  };

  /** Once per change, so that a night's log says when this program knew. */
  const say = (state) => {
    if (state === said) return;
    if (said !== null || state !== 'bookings open, jobs open') log[state === 'not known' ? 'warn' : 'info']({ event: 'switch.doors', state, program }, `The doors of the switch: ${state}`);
    said = state;
  };

  async function look() {
    const at = now();
    try {
      const { data, error } = await ask({ p_program: program, p_turn: known?.turn || 0, p_busy: busy });
      const answer = answerOf({ data, error });
      if (at < askedAt) return; // a slow answer must not take the place of a newer one
      known = answer;
      if (data?.unwritten && !unwritten) log.warn({ event: 'switch.doors', program }, 'This program could not write down that it runs, so doors.js status does not hear of it');
      unwritten = Boolean(data?.unwritten);
      askedAt = at;
      say(answer.row ? `bookings ${answer.bookings}, jobs ${answer.jobs}` : 'bookings open, jobs open');
    } catch (_) {
      if (!fresh()) say('not known');
    }
  }

  const fresh = () => known !== null && (!known.row || now() - askedAt < GOOD_FOR_MS);
  const bookingsOpen = () => !started || (fresh() && (!known.row || known.bookings === 'open'));
  const jobsOpen = () => !started || (fresh() && (!known.row || known.jobs === 'open'));

  /** Counts a change until the function it answers is called; null when no change may begin. */
  function enter() {
    if (!bookingsOpen()) return null;
    busy += 1;
    let left = false;
    return () => { if (!left) { left = true; busy -= 1; } };
  }

  function guard(req, res, next) {
    const at = pathOf(req);
    const reads = ['GET', 'HEAD', 'OPTIONS'].includes(req.method) ? !CHANGING_GETS.has(at) : PASSES.has(at);
    if (!started || reads) return next();
    const go = () => {
      const leave = JOBS_BY_HAND.has(at) && !jobsOpen() ? null : enter();
      if (!leave) return fail(res, REFUSAL.status, REFUSAL.message, REFUSAL.code);
      // Until the handler answers, not until the browser is gone: a booking goes on without it.
      const end = res.end;
      res.end = function ended(...args) { setTimeout(leave, afterMs).unref(); return end.apply(this, args); };
      res.once('close', () => setTimeout(leave, FORGET_MS).unref());
      return next();
    };
    if (known !== null) return go();
    // The very first moments of a program: its first question is still out.
    first.then(go);
    return undefined;
  }

  function start() {
    if (started) return;
    started = true;
    first = look();
    timer = setInterval(look, ASK_EVERY_MS);
    timer.unref(); // must not hold a stop (utils/shutdown.js)
  }

  /** Called when nothing is left to do, just before the exit. */
  async function gone() {
    clearInterval(timer);
    if (!known?.row) return;
    const { error } = await Promise.resolve(forget({ p_program: program, p_jobs: [] })).catch((err) => ({ error: err }));
    if (error) log.warn({ event: 'switch.doors', program, code: error.code }, 'The line of this program could not be taken away');
  }

  return { start, gone, guard, enter, bookingsOpen, jobsOpen, stop: () => clearInterval(timer), look, busy: () => busy };
}

const call = (name, ms) => (args) => require('../config/supabase').supabaseAdmin.rpc(name, args).abortSignal(AbortSignal.timeout(ms));
const ask = call('switch_doors_seen', GOOD_FOR_MS);
const forget = call('switch_doors_worker', GONE_MS);

module.exports = { ...createDoors({ ask, forget }), createDoors, REFUSAL, PASSES, CHANGING_GETS, JOBS_BY_HAND, ASK_EVERY_MS, GOOD_FOR_MS, AFTER_ANSWER_MS };
