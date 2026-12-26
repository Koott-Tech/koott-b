/**
 * What people are told when a client paid after their time was taken (story 7.3, criteria 6 and 10): the
 * alert to staff, the email to the client, and Operations' task when the money has to go back by hand.
 * The two texts are takenSlotStaffMail and takenSlotClientMail of the webhook controller, as in scripts/make-emails.js.
 *
 *   tellTakenSlot(requestId, { clashes, refundError, unmarked })   what is still to be told about this refund request.
 *                      Safe to run again and twice at once. Never retries a refund
 *   tellLeftOver()     run by refund-check: what a program that stopped left behind, for 3 days
 *
 * Each email goes once: refund_requests says so before it leaves (0088). Cut off while it was going out,
 * it may have arrived: it is not sent again, and Operations get a task. One that certainly did not leave
 * goes with the next run. While Razorpay cannot be reached nobody is told for half an hour, as the job
 * sends the refund every 3 minutes and the email then says what became of it.
 *
 * The address and the name are the client's own (their record), never those in the order's notes: a client
 * who signed in while booking has a made-up address there, and any other is typed text that nobody checked: with
 * a slip in it a stranger would read who has booked at Koott. Without a real one, Operations get one task. Only
 * the name is taken from the order when the record has none.
 */
const env = require('../config/env');
const { supabaseAdmin } = require('../config/supabase');
const logger = require('../utils/logger');
const { goesByItself } = require('../utils/takenSlotWords');
const { isValidEmail } = require('../utils/emailAddress');

const MINUTE = 60e3;
const TO_SEND = 'to send';
const SENDING = 'sending ';
const CUT_OFF_MS = 5 * MINUTE;
const WAIT_MS = 30 * MINUTE;
const LOOK_BACK_MS = 3 * 24 * 60 * MINUTE;

const must = ({ data, error }) => { if (error) throw error; return data; };
const isReal = (email) => typeof email === 'string' && isValidEmail(email.trim()) && !/placeholder|\.invalid$/i.test(email.trim());
const isCutOff = (state) => state?.startsWith(SENDING) && Date.now() - Date.parse(state.slice(SENDING.length)) > CUT_OFF_MS;
const inr = (n) => `₹${Number(n || 0).toLocaleString('en-IN')}`;

async function clientOf(clientId) {
  if (!clientId) return {};
  const c = must(await supabaseAdmin.from('clients').select('first_name, last_name, email, user:users(email)').eq('id', clientId).maybeSingle());
  const user = Array.isArray(c?.user) ? c.user[0] : c?.user;
  // `Pending` stands where a client registered without a name
  return { name: [c?.first_name, c?.last_name].filter((x) => x && x !== 'Pending').join(' ').trim(), email: [user?.email, c?.email].find(isReal)?.trim() || null };
}

/** One task for Operations. Throws when it was not written, so that it is tried again. */
async function task(key, title, details, r) {
  const written = await require('../utils/razorpayRefunds').teamTask('Operations', {
    title, details, auto_key: key, link_type: 'url', link_url: `/admin/bookings?refund=${r.id}`, link_label: 'Refund request',
  });
  if (!written) throw new Error('A task for Operations could not be written');
}
/** Closed by itself once the refund went through (failedRefundsDone). */
const byHandTask = (r) => task(`refund-failed:${r.id}:by-hand`, `Refund by hand: ${inr(r.amount_suggested)}, the paid time was taken`,
  `Razorpay payment ${r.razorpay_payment_id}, ${inr(r.amount_suggested)}. The client paid after the time had been booked by somebody else, and the automatic refund did not go through. Please open the refund request and press Refund, or send the money back in Razorpay and enter it there.`, r);

/** Sends one of the two, once. `email`: { to, subject, html }, and what to do when nobody can be reached with it. */
async function once(r, column, kind, email, unmarked) {
  const { nobody, ...mail } = email;
  const send = (more) => require('../utils/emailService').sendEmail({ ...mail, about: { kind, id: r.payment_id, ...more } });
  if (!(column in r)) { // before 0088: only by the caller that knows it is the first time
    if (unmarked && mail.to) await send();
    return;
  }
  const write = (from, to) => supabaseAdmin.from('refund_requests').update({ [column]: to }).eq('id', r.id).eq(column, from).select('id').then(must);
  if (isCutOff(r[column])) {
    await task(`taken-email:${r.id}:${column}`, 'Please check: did this email arrive?', `koott-b stopped while it sent this email: ${kind} (payment ${r.payment_id}, client ${r.client_id || '-'}). It may have arrived. koott-b does not send it again by itself. Please look in the sent mail, or ask, before you send it.`, r);
    await write(r[column], 'may have arrived');
    return;
  }
  if (r[column] !== TO_SEND) return;
  if (!mail.to) {
    if (nobody) await nobody();
    await write(TO_SEND, 'no address');
    return;
  }
  const sending = SENDING + new Date().toISOString();
  if (!(await write(TO_SEND, sending))?.length) return; // another program has it
  let ended;
  try {
    ended = (await send({ own: true }))?.messageId === 'emails-off' ? 'switched off' : 'sent';
  } catch (e) {
    ended = e.mayHaveLeft ? 'may have arrived' : e.refused ? 'refused' : TO_SEND;
    if (ended === 'refused' && nobody) await nobody();
  }
  await write(sending, ended);
}

