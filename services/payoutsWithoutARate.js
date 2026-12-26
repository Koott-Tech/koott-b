/**
 * Tells those who can enter a rate that payouts wait for one (story 5.8): neither the therapist's rate nor
 * Koott's part is entered for what the sessions need (utils/sessionCommission.js, `waits`), or only Koott's
 * part is and nobody knows what was paid for the package.
 *
 *   tellFinance()   the job `payouts-without-a-rate`, every hour of the day
 *
 * One task per therapist for the team Finance, never one per session. It says how many payouts wait now,
 * closes by itself when none does, and opens again when some do. One that somebody closed while payouts
 * wait opens again the next day. It names the therapist: no client, no session, no amount.
 *
 * Told, in the app and by email as with every task (TASK_EMAILS, EMAILS_OFF): the team Finance, and every
 * active login that may enter rates, that is Finance and Admin. When the task is made, and then at most
 * once a day while something waits.
 *
 * Nothing is sent twice, over all workers and restarts: tasks.auto_key and task_notifications.dedupe_key
 * are unique, and only the program that wrote a person's row emails them. One that stops between the two
 * loses that email; the next day's comes.
 *
 * From the first day of the month before SHARE_TASKS_SINCE on: this system still pays what was held just before it
 * opened. Older ones were settled in the old one, so nobody would ever pay them here, and their task would
 * remind people every day (scripts/count-old-money.js counts them). Without that day, all of them.
 */
const { supabaseAdmin } = require('../config/supabase');
const env = require('../config/env');
const logger = require('../utils/logger');
const { fetchAll, fetchAllByIds } = require('../utils/fetchAll');
const { todayIst } = require('../utils/istDate');
const { stopAsked } = require('../utils/shutdown');
const { NOT_ASSESSMENT } = require('../utils/sessionCommission');
const { PAYABLE_STATUSES, NO_RATE, NO_PRICE, loadSessionMoney, rowsFor } = require('./financeMoney');
const { whatOf } = require('./shareMissingTasks');

const KEY = 'no_rate:';
const COLUMNS = 'id, psychologist_id, client_id, session_type, package_id, package_session_number, session_count, package_group_id, scheduled_date, status, payment_id, price, therapist_commission, created_at';
const MAY_ENTER_RATES = ['finance', 'admin', 'superadmin']; // as PUT /finance/commissions/:id
const CLOSED = ['done', 'cancelled'];
const TRIES = 5;

async function waitingOf(rows) {
  const own = rows.filter((s) => s.psychologist_id && s.psychologist_id !== env.ASSESSMENT_PSYCHOLOGIST_ID && s.session_type !== 'free_assessment');
  const money = await loadSessionMoney(own);
  return own.filter(money.isWaiting).map((s) => ({ ...s, reason: money.waitReason(s) }));
}

/** The first day of the month before that of `day`. */
const monthBefore = (day) => {
  if (!day) return null;
  const [year, month] = String(day).split('-').map(Number);
  return new Date(Date.UTC(year, month - 2, 1)).toISOString().slice(0, 10);
};

/** The sessions whose payout waits, by therapist. Read twice: a rate can be entered while the rest is read. */
async function waitingNow(since) {
  const found = await waitingOf(await fetchAll(() => supabaseAdmin.from('sessions').select(COLUMNS)
    .in('status', PAYABLE_STATUSES).gte('scheduled_date', since || '1970-01-01').or(NOT_ASSESSMENT).order('id')));
  const still = found.length ? await waitingOf(await fetchAllByIds(found.map((s) => s.id), (part) => supabaseAdmin.from('sessions').select(COLUMNS).in('id', part).order('id'))) : [];
  const groups = new Map();
  still.forEach((s) => groups.set(s.psychologist_id, [...(groups.get(s.psychologist_id) || []), s]));
  return groups;
}

/** The task's words, for each of the two reasons that there are among these sessions. */
const textOf = (name, sessions) => {
  const of = (reason) => sessions.filter((s) => s.reason === reason);
  const kinds = (list) => [...new Set(list.map(whatOf))].sort().join(', ');
  const [noRate, noPrice] = [of(NO_RATE), of(NO_PRICE)];
  const LEFT_OUT = 'So nobody knows what to pay: these sessions are not in the sum that is due, and Mark as paid leaves them out.';
  return {
    title: `${name}: ${sessions.length} payout${sessions.length === 1 ? ' waits' : 's wait'}, ${[noRate.length && NO_RATE, noPrice.length && NO_PRICE].filter(Boolean).join(' or ')}`,
    details: [
      ...(noRate.length ? [
        `Neither the therapist's rate nor Koott's part is entered for ${kinds(noRate)}. ${LEFT_OUT}`,
        'Enter the rate or Koott\'s part in Therapist Earnings. Koott\'s part of a package is for the whole package. If Koott keeps nothing, type 0 for Koott\'s part. The payouts then go on by themselves and this task closes.',
      ] : []),
      ...(noPrice.length ? [
        `For ${kinds(noPrice)} only Koott's part is entered, and it is not known what was paid for the package. ${LEFT_OUT}`,
        'Enter the therapist\'s rate for the package in Therapist Earnings, or type the therapist\'s amount on each session. The payouts then go on by themselves and this task closes.',
      ] : []),
    ].join('\n'),
  };
};
const NONE_LEFT = 'No payout waits any more';
const FIRST = 'Payouts wait because no rate is entered. Please enter it.';
const AGAIN = 'Payouts still wait because no rate is entered. Please enter it.';
// Some of them, or all, for the other reason.
const FIRST_NO_PRICE = 'Payouts wait because something is not entered. The task says what.';
const AGAIN_NO_PRICE = 'Payouts still wait because something is not entered. The task says what.';

