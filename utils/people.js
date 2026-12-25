/**
 * People at Koott — one list of everyone who works here: staff logins (users with a
 * staff role) and therapists (psychologists). A person is { type: 'user' | 'psychologist', id }.
 * Teams group people; tasks can go to a person or a team.
 */
const { supabaseAdmin } = require('../config/supabase');
const { STAFF_USER_ROLES, ROLE_LABEL } = require('./staffRoles');
const { saysInOrder } = require('./linearText');

const key = (type, id) => `${type}:${id}`;
const COMPLETE = Symbol('namesFor.complete');
const psychName = (p) => `${p.first_name || ''} ${p.last_name || ''}`.trim() || p.email || 'Therapist';

/** Missing table (migration 0021 not run yet) → a clear message instead of a 500 with SQL text. */
function isMissingTable(error) {
  if (!error) return false;
  if (error.code === '42P01' || error.code === 'PGRST205') return true;
  // "Could not query the database for the schema cache" (PGRST002) and timeouts happen when
  // Supabase is busy: that is not a missing migration, and must not tell staff to run SQL.
  if (error.code === 'PGRST002' || /could not query|timeout|fetch failed/i.test(error.message || '')) return false;
  return saysInOrder(error.message, 'relation ', ' does not exist')
    || saysInOrder(error.message, 'could not find the table ', ' in the schema cache');
}
const NOT_READY = 'The tasks / people tables are not set up yet. Run backend/supabase/RUN_PENDING_0021.sql in Supabase.';

/**
 * Everyone, with profile, teams and status.
 * @param {{ includeInactive?: boolean }} opts
 */
async function listPeople({ includeInactive = true } = {}) {
  const [usersRes, psychRes, profRes, membersRes, teamsRes] = await Promise.all([
    supabaseAdmin.from('users').select('id, email, name, role, is_active, phone_number, created_at').in('role', STAFF_USER_ROLES),
    supabaseAdmin.from('psychologists').select('id, email, first_name, last_name, designation, is_active, phone, created_at, google_calendar_credentials'),
    supabaseAdmin.from('staff_profiles').select('*'),
    supabaseAdmin.from('team_members').select('team_id, person_type, person_id'),
    supabaseAdmin.from('teams').select('id, name, lead_person_type, lead_person_id'),
  ]);
  if (usersRes.error) throw usersRes.error;
  if (psychRes.error) throw psychRes.error;
  const profiles = new Map((profRes.data || []).map((p) => [key(p.person_type, p.person_id), p]));
  const teamsById = new Map((teamsRes.data || []).map((t) => [t.id, t]));
  const teamsOf = new Map();
  (membersRes.data || []).forEach((m) => {
    const k = key(m.person_type, m.person_id);
    const t = teamsById.get(m.team_id);
    if (t) teamsOf.set(k, [...(teamsOf.get(k) || []), { id: t.id, name: t.name }]);
  });

  const calendarState = (creds) => {
    if (!creds || typeof creds !== 'object' || (!creds.refresh_token && !creds.access_token)) return 'not_connected';
    return creds.refresh_token ? 'connected' : 'needs_reconnect';
  };

  const people = [
    ...(usersRes.data || []).map((u) => {
      const k = key('user', u.id);
      const prof = profiles.get(k) || {};
      return {
        key: k, type: 'user', id: u.id, name: u.name || u.email, email: u.email, role: u.role,
        roleLabel: ROLE_LABEL[u.role] || u.role, active: u.is_active !== false && !prof.offboarded_at,
        jobTitle: prof.job_title || null, startDate: prof.start_date || null, salaryMonthly: prof.salary_monthly ?? null,
        phone: prof.phone || u.phone_number || null, offboardedAt: prof.offboarded_at || null,
        teams: teamsOf.get(k) || [], createdAt: u.created_at,
      };
    }),
    ...(psychRes.data || []).map((p) => {
      const k = key('psychologist', p.id);
      const prof = profiles.get(k) || {};
      return {
        key: k, type: 'psychologist', id: p.id, name: psychName(p), email: p.email, role: 'psychologist',
        roleLabel: 'Therapist', active: p.is_active !== false && !prof.offboarded_at,
        jobTitle: prof.job_title || p.designation || null, startDate: prof.start_date || null,
        salaryMonthly: prof.salary_monthly ?? null, phone: prof.phone || p.phone || null,
        offboardedAt: prof.offboarded_at || null, teams: teamsOf.get(k) || [],
        calendar: calendarState(p.google_calendar_credentials), createdAt: p.created_at,
      };
    }),
  ];
  return includeInactive ? people : people.filter((p) => p.active);
}

