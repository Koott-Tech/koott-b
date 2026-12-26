/**
 * Refunds that Razorpay makes, and what became of each (story 5.8).
 *
 * A refund is only "sent", "refused" or "unknown". Refused: Razorpay said no (isClearNo). Every
 * other end without an answer, a timeout above all, is unknown: Razorpay may have taken it. The
 * request then stays `processing` with razorpay_status 'unknown', nobody can send it again or
 * enter it by hand, and Razorpay's own list settles it: at once, by its notice, by the
 * `refund-check` job, or when staff press Check.
 *
 *   refundsAtRazorpay(rzp, paymentId)  every refund of a payment that did not fail ({ failed: true }: those too)
 *   sendRefund(rzp, paymentId, body, key)  sends it once, with its idempotency key
 *   settle(refund, requestId)          writes down what Razorpay says (0063, settle_refund)
 *   settleFromList(request)            looks for this request's refund in Razorpay's list
 *   checkOpenRefunds()                 the job: every refund still waiting for an answer
 *   failedRefundsDone(request)         closes Operations' task for a refund that failed after it was sent
 *   notReached(e)                      Razorpay could not be asked, or does not know the payment
 *
 * What goes back without anybody pressing Refund (mayGoByItself): a payment whose time was taken
 * while the client paid (marked refund_requests.slot_taken), a single session cancelled 24 h or
 * more ahead, and one of a package under PACKAGE_SESSION_REFUND=share. Nothing else, ever: the
 * claim in the database refuses the rest as well (0063, claim_refund).
 *
 * The key is a second line only. Razorpay's documentation (story 5.8, Notes) promises one refund
 * for one key, but not for how long it remembers the key.
 */
const env = require('../config/env');
const { supabaseAdmin } = require('../config/supabase');
const { rupees } = require('./refunds');

/** Razorpay's answer to a refund is not waited for longer than this; without one it is unknown. */
const ANSWER_MS = 30 * 1000;
/** A claim this old without an answer was cut off (the process stopped, or the answer was lost). */
const CUT_OFF_MS = 2 * 60 * 1000;
/** After this long, a person who looked in Razorpay's dashboard may say it was never sent. */
const NOT_SENT_HOURS = 24;

const seen = (x) => ({
  id: x.id, amount: rupees(Number(x.amount) / 100), status: x.status,
  request_id: x.notes?.refund_request_id || null, key: x.notes?.refund_key || null, reason: x.notes?.reason || null,
});

async function refundsAtRazorpay(rzp, razorpayPaymentId, { failed = false } = {}) {
  const out = [];
  for (let skip = 0; ; skip += 100) {
    const page = await require('./razorpayRecovery').ifTheyPaid(() => rzp.payments.fetchMultipleRefund(razorpayPaymentId, { count: 100, skip }));
    const items = page?.items || [];
    items.filter((x) => x && (failed || x.status !== 'failed')).forEach((x) => out.push(seen(x)));
    if (items.length < 100) return out;
  }
}

/** Did Razorpay itself say no? A timeout, 408, 409 (still being handled), 429 and 5xx are no answer. */
const isClearNo = (e) => {
  const code = Number(e?.statusCode);
  return code >= 400 && code < 500 && ![408, 409, 429].includes(code);
};

/** Before anything is sent: what the caller answers when the payment or its refunds could not be read. */
const notReached = (e) => ([400, 404].includes(Number(e?.statusCode))
  ? { message: `Razorpay could not find this payment: ${e?.error?.description || e?.message || 'unknown error'}` }
  : { message: 'Razorpay did not answer, so nothing was sent or changed. Please try again in a few minutes.', code: 'RAZORPAY_NOT_REACHED' });

/** getRazorpayInstance() makes a new instance each time, so the header is on this refund only. */
async function sendRefund(rzp, razorpayPaymentId, body, key) {
  const http = rzp.api?.rq?.defaults;
  if (http) {
    http.timeout = ANSWER_MS;
    http.headers = { ...http.headers, 'X-Refund-Idempotency': key };
  }
  return seen(await rzp.payments.refund(razorpayPaymentId, body));
}

const inr = (n) => `₹${Number(n || 0).toLocaleString('en-IN')}`;
const nowIso = () => new Date().toISOString();

/** One task for a team; the same auto_key makes no second one. Never throws: false when it was not written. */
async function teamTask(name, fields) {
  try {
    const team = await require('./people').teamByName(name);
    await require('../controllers/tasksController').createTask({ assignee_type: 'team', assignee_id: team.id, priority: 'high', ...fields }, { type: 'system' });
    return true;
  } catch (e) { console.warn('refunds: no task', fields.auto_key, e.message); return false; }
}
const financeTask = (fields) => teamTask('Finance', fields);

/**
 * Razorpay took a refund and could not complete it later. Koott told the client that somebody writes
 * to them, so Operations, who handle refund requests, get one task per refund number.
 */
