/**
 * Therapist payouts (story 5.5): who is due what, what was settled, and settling it.
 *
 *   listPending({ from, to, psychologistId, listOnly, includeDetails })
 *   listSettled({ from, to, psychologistId, listOnly, status })
 *   markPaid({ psychologistId, sessionIds, from, to, ... })
 *   notPaidOut(psychologistId)   how many held sessions, of any day, the therapist is still owed for
 *
 * Due: work done in the period and not yet paid, that is a completed session or one the client
 * did not show up for. Not yet due: booked in the period and still to be held. A session is in
 * one of the two. The period goes by the session's date, so a session marked complete late stays
 * in the month it was held.
 *
 * Waiting: due, but neither the therapist's rate nor Koott's part is entered for it (story 5.8). It is in no
 * sum and is not paid until one of them is; the job payouts-without-a-rate tells Finance and Admin.
 *
 * The two tabs and Mark as paid use the same amounts (services/financeMoney.js), so what is paid
 * is what was shown. Marking is one call to a database function (migration 0061) that saves all
 * of it or nothing, and refuses what is already paid.
 */
const env = require('../config/env');
const { supabaseAdmin } = require('../config/supabase');
const { fetchAll, fetchAllByIds } = require('../utils/fetchAll');
const { isUnknownColumn } = require('../utils/optionalColumns');
const { todayIst } = require('../utils/istDate');
const { getSessionBookingCreatedAtIso } = require('../utils/sessionBookingCreatedAt');
const { isPackageSessionLike, isPaidCommission, NOT_ASSESSMENT } = require('../utils/sessionCommission');
const { PAYABLE_STATUSES, NOT_DUE_STATUSES, isPayable, loadSessionMoney, loadHistory, withPaidSessions, rowsFor, waitFields, NO_PRICE, r2 } = require('./financeMoney');

const SESSION_COLUMNS = 'id, psychologist_id, client_id, session_type, package_id, package_session_number, session_count, package_group_id, scheduled_date, original_scheduled_date, completion_date, created_at, updated_at, status, payment_id, price, therapist_commission';
const THERAPIST_COLUMNS = 'id, first_name, last_name, email, phone, cover_image_url';

const sum = (rows, amountOf) => r2(rows.reduce((total, row) => total + amountOf(row), 0));
const byName = (a, b) => {
  const name = (row) => `${row.psychologist?.first_name || ''} ${row.psychologist?.last_name || ''}`.trim();
  return name(a).localeCompare(name(b)) || String(a.psychologist_id).localeCompare(String(b.psychologist_id));
};
const inOrder = (a, b) => String(a.scheduled_date || '').localeCompare(String(b.scheduled_date || '')) || String(a.id).localeCompare(String(b.id));

/**
 * Sessions a payout screen can show. `apply` narrows the query and is called for every page.
 * psychologistId: only that therapist's; paidToo: also those they were paid for that moved since.
 */
async function readSessions(apply, { psychologistId = null, paidToo = false } = {}) {
  const query = () => apply(supabaseAdmin.from('sessions').select(SESSION_COLUMNS).or(NOT_ASSESSMENT)).order('id');
  const own = await fetchAll(() => (psychologistId ? query().eq('psychologist_id', psychologistId) : query()));
  const rows = paidToo ? await withPaidSessions(psychologistId, own, query) : own;
  return rows.filter((s) => s.psychologist_id && s.session_type !== 'free_assessment').sort(inOrder);
}

async function readTherapists(ids) {
  const read = (columns) => rowsFor('psychologists', columns, 'id', ids);
  try { return new Map((await read(THERAPIST_COLUMNS)).map((p) => [p.id, p])); } catch (error) {
    if (!isUnknownColumn(error)) throw error;
    return new Map((await read('id, first_name, last_name, email, phone')).map((p) => [p.id, p]));
  }
}

/** Name and email per client. The address is on users.email when clients.email is empty. */
async function readClients(ids) {
  const clients = await rowsFor('clients', 'id, first_name, last_name, email, user_id', 'id', ids);
  const users = await rowsFor('users', 'id, email', 'id', clients.filter((c) => !c.email).map((c) => c.user_id));
  const emailOf = new Map(users.map((u) => [u.id, u.email]));
  return new Map(clients.map((c) => [c.id, {
    name: `${c.first_name || ''} ${c.last_name || ''}`.trim() || '—',
    email: c.email || emailOf.get(c.user_id) || null,
  }]));
}

