/**
 * DELETE /api/admin/users/:userId and /api/superadmin/users/:userId for a client. The caller has
 * looked at who asks. Answers (story 5.8):
 *   200 { success, message, data: { recordKept, outside, namesLeft } }
 *   409 { success: false, code, message, reasons: [{ code, count, message }] }   nothing was deleted
 *   404 when the account is gone already. A failed read throws: nothing was deleted.
 */
const { supabaseAdmin } = require('../config/supabase');
const logger = require('./logger');
const { clientRecordsOf } = require('./clientRecord');
const { successResponse } = require('./helpers');
const { fail } = require('./envelope');
const auditLogger = require('./auditLogger');
const AUDIT = require('./auditActions').A;

module.exports = async function deleteClientAccount(req, res, user) {
  const { ids, othersRecord } = await clientRecordsOf(supabaseAdmin, user.id);
  if (ids.length > 1) throw new Error('This user has more than one client record, nothing was deleted');
  if (!ids.length) logger.warn({ event: 'user.delete.no-client-record', userId: user.id, othersRecord }, 'Deleting a client user with no client record');

  const out = await require('../services/clientErasure').deleteClient({ userId: user.id, clientId: ids[0] || null, by: req.user.id });
  if (!out.ok) return fail(res, out.status, out.message, { code: out.code, reasons: out.reasons });

  require('./people').forgetTeams();
  // Who did it and to which account. Not the email: that is what was deleted.
  Promise.resolve(auditLogger.logRequest(req, AUDIT.DELETE_USER, 'user', user.id, { target_user_role: 'client', client_id: out.clientId }))
    .catch((err) => logger.error({ event: 'user.delete.audit-failed', code: err?.code || err?.name }, 'The audit entry of a deletion was not written'));
  return res.json(successResponse({ recordKept: out.recordKept, outside: out.outside, namesLeft: out.namesLeft }, 'The client was deleted. Payments and receipts stay, without the person.'));
};