async function tellTakenSlot(requestId, { clashes = [], refundError = null, unmarked = false } = {}) {
  const r = must(await supabaseAdmin.from('refund_requests').select('*').eq('id', requestId).maybeSingle());
  if (!r || r.slot_taken !== true || r.status === 'rejected') return;
  const refunded = r.status === 'refunded' || (r.status === 'processing' && Boolean(r.razorpay_refund_id));
  const unknown = r.status === 'processing' && !refunded;
  const before0088 = !('taken_email_client' in r);
  if (r.status === 'pending' && Date.now() - Date.parse(r.created_at) < WAIT_MS && !before0088) return;
  // One that failed after Razorpay had taken it has a task of its own (failedRefundTask)
  if (!refunded && !unknown && !r.razorpay_refund_id) await byHandTask(r);

  const payment = must(await supabaseAdmin.from('payments').select('id, razorpay_order_id, razorpay_params').eq('id', r.payment_id).maybeSingle());
  const lock = await require('./slotLockService').getSlotLockByOrderId(payment?.razorpay_order_id);
  const notes = payment?.razorpay_params?.notes || {};
  const slot = (lock?.success && lock.data) || { scheduled_date: notes.scheduledDate, scheduled_time: notes.scheduledTime };
  const whenIst = `${slot.scheduled_date} ${String(slot.scheduled_time || '').slice(0, 5)} IST`;
  const amountInr = Number(r.amount_paid) || 0;
  const client = await clientOf(r.client_id);
  client.name = client.name || (notes.clientName !== 'Pending' && notes.clientName) || '';
  const said = {
    refunded, unknown, refundId: refunded ? r.razorpay_refund_id : null, refundError: refundError || r.failure_reason, amountInr, whenIst, clashes,
    notes: { clientName: client.name, clientEmail: client.email }, slotLock: { psychologist_id: r.psychologist_id }, orderId: payment?.razorpay_order_id, paymentId: r.razorpay_payment_id,
  };
  const { takenSlotStaffMail, takenSlotClientMail } = require('../controllers/razorpayWebhookController');
  const failed = [];
  const each = async (work) => { try { await work(); } catch (e) { failed.push(e); } };

  await each(() => once(r, 'taken_email_staff', 'Paid after the slot was taken, to staff', {
    to: env.PAYMENT_ALERT_EMAIL || env.COMPANY_ADMIN_EMAIL,
    ...takenSlotStaffMail(said),
  }, unmarked));
  await each(() => once(r, 'taken_email_client', 'Paid after the slot was taken, to the client', {
    to: client.email,
    nobody: () => task(`taken-no-address:${r.id}`, 'Please contact a client: the paid time was taken',
      `Client ${r.client_id || '-'} paid for ${whenIst} (payment ${r.payment_id}, Razorpay ${r.razorpay_payment_id}) after somebody else had booked that time, so nothing was booked. ${refunded ? 'The money was sent back.' : 'The money goes back; the refund request says how far that is.'} koott-b has no email address of the client that works, so they were not told.${isReal(notes.clientEmail) ? ' The order in Razorpay holds an address that was typed in and never checked: please ask the client before you use it.' : ''} Please contact them and offer another time.`, r),
    ...takenSlotClientMail({ ...said, automatic: goesByItself(r) }),
  }, unmarked));
  if (failed.length) throw failed[0];
}

/** @returns {Promise<number>} how many could not be told; the next run tries them again */
async function tellLeftOver() {
  const { data, error } = await supabaseAdmin.from('refund_requests').select('*').eq('slot_taken', true).neq('status', 'rejected')
    .gte('created_at', new Date(Date.now() - LOOK_BACK_MS).toISOString()).lt('created_at', new Date(Date.now() - 2 * MINUTE).toISOString()).order('created_at').limit(200);
  if (error) throw error;
  let errors = 0;
  for (const r of data || []) {
    const open = ['taken_email_staff', 'taken_email_client'].some((c) => r[c] === TO_SEND || isCutOff(r[c]));
    const needsTask = r.status === 'failed' && !r.razorpay_refund_id && r.taken_email_staff;
    if (!open && !needsTask) continue;
    try { await tellTakenSlot(r.id); } catch (e) {
      errors += 1;
      logger.warn({ event: 'taken-slot.not-told', request: r.id, code: e?.code, message: e?.message }, 'What a payment for a taken time needs could not be told; the next run tries again');
    }
  }
  return errors;
}

module.exports = { tellTakenSlot, tellLeftOver, isReal };