/** { 'user:<id>': 'Name', 'psychologist:<id>': 'Name', 'team:<id>': 'Team' } for the given refs. */
// Names are looked up for every task reply and rarely change: remembered for a minute.
const NAMES_TTL_MS = 60 * 1000;
const namesCache = new Map();
async function namesFor(refs) {
  const ids = { user: new Set(), psychologist: new Set(), team: new Set() };
  const out = {};
  const now = Date.now();
  refs.filter((r) => r && r.type && r.id && ids[r.type]).forEach((r) => {
    const hit = namesCache.get(key(r.type, r.id));
    if (hit && hit.at > now - NAMES_TTL_MS) out[key(r.type, r.id)] = hit.value;
    else ids[r.type].add(r.id);
  });
  if (!ids.user.size && !ids.psychologist.size && !ids.team.size) {
    Object.defineProperty(out, COMPLETE, { value: true, enumerable: false });
    return out;
  }
  const [u, p, t] = await Promise.all([
    ids.user.size ? supabaseAdmin.from('users').select('id, name, email, role').in('id', [...ids.user]) : { data: [] },
    ids.psychologist.size ? supabaseAdmin.from('psychologists').select('id, first_name, last_name, email').in('id', [...ids.psychologist]) : { data: [] },
    ids.team.size ? supabaseAdmin.from('teams').select('id, name').in('id', [...ids.team]) : { data: [] },
  ]);
  // Non-enumerable flag: every lookup answered (callers that delete "unknown" rows check it).
  Object.defineProperty(out, COMPLETE, { value: ![u, p, t].some((r) => r.error), enumerable: false });
  (u.data || []).forEach((x) => { out[key('user', x.id)] = { name: x.name || x.email, role: x.role }; });
  (p.data || []).forEach((x) => { out[key('psychologist', x.id)] = { name: psychName(x), role: 'psychologist' }; });
  (t.data || []).forEach((x) => { out[key('team', x.id)] = { name: `${x.name} team`, role: 'team' }; });
  if (namesCache.size > 5000) namesCache.clear();
  [...(u.data || []).map((x) => key('user', x.id)), ...(p.data || []).map((x) => key('psychologist', x.id)), ...(t.data || []).map((x) => key('team', x.id))]
    .forEach((k) => namesCache.set(k, { value: out[k], at: now }));
  return out;
}

/** Team ids a person belongs to. */
// A person's teams are looked up on most task requests; remembered for 20 seconds
// (a team change shows up within that window).
const TEAM_IDS_TTL_MS = 20 * 1000;
const teamIdsCache = new Map();
async function teamIdsOf(person) {
  const k = `${person.type}:${person.id}`;
  const hit = teamIdsCache.get(k);
  if (hit && hit.at > Date.now() - TEAM_IDS_TTL_MS) return hit.ids;
  const { data, error } = await supabaseAdmin
    .from('team_members').select('team_id').eq('person_type', person.type).eq('person_id', person.id);
  if (error) return [];
  const ids = (data || []).map((r) => r.team_id);
  if (teamIdsCache.size > 5000) teamIdsCache.clear();
  teamIdsCache.set(k, { ids, at: Date.now() });
  return ids;
}

