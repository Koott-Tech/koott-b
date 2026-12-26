/**
 * The CSV columns of the admin lists that export (admin redesign S2.1, utils/csvExport.js).
 *
 *   GET /api/admin/sessions/all?format=csv&…   the Bookings list (sessionController.getAllSessions)
 *   GET /api/admin/users?format=csv&…          the Users / Clients list (adminController.getAllUsers)
 *   GET /api/leads?format=csv&…                the Leads list (leadsController.listLeads)
 *
 * Admin redesign Phase 5 (each list's own role gate applies to its CSV too):
 *   GET /api/people?format=csv                                 People (peopleController.getPeople)
 *   GET /api/teams?format=csv                                  Teams (getTeams), one row per team
 *   GET /api/people/therapist-onboarding?format=csv            Therapist onboarding, one column per step
 *   GET /api/training/progress?format=csv                      Training, one row per person and course
 *   GET /api/careers/admin/applications?format=csv&stage=&career_id=      Job applications (paged)
 *   GET /api/documents?format=csv&person=&expiry=              Documents
 *   GET /api/leads/sources?format=csv&from=&to=                Lead sources, one row per source
 *   GET /api/coupons/admin?format=csv                          Coupons
 *   GET /api/admin/event-registrations?format=csv&event=&status=&q=      Event registrations (paged)
 *   GET /api/safety/alerts?format=csv&status=                  Safety alerts (paged)
 *   GET /api/leads/access-log?format=csv&resource=&who=&record=&from=     Access log (paged)
 *
 * Every other query parameter is the list's own filter and is passed through unchanged;
 * page and limit are ignored (a paged list is read page by page through the whole set; an
 * unpaged one, `paged: false`, is read once, whole).
 */
const one = (x) => (Array.isArray(x) ? x[0] : x) || null;
const fullName = (p) => (p ? `${p.first_name || ''} ${p.last_name || ''}`.trim() : '');
const num = (v) => (v === null || v === undefined || v === '' ? null : Number(v));

const bookingsCsv = {
  filename: 'bookings',
  rowsOf: (body) => body?.data?.sessions || [],
  totalOf: (body) => body?.data?.pagination?.total ?? null,
  columns: [
    { header: 'Session ID', value: (s) => s.id },
    { header: 'Date', value: (s) => s.scheduled_date },
    { header: 'Time', value: (s) => (s.scheduled_time ? String(s.scheduled_time).slice(0, 5) : '') },
    { header: 'Status', value: (s) => s.status },
    { header: 'Session type', value: (s) => s.session_type },
    { header: 'Package', value: (s) => s.package?.name || '' },
    { header: 'Package session', value: (s) => (s.package?.session_number && s.package?.total_sessions ? `${s.package.session_number}/${s.package.total_sessions}` : '') },
    { header: 'Client', value: (s) => fullName(one(s.client)) || one(s.client)?.child_name || '' },
    { header: 'Client email', value: (s) => one(s.client)?.user?.email || '' },
    { header: 'Client phone', value: (s) => one(s.client)?.phone_number || '' },
    { header: 'Therapist', value: (s) => fullName(one(s.psychologist)) },
    { header: 'Transferred from', value: (s) => s.original_therapist_name || '' },
    { header: 'Price', value: (s) => num(s.price ?? s.amount) },
    { header: 'Therapist commission', value: (s) => num(s.commission_amount ?? (Number(s.therapist_commission) || null)) }, // ₹0 typed there is no amount: empty while no rate is entered,
    { header: 'Payment channel', value: (s) => s.payment_channel || '' },
    { header: 'Payment verified', value: (s) => (s.payment_verified == null ? '' : Boolean(s.payment_verified)) },
    { header: 'Source', value: (s) => s.source || 'website' },
    { header: 'Booked at', value: (s) => s.booking_created_at || s.created_at || '' },
  ],
};

