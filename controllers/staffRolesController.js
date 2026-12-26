/**
 * Roles and access (admin redesign Phase 4). Superadmin only: routes/superadmin.js.
 *
 *   GET   /api/superadmin/staff
 *         → { staff: [StaffRow], roles: [{ role, label }] }
 *   PATCH /api/superadmin/staff/:id/role   { role }
 *         → { staff: StaffRow, changed: boolean }
 *   GET   /api/superadmin/roles
 *         → { roles: utils/staffRoles.roleAccess(), areas: [area names] }
 *
 *   StaffRow { id, name, email, role, roleLabel, isActive, lastActive, createdAt, isSelf }
 *
 * Staff are users whose role is in STAFF_USER_ROLES; therapists (psychologists table) are not.
 * lastActive is the person's most recent authenticated request: users.last_active_at, written by
 * the auth middleware at most once per 5 minutes (utils/lastActive.js, migration 0040). The newest
 * password sign-in in user_sessions is the fallback (before 0040 is applied, or for someone who
 * has made no request since); the later of the two wins. Null when there is neither.
 *
 * A role change is refused for an unknown role (400 UNKNOWN_ROLE), someone who is not staff
 * (404 NOT_STAFF), your own login (409 OWN_ROLE) and the last active superadmin (409
 * LAST_SUPERADMIN). Each change writes one audit_logs row: resource 'staff',
 * details { field: 'role', from, to }, so it reads in the Access log like other changes.
 */
const { supabaseAdmin } = require('../config/supabase');
const { STAFF_USER_ROLES, ROLE_LABEL, UUID_RE, roleAccess, adminAreas, answeredRoleKept } = require('../utils/staffRoles');
const { logChanges, change } = require('../utils/accessLog');
const { lastActiveAt } = require('../utils/lastActive');

const ok = (res, data, status = 200) => res.status(status).json({ success: true, data });
// One error envelope for every failure (story 13.3, AD-10): { success: false, message, code }.
const { fail } = require('../utils/envelope');
const handle = (res, err, what) => {
  console.error(`staff roles: could not ${what}:`, err && (err.code || err.message));
  return fail(res, 500, `Could not ${what}. Please try again.`);
};

const COLS = 'id, name, email, role, is_active, created_at';
const ROLE_ORDER = new Map(STAFF_USER_ROLES.map((r, i) => [r, i]));

/** { userId: ISO time } of each person's newest sign-in (one small query per person). */
async function lastSignIns(ids) {
  const out = {};
  await Promise.all(ids.map(async (id) => {
    const { data, error } = await supabaseAdmin.from('user_sessions')
      .select('last_activity, created_at').eq('user_id', id)
      .order('created_at', { ascending: false }).limit(1);
    if (error || !data || !data[0]) return;
    const r = data[0];
    const times = [r.last_activity, r.created_at].filter(Boolean).sort();
    out[id] = times.length ? times[times.length - 1] : null;
  }));
  return out;
}

/** { userId: ISO time } of each person's last activity: the later of last request and sign-in. */
async function lastSeen(ids) {
  const [requests, signIns] = await Promise.all([lastActiveAt(ids), lastSignIns(ids)]);
  const out = {};
  ids.forEach((id) => {
    const times = [requests[id], signIns[id]].filter(Boolean)
      .sort((a, b) => new Date(a).getTime() - new Date(b).getTime());
    if (times.length) out[id] = times[times.length - 1];
  });
  return out;
}

const shape = (u, lastActive, me) => ({
  id: u.id,
  name: u.name || null,
  email: u.email,
  role: u.role,
  roleLabel: ROLE_LABEL[u.role] || u.role,
  isActive: u.is_active !== false,
  lastActive: lastActive || null,
  createdAt: u.created_at || null,
  isSelf: Boolean(me && me.id === u.id),
});

async function listStaff(req, res) {
  try {
    const { data, error } = await supabaseAdmin.from('users').select(COLS).in('role', STAFF_USER_ROLES);
    if (error) return handle(res, error, 'load staff');
    const users = data || [];
    const seen = await lastSeen(users.map((u) => u.id));
    const staff = users.map((u) => shape(u, seen[u.id], req.user))
      .sort((a, b) => (Number(b.isActive) - Number(a.isActive))
        || (ROLE_ORDER.get(a.role) - ROLE_ORDER.get(b.role))
        || String(a.name || a.email).localeCompare(String(b.name || b.email)));
    return ok(res, { staff, roles: STAFF_USER_ROLES.map((role) => ({ role, label: ROLE_LABEL[role] || role })) });
  } catch (e) {
    return handle(res, e, 'load staff');
  }
}

async function updateStaffRole(req, res) {
  try {
    const id = String(req.params.id || '');
    const role = req.body && req.body.role;
    if (typeof role !== 'string' || !STAFF_USER_ROLES.includes(role)) {
      return fail(res, 400, `Pick one of: ${STAFF_USER_ROLES.join(', ')}.`, 'UNKNOWN_ROLE');
    }
    if (!UUID_RE.test(id)) return fail(res, 404, 'Staff member not found.', 'NOT_STAFF');
    if (req.user && req.user.id === id) return fail(res, 409, 'You cannot change your own role.', 'OWN_ROLE');

    const { data: target, error } = await supabaseAdmin.from('users').select(COLS).eq('id', id).maybeSingle();
    if (error) return handle(res, error, 'change the role');
    if (!target || !STAFF_USER_ROLES.includes(target.role)) return fail(res, 404, 'Staff member not found.', 'NOT_STAFF');

    const seenFor = async () => (await lastSeen([id]))[id];
    if (target.role === role) return ok(res, { staff: shape(target, await seenFor(), req.user), changed: false });

    if (target.role === 'superadmin') {
      const { data: supers, error: sErr } = await supabaseAdmin.from('users').select('id, is_active').eq('role', 'superadmin');
      if (sErr) return handle(res, sErr, 'change the role');
      const others = (supers || []).filter((u) => u.id !== id && u.is_active !== false);
      if (!others.length) return fail(res, 409, 'This is the last superadmin. Make someone else superadmin first.', 'LAST_SUPERADMIN');
    }

    const { data: updated, error: uErr } = await supabaseAdmin.from('users')
      .update({ role, updated_at: new Date().toISOString() })
      .eq('id', id).eq('role', target.role) // only if nobody changed it meanwhile
      .select(COLS).maybeSingle();
    if (uErr) return answeredRoleKept(res, uErr) || handle(res, uErr, 'change the role');
    if (!updated) return fail(res, 409, 'The role was changed by someone else. Reload and try again.', 'CHANGED_MEANWHILE');

    // The role is read from the database per request (cached 60 s): apply it at once.
    require('../utils/cache').globalCache.delete(`auth_user:${id}`);
    await logChanges(req, res, 'staff', id, [change('role', target.role, role)]);
    return ok(res, { staff: shape(updated, await seenFor(), req.user), changed: true });
  } catch (e) {
    return handle(res, e, 'change the role');
  }
}

function listRoles(req, res) {
  return ok(res, { roles: roleAccess(), areas: adminAreas() });
}

module.exports = { listStaff, updateStaffRole, listRoles, lastSignIns, lastSeen };
