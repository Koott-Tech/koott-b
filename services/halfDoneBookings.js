/**
 * Bookings ahead that stayed half done, and paid orders that led to nothing (story 7.3, criterion 7).
 * scripts/repair-bookings.js lists and repairs them; the job missing-links-crawler makes one task for
 * Operations for each new one.
 *
 *   findHalfDone({ madeSince })   { bookings, working, from }: reads only. Each booking { id, session, payment, wants }
 *   findAssessments()             booked assessments ahead without a Google Meet link: only for the command's list
 *   findPaidOnly()                payments that succeeded and have no session: ids
 *   repair(booking)               { done, notDone }: in words. Nobody is told: no email, no WhatsApp, no
 *                                 invitation from Google. Safe to run again
 *   tellOperations()              the job's part
 *
 * What a booking can want (WANTS). `repair` does purchase, payment and link; the rest a person decides:
 *
 *   purchase   the package it was paid with is not recorded, so its other sessions cannot be booked
 *   payment    its payment does not name it
 *   link       no Google Meet link and calendar entry
 *   entry      a link without a calendar entry. People may hold that link: it is never exchanged for another
 *   unpaid     its payment is not written down as paid: booking-recovery asks Razorpay
 *   told       nothing shows that a message went out. Old bookings do not show it, so a person sends it again
 *   work       its work is open for over an hour. booking-sweeper goes on with it, so it is not repaired here
 *
 * Left alone: sessions that have begun or are cancelled, added records, what the old system made (0081),
 * and what koott-b may still be working on.
 */
const { supabaseAdmin } = require('../config/supabase');
const logger = require('../utils/logger');
const { sessionsSold } = require('../utils/orderedPlan');
const { fetchAll, fetchAllByIds } = require('../utils/fetchAll');
const { todayIst } = require('../utils/istDate');
const { startsInPast } = require('../utils/pastStart');
const { ACTIVE_SESSION_STATUSES } = require('../utils/sessionSlots');
const { handover, isOld } = require('../utils/oldSystem');
const { openWork } = require('./sessionWork');

const SETTLED_MS = 10 * 60 * 1000; // a younger booking is still with the program that makes it
const STUCK_MS = 60 * 60 * 1000; // so long the emails and the link may well be waiting for Google
const NEW_MS = 3 * 24 * 60 * 60 * 1000; // the job runs once a day, and a night may be missed
const REPAIRS = ['purchase', 'payment', 'link'];

const WANTS = {
  purchase: 'the package it was paid with is not recorded',
  payment: 'its payment does not name it',
  link: 'no Google Meet link and calendar entry',
  entry: 'it has a Meet link, but no calendar entry. People may have that link, so a person decides',
  unpaid: 'its payment is not written down as paid. booking-recovery asks Razorpay',
  told: 'nothing shows that client and therapist were told',
  work: 'its work is open for over an hour. booking-sweeper goes on with it',
};

/** The link that everybody gets who has none is no link. */
const hasLink = (s) => Boolean(s.google_meet_link) && !s.google_meet_link.includes('meet.google.com/new');
const SESSION = 'id, client_id, psychologist_id, payment_id, status, source, scheduled_date, scheduled_time, package_group_id, google_meet_link, google_calendar_event_id, notified_at, email_sent_at, whatsapp_sent_at, created_at';
const PAYMENT = 'id, status, session_id, package_id, razorpay_order_id, razorpay_params';
const isAhead = (s) => ACTIVE_SESSION_STATUSES.includes(s.status) && Boolean(s.scheduled_time) && !startsInPast(s);

/** Paid online for a package of more than one session. Staff write a purchase together with its sessions. */
const isPackage = (payment, sizes) => Boolean(payment?.razorpay_order_id) && payment.status === 'success' && sessionsSold(payment, sizes.get(payment.package_id)) > 1;

