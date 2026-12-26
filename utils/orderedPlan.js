/**
 * What a client gets for a therapist's plan is what stood there when their order was made (story 5.8): the number
 * of sessions, the type and the validity, as the price does. Staff may change the plan while the client pays, or
 * later. The order keeps it in payments.razorpay_params.ordered_plan; Razorpay is not told.
 *
 *   noteOf(plan)                   what an order keeps of a row of `packages`
 *   orderedPlan(payment)           that note, or null: an order for no plan, or one from before this
 *   asOrdered(plan, payment)       the row of `packages` as it was ordered. Without a note the row as it is now; without
 *                                  a row (somebody deleted it in the database) the note, with id null
 *   orderedOf(sessions)            Promise of a Map: session id → orderedPlan of the payment it was booked with. Throws
 *   soldPlans(sessions, plans)     Promise of a Map: session id → its plan as it was sold, to be shown. `plans`: rows of
 *                                  `packages`. A session in a purchase says its size itself; the payment is read only
 *                                  for one that stands alone while the plan now has more. Never throws: then as it is now
 *   sessionsSold(payment, now)     the number alone; `now`: the plan's, for an order without a note
 */
const { supabaseAdmin } = require('../config/supabase');

const count = (v) => (Number.isInteger(Number(v)) && Number(v) > 0 ? Number(v) : null);

const noteOf = (plan) => ({
  id: plan.id, name: plan.name ?? null, package_type: plan.package_type ?? null, session_count: count(plan.session_count) || 1, validity_days: plan.validity_days ?? null,
});

function orderedPlan(payment) {
  const note = payment?.razorpay_params?.ordered_plan;
  return note && count(note.session_count) ? { ...note, session_count: count(note.session_count) } : null;
}

function asOrdered(plan, payment) {
  const note = orderedPlan(payment);
  if (!note) return plan || null;
  const { id, ...then } = note;
  return plan ? { ...plan, ...then } : { ...then, id: null };
}

const sessionsSold = (payment, now) => orderedPlan(payment)?.session_count ?? now;

async function orderedOf(sessions) {
  const { fetchAllByIds } = require('./fetchAll');
  const ids = [...new Set(sessions.map((s) => s.payment_id).filter(Boolean))];
  const payments = new Map((ids.length ? await fetchAllByIds(ids, (part) => supabaseAdmin.from('payments').select('id, razorpay_params').in('id', part).order('id')) : []).map((p) => [p.id, p]));
  return new Map(sessions.map((s) => [s.id, orderedPlan(payments.get(s.payment_id))]).filter(([, note]) => note));
}

/** `package_5` of a purchase of 3 is `package_3`, a couple's too. */
const typeOfSize = (type, n) => {
  const [, start] = /^([a-z_0-9]{0,40}package_)\d{1,3}$/.exec(type || '') || [];
  if (start) return `${start}${n}`;
  return type === 'individual' && n > 1 ? `package_${n}` : type;
};

function asSold(plan, session, note) {
  const n = note?.session_count ?? (session.package_group_id && Number(session.session_count) > 1 ? Number(session.session_count) : null);
  if (!n || n === Number(plan.session_count)) return plan;
  return {
    ...plan, session_count: n, package_type: note?.package_type || typeOfSize(plan.package_type, n),
    ...('name' in plan ? { name: note?.name || `Package (${n} sessions)` } : {}),
  };
}

async function soldPlans(sessions, plans) {
  const byId = plans instanceof Map ? plans : new Map(plans.map((p) => [p.id, p]));
  const own = (sessions || []).filter((s) => byId.has(s.package_id));
  let notes = new Map();
  try {
    notes = await orderedOf(own.filter((s) => !s.package_group_id && Number(byId.get(s.package_id).session_count) > 1));
  } catch (e) {
    console.warn('⚠️ What was ordered could not be read, plans are shown as they are now:', e?.code || e?.message);
  }
  return new Map(own.map((s) => [s.id, asSold(byId.get(s.package_id), s, notes.get(s.id))]));
}

module.exports = { noteOf, orderedPlan, asOrdered, sessionsSold, orderedOf, soldPlans, typeOfSize };
