/**
 * A reopened session gets its price back (story 5.8, criterion 15).
 *
 * The staff forms send price 0 when somebody picks Cancelled or Refund request. Put back without a
 * price, or set to a no-show, the session has the price again that the change log has from that very change.
 *
 *   priceOnReturn(session, patch)   asked just before the save. session: the whole row as read
 *     → null                        nothing to do: it does not come back, has or gets a price, or was free
 *     → { patch: { price }, was, details, answer }   save the price in the same write, only on the row as read
 *     → { patch: {}, was: {}, details, answer }      it stays ₹0; `answer` says why, for staff (none
 *                                   when staff typed the ₹0)
 *   logReturn(req, before, after, back, via)   the change log's entry, for a route that writes none itself
 *   priceBefore(session, row)       undo of such a return: { patch, was, changes }, else null
 *   noteOutsideRefunds(paymentId, refunds)     keeps what Razorpay tells of refunds no request here
 *                                   knows. Throws when it cannot
 *
 * It stays ₹0 when any of the client's money for it went back or is on its way, and when that is not
 * known: a read that fails, a payment not found, one of the old system, one Razorpay cannot tell us
 * about, one older than the change log is kept. For a package that is the payment of the whole
 * package. The session's own open request is no reason: coming back withdraws it in the same step
 * (0063, change_session). Razorpay is never asked here.
 */
const env = require('../config/env');
const { supabaseAdmin } = require('../config/supabase');
const auditLogger = require('./auditLogger');
const { A: AUDIT } = require('./auditActions');
const { LIVE_STATUSES } = require('./originalDate');

const BACK = [...LIVE_STATUSES, 'pending', 'completed'];
const NO_SHOW = ['no_show', 'noshow']; // the therapist is paid for it, so it needs its price too
const ENDED = ['cancelled', 'canceled', 'refund_request'];
const PAID = ['success', 'completed', 'captured', 'paid'];
const DAY_MS = 864e5;
const low = (v) => String(v || '').toLowerCase();
const has = (o, k) => Object.prototype.hasOwnProperty.call(o || {}, k);

const WHY = {
  REFUNDED: 'money the client paid for it was refunded.',
  REFUND_UNDER_WAY: 'a refund of money the client paid for it is open or on its way.',
  REFUND_NOT_KNOWN: 'it is not certain whether money for it was refunded, here or in Razorpay.',
  NO_RECORD: 'the client paid for it, but the price it had before is not recorded.',
  MOVED: 'it belongs to another client or package now.',
};
const stays = (code) => {
  const answer = { restored: false, code, message: `The price stays ₹0: ${WHY[code]} Please check it, and type the price if it should have one.` };
  return { patch: {}, was: {}, details: { restored: false, code }, answer };
};

const need = ({ data, error }) => { if (error) throw error; return data || []; };

/** What the change log says about the ₹0: { price, entry }, { free: true }, or { code }. */
async function recorded(session, patch, since) {
  const rows = need(await supabaseAdmin.from('audit_logs').select('id, action, details, timestamp')
    .in('resource', ['session', 'sessions']).eq('resource_id', String(session.id))
    .in('action', [AUDIT.SESSION_UPDATED, AUDIT.SESSION_COMMISSION_UPDATED]).order('timestamp', { ascending: false }).limit(200));
  const OWNER = ['client_id', 'package_group_id', 'package_id'];
  let moved = OWNER.some((k) => has(patch, k) && String(patch[k] ?? '') !== String(session[k] ?? ''));
  for (const row of rows) {
    // Finance typed an amount after it: the older entry says nothing any more.
    if (row.action === AUDIT.SESSION_COMMISSION_UPDATED) {
      if (has(row.details, 'session_amount')) return { code: 'NO_RECORD' };
      continue;
    }
    if (row.details?.price_back?.code === 'TYPED') return { free: true };
    const changes = row.details?.changes || {};
    moved = moved || OWNER.some((k) => has(changes, k));
    if (!has(changes, 'price')) continue;
    const [from, to] = [Number(changes.price?.from), Number(changes.price?.to)];
    if (to !== 0 || !(from > 0) || (since && !(Date.parse(row.timestamp) >= since))) return { code: 'NO_RECORD' };
    // ₹0 was typed for itself. An undo puts the ₹0 of the cancellation back, whatever the status then was.
    if (row.details.via !== 'revert' && !ENDED.includes(low(changes.status?.to))) return { free: true };
    return moved ? { code: 'MOVED' } : { price: from, entry: row.id };
  }
  return { code: 'NO_RECORD' };
}