/** What this booking wants, of what can be read from its own rows. */
function wantsOf(session, payment, sizes) {
  const wants = [];
  // Its group is the purchase, and is written last. One whose purchase is gone since was changed by staff.
  if (isPackage(payment, sizes) && !session.package_group_id) wants.push('purchase');
  if (payment?.status === 'success' && !payment.session_id) wants.push('payment');
  if (payment?.razorpay_order_id && !['success', 'refunded'].includes(payment.status)) wants.push('unpaid');
  if (!hasLink(session)) wants.push('link');
  else if (!session.google_calendar_event_id) wants.push('entry');
  return wants;
}

const readPayments = (sessions) => fetchAllByIds(sessions.map((s) => s.payment_id), (part) => supabaseAdmin.from('payments').select(PAYMENT).in('id', part).order('id'));
async function sizesOf(payments) {
  const ids = payments.map((p) => p.package_id).filter((id) => id && !['null', 'undefined', 'individual'].includes(id));
  const packages = await fetchAllByIds(ids, (part) => supabaseAdmin.from('packages').select('id, session_count').in('id', part).order('id'));
  return new Map(packages.map((p) => [p.id, Number(p.session_count)]));
}

/** Throws when anything could not be read: half a list would look like a whole one. */
async function findHalfDone({ madeSince = null, now = Date.now() } = {}) {
  const from = (await handover())?.opened_at || null;
  // Before the sessions: work that ends in between is then still taken for open, and no finished booking is listed
  const work = new Map();
  (await openWork()).forEach((w) => { if (!(Date.parse(w.created_at) > Date.parse(work.get(w.session_id)))) work.set(w.session_id, w.created_at); });
  const rows = await fetchAll(() => {
    const query = supabaseAdmin.from('sessions').select(SESSION).in('status', ACTIVE_SESSION_STATUSES).gte('scheduled_date', todayIst());
    return (madeSince ? query.gte('created_at', new Date(madeSince).toISOString()) : query).order('id');
  }, { order: [['scheduled_date'], ['scheduled_time']] });
  const sessions = rows.filter((s) => isAhead(s) && s.source !== 'admin_manual' && !isOld(s.created_at, from));
  const payments = await readPayments(sessions);
  const paymentOf = new Map(payments.map((p) => [p.id, p]));
  const sizes = await sizesOf(payments);

  let working = 0;
  let bookings = [];
  for (const session of sessions) {
    const payment = paymentOf.get(session.payment_id) || null;
    const wants = wantsOf(session, payment, sizes);
    const begun = work.get(session.id);
    if (begun ? now - Date.parse(begun) < STUCK_MS : now - Date.parse(session.created_at) < SETTLED_MS) { working += 1; continue; }
    if (begun) wants.unshift('work');
    else if (!session.notified_at && !session.email_sent_at && !session.whatsapp_sent_at) wants.push('told');
    if (wants.length) bookings.push({ id: session.id, session, payment, wants });
  }
  // Sent again by hand, a message has its line in the record even when the session was not marked.
  const sent = new Set((await fetchAllByIds(bookings.filter((b) => b.wants.includes('told')).map((b) => `session:${b.id}`), (part) => supabaseAdmin.from('whatsapp_messages')
    .select('id, subject, state').in('subject', part).in('state', ['accepted', 'not_known', 'sending']).order('id'))).map((m) => m.subject));
  bookings.forEach((b) => { if (sent.has(`session:${b.id}`)) b.wants = b.wants.filter((w) => w !== 'told'); });
  bookings = bookings.filter((b) => b.wants.length);
  return { bookings, working, from };
}

/** A reserved one is not booked: until it is paid it has no link. */
async function findAssessments({ from, now = Date.now() }) {
  const rows = await fetchAll(() => supabaseAdmin.from('assessment_sessions').select('id, status, scheduled_date, scheduled_time, google_meet_link, created_at, updated_at')
    .in('status', ACTIVE_SESSION_STATUSES).gte('scheduled_date', todayIst()).order('id'), { order: [['scheduled_date'], ['scheduled_time']] });
  return rows.filter((a) => isAhead(a) && !hasLink(a) && !isOld(a.created_at, from) && !(now - Date.parse(a.updated_at || a.created_at) < SETTLED_MS));
}

