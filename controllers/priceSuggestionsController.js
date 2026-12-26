/**
 * Prices that HR suggested (story 5.3; rules and data: utils/priceSuggestions.js).
 *   GET  /api/admin/price-suggestions?status=open|decided|all&therapist=&page=&limit=   HR, Operations, Admin
 *   POST /api/admin/price-suggestions/:id/approve  { switches_off: [ids] }              Admin
 *   POST /api/admin/price-suggestions/:id/refuse                                        Admin
 */
const suggestions = require('../utils/priceSuggestions');
const { savedMessage } = require('../utils/therapistPlans');
const { successResponse } = require('../utils/helpers');
const { fail } = require('../utils/envelope');
const { pageOf } = require('../utils/listPaging');
const { UUID_RE } = require('../utils/staffRoles');

const refuseWith = (res, { status, message, code }) => fail(res, status, message, code);

const list = async (req, res) => {
  try {
    const { status = 'open', therapist } = req.query;
    if (!['open', 'decided', 'all'].includes(status) || (therapist !== undefined && !UUID_RE.test(String(therapist)))) {
      return fail(res, 400, 'This list can’t be shown like that. Please reload the page.', 'INVALID_FILTER');
    }
    const { page, limit } = pageOf({ ...req.query, limit: Math.min(Number.parseInt(req.query.limit, 10) || 50, 100) }, 50);
    const found = await suggestions.list({ status, therapist, paging: { page, limit, from: (page - 1) * limit, to: page * limit - 1 } });
    if (found.refused) return refuseWith(res, found.refused);
    return res.json(successResponse({ suggestions: found.suggestions, pagination: { page, limit, total: found.total, totalPages: Math.ceil(found.total / limit) } }, 'Price suggestions'));
  } catch (error) {
    console.error('❌ [ADMIN] Price suggestions not read:', error?.code || 'no answer');
    return fail(res, 500, 'The suggested prices could not be loaded. Please try again.');
  }
};

const decide = (approve) => async (req, res) => {
  try {
    if (!UUID_RE.test(req.params.id)) return refuseWith(res, suggestions.UNDECIDED.gone);
    const done = await suggestions.decide(req.params.id, req.user, approve, req.body?.switches_off);
    if (done.refused) {
      if (done.refused.maybe && res.locals) res.locals.wrote = true; // the public pages are read again (utils/cache.js)
      return refuseWith(res, done.refused);
    }
    let message = 'Refused. The price stays as it is.';
    if (approve) {
      message = 'Approved. The new price counts from now on.';
      if (done.suggestion?.kind === 'delete_plan') message = done.stays ? 'Approved. Clients bought or ordered this plan, so it was switched off instead of deleted. They keep what they bought.' : 'Approved. The plan is deleted.';
      // What happened to the plans for a single session, as after Admin's own save.
      if (done.suggestion?.kind === 'therapist_price') message += savedMessage(done.suggestion.new_price, done.plans).replace(/^Saved\./, '');
      if (done.switchedOff) message += ` ${suggestions.howMany(done.switchedOff)} ${done.switchedOff === 1 ? 'was' : 'were'} switched off.`;
    }
    return res.json(successResponse({ suggestion: done.suggestion, switched_off: done.switchedOff }, message));
  } catch (error) {
    console.error('❌ [ADMIN] Price suggestion:', error?.code || error?.message);
    return fail(res, 500, 'It is not certain that this was saved. Please reload the page and look.', 'DECISION_NOT_CERTAIN');
  }
};

module.exports = { list, approve: decide(true), refuse: decide(false) };
