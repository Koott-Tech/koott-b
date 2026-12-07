/**
 * The CSV columns of the admin lists that export (admin redesign S2.1, utils/csvExport.js).
 *
 *   GET /api/admin/sessions/all?format=csv&…   the Bookings list (sessionController.getAllSessions)
 *   GET /api/admin/users?format=csv&…          the Users / Clients list (adminController.getAllUsers)
 *   GET /api/leads?format=csv&…                the Leads list (leadsController.listLeads)
 *
 * Every other query parameter is the list's own filter and is passed through unchanged;
 * page and limit are ignored (the export pages through the whole set).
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
    { header: 'Therapist commission', value: (s) => num(s.commission_amount ?? s.therapist_commission) },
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

module.exports = { bookingsCsv, usersCsv, leadsCsv };
