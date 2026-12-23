/**
 * Admin Home numbers (admin redesign S3.3): KPIs against the previous period, the
 * lead → booked → completed → booked-again funnel, and therapist utilisation.
 *
 *   GET /api/admin/metrics?from=YYYY-MM-DD&to=YYYY-MM-DD      admin and superadmin only
 *
 * Dates are IST calendar days, both ends included. Without them: the last 30 days to today.
 * At most 366 days; a longer or reversed range is a 400. The previous period is the same
 * number of days ending the day before `from`.
 *
 * → { success: true, data: {
 *       period:   { from, to, days },
 *       previous: { from, to, days },
 *       kpis: { current: Kpis, previous: Kpis },
 *       funnel: { leads, booked, completed, bookedAgain },      the current period
 *       utilisation: [{ therapistId, name, bookedHours, openHours, rate }],
 *   } }
 *   Kpis = { bookings, completed, noShows, cancelled, revenue, newClients, newLeads }
 *
 * What each number counts:
 *   bookings     sessions booked in the period (booking_created_at, else created_at)
 *   completed / noShows / cancelled   sessions scheduled in the period with that status
 *   revenue      sum of payments created in the period whose status is paid
 *                (paid / success / completed / cash, as the finance dashboards count them)
 *   newClients   clients rows created in the period;  newLeads  leads created in the period
 *   funnel.leads        = newLeads
 *   funnel.booked       distinct clients who booked in the period
 *   funnel.completed    distinct clients with a completed session scheduled in the period
 *   funnel.bookedAgain  of those, clients who booked another session within 30 days after a
 *                       completed one (still open for completions in the last 30 days)
 *   utilisation  per therapist: openHours = the working time in availability.time_slots for
 *                the period (utils/sessionSlots.workingWindows); bookedHours = every session
 *                scheduled in the period that is not cancelled, each counted at its length
 *                plus the 10-minute break (as the slot engine cuts them), so a fully booked
 *                day reads 1.0. rate = bookedHours / openHours, null without open hours.
 *
 * Counts are head-only COUNT queries; rows are read with fetchAll (past the 1,000-row cap).
 */
const { supabaseAdmin } = require('../config/supabase');
const { fetchAll } = require('../utils/fetchAll');
const { todayIst } = require('../utils/istDate');
const { workingWindows, BREAK_MINUTES } = require('../utils/sessionSlots');
const { bookedMinutes } = require('../utils/sessionMeetDuration');
const { getSessionBookingCreatedAtIso } = require('../utils/sessionBookingCreatedAt');

const ok = (res, data) => res.status(200).json({ success: true, data });
// One error envelope for every failure (story 13.3, AD-10): { success: false, message, code }.
const { fail } = require('../utils/envelope');

/** Payment statuses that mean the money arrived (as financeController counts them). */
const PAID = ['paid', 'success', 'completed', 'cash'];
const DAY_MS = 24 * 3600 * 1000;
const MAX_DAYS = 366;
const DEFAULT_DAYS = 30;
const REBOOK_DAYS = 30;
const NO_SHOW = ['no_show', 'noshow'];
const CANCELLED = ['cancelled', 'canceled'];
const ID_CHUNK = 150; // long .in() lists break the URL

/* ------------------------------------------------------------------ dates */

