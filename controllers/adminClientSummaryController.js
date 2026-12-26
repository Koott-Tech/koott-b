/**
 * The admin client drawer (admin redesign S3.2): everything the drawer shows, in one request.
 *
 *   GET /api/admin/clients/:id/summary     :id = the clients.id or the users.id
 *
 * → { success: true, data: {
 *       client:         { id, userId, name, phone, email, createdAt },
 *       stats:          { sessions, completed, paid, paidAmount, noShows, cancelled },
 *       nextSession:    Session | null,
 *       packages:       [{ id, name, used, total, therapistName, status, purchasedAt }],
 *       recentSessions: [Session]  (newest first, max 10),
 *       payments:       [{ id, amount, status, createdAt, sessionType }]  (newest first, max 10),
 *       notes:          [{ leadId, text, at }]  Operations' notes on the client's leads,
 *       leadSource:     where they came from — the CameFromBox object (leadsController.clientAttribution),
 *       timeline:       [{ at, kind, text, detail?, id? }]  newest first (the Client timeline's events),
 *   } }
 *   Session = { id, scheduledAt, status, therapistName, sessionType }
 *
 * The client, sessions, payments, leads, timeline and lead source come from the same loader
 * as the Client timeline page (leadsController.clientTimelineData), so the two never differ;
 * only the packages are an extra query. Stats count the client's newest 200 sessions and
 * payments (the timeline's bounds). No clinical notes.
 *
 * Admins and Operations (the same gate as GET /api/admin/users/:userId, utils/staffRoles.js);
 * a successful read is logged as a 'viewed' 'client' access. Nothing here logs personal data.
 */
const { supabaseAdmin } = require('../config/supabase');
const { UUID_RE } = require('../utils/staffRoles');
const { ACTIVE_SESSION_STATUSES } = require('../utils/sessionSlots');
const { deriveSessionCount, packagesWithoutPlan, maybeSplit } = require('../services/packageService');
const { withPlaces } = require('../utils/packageRefunds');
const { logAccess } = require('../utils/accessLog');
const { findClientByAnyId, clientTimelineData } = require('./leadsController');

const ok = (res, data) => res.status(200).json({ success: true, data });
// One error envelope for every failure (story 13.3, AD-10): { success: false, message, code }.
const { fail } = require('../utils/envelope');

/** Payment statuses that mean the money arrived (as financeController counts them). */
const PAID = ['paid', 'success', 'completed', 'cash'];
const NO_SHOW = ['no_show', 'noshow'];
const CANCELLED = ['cancelled', 'canceled'];
const RECENT = 10;

/** "2026-12-07T10:30:00+05:30" — sessions are stored as IST date + time. */
const scheduledAtOf = (s) => (s.scheduled_date ? `${s.scheduled_date}T${String(s.scheduled_time || '00:00:00').slice(0, 8)}+05:30` : null);
const fullName = (p) => {
  const x = Array.isArray(p) ? p[0] : p;
  return x ? `${x.first_name || ''} ${x.last_name || ''}`.trim() || null : null;
};
const sessionOut = (s) => ({
  id: s.id, scheduledAt: scheduledAtOf(s), status: s.status, therapistName: fullName(s.psychologist), sessionType: s.session_type || null,
});
/** The plan's own name, unless it has another number of sessions today than this client bought. */
const packageName = (cp) => {
  const now = Number(cp.package?.session_count);
  const changed = now > 0 && Boolean(cp.package_type) && deriveSessionCount(cp, 0) !== now;
  return (!changed && cp.package?.name) || String((!changed && cp.package?.package_type) || cp.package_type || 'Package').replace(/_/g, ' ');
};

/**
 * The client's package purchases with how many sessions each has used. One that staff sold without a
 * plan has `sessionId`: a session of it, which Book next takes in place of a plan (session_id), and
 * `maybeSplit` when it may be a piece of another line (Book next asks first).
 */
