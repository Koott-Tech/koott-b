/**
 * Every action koott-b writes to the audit log, in one list (story 13.4b; AD-20). Each is
 * marked with its AD-20 protected class, or null for a general entry. The audit-log cleanup
 * (jobs/auditLogsCleanupJob.js) keeps general entries AUDIT_LOG_RETENTION_DAYS (default 30)
 * and protected ones AUDIT_LOG_PROTECTED_RETENTION_DAYS (default 365).
 *
 *   const { A } = require('../utils/auditActions');
 *   auditLogger.logAction({ ..., action: A.FINANCE_EXPENSE_CREATED, ... });
 *   auditLogger.logRequest(req, A.UPDATE_USER_ROLE, 'user', id, details);
 *   logAccess(req, { action: 'viewed', ... })   // record-of-access verbs: RECORD_VERBS
 *
 *   A                  { KEY: 'stored action name' } for every action
 *   ACTIONS            { 'stored action name': class | null }
 *   PROTECTED_ACTIONS  the stored names whose class is not null (the cleanup's filter)
 *   CLASSES            the AD-20 protected classes
 *   RECORD_VERBS       { verb: 'RECORD_<VERB>' } for utils/accessLog
 *   isKnown(name), classOf(name), isProtected(name)
 *
 * A new audit write adds its action here first; a test scans every audit write and fails on a
 * free-text or unknown name. Story 11.1 added the reads of clinical data (written through
 * utils/clinicalReadAudit). A read entry records who, which record and when, never the
 * clinical content.
 */

/** AD-20's protected classes (user, 2026-12-08). */
const CLASSES = Object.freeze({
  BOOKING: 'booking', // booking and session changes
  ACCESS: 'access', // role and access changes
  CLINICAL_READ: 'clinical-read', // reads of clinical data
  MONEY: 'money',
  SIGN_IN: 'sign-in', // sign-in and account security
  PERSONAL_DATA: 'personal-data', // personal-data lifecycle
  SETTINGS: 'settings', // settings that change behaviour
});

const C = CLASSES;
const GENERAL = null;

