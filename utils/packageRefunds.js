/**
 * One cancelled session of a package (story 5.8, criteria 1 to 5).
 *
 *   packageOf(session)       the purchase behind a session of a package, or null for a single
 *                            session: { group, total, payment, share, why }
 *   ruleFor(hoursAhead)      what PACKAGE_SESSION_REFUND says now. Under CLIENT_CHANGE_HOURS ahead
 *                            only staff cancel, and staff decide: `staff`
 *   cancelPackageSession({…})  cancels it, keeps the rule in force on the session and opens the
 *                            request, in one step in the database (0063, cancel_package_session)
 *   shareOf(paid, count, place)  one session's equal part, to the paisa: the parts add up to
 *                            exactly `paid`, and the last places take the paise left over
 *   isPlaceUsed(session, requests)  does this session use one of the package's places?
 *   withPlaces(sessions)     marks each session `uses_place` with one read of their requests
 *
 * The amount is the payment's (after any coupon, with GST), and the count is what was bought
 * (client_packages.total_sessions), never today's price or size of the package. When either
 * cannot be found the request opens with ₹0 and says why.
 */
const env = require('../config/env');
const { supabaseAdmin } = require('../config/supabase');
const { orderedPlan } = require('./orderedPlan');

const PAID = ['success', 'completed', 'captured', 'paid', 'refunded'];
const LIVE = ['booked', 'rescheduled', 'confirmed', 'scheduled', 'upcoming'];
const OFF = ['cancelled', 'canceled', 'no_show', 'noshow'];
const HELD_RULES = ['staff', 'share'];
const WHY = {
  payment: 'Share not worked out: the payment of this package was not found.',
  count: 'Share not worked out: the number of sessions bought was not found.',
};

const ruleFor = (hoursAhead) => (hoursAhead >= env.CLIENT_CHANGE_HOURS ? env.PACKAGE_SESSION_REFUND : 'staff');

function shareOf(paid, count, place) {
  const paise = Math.round((Number(paid) || 0) * 100);
  if (!(paise > 0) || !(count >= 1)) return 0;
  const each = Math.floor(paise / count);
  return (each + (place > count - (paise - each * count) ? 1 : 0)) / 100;
}

const isPlaceUsed = (session, requests = []) => !OFF.includes(session.status)
  || requests.some((r) => r.status !== 'rejected')
  || (HELD_RULES.includes(session.package_cancel_rule) && requests.length === 0);

/** What withPlaces needs of a session. */
const PLACE_COLUMNS = 'id, status, package_cancel_rule';

const need = ({ data, error }) => { if (error) throw error; return data; };

async function withPlaces(sessions) {
  const off = (sessions || []).filter((s) => OFF.includes(s.status)).map((s) => s.id);
  const by = new Map();
  for (let i = 0; i < off.length; i += 100) {
    const rows = need(await supabaseAdmin.from('refund_requests').select('session_id, status').in('session_id', off.slice(i, i + 100)));
    (rows || []).forEach((r) => by.set(r.session_id, [...(by.get(r.session_id) || []), r]));
  }
  return (sessions || []).map((s) => ({ ...s, uses_place: isPlaceUsed(s, by.get(s.id) || []) }));
}

/** This session's place, 1 to total: its own number, or the lowest one nobody else has. */
function placeOf(sessionId, sessions, total) {
  const order = sessions.filter((s) => s.uses_place || s.id === sessionId)
    .sort((a, b) => String(a.created_at || '').localeCompare(String(b.created_at || '')) || String(a.id).localeCompare(String(b.id)));
  const taken = new Map();
  const later = [];
  order.forEach((s) => {
    const n = Number(s.package_session_number);
    if (Number.isInteger(n) && n >= 1 && n <= total && !taken.has(n)) taken.set(n, s.id); else later.push(s);
  });
  later.forEach((s) => {
    for (let n = 1; n <= total; n += 1) if (!taken.has(n)) { taken.set(n, s.id); return; }
  });
  return [...taken].find(([, id]) => id === sessionId)?.[0] || total;
}

const one = async (table, column, value) => (value
  ? (need(await supabaseAdmin.from(table).select('*').eq(column, value).order('created_at', { ascending: true }).limit(1)) || [])[0] || null
  : null);

