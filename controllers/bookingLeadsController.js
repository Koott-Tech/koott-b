/**
 * Admin → Leads: numbers verified in the booking flow, booked or not
 * (booking_leads, migration 0010; written by utils/bookingAccounts.js).
 *
 *   GET /api/admin/booking-leads?status=all|verified|details|account|booked&q=text&limit=200
 *   -> { leads: [...], counts: { verified, details, account, booked } }
 */

const { supabaseAdmin } = require('../config/supabase');
const { searchTerm, ilikeAny } = require('../utils/searchTerm');

const STATUSES = ['verified', 'details', 'account', 'booked'];

const list = async (req, res) => {
  try {
    const { status = 'all', q = '' } = req.query;
    const limit = Math.min(Math.max(Number(req.query.limit) || 200, 1), 1000);

    let query = supabaseAdmin
      .from('booking_leads')
      .select('*, psychologist:psychologists(first_name, last_name)')
      .order('updated_at', { ascending: false })
      .order('id')
      .limit(limit);
    if (STATUSES.includes(status)) query = query.eq('status', status);
    const term = searchTerm(q);
    if (term) query = query.or(ilikeAny(['phone', 'name', 'email'], term));

    // Counted in the database: reading the rows stops at 1,000 (story 5.6)
    const [{ data: leads, error }, ...counted] = await Promise.all([
      query,
      ...STATUSES.map((s) => supabaseAdmin.from('booking_leads').select('id', { count: 'exact', head: true }).eq('status', s)),
    ]);
    const failed = error || counted.find((r) => r.error)?.error;
    if (failed) {
      const missing = failed.code === 'PGRST205';
      return res.status(missing ? 503 : 500).json({
        success: false,
        message: missing ? 'The leads table is missing — run supabase/RUN_PENDING_0010.sql.' : 'Could not load leads.'
      });
    }

    const counts = Object.fromEntries(STATUSES.map((s, i) => [s, counted[i].count || 0]));

    res.json({ success: true, data: { leads: leads || [], counts } });
  } catch (error) {
    console.error('❌ booking-leads list:', error.message);
    res.status(500).json({ success: false, message: 'Could not load leads.' });
  }
};

module.exports = { list };
