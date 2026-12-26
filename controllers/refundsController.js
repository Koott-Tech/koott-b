/**
 * /api/refunds — Operations' refund and cancellation requests (table refund_requests, SQL 0023).
 *
 * Two kinds of request share the table:
 *   refund          the session is already cancelled; the money goes back when Operations
 *                   presses Refund (staff "Cancel & refund", or an automatic refund that failed)
 *   cancel request  source 'client_request': the client asked to cancel within 24 h of the
 *                   session. The session stays booked until Operations decides:
 *                     Refund            → cancel the session and refund (Razorpay)
 *                     Cancel, no refund → cancel the session, keep the money (late-cancel policy)
 *                     Keep the session  → nothing changes; the client is told
 *
 *   GET  /api/refunds/count         the number on the header icon
 *   GET  /api/refunds?status=open   the popup list (open | done | all)
 *   POST /api/refunds/:id/refund    { amount, note }
 *   POST /api/refunds/:id/cancel-only { note }   (cancel requests only)
 *   POST /api/refunds/:id/reject    { note, noteForClient } (refund: no refund · cancel request: keep the session)
 *   POST /api/refunds/:id/manual    { amount, note } refunded outside Razorpay
 *   POST /api/refunds/:id/check     { notSent, note } a refund Razorpay gave no answer about
 *                                   (`unclear` in the list): looks again; see check() below
 *
 * cancel-only, reject and manual write to the client once, and answer { request, client }: `client` is
 * { told: true }, or { told: false, message } for staff to tell them in another way. The reason for a
 * refused refund is in the email only with `noteForClient: true`: before, staff typed it for themselves.
 *
 * executeRefund is also used for the automatic refund when a client cancels 24 h+ ahead.
 *
 * All refunds of one payment together never pass what was paid (story 5.8, criterion 3). Every
 * refund here, by hand too, is claimed in the database first (0063, claim_refund): it takes the
 * payments one at a time and adds up what was sent, is on its way, was given by hand, and what
 * Razorpay itself lists (refunds made in its dashboard). A refund that failed does not count.
 * A refund that Razorpay gave no answer about counts, and is settled from its list
 * (utils/razorpayRefunds.js): code REFUND_UNKNOWN until then.
 */
const env = require('../config/env');
const { supabaseAdmin } = require('../config/supabase');
const { personOf, UUID_RE } = require('../utils/staffRoles');
const { key, namesFor, isMissingTable } = require('../utils/people');
const { rupees } = require('../utils/refunds');
const { cancelSessionCore, LIVE } = require('../utils/sessionCancel');
const { refundsAtRazorpay, isClearNo, sendRefund, settle, settleFromList, isUnclear, isSlotRefund, mayGoByItself, notReached, financeTask, failedRefundsDone, seen, NOT_SENT_HOURS } = require('../utils/razorpayRefunds');

const { noteOutsideRefunds } = require('../utils/priceBack');

const NOT_READY = 'Refund requests need backend/supabase/RUN_PENDING_0023.sql to be run in Supabase.';
const ok = (res, data, status = 200) => res.status(status).json({ success: true, data });
// One error envelope for every failure (story 13.3, AD-10): { success: false, message, code }.
const { fail } = require('../utils/envelope');
const handle = (res, e, what) => {
  if (isMissingTable(e)) return fail(res, 503, NOT_READY);
  console.error(`refunds: ${what}:`, e?.message || e);
  return fail(res, 500, `Could not ${what}.`);
};
const ATTENTION = ['pending', 'failed'];
const NOT_SENT_MS = NOT_SENT_HOURS * 3600 * 1000;
const UNKNOWN = 'REFUND_UNKNOWN';
const UNKNOWN_TEXT = 'Razorpay has not said whether this refund went through. It is checked by itself every few minutes, and is not sent again until that is known.';
const clientRef = (id) => (id ? `K-${String(id).replace(/-/g, '').slice(0, 6).toUpperCase()}` : null);
// The one HTML escaper (story 12.2, requirement 5).
const { escapeHtml: esc } = require('../utils/escapeHtml');
const inr = (n) => `₹${Number(n || 0).toLocaleString('en-IN')}`;

const notTold = (why) => ({ told: false, message: `${why} Please tell the client yourself.` });

/** What clients read about a refund or a request: each is [subject, body], for tellClient. */
const CLIENT_WORDS = {
  refused: ({ cancelled, session, note }) => ['About your Koott refund',
    `<p>${cancelled ? 'Your session is cancelled. ' : ''}We are not refunding this ${session ? 'session' : 'payment'}.</p>${note ? `<p>${esc(note)}</p>` : ''}<p>Reply to this email or message us if you have any questions.</p>`],
  cancelled: ({ note }) => ['Your Koott session is cancelled',
    `<p>Your session has been cancelled as you asked. As it was within 24 hours of the session, it is not refunded.</p><p>${esc(note)}</p>`],
  kept: ({ note }) => ['About your cancellation request',
    `<p>We could not cancel this session, so it stays booked.</p><p>${esc(note)}</p><p>Reply to this email or message us if you have any questions.</p>`],
  byHand: ({ amount, session }) => ['Your Koott refund',
    `<p>We have refunded ${inr(amount)}${session ? ' for your cancelled session' : ' of your payment'}.</p><p>Reply to this email or message us if you have any questions.</p>`],
  onItsWay: ({ amount, reference }) => ['Your Koott refund is on its way',
    `<p>We have refunded ${inr(amount)} for your cancelled session. It usually reaches your account in 5–7 working days.</p><p>Refund reference: ${esc(reference)}</p>`],
};
const clientMail = (firstName, subject, body) => ({ subject, html: `<p>Hi ${esc(firstName || '')},</p>${body}<p>— Team Koott</p>` });