async function packageOf(session) {
  const purchase = await one('client_packages', 'id', session.package_group_id) || await one('client_packages', 'first_session_id', session.id);
  if (purchase?.plan_id) return null; // a plan session goes back to its plan
  let total = Number(purchase?.total_sessions ?? purchase?.session_count ?? session.session_count) || 0;
  if (total <= 1 && !session.package_group_id) {
    const pkg = purchase ? null : await one('packages', 'id', session.package_id);
    const sold = purchase ? null : orderedPlan(await one('payments', 'id', session.payment_id))?.session_count;
    if (!((sold ?? Number(pkg?.session_count)) > 1)) return null; // one session, paid for on its own
    total = sold || 0; // 0: a package today, but what was bought is not known
  }

  const group = purchase?.id || session.package_group_id || null;
  const sessions = group
    ? await withPlaces(need(await supabaseAdmin.from('sessions').select('*').eq('package_group_id', group)) || [])
    : [];
  if (!sessions.some((s) => s.id === session.id)) sessions.push({ ...session, uses_place: true });

  // The payment is on the session itself or on the first one of the purchase.
  const first = sessions.find((s) => s.id === purchase?.first_session_id)
    || await one('sessions', 'id', purchase?.first_session_id);
  const { isNoShowFee } = require('./refunds');
  const paidRow = (p) => (p && !isNoShowFee(p) && PAID.includes(p.status) && Number(p.amount) > 0
    && (!p.client_id || !session.client_id || p.client_id === session.client_id) ? p : null);
  let payment = null;
  for (const s of [session, first, ...sessions]) {
    if (!payment && s?.payment_id) payment = paidRow(await one('payments', 'id', s.payment_id));
  }
  if (!payment) payment = paidRow(await one('payments', 'id', purchase?.payment_id));
  if (!payment) {
    const rows = need(await supabaseAdmin.from('payments').select('*').eq('session_id', first?.id || session.id).order('created_at', { ascending: true }).limit(20));
    payment = (rows || []).map(paidRow).find(Boolean) || null;
  }

  const share = payment && total > 1 ? shareOf(payment.amount, total, placeOf(session.id, sessions, total)) : 0;
  return { group, total: total > 1 ? total : null, payment, share, why: !payment ? WHY.payment : total > 1 ? null : WHY.count };
}

/**
 * @param {object} p.session   the whole sessions row
 * @param {object} p.pkg       packageOf(session)
 * @param {string} p.status    the status it gets
 * @param {string} p.rule      ruleFor(hoursAhead)
 * @param {boolean} [p.onlyLive]  refuse when it is no longer booked
 * @returns {Promise<{ ok: boolean, reason?: string, status?: string, rule?: string, request?: object|null }>}
 *          throws when the database cannot do it: nothing is cancelled then
 */
async function cancelPackageSession({ session, pkg, status, rule, onlyLive = false, source = 'staff', requestedBy = null, reason = null }) {
  const { payment } = pkg;
  if (!onlyLive) await require('./bookingGuard').keepNotesPrivate(session.id); // staff cancel a completed one too
  const gone = payment?.status === 'refunded'; // all of it went back already: no request, and the place stays used
  const { data, error } = await supabaseAdmin.rpc('cancel_package_session', {
    p_session_id: session.id,
    p_group: pkg.group,
    p_total: pkg.total,
    p_status: status,
    p_rule: rule,
    p_live: onlyLive ? LIVE : null,
    p_request: gone ? null : {
      payment_id: payment?.id || null,
      client_id: session.client_id || payment?.client_id || null,
      psychologist_id: session.psychologist_id || null,
      razorpay_payment_id: payment?.razorpay_payment_id || null,
      currency: payment?.currency || 'INR',
      amount_paid: payment ? Number(payment.amount) : 0,
      amount_suggested: pkg.share,
      source,
      reason: [reason && String(reason).slice(0, 400), pkg.why].filter(Boolean).join(' · ') || null,
      requested_by_type: requestedBy?.type || (source === 'system' ? 'system' : null),
      requested_by_id: requestedBy?.id || null,
    },
  });
  if (error) throw error;
  if (data?.ok) await require('./bookingGuard').freed(session, { ...session, status });
  if (!data) throw new Error('cancel_package_session gave no answer (migration 0063)');
  return data;
}

/** The lowest place no session of the purchase uses: the number of its next session. */
function freeNumber(sessions, total) {
  const used = sessions.filter((s) => s.uses_place);
  const taken = new Set(used.map((s) => Number(s.package_session_number)).filter((n) => n > 0));
  // Older rows without a number stand on the lowest free places.
  let unnumbered = used.length - used.filter((s) => Number(s.package_session_number) > 0).length;
  for (let n = 1; n <= total; n += 1) {
    if (taken.has(n)) continue;
    if (unnumbered === 0) return n;
    unnumbered -= 1;
  }
  return used.length + 1;
}

/** { session id: number } for the sessions that use a place and have no number: the lowest free ones, the first by date first. */
function missingNumbers(sessions) {
  const used = sessions.filter((s) => s.uses_place);
  const taken = new Set(used.map((s) => Number(s.package_session_number)).filter((n) => n > 0));
  const at = (s) => `${s.scheduled_date || '9999'} ${s.scheduled_time || ''} ${s.id}`;
  const numbers = {};
  let n = 1;
  used.filter((s) => !(Number(s.package_session_number) > 0)).sort((a, b) => at(a).localeCompare(at(b))).forEach((s) => {
    while (taken.has(n)) n += 1;
    taken.add(n);
    numbers[s.id] = n;
  });
  return numbers;
}

module.exports = { packageOf, ruleFor, cancelPackageSession, shareOf, isPlaceUsed, withPlaces, freeNumber, missingNumbers, PLACE_COLUMNS, OFF };
