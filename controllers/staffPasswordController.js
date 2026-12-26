/**
 * Staff give someone a new way in (story 5.10, criterion 6): a random password, shown once in this
 * answer and nowhere else, or a changed email address (the edit forms use higherRole,
 * setByStaff and setEmailByStaff).
 *
 *   POST /api/admin/users/:userId/new-password            a login or an old client row; Admin
 *   POST /api/admin/psychologists/:psychologistId/new-password   Admin
 *   POST /api/people/:type/:id/new-password               staff and therapists; HR and Admin
 *     200 { success, data: { tempPassword, email } }
 *     403 HIGHER_ROLE        it would change a login above the caller's reach (utils/staffRoles
 *                            rolesInReach): this one, one tied to it, or one with the same email
 *     404 NOT_FOUND, 409 NO_LOGIN_EMAIL    no such account; no email to sign in with
 *     500 PASSWORD_NOT_SET   nothing changed, the old password still works
 */
const { A: AUDIT } = require('../utils/auditActions');
const auditLogger = require('../utils/auditLogger');
const { fail } = require('../utils/envelope');
const { successResponse } = require('../utils/helpers');
const logger = require('../utils/logger');
const { makePassword } = require('../utils/makePassword');
const { answeredBusy } = require('../utils/passwordHash');
const { rolesInReach } = require('../utils/staffRoles');
const passwords = require('../services/accountPasswords');

/** `say` adds what was saved before it (updatePsychologist). */
const HIGHER_ROLE = (res, say = (text) => text) => fail(res, 403, say('This person has a login with a higher role than you may change. Please ask Admin or the superadmin.'), 'HIGHER_ROLE');

const notWritten = (err) => logger.error({ event: 'auth.staff-change-not-audited', code: err && err.code }, 'Audit row of a staff change to a login not written');

/** Who changed whose way in, never the password or the address. */
const passwordSet = (req, { table, row }) => auditLogger.logRequest(req, AUDIT.ACCOUNT_PASSWORD_SET_BY_STAFF, 'authentication', row.id, { account: table }).catch(notWritten);
const emailChanged = (req, { table, row }) => auditLogger.logRequest(req, AUDIT.ACCOUNT_EMAIL_CHANGED_BY_STAFF, 'authentication', row.id, { account: table }).catch(notWritten);

/** The row the sign-in reads: a login whose email also is a therapist's opens the therapist. */
const signsInWith = async (account) => await passwords.findSignInAccount(account.row.email) || account;

/** Is a login in play that this caller may not change? Before anything is saved. */
const higherRole = async (req, account) => passwords.beyondReach(await signsInWith(account), rolesInReach(req.user));

async function setByStaff(req, given, password, place) {
  const account = await signsInWith(given);
  const set = await passwords.setPassword({ account, password, reason: 'password_set_by_staff', roles: rolesInReach(req.user), place });
  if (set.ok) await passwordSet(req, account);
  return set;
}

async function setEmailByStaff(req, account, email) {
  const set = await passwords.setEmail({ account, email, roles: rolesInReach(req.user) });
  if (set.ok) await emailChanged(req, account);
  return set;
}

const giveNewPassword = (table, idOf) => async (req, res) => {
  try {
    const id = idOf(req);
    const account = await passwords.accountById(table, id)
      || (table === 'users' ? await passwords.accountById('clients', id) : null);
    if (!account || (account.table === 'clients' && account.row.user_id)) return fail(res, 404, 'Account not found', 'NOT_FOUND');
    if (!String(account.row.email || '').trim()) return fail(res, 409, 'This account has no email to sign in with. Add one first.', 'NO_LOGIN_EMAIL');

    if (await higherRole(req, account)) return HIGHER_ROLE(res);

    const tempPassword = makePassword();
    const set = await setByStaff(req, account, tempPassword);
    if (set.reason === 'role') return HIGHER_ROLE(res);
    if (!set.ok) return fail(res, 500, 'The new password could not be set. The old one still works.', 'PASSWORD_NOT_SET');
    res.set('Cache-Control', 'no-store');
    return res.json(successResponse({ tempPassword, email: account.row.email }, 'New password set'));
  } catch (err) {
    if (answeredBusy(err, res)) return undefined;
    logger.error({ event: 'auth.staff-password-failed', code: err && err.code }, 'New password by staff failed');
    return fail(res, 500, 'The new password could not be set. The old one still works.', 'PASSWORD_NOT_SET');
  }
};

module.exports = {
  giveUserPassword: giveNewPassword('users', (req) => req.params.userId),
  giveTherapistPassword: giveNewPassword('psychologists', (req) => req.params.psychologistId),
  giveNewPassword,
  setByStaff,
  setEmailByStaff,
  higherRole,
  HIGHER_ROLE,
};
