/**
 * GET /api/public/services/prices — no login (18 Dec design update, D0.2; decision H5).
 *
 *   200 { success: true, data: { currency: 'INR', prices: { individual, couple, psychiatry, child,
 *         sexual, parenting, elderly, assessment } } }   each a number of rupees or null
 *
 * The lowest price among the listed therapists for each of Home's eight Our Services cards
 * ("From ₹X"); utils/serviceFromPrices.js says what each key counts. Only prices leave this
 * answer: no therapist id, name or any other field. The free-assessment account never counts.
 * Cached ten minutes (server.js cachePublic); a failed read answers 500 with the standard shape.
 */
const env = require('../config/env');
const { supabaseAdmin } = require('../config/supabase');
const { fromPrices } = require('../utils/serviceFromPrices');

const THERAPIST_COLUMNS = [
  'id', 'designation', 'area_of_expertise', 'specialist_category', 'individual_session_price',
  'psychiatrist_15min_price', 'psychiatrist_30min_price', 'qualifications',
];
const PACKAGE_TYPES = ['couple', 'psychiatry_15', 'psychiatry_30'];

const assessmentEmail = () => (env.FREE_ASSESSMENT_PSYCHOLOGIST_EMAIL || 'assessment.koott@gmail.com').toLowerCase();

/** The therapists shown on koott.in (utils/shownOnSite.js); before 0054 (no qualifications column) the read drops that column. */
async function readTherapists() {
  const run = (cols) => supabaseAdmin
    .from('psychologists')
    .select(cols.join(', '))
    .eq('shown_on_site', true)
    .neq('email', assessmentEmail());
  let result = await run(THERAPIST_COLUMNS);
  if (result.error?.code === '42703' && /qualifications/.test(result.error.message || '')) {
    result = await run(THERAPIST_COLUMNS.filter((c) => c !== 'qualifications'));
  }
  return result;
}

async function prices(req, res) {
  try {
    const [therapists, packages, assessments] = await Promise.all([
      readTherapists(),
      supabaseAdmin.from('packages').select('psychologist_id, package_type, price, is_active')
        .in('package_type', PACKAGE_TYPES).eq('is_active', true),
      supabaseAdmin.from('assessments').select('assessment_price').eq('status', 'published'),
    ]);
    const failed = [therapists, packages, assessments].find((r) => r.error);
    if (failed) {
      console.error('Error reading service prices:', failed.error.code || failed.error.message);
      return res.status(500).json({ success: false, message: 'Failed to load service prices' });
    }
    const data = fromPrices({
      therapists: therapists.data || [],
      packages: packages.data || [],
      assessmentPrices: (assessments.data || []).map((a) => a.assessment_price),
    });
    res.set('Cache-Control', 'public, max-age=300');
    return res.json({ success: true, data: { currency: 'INR', prices: data } });
  } catch (error) {
    console.error('Error reading service prices:', error.message);
    return res.status(500).json({ success: false, message: 'Failed to load service prices' });
  }
}

module.exports = { prices, THERAPIST_COLUMNS, PACKAGE_TYPES };