const usersCsv = {
  filename: 'users',
  rowsOf: (body) => body?.data?.users || [],
  totalOf: (body) => body?.data?.pagination?.total ?? body?.data?.total ?? null,
  columns: [
    { header: 'User ID', value: (u) => u.id },
    { header: 'Client ID', value: (u) => u.client_id || u.profile?.client_id || '' },
    { header: 'Name', value: (u) => u.name || '' },
    { header: 'Email', value: (u) => u.email || '' },
    { header: 'Phone', value: (u) => u.profile?.phone_number || u.phone_number || '' },
    { header: 'Child name', value: (u) => u.profile?.child_name || '' },
    { header: 'Child age', value: (u) => u.profile?.child_age ?? '' },
    { header: 'Role', value: (u) => u.role || '' },
    { header: 'Active', value: (u) => (u.is_active == null ? '' : Boolean(u.is_active)) },
    { header: 'Created at', value: (u) => u.created_at || '' },
  ],
};

const leadsCsv = {
  filename: 'leads',
  rowsOf: (body) => body?.data?.leads || [],
  totalOf: () => null, // the list has no filtered total; the export stops at the first short page
  columns: [
    { header: 'Lead ID', value: (l) => l.id },
    { header: 'Created at', value: (l) => l.created_at || '' },
    { header: 'Name', value: (l) => l.name || '' },
    { header: 'Phone', value: (l) => l.phone || '' },
    { header: 'Email', value: (l) => l.email || '' },
    { header: 'Stage', value: (l) => l.stage || '' },
    { header: 'Source', value: (l) => l.source || '' },
    { header: 'Source detail', value: (l) => l.source_detail || '' },
    { header: 'Came from', value: (l) => l.attribution?.label || '' },
    { header: 'Owner', value: (l) => l.ownerName || '' },
    { header: 'Therapist', value: (l) => l.therapistName || '' },
    { header: 'Next follow-up', value: (l) => l.next_follow_up_at || '' },
    { header: 'Contacted at', value: (l) => l.contacted_at || '' },
    { header: 'Converted at', value: (l) => l.converted_at || '' },
    { header: 'Lost reason', value: (l) => l.lost_reason || '' },
    { header: 'Client ID', value: (l) => l.client_id || '' },
    { header: 'Notes', value: (l) => l.notes || '' },
  ],
};

const yesNo = (v) => (v == null ? '' : Boolean(v));
const STEP_KEYS = [
  ['login', 'Login created'], ['profile', 'Profile, photo and bio'], ['pricing', 'Session pricing'],
  ['availability', 'Working hours / availability'], ['calendar', 'Google Calendar connected'], ['group', 'In a therapist group'],
];

const peopleCsv = {
  filename: 'people',
  paged: false,
  rowsOf: (body) => body?.data?.people || [],
  columns: [
    { header: 'Person', value: (p) => p.key || '' },
    { header: 'Name', value: (p) => p.name || '' },
    { header: 'Email', value: (p) => p.email || '' },
    { header: 'Phone', value: (p) => p.phone || '' },
    { header: 'Role', value: (p) => p.roleLabel || p.role || '' },
    { header: 'Job title', value: (p) => p.jobTitle || '' },
    { header: 'Teams', value: (p) => (p.teams || []).map((t) => t.name).join('; ') },
    { header: 'Start date', value: (p) => p.startDate || '' },
    { header: 'Active', value: (p) => yesNo(p.active) },
    { header: 'Offboarded at', value: (p) => p.offboardedAt || '' },
    { header: 'Monthly salary', value: (p) => num(p.salaryMonthly) }, // blank where the list hides it
    { header: 'Created at', value: (p) => p.createdAt || '' },
  ],
};

const teamsCsv = {
  filename: 'teams',
  paged: false,
  rowsOf: (body) => body?.data?.teams || [],
  columns: [
    { header: 'Team ID', value: (t) => t.id },
    { header: 'Team', value: (t) => t.name || '' },
    { header: 'Description', value: (t) => t.description || '' },
    { header: 'Lead', value: (t) => t.lead?.name || '' },
    { header: 'Members', value: (t) => (t.members || []).length },
    { header: 'Member names', value: (t) => (t.members || []).map((m) => m.name).join('; ') },
    { header: 'Created at', value: (t) => t.created_at || '' },
  ],
};