// [key, stored name, class]. The stored name is what audit_logs.action holds; it never
// changes once written, or the cleanup and the history readers lose the old rows.
const LIST = [
  // ── Record of access (utils/accessLog: RECORD_<verb>, with resource client | lead |
  //    session | staff | assessment_session) ──
  // Booking and session changes are RECORD_CHANGED rows on resource 'session' (status,
  // therapist, date, time; transfers, cancels, no-shows, reverts), as are role changes
  // ('staff') and staff edits of a client's details ('client'): all protected.
  ['RECORD_CHANGED', 'RECORD_CHANGED', C.BOOKING],
  // Who opened a client's record, drawer, timeline or a session: protected with the reads of
  // clinical data, so "who opened this client" can be answered for a year.
  ['RECORD_VIEWED', 'RECORD_VIEWED', C.CLINICAL_READ],
  ['RECORD_CREATED', 'RECORD_CREATED', GENERAL], // a lead created
  ['RECORD_CONVERTED', 'RECORD_CONVERTED', GENERAL], // a lead converted to a client

  // ── Booking changes written by the old backend (koott-backend 1b0351b's seven protected
  //    actions). koott-b does not write these; they are kept here so that, once the worker
  //    runs against production's database, its existing rows keep their 365 days. ──
  ['WIX_BOOKING_RESCHEDULED', 'WIX_BOOKING_RESCHEDULED', C.BOOKING],
  ['WIX_BOOKING_TRANSFERRED', 'WIX_BOOKING_TRANSFERRED', C.BOOKING],
  ['WIX_BOOKING_EDITED', 'WIX_BOOKING_EDITED', C.BOOKING],
  ['SESSION_UPDATED', 'SESSION_UPDATED', C.BOOKING],
  ['SESSION_RESCHEDULED', 'SESSION_RESCHEDULED', C.BOOKING],
  ['SESSION_DELETED', 'SESSION_DELETED', C.BOOKING],
  ['SESSION_CANCELLED', 'SESSION_CANCELLED', C.BOOKING],
  ['PACKAGE_CONFIRMED_SEPARATE', 'PACKAGE_CONFIRMED_SEPARATE', C.BOOKING], // staff said that an old session is a package of its own (story 5.3)
  ['WHATSAPP_SENT_AGAIN', 'WHATSAPP_SENT_AGAIN', C.BOOKING], // staff sent a session's WhatsApp message once more (story 7.3)

  // ── Reads of clinical data (story 11.1; AD-20): someone outside the care opened a record.
  //    Details name the record (conversation, client, session, alert list) and counts only:
  //    never message text, summaries, notes, reports or alert text (utils/clinicalReadAudit). ──
  ['CONVERSATION_MESSAGES_READ', 'CONVERSATION_MESSAGES_READ', C.CLINICAL_READ], // an admin / superadmin read a therapy chat
  ['CLIENT_SESSION_HISTORY_READ', 'CLIENT_SESSION_HISTORY_READ', C.CLINICAL_READ], // a client's completed-session history
  ['PRIVATE_NOTES_UNLOCKED', 'PRIVATE_NOTES_UNLOCKED', C.CLINICAL_READ], // a therapist's notes password checked (15 min)
  ['PRIVATE_NOTES_READ', 'PRIVATE_NOTES_READ', C.CLINICAL_READ], // one session's private notes read
  ['SAFETY_ALERTS_READ', 'SAFETY_ALERTS_READ', C.CLINICAL_READ], // the safety alert list (JSON or CSV)
  ['SESSION_ATTACHMENT_OPENED', 'SESSION_ATTACHMENT_OPENED', C.CLINICAL_READ], // GET /api/files/session-attachments/:key (story 11.2)

  ['PAYMENT_PROOF_OPENED', 'PAYMENT_PROOF_OPENED', C.PERSONAL_DATA], // GET /api/files/manual-bookings/:key: payment proofs opened (story 11.2)

  // ── Role and access ──
  ['UPDATE_USER_ROLE', 'UPDATE_USER_ROLE', C.ACCESS],
  ['DEACTIVATE_USER', 'DEACTIVATE_USER', C.ACCESS],
  ['CREATE_ADMIN', 'CREATE_ADMIN', C.ACCESS],
  ['DELETE_USER', 'DELETE_USER', C.ACCESS],

  // ── Sign-in and account security ──
  ['LOGIN_SUCCESS', 'LOGIN_SUCCESS', C.SIGN_IN],
  ['LOGIN_FAILED', 'LOGIN_FAILED', C.SIGN_IN],
  ['SESSION_CREATION_FAILED', 'SESSION_CREATION_FAILED', C.SIGN_IN], // a login session could not be issued
  ['REQUEST_SIGNATURE_INVALID', 'REQUEST_SIGNATURE_INVALID', C.SIGN_IN],
  // sessions ended on the server (story 10.2): logout (scope 'this'), or every session of the
  // user (scope 'all': logout everywhere, password change, password reset); details name the
  // reason and scope, never a token
  ['SESSIONS_REVOKED', 'SESSIONS_REVOKED', C.SIGN_IN],
  // staff gave an account a new password, or changed the email it signs in with (story 5.10);
  // details name the kind of account, never the password or the address
  ['ACCOUNT_PASSWORD_SET_BY_STAFF', 'ACCOUNT_PASSWORD_SET_BY_STAFF', C.SIGN_IN],
  ['ACCOUNT_EMAIL_CHANGED_BY_STAFF', 'ACCOUNT_EMAIL_CHANGED_BY_STAFF', C.SIGN_IN],
  // the company Google (Meet) account connected or changed: an admin connected the company
  // Meet or calendar account (routes/oauth.js, story 10.1); details name the account, never a token
  ['COMPANY_GOOGLE_ACCOUNT_CONNECTED', 'COMPANY_GOOGLE_ACCOUNT_CONNECTED', C.SIGN_IN],

  // ── Money: payouts, commissions, and every change to the books ──
  ['FINANCE_PAYOUT_PROCESSED', 'FINANCE_PAYOUT_PROCESSED', C.MONEY],
  ['FINANCE_PAYOUT_MARKED_PAID', 'FINANCE_PAYOUT_MARKED_PAID', C.MONEY],
  ['FINANCE_COMMISSION_UPDATED', 'FINANCE_COMMISSION_UPDATED', C.MONEY],
  // the couple's rate for a couple's single session booked on the site, turned on or off; details: { on, from }
  ['FINANCE_COUPLE_RATE_CHANGED', 'FINANCE_COUPLE_RATE_CHANGED', C.MONEY],
  ['SESSION_COMMISSION_UPDATED', 'SESSION_COMMISSION_UPDATED', C.MONEY],
  // staff recorded a cash payment for a client's reserved assessment (story 12.1; POST
  // /api/payment/cash): details name the assessment session, client, therapist and amount
  ['CASH_PAYMENT_RECORDED', 'CASH_PAYMENT_RECORDED', C.MONEY],
  // Razorpay told of a refund that no refund request here knows (made in its dashboard); the
  // resource is Razorpay's payment id, details name the refund, its amount and state (utils/priceBack.js)
  ['REFUND_OUTSIDE_SEEN', 'REFUND_OUTSIDE_SEEN', C.MONEY],
  ['FINANCE_EXPENSE_CREATED', 'FINANCE_EXPENSE_CREATED', C.MONEY],
  ['FINANCE_EXPENSE_APPROVED', 'FINANCE_EXPENSE_APPROVED', C.MONEY],
  ['FINANCE_EXPENSE_UPDATED', 'FINANCE_EXPENSE_UPDATED', C.MONEY],
  ['FINANCE_EXPENSE_DELETED', 'FINANCE_EXPENSE_DELETED', C.MONEY],
  ['FINANCE_EXPENSE_CATEGORY_CREATED', 'FINANCE_EXPENSE_CATEGORY_CREATED', C.MONEY],
  ['FINANCE_INCOME_CREATED', 'FINANCE_INCOME_CREATED', C.MONEY],
  ['FINANCE_INCOME_UPDATED', 'FINANCE_INCOME_UPDATED', C.MONEY],
  ['FINANCE_INCOME_DELETED', 'FINANCE_INCOME_DELETED', C.MONEY],
  ['FINANCE_INCOME_SOURCE_CREATED', 'FINANCE_INCOME_SOURCE_CREATED', C.MONEY],
  ['FINANCE_SALARY_EMPLOYEE_SAVED', 'FINANCE_SALARY_EMPLOYEE_SAVED', C.MONEY],
  // the plans Koott sells (story 8.1; /api/admin/plans): details name the plan (id, slug, name)
  // and each field changed with its old and new value (price included); the entry names who
  ['PLAN_CREATED', 'PLAN_CREATED', C.MONEY],
  ['PLAN_UPDATED', 'PLAN_UPDATED', C.MONEY],
  ['PLAN_RETIRED', 'PLAN_RETIRED', C.MONEY],

  // ── Settings that change behaviour ──
  ['SYSTEM_MAINTENANCE', 'SYSTEM_MAINTENANCE', C.SETTINGS],

  // ── General: dashboards opened, receipts sent, site content ──
  ['FINANCE_DASHBOARD_VIEWED', 'FINANCE_DASHBOARD_VIEWED', GENERAL],
  ['FINANCE_DOCTOR_PAYOUTS_VIEWED', 'FINANCE_DOCTOR_PAYOUTS_VIEWED', GENERAL],
  ['FINANCE_SESSIONS_VIEWED', 'FINANCE_SESSIONS_VIEWED', GENERAL],
  ['FINANCE_SESSION_DETAILS_VIEWED', 'FINANCE_SESSION_DETAILS_VIEWED', GENERAL],
  ['FINANCE_REVENUE_VIEWED', 'FINANCE_REVENUE_VIEWED', GENERAL],
  ['FINANCE_EXPENSES_VIEWED', 'FINANCE_EXPENSES_VIEWED', GENERAL],
  ['FINANCE_COMMISSIONS_VIEWED', 'FINANCE_COMMISSIONS_VIEWED', GENERAL],
  ['FINANCE_PENDING_PAYOUTS_VIEWED', 'FINANCE_PENDING_PAYOUTS_VIEWED', GENERAL],
  ['FINANCE_INCOME_VIEWED', 'FINANCE_INCOME_VIEWED', GENERAL],
  ['FINANCE_PAYOUTS_VIEWED', 'FINANCE_PAYOUTS_VIEWED', GENERAL],
  ['FINANCE_PAYOUT_DETAILS_VIEWED', 'FINANCE_PAYOUT_DETAILS_VIEWED', GENERAL],
  ['FINANCE_FREE_ASSESSMENTS_VIEWED', 'FINANCE_FREE_ASSESSMENTS_VIEWED', GENERAL],
  ['FINANCE_RECEIPT_EMAIL_SENT', 'FINANCE_RECEIPT_EMAIL_SENT', GENERAL],
  ['MARKETING_DASHBOARD_OPENED', 'MARKETING_DASHBOARD_OPENED', GENERAL],
  ['CMS_PAGE_SEO_UPDATED', 'cms.page.seo_updated', GENERAL],
  ['CMS_PAGE_PUBLISHED', 'cms.page.published', GENERAL],
  // the curated reviews on the public site (story 3.13; /api/admin/reviews): details name the
  // review (id, initials) and each field changed with its old and new value; a deletion keeps
  // what the review said. Initials only: no person is named.
  ['REVIEW_CREATED', 'REVIEW_CREATED', GENERAL],
  ['REVIEW_UPDATED', 'REVIEW_UPDATED', GENERAL],
  ['REVIEW_DELETED', 'REVIEW_DELETED', GENERAL],
];

const A = Object.freeze(Object.fromEntries(LIST.map(([key, name]) => [key, name])));
const ACTIONS = Object.freeze(Object.fromEntries(LIST.map(([, name, cls]) => [name, cls])));
const PROTECTED_ACTIONS = Object.freeze(LIST.filter(([, , cls]) => cls).map(([, name]) => name));

/** utils/accessLog's verbs and the action each writes. */
const RECORD_VERBS = Object.freeze({
  viewed: A.RECORD_VIEWED,
  changed: A.RECORD_CHANGED,
  created: A.RECORD_CREATED,
  converted: A.RECORD_CONVERTED,
});

const isKnown = (name) => Object.prototype.hasOwnProperty.call(ACTIONS, name);
const classOf = (name) => (isKnown(name) ? ACTIONS[name] : undefined);
const isProtected = (name) => Boolean(classOf(name));

module.exports = { A, ACTIONS, PROTECTED_ACTIONS, CLASSES, RECORD_VERBS, isKnown, classOf, isProtected };
