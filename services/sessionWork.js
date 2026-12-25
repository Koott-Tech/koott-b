/**
 * The work left to do for a session after its booking or a client's move: lines in session_work
 * (migration 0076), saved in the same write as the session. The API, the worker and a one-off `--run` may all come to
 * the same session; this module lets one of them work on it at a time, and keeps what was begun.
 *
 *   work                      { kind, turn, details }: what is saved. Kinds:
 *                               booked   a booking with a payment of its own
 *                               next     the next session of a package. details.package: its numbers for the email
 *                               moved    a client's move (services/sessionMoveWork.js); turn: when, one line each
 *                             details hold ids, times and numbers, never a name, address, text or link
 *   withWork(sessionId, fn)   runs fn(holds) while this program has the session's work: a hold for each
 *                             open line, the oldest first. Answers
 *                               { done: true, value }              what fn answered
 *                               { done: false, reason: 'busy' }    another program has it now
 *                               { done: false, reason }            'finished', or 'none': nothing was ever saved
 *   hold.line                 the line; hold.line.steps says how far it is
 *   hold.check()              throws when this program no longer has the work: ask before a call that
 *                             cannot be taken back
 *   hold.begin(step)          notes that the step begins now, before it does. False: it is begun or done
 *   hold.note(step, state)    how it ended
 *   hold.end(ended)           the work is finished: 'done', 'cancelled', 'past' or 'gone'
 *   unsaved(work)             the hold of work that a database without the migration could not save: how
 *                             far it is, this program remembers
 *   openWork({ olderThanMs })   every open line, the one waiting longest first
 *   endOf(sessionId, ended)   closes the work of a session that nobody has to work on any more
 *
 * A program has the work for LEASE_S seconds from its last step, so what a stopped one leaves is free
 * after that. One that is slower than that and lost it hears so at its next step, and leaves the rest
 * to the other. The clock is the database's.
 */
const crypto = require('crypto');
const logger = require('../utils/logger');
const { supabaseAdmin } = require('../config/supabase');
const { isMissing } = require('../utils/schemaReady');
const { fetchAll } = require('../utils/fetchAll');

const TABLE = 'session_work';
const LEASE_S = 90;
const AGAIN_MS = [200, 1000, 3000]; // when the database gave no answer

const BEGUN = 'begun';
/** Was this step begun, by whichever program, without a word about how it ended? */
const isBegun = (state) => String(state || '').startsWith(BEGUN);

const wait = (ms) => new Promise((r) => { setTimeout(r, ms); });
const lost = () => Object.assign(new Error('Another program works on this session now'), { code: 'WORK_LOST' });

async function ask(fn, args) {
  for (const ms of [...AGAIN_MS, null]) {
    let failed;
    try {
      const { data, error } = await supabaseAdmin.rpc(fn, args);
      if (!error) return data;
      failed = error;
    } catch (error) { failed = error; }
    if (ms === null || isMissing(failed)) throw failed;
    await wait(ms);
  }
  return null;
}

function unsaved({ kind = 'booked', details = {} } = {}) {
  const steps = {};
  const note = async (step, state) => { steps[step] = state; return true; };
  return {
    line: { kind, details, steps, created_at: new Date().toISOString() },
    check: async () => {}, begin: (step) => note(step, `${BEGUN}:${crypto.randomUUID()}`), note, end: async () => {},
  };
}

function holdOf(line, worker) {
  const steps = { ...line.steps };
  const move = async (step, to) => {
    if (await ask('session_work_step', { p_id: line.id, p_worker: worker, p_step: step, p_from: steps[step] ?? null, p_to: to, p_seconds: LEASE_S })) {
      steps[step] = to;
      return true;
    }
    // Refused, or written before with its answer lost: the line says which.
    const { data, error } = await supabaseAdmin.from(TABLE).select('steps, work_by').eq('id', line.id).maybeSingle();
    if (error) throw error;
    if (data?.work_by !== worker) throw lost();
    steps[step] = data.steps?.[step];
    return steps[step] === to;
  };
  return {
    line: { ...line, steps },
    async check() {
      if (!(await ask('keep_session_work', { p_session: line.session_id, p_worker: worker, p_seconds: LEASE_S }))) throw lost();
    },
    begin: (step) => move(step, `${BEGUN}:${crypto.randomUUID()}`),
    note: (step, state) => (steps[step] === state ? true : move(step, state)),
    async end(ended) {
      const { data, error } = await supabaseAdmin.from(TABLE).update({ finished_at: new Date().toISOString(), ended, work_by: null, work_until: null })
        .eq('id', line.id).eq('work_by', worker).select('id');
      if (error) throw error;
      if (!data?.length) throw lost();
    },
  };
}

async function withWork(sessionId, fn) {
  const worker = crypto.randomUUID();
  let taken;
  try {
    taken = await ask('take_session_work', { p_session: sessionId, p_worker: worker, p_seconds: LEASE_S });
  } catch (error) {
    if (!isMissing(error)) throw error;
    logger.warn({ event: 'session-work.missing' }, 'Work for sessions is not saved: migration 0076 is not applied');
    return { done: false, reason: 'none' };
  }
  if (!taken?.ok) return { done: false, reason: taken?.reason || 'none' };

  try {
    const value = await fn(taken.work.map((line) => holdOf(line, worker)));
    return { done: true, value };
  } finally {
    // Free at once for the next try. Should this fail, it is free when its time is over.
    try { await supabaseAdmin.from(TABLE).update({ work_by: null, work_until: null }).eq('session_id', sessionId).eq('work_by', worker); } catch { /* as above */ }
  }
}

async function openWork({ olderThanMs = 0 } = {}) {
  const before = new Date(Date.now() - olderThanMs).toISOString();
  return fetchAll(() => supabaseAdmin.from(TABLE).select('id, session_id, kind, tried_at, created_at')
    .is('finished_at', null).lt('created_at', before).order('id'), { order: [['tried_at', 'asc', { nullsFirst: true }], ['created_at']] });
}

async function endOf(sessionId, ended) {
  return withWork(sessionId, async (holds) => { for (const hold of holds) await hold.end(ended); });
}

module.exports = { withWork, openWork, endOf, isBegun, unsaved, LEASE_S };
