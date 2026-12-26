/**
 * The last pieces of backend the Koott 2.0 client screens were waiting on.
 *
 *   GET /api/clients/sessions/:sessionId/calendar.ics   add this session to a calendar (K-177)
 *   GET /api/clients/payments                           what was paid, how, and what came back (K-188)
 *   GET /api/clients/coupons                            the offers this client can use (K-155)
 *   PUT /api/clients/sessions/:sessionId/note           a note to the therapist before the session
 *
 * All of them are scoped to the signed-in client: every one starts by resolving the caller's
 * own client row, and every query is filtered by it. A client can never read or write another
 * client's session, payment or redemption history here. The note is the only write.
 */

const { supabaseAdmin } = require('../config/supabase');
const { sessionsSold } = require('../utils/orderedPlan');
const { clientMaySee } = require('../utils/refunds');
const { successResponse, errorResponse } = require('../utils/helpers');
const { sessionIcs, googleCalendarLink } = require('../utils/sessionCalendar');

/** The caller's own client row id, or null. */
async function clientIdOf(req) {
  if (req.user?.client_id) return req.user.client_id;
  const { data } = await supabaseAdmin
    .from('clients').select('id').eq('user_id', req.user.id).maybeSingle();
  return data?.id || null;
}

/* ── add to calendar ──────────────────────────────────────────────────────── */

/**
 * The client's own session as a calendar needs it, with its package's type (sessions.package_id has
 * no foreign key, so it is a read of its own), or null. A failed read throws: without the type the
 * event would get a wrong length.
 */
async function calendarSession(sessionId, clientId) {
  const { data: session, error } = await supabaseAdmin
    .from('sessions')
    .select('id, scheduled_date, scheduled_time, session_type, package_id, google_meet_link, google_meet_join_url, psychologist:psychologists!sessions_psychologist_id_fkey(first_name, last_name)')
    .eq('id', sessionId)
    .eq('client_id', clientId)          // their own session, or nothing
    .maybeSingle();
  if (error) throw error;
  if (!session?.package_id) return session;

  const { data: pkg, error: packageError } = await supabaseAdmin
    .from('packages').select('package_type').eq('id', session.package_id).maybeSingle();
  if (packageError) throw packageError;
  return { ...session, package: pkg };
}