/** Finance has a task for most of them already (jobs/paidWithNothing.js): `told`. */
async function findPaidOnly({ from, now = Date.now() }) {
  const { findPaidWithNothing, assessmentNotBooked } = require('../jobs/paidWithNothing');
  const { isAssessmentPayment } = require('../utils/paidForStaff');
  const found = [];
  for (const p of await findPaidWithNothing(now, { all: true })) {
    if (p.booked || isOld(p.completed_at, from) || now - Date.parse(p.completed_at) < SETTLED_MS) continue;
    if (isAssessmentPayment(p) && !(await assessmentNotBooked(p))) continue;
    found.push({ id: p.id, told: p.told });
  }
  return found;
}

const must = ({ data, error }) => { if (error) throw error; return data; };
const said = (error) => require('../utils/redact').redactText(String(error?.message || error)).slice(0, 200);

async function repair({ id }) {
  const out = { done: [], notDone: [] };
  try {
    // As it is now: somebody may have moved or cancelled it, or begun to work on it, since the list was made.
    const [session] = must(await supabaseAdmin.from('sessions').select(SESSION).eq('id', id));
    if (!session || !isAhead(session)) return { ...out, notDone: ['it was changed meanwhile'] };
    if (must(await supabaseAdmin.from('session_work').select('id').eq('session_id', id).is('finished_at', null)).length) return { ...out, notDone: ['koott-b works on it now'] };
    const [payment] = await readPayments([session]);
    const wants = wantsOf(session, payment, await sizesOf(payment ? [payment] : [])).filter((w) => REPAIRS.includes(w));
    // The purchase before the payment: until the payment names its session, booking-recovery finds the booking too
    if (wants.includes('purchase')) {
      const { recordPurchase } = require('./sessionCreationService');
      const written = await recordPurchase({ clientId: session.client_id, psychologistId: session.psychologist_id, packageId: payment.package_id, sessionId: id });
      if (!written) return { ...out, notDone: ['the package could not be recorded, so nothing else was done'] };
      out.done.push('the package is recorded');
    }
    if (wants.includes('payment')) {
      const written = must(await supabaseAdmin.from('payments').update({ session_id: id }).eq('id', payment.id).eq('status', 'success').is('session_id', null).select('id'));
      if (written.length) out.done.push('the payment names it'); else out.notDone.push('its payment was changed meanwhile');
    }
    if (wants.includes('link')) {
      const made = await require('./sessionMeetRepairService').regenerateSessionMeet(id, { quiet: true });
      if (made.success && made.meetLink) out.done.push('it has its link and calendar entry'); else out.notDone.push(`no link: ${said(made.error || 'Google gave none')}`);
    }
  } catch (error) {
    out.notDone.push(`stopped: ${said(error)}`);
  }
  return out;
}

/**
 * Only bookings of the last days: older ones are for the command, and a first run would otherwise make a
 * task for each. Payments without a session have a task of Finance already.
 */
async function tellOperations({ now = Date.now() } = {}) {
  const { tellHalfDone } = require('./bookingEmailTask');
  const { bookings } = await findHalfDone({ madeSince: now - NEW_MS, now });
  let failed = 0;
  for (const b of bookings) {
    try { await tellHalfDone(b.session, b.wants.map((w) => WANTS[w])); } catch (error) {
      failed += 1;
      logger.warn({ event: 'half-done.not-told', session: b.id, code: error?.code }, 'The task about a booking that is half done could not be written');
    }
  }
  return failed ? { success: false, reason: `${failed} of ${bookings.length} tasks not written` } : { success: true, found: bookings.length };
}

module.exports = { findHalfDone, findAssessments, findPaidOnly, repair, tellOperations, WANTS, REPAIRS };
