/**
 * Held sessions whose therapist has no share because the rate sheet has no rate for them (story 5.3's
 * follow-up): the payout pages show ₹0 and "not due", so nobody would see that somebody goes unpaid.
 *
 *   missing({ since, waiting })   those sessions, by today's rows: [{ id, psychologist_id, month, what }]
 *   missingOf(rows, { waiting })   the same among these session rows. waiting: also those whose payout waits
 *                        for a rate (services/clientErasure.js asks it so for one client)
 *   run(finance)         one task for Finance per therapist and month, part of the automatic tasks
 *
 * Not here: a session for which neither the therapist's rate nor Koott's part is entered. Its payout waits,
 * and services/payoutsWithoutARate.js tells Finance and Admin once per therapist.
 *
 * Counted: work the payout pages pay for (completed, and a no-show), that was paid for and not given
 * back. The calculation itself says whether a rate was found (utils/sessionCommission.js). Nothing is
 * paid, guessed or filled in here.
 *
 * The task is made once (tasks.auto_key is unique), says how many there are today, and closes when none
 * is left. One that somebody closed stays closed until a session is missing that it does not name.
 * Only for sessions from SHARE_TASKS_SINCE on, the day this system opened: older ones were settled in
 * the old one (scripts/count-old-money.js counts those).
 */
const { supabaseAdmin } = require('../config/supabase');
const env = require('../config/env');
const { fetchAll, fetchAllByIds } = require('../utils/fetchAll');
const { isPaidCommission, isManualCommission, isCoupleSession, NOT_ASSESSMENT } = require('../utils/sessionCommission');
const { PAYABLE_STATUSES, isPayable, loadSessionMoney, loadHistory, rowsFor, num } = require('./financeMoney');

const KEY = 'no_share:';
const PAID = ['success', 'completed', 'captured', 'paid']; // 'refunded': all of it went back
const COLUMNS = 'id, psychologist_id, client_id, session_type, package_id, package_session_number, session_count, package_group_id, scheduled_date, status, payment_id, price, therapist_commission, created_at';
const LISTED = 200; // a task holds 10,000 characters
const TRIES = 5;

const whatOf = (s) => {
  const count = parseInt(s.session_count, 10) || 1;
  const couple = isCoupleSession(s);
  if (count > 1) return couple ? `a couple package of ${count}` : `a package of ${count}`;
  return couple ? 'a couple session' : 'a single session';
};

async function missingOf(rows, { waiting = false } = {}) {
  const held = rows.filter((s) => s.psychologist_id && s.session_type !== 'free_assessment' && isPayable(s));
  const history = await loadHistory(held);
  const open = held.filter((s) => !isPaidCommission(history.get(s.id)) && !isManualCommission(history.get(s.id)));
  const money = await loadSessionMoney(open);
  const found = open.filter((s) => money.noRate(s) && (waiting || !money.waits(s)));
  const { isNoShowFee } = require('../utils/refunds');
  // A follow-up has no price and no payment of its own: those of its package count, also when the
  // session they stand on was cancelled.
  const bought = new Map();
  for (const x of await rowsFor('sessions', 'id, package_group_id, price, payment_id', 'package_group_id', found.map((s) => s.package_group_id))) {
    bought.set(x.package_group_id, [...(bought.get(x.package_group_id) || []), x]);
  }
  const togetherWith = (s) => bought.get(s.package_group_id) || [s];
  const payments = new Map((await rowsFor('payments', '*', 'id', found.flatMap(togetherWith).map((x) => x.payment_id))).map((p) => [p.id, p]));
  const paidFor = (s) => {
    const rows = s.payment_id ? [s] : togetherWith(s);
    const known = rows.map((x) => payments.get(x.payment_id)).filter((p) => p && !isNoShowFee(p));
    if (known.length) return known.some((p) => PAID.includes(p.status) && num(p.amount) > 0);
    // Old rows without a payment. A package was bought, whatever its rows say: better one task too many.
    return rows.some((x) => num(x.price) > 0) || parseInt(s.session_count, 10) > 1;
  };
  return found.filter(paidFor)
    .sort((a, b) => String(a.scheduled_date).localeCompare(String(b.scheduled_date)) || a.id.localeCompare(b.id))
    .map((s) => ({ id: s.id, psychologist_id: s.psychologist_id, month: String(s.scheduled_date).slice(0, 7), what: whatOf(s) }));
}

