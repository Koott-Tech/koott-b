/**
 * Plans (story 8.1; R8; AD-5, AD-8, AD-10, AD-15, AD-20). Data and rules: services/planService.
 *
 *   GET  /api/plans                       public: the on-sale plans in page order, with `buyable`
 *   GET  /api/admin/plans                 admin / superadmin: every plan, every status
 *   POST /api/admin/plans                 add one (status 'draft' unless given)
 *   PUT  /api/admin/plans/:id             change any field, status included (a retired plan is
 *                                         restored by setting 'draft' or 'on_sale')
 *   POST /api/admin/plans/:id/retire      status 'retired'; never deleted
 *
 * Every create, change and retire writes one audit entry (PLAN_CREATED / PLAN_UPDATED /
 * PLAN_RETIRED, money class): the plan, each field changed with old and new value, and who.
 * The routes clear koott-f's `plans` tag once the write answers 2xx (utils/revalidate).
 * Invalid input answers 400 { success: false, message, code, field } and changes nothing.
 */
const planService = require('../services/planService');
const auditLogger = require('../utils/auditLogger');
const AUDIT = require('../utils/auditActions').A; // every audit action, one list (AD-20)
const logger = require('../utils/logger');
const { fail } = require('../utils/envelope');
const { successResponse } = require('../utils/helpers');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const invalid = (res, { field, message }) => fail(res, 400, message, { code: 'INVALID_PLAN', field });
const slugTaken = (res) => fail(res, 400, 'That slug is already used by another plan.', { code: 'PLAN_SLUG_TAKEN', field: 'slug' });
const notFound = (res) => fail(res, 404, 'Plan not found.', 'PLAN_NOT_FOUND');
const failed = (res, err, what) => {
  logger.error({ err, event: `plans.${what}-failed` }, 'Plans request failed');
  return fail(res, 500, 'Could not save the plan. Please try again.');
};

/** Unknown therapist types refuse the save (400); the vocabulary is 0020's type tags. */
async function checkTherapistTypes(res, value) {
  if (!value.therapist_types || !value.therapist_types.length) return true;
  const unknown = await planService.unknownTherapistTypes(value.therapist_types);
  if (unknown.length) {
    invalid(res, { field: 'therapist_types', message: 'Unknown therapist type. Pick types from the tag list.' });
    return false;
  }
  return true;
}

/** Audit details: the plan, and { field: { from, to } } for each change (price included). */
const planDetails = (plan, changes) => ({ plan_id: plan.id, slug: plan.slug, name: plan.name, changes });

const publicList = async (req, res) => {
  try {
    const { plans, ready } = await planService.listOnSale();
    return res.json(successResponse({ plans, ready }, 'Plans'));
  } catch (err) {
    logger.error({ err, event: 'plans.public-list-failed' }, 'Plans list failed');
    return fail(res, 500, 'Could not load plans. Please try again.');
  }
};

const adminList = async (req, res) => {
  try {
    return res.json(successResponse({ plans: await planService.listAll() }, 'Plans'));
  } catch (err) {
    logger.error({ err, event: 'plans.admin-list-failed' }, 'Plans list failed');
    return fail(res, 500, 'Could not load plans. Please try again.');
  }
};

const create = async (req, res) => {
  try {
    const { value, error } = planService.validatePlan(req.body, { partial: false });
    if (error) return invalid(res, error);
    if (!(await checkTherapistTypes(res, value))) return undefined;
    if (await planService.slugTaken(value.slug)) return slugTaken(res);

    const plan = await planService.insertPlan(value, req.user.id);
    const changes = Object.fromEntries(Object.entries(value).map(([k, v]) => [k, { from: null, to: v }]));
    await auditLogger.logRequest(req, AUDIT.PLAN_CREATED, 'plan', plan.id, planDetails(plan, changes));
    return res.status(201).json(successResponse({ plan: planService.staffPlan(plan) }, 'Plan added'));
  } catch (err) {
    if (err && err.code === '23505') return slugTaken(res);
    return failed(res, err, 'create');
  }
};

const update = async (req, res) => {
  try {
    const { id } = req.params;
    if (!UUID_RE.test(String(id))) return notFound(res);
    const { value, error } = planService.validatePlan(req.body, { partial: true });
    if (error) return invalid(res, error);
    const before = await planService.getById(id);
    if (!before) return notFound(res);
    if (!(await checkTherapistTypes(res, value))) return undefined;
    if (value.slug && value.slug !== before.slug && await planService.slugTaken(value.slug, id)) return slugTaken(res);

    const changes = planService.changesBetween(before, value);
    if (!Object.keys(changes).length) {
      return res.json(successResponse({ plan: planService.staffPlan(before), changed: false }, 'No change'));
    }
    const patch = Object.fromEntries(Object.entries(changes).map(([k, c]) => [k, c.to]));
    const plan = await planService.updatePlanRow(id, patch, req.user.id);
    // Retiring through an edit is a retire; anything else (a restore included) is an update.
    if (changes.status && changes.status.to === 'retired') {
      await auditLogger.logRequest(req, AUDIT.PLAN_RETIRED, 'plan', plan.id, planDetails(plan, changes));
    } else {
      await auditLogger.logRequest(req, AUDIT.PLAN_UPDATED, 'plan', plan.id, planDetails(plan, changes));
    }
    return res.json(successResponse({ plan: planService.staffPlan(plan), changed: true }, 'Plan saved'));
  } catch (err) {
    if (err && err.code === '23505') return slugTaken(res);
    return failed(res, err, 'update');
  }
};

const retire = async (req, res) => {
  try {
    const { id } = req.params;
    if (!UUID_RE.test(String(id))) return notFound(res);
    const before = await planService.getById(id);
    if (!before) return notFound(res);
    if (before.status === 'retired') {
      return res.json(successResponse({ plan: planService.staffPlan(before), changed: false }, 'Already retired'));
    }
    const plan = await planService.updatePlanRow(id, { status: 'retired' }, req.user.id);
    await auditLogger.logRequest(req, AUDIT.PLAN_RETIRED, 'plan', plan.id,
      planDetails(plan, { status: { from: before.status, to: 'retired' } }));
    return res.json(successResponse({ plan: planService.staffPlan(plan), changed: true }, 'Plan retired'));
  } catch (err) {
    return failed(res, err, 'retire');
  }
};

module.exports = { publicList, adminList, create, update, retire };