const groupByTherapist = (sessions, therapistOf) => {
  const groups = new Map();
  for (const s of sessions) {
    const id = therapistOf(s);
    if (!groups.has(id)) groups.set(id, []);
    groups.get(id).push(s);
  }
  return groups;
};

const countBy = (sessions, typeOf) => sessions.reduce((counts, s) => {
  const type = typeOf(s);
  counts[type] = (counts[type] || 0) + 1;
  return counts;
}, {});

async function listPending({ from, to, psychologistId = null, listOnly = false, includeDetails = true }) {
  const sessions = await readSessions((q) => q.in('status', [...PAYABLE_STATUSES, ...NOT_DUE_STATUSES])
    .gte('scheduled_date', from).lte('scheduled_date', to), { psychologistId });
  const history = await loadHistory(sessions);
  const open = sessions.filter((s) => !isPaidCommission(history.get(s.id)));
  const details = includeDetails && !listOnly;
  const [money, therapists, clients] = await Promise.all([
    loadSessionMoney(open),
    readTherapists(open.map((s) => s.psychologist_id)),
    details ? readClients(open.map((s) => s.client_id)) : new Map(),
  ]);

  const typeOf = (s) => money.packageType(s) || 'individual';
  const labelOf = (s) => {
    const type = typeOf(s);
    const count = parseInt(s.session_count, 10) || 1;
    const number = parseInt(s.package_session_number, 10) || null;
    const place = number ? `${number}/${count}` : null;
    if (type.startsWith('couple_package_')) return `Couple Package ${place || type.replace('couple_package_', '')}`;
    if (type.startsWith('package_')) return `Package ${place || type.replace('package_', '')}`;
    return money.isCouple(s) ? 'Couple' : 'Individual';
  };
  const detail = (s, state) => {
    const first = money.isFirst(s);
    const client = clients.get(s.client_id);
    const { amount, therapist, koott } = money.line(s);
    return {
      session_id: s.id,
      session_date: s.scheduled_date,
      client_name: client?.name || '—',
      client_email: client?.email || null,
      booked_at: getSessionBookingCreatedAtIso(s) || s.created_at || null,
      session_type: typeOf(s),
      session_type_label: labelOf(s),
      is_couple: money.isCouple(s),
      rate_reason: money.rateReason(s),
      session_sequence: first ? 'first' : 'followup',
      session_sequence_label: first ? 'First' : 'Follow-up',
      is_first_session: money.isClientFirst(s),
      is_package_first_for_client: money.isPackageFirst(s),
      package_session_number: parseInt(s.package_session_number, 10) || null,
      session_count: parseInt(s.session_count, 10) || 1,
      session_amount: amount,
      doctor_wallet: therapist,
      company_commission: koott,
      status: s.status,
      payout_status: state,
      ...waitFields(money, s),
    };
  };

  return [...groupByTherapist(open, money.payee)].map(([id, list]) => {
    const waiting = list.filter(money.isWaiting);
    const due = list.filter((s) => isPayable(s) && !money.isWaiting(s));
    const later = list.filter((s) => !isPayable(s));
    const dueShare = sum(due, (s) => money.line(s).therapist);
    const dueKoott = sum(due, (s) => money.line(s).koott);
    const laterShare = sum(later, (s) => money.line(s).therapist);
    const laterKoott = sum(later, (s) => money.line(s).koott);
    const state = dueShare > 0 ? 'pending' : 'not_due';
    return {
      id, // the therapist's id: a pending payout has no record yet
      psychologist_id: id,
      psychologist: therapists.get(id) || null,
      total_sessions: list.length,
      profile_total_sessions: list.length,
      completed_sessions: due.length, // due: completed, or no-show
      waiting_sessions: waiting.length,
      upcoming_sessions: later.length,
      cancelled_sessions: null,
      session_counts_by_type: countBy(list, typeOf),
      total_doctor_wallet: dueShare,
      pending_payout_amount: dueShare,
      total_company_commission: dueKoott,
      profile_company_earnings: r2(dueKoott + laterKoott),
      profile_gross_revenue: r2(dueShare + dueKoott + laterShare + laterKoott),
      profile_doctor_earnings: dueShare,
      profile_payout_paid: null,
      profile_payout_not_due: laterShare,
      not_due_payout: laterShare,
      not_due_company_earnings: laterKoott,
      payout_state: state,
      payment_status: state,
      has_payable_sessions: state === 'pending',
      can_mark_paid: state === 'pending',
      total_commission: dueKoott,
      net_payout: dueShare,
      session_details: details ? [...due.map((s) => detail(s, 'pending')), ...[...waiting, ...later].map((s) => detail(s, 'not_due'))] : [],
    };
  }).sort(byName);
}