/** The payments this session was paid with, a package's too, and whether it is a later session of one. */
async function moneyOf(session) {
  const { isNoShowFee } = require('./refunds');
  const by = (table, column, values, columns = '*') => {
    const list = [...new Set(values.filter(Boolean))];
    return list.length ? supabaseAdmin.from(table).select(columns).in(column, list).then(need) : [];
  };
  const purchases = [...await by('client_packages', 'id', [session.package_group_id]), ...await by('client_packages', 'first_session_id', [session.id])];
  const firstId = purchases.map((c) => c.first_session_id).find(Boolean) || null;
  const first = firstId && firstId !== session.id ? await by('sessions', 'id', [firstId], 'id, payment_id') : [];
  const rows = [
    ...await by('payments', 'id', [session.payment_id, ...purchases.map((c) => c.payment_id), ...first.map((s) => s.payment_id)]),
    ...await by('payments', 'session_id', [session.id, firstId]),
  ];
  const payments = [...new Map(rows.filter((p) => !isNoShowFee(p)).map((p) => [p.id, p])).values()];
  const later = firstId ? firstId !== session.id : Boolean(session.package_group_id) && Number(session.package_session_number) > 1;
  return { payments, later };
}

/** Why a price must not come back, or null when nothing went back and that is certain. */
async function refundOf(session, payments, since) {
  const ids = payments.map((p) => p.id);
  const razorpayIds = payments.map((p) => p.razorpay_payment_id).filter(Boolean);
  const asked = (column, values) => (values.length ? supabaseAdmin.from('refund_requests').select('*').in(column, values).then(need) : []);
  const requests = [...await asked('session_id', [session.id]), ...await asked('payment_id', ids), ...await asked('razorpay_payment_id', razorpayIds)];
  const outside = razorpayIds.length ? need(await supabaseAdmin.from('audit_logs').select('resource_id, details').eq('resource', 'payment')
    .eq('action', AUDIT.REFUND_OUTSIDE_SEEN).in('resource_id', razorpayIds)) : [];

  // Razorpay's notices come in any order; a refund that failed did not go back.
  const failed = new Set(outside.filter((r) => r.details?.state === 'failed').map((r) => r.details.refund_id));
  const sent = outside.filter((r) => !failed.has(r.details?.refund_id));
  if (payments.some((p) => low(p.status) === 'refunded') || requests.some((r) => r.status === 'refunded')
    || sent.some((r) => r.details?.state === 'processed')) return 'REFUNDED';
  const own = (r) => r.session_id === session.id;
  if (sent.length || requests.some((r) => r.status === 'processing' || (['pending', 'failed'].includes(r.status) && !own(r)))) return 'REFUND_UNDER_WAY';
  // A try whose outcome only Razorpay knows ('not_sent': a person did not find it there), or a state not known here.
  const certain = (r) => !['unknown', 'sending', 'not_sent'].includes(r.razorpay_status)
    && (['pending', 'rejected'].includes(r.status) || (r.status === 'failed' && ['failed', 'refused'].includes(r.razorpay_status)));
  if (!requests.every(certain)) return 'REFUND_NOT_KNOWN';

  const paid = payments.filter((p) => PAID.includes(low(p.status)) && Number(p.amount) > 0);
  if (!paid.length) return 'REFUND_NOT_KNOWN';
  const { channelOf } = require('./paymentChannel');
  const hears = Boolean(require('../config/razorpay').getRazorpayConfig().webhookSecret);
  const from = Math.max(since || 0, Date.now() - env.AUDIT_LOG_PROTECTED_RETENTION_DAYS * DAY_MS);
  // Refunds made in Razorpay's dashboard reach us only by its notice, by payment id, and since the switch.
  const told = (p) => hears && Boolean(p.razorpay_payment_id) && Date.parse(p.created_at) >= from;
  return paid.every((p) => channelOf(p) !== 'razorpay' || told(p)) ? null : 'REFUND_NOT_KNOWN';
}