/** An email to the client about their refund / request (never demo addresses). Answers { told, message }, for staff. */
async function tellClient(clientId, subject, body) {
  try {
    if (!env.REFUND_EMAILS) return notTold('Refund emails are switched off.');
    if (!clientId) return notTold('This request has no client.');
    const { data: c, error } = await supabaseAdmin.from('clients').select('first_name, email, user:users(email)').eq('id', clientId).maybeSingle();
    if (error) throw error;
    const to = c?.email || (Array.isArray(c?.user) ? c.user[0]?.email : c?.user?.email);
    if (!to || /\.invalid$/i.test(to)) return notTold('We have no email address of this client.');
    const sent = await require('../utils/emailService').sendEmail({ to, ...clientMail(c?.first_name, subject, body), about: { kind: 'Refund email to the client', id: clientId } });
    return sent?.messageId === 'emails-off' ? notTold('Emails are switched off here.') : { told: true };
  } catch (e) {
    console.warn('refunds: client email not sent:', e.message);
    return notTold(e.mayHaveLeft ? 'It is not certain that the email to the client went out.' : 'The email to the client could not be sent.');
  }
}

/** A refused refund: the client waits for this answer. Nothing is written that would not be true for them. */
async function tellRefused(r, note) {
  const about = r.session_id ? ['session_id', r.session_id] : ['payment_id', r.payment_id];
  let session = null;
  try {
    const [{ data: s, error }, { data: others, error: othersError }] = await Promise.all([
      r.session_id ? supabaseAdmin.from('sessions').select('status').eq('id', r.session_id).maybeSingle() : { data: null },
      about[1] ? supabaseAdmin.from('refund_requests').select('id, status').eq(...about).in('status', ['processing', 'refunded']) : { data: [] },
    ]);
    if (error || othersError) throw error || othersError;
    if ((others || []).length) return notTold('There is another refund for this, so no email was sent.');
    session = s;
  } catch (e) {
    console.warn('refunds: session not read before the email to the client:', e.message);
    return notTold('The email to the client could not be sent.');
  }
  const cancelled = ['cancelled', 'canceled', 'refunded'].includes(session?.status);
  if (session && !cancelled && !['refund_request', 'no_show', 'noshow', 'on_hold'].includes(session.status)) {
    return notTold('The session is booked again or has taken place, so no email was sent.');
  }
  return tellClient(r.client_id, ...CLIENT_WORDS.refused({ cancelled, session, note }));
}

async function count(req, res) {
  try {
    // Not a HEAD request: on a missing table HEAD answers 204 with no error (the badge would say 0).
    const { count: n, error } = await supabaseAdmin.from('refund_requests').select('id', { count: 'exact' }).in('status', ATTENTION).limit(1);
    if (error) return handle(res, error, 'count refund requests');
    const { count: unclear, error: unclearError } = await supabaseAdmin.from('refund_requests').select('id', { count: 'exact' })
      .eq('status', 'processing').eq('razorpay_status', 'unknown').limit(1);
    if (unclearError) return handle(res, unclearError, 'count refund requests');
    return ok(res, { open: (n || 0) + (unclear || 0) });
  } catch (e) {
    return handle(res, e, 'count refund requests');
  }
}