/** Members of a team as persons (remembered like teamIdsOf; forgetTeams clears both). */
const teamMembersCache = new Map();
async function teamMembers(teamId) {
  const hit = teamMembersCache.get(teamId);
  if (hit && hit.at > Date.now() - TEAM_IDS_TTL_MS) return hit.members;
  const { data, error } = await supabaseAdmin.from('team_members').select('person_type, person_id').eq('team_id', teamId);
  const members = (data || []).map((m) => ({ type: m.person_type, id: m.person_id }));
  if (!error) {
    if (teamMembersCache.size > 2000) teamMembersCache.clear();
    teamMembersCache.set(teamId, { members, at: Date.now() });
  }
  return members;
}

/** A team by name (the teams automatic tasks go to), created on first use. */
async function teamByName(name) {
  const { data, error: unread } = await supabaseAdmin.from('teams').select('id, name, lead_person_type, lead_person_id').eq('name', name).maybeSingle();
  if (unread) throw unread;
  if (data) return data;
  const { data: created, error } = await supabaseAdmin.from('teams').insert({ name }).select('id, name, lead_person_type, lead_person_id').single();
  if (error && error.code === '23505') { // created by a parallel request a moment ago
    const again = await supabaseAdmin.from('teams').select('id, name, lead_person_type, lead_person_id').eq('name', name).maybeSingle();
    if (again.data) return again.data;
  }
  if (error) throw error;
  return created;
}

/** Forget remembered team lists (call after changing team_members). */
function forgetTeams() { teamIdsCache.clear(); teamMembersCache.clear(); }

/**
 * Who a task may be given to: an existing team, an active staff login (a STAFF_USER_ROLES
 * role) or an active therapist. Returns null when fine, else the message to show. The task
 * screen only offers these, but the API used to accept any id of the right shape — a task
 * given to a client or a switched-off account was then seen by nobody.
 */
// A team found valid is remembered for 30 s. People are always checked fresh: an account
// switched off (HR offboarding, Admin, or directly) must stop receiving tasks at once.
const ASSIGNEE_OK_TTL_MS = 30 * 1000;
const assigneeOk = new Map();
async function assigneeProblem(assignee) {
  const k = assignee ? key(assignee.type, assignee.id) : '';
  const hit = assignee?.type === 'team' ? assigneeOk.get(k) : null;
  if (hit && hit > Date.now() - ASSIGNEE_OK_TTL_MS) return null;
  const problem = await checkAssignee(assignee);
  if (!problem && assignee?.type === 'team') {
    if (assigneeOk.size > 2000) assigneeOk.clear();
    assigneeOk.set(k, Date.now());
  }
  return problem;
}
async function checkAssignee(assignee) {
  const { type, id } = assignee || {};
  if (!id) return 'Pick who the task is for.';
  if (type === 'team') {
    const { data } = await supabaseAdmin.from('teams').select('id').eq('id', id).maybeSingle();
    return data ? null : 'That team does not exist.';
  }
  if (type === 'user') {
    const { data } = await supabaseAdmin.from('users').select('id, role, is_active').eq('id', id).maybeSingle();
    if (!data || !STAFF_USER_ROLES.includes(data.role)) return 'Tasks can only be given to Koott staff, therapists or teams.';
    return data.is_active === false ? 'That account is switched off.' : null;
  }
  if (type === 'psychologist') {
    const { data } = await supabaseAdmin.from('psychologists').select('id, is_active').eq('id', id).maybeSingle();
    if (!data) return 'Tasks can only be given to Koott staff, therapists or teams.';
    return data.is_active === false ? 'That therapist is switched off.' : null;
  }
  return 'Pick who the task is for.';
}

module.exports = { COMPLETE, key, psychName, listPeople, namesFor, teamIdsOf, forgetTeams, teamMembers, teamByName, isMissingTable, NOT_READY, assigneeProblem };
