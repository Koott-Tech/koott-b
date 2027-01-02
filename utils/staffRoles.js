/**
 * Staff roles and what each may reach — "Koott dashboards and tasks plan".
 *
 * One email, one role, one dashboard. Roles live in users.role (free text);
 * therapists sign in from the psychologists table with role 'psychologist'.
 */

const ADMINS = ['admin', 'superadmin'];

/** Every role that works at Koott (everyone except clients). */
const STAFF_USER_ROLES = ['superadmin', 'admin', 'operations', 'hr', 'marketing', 'finance', 'staff'];

/** Roles HR may give when onboarding (superadmin is never handed out here). */
const ONBOARDABLE_ROLES = ['admin', 'operations', 'hr', 'marketing', 'finance', 'staff'];

const ROLE_LABEL = {
  superadmin: 'Superadmin', admin: 'Admin', operations: 'Operations', hr: 'HR', marketing: 'Marketing',
  finance: 'Finance', staff: 'Staff', psychologist: 'Therapist', client: 'Client',
};

const DASHBOARD_BY_ROLE = {
  superadmin: '/superadmin', admin: '/admin', operations: '/operations', hr: '/hr', marketing: '/marketing',
  finance: '/finance', staff: '/staff', psychologist: '/psychologist',
};

const isAdmin = (user) => ADMINS.includes(user?.role);
const isStaff = (user) => STAFF_USER_ROLES.includes(user?.role) || user?.role === 'psychologist';

/** The signed-in person as { type, id } — therapists are 'psychologist', everyone else 'user'. */
const personOf = (user) => (user?.role === 'psychologist'
  ? { type: 'psychologist', id: user.id }
  : { type: 'user', id: user?.id });

/**
 * Whose login may this person change (new password, new email)? The superadmin's only the
 * superadmin, an admin's only Admin, a therapist's only HR and Admin (story 5.10).
 */
const rolesInReach = (user) => ['client', 'psychologist', ...STAFF_USER_ROLES].filter((role) => user?.role === 'superadmin'
  || (role !== 'superadmin' && (user?.role === 'admin' || (role !== 'admin' && (role !== 'psychologist' || user?.role === 'hr')))));

/** Express middleware: only these roles (admins always pass). */
const allowRoles = (...roles) => (req, res, next) => {
  const role = req.user?.role;
  if (!role) return res.status(401).json({ success: false, message: 'Authentication required' });
  if (ADMINS.includes(role) || roles.includes(role)) return next();
  return res.status(403).json({ success: false, message: 'Your role does not have access to this.' });
};

/** Any staff member, therapists included (the Tasks page is for everyone who works at Koott). */
const requireStaffMember = (req, res, next) => {
  if (!req.user) return res.status(401).json({ success: false, message: 'Authentication required' });
  if (isStaff(req.user)) return next();
  return res.status(403).json({ success: false, message: 'Staff only.' });
};

/**
 * Path rules for the /api/admin router. The first rule whose method + path match decides
 * which roles (besides admin / superadmin) may call it; no match → admins only.
 * Operations and Admin share the bookings, clients and sessions pages, so they share
 * these endpoints; HR shares therapist onboarding, people and teams.
 */
