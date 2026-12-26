/**
 * Tells those who can enter a rate that payouts wait for one (story 5.8): neither the therapist's rate nor
 * Koott's part is entered for what the sessions need (utils/sessionCommission.js, `waits`).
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
 * Only sessions from SHARE_TASKS_SINCE on, as in services/shareMissingTasks.js.
 */
const { supabaseAdmin } = require('../config/supabase');
const env = require('../config/env');
const logger = require('../utils/logger');
const { fetchAll, fetchAllByIds } = require('../utils/fetchAll');
const { todayIst } = require('../utils/istDate');
const { stopAsked } = require('../utils/shutdown');
const { NOT_ASSESSMENT } = require('../utils/sessionCommission');
const { PAYABLE_STATUSES, loadSessionMoney, rowsFor } = require('./financeMoney');
const { whatOf } = require('./shareMissingTasks');

const KEY = 'no_rate:';
const COLUMNS = 'id, psychologist_id, client_id, session_type, package_id, package_session_number, session_count, package_group_id, scheduled_date, status, payment_id, price, therapist_commission, created_at';
const MAY_ENTER_RATES = ['finance', 'admin', 'superadmin']; // as PUT /finance/commissions/:id
const CLOSED = ['done', 'cancelled'];
const TRIES = 5;

async function waitingOf(rows) {
  const own = rows.filter((s) => s.psychologist_id && s.psychologist_id !== env.ASSESSMENT_PSYCHOLOGIST_ID && s.session_type !== 'free_assessment');
  const money = await loadSessionMoney(own);
  return own.filter(money.isWaiting);
}

/** The sessions whose payout waits, by therapist. Read twice: a rate can be entered while the rest is read. */
async function waitingNow(since) {
  const found = await waitingOf(await fetchAll(() => supabaseAdmin.from('sessions').select(COLUMNS)
    .in('status', PAYABLE_STATUSES).gte('scheduled_date', since).or(NOT_ASSESSMENT).order('id')));
  const still = found.length ? await waitingOf(await fetchAllByIds(found.map((s) => s.id), (part) => supabaseAdmin.from('sessions').select(COLUMNS).in('id', part).order('id'))) : [];
  const groups = new Map();
  still.forEach((s) => groups.set(s.psychologist_id, [...(groups.get(s.psychologist_id) || []), s]));
  return groups;
}

const textOf = (name, sessions) => ({
  title: `${name}: ${sessions.length} payout${sessions.length === 1 ? ' waits' : 's wait'}, no rate entered`,
  details: [
    `Neither the therapist's rate nor Koott's part is entered for ${[...new Set(sessions.map(whatOf))].sort().join(', ')}. So nobody knows what to pay: these sessions are not in the sum that is due, and Mark as paid leaves them out.`,
    'Enter the rate or Koott\'s part in Therapist Earnings. If Koott keeps nothing, type 0 for Koott\'s part. The payouts then go on by themselves and this task closes.',
  ].join('\n'),
});
const NONE_LEFT = 'No payout waits for a rate any more';
const FIRST = 'Payouts wait because no rate is entered. Please enter it.';
const AGAIN = 'Payouts still wait because no rate is entered. Please enter it.';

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
  const since = env.SHARE_TASKS_SINCE;
  if (!since) return { idle: true };
  const groups = await waitingNow(since);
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
      told += await notifyMany([{ people, task, kind: isNew ? 'assigned' : 'reminder', message: isNew ? FIRST : AGAIN, dedupeKey: isNew ? `assigned:${task.id}` : `no-rate:${task.id}:${today}` }]);
    } catch (err) {
      failed += 1;
      logger.error({ event: 'payouts-without-a-rate.failed', psychologistId: therapistId, code: err?.code || err?.name }, 'Finance could not be told of payouts that wait for a rate; it is tried again');
    }
  }
  return { success: !failed, ...(failed ? { reason: `${failed} therapist(s) could not be told of` } : {}), therapists: groups.size, waiting: [...groups.values()].flat().length, told };
}

module.exports = { tellFinance };