async function list(req, res) {
  try {
    const view = String(req.query.status || 'open');
    let q = supabaseAdmin.from('refund_requests').select('*').order('created_at', { ascending: false }).limit(200);
    if (view === 'open') q = q.in('status', ['pending', 'failed', 'processing']);
    else if (view === 'done') q = q.in('status', ['refunded', 'rejected']);
    const { data, error } = await q;
    if (error) return handle(res, error, 'load refund requests');
    const rows = data || [];
    const ids = (k) => [...new Set(rows.map((r) => r[k]).filter(Boolean))];
    const [sessions, clients, psychs, payments] = await Promise.all([
      ids('session_id').length ? supabaseAdmin.from('sessions').select('id, scheduled_date, scheduled_time, session_type, status, updated_at').in('id', ids('session_id')) : { data: [] },
      ids('client_id').length ? supabaseAdmin.from('clients').select('id, first_name, last_name, phone_number, email').in('id', ids('client_id')) : { data: [] },
      ids('psychologist_id').length ? supabaseAdmin.from('psychologists').select('id, first_name, last_name').in('id', ids('psychologist_id')) : { data: [] },
      ids('payment_id').length ? supabaseAdmin.from('payments').select('id, amount, status, payment_method, created_at, razorpay_order_id').in('id', ids('payment_id')) : { data: [] },
    ]);
    const by = (r) => new Map((r.data || []).map((x) => [x.id, x]));
    const S = by(sessions); const C = by(clients); const P = by(psychs); const PAY = by(payments);
    const people = await namesFor(rows.flatMap((r) => [
      r.requested_by_type && !['client', 'system'].includes(r.requested_by_type) && r.requested_by_id ? { type: r.requested_by_type, id: r.requested_by_id } : null,
      r.decided_by ? { type: 'user', id: r.decided_by } : null,
    ]).filter(Boolean));
    const nm = (x) => (x ? `${x.first_name || ''} ${x.last_name || ''}`.trim() : null);
    return ok(res, {
      requests: rows.map((r) => {
        const s = S.get(r.session_id); const c = C.get(r.client_id); const pay = PAY.get(r.payment_id);
        const isCancelRequest = r.source === 'client_request';
        const sessionLive = Boolean(s && LIVE.includes(s.status));
        return {
          ...r,
          kind: isCancelRequest ? 'cancel_request' : 'refund',
          sessionLive,
          clientRef: clientRef(r.client_id),
          clientName: nm(c) || null, clientPhone: c?.phone_number || null, clientEmail: c?.email || null,
          therapistName: nm(P.get(r.psychologist_id)),
          session: s ? { date: s.scheduled_date, time: String(s.scheduled_time || '').slice(0, 5), type: s.session_type, status: s.status, cancelledAt: s.updated_at } : null,
          payment: pay ? { amount: Number(pay.amount) || 0, status: pay.status, method: pay.payment_method, paidAt: pay.created_at, orderId: pay.razorpay_order_id } : null,
          // Razorpay gave no answer: it is looked up by itself, or with Check.
          unclear: isUnclear(r),
          razorpay_refund_id: r.razorpay_refund_id ?? null, // null while it is being sent, and without one
          // From when a person may say that Razorpay does not have it (check, notSent).
          notSentFrom: isUnclear(r) && r.decided_at ? new Date(new Date(r.decided_at).getTime() + NOT_SENT_MS).toISOString() : null,
          // After that, the only amount it can be sent again with.
          fixedAmount: r.razorpay_status === 'not_sent' && ATTENTION.includes(r.status) && Number(r.amount_refunded) > 0 ? Number(r.amount_refunded) : null,
          requestedBy: ['client', 'client_request'].includes(r.source) ? 'The client' : r.source === 'system' ? 'Found automatically'
            : people[key(r.requested_by_type, r.requested_by_id)]?.name || 'Staff',
          decidedBy: r.decided_by ? people[key('user', r.decided_by)]?.name || null : (r.decision_note && r.status === 'refunded' ? 'Automatic (24 h+ before the session)' : null),
          canRefund: Boolean(r.razorpay_payment_id) && ['pending', 'failed'].includes(r.status),
        };
      }),
    });
  } catch (e) {
    return handle(res, e, 'load refund requests');
  }
}

const NEEDS_STAFF = { ok: false, status: 409, message: 'Staff decide about this refund; it is not sent by itself.' };

/**
 * Take the right to refund `amount` for this request (0063, claim_refund). Two at the same
 * moment, in the API or the worker, take turns on the payment.
 * @returns {{ ok: true, request: object } | { ok: false, status: number, message: string }}
 */
async function claimRefund(r, { amount, byHand, outside, decidedBy, note }) {
  const { data, error } = await supabaseAdmin.rpc('claim_refund', {
    p_request_id: r.id, p_amount: amount, p_by_hand: byHand, p_outside: outside, p_decided_by: decidedBy, p_note: note,
  });
  if (error) throw error;
  if (data?.ok) return data;
  if (data?.reason === 'too_much') return { ok: false, status: 400, message: `Only ${inr(data.left)} of this payment is left to refund.` };
  if (data?.reason === 'session_live') return { ok: false, status: 409, message: 'This session is booked again or has taken place, so it is not refunded here. Cancel it first, or close this request.' };
  if (data?.reason === 'needs_staff') return NEEDS_STAFF;
  if (data?.reason === 'status') {
    return { ok: false, status: 409, message: data.status === 'refunded' ? 'This was already refunded.' : 'Someone else is refunding this right now.' };
  }
  throw new Error('claim_refund gave no answer (migration 0063)');
}

/**
 * The payment reads "refunded" from when Razorpay has taken the refund of all of it, as before
 * story 5.8 (its notice that the money arrived can take days), and not while a part is still here.
 */
