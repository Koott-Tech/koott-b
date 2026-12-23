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
const { isPaidCommission, isCoupleSession } = require('./sessionCommission');

const PAID_OUT = 'SESSION_PAID_OUT';
const CHANGED = 'SESSION_CHANGED';

/** Who was paid for this session, { id, name }, when that is not the therapist it would go to. */
async function paidOutElsewhere(session, newTherapistId) {
  const { data: rows, error } = await supabaseAdmin.from('commission_history')
    .select('id, psychologist_id, payment_status').eq('session_id', session.id).order('id');
  if (error) throw error;
  const row = (rows || []).find(isPaidCommission);
  if (!row) return null;
  if (String(row.psychologist_id || session.psychologist_id) === String(newTherapistId)) return null; // back to the one who was paid
  return whoWasPaid(session, row);
}

/** The therapist a paid commission row went to: { id, name }. */
async function whoWasPaid(session, row) {
  const id = row.psychologist_id || session.psychologist_id;
  const { data: person, error: nameError } = await supabaseAdmin.from('psychologists')
    .select('id, first_name, last_name').eq('id', id).maybeSingle();
  if (nameError) throw nameError;
  return { id, name: `${person?.first_name || ''} ${person?.last_name || ''}`.trim() || 'its therapist' };
}

const refusePaidOut = (res, { name }) => fail(res, 409, `This session was already paid out to ${name}, so its therapist can't be changed.`, PAID_OUT);
const refusePaidAmounts = (res, { name }) => fail(res, 409, `This session was already paid out to ${name}, so its amounts can't be changed.`, PAID_OUT);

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

/** What a session's therapist was to get by its commission rows, as long as it was not paid, typed by hand or not. Returns those rows. Only recalculateCommission() uses it, which nothing calls. */
async function clearUnsettledCommission(sessionId) {
  const { data, error } = await supabaseAdmin.from('commission_history').delete()
    .eq('session_id', sessionId).or(UNPAID).select('*');
  if (error) throw error;
  return data || [];
}

/**
 * A booking that became a couple package pays the couple package rate (story 5.3): the amount the
 * system wrote down for it before goes, but not one that was paid out or set by hand. The database
 * does that by itself in the step that changes the session (0071). koott-b asks for it only after it
 * put an old amount back, because the change may have come in between.
 */
const kindOf = (s) => `${isCoupleSession(s)}|${parseInt(s?.session_count, 10) || 1}`;
const becameCouplePackage = (before, after) => kindOf(before) !== kindOf(after) && isCoupleSession(after) && parseInt(after.session_count, 10) > 1;
async function forgetOldRate(sessionId) {
  const { error } = await supabaseAdmin.rpc('forget_old_rate', { p_session_id: sessionId });
  if (error) throw error;
}

/** Narrows a query of rows with a therapist to those of `id`. */
const ofTherapist = (query, id) => (id ? query.eq('psychologist_id', id) : query.is('psychologist_id', null));
/** … and to a session that nobody changed since its updated_at was read, as the text it was. */
const unchangedSince = (query, stamp) => (stamp ? query.eq('updated_at', stamp) : query.is('updated_at', null));
const UNPAID = 'payment_status.is.null,payment_status.neq.paid';

/**
 * Moving a session to another therapist while Mark as paid may settle it (both can press at the
 * same moment):
 *
 *   const move = await prepareMove(session, newTherapistId);
 *   if (move.paid) return refusePaidOut(res, move.paid);
 *   … saveSession(session, { …, updated_at: move.stamp }, { was: move.was }) …
 *   nothing saved: return refuseChange(res, …);        409 SESSION_CHANGED
 *   saved: await move.finish();
 *
 * The session is saved first, and only then does the row go that says what the last therapist was
 * to get. Until the session has moved, a payout therefore still finds the amount that was typed;
 * from then on that row counts for nothing, because it is another therapist's (rowCounts in
 * services/financeMoney.js). So a finish() that fails is only logged.
 *
 * Two things are done before, neither of which changes an amount: an old row that names no
 * therapist is put under the one it is for, and a row left behind of the therapist it goes to
 * (from an earlier move that could not finish) is deleted, as it would count again.
 *
 * Paying a session changes its updated_at (migration 0061 and the commission edit), so a move
 * prepared before that is not saved after it: move.was is compared in the database in the same
 * step as the move (0063, change_session). updated_at is passed on as the text the database
 * gave: a JavaScript date would lose its microseconds. Save move.stamp as the new updated_at: two
 * moves at once then notice each other too. Any failed step throws, before the session has moved.
 */
async function prepareMove(session, newTherapistId) {
  const { data: now, error } = await supabaseAdmin.from('sessions').select('id, psychologist_id, updated_at').eq('id', session.id).maybeSingle();
  if (error) throw error;
  const stamp = now?.updated_at ?? null;
  const from = session.psychologist_id || null;
  const was = { updated_at: stamp, psychologist_id: from };
  const paid = await paidOutElsewhere(session, newTherapistId);
  if (paid) return { paid };

  const { data: rows, error: readError } = await supabaseAdmin.from('commission_history')
    .select('id, psychologist_id, payment_status').eq('session_id', session.id).order('id');
  if (readError) throw readError;
  const is = (row, id) => String(row.psychologist_id || '').toLowerCase() === String(id || '').toLowerCase();
  const unpaid = (rows || []).filter((row) => !isPaidCommission(row));
  const ids = (list) => list.map((row) => row.id);
  const nobodys = from ? unpaid.filter((row) => !row.psychologist_id) : [];
  if (nobodys.length) {
    const { error: nameError } = await supabaseAdmin.from('commission_history').update({ psychologist_id: from }).in('id', ids(nobodys)).is('psychologist_id', null);
    if (nameError) throw nameError;
  }
  const leftBehind = unpaid.filter((row) => is(row, newTherapistId) && !is(row, from));
  if (leftBehind.length) {
    const { error: oldError } = await supabaseAdmin.from('commission_history').delete().in('id', ids(leftBehind)).eq('psychologist_id', newTherapistId).or(UNPAID);
    if (oldError) throw oldError;
  }

  // Read here and deleted by id after the move, and still never an amount typed in between: Finance's
  // edit counts only while the session is as it was read (updated_at). Saved before the move, it
  // stops the move; after it, it is refused, or it is for the new therapist, whom ofTherapist spares.
  const theirs = [...unpaid.filter((row) => is(row, from)), ...nobodys];
  const finish = async () => {
    if (!theirs.length) return;
    // Not one that was typed for, or paid to, the new therapist in the meantime.
    const { error: goneError } = await ofTherapist(supabaseAdmin.from('commission_history').delete().in('id', ids(theirs)).or(UNPAID), from);
    if (goneError) console.error(`[settledSession] the last therapist's commission row of session ${session.id} was left behind; it counts for nothing:`, goneError.message);
  };
  return { paid: null, was, finish, stamp: nextStamp(stamp) };
}

const refuseChanged = (res) => fail(res, 409, 'This session was changed by someone else just now, so nothing was saved. Please try again.', CHANGED);

module.exports = { PAID_OUT, CHANGED, paidOutElsewhere, refusePaidOut, whoWasPaid, refusePaidAmounts, ofTherapist, unchangedSince, clearUnsettledCommission, becameCouplePackage, forgetOldRate, nextStamp, prepareMove, refuseChanged };