const YMD = /^\d{4}-\d{2}-\d{2}$/;
const validYmd = (s) => YMD.test(s) && new Date(`${s}T00:00:00Z`).toISOString().slice(0, 10) === s;
const addDays = (ymd, n) => new Date(Date.parse(`${ymd}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
const daysBetween = (from, to) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS) + 1;
/** The first instant of an IST day, as ISO. */
const istStart = (ymd) => new Date(Date.parse(`${ymd}T00:00:00+05:30`)).toISOString();

/** { period, previous } or { error } from ?from&to. */
function periodsOf(query, today = todayIst()) {
  let { from, to } = query || {};
  from = from ? String(from) : null;
  to = to ? String(to) : null;
  if (!to) to = from ? addDays(from, DEFAULT_DAYS - 1) : today;
  if (!from) from = addDays(to, -(DEFAULT_DAYS - 1));
  if (!validYmd(from) || !validYmd(to)) return { error: 'from and to must be dates as YYYY-MM-DD.' };
  if (from > to) return { error: 'from must be on or before to.' };
  const days = daysBetween(from, to);
  if (days > MAX_DAYS) return { error: `The period can be at most ${MAX_DAYS} days.` };
  const prevTo = addDays(from, -1);
  return {
    period: { from, to, days },
    previous: { from: addDays(prevTo, -(days - 1)), to: prevTo, days },
  };
}

/** An IST-day range as the instants [startIso, endIso). */
const instants = ({ from, to }) => ({ start: istStart(from), end: istStart(addDays(to, 1)) });

/* ---------------------------------------------------------------- queries */

const head = (table) => supabaseAdmin.from(table).select('id', { count: 'exact', head: true });

async function countOf(promise) {
  const { count, error } = await promise;
  if (error) throw error;
  return count || 0;
}

/** Sessions booked in [start, end): booking_created_at, else created_at. */
const bookedInFilter = ({ start, end }) => `and(booking_created_at.gte."${start}",booking_created_at.lt."${end}"),and(booking_created_at.is.null,created_at.gte."${start}",created_at.lt."${end}")`;

async function kpisFor(range) {
  const { start, end } = instants(range);
  const scheduled = (statuses) => head('sessions').in('status', statuses).gte('scheduled_date', range.from).lte('scheduled_date', range.to);
  const [bookings, completed, noShows, cancelled, payments, newClients, newLeads] = await Promise.all([
    countOf(head('sessions').or(bookedInFilter({ start, end }))),
    countOf(scheduled(['completed'])),
    countOf(scheduled(NO_SHOW)),
    countOf(scheduled(CANCELLED)),
    fetchAll(() => supabaseAdmin.from('payments').select('id, amount').in('status', PAID).gte('created_at', start).lt('created_at', end).order('id')),
    countOf(head('clients').gte('created_at', start).lt('created_at', end)),
    countOf(head('leads').gte('created_at', start).lt('created_at', end)),
  ]);
  const revenue = Math.round(payments.reduce((sum, p) => sum + Number(p.amount || 0), 0) * 100) / 100;
  return { bookings, completed, noShows, cancelled, revenue, newClients, newLeads };
}

const startOf = (s) => Date.parse(`${s.scheduled_date}T${String(s.scheduled_time || '00:00:00').slice(0, 8)}+05:30`);

async function funnelFor(range, newLeads) {
  const { start, end } = instants(range);
  const [bookedRows, completedRows] = await Promise.all([
    fetchAll(() => supabaseAdmin.from('sessions').select('id, client_id').or(bookedInFilter({ start, end })).not('client_id', 'is', null).order('id')),
    fetchAll(() => supabaseAdmin.from('sessions').select('id, client_id, scheduled_date, scheduled_time')
      .eq('status', 'completed').gte('scheduled_date', range.from).lte('scheduled_date', range.to).not('client_id', 'is', null).order('id')),
  ]);
  const booked = new Set(bookedRows.map((s) => s.client_id));
  const completedBy = new Map();
  completedRows.forEach((s) => { (completedBy.get(s.client_id) || completedBy.set(s.client_id, []).get(s.client_id)).push(s); });

  // Their bookings from the period's start to 30 days after its end.
  const ids = [...completedBy.keys()];
  const laterEnd = new Date(Date.parse(end) + REBOOK_DAYS * DAY_MS).toISOString();
  const later = [];
  for (let i = 0; i < ids.length; i += ID_CHUNK) {
    const chunk = ids.slice(i, i + ID_CHUNK);
    later.push(...await fetchAll(() => supabaseAdmin.from('sessions').select('id, client_id, booking_created_at, created_at')
      .in('client_id', chunk).or(bookedInFilter({ start, end: laterEnd })).order('id')));
  }
  const bookingsBy = new Map();
  later.forEach((s) => {
    const at = Date.parse(getSessionBookingCreatedAtIso(s) || '');
    if (Number.isFinite(at)) (bookingsBy.get(s.client_id) || bookingsBy.set(s.client_id, []).get(s.client_id)).push({ id: s.id, at });
  });
  let bookedAgain = 0;
  completedBy.forEach((done, clientId) => {
    const theirs = bookingsBy.get(clientId) || [];
    const again = done.some((c) => {
      const t = startOf(c);
      return Number.isFinite(t) && theirs.some((b) => b.id !== c.id && b.at > t && b.at <= t + REBOOK_DAYS * DAY_MS);
    });
    if (again) bookedAgain += 1;
  });

  return { leads: newLeads, booked: booked.size, completed: completedBy.size, bookedAgain };
}

const hours = (minutes) => Math.round((minutes / 60) * 100) / 100;

async function utilisationFor(range) {
  const [avail, sessions] = await Promise.all([
    fetchAll(() => supabaseAdmin.from('availability').select('id, psychologist_id, date, time_slots, is_available')
      .gte('date', range.from).lte('date', range.to).order('id')),
    fetchAll(() => supabaseAdmin.from('sessions').select('id, psychologist_id, session_type, status, duration_minutes, package:packages(package_type)')
      .gte('scheduled_date', range.from).lte('scheduled_date', range.to)
      .not('psychologist_id', 'is', null).not('status', 'in', `(${CANCELLED.join(',')})`).order('id')),
  ]);
  const per = new Map();
  const row = (id) => per.get(id) || per.set(id, { open: 0, booked: 0 }).get(id);
  avail.forEach((a) => {
    if (!a.psychologist_id || a.is_available === false) return;
    const minutes = workingWindows(Array.isArray(a.time_slots) ? a.time_slots : []).reduce((m, w) => m + (w.end - w.start), 0);
    row(a.psychologist_id).open += minutes;
  });
  sessions.forEach((s) => {
    row(s.psychologist_id).booked += bookedMinutes({ packageType: s.package?.package_type, sessionType: s.session_type, durationMinutes: s.duration_minutes }) + BREAK_MINUTES;
  });

  const ids = [...per.keys()];
  const names = new Map();
  for (let i = 0; i < ids.length; i += ID_CHUNK) {
    const { data, error } = await supabaseAdmin.from('psychologists').select('id, first_name, last_name').in('id', ids.slice(i, i + ID_CHUNK));
    if (error) throw error;
    (data || []).forEach((p) => names.set(p.id, `${p.first_name || ''} ${p.last_name || ''}`.trim() || null));
  }

  return ids.map((id) => {
    const { open, booked } = per.get(id);
    return {
      therapistId: id,
      name: names.get(id) || null,
      bookedHours: hours(booked),
      openHours: hours(open),
      rate: open > 0 ? Math.round((booked / open) * 1000) / 1000 : null,
    };
  }).sort((a, b) => (b.rate ?? -1) - (a.rate ?? -1) || b.bookedHours - a.bookedHours);
}

/* ---------------------------------------------------------------- handler */

async function getMetrics(req, res) {
  const p = periodsOf(req.query);
  if (p.error) return fail(res, 400, p.error);
  try {
    const [current, previous, utilisation] = await Promise.all([
      kpisFor(p.period), kpisFor(p.previous), utilisationFor(p.period),
    ]);
    const funnel = await funnelFor(p.period, current.newLeads);
    return ok(res, { period: p.period, previous: p.previous, kpis: { current, previous }, funnel, utilisation });
  } catch (e) {
    console.error('admin metrics:', e?.code || e?.message || e);
    return fail(res, 500, 'Could not load the numbers.');
  }
}

module.exports = { getMetrics, periodsOf, MAX_DAYS };