const taken = (x) => x.status === 'refunded' || (x.status === 'processing' && Boolean(x.razorpay_refund_id));
async function markPaymentIfAllBack(reqRow, outside = [], allBackAtRazorpay = false) {
  if (!reqRow.payment_id) return;
  const [{ data: payment, error }, { data: sent, error: sentError }] = await Promise.all([
    supabaseAdmin.from('payments').select('id, amount, status').eq('id', reqRow.payment_id).maybeSingle(),
    supabaseAdmin.from('refund_requests').select('id, status, amount_refunded, razorpay_refund_id').eq('payment_id', reqRow.payment_id),
  ]);
  if (error || sentError || !payment || payment.status === 'refunded') return;
  const rows = (sent || []).filter(taken);
  // Refunds Razorpay lists that no finished request stands for: made in its dashboard.
  const extra = outside.filter((x) => x.status !== 'failed'
    && !(sent || []).some((y) => y.razorpay_refund_id === x.id || y.id === x.request_id));
  const back = [...rows.map((x) => Number(x.amount_refunded) || 0), ...extra.map((x) => x.amount)].reduce((a, b) => a + b, 0);
  const allBack = back >= Number(payment.amount) - 0.001
    || (allBackAtRazorpay && !(sent || []).some((x) => x.status === 'processing' && !taken(x)));
  if (!(Number(payment.amount) > 0) || !allBack) return;
  await supabaseAdmin.from('payments').update({ status: 'refunded', updated_at: new Date().toISOString() }).eq('id', payment.id);
}

/**
 * The time was taken, and some of the money already went back in Razorpay's own dashboard: nothing
 * more is sent by itself. Staff see the request as failed, with what is left; when nothing is left,
 * it is closed and the payment is refunded.
 */
async function lessLeft(r, left) {
  const now = new Date().toISOString();
  const all = !(left > 0);
  const { error } = await supabaseAdmin.from('refund_requests').update(all
    ? { status: 'rejected', decided_at: now, updated_at: now, decision_note: 'The whole payment was already sent back in Razorpay.' }
    : { status: 'failed', amount_suggested: rupees(left), updated_at: now, failure_reason: `${inr(rupees(Number(r.amount_paid) - left))} of this payment was already sent back in Razorpay, so ${inr(left)} is left. Please check it, then press Refund.` })
    .eq('id', r.id).in('status', ATTENTION);
  if (error) throw error;
  if (all && r.payment_id) {
    const { error: paymentError } = await supabaseAdmin.from('payments').update({ status: 'refunded', updated_at: now }).eq('id', r.payment_id);
    if (paymentError) throw paymentError;
  }
  return { ok: false, status: 400, code: all ? 'ALL_BACK' : 'LESS_LEFT', message: `Only ${inr(left)} of this payment is left to refund.` };
}

/**
 * Send the refund through Razorpay for one request. Shared by Operations' Refund button and
 * the automatic refunds. Never refunds twice: a refund Razorpay already made for this request is
 * reused, Razorpay's own remaining amount is checked, and the request is claimed before it is
 * sent. Without a clear answer it stays claimed (`unknown: true`).
 * @returns {{ ok: boolean, status: number, message?: string, unknown?: boolean, request?: object, refund?: object }}
 */