const failedRefundTask = (r, amount) => {
  const { clientRef } = require('../controllers/refundsController');
  return teamTask('Operations', {
    title: `A refund failed: send it again and write to the client${r.client_id ? ` (${clientRef(r.client_id)})` : ''}, ${inr(amount || r.amount_suggested)}`,
    details: `Razorpay could not complete refund ${r.razorpay_refund_id}. The client read that we will write to them. Open the refund request, send it again or record how it was refunded, and tell the client.`,
    link_type: 'url', link_url: `/admin/bookings?refund=${r.id}`, link_label: 'Refund request', auto_key: `refund-failed:${r.id}:${r.razorpay_refund_id}`,
  });
};

/** The request is refunded or refused: nothing is left to do for the refunds of it that failed. */
const failedRefundsDone = (r) => supabaseAdmin.from('tasks').update({ status: 'done', completed_at: nowIso(), updated_at: nowIso() })
  .like('auto_key', `refund-failed:${r.id}:%`).not('status', 'in', '(done,cancelled)').then(() => {}, () => {});

/**
 * What follows once: the client's email when a refund of a cancelled session is on its way,
 * the staff task closed, or a task for a refund that failed or no longer fits its request.
 */
async function afterSettling(out, amount) {
  const r = out.request;
  if (['processing', 'refunded'].includes(r.status) && r.session_id) {
    await supabaseAdmin.from('tasks').update({ status: 'done', completed_at: nowIso(), updated_at: nowIso() })
      .eq('auto_key', `refund:${r.session_id}`).not('status', 'in', '(done,cancelled)').then(() => {}, () => {});
  }
  if (r.status === 'refunded') await failedRefundsDone(r);
  // Told again it is 'known', so this comes once. Not when 'rejected': an extra refund that needs nobody.
  if (out.what === 'failed' && r.status === 'failed') await failedRefundTask(r, amount);
  if (!out.first) return;
  if (out.what === 'request' && r.session_id) {
    const { tellClient, CLIENT_WORDS } = require('../controllers/refundsController');
    await tellClient(r.client_id, ...CLIENT_WORDS.onItsWay({ amount: r.amount_refunded, reference: r.razorpay_refund_id }));
  }
  if (out.what === 'extra') {
    await financeTask({
      title: `Check a second refund: ${inr(r.amount_refunded)} went back to a client`, details: r.reason, auto_key: `refund-extra:${r.razorpay_refund_id}`,
    });
  }
}

/**
 * Write down one refund of Razorpay's. Telling it twice, or from two places at once, changes
 * nothing more. Throws when the database does not answer.
 * @returns {Promise<{ what: 'request'|'known'|'failed'|'extra', first: boolean, request: object } | null>}
 *          null: no request of ours knows this refund
 */
async function settle(refund, requestId = refund.request_id) {
  const { data, error } = await supabaseAdmin.rpc('settle_refund', {
    p_request_id: requestId || null, p_refund_id: refund.id, p_amount: refund.amount || null, p_status: refund.status || 'pending', p_key: refund.key || null,
  });
  if (error) throw error;
  if (!data) throw new Error('settle_refund gave no answer (migration 0063)');
  if (!data.ok) return null;
  await afterSettling(data, refund.amount);
  return data;
}

/**
 * This request's refund as Razorpay lists it, written down; null when it is not there. One that
 * Razorpay lists as failed settles the try that is waiting for an answer, and nothing else.
 * Throws when the list cannot be read.
 */
async function settleFromList(request, rzp = require('../config/razorpay').getRazorpayInstance()) {
  const own = (await refundsAtRazorpay(rzp, request.razorpay_payment_id, { failed: true }))
    .filter((x) => x.request_id === request.id || (isSlotRefund(request) && !x.request_id && x.reason === 'slot_taken_during_payment'));
  let out = null;
  for (const x of own.filter((r) => r.status !== 'failed')) {
    const done = await settle(x, request.id);
    if (!out || x.key === request.refund_key) out = done;
  }
  const lost = !out && request.status === 'processing' && !request.razorpay_refund_id
    && own.find((r) => r.status === 'failed' && (r.key || null) === (request.refund_key || null));
  return lost ? settle(lost, request.id) : out;
}

/** A payment whose time was taken while the client paid: marked by open_payment_refund (0063), and by nothing else. */
const isSlotRefund = (r) => r.slot_taken === true;

/** May this one be sent without a person? See the top of this file. */
async function mayGoByItself(r) {
  if (isSlotRefund(r)) return true;
  if (!r.session_id || r.package_rule === 'staff') return false;
  if (r.package_rule) return r.package_rule === 'share' && env.PACKAGE_SESSION_REFUND === 'share';
  // An older request says nothing about a package: its session does.
  const { data: session, error } = await supabaseAdmin.from('sessions').select('*').eq('id', r.session_id).maybeSingle();
  if (error) throw error;
  return Boolean(session) && !(await require('./packageRefunds').packageOf(session));
}