async function packagesOf(clientId, all) {
  const { data, error } = await supabaseAdmin.from('client_packages')
    .select('id, package_id, plan_id, package_type, session_count, total_sessions, status, purchased_at, created_at, package:packages(name, package_type, session_count, psychologist:psychologists(first_name, last_name)), psychologist:psychologists(first_name, last_name)')
    .eq('client_id', clientId)
    .order('purchased_at', { ascending: false })
    .limit(50);
  if (error) throw error;
  const rows = data || [];
  const loose = packagesWithoutPlan(all.map((s) => ({ ...s, client_id: clientId })).sort((a, b) => String(a.created_at || '').localeCompare(String(b.created_at || ''))));
  const sessions = rows.length || loose.length ? await withPlaces(all) : [];
  const split = await maybeSplit(loose);
  const used = (list) => list.filter((s) => s.uses_place).length;
  const last = (list) => list[list.length - 1];
  const alone = loose.filter((p) => !rows.some((cp) => cp.id === p.id)).map((p) => {
    const taken = used(sessions.filter((s) => p.sessions.some((x) => x.id === s.id)));
    return {
      id: p.id,
      name: `Package (${p.session_count} sessions)`,
      used: taken,
      total: p.session_count,
      therapistName: fullName(last(p.sessions).psychologist),
      status: taken >= p.session_count ? 'completed' : 'active',
      purchasedAt: p.sessions[0].booking_created_at || p.sessions[0].created_at || null,
      sessionId: last(p.sessions).id,
      maybeSplit: split.has(p.id),
    };
  });
  return [...rows.map((cp) => {
    // A purchase's sessions carry its id as package_group_id (services/packageService.js).
    // Older sessions without a group fall back to the catalog plan, when it is the only purchase of it.
    let mine = sessions.filter((s) => s.package_group_id === cp.id);
    if (!mine.length && cp.package_id && rows.filter((r) => r.package_id === cp.package_id).length === 1) {
      mine = sessions.filter((s) => !s.package_group_id && s.package_id === cp.package_id);
    }
    return {
      id: cp.id,
      name: packageName(cp),
      used: used(mine),
      total: deriveSessionCount(cp, 0) || null,
      therapistName: fullName(cp.psychologist) || fullName(cp.package?.psychologist), // old purchases name only the package
      status: cp.status || null,
      purchasedAt: cp.purchased_at || cp.created_at || null,
      ...(!cp.package_id && !cp.plan_id && mine.length ? { sessionId: (last(loose.find((p) => p.id === cp.id)?.sessions || mine)).id } : {}),
    };
  }), ...alone].sort((a, b) => String(b.purchasedAt || '').localeCompare(String(a.purchasedAt || '')));
}

async function clientSummary(req, res) {
  try {
    const id = String(req.params.id || '');
    if (!UUID_RE.test(id)) return fail(res, 404, 'Client not found.');
    const client = await findClientByAnyId(id);
    if (!client) return fail(res, 404, 'Client not found.');

    const t = await clientTimelineData(client);
    const packages = await packagesOf(client.id, t.sessions);

    const now = Date.now();
    const upcoming = t.sessions
      .filter((s) => ACTIVE_SESSION_STATUSES.includes(s.status) && scheduledAtOf(s) && new Date(scheduledAtOf(s)).getTime() >= now)
      .sort((a, b) => new Date(scheduledAtOf(a)) - new Date(scheduledAtOf(b)));
    const recent = [...t.sessions]
      .sort((a, b) => String(scheduledAtOf(b) || b.created_at).localeCompare(String(scheduledAtOf(a) || a.created_at)))
      .slice(0, RECENT);
    const paid = t.payments.filter((p) => PAID.includes(p.status));

    logAccess(req, { action: 'viewed', resource: 'client', resourceId: client.user_id || client.id, details: { view: 'drawer' } });
    return ok(res, {
      client: {
        id: client.id,
        userId: client.user_id || null,
        name: `${client.first_name || ''} ${client.last_name || ''}`.trim() || client.email || null,
        phone: client.phone_number || null,
        email: client.email || null,
        createdAt: client.created_at || null,
      },
      stats: {
        sessions: t.sessions.length,
        completed: t.sessions.filter((s) => s.status === 'completed').length,
        paid: paid.length,
        paidAmount: paid.reduce((sum, p) => sum + Number(p.amount || 0), 0),
        noShows: t.sessions.filter((s) => NO_SHOW.includes(s.status)).length,
        cancelled: t.sessions.filter((s) => CANCELLED.includes(s.status)).length,
      },
      nextSession: upcoming.length ? sessionOut(upcoming[0]) : null,
      packages,
      recentSessions: recent.map(sessionOut),
      payments: t.payments.slice(0, RECENT).map((p) => ({
        id: p.id, amount: Number(p.amount || 0), status: p.status, createdAt: p.created_at, sessionType: p.session_type || null,
      })),
      notes: t.leads
        .filter((l) => l.notes && String(l.notes).trim())
        .map((l) => ({ leadId: l.id, text: l.notes, at: l.updated_at || l.created_at }))
        .sort((a, b) => String(b.at).localeCompare(String(a.at))),
      leadSource: t.attribution || null,
      timeline: t.events,
    });
  } catch (e) {
    console.error('admin client summary:', e?.code || e?.message || e);
    return fail(res, 500, 'Could not load the client.');
  }
}

module.exports = { clientSummary };