async function executeRefund(r, { amount, note = null, decidedBy = null }) {
  if (!ATTENTION.includes(r.status)) return { ok: false, status: 409, message: r.status === 'refunded' ? 'This was already refunded.' : `This request is ${r.status}.` };
  if (!decidedBy && !(await mayGoByItself(r))) return NEEDS_STAFF;
  if (!r.razorpay_payment_id) return { ok: false, status: 400, message: 'This booking was not paid through Razorpay. Refund it by hand (or as credit), then use "Refunded by hand".' };
  amount = rupees(amount ?? r.amount_suggested);
  if (!(amount > 0)) return { ok: false, status: 400, message: 'Enter an amount above ₹0.' };
  if (amount > Number(r.amount_paid)) return { ok: false, status: 400, message: `That is more than was paid (${inr(r.amount_paid)}).` };
  // The first try may have been taken after all: the same refund again, so Razorpay knows it by its key.
  const again = r.razorpay_status === 'not_sent';
  if (again && Number(r.amount_refunded) > 0 && amount !== Number(r.amount_refunded)) {
    return { ok: false, status: 400, code: 'SAME_AMOUNT', message: `The first try was for ${inr(r.amount_refunded)}. Send the same amount again.` };
  }

  const { getRazorpayInstance } = require('../config/razorpay');
  const rzp = getRazorpayInstance();
  // Razorpay refusing before any refund is made: the request shows "Failed — try again" with why.
  const refused = async (status, message, code) => {
    await supabaseAdmin.from('refund_requests').update({ status: 'failed', failure_reason: String(message).slice(0, 500), updated_at: new Date().toISOString() })
      .eq('id', r.id).in('status', ATTENTION);
    return { ok: false, status, message, ...(code ? { code } : {}) };
  };
  // Its payment or refunds could not be read. No answer says nothing about this refund, so the
  // request stays as it is; "not known there" is written on it.
  const unread = (e) => {
    const { message, code } = notReached(e);
    return code ? { ok: false, status: 502, message, code } : refused(502, message);
  };
  const answer = async (out) => {
    const mine = out.request;
    if (mine.id !== r.id) return { ok: false, status: 409, message: `Razorpay already sent ${inr(mine.amount_refunded)} back for this request.` };
    if (!['processing', 'refunded'].includes(mine.status)) return { ok: false, status: 502, message: mine.failure_reason || 'Razorpay did not refund.' };
    return { ok: true, status: 200, request: mine, refund: { id: mine.razorpay_refund_id, status: mine.razorpay_status, amount: Number(mine.amount_refunded) } };
  };

  let rzpPayment;
  // No answer in the time of a client who has just paid: nothing is sent, and refund-check does it later
  try { rzpPayment = await require('../utils/razorpayRecovery').ifTheyPaid(() => rzp.payments.fetch(r.razorpay_payment_id)); } catch (e) {
    return unread(e);
  }
  if (rzpPayment.status !== 'captured' && rzpPayment.status !== 'refunded') return refused(400, `Razorpay shows this payment as "${rzpPayment.status}", so it cannot be refunded.`);
  // Without the list it is not known whether this one was already sent, so nothing is.
  let outside;
  let before;
  try {
    before = await settleFromList(r, rzp);
    outside = await refundsAtRazorpay(rzp, r.razorpay_payment_id);
  } catch (e) {
    return unread(e);
  }
  await noteOutside(r, outside);
  if (before) {
    await payment(r, outside);
    return answer(before);
  }
  const left = (Number(rzpPayment.amount) - Number(rzpPayment.amount_refunded || 0)) / 100;
  if (amount > left + 0.001 && !decidedBy && isSlotRefund(r)) return lessLeft(r, left);
  if (amount > left + 0.001) return { ok: false, status: 400, message: `Only ${inr(left)} of this payment is left to refund.` };

  const claim = await claimRefund(r, { amount, byHand: false, outside, decidedBy, note });
  if (!claim.ok) return claim;

  const claimed = claim.request;
  const mine = (q) => q.eq('id', r.id).eq('status', 'processing').is('razorpay_refund_id', null).eq('refund_key', claimed.refund_key);
  try {
    // Only what stays the same when it is sent again with the same key.
    const made = await sendRefund(rzp, r.razorpay_payment_id, {
      amount: Math.round(amount * 100), // paise
      speed: 'normal',
      receipt: `rr_${r.id.replace(/-/g, '').slice(0, 30)}`,
      notes: { refund_request_id: r.id, session_id: r.session_id || '', refund_key: claimed.refund_key, ...(isSlotRefund(r) ? { reason: 'slot_taken_during_payment' } : {}) },
    }, claimed.refund_key);
    if (!made.id) throw new Error('Razorpay answered without a refund id');
    const done = await answer(await settle({ ...made, key: claimed.refund_key }, r.id));
    await payment(r, outside);
    return done;
  } catch (e) {
    if (isClearNo(e)) {
      let why = e?.error?.description || e?.message || 'Razorpay refused the refund.';
      // Razorpay pays refunds out of the account's Razorpay balance (payments minus its fees, until they
      // are settled to the bank). A refund larger than that balance comes back as this vague error.
      if (/invalid request sent/i.test(why)) {
        why = 'Razorpay refused it, most likely because the Razorpay balance is lower than the refund '
          + '(refunds are paid from the balance; Razorpay keeps ~2% of each payment and settles the rest to the bank). '
          + 'Add funds or turn on Refund Credits in the Razorpay dashboard, then press Refund again — or refund a smaller amount.';
      }
      // Sent again after "not sent": a no says nothing about the first try, so its key and amount stay.
      await mine(supabaseAdmin.from('refund_requests').update({ status: 'failed', ...(again ? { razorpay_status: 'not_sent' } : { razorpay_status: 'refused', amount_refunded: null }), failure_reason: String(why).slice(0, 500), updated_at: new Date().toISOString() }));
      return { ok: false, status: 502, message: `Razorpay did not refund: ${why}` };
    }
    console.error('refunds: no answer from Razorpay for', r.id, e?.statusCode || '', e?.error?.description || e?.message);
  }
  // No answer, so not known: often it is in Razorpay's list already.
  try {
    await mine(supabaseAdmin.from('refund_requests').update({ razorpay_status: 'unknown', updated_at: new Date().toISOString() }));
    const found = await settleFromList(claimed, rzp);
    if (found) {
      await payment(r, outside);
      return answer(found);
    }
  } catch (e) {
    console.warn('refunds: still not known', r.id, e?.error?.description || e?.message);
  }
  return { ok: false, status: 502, unknown: true, message: UNKNOWN_TEXT };
}
/** Refunds in Razorpay's list that were not made from here, kept in case its notice never came. */
const noteOutside = (r, outside) => noteOutsideRefunds(r.razorpay_payment_id, outside.filter((x) => !x.request_id))
  .catch((e) => console.warn('refunds: refunds made in Razorpay not written down:', e?.message || e));

/** The payment, with what Razorpay's dashboard sent back as well. */
const payment = (r, outside, allBack) => markPaymentIfAllBack(r, outside, allBack).catch((e) => console.warn('refunds: payment status not updated:', e?.message || e));