const therapistOnboardingCsv = {
  filename: 'therapist-onboarding',
  paged: false,
  rowsOf: (body) => body?.data?.therapists || [],
  columns: [
    { header: 'Therapist ID', value: (t) => t.id },
    { header: 'Therapist', value: (t) => t.name || '' },
    { header: 'Email', value: (t) => t.email || '' },
    { header: 'Designation', value: (t) => t.designation || '' },
    { header: 'Steps done', value: (t) => num(t.done) },
    { header: 'Steps total', value: (t) => num(t.total) },
    ...STEP_KEYS.map(([k, header]) => ({ header, value: (t) => yesNo((t.steps || []).find((s) => s.key === k)?.done) })),
    { header: 'Created at', value: (t) => t.createdAt || '' },
  ],
};

/** /training/progress answers people × courses; the CSV has one row per person and course. */
const trainingProgressCsv = {
  filename: 'training-progress',
  paged: false,
  rowsOf: (body) => {
    const titles = new Map((body?.data?.courses || []).map((c) => [c.id, c]));
    return (body?.data?.people || []).flatMap((p) => (p.courses || []).map((c) => ({ person: p, course: c, info: titles.get(c.id) || {} })));
  },
  columns: [
    { header: 'Person', value: (r) => r.person.key || '' },
    { header: 'Name', value: (r) => r.person.name || '' },
    { header: 'Role', value: (r) => r.person.roleLabel || '' },
    { header: 'Course', value: (r) => r.info.title || '' },
    { header: 'Required', value: (r) => yesNo(r.info.required) },
    { header: 'Lessons done', value: (r) => num(r.course.done) },
    { header: 'Lessons total', value: (r) => num(r.course.total) },
    { header: 'Complete', value: (r) => Number(r.course.total) > 0 && Number(r.course.done) >= Number(r.course.total) },
  ],
};

const applicationsCsv = {
  filename: 'job-applications',
  rowsOf: (body) => body?.data?.applications || [],
  totalOf: (body) => body?.data?.pagination?.total ?? null,
  columns: [
    { header: 'Application ID', value: (a) => a.id },
    { header: 'Applied at', value: (a) => a.created_at || '' },
    { header: 'Job', value: (a) => a.career_title || '' },
    { header: 'Name', value: (a) => a.name || '' },
    { header: 'Email', value: (a) => a.email || '' },
    { header: 'Phone', value: (a) => a.phone || '' },
    { header: 'Stage', value: (a) => a.stage || '' },
    { header: 'Interview at', value: (a) => a.interview_at || '' },
    { header: 'Interviewer', value: (a) => a.interviewer || '' },
    { header: 'Resume', value: (a) => a.resume_url || '' },
    { header: 'LinkedIn', value: (a) => a.linkedin_url || '' },
    { header: 'Cover note', value: (a) => a.cover_note || '' },
    { header: 'Notes', value: (a) => a.notes || '' },
  ],
};

const documentsCsv = {
  filename: 'documents',
  paged: false,
  rowsOf: (body) => body?.data?.documents || [],
  columns: [
    { header: 'Document ID', value: (d) => d.id },
    { header: 'Title', value: (d) => d.title || '' },
    { header: 'Kind', value: (d) => d.kind || '' },
    { header: 'Person', value: (d) => d.personName || '' },
    { header: 'Expires on', value: (d) => d.expires_on || '' },
    { header: 'Expiry', value: (d) => d.expiry || '' },
    { header: 'File', value: (d) => d.file_name || '' },
    { header: 'Uploaded at', value: (d) => d.created_at || '' },
  ],
};

/** Lead sources is a report: one row per source (the channel tables stay on screen). */
const leadSourcesCsv = {
  filename: 'lead-sources',
  paged: false,
  rowsOf: (body) => body?.data?.sources || [],
  columns: [
    { header: 'Source', value: (r) => r.source || '' },
    { header: 'Leads', value: (r) => num(r.leads) },
    { header: 'Contacted', value: (r) => num(r.contacted) },
    { header: 'Converted', value: (r) => num(r.converted) },
    { header: 'Lost', value: (r) => num(r.lost) },
    { header: 'Paying', value: (r) => num(r.paying) },
  ],
};

