/**
 * The last pieces of backend the Koott 2.0 client screens were waiting on.
 *
 *   GET /api/clients/sessions/:sessionId/calendar.ics   add this session to a calendar (K-177)
 *   GET /api/clients/payments                           what was paid, how, and what came back (K-188)
 *   GET /api/clients/coupons                            the offers this client can use (K-155)
 *
 * All three are read-only and scoped to the signed-in client: every one of them starts by
 * resolving the caller's own client row, and every query is filtered by it. A client can
 * never read another client's session, payment or redemption history here.
 */

const { supabaseAdmin } = require('../config/supabase');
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

const sessionCalendar = async (req, res) => {
  try {
    const clientId = await clientIdOf(req);
    if (!clientId) return res.status(404).json(errorResponse('Client profile not found'));

    const { data: session, error } = await supabaseAdmin
      .from('sessions')
      .select('id, client_id, scheduled_date, scheduled_time, session_type, google_meet_link, google_meet_join_url, psychologist:psychologists!sessions_psychologist_id_fkey(first_name, last_name)')
      .eq('id', req.params.sessionId)
      .eq('client_id', clientId)          // their own session, or nothing
      .maybeSingle();
    if (error) throw error;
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

    const { data: session } = await supabaseAdmin
      .from('sessions')
      .select('id, scheduled_date, scheduled_time, session_type, google_meet_link, google_meet_join_url, psychologist:psychologists!sessions_psychologist_id_fkey(first_name, last_name)')
      .eq('id', req.params.sessionId)
      .eq('client_id', clientId)
      .maybeSingle();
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

/**
 * What the client paid and what came back, newest first — the design's Payments list
 * (amount, method, paid or refunded, and the invoice). Built from the payments the
 * client's own sessions carry, with their refunds attached.
 */
const getPayments = async (req, res) => {
  try {
    const clientId = await clientIdOf(req);
    if (!clientId) return res.status(404).json(errorResponse('Client profile not found'));

    const { data: payments, error } = await supabaseAdmin
      .from('payments')
      .select('*')
      .eq('client_id', clientId)
      .order('created_at', { ascending: false })
      .limit(100);
    if (error) throw error;

    const rows = payments || [];
    const ids = rows.map((p) => p.id).filter(Boolean);

    // Their refunds, so a payment can say what came back. A missing table or column
    // must not take the list down — the payments still matter.
    let refundsBy = new Map();
    if (ids.length) {
      const { data: refunds } = await supabaseAdmin
        .from('refund_requests')
        .select('id, payment_id, session_id, status, amount_refunded, amount_suggested, amount_paid, created_at, refunded_at')
        .in('payment_id', ids);
      refundsBy = (refunds || []).reduce((m, r) => {
        const list = m.get(r.payment_id) || [];
        list.push(r);
        m.set(r.payment_id, list);
        return m;
      }, new Map());
    }

    const out = rows.map((p) => {
      const mine = refundsBy.get(p.id) || [];
      const back = mine.reduce((sum, r) => sum + (Number(r.amount_refunded) || 0), 0);
      const pending = mine.some((r) => !['completed', 'processed', 'failed', 'rejected'].includes(String(r.status || '').toLowerCase()));
      const method = String(p.payment_method || p.method || '').toLowerCase();
      return {
        id: p.id,
        at: p.created_at,
        amount: Number(p.amount) || 0,
        currency: p.currency || 'INR',
        method: METHOD_LABEL[method] || (method ? method : null),
        status: p.status || null,
        order_id: p.razorpay_order_id || p.order_id || null,
        session_id: p.session_id || null,
        refunded: back,
        refund_pending: pending,
        // "Paid", "Refunded", "Partly refunded", "Refund on its way"
        state: pending ? 'refund_pending'
          : back <= 0 ? 'paid'
            : back >= (Number(p.amount) || 0) ? 'refunded' : 'part_refunded',
      };
    });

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
 * Answers `{ suggest: false }` when there is nothing to nudge about: no past session, or
 * a session already coming up.
 */
const getFollowUp = async (req, res) => {
  try {
    const clientId = await clientIdOf(req);
    if (!clientId) return res.status(404).json(errorResponse('Client profile not found'));

    const today = new Date().toISOString().slice(0, 10);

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
      .select('id, scheduled_date, session_type, psychologist:psychologists!sessions_psychologist_id_fkey(id, first_name, last_name, designation, profile_picture_url)')
      .eq('client_id', clientId)
      .eq('status', 'completed')
      .order('scheduled_date', { ascending: false })
      .limit(1)
      .maybeSingle();
    if (!last?.psychologist?.id) return res.json(successResponse({ suggest: false, reason: 'no_history' }, 'Nothing to suggest'));

    // The next few free starts with that therapist, from the same calculation the
    // booking page uses — so a slot offered here is a slot that can be booked.
    let slots = [];
    try {
      const { getBookableSlots } = require('../utils/sessionSlots');
      const until = new Date(Date.now() + 13 * 864e5).toISOString().slice(0, 10);
      const days = await getBookableSlots(last.psychologist.id, today, until, 'individual', {});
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
      },
      last_session: { id: last.id, date: last.scheduled_date, type: last.session_type || null },
      slots,
    }, 'Follow-up suggestion'));
  } catch (e) {
    console.error('❌ clients/follow-up:', e.message);
    return res.status(500).json(errorResponse('Could not work out a follow-up just now.'));
  }
};

module.exports = { sessionCalendar, sessionCalendarLink, getPayments, getCoupons, getFollowUp };
