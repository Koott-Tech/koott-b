/**
 * Finance's setting: does a couple's single session booked on the site pay the therapist the couple's
 * rate (utils/coupleRate.js)? Finance, Admin and Superadmin, as for the rates (routes/finance.js).
 *
 *   GET /api/finance/settings/couple-rate           { on, changed_at, changed_by, changes, old_system_until }
 *   PUT /api/finance/settings/couple-rate { on }    the same; counts for sessions booked from then on
 */
const { successResponse, errorResponse } = require('../utils/helpers');
const { fail } = require('../utils/envelope');
const { key, namesFor } = require('../utils/people');
const { handover } = require('../utils/oldSystem');
const { coupleRateChanges, setCoupleRate } = require('../utils/coupleRate');
const auditLogger = require('../utils/auditLogger');
const AUDIT = require('../utils/auditActions').A; // every audit action, one list (AD-20)

async function shown(changes) {
  const [names, old] = await Promise.all([namesFor(changes.map((c) => ({ type: 'user', id: c.by }))), handover()]);
  const list = changes.map((c) => ({ on: c.on, at: c.at, by: names[key('user', c.by)]?.name || null })).reverse();
  return { on: list[0]?.on ?? true, changed_at: list[0]?.at || null, changed_by: list[0]?.by || null, changes: list, old_system_until: old?.opened_at || null };
}

const getCoupleRate = async (req, res) => {
  try {
    return res.json(successResponse(await shown(await coupleRateChanges())));
  } catch (e) {
    console.error('getCoupleRate error:', e);
    return res.status(500).json(errorResponse('Could not load this setting. Please try again.'));
  }
};

const putCoupleRate = async (req, res) => {
  try {
    const { on } = req.body || {};
    if (typeof on !== 'boolean') return fail(res, 400, 'Choose on or off.', 'ON_OR_OFF');
    const saved = await setCoupleRate(on, req.user.id);
    if (!saved) return fail(res, 409, 'Someone else is changing this setting right now. Please try again.', 'SETTING_CHANGED');
    if (saved.changed) {
      await auditLogger.logAction({
        userId: req.user.id, userEmail: req.user.email, userRole: req.user.role,
        action: AUDIT.FINANCE_COUPLE_RATE_CHANGED, resource: 'app_settings', resourceId: 'couple_rate',
        endpoint: '/api/finance/settings/couple-rate', method: 'PUT', details: { on, from: saved.changes.at(-1).at },
        ip: req.ip, userAgent: req.headers['user-agent'],
      }).catch((err) => console.error('Audit log error:', err));
    }
    return res.json(successResponse(await shown(saved.changes), saved.changed ? 'Saved. It counts for sessions booked from now on.' : 'Nothing was changed.'));
  } catch (e) {
    console.error('putCoupleRate error:', e);
    return res.status(500).json(errorResponse('Could not save this setting. Please try again.'));
  }
};

module.exports = { getCoupleRate, putCoupleRate };