const isUnclear = (r) => r.status === 'processing' && !r.razorpay_refund_id
  && (r.razorpay_status === 'unknown' || Date.now() - new Date(r.decided_at || r.updated_at).getTime() > CUT_OFF_MS);

/**
 * Every refund that waits for an answer. Time alone never sends one again: what is not in the
 * list stays unknown until it appears or a person decides (refundsController.check).
 */
async function checkOpenRefunds() {
  const old = new Date(Date.now() - CUT_OFF_MS).toISOString();
  const { data: rows, error } = await supabaseAdmin.from('refund_requests').select('*')
    .eq('status', 'processing').lt('updated_at', old).order('updated_at', { ascending: true }).limit(100);
  if (error) throw error;
  const result = { checked: 0, settled: 0, sent: 0, errors: 0 };
  const rzp = () => require('../config/razorpay').getRazorpayInstance();
  for (const r of rows || []) {
    result.checked += 1;
    try {
      const out = r.razorpay_refund_id
        ? await settle(seen(await rzp().refunds.fetch(r.razorpay_refund_id)), r.id)
        : await settleFromList(r, rzp());
      if (out && out.request.status !== 'processing') result.settled += 1;
      else if (!out) {
        await supabaseAdmin.from('refund_requests').update({ razorpay_status: 'unknown', updated_at: nowIso() })
          .eq('id', r.id).eq('status', 'processing').is('razorpay_refund_id', null);
      } else await supabaseAdmin.from('refund_requests').update({ updated_at: nowIso() }).eq('id', r.id).eq('status', 'processing');
    } catch (e) {
      result.errors += 1;
      console.warn('refund-check: not settled', r.id, e?.error?.description || e?.message);
    }
  }
  // Paid after the time was taken, and stopped before the refund was sent: sent now. By its mark
  // only; any other request without a session waits for staff.
  const { data: left, error: leftError } = await supabaseAdmin.from('refund_requests').select('*')
    .eq('status', 'pending').eq('slot_taken', true).lt('updated_at', old).limit(50);
  if (leftError) throw leftError;
  for (const r of left || []) {
    try {
      if (await require('../controllers/razorpayWebhookController').finishTakenSlot(r)) result.sent += 1;
    } catch (e) {
      result.errors += 1;
      console.warn('refund-check: not sent', r.id, e?.message);
    }
  }
  result.errors += await require('../services/takenSlotEmails').tellLeftOver();
  // The program stopped between the notice and its task: the task is made now (one per refund number).
  const { data: failed, error: failedError } = await supabaseAdmin.from('refund_requests').select('*')
    .eq('status', 'failed').eq('razorpay_status', 'failed').gte('updated_at', new Date(Date.now() - 3 * 864e5).toISOString()).limit(100);
  if (failedError) throw failedError;
  for (const r of failed || []) if (r.razorpay_refund_id) await failedRefundTask(r);
  result.finished = await finishByHand();
  return result;
}

/**
 * A client's cancel request that staff refunded by hand, while its session is still booked. Since
 * 0063 both are one step; before it, a program that stopped in between left this behind. The
 * session is cancelled now. One that somebody changed after the refund is left for staff to look at.
 */
async function finishByHand() {
  const { cancelSessionCore, LIVE } = require('./sessionCancel');
  const { data: rows, error } = await supabaseAdmin.from('refund_requests')
    .select('id, session_id, decided_at, amount_refunded, session:sessions!inner(id, status, updated_at)')
    .eq('status', 'refunded').eq('source', 'client_request').is('razorpay_refund_id', null).in('session.status', LIVE).limit(50);
  if (error) throw error;
  let n = 0;
  for (const r of rows || []) {
    const session = Array.isArray(r.session) ? r.session[0] : r.session;
    try {
      if (!session || !(new Date(session.updated_at) > new Date(r.decided_at))) {
        if ((await cancelSessionCore(r.session_id, { status: 'refunded' })).ok) n += 1;
      } else {
        await financeTask({
          title: `Refunded by hand, but still booked: ${inr(r.amount_refunded)}`, auto_key: `refund-booked:${r.id}`,
          details: `Session ${r.session_id} was refunded by hand and changed after that, so it was left as it is. Please check whether it takes place, and cancel it if not.`,
        });
      }
    } catch (e) { console.warn('refund-check: session not cancelled', r.session_id, e?.message); }
  }
  return n;
}

module.exports = { notReached, mayGoByItself, teamTask, financeTask, failedRefundsDone, refundsAtRazorpay, isClearNo, sendRefund, settle, settleFromList, checkOpenRefunds, isUnclear, isSlotRefund, seen, NOT_SENT_HOURS, CUT_OFF_MS };