async function loadRequest(req, res) {
  if (!UUID_RE.test(String(req.params.id || ''))) { fail(res, 404, 'Refund request not found.'); return null; }
  const { data: r, error } = await supabaseAdmin.from('refund_requests').select('*').eq('id', req.params.id).maybeSingle();
  if (error) { handle(res, error, 'load the request'); return null; }
  if (!r) { fail(res, 404, 'Refund request not found.'); return null; }
  return r;
}

/** A client's cancellation request whose session is still booked. */
async function stillBooked(r) {
  if (r.source !== 'client_request' || !r.session_id) return false;
  const { data: s, error } = await supabaseAdmin.from('sessions').select('status').eq('id', r.session_id).maybeSingle();
  if (error) throw error;
  return LIVE.includes(s?.status);
}

/** Cancel it now (Operations approved). */
async function cancelIfStillBooked(r) {
  if (!(await stillBooked(r))) return { ok: true };
  const out = await cancelSessionCore(r.session_id, { status: 'canceled' });
  return out.ok ? { ok: true } : { ok: false, message: out.message };
}

async function refund(req, res) {
  const me = personOf(req.user);
  try {
    const r = await loadRequest(req, res);
    if (!r) return undefined;
    if (isUnclear(r)) return fail(res, 409, UNKNOWN_TEXT, UNKNOWN);
    if (!['pending', 'failed'].includes(r.status)) return fail(res, 409, r.status === 'refunded' ? 'This was already refunded.' : `This request is ${r.status}.`);
    if (!r.razorpay_payment_id) return fail(res, 400, 'This booking was not paid through Razorpay. Refund it by hand (or as credit), then use "Refunded by hand".');
    const amount = rupees(req.body?.amount ?? r.amount_suggested);
    if (!(amount > 0)) return fail(res, 400, 'Enter an amount above ₹0.');
    if (amount > Number(r.amount_paid)) return fail(res, 400, `That is more than was paid (${inr(r.amount_paid)}).`);
    // Approving a client's cancellation request: the session is cancelled first.
    const c = await cancelIfStillBooked(r);
    if (!c.ok) return fail(res, 409, c.message);
    const out = await executeRefund(r, { amount, note: req.body?.note ? String(req.body.note).slice(0, 500) : null, decidedBy: req.user.id });
    require('../utils/accessLog').logAccess(req, { action: 'changed', resource: 'session', resourceId: r.session_id, details: { refund: out.refund?.id || (out.unknown ? 'unknown' : 'failed'), amount, by: key(me.type, me.id) } });
    if (!out.ok) return fail(res, out.status, out.message, out.unknown ? UNKNOWN : out.code);
    return ok(res, { request: out.request, refund: out.refund });
  } catch (e) {
    return handle(res, e, 'refund');
  }
}

/** Cancellation request: cancel the session but keep the payment (e.g. late-cancellation policy). */
async function cancelOnly(req, res) {
  try {
    const r = await loadRequest(req, res);
    if (!r) return undefined;
    if (r.source !== 'client_request') return fail(res, 400, 'Only a client\'s cancellation request can be cancelled without a refund here.');
    if (!['pending', 'failed'].includes(r.status)) return fail(res, 409, 'This request was already handled.');
    const note = String(req.body?.note || '').trim().slice(0, 500);
    if (!note) return fail(res, 400, 'Say why there is no refund (the client will be told).');
    // The session first: a request is only closed once the change it asked for is made.
    const c = await cancelIfStillBooked(r);
    if (!c.ok) return fail(res, 409, c.message);
    const now = new Date().toISOString();
    const { data, error } = await supabaseAdmin.from('refund_requests')
      .update({ status: 'rejected', decided_by: req.user.id, decided_at: now, decision_note: `Cancelled without refund: ${note}`, updated_at: now })
      .eq('id', r.id).in('status', ['pending', 'failed']).select('*');
    if (error) return handle(res, error, 'update the request');
    if (!data || !data.length) return fail(res, 409, 'This request was already handled.');
    await failedRefundsDone(r);
    const client = await tellClient(r.client_id, ...CLIENT_WORDS.cancelled({ note }));
    return ok(res, { request: data[0], client });
  } catch (e) {
    return handle(res, e, 'update the request');
  }
}

/** Refund: no refund. Cancellation request: keep the session as booked. */
async function reject(req, res) {
  try {
    const r = await loadRequest(req, res);
    if (!r) return undefined;
    const note = String(req.body?.note || '').trim().slice(0, 500);
    if (!note) return fail(res, 400, r.source === 'client_request' ? 'Say why the session stays (the client will be told).' : 'Say why there is no refund (the client will be told).');
    const now = new Date().toISOString();
    const keep = r.source === 'client_request';
    const { data, error } = await supabaseAdmin.from('refund_requests')
      .update({ status: 'rejected', decided_by: req.user.id, decided_at: now, decision_note: keep ? `Session kept: ${note}` : note, updated_at: now })
      .eq('id', r.id).in('status', ['pending', 'failed']).select('*');
    if (error) return handle(res, error, 'update the request');
    if (!data || !data.length) return fail(res, 409, 'This request was already handled.');
    await failedRefundsDone(r);
    const client = keep
      ? await tellClient(r.client_id, ...CLIENT_WORDS.kept({ note }))
      : await tellRefused(r, req.body?.noteForClient === true ? note : '');
    return ok(res, { request: data[0], client });
  } catch (e) {
    return handle(res, e, 'update the request');
  }
}

