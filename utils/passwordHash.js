/**
 * Every password koott-b stores or checks goes through here (story 5.9, criterion 4).
 *
 * One bcrypt hash at cost 12 is about a quarter of a second of pure work. On the main thread it held
 * every other request for that long, and 20 sign-ins at once held them for over five seconds. So the
 * work is done by two threads of its own (utils/passwordWorker.js), two at a time and in order; the
 * threads Node keeps for files and names are not used. The package is the same (bcryptjs), so every
 * hash it ever made still opens, and long passwords and odd signs are read as before.
 *
 *   hash(password, place)            -> the text to store
 *   compare(password, stored, place) -> true or false
 *   check(typed, stored, place)      -> compare, with the work of one hash of today's cost for every
 *                                    account: no stored password, or a cheaper one, takes as long
 *   takePlace(res)                   -> a place, or throws PASSWORDS_BUSY when all are taken
 *   answeredBusy(err, res)           the 503 for a full line; the first line of a caller's catch
 *
 * There are 32 places: two at work and 30 waiting, which is several seconds for the last one. Who
 * finds none is told to come again. hash and compare take a place for themselves, unless they are
 * handed one. A request that uses something up before its password (a try to sign in, a code that
 * works once), or that needs two passwords' work, takes its place first and hands it on: then a full
 * line costs nobody a try or a code. The place is given back when the answer is sent or the sender
 * leaves (`res` closes), by place.give(), or by itself after 15 seconds without work. Work that was
 * asked for is always finished, and keeps its place until then.
 * A thread that had no work for a minute ends, and the next password starts one.
 */
const path = require('path');
const { Worker } = require('worker_threads');

const cost = require('./passwordCost');

const AT_ONCE = 2;
const WAITING = 30;
const PLACE_MS = 15 * 1000;
const IDLE_MS = 60 * 1000;
const RETRY_AFTER_S = 5;

const waiting = [];
const threads = []; // { worker, job, idle }
const places = new Set(); // { works, over, timer, give }

class PasswordsBusy extends Error {
  constructor() {
    super('Too many passwords are being checked at once');
    this.code = 'PASSWORDS_BUSY';
  }
}

function startThread() {
  const thread = { worker: new Worker(path.join(__dirname, 'passwordWorker.js')), job: null, idle: null };
  const settle = (how, value) => {
    const { job } = thread;
    thread.job = null;
    if (job) job[how](value);
  };
  const gone = (err) => {
    const i = threads.indexOf(thread);
    if (i === -1) return;
    threads.splice(i, 1);
    clearTimeout(thread.idle);
    settle('reject', err);
    work();
  };
  thread.worker.on('message', ({ value, error }) => {
    if (error) settle('reject', new Error(error)); else settle('resolve', value);
    rest(thread);
    work();
  });
  thread.worker.on('error', gone);
  thread.worker.on('exit', () => gone(new Error('The password thread ended')));
  threads.push(thread);
  return thread;
}

/** An idle thread keeps no process alive (a script ends when its work is done), and ends itself. */
function rest(thread) {
  thread.worker.unref();
  thread.idle = setTimeout(() => {
    threads.splice(threads.indexOf(thread), 1);
    thread.worker.terminate();
  }, IDLE_MS);
  thread.idle.unref();
}

function work() {
  while (waiting.length) {
    const thread = threads.find((t) => !t.job) || (threads.length < AT_ONCE ? startThread() : null);
    if (!thread) return;
    clearTimeout(thread.idle);
    thread.job = waiting.shift();
    thread.worker.ref();
    thread.worker.postMessage(thread.job.task);
  }
}

function takePlace(res) {
  if (places.size >= AT_ONCE + WAITING) throw new PasswordsBusy();
  const place = { works: 0, over: false, timer: null, give: null };
  place.give = () => {
    clearTimeout(place.timer);
    place.over = true;
    if (!place.works) places.delete(place);
  };
  places.add(place);
  startWait(place);
  if (res) res.once('close', place.give);
  return place;
}

function startWait(place) {
  place.timer = setTimeout(place.give, PLACE_MS);
  place.timer.unref();
}

const run = async (task, given) => {
  const handed = places.has(given) && !given.over; // else it was given back meanwhile
  const place = handed ? given : takePlace();
  clearTimeout(place.timer);
  place.works += 1;
  try {
    return await new Promise((resolve, reject) => {
      waiting.push({ task, resolve, reject });
      work();
    });
  } finally {
    place.works -= 1;
    if (!handed || place.over) place.give(); else if (!place.works) startWait(place);
  }
};

const hash = (password, place) => run({ password, cost: cost.PASSWORD_COST }, place);
const compare = (password, stored, place) => run({ password, stored, compare: true }, place);
const check = (typed, stored, place) => run({ password: typeof typed === 'string' ? typed : '', stored, check: true, cost: cost.PASSWORD_COST }, place);

function answeredBusy(err, res) {
  if (!err || err.code !== 'PASSWORDS_BUSY') return false;
  res.set('Retry-After', String(RETRY_AFTER_S)).status(503)
    .json({ success: false, message: 'Many people are signing in right now. Please try again in a few seconds.', code: err.code });
  return true;
}

module.exports = { hash, compare, check, takePlace, answeredBusy, AT_ONCE, WAITING };