async function priceOnReturn(session, patch) {
  const to = low(patch.status);
  const from = low(session.status);
  if (!(BACK.includes(to) || (NO_SHOW.includes(to) && !NO_SHOW.includes(from))) || BACK.includes(from) || Number(session.price) !== 0) return null;
  // Typed. A ₹0 on a ₹0 is no change, so the log says it here: it stays typed the next time too.
  if (has(patch, 'price')) return Number(patch.price) === 0 ? { patch: {}, was: {}, details: { restored: false, code: 'TYPED' } } : null;
  try {
    const handover = await require('./oldSystem').handover();
    const since = handover ? Date.parse(handover.opened_at) : null;
    const log = await recorded(session, patch, since);
    if (log.free) return null;
    const { payments, later } = await moneyOf(session);
    if (log.code) {
      // Never had a price: free, or a later session of a package. Paid for: somebody has to look.
      const paid = !later && payments.some((p) => Number(p.amount) > 0 && [...PAID, 'refunded'].includes(low(p.status)));
      return paid ? stays(log.code) : null;
    }
    const why = await refundOf(session, payments, since);
    if (why) return stays(why);
    return {
      patch: { price: log.price },
      was: { status: session.status, updated_at: session.updated_at ?? null },
      details: { restored: true, price: log.price, recorded_in: log.entry },
      answer: { restored: true, price: log.price, message: `The price is ₹${log.price.toLocaleString('en-IN')} again, as before the cancellation.` },
    };
  } catch (error) {
    console.error('[priceBack] not looked up:', session.id, error?.code || error?.message);
    return stays('REFUND_NOT_KNOWN');
  }
}

async function logReturn(req, from, to, back, via) {
  const changes = { status: { from: from.status ?? null, to: to.status ?? null } };
  if (has(to, 'price')) changes.price = { from: from.price ?? null, to: to.price };
  await auditLogger.logRequest(req, AUDIT.SESSION_UPDATED, 'session', from.id, { fields: Object.keys(changes), changes, via, ...(back ? { price_back: back.details } : {}) });
}

/** A price somebody typed since stays. */
function priceBefore(session, row) {
  const back = Number(row?.details?.price_back);
  if (!(back > 0) || Number(session.price) !== back) return null;
  return { patch: { price: 0 }, was: { status: session.status, updated_at: session.updated_at ?? null } };
}

async function noteOutsideRefunds(razorpayPaymentId, refunds) {
  if (!razorpayPaymentId || !refunds.length) return;
  const held = need(await supabaseAdmin.from('audit_logs').select('details').eq('resource', 'payment')
    .eq('action', AUDIT.REFUND_OUTSIDE_SEEN).eq('resource_id', razorpayPaymentId));
  const known = new Set(held.map((r) => `${r.details?.refund_id} ${r.details?.state}`));
  for (const x of refunds) {
    if (known.has(`${x.id} ${x.status || 'created'}`)) continue;
    const { success, loggedToConsole } = await auditLogger.logAction({
      userId: null, userEmail: null, userRole: 'system', action: AUDIT.REFUND_OUTSIDE_SEEN, resource: 'payment', resourceId: razorpayPaymentId,
      endpoint: 'razorpay', method: 'POST', details: { refund_id: x.id, amount: x.amount ?? null, state: x.status || 'created' },
    });
    if (!success || loggedToConsole) throw new Error('A refund made in Razorpay could not be written down');
  }
}

module.exports = { priceOnReturn, logReturn, priceBefore, noteOutsideRefunds };