/** Refunded outside Razorpay (cash, bank transfer, credit): recorded, no money moved here. */
async function manual(req, res) {
  try {
    const r = await loadRequest(req, res);
    if (!r) return undefined;
    const note = String(req.body?.note || '').trim().slice(0, 500);
    if (!note) return fail(res, 400, 'Say how it was refunded (e.g. bank transfer, ref no.).');
    const amount = rupees(req.body?.amount ?? r.amount_suggested);
    if (!(amount > 0) || amount > Number(r.amount_paid)) return fail(res, 400, 'Enter the amount that was refunded.');
    if (isUnclear(r)) return fail(res, 409, UNKNOWN_TEXT, UNKNOWN);
    if (!['pending', 'failed'].includes(r.status)) return fail(res, 409, 'This request was already handled.');
    // What went back through Razorpay counts too (its dashboard included), so it is asked first.
    let outside = [];
    if (r.razorpay_payment_id) {
      const rzp = require('../config/razorpay').getRazorpayInstance();
      try {
        // Razorpay made this very refund already: that is written down, not a second one by hand.
        if (await settleFromList(r, rzp)) return fail(res, 409, 'Razorpay already sent the refund of this request back, so it was not recorded by hand.', 'REFUND_ALREADY_SENT');
        outside = await refundsAtRazorpay(rzp, r.razorpay_payment_id);
      } catch (e) {
        console.error('refunds: Razorpay not read before a refund by hand:', e?.error?.description || e?.message);
        const { message, code } = notReached(e);
        return fail(res, 502, message, code);
      }
      await noteOutside(r, outside);
    }
    // A client's cancel request: the refund and its session, one step in the database; then the
    // calendar and the emails.
    let claim;
    const claimIt = async (session = null) => {
      claim = await claimRefund(r, { amount, byHand: true, outside, decidedBy: req.user.id, note: `By hand: ${note}` });
      if (claim.ok && session) await require('../utils/bookingGuard').freed(session, { ...session, status: 'refunded' });
      return claim;
    };
    if (await stillBooked(r)) await cancelSessionCore(r.session_id, { status: 'refunded', write: claimIt });
    if (!claim) await claimIt();
    if (!claim.ok) return fail(res, claim.status, claim.status === 409 ? 'This request was already handled.' : claim.message);
    await payment(r, outside);
    await failedRefundsDone(r);
    if (r.session_id) {
      const now = new Date().toISOString();
      await supabaseAdmin.from('tasks').update({ status: 'done', completed_at: now, updated_at: now })
        .eq('auto_key', `refund:${r.session_id}`).not('status', 'in', '(done,cancelled)').then(() => {}, () => {});
    }
    // How it was refunded is a note for the team; the client reads the amount.
    const client = await tellClient(r.client_id, ...CLIENT_WORDS.byHand({ amount, session: r.session_id }));
    return ok(res, { request: claim.request, client });
  } catch (e) {
    return handle(res, e, 'update the request');
  }
}

/**
 * A refund Razorpay gave no answer about. Looks in its list: found, it is settled. Not found, it
 * stays as it is, unless a person who looked in Razorpay's dashboard says it was never sent
 * (`notSent: true` with a note), at the earliest a day after it was tried. Then it can be sent
 * again, for the same amount and with the same key, or be recorded by hand.
 */
async function check(req, res) {
  try {
    const r = await loadRequest(req, res);
    if (!r) return undefined;
    if (r.status !== 'processing' || r.razorpay_refund_id) return fail(res, 409, 'This request is not waiting for an answer from Razorpay.');
    if (!isUnclear(r)) return fail(res, 409, 'This refund is being sent right now.');
    let found;
    try { found = await settleFromList(r); } catch (e) {
      const { message, code } = notReached(e);
      return fail(res, 502, message, code);
    }
    if (found) {
      await payment(r, []);
      return ok(res, { request: found.request, found: true });
    }
    if (req.body?.notSent !== true) return ok(res, { request: r, found: false });
    const note = String(req.body?.note || '').trim().slice(0, 500);
    if (!note) return fail(res, 400, 'Say who looked in Razorpay\'s dashboard, and when.');
    if (Date.now() - new Date(r.decided_at).getTime() < NOT_SENT_MS) {
      return fail(res, 409, `Razorpay can show a refund late. This is possible ${NOT_SENT_HOURS} hours after it was tried.`, 'TOO_EARLY');
    }
    const { data, error } = await supabaseAdmin.from('refund_requests').update({
      status: 'failed', razorpay_status: 'not_sent', failure_reason: `Not in Razorpay: ${note}`, decided_by: req.user.id, updated_at: new Date().toISOString(),
    }).eq('id', r.id).eq('status', 'processing').is('razorpay_refund_id', null).select('*');
    if (error) return handle(res, error, 'update the request');
    if (!data || !data.length) return fail(res, 409, 'This request was already handled.');
    require('../utils/accessLog').logAccess(req, { action: 'changed', resource: 'session', resourceId: r.session_id, details: { refund: 'not sent', note } });
    return ok(res, { request: data[0], found: false });
  } catch (e) {
    return handle(res, e, 'check the refund');
  }
}