async function missing({ since = null, waiting = false } = {}) {
  const query = () => {
    const q = supabaseAdmin.from('sessions').select(COLUMNS).in('status', PAYABLE_STATUSES).or(NOT_ASSESSMENT);
    return (since ? q.gte('scheduled_date', since) : q).order('id');
  };
  return missingOf(await fetchAll(query), { waiting });
}

/** Once more, as the rows are now: a share can have been typed, or a rate set, while the rest was read. */
const stillMissing = async (found) => missingOf(await fetchAllByIds(found.map((s) => s.id), (part) => supabaseAdmin.from('sessions').select(COLUMNS).in('id', part).order('id')));

function textOf(found) {
  const n = found.length;
  const ids = found.map((s) => s.id);
  return {
    title: `${n} session${n === 1 ? '' : 's'} held without a share, no rate for ${[...new Set(found.map((s) => s.what))].sort().join(', ')}`,
    details: [
      `Held in ${found[0].month} and paid for, but the therapist's share is ₹0, because the rate sheet had no rate for them. The payout pages show them as not due.`,
      'Add the rate to the therapist\'s rates, or set the share on the session. A session that was completed with ₹0 keeps it: set its share by hand. This task counts again every day and closes by itself. If ₹0 is right, close it: it opens again only for another session.',
      '',
      'Sessions:',
      ...ids.slice(0, LISTED),
      ...(n > LISTED ? [`and ${n - LISTED} more`] : []),
    ].join('\n'),
  };
}
const countIn = (task) => parseInt(task.title, 10) || 0;
const CLOSED = ['done', 'cancelled'];

/** Written only to the task as it was read, so nothing somebody just did to it is lost. */
async function change(task, fields) {
  const { data, error } = await supabaseAdmin.from('tasks').update({ ...fields, updated_at: new Date().toISOString() })
    .eq('id', task.id).eq('updated_at', task.updated_at).select('id');
  if (error) throw error;
  return data.length > 0;
}

async function write(key, found, finance, name) {
  const { createTask } = require('../controllers/tasksController');
  for (let i = 0; i < TRIES; i += 1) {
    const { data: task, error } = await supabaseAdmin.from('tasks').select('id, title, details, status, updated_at').eq('auto_key', key).maybeSingle();
    if (error) throw error;
    if (!task) {
      if (!found.length) return 0;
      const made = await createTask({
        ...textOf(found), assignee_type: 'team', assignee_id: finance.id, priority: 'high',
        link_type: 'therapist', link_id: found[0].psychologist_id, link_label: name, auto_key: key,
      }, { type: 'system' });
      if (made) return 1;
      continue; // another run made it a moment ago
    }
    const closed = CLOSED.includes(task.status);
    if (!found.length) {
      if (closed) return 0;
      if (await change(task, { title: 'Every held session has its share again', details: null, status: 'done', completed_at: new Date().toISOString() })) return 0;
      continue;
    }
    const text = textOf(found);
    if (closed) {
      const known = String(task.details || '');
      if (found.length <= countIn(task) && found.slice(0, LISTED).every((s) => known.includes(s.id))) return 0;
      if (await change(task, { ...text, status: 'todo', completed_at: null })) return 1;
      continue;
    }
    if (task.title === text.title && task.details === text.details) return 0;
    if (await change(task, text)) return 0;
  }
  return 0; // somebody works on it right now: the next run
}

async function run(finance) {
  const since = env.SHARE_TASKS_SINCE;
  if (!since) return 0;
  const found = await missing({ since });
  const now = found.length ? await stillMissing(found) : [];
  const groups = new Map();
  for (const s of now) {
    const key = `${KEY}${s.psychologist_id}:${s.month}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(s);
  }
  const open = await fetchAll(() => supabaseAdmin.from('tasks').select('id, auto_key').like('auto_key', `${KEY}%`).not('status', 'in', '(done,cancelled)').order('id'));
  const names = new Map((await rowsFor('psychologists', 'id, first_name, last_name', 'id', now.map((s) => s.psychologist_id)))
    .map((p) => [p.id, `${p.first_name || ''} ${p.last_name || ''}`.trim()]));
  let made = 0;
  for (const key of new Set([...groups.keys(), ...open.map((t) => t.auto_key)])) {
    const list = groups.get(key) || [];
    made += await write(key, list, finance, (list.length && names.get(list[0].psychologist_id)) || 'Therapist');
  }
  return made;
}

module.exports = { run, missing, missingOf, whatOf };