const sessionCalendar = async (req, res) => {
  try {
    const clientId = await clientIdOf(req);
    if (!clientId) return res.status(404).json(errorResponse('Client profile not found'));

    const session = await calendarSession(req.params.sessionId, clientId);
    if (!session) return res.status(404).json(errorResponse('Session not found'));

    const ics = sessionIcs(session, session.psychologist);
    if (!ics) return res.status(400).json(errorResponse('That session has no time on it yet.'));

    res.setHeader('Content-Type', 'text/calendar; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="koott-session-${String(session.id).slice(0, 8)}.ics"`);
    res.setHeader('Cache-Control', 'no-store');
    return res.send(ics);
  } catch (e) {
    console.error('❌ clients/sessions/:id/calendar.ics:', e.message);
    return res.status(500).json(errorResponse('Could not build that calendar file.'));
  }
};

/** The same event as a Google Calendar link, for a button that opens rather than downloads. */
const sessionCalendarLink = async (req, res) => {
  try {
    const clientId = await clientIdOf(req);
    if (!clientId) return res.status(404).json(errorResponse('Client profile not found'));

    const session = await calendarSession(req.params.sessionId, clientId);
    if (!session) return res.status(404).json(errorResponse('Session not found'));

    return res.json(successResponse({
      google: googleCalendarLink(session, session.psychologist),
      ics: `/api/clients/sessions/${session.id}/calendar.ics`,
    }, 'Calendar links'));
  } catch (e) {
    console.error('❌ clients/sessions/:id/calendar:', e.message);
    return res.status(500).json(errorResponse('Could not build those calendar links.'));
  }
};

/* ── payments ─────────────────────────────────────────────────────────────── */

/** Razorpay's own words for how it was paid, tidied for showing. */
const METHOD_LABEL = {
  upi: 'UPI', card: 'Card', netbanking: 'Net banking', wallet: 'Wallet',
  emi: 'EMI', paylater: 'Pay later', bank_transfer: 'Bank transfer',
};

/** Payment rows that never took money — an order opened but not paid, or an attempt that failed. */
const NOT_PAID = new Set(['pending', 'created', 'failed', 'failure', 'cancelled', 'canceled', 'expired', 'abandoned']);

/** True when a payment row is money the client actually paid. */
const wasPaid = (p) => !NOT_PAID.has(String(p?.status || '').toLowerCase().trim());

/**
 * "3 session pack", "1 session", "1 couple session" — what was bought (the wording of
 * Figma 8074:13442), from the package when there is one, else from the payment row.
 */
function planLabelOf(p, pkg) {
  const count = Number(sessionsSold(p, pkg?.session_count ?? p?.session_count)) || 1;
  const type = String(pkg?.package_type || p?.package_type || p?.session_type || '').toLowerCase();
  const kind = type.includes('couple') ? 'couple' : type.includes('psychiatr') ? 'psychiatry' : '';
  if (count > 1) return `${count} session ${kind ? `${kind} ` : ''}pack`;
  return `1 ${kind ? `${kind} ` : ''}session`;
}

/**
 * One payment as the Payments screen shows it. `refunds` are that payment's refund
 * requests, `pkg` its package row and `therapist` its psychologist row (either may be null).
 */
function shapePayment(p, refunds = [], pkg = null, therapist = null) {
  const back = refunds.filter((r) => r.status !== 'failed').reduce((sum, r) => sum + (Number(r.amount_refunded) || 0), 0);
  const pending = refunds.some((r) => !['completed', 'processed', 'refunded', 'failed', 'rejected'].includes(String(r.status || '').toLowerCase()));
  const method = String(p.payment_method || p.method || '').toLowerCase();
  const amount = Number(p.amount) || 0;
  const markedRefunded = String(p.status || '').toLowerCase() === 'refunded';
  const name = therapist ? [therapist.first_name, therapist.last_name].filter(Boolean).join(' ').trim() : '';
  return {
    id: p.id,
    at: p.created_at,
    amount,
    currency: p.currency || 'INR',
    method: METHOD_LABEL[method] || (method ? method : null),
    status: p.status || null,
    order_id: p.razorpay_order_id || p.order_id || null,
    session_id: p.session_id || null,
    refunded: back,
    refund_pending: pending,
    therapist_name: name || null,
    plan_label: planLabelOf(p, pkg),
    // "Paid", "Refunded", "Partly refunded", "Refund on its way"
    state: pending ? 'refund_pending'
      : back <= 0 ? (markedRefunded ? 'refunded' : 'paid')
        : back >= amount ? 'refunded' : 'part_refunded',
  };
}

/** id -> row for one batched `in` lookup; an error or a missing table gives an empty map. */
async function rowsById(table, columns, ids) {
  const unique = [...new Set(ids.filter(Boolean))];
  if (!unique.length) return new Map();
  const { data } = await supabaseAdmin.from(table).select(columns).in('id', unique);
  return new Map((data || []).map((r) => [r.id, r]));
}

/**
 * What the client paid and what came back, newest first — the design's Payments list
 * (amount, plan · therapist, paid or refunded). Only money that was actually taken is
 * listed: an unpaid order or a failed attempt is not a payment.
 */
const getPayments = async (req, res) => {
  try {
    const clientId = await clientIdOf(req);
    if (!clientId) return res.status(404).json(errorResponse('Client profile not found'));

    const { data: payments, error } = await supabaseAdmin
      .from('payments')
      .select('*')
      .eq('client_id', clientId)
      // Unpaid rows are left out before the limit, so they cannot crowd real payments out.
      .not('status', 'in', `(${[...NOT_PAID].join(',')})`)
      .order('created_at', { ascending: false })
      .limit(100);
    if (error) throw error;

    const rows = (payments || []).filter(wasPaid); // second guard (e.g. a status in another case)
    const ids = rows.map((p) => p.id).filter(Boolean);

    // Their refunds, so a payment can say what came back. A missing table or column
    // must not take the list down — the payments still matter. Same for the package
    // and therapist names: one batched lookup each.
    let refundsBy = new Map();
    const [refundsRes, packages, therapists] = await Promise.all([
      ids.length
        ? supabaseAdmin
          .from('refund_requests')
          .select('*')
          .in('payment_id', ids)
        : { data: [] },
      rowsById('packages', 'id, session_count, package_type, name', rows.map((p) => p.package_id)),
      rowsById('psychologists', 'id, first_name, last_name', rows.map((p) => p.psychologist_id)),
    ]);
    refundsBy = (refundsRes?.data || []).filter(clientMaySee).reduce((m, r) => {
      const list = m.get(r.payment_id) || [];
      list.push(r);
      m.set(r.payment_id, list);
      return m;
    }, new Map());

    const out = rows.map((p) => shapePayment(
      p,
      refundsBy.get(p.id) || [],
      packages.get(p.package_id) || null,
      therapists.get(p.psychologist_id) || null,
    ));

    return res.json(successResponse({ payments: out }, 'Payments retrieved'));
  } catch (e) {
    console.error('❌ clients/payments:', e.message);
    return res.status(500).json(errorResponse('Could not read your payments just now.'));
  }
};

/* ── coupons and offers ───────────────────────────────────────────────────── */

/**
 * The offers this client can actually use (the design's "Coupons & Offers" list). A
 * coupon is left out when it is switched off, has expired, or they have already used it
 * as often as it allows — so the list never offers something that will be refused at
 * payment. The code itself is still checked again when the order is created.
 */
const getCoupons = async (req, res) => {
  try {
    const clientId = await clientIdOf(req);
    const now = new Date();

    const { data: coupons, error } = await supabaseAdmin
      .from('coupons')
      .select('*')
      .eq('is_active', true)
      .limit(50);
    if (error) throw error;

    const live = (coupons || []).filter((c) => !c.expires_at || new Date(c.expires_at) > now);
    if (!live.length) return res.json(successResponse({ coupons: [] }, 'No offers right now'));

    // How often this client has used each of them.
    let usedBy = new Map();
    if (clientId) {
      const { data: redemptions } = await supabaseAdmin
        .from('coupon_redemptions')
        .select('coupon_id')
        .eq('client_id', clientId);
      usedBy = (redemptions || []).reduce((m, r) => m.set(r.coupon_id, (m.get(r.coupon_id) || 0) + 1), new Map());
    }

    const out = live
      .filter((c) => {
        const perUser = Number(c.per_user_limit) || 0;
        return !perUser || (usedBy.get(c.id) || 0) < perUser;
      })
      .map((c) => ({
        code: c.code,
        label: String(c.discount_type).toLowerCase() === 'fixed'
          ? `₹${Number(c.discount_value)} off`
          : `${Number(c.discount_value)}% off`,
        description: c.description || null,
        min_order_amount: Number(c.min_order_amount) || 0,
        expires_at: c.expires_at || null,
      }));

    return res.json(successResponse({ coupons: out }, 'Offers retrieved'));
  } catch (e) {
    console.error('❌ clients/coupons:', e.message);
    return res.status(500).json(errorResponse('Could not read the offers just now.'));
  }
};

/* ── the follow-up nudge ──────────────────────────────────────────────────── */

/**
 * What the design's follow-up nudge needs (K-199): the therapist this client last saw,
 * whether anything is already booked with them, and the next few times that therapist is
 * free — so the card can offer "book again" with real slots rather than a dead link.
 *
 * Answers `{ suggest: false }` when there is nothing to nudge about: no past session, a
 * session already coming up, or a therapist who takes no new bookings (hidden or switched
 * off; reason 'not_bookable'). With paid sessions left at a hidden therapist it still
 * suggests: `therapist.bookable` is false and `package_id` is the purchase to book from.
 */
const getFollowUp = async (req, res) => {
  try {
    const clientId = await clientIdOf(req);
    if (!clientId) return res.status(404).json(errorResponse('Client profile not found'));

    const { addDaysYmd, todayIst } = require('../utils/istDate');
    const today = todayIst();

    // Already booked? Then there is nothing to suggest.
    const { data: upcoming } = await supabaseAdmin
      .from('sessions')
      .select('id')
      .eq('client_id', clientId)
      .gte('scheduled_date', today)
      .not('status', 'in', '("cancelled","no_show")')
      .limit(1);
    if (upcoming && upcoming.length) return res.json(successResponse({ suggest: false, reason: 'booked' }, 'Nothing to suggest'));

    const { data: last } = await supabaseAdmin
      .from('sessions')
      .select('id, scheduled_date, session_type, psychologist:psychologists!sessions_psychologist_id_fkey(id, first_name, last_name, designation, profile_picture_url, email, is_active, shown_on_site)')
      .eq('client_id', clientId)
      .eq('status', 'completed')
      .order('scheduled_date', { ascending: false })
      .limit(1)
      .maybeSingle();
    if (!last?.psychologist?.id) return res.json(successResponse({ suggest: false, reason: 'no_history' }, 'Nothing to suggest'));

    const { isBookable } = require('../utils/bookableTherapist');
    const { purchaseWithSessionsLeft } = require('../utils/paidSessionsLeft');
    const bookable = isBookable(last.psychologist);
    const purchase = !bookable && isBookable(last.psychologist, { paid: 'package' })
      ? await purchaseWithSessionsLeft(clientId, last.psychologist.id) : null;
    if (!bookable && !purchase) return res.json(successResponse({ suggest: false, reason: 'not_bookable' }, 'Nothing to suggest'));

    // The next few free starts with that therapist, from the same calculation the
    // booking page uses — so a slot offered here is a slot that can be booked.
    let slots = [];
    try {
      const { getBookableSlots, sessionKind } = require('../utils/sessionSlots');
      const until = addDaysYmd(today, 13);
      const type = purchase && require('../utils/sessionMeetDuration').nextSessionType(purchase.package?.package_type, await require('../services/packageService').readSessionsOf(purchase));
      const days = await getBookableSlots(last.psychologist.id, today, until, purchase ? sessionKind(type) : 'individual', {});
      slots = (days || []).flatMap((d) => (d.slots || []).map((s) => ({ date: d.date, ...s }))).slice(0, 4);
    } catch (e) {
      console.warn('⚠️ follow-up slots not read:', e.message);
    }

    return res.json(successResponse({
      suggest: true,
      therapist: {
        id: last.psychologist.id,
        name: [last.psychologist.first_name, last.psychologist.last_name].filter(Boolean).join(' ').trim(),
        designation: last.psychologist.designation || null,
        photo: last.psychologist.profile_picture_url || null,
        bookable,
      },
      package_id: purchase?.id || null,
      last_session: { id: last.id, date: last.scheduled_date, type: last.session_type || null },
      slots,
    }, 'Follow-up suggestion'));
  } catch (e) {
    console.error('❌ clients/follow-up:', e.message);
    return res.status(500).json(errorResponse('Could not work out a follow-up just now.'));
  }
};

/* ── a note to the therapist ─────────────────────────────────────────────── */

const NOTE_MAX = 1000;
// A session that has happened or will not happen takes no note.
const NOTE_CLOSED = ['completed', 'cancelled', 'canceled', 'no_show', 'noshow', 'refunded'];

/**
 * The note as it will be stored: trimmed, empty → null (clears it).
 * Returns `{ ok: true, value }` or `{ ok: false, status, message }`.
 */
function cleanNote(raw) {
  if (typeof raw !== 'string') return { ok: false, status: 400, message: 'The note must be text.' };
  const value = raw.trim();
  if (!value) return { ok: true, value: null };
  if (value.length > NOTE_MAX) return { ok: false, status: 400, message: `Keep the note to ${NOTE_MAX} characters or fewer.` };
  return { ok: true, value };
}

/**
 * Save or clear the caller's note on their own upcoming session (sessions.client_note).
 * Never touches sessions.notes, which staff edit.
 */
const saveSessionNote = async (req, res) => {
  try {
    const cleaned = cleanNote(req.body?.note);
    if (!cleaned.ok) return res.status(cleaned.status).json(errorResponse(cleaned.message));

    const clientId = await clientIdOf(req);
    if (!clientId) return res.status(404).json(errorResponse('Client profile not found'));

    const { data: session, error } = await supabaseAdmin
      .from('sessions')
      .select('id, status')
      .eq('id', req.params.sessionId)
      .eq('client_id', clientId)          // their own session, or nothing
      .maybeSingle();
    if (error) throw error;
    if (!session) return res.status(404).json(errorResponse('Session not found'));
    if (NOTE_CLOSED.includes(String(session.status || '').toLowerCase())) {
      return res.status(409).json(errorResponse('This session is over, so it can no longer take a note.'));
    }

    const { data: saved, error: saveError } = await supabaseAdmin
      .from('sessions')
      .update({ client_note: cleaned.value, updated_at: new Date().toISOString() })
      .eq('id', session.id)
      .eq('client_id', clientId)
      .not('status', 'in', `(${NOTE_CLOSED.join(',')})`)   // closed since the check above → 404
      .select('id, client_note')
      .maybeSingle();
    if (saveError) throw saveError;
    if (!saved) return res.status(404).json(errorResponse('Session not found'));

    return res.json(successResponse({ id: saved.id, client_note: saved.client_note }, cleaned.value ? 'Note saved' : 'Note cleared'));
  } catch (e) {
    console.error('❌ clients/sessions/:id/note:', e.message);
    return res.status(500).json(errorResponse('Could not save the note just now.'));
  }
};

module.exports = {
  sessionCalendar, sessionCalendarLink, getPayments, getCoupons, getFollowUp, saveSessionNote,
  // for tests
  wasPaid, planLabelOf, shapePayment, cleanNote,
};