/** Did Razorpay send back the whole payment (what it counts includes refunds still on their way)? */
const wholePaymentBack = (p) => Boolean(p) && Number(p.amount || 0) > 0 && Number(p.amount_refunded || 0) >= Number(p.amount || 0);

/**
 * Razorpay webhook: refund.processed / refund.failed (and refund.created). Throws when it cannot
 * be written down, so Razorpay tells it again.
 * 'unmatched': a refund made in the Razorpay dashboard. 'whole': such a one, and now all of the
 * payment has gone back (the caller marks the payment and its session).
 */
async function refundWebhook(event, refundEntity, paymentEntity = null) {
  if (!refundEntity?.id) return undefined;
  const told = seen(refundEntity);
  if (event === 'refund.processed') told.status = 'processed';
  if (event === 'refund.failed') told.status = 'failed';
  if (!UUID_RE.test(String(told.request_id || ''))) told.request_id = null;
  const out = await settle(told);
  if (out) {
    if (out.what === 'extra') await noteOutsideRefunds(refundEntity.payment_id, [told]);
    if (event !== 'refund.failed' && out.what !== 'extra') await payment(out.request, [], wholePaymentBack(paymentEntity));
    return undefined;
  }
  // Kept first: a session it paid for does not get its price back (utils/priceBack.js).
  await noteOutsideRefunds(refundEntity.payment_id, [told]);
  if (event !== 'refund.processed' || !refundEntity.payment_id) return 'unmatched';
  const { data: ours, error } = await supabaseAdmin.from('refund_requests').select('id, status, razorpay_refund_id').eq('razorpay_payment_id', refundEntity.payment_id);
  if (error) throw error;
  if (wholePaymentBack(paymentEntity) && !(ours || []).some((x) => x.status === 'processing' && !taken(x))) return 'whole';
  // Part of it: with refunds by hand it may still be all of the payment.
  const { data: paid } = await supabaseAdmin.from('payments').select('id, session_id, amount').eq('razorpay_payment_id', refundEntity.payment_id).maybeSingle();
  if (!paid) return 'unmatched';
  if ((ours || []).length) {
    const outside = await refundsAtRazorpay(require('../config/razorpay').getRazorpayInstance(), refundEntity.payment_id);
    await markPaymentIfAllBack({ payment_id: paid.id }, outside);
  }
  await financeTask({
    title: `Check a refund made in Razorpay's dashboard: ${inr(told.amount)} of ${inr(paid.amount)}`, auto_key: `refund-dashboard:${refundEntity.id}`,
    details: `Payment ${refundEntity.payment_id}${paid.session_id ? `, session ${paid.session_id}` : ''}. Koott changed nothing: its sessions stay as they are, and this amount can no longer be refunded here.`,
  });
  const { data: now } = await supabaseAdmin.from('payments').select('status').eq('id', paid.id).maybeSingle();
  if (now?.status === 'refunded') await packageSentBack(paid);
  return 'unmatched';
}

/**
 * All of a payment went back outside Koott's own requests. Did it buy a package? Then no further
 * session is booked with it (0063, purchase_refunded), and the sessions still booked are not
 * cancelled here: one task names them.
 * @returns {Promise<boolean>} true for a package (or a plan): its sessions are left alone
 */
async function packageSentBack(paid) {
  const { data: own, error } = paid.session_id
    ? await supabaseAdmin.from('sessions').select('*').eq('id', paid.session_id).maybeSingle()
    : await supabaseAdmin.from('sessions').select('*').eq('payment_id', paid.id).order('created_at', { ascending: true }).limit(1).maybeSingle();
  if (error) throw error;
  const pkg = own ? await require('../utils/packageRefunds').packageOf(own) : null;
  if (!pkg) return false;
  if (!pkg.group) return true;
  const { data: rows, error: liveError } = await supabaseAdmin.from('sessions').select('id, scheduled_date, scheduled_time')
    .eq('package_group_id', pkg.group).in('status', LIVE).order('scheduled_date', { ascending: true });
  if (liveError) throw liveError;
  if (rows?.length) {
    await financeTask({
      title: `A refunded package still has ${rows.length} booked session${rows.length === 1 ? '' : 's'}`, auto_key: `refund-package:${paid.id}`,
      details: `The whole payment was sent back in Razorpay's dashboard. These sessions are still booked. Cancel them if they should not take place:\n${rows.map((s) => `${s.scheduled_date} ${String(s.scheduled_time || '').slice(0, 5)} (${s.id})`).join('\n')}`,
    });
  }
  return true;
}

module.exports = { count, list, refund, cancelOnly, reject, manual, check, refundWebhook, packageSentBack, executeRefund, tellClient, clientMail, CLIENT_WORDS, clientRef };