const ADMIN_ROUTE_RULES = [
  // Operations: clients, bookings, sessions, rescheduling, leads
  // Clients are Operations' (need to know): HR onboards staff through /api/people, not here.
  { area: 'Clients', methods: ['GET'], path: /^\/users(\/[^/]+)?$/, roles: ['operations'] },
  { area: 'Clients', methods: ['GET'], path: /^\/clients\/[^/]+\/summary$/, roles: ['operations'] },  // the client drawer (S3.2)
  { area: 'Clients', methods: ['POST'], path: /^\/users$/, roles: ['operations'] },                       // new client from manual booking
  { area: 'Clients', methods: ['PUT'], path: /^\/users\/[^/]+$/, roles: ['operations'] },
  { area: 'Dashboard and search', methods: ['GET'], path: /^\/(search\/users|recent-users|recent-bookings|stats\/(platform|dashboard))$/, roles: ['operations'] },
  { area: 'Sessions', path: /^\/sessions(\/|$)/, roles: ['operations'] },
  { area: 'Bookings', path: /^\/bookings(\/|$)/, roles: ['operations'] },
  { area: 'Booking leads', methods: ['GET'], path: /^\/booking-leads$/, roles: ['operations', 'marketing'] },
  { area: 'Rescheduling', methods: ['GET'], path: /^\/reschedule-requests$/, roles: ['operations'] },
  { area: 'Rescheduling', methods: ['PUT'], path: /^\/reschedule-requests\/(assessment\/[^/]+\/approve|[^/]+)$/, roles: ['operations'] },
  { area: 'Assessment sessions', methods: ['DELETE'], path: /^\/assessment-sessions\/[^/]+$/, roles: ['operations'] },
  // Saved views (redesign S2.3): everyone's own, on whichever admin lists they share
  { area: 'Saved views', path: /^\/views(\/[^/]+)?$/, roles: ['operations', 'hr', 'marketing', 'finance'] },
  // Free and taken times without a name: finance too, whose session edit can move a session (story 5.5).
  // An area of its own: the roles of 'Therapist availability' may also change it (availabilityControllerRoutes).
  { area: 'Therapist free times', methods: ['GET'], path: /^\/psychologists\/[^/]+\/availability$/, roles: ['operations', 'hr', 'finance'] },
  { area: 'Therapist calendars', methods: ['GET'], path: /^\/psychologists\/[^/]+\/(calendar-events|blocking-options|booking-details)$/, roles: ['operations', 'hr'] },

  // HR: therapist onboarding (profile, pricing, availability, calendar), groups, tags
  { area: 'Therapists', methods: ['POST'], path: /^\/psychologists$/, roles: ['hr'] },
  { area: 'Therapists', methods: ['PUT'], path: /^\/psychologists\/[^/]+$/, roles: ['hr'] },
  { area: 'Therapist availability', path: /^\/psychologists\/[^/]+\/(working-hours|date-blocks|recurring-blocks|psychiatry-pricing|therapist-group)(\/|$)/, roles: ['hr', 'operations'] },
  { area: 'Therapist groups', path: /^\/therapist-groups(\/|$)/, roles: ['hr'] },
  // Prices they suggested, and what Admin decided (story 5.3). Deciding is Admin's (routes/admin.js).
  { area: 'Price suggestions', methods: ['GET'], path: /^\/price-suggestions$/, roles: ['hr', 'operations'] },
  // What therapists want changed in their public profile (utils/profileChanges.js)
  { area: 'Profile changes', path: /^\/profile-changes(\/decide)?$/, roles: ['hr'] },
  { area: 'Tags', path: /^\/tags$/, roles: ['hr'] },
  { area: 'Therapist availability', methods: ['POST'], path: /^\/availability\/update-all$/, roles: ['hr'] },
];

/**
 * What each staff role can open (superadmin Roles and access screen, redesign Phase 4),
 * derived from ROLE_LABEL, DASHBOARD_BY_ROLE and ADMIN_ROUTE_RULES so it never drifts.
 * → [{ role, label, dashboard, allAdminAreas, areas: [{ area, view, change, rules }] }]
 *   view: a GET reaches the area; change: some other method does. rules: { methods|null, path }.
 * Admin / superadmin pass the /api/admin gate whole, so they get every area.
 */
const adminAreas = () => [...new Set(ADMIN_ROUTE_RULES.map((r) => r.area))];

function roleAccess() {
  const describe = (rules) => {
    const byArea = new Map();
    rules.forEach((r) => {
      const a = byArea.get(r.area) || { area: r.area, view: false, change: false, rules: [] };
      const methods = r.methods || null;
      if (!methods || methods.includes('GET')) a.view = true;
      if (!methods || methods.some((m) => m !== 'GET')) a.change = true;
      a.rules.push({ methods, path: r.path.source });
      byArea.set(r.area, a);
    });
    return adminAreas().filter((name) => byArea.has(name)).map((name) => byArea.get(name));
  };
  return STAFF_USER_ROLES.map((role) => {
    const all = ADMINS.includes(role);
    return {
      role,
      label: ROLE_LABEL[role] || role,
      dashboard: DASHBOARD_BY_ROLE[role] || null,
      allAdminAreas: all,
      areas: describe(all ? ADMIN_ROUTE_RULES : ADMIN_ROUTE_RULES.filter((r) => r.roles.includes(role))),
    };
  });
}