/**
 * status 'completed': paid sessions in the period (the Completed tab). 'pending': sessions still
 * to be held, by the day they were booked. Neither: every session in the period.
 */
async function listSettled({ from, to, psychologistId = null, listOnly = false, status }) {
  const assessment = env.ASSESSMENT_PSYCHOLOGIST_ID || '00000000-0000-0000-0000-000000000000';
  const read = await readSessions((q) => {
    let query = q.in('status', status === 'completed' ? PAYABLE_STATUSES : [...PAYABLE_STATUSES, ...NOT_DUE_STATUSES]);
    if (from && to && status === 'pending') {
      query = query.gte('created_at', `${from}T00:00:00+05:30`).lte('created_at', `${to}T23:59:59.999+05:30`);
    } else if (from && to) query = query.gte('scheduled_date', from).lte('scheduled_date', to);
    return query;
  }, { psychologistId, paidToo: true });
  let sessions = read.filter((s) => s.psychologist_id !== assessment);
  if (status === 'pending') sessions = sessions.filter((s) => s.status !== 'completed');
  if (status === 'completed') {
    const history = await loadHistory(sessions);
    sessions = sessions.filter((s) => isPaidCommission(history.get(s.id)));
  }
  const money = await loadSessionMoney(sessions);
  sessions = sessions.filter((s) => money.countsFor(s, psychologistId));
  const [therapists, clients] = await Promise.all([
    readTherapists(sessions.map(money.payee)),
    listOnly ? new Map() : readClients(sessions.map((s) => s.client_id)),
  ]);

  const typeOf = (s) => (isPackageSessionLike(s) || s.package_id ? 'package' : 'individual');
  return [...groupByTherapist(sessions, money.payee)].filter(([id]) => therapists.has(id)).map(([id, list]) => {
    const p = therapists.get(id);
    return {
      psychologist_id: id,
      psychologist: { id: p.id, first_name: p.first_name, last_name: p.last_name, email: p.email },
      total_sessions: list.length,
      waiting_sessions: list.filter(money.isWaiting).length,
      total_company_commission: sum(list, (s) => money.line(s).koott),
      total_doctor_wallet: sum(list, (s) => money.line(s).therapist),
      session_counts_by_type: countBy(list, typeOf),
      session_details: listOnly ? [] : list.map((s) => {
        const first = money.isFirst(s);
        const client = clients.get(s.client_id);
        const { amount, therapist, koott } = money.line(s);
        return {
          session_id: s.id,
          session_date: s.scheduled_date,
          client_name: client?.name || '—',
          client_email: client?.email || null,
          booked_at: getSessionBookingCreatedAtIso(s) || s.created_at || null,
          session_type: typeOf(s),
          is_couple: money.isCouple(s),
          rate_reason: money.rateReason(s),
          session_sequence: first ? 'first' : 'followup',
          session_sequence_label: first ? 'First' : 'Follow-up',
          is_first_session: money.isClientFirst(s),
          is_package_first_for_client: money.isPackageFirst(s),
          status: s.status,
          session_amount: amount,
          company_commission: koott,
          doctor_wallet: therapist,
          ...waitFields(money, s),
        };
      }),
    };
  }).sort(byName);
}

/** Why nothing was paid: { status, code, message }. The API answers these as they are. */
const REFUSED = {
  none: { status: 404, code: 'NOTHING_TO_PAY', message: 'No completed sessions found for this psychologist in the selected payout' },
  paid: { status: 409, code: 'ALREADY_PAID', message: 'These sessions are already marked as paid. Nothing new to pay.' },
  changed: { status: 409, code: 'PAYOUT_CHANGED', message: 'These sessions have changed since they were read. Nothing was marked. Reload and check the amount.' },
  busy: { status: 409, code: 'PAYOUT_BUSY', message: 'Someone else is changing these sessions right now. Nothing was marked. Please try again.' },
  waits: { status: 409, code: 'NO_RATE_ENTERED', message: "No rate is entered for these sessions, so they wait. Enter the therapist's rate or Koott's part first. Nothing was marked." },
  // Some of them, or all, for the other reason: only Koott's part of a package is entered, and its price is not known.
  noPrice: { status: 409, code: 'NO_RATE_ENTERED', message: "No rate is entered for these sessions, or it is not known what was paid for their package, so they wait. Enter the therapist's rate or type the therapist's amount. Nothing was marked." },
  notReady: { status: 503, code: 'DATABASE_UPDATE_NEEDED', message: 'Mark as paid needs the database update first: run supabase/migrations/0061_settle_therapist_payout.sql.' },
};

