/**
 * Deleting a client (story 5.8): the money stays, the person goes. The database does it in one step
 * (erase_client, migration 0080); this asks it, and says in words why it refused.
 *
 *   deleteClient({ userId, clientId, by })
 *       → { ok: true, recordKept, outside, namesLeft }  outside: files, calendar entries and sheet rows
 *                                                       that the job `client-erasure` still removes;
 *                                                       namesLeft: staff's texts that still have the name,
 *                                                       because it can mean somebody else too
 *       → { ok: false, status, code, message, reasons: [{ code, count, message }] }
 *         Nothing was changed. Throws when it could not be found out or done: nothing was changed either.
 *   isErased(clientId)      a payment's client was deleted: nothing is booked for them any more
 *
 * What a therapist is still to get is worked out where finance works it out (financeMoney), before the
 * step; the database looks at everything else itself, with the client's rows locked.
 */
const { supabaseAdmin } = require('../config/supabase');
const { fetchAll } = require('../utils/fetchAll');

const n = (count, one, many) => `${count} ${count === 1 ? one : many}`;
const WHY = {
  REFUND_OPEN: () => 'A refund of this client is still open. Decide it first (Refunds), then delete the account.',
  PAYMENT_IN_PROGRESS: () => 'This client is paying for a booking just now. Try again in an hour.',
  PAYMENT_UNDECIDED: (c) => `${n(c, 'payment', 'payments')} of this client came in and nothing was booked for ${c === 1 ? 'it' : 'them'}. Finance decides first what happens with the money (Tasks).`,
  SESSION_TO_COME: (c) => `${n(c, 'session is', 'sessions are')} still to come. Cancel or hold ${c === 1 ? 'it' : 'them'} first.`,
  SESSION_NOT_CLOSED: (c) => `${n(c, 'session has', 'sessions have')} passed and nobody said how ${c === 1 ? 'it' : 'they'} went. Mark ${c === 1 ? 'it' : 'them'} completed, no-show or cancelled first.`,
  SESSIONS_LEFT: (c) => (c === 1 ? '1 paid session is left. Hold it or refund it first.' : `${c} paid sessions are left. Hold them or refund them first.`),
  THERAPIST_NOT_PAID: (c, noRate) => `The therapist was not yet paid for ${n(c, 'session', 'sessions')} of this client. Mark the payout as paid first (Payouts).${
    noRate ? ` For ${noRate} of them no rate was found: add the rate or set the share on the session first, also when it is ₹0.` : ''}`,
  RECORD_CHANGED: () => 'This client\'s record changed in this moment. Please look again.',
  NOT_A_CLIENT: () => 'This account is no client\'s any more. Please look again.',
};

/**
 * Held sessions of this client whose therapist gets nothing, as finance counts it. ₹0 because no rate
 * was found is not nothing: those (`noRate`) stand in the way until somebody set the share.
 */
async function nothingDue(clientId) {
  const { loadSessionMoney, isPayable } = require('./financeMoney');
  const noShare = require('../config/env').ASSESSMENT_PSYCHOLOGIST_ID || '00000000-0000-0000-0000-000000000000'; // as services/payouts.js
  const sessions = await fetchAll(() => supabaseAdmin.from('sessions')
    .select('id, psychologist_id, client_id, session_type, package_id, package_session_number, session_count, package_group_id, scheduled_date, original_scheduled_date, completion_date, created_at, updated_at, status, payment_id, price, therapist_commission')
    .eq('client_id', clientId).order('id'));
  const held = sessions.filter(isPayable);
  if (!held.length) return { ids: [], noRate: 0 };
  const money = await loadSessionMoney(sessions);
  const open = new Set((await require('./shareMissingTasks').missingOf(held.filter((s) => s.psychologist_id !== noShare), { waiting: true })).map((s) => s.id));
  held.filter((s) => s.psychologist_id !== noShare && money.isWaiting(s)).forEach((s) => open.add(s.id));
  return { ids: held.filter((s) => !open.has(s.id) && (s.psychologist_id === noShare || !(money.line(s).therapist > 0))).map((s) => s.id), noRate: open.size };
}

/** Two things at once can lock each other out. The database ends one of them, whole; that one is asked again. */
const lockedOut = (error) => ['40P01', '40001'].includes(error?.code);

async function deleteClient({ userId, clientId = null, by = null }) {
  const { ids: p_nothing_due, noRate } = await nothingDue(clientId || userId);
  const ask = () => supabaseAdmin.rpc('erase_client', { p_user: userId, p_client: clientId, p_by: by, p_nothing_due });
  let { data, error } = await ask();
  if (lockedOut(error)) ({ data, error } = await ask());
  if (error) throw Object.assign(new Error(`The client was not deleted: ${error.message}`), { code: error.code });
  if (data?.ok) {
    await require('../utils/tokenRevocation').revokeUserTokens(userId, 'deleted');
    return { ok: true, recordKept: data.record_kept, outside: data.outside, namesLeft: data.names_left || 0, clientId: data.client_id };
  }
  const reasons = (data?.reasons || []).map(({ code, count }) => ({ code, count, message: WHY[code]?.(count, noRate) }));
  if (!reasons.length) throw new Error('The database gave no answer about deleting this client');
  if (reasons[0].code === 'GONE') return { ok: false, status: 404, code: 'NOT_FOUND', message: 'User not found', reasons: [] };
  return { ok: false, status: 409, code: reasons[0].code, message: `Nothing was deleted. ${reasons.map((r) => r.message).join(' ')}`, reasons };
}

async function isErased(clientId) {
  if (!clientId) return false;
  const { data, error } = await supabaseAdmin.from('clients').select('erased_at').eq('id', clientId).maybeSingle();
  if (error) {
    if (require('../utils/schemaReady').isMissing(error)) return false; // before 0080 nobody was
    throw error;
  }
  return Boolean(data?.erased_at);
}

module.exports = { deleteClient, isErased, nothingDue };