function adminRouteGate(req, res, next) {
  const role = req.user?.role;
  if (ADMINS.includes(role)) return next();
  const rule = ADMIN_ROUTE_RULES.find((r) => (!r.methods || r.methods.includes(req.method)) && r.path.test(req.path));
  if (rule && rule.roles.includes(role)) return next();
  return res.status(403).json({ error: 'Forbidden', message: 'Insufficient permissions' });
}

/**
 * Non-admins reach /api/admin/users only for CLIENT records (Operations' Clients page,
 * new clients from manual booking). Staff logins are managed in HR → People.
 */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Pin req.query with role=client for the rest of this request. Express 5 parses req.query
 * afresh on every read, so `req.query.role = 'client'` would be lost and the list widened.
 */
function limitQueryToClients(req) {
  Object.defineProperty(req, 'query', {
    value: { ...req.query, role: 'client' }, writable: true, configurable: true, enumerable: true,
  });
}

async function clientsOnly(req, res, next) {
  if (ADMINS.includes(req.user?.role)) return next();
  if (req.method === 'GET' && req.path === '/users') { limitQueryToClients(req); return next(); }
  // Search and "recent users" list every login: non-admins see clients only.
  if (req.method === 'GET' && req.path === '/search/users') { limitQueryToClients(req); return next(); }
  if (req.method === 'GET' && req.path === '/recent-users') { req.clientsOnly = true; return next(); }
  if (req.method === 'POST' && req.path === '/users') {
    if (req.body && req.body.role && req.body.role !== 'client') return res.status(403).json({ success: false, message: 'Only client accounts can be created here.' });
    return next();
  }
  // A single client record: /users/:id, or the drawer's /clients/:id/summary (users.id or clients.id)
  const m = /^\/users\/([^/]+)$/.exec(req.path) || (req.method === 'GET' && /^\/clients\/([^/]+)\/summary$/.exec(req.path));
  if (m) {
    if (!UUID_RE.test(m[1])) return res.status(404).json({ success: false, message: 'Not found.' });
    // A client's password is reset by the client ("Forgot password"), never set by staff.
    if (req.method === 'PUT' && req.body && req.body.password !== undefined) delete req.body.password;
    const { supabaseAdmin } = require('../config/supabase');
    const [{ data: u, error: uErr }, { data: c, error: cErr }] = await Promise.all([
      supabaseAdmin.from('users').select('role').eq('id', m[1]).maybeSingle(),
      supabaseAdmin.from('clients').select('id').eq('id', m[1]).maybeSingle(),
    ]);
    if (uErr || cErr) return res.status(503).json({ success: false, message: 'Please try again in a moment.' });
    if ((u && u.role !== 'client') || (!u && !c)) return res.status(403).json({ success: false, message: 'Only client records are available here.' });
  }
  return next();
}

/**
 * After the switch Koott can go back to the old system for a while. The old one does not know every
 * role, and an account it has would get lost there with such a role. So the database refuses that
 * change with this code while the return feed runs (scripts/database-copy/backRules.js). Answers the
 * request and returns it when `err` is that refusal, else null.
 */
const ROLE_KEPT = 'KB023';
function answeredRoleKept(res, err) {
  if (err?.code !== ROLE_KEPT) return null;
  return require('./envelope').fail(res, 409, 'This account keeps its role for now: the old system does not know the new one, and Koott can still go back to it. Make a separate account for the new role.', 'ROLE_KEPT');
}

module.exports = {
  ROLE_KEPT, answeredRoleKept,
  clientsOnly,
  ADMINS, STAFF_USER_ROLES, ONBOARDABLE_ROLES, ROLE_LABEL, DASHBOARD_BY_ROLE,
  isAdmin, rolesInReach, isStaff, personOf, allowRoles, requireStaffMember, adminRouteGate, UUID_RE,
  ADMIN_ROUTE_RULES, adminAreas, roleAccess,
};
