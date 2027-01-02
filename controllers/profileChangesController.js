/**
 * A therapist's own public profile, and its approval (rules and data: utils/profileChanges.js).
 *   GET  /api/psychologists/profile/own                          the therapist
 *   PUT  /api/psychologists/profile                              the therapist
 *   GET  /api/admin/profile-changes?status=open|decided&page=&limit=   HR, Admin
 *   POST /api/admin/profile-changes/decide  { ids, approve, note }     HR, Admin
 */
const changes = require('../utils/profileChanges');
const { successResponse } = require('../utils/helpers');
const { fail } = require('../utils/envelope');
const { pageOf } = require('../utils/listPaging');

/** The work's { refused }, or what it answers; a fault is a 500 without its details. */
const answer = (work) => async (req, res) => {
  try {
    const done = await work(req, res);
    if (done.refused) return fail(res, done.refused.status, done.refused.message, done.refused.code);
    return res.json(successResponse(done.data, done.message));
  } catch (error) {
    console.error('❌ [PROFILE]', error?.code || error?.message);
    return fail(res, 500, 'It is not certain that this worked. Please reload the page and look.');
  }
};

const getOwn = answer(async (req) => {
  const found = await changes.own(req.user.id);
  return found.refused ? found : { data: found };
});

const saveOwn = answer(async (req) => {
  const saved = await changes.save(req.user.id, req.body);
  if (saved.refused) return saved;
  const message = saved.sent
    ? `${saved.live ? 'Your videos and articles are live. The rest was sent' : 'Sent'} for approval. Your profile stays as it is until HR or Admin approves.`
    : 'Saved. It is on your profile now.';
  return { data: { waiting: saved.waiting }, message };
});

const list = answer(async (req) => {
  const { status = 'open' } = req.query;
  if (!['open', 'decided'].includes(status)) return { refused: { status: 400, message: 'This list can’t be shown like that. Please reload the page.', code: 'INVALID_FILTER' } };
  const { page, limit } = pageOf({ ...req.query, limit: Math.min(Number.parseInt(req.query.limit, 10) || 100, 100) }, 100);
  const found = await changes.list({ status, paging: { page, limit, from: (page - 1) * limit, to: page * limit - 1 } });
  return found.refused ? found : { data: { changes: found.changes, pagination: { page, limit, total: found.total, totalPages: Math.ceil(found.total / limit) } } };
});

const decide = answer(async (req) => {
  const { ids, approve, note } = req.body || {};
  if (typeof approve !== 'boolean') return { refused: { status: 400, message: 'Choose Approve or Refuse.', code: 'NO_DECISION' } };
  const done = await changes.decide(ids, req.user, approve, note);
  return done.refused ? done : { data: null, message: approve ? 'Approved. It is on the profile now.' : 'Refused. The profile stays as it is.' };
});

module.exports = { getOwn, saveOwn, list, decide };
