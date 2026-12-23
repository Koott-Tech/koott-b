/**
 * Where a booking came from, for the staff's list and drawer (story 5.3, criterion 11):
 *   'website'   the client booked it
 *   'staff'     staff booked it (New booking, Book next)
 *   'record'    staff added a record of it (Add record: no calendar event, no messages)
 *   null        it cannot be known
 *
 * New rows carry it in sessions.booked_by (migration 0071). Older ones are read from what they and
 * their payment say: `source` alone does not know, most bookings hold none.
 */
const { supabaseAdmin } = require('../config/supabase');
const { fetchAllByIds } = require('./fetchAll');

const KNOWN = ['website', 'staff', 'record'];
const parse = (v) => { if (!v || typeof v === 'object') return v || {}; try { return JSON.parse(v) || {}; } catch { return {}; } };

/** From the row and the payment it holds. A payment that belongs to another session (the first one of
 *  a package) only says that staff made it. */
function bookedByOf(session, payment = null) {
  if (KNOWN.includes(session?.booked_by)) return session.booked_by;
  if (session?.source === 'admin_manual') return 'record';
  if (session?.source === 'website') return 'website'; // only the client's own calls write it
  if (!payment) return null;
  const own = !payment.session_id || payment.session_id === session.id;
  const notes = parse(payment.razorpay_params).notes || {};
  if (notes.record_only) return own ? 'record' : null;
  if (notes.admin_created) return 'staff';
  return own && payment.razorpay_order_id ? 'website' : null;
}

/** Puts `booked_by` on session rows of a staff answer. Never throws: unknown stays null. */
async function attachBookedBy(sessions) {
  const list = (Array.isArray(sessions) ? sessions : [sessions]).filter((s) => s && s.id && s.type !== 'assessment');
  if (!list.length) return;
  const stored = new Map();
  const payments = new Map();
  try {
    // The list's own select has no booked_by. A database before 0071 has no such column.
    const missing = list.filter((s) => s.booked_by === undefined).map((s) => s.id);
    (await fetchAllByIds(missing, (part) => supabaseAdmin.from('sessions').select('id, booked_by, source, payment_id').in('id', part).order('id')))
      .forEach((r) => stored.set(r.id, r));
  } catch (error) {
    console.warn('[bookedBy] stored origin not read:', error?.message || error);
  }
  const full = (s) => ({ ...s, ...(stored.get(s.id) || {}) });
  try {
    const ids = list.map(full).filter((s) => !KNOWN.includes(s.booked_by) && !['admin_manual', 'website'].includes(s.source) && s.payment_id).map((s) => s.payment_id);
    (await fetchAllByIds(ids, (part) => supabaseAdmin.from('payments').select('id, session_id, razorpay_order_id, razorpay_params').in('id', part).order('id')))
      .forEach((p) => payments.set(p.id, p));
  } catch (error) {
    console.warn('[bookedBy] payments not read:', error?.message || error);
  }
  list.forEach((s) => { s.booked_by = bookedByOf(full(s), payments.get(full(s).payment_id)); });
}

module.exports = { bookedByOf, attachBookedBy };