/**
 * Pay a therapist for the given sessions, exactly those or none, or for everything still due in
 * the period. One that waits for a rate is never paid: a list with one in it is refused, since the person
 * saw it at another amount, and of a period the others are paid.
 * Answers { refused } (see REFUSED) or { payout, sessionCount, therapistTotal, waiting }.
 */
async function markPaid({ psychologistId, sessionIds = [], from = null, to = null, tdsPercent, note, userId = null }) {
  const ids = [...new Set(sessionIds.map(String))];
  const read = ids.length
    ? await fetchAllByIds(ids, (part) => supabaseAdmin.from('sessions').select(SESSION_COLUMNS).in('id', part)
      .eq('psychologist_id', psychologistId).in('status', PAYABLE_STATUSES).order('id'))
    : await readSessions((q) => q.in('status', PAYABLE_STATUSES)
      .gte('scheduled_date', from).lte('scheduled_date', to), { psychologistId });
  const sessions = read.filter((s) => s.session_type !== 'free_assessment');
  if (!sessions.length) return { refused: REFUSED.none };
  // A session on the person's list that is no longer payable: the amount they saw is not right.
  if (ids.length && sessions.length !== ids.length) return { refused: REFUSED.changed };

  const money = await loadSessionMoney(sessions);
  const open = sessions.filter((s) => !isPaidCommission(money.history(s)));
  if (!open.length) return { refused: REFUSED.paid };
  // Some of the list were paid in the meantime: the total the person saw is not what is owed now.
  if (ids.length && open.length !== sessions.length) return { refused: REFUSED.changed };
  const unpaid = open.filter((s) => !money.waits(s));
  const waiting = open.length - unpaid.length;
  const noPrice = open.some((s) => money.waitReason(s) === NO_PRICE);
  if (!unpaid.length) return { refused: noPrice ? REFUSED.noPrice : REFUSED.waits };
  if (ids.length && waiting) {
    const some = waiting === 1 ? '1 of these sessions, so it waits' : `${waiting} of these sessions, so they wait`;
    const why = noPrice
      ? `${waiting} of these sessions wait${waiting === 1 ? 's' : ''}: no rate is entered, or it is not known what was paid for the package`
      : `No rate is entered for ${some}`;
    return { refused: { ...REFUSED.waits, message: `${why}. Nothing was marked. Reload to pay the others.` } };
  }

  const { data, error } = await supabaseAdmin.rpc('settle_therapist_payout', {
    p_psychologist_id: psychologistId,
    p_sessions: unpaid.map((s) => {
      const { amount, koott } = money.line(s);
      const row = money.ledger(s);
      return {
        id: s.id,
        amount,
        koott,
        scheduled_date: s.scheduled_date ?? null,
        price: s.price ?? null,
        therapist_commission: s.therapist_commission ?? null,
        ledger_id: row?.id ?? null,
        ledger_amount: row?.session_amount ?? null,
        ledger_koott: row?.commission_amount ?? null,
      };
    }),
    p_tds_percent: tdsPercent,
    p_payout_date: todayIst(),
    p_notes: note(unpaid.length),
    p_user_id: userId,
  });
  if (error) {
    if (['55P03', '40P01'].includes(error.code)) return { refused: REFUSED.busy };
    if (['PGRST202', '42883'].includes(error.code)) return { refused: REFUSED.notReady };
    throw error;
  }
  if (!data?.ok) return { refused: { already_paid: REFUSED.paid, nothing_to_pay: REFUSED.none }[data?.reason] || REFUSED.changed };
  return { payout: data.payout, sessionCount: data.sessions, therapistTotal: Number(data.therapist_total), waiting };
}

/**
 * Asked before a therapist is deleted. Owed: due with a share above ₹0, waiting for a rate, or at ₹0 only because no
 * rate was found (shareMissingTasks.js). A share that really is ₹0 is not. Throws when anything cannot be read.
 */
async function notPaidOut(psychologistId) {
  const sessions = await readSessions((q) => q.in('status', PAYABLE_STATUSES), { psychologistId });
  const money = await loadSessionMoney(sessions);
  const open = sessions.filter((s) => !isPaidCommission(money.history(s)));
  const noShare = new Set((await require('./shareMissingTasks').missingOf(open)).map((s) => s.id));
  return open.filter((s) => money.isWaiting(s) || money.line(s).therapist > 0 || noShare.has(s.id)).length;
}

module.exports = { listPending, listSettled, markPaid, notPaidOut };