const couponsCsv = {
  filename: 'coupons',
  paged: false,
  rowsOf: (body) => body?.data?.coupons || [],
  columns: [
    { header: 'Coupon ID', value: (c) => c.id },
    { header: 'Code', value: (c) => c.code || '' },
    { header: 'Description', value: (c) => c.description || '' },
    { header: 'Discount type', value: (c) => c.discount_type || '' },
    { header: 'Discount value', value: (c) => num(c.discount_value) },
    { header: 'Max discount', value: (c) => num(c.max_discount_amount) },
    { header: 'Min order', value: (c) => num(c.min_order_amount) },
    { header: 'Valid from', value: (c) => c.valid_from || '' },
    { header: 'Expires at', value: (c) => c.expires_at || '' },
    { header: 'Max redemptions', value: (c) => num(c.max_redemptions) },
    { header: 'Per-user limit', value: (c) => num(c.per_user_limit) },
    { header: 'Used', value: (c) => num(c.used_count) },
    { header: 'Active', value: (c) => yesNo(c.is_active) },
    { header: 'Created at', value: (c) => c.created_at || '' },
  ],
};

const eventRegistrationsCsv = {
  filename: 'event-registrations',
  rowsOf: (body) => body?.data?.registrations || [],
  totalOf: (body) => body?.data?.pagination?.total ?? null,
  columns: [
    { header: 'Registration ID', value: (r) => r.id },
    { header: 'Registered at', value: (r) => r.created_at || '' },
    { header: 'Event', value: (r) => r.event_title || '' },
    { header: 'Event slug', value: (r) => r.event_slug || '' },
    { header: 'Name', value: (r) => r.full_name || '' },
    { header: 'Email', value: (r) => r.email || '' },
    { header: 'Country code', value: (r) => r.country_code || '' },
    { header: 'Phone', value: (r) => r.phone || '' },
    { header: 'WhatsApp', value: (r) => r.whatsapp_e164 || '' },
    { header: 'Attendance', value: (r) => r.attendance_status || '' },
    { header: 'Join link', value: (r) => r.session_join_url || '' },
  ],
};

const safetyAlertsCsv = {
  filename: 'safety-alerts',
  rowsOf: (body) => body?.data?.alerts || [],
  totalOf: (body) => body?.data?.pagination?.total ?? null,
  columns: [
    { header: 'Alert ID', value: (a) => a.id },
    { header: 'Raised at', value: (a) => a.created_at || '' },
    { header: 'Status', value: (a) => a.status || '' },
    { header: 'Raised by', value: (a) => a.raisedBy || '' },
    { header: 'Client ref', value: (a) => a.client_ref || '' },
    { header: 'Summary', value: (a) => a.summary || '' },
    { header: 'Contact now', value: (a) => a.contact_now || '' },
    { header: 'Acknowledged at', value: (a) => a.acknowledged_at || '' },
    { header: 'Closed note', value: (a) => a.closed_note || '' },
    { header: 'Updated at', value: (a) => a.updated_at || '' },
  ],
};

const showValue = (v) => (v === null || v === undefined ? '' : typeof v === 'object' ? JSON.stringify(v) : v);
const accessLogCsv = {
  filename: 'access-log',
  rowsOf: (body) => body?.data?.entries || [],
  totalOf: (body) => body?.data?.pagination?.total ?? null,
  columns: [
    { header: 'Entry ID', value: (e) => e.id },
    { header: 'When', value: (e) => e.at || e.timestamp || '' },
    { header: 'Who', value: (e) => e.actor?.name || '' },
    { header: 'Who email', value: (e) => e.actor?.email || e.user_email || '' },
    { header: 'Role', value: (e) => e.actor?.role || e.user_role || '' },
    { header: 'Action', value: (e) => e.verb || '' },
    { header: 'Record type', value: (e) => e.resource || '' },
    { header: 'Record', value: (e) => e.record || '' },
    { header: 'Record ID', value: (e) => e.resource_id || '' },
    { header: 'Field', value: (e) => e.details?.field || '' },
    { header: 'From', value: (e) => e.labels?.from || showValue(e.details?.from) },
    { header: 'To', value: (e) => e.labels?.to || showValue(e.details?.to) },
  ],
};

module.exports = {
  bookingsCsv, usersCsv, leadsCsv,
  peopleCsv, teamsCsv, therapistOnboardingCsv, trainingProgressCsv, applicationsCsv, documentsCsv,
  leadSourcesCsv, couponsCsv, eventRegistrationsCsv, safetyAlertsCsv, accessLogCsv,
};
