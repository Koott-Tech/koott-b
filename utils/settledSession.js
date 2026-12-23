/**
 * A session whose payout is settled stays with the therapist who was paid (story 5.5).
 *
 * Moved to someone else, it would never be due to them, because it is already paid; the
 * Completed tab would show them money they did not get, and it would vanish from the other's.
 * Every path that changes a session's therapist asks here before it changes anything, and again
 * with prepareMove() just before it writes: the admin transfer (which a client's own switch also
 * uses) and the staff edit (which the undo also uses).
 *
 *   const paid = await paidOutElsewhere(session, newTherapistId);
 *   if (paid) return refusePaidOut(res, paid);        409 SESSION_PAID_OUT
 *
 * A failed read throws: not knowing is no reason to move it.
 */
const { supabaseAdmin } = require('../config/supabase');
const { fail } = require('./envelope');
const { isPaidCommission } = require('./sessionCommission');

const PAID_OUT = 'SESSION_PAID_OUT';
const CHANGED = 'SESSION_CHANGED';

/** Who was paid for this session, { id, name }, when that is not the therapist it would go to. */
async function paidOutElsewhere(session, newTherapistId) {
  const { data: rows, error } = await supabaseAdmin.from('commission_history')
    .select('id, psychologist_id, payment_status').eq('session_id', session.id).order('id');
  if (error) throw error;
  const row = (rows || []).find(isPaidCommission);
  if (!row) return null;
  const id = row.psychologist_id || session.psychologist_id;
  if (String(id) === String(newTherapistId)) return null; // back to the one who was paid
  const { data: person, error: nameError } = await supabaseAdmin.from('psychologists')
    .select('id, first_name, last_name').eq('id', id).maybeSingle();
  if (nameError) throw nameError;
  return { id, name: `${person?.first_name || ''} ${person?.last_name || ''}`.trim() || 'its therapist' };
}

const refusePaidOut = (res, { name }) => fail(res, 409, `This session was already paid out to ${name}, so its therapist can't be changed.`, PAID_OUT);

/**
 * A new updated_at for a session: now to the microsecond, and always later than `last`, the one
 * it had. Production's database lists no trigger, so there the value written is the value kept,
 * and two changes within one millisecond must not look like one. Where the trigger is (0001), the
 * database puts its own time there.
 */
function nextStamp(last = null) {
  const text = last ? String(last) : null;
  const before = text ? BigInt(Math.floor(Date.parse(text))) * 1000n + BigInt(((/\.(\d+)/.exec(text) || [])[1] || '').padEnd(6, '0').slice(3, 6)) : 0n;
  const now = BigInt(Date.now()) * 1000n + ((process.hrtime.bigint() / 1000n) % 1000n);
  const next = now > before ? now : before + 1n;
  return `${new Date(Number(next / 1000n)).toISOString().slice(0, -1)}${String(next % 1000n).padStart(3, '0')}+00:00`;
}

/** What a session's therapist was to get by its commission rows, as long as it was not paid. Returns those rows. */
async function clearUnsettledCommission(sessionId) {
  const { data, error } = await supabaseAdmin.from('commission_history').delete()
    .eq('session_id', sessionId).or('payment_status.is.null,payment_status.neq.paid').select('*');
  if (error) throw error;
  return data || [];
}

/**
 * Moving a session to another therapist while Mark as paid may settle it (both can press at the
 * same moment):
 *
 *   const move = await prepareMove(session, newTherapistId);
 *   if (move.paid) return refusePaidOut(res, move.paid);
 *   … move.onlyIfUnchanged(update query) …        saves nothing when the session changed since
 *   nothing saved: await move.undo(); return refuseChanged(res);        409 SESSION_CHANGED
 *
 * It remembers the session's updated_at, looks whether it was paid, and takes away what the last
 * therapist was to get: the commission rows not yet paid. (sessions.therapist_commission is
 * cleared with the move itself.) Paying a session changes its updated_at (migration 0061 and the
 * commission edit), so a move prepared before that is not saved after it. updated_at is passed on
 * as the text the database gave: a JavaScript date would lose its microseconds.
 * Save move.stamp as the new updated_at: two moves at once then notice each other too.
 * undo() puts the rows back as they were, with an amount that was typed by hand. Any failed step
 * throws, before the session has moved.
 */
async function prepareMove(session, newTherapistId) {
  const { data: now, error } = await supabaseAdmin.from('sessions').select('id, psychologist_id, updated_at').eq('id', session.id).maybeSingle();
  if (error) throw error;
  const stamp = now?.updated_at ?? null;
  const onlyIfUnchanged = (query) => {
    const same = stamp === null ? query.is('updated_at', null) : query.eq('updated_at', stamp);
    return session.psychologist_id ? same.eq('psychologist_id', session.psychologist_id) : same.is('psychologist_id', null);
  };
  const paid = await paidOutElsewhere(session, newTherapistId);
  if (paid) return { paid };
  const removed = await clearUnsettledCommission(session.id);

  const undo = async () => {
    if (!removed.length) return;
    // Not when it was paid or typed again in the meantime, or is another therapist's by now.
    const { data: there } = await supabaseAdmin.from('commission_history').select('id').eq('session_id', session.id).order('id');
    const { data: held } = await supabaseAdmin.from('sessions').select('id, psychologist_id').eq('id', session.id).maybeSingle();
    if (there?.length || (held && held.psychologist_id !== now?.psychologist_id)) return;
    const { error: insertError } = await supabaseAdmin.from('commission_history').insert(removed);
    if (insertError) console.error(`[settledSession] the commission row of session ${session.id} was not put back:`, insertError.message);
  };
  return { paid: null, onlyIfUnchanged, undo, stamp: nextStamp(stamp) };
}

const refuseChanged = (res) => fail(res, 409, 'This session was changed by someone else just now, so nothing was saved. Please try again.', CHANGED);

module.exports = { PAID_OUT, CHANGED, paidOutElsewhere, refusePaidOut, clearUnsettledCommission, nextStamp, prepareMove, refuseChanged };
