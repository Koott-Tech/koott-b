/**
 * "Last active" for staff (Roles and access, /admin/roles): the time of a staff member's most
 * recent authenticated request, kept in users.last_active_at (migration 0040).
 *
 * Why a column on users and not user_sessions.last_activity: only password sign-in writes a
 * user_sessions row. Google sign-in, registration and Supabase tokens write none, so refreshing
 * the session row would miss those people.
 *
 * The auth middleware calls noteActivity(req.user) after every successful sign-in check.
 * At most one write per person per THROTTLE_MS (an in-memory map: the API runs as one
 * process), fire-and-forget: it never waits, throws or fails the request. Only staff logins
 * (STAFF_USER_ROLES) are recorded; clients and therapists are not. Nothing personal is logged.
 */
const { supabaseAdmin } = require('../config/supabase');
const { STAFF_USER_ROLES } = require('./staffRoles');

const THROTTLE_MS = 5 * 60 * 1000;
const lastWrite = new Map(); // userId -> ms of the last write we started
let warned = false;

function noteActivity(user, now = Date.now()) {
  try {
    if (!user || !user.id || !STAFF_USER_ROLES.includes(user.role)) return false;
    if (!require('./switchDoors').bookingsOpen()) return false; // reading must change no copied row (story 2.3)
    const prev = lastWrite.get(user.id);
    if (prev && now - prev < THROTTLE_MS) return false;
    lastWrite.set(user.id, now);
    Promise.resolve()
      .then(() => supabaseAdmin.from('users')
        .update({ last_active_at: new Date(now).toISOString() })
        .eq('id', user.id))
      .then((r) => { if (r && r.error) throw r.error; })
      .catch((e) => {
        if (warned) return;
        warned = true; // once per process: a missing column (0040 not applied) would repeat forever
        console.warn('last active: could not record activity:', (e && (e.code || e.message)) || 'unknown error');
      });
    return true;
  } catch (_) {
    return false; // never affect the request
  }
}

/** { userId: ISO time } from users.last_active_at; {} if the column is missing or the read fails. */
async function lastActiveAt(ids) {
  const out = {};
  if (!ids || !ids.length) return out;
  try {
    const { data, error } = await supabaseAdmin.from('users').select('id, last_active_at').in('id', ids);
    if (error || !Array.isArray(data)) return out;
    data.forEach((r) => { if (r && r.id && r.last_active_at) out[r.id] = r.last_active_at; });
  } catch (_) { /* fall back to sign-ins only */ }
  return out;
}

const _reset = () => { lastWrite.clear(); warned = false; };

module.exports = { noteActivity, lastActiveAt, THROTTLE_MS, _reset };