const taskOf = async (key) => {
  const { data, error } = await supabaseAdmin.from('tasks').select('*').eq('auto_key', key).maybeSingle();
  if (error) throw error;
  return data;
};
/** Written only to the task as it was read, so nothing somebody just did to it is lost. */
async function change(task, fields) {
  const { data, error } = await supabaseAdmin.from('tasks').update({ ...fields, updated_at: new Date().toISOString() })
    .eq('id', task.id).eq('updated_at', task.updated_at).select('*');
  if (error) throw error;
  return data?.[0] || null;
}

/** The therapist's task as it has to be now: that task when people are to be told of it, else null. */
async function write(key, therapist, name, sessions, team) {
  const { createTask } = require('../controllers/tasksController');
  for (let i = 0; i < TRIES; i += 1) {
    const task = await taskOf(key);
    const closed = task && CLOSED.includes(task.status);
    if (!sessions.length) {
      if (!task || closed) return null;
      if (await change(task, { title: NONE_LEFT, details: null, status: 'done', completed_at: new Date().toISOString() })) return null;
      continue;
    }
    const text = textOf(name, sessions);
    if (!task) {
      const made = await createTask({
        ...text, assignee_type: 'team', assignee_id: (await team()).id, priority: 'high',
        link_type: 'therapist', link_id: therapist, link_label: name, auto_key: key,
      }, { type: 'system' });
      if (made) return made;
      continue; // another worker made it a moment ago
    }
    // Closed by a person today: they may be about to enter the rate.
    if (closed && task.title !== NONE_LEFT && todayIst(new Date(task.updated_at)) === todayIst()) return null;
    if (!closed && task.title === text.title && task.details === text.details) return task;
    const changed = await change(task, { ...text, ...(closed ? { status: 'todo', completed_at: null } : {}) });
    if (changed) return changed;
  }
  return null; // somebody works on it right now: the next run
}

/** Everybody who is told: the team Finance, and the active logins that may enter a rate. */
async function whoIsTold(teamId) {
  const { listPeople, teamMembers } = require('../utils/people');
  const [people, members] = await Promise.all([listPeople({ includeInactive: false }), teamMembers(teamId)]);
  const inTeam = new Set(members.map((m) => `${m.type}:${m.id}`));
  return people.filter((p) => inTeam.has(p.key) || (p.type === 'user' && MAY_ENTER_RATES.includes(p.role))).map(({ type, id }) => ({ type, id }));
}

async function tellFinance() {
  const groups = await waitingNow(monthBefore(env.SHARE_TASKS_SINCE));
  const open = await fetchAll(() => supabaseAdmin.from('tasks').select('id, auto_key').like('auto_key', `${KEY}%`).not('status', 'in', '(done,cancelled)').order('id'));
  const therapists = new Set([...groups.keys(), ...open.map((t) => t.auto_key.slice(KEY.length))]);
  if (!therapists.size) return { idle: true };
  const { notifyMany } = require('../controllers/tasksController');
  const names = new Map((await rowsFor('psychologists', 'id, first_name, last_name', 'id', [...groups.keys()]))
    .map((p) => [p.id, `${p.first_name || ''} ${p.last_name || ''}`.replace(/\s+/g, ' ').trim()]));
  let known = null;
  const team = () => (known ||= require('../utils/people').teamByName('Finance'));
  let people = null;
  let told = 0;
  let failed = 0;
  for (const therapistId of therapists) {
    if (stopAsked()) break; // the next run goes on: what is told is written down
    try {
      const task = await write(`${KEY}${therapistId}`, therapistId, names.get(therapistId) || 'Therapist without a name', groups.get(therapistId) || [], team);
      if (!task) continue;
      people ||= await whoIsTold((await team()).id);
      const today = todayIst();
      // On its first day the key is the one createTask() told the team with, so nobody reads of it twice.
      const isNew = todayIst(new Date(task.created_at)) === today;
      const noPrice = (groups.get(therapistId) || []).some((s) => s.reason === NO_PRICE);
      const message = noPrice ? (isNew ? FIRST_NO_PRICE : AGAIN_NO_PRICE) : (isNew ? FIRST : AGAIN);
      told += await notifyMany([{ people, task, kind: isNew ? 'assigned' : 'reminder', message, dedupeKey: isNew ? `assigned:${task.id}` : `no-rate:${task.id}:${today}` }]);
    } catch (err) {
      failed += 1;
      logger.error({ event: 'payouts-without-a-rate.failed', psychologistId: therapistId, code: err?.code || err?.name }, 'Finance could not be told of payouts that wait for a rate; it is tried again');
    }
  }
  return { success: !failed, ...(failed ? { reason: `${failed} therapist(s) could not be told of` } : {}), therapists: groups.size, waiting: [...groups.values()].flat().length, told };
}

module.exports = { tellFinance };
