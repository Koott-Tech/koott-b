/**
 * Razorpay's notices about payments koott-b has no row for (story 7.3).
 *
 * Koott has one Razorpay account. The Wix site, payment links of staff and the old portal are paid
 * through it too, and Razorpay sends the notices of the whole account to every webhook. An answer other
 * than 2xx is repeated for 24 hours, and a webhook that fails that long is switched off, for ours as well.
 *
 * THE RULE, whose a payment is (`whose`):
 *
 *   ours      its order carries the receipt that only koott-b and the old portal write
 *             (config/razorpay.js, OUR_RECEIPT)
 *   foreign   it has no order, or an order with another receipt or none
 *   null      not known: Razorpay did not answer in time, or does not know the order. It may be ours.
 *
 * An order number alone proves nothing: payment links and invoices have one too.
 *
 *   noticeWithoutRow(event, payload)   the answer to such a notice. Foreign: one line in the log. Ours, or
 *                      not known: kept in unknown_payments (0090). Throws when that cannot be written, and
 *                      Razorpay's repeat is then right
 *   lookAgain()        run by booking-recovery: its row is there by now (the copy from the old system
 *                      brought it): handled as any notice. Still none after 2 hours: one task for Finance.
 *                      Razorpay never said whose it is: the task after a day
 */
const { supabaseAdmin } = require('../config/supabase');
const { getRazorpayInstance, OUR_RECEIPT } = require('../config/razorpay');
const { isMissing } = require('../utils/schemaReady');
const logger = require('../utils/logger');

const ASK_MS = 2000; // Razorpay waits 5 seconds for the answer to a notice
const NO_ROW_MS = 2 * 60 * 60 * 1000;
const NO_ANSWER_MS = 24 * 60 * 60 * 1000;
const TABLE = 'unknown_payments';

const must = ({ data, error }) => { if (error) throw error; return data; };
const inTime = (promise, ms = ASK_MS) => {
  let timer;
  return Promise.race([promise, new Promise((_, no) => { timer = setTimeout(() => no(new Error('no answer in time')), ms); })]).finally(() => clearTimeout(timer));
};

/** @param order  the order itself, when the notice brought it (order.paid) */
async function whose({ order_id: orderId }, order = null) {
  if (!orderId) return 'foreign';
  let found = order?.id === orderId ? order : null;
  if (!found) {
    try { found = await inTime(getRazorpayInstance().orders.fetch(orderId)); } catch { return null; }
  }
  if (found?.id !== orderId) return null;
  return OUR_RECEIPT.test(String(found.receipt || '')) ? 'ours' : 'foreign';
}

async function noticeWithoutRow(event, payload) {
  const payment = payload?.payment?.entity || {};
  const who = payment.id ? await whose(payment, payload?.order?.entity) : 'foreign';
  const line = { notice: event, payment: payment.id || null, order: payment.order_id || null, amount: payment.amount ?? null };
  if (who === 'foreign') {
    logger.info({ event: 'razorpay.not-ours', ...line }, 'A payment that is not of this website');
    return { success: true, foreign: true, message: 'Not a payment of this website' };
  }
  must(await supabaseAdmin.from(TABLE).upsert({
    razorpay_payment_id: payment.id, razorpay_order_id: payment.order_id, amount_paise: payment.amount ?? null,
    paid_at: payment.created_at ? new Date(payment.created_at * 1000).toISOString() : null, is_ours: who === 'ours' || null,
  }, { onConflict: 'razorpay_payment_id', ignoreDuplicates: true }));
  logger.warn({ event: 'razorpay.no-row-yet', ...line, ours: who === 'ours' }, 'A payment without a row here: kept, and looked at again');
  return { success: true, message: 'Payment kept, its order is not here yet' };
}

const rowOf = async (line) => must(await supabaseAdmin.from('payments').select('id').eq('razorpay_order_id', line.razorpay_order_id).limit(1))[0];
const change = async (line, fields) => must(await supabaseAdmin.from(TABLE).update(fields).eq('razorpay_payment_id', line.razorpay_payment_id));
const end = (line, ended) => change(line, { ended, ended_at: new Date().toISOString() });

/** One task, unless all of the money is back already. */
async function tell(line, row) {
  const back = await require('../utils/paidForStaff').alreadyBack(line.razorpay_payment_id);
  if (back.whole) return end(line, 'sent back');
  const amount = `₹${(Number(line.amount_paise || 0) / 100).toLocaleString('en-IN')}`;
  const what = row ? 'Its order is here, but the payment could not be finished.'
    : line.is_ours ? 'The website or the old portal made this order, but koott-b does not have it, so nothing was booked.'
      : 'koott-b does not have this order, and Razorpay did not say what it was for. It may have nothing to do with the website.';
  const written = await require('../utils/razorpayRefunds').financeTask({
    title: `Paid in Razorpay, please check what it was for: ${amount}`,
    details: `Razorpay payment ${line.razorpay_payment_id} (order ${line.razorpay_order_id}). ${what} ${back.text} Please look it up in Razorpay. If the client has no booking for it, book a time with them or send the money back.`,
    auto_key: `paid-unknown:${line.razorpay_payment_id}`,
  });
  if (!written) throw new Error('The task for Finance could not be written');
  return end(line, 'told');
}

/** @returns {Promise<{ open: number, handled: number, foreign: number, tasks: number }>} */
async function lookAgain(now = Date.now()) {
  const out = { open: 0, handled: 0, foreign: 0, tasks: 0 };
  const { data: lines, error } = await supabaseAdmin.from(TABLE).select('*').is('ended_at', null).order('last_seen_at').limit(50);
  if (error && isMissing(error)) return out; // before 0090
  if (error) throw error;
  let silent = 0; // how often Razorpay gave no answer. After three this run asks no more, it could wait long each time
  for (const line of lines) {
    out.open += 1;
    try {
      const age = now - Date.parse(line.first_seen_at);
      const row = await rowOf(line);
      if (row && silent >= 3) continue; // not asked about, so nothing is said of it: it comes first in the next run
      await change(line, { last_seen_at: new Date().toISOString() }); // those behind the first 50 have their turn
      let answered = true;
      if (row) {
        const { isSettled } = require('../controllers/razorpayWebhookController');
        try {
          const { state, result } = await require('../utils/razorpayRecovery').recoverIfPaid(line.razorpay_order_id);
          if (state === 'captured' && isSettled(result)) { await end(line, 'handled'); out.handled += 1; continue; }
        } catch { silent += 1; answered = false; }
      }
      if (!row && !line.is_ours) {
        const who = await whose({ order_id: line.razorpay_order_id });
        if (who === 'foreign') { await end(line, 'foreign'); out.foreign += 1; continue; }
        if (who === 'ours') { line.is_ours = true; await change(line, { is_ours: true }); }
      }
      if (age < ((row ? answered : line.is_ours) ? NO_ROW_MS : NO_ANSWER_MS)) continue;
      await tell(line, row);
      out.tasks += 1;
    } catch (e) { logger.warn({ event: 'razorpay.look-again', payment: line.razorpay_payment_id, code: e?.code }, 'A payment without a row could not be looked at'); }
  }
  return out;
}

module.exports = { whose, noticeWithoutRow, lookAgain, inTime };
