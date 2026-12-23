const AUDIT = require('../utils/auditActions').A; // every audit action, one list (AD-20)
const env = require('../config/env');
const { supabaseAdmin } = require('../config/supabase');
const { fail, publicMessage } = require('../utils/envelope');
const { UUID_RE } = require('../utils/staffRoles');
const { successResponse, errorResponse } = require('../utils/helpers');
const {
  computeSessionDoctorWallet, isPackageSessionLike, isCoupleSession, markCoupleSessions, isPaidCommission, NOT_ASSESSMENT, MANUAL_COMMISSION_EDIT_TAG,
} = require('../utils/sessionCommission');
const { refuseChanged, nextStamp, whoWasPaid, refusePaidAmounts, ofTherapist, unchangedSince } = require('../utils/settledSession');

/** Cancelled or given back: no share for anyone. */
const VOID_STATUSES = ['cancelled', 'canceled', 'refunded', 'deleted'];
const isVoid = (s) => VOID_STATUSES.includes(String(s.status || '').toLowerCase());
/** A session's amount and shares on a row: its own part, or its price and no shares when it was given back. */
const shownLine = (money, s) => (isVoid(s) ? { amount: parseFloat(s.price ?? s.amount ?? 0) || 0, therapist: 0, koott: 0 } : money.line(s));
const { paymentsForSessions, applyPaymentChannel, feeOf } = require('../utils/paymentChannel');
const { fetchAll, fetchWindow } = require('../utils/fetchAll');
const { isMissing } = require('../utils/schemaReady');
const { isUnknownColumn } = require('../utils/optionalColumns');
const { istMonth, lastDayOfMonthYmd } = require('../utils/istDate');
const { early, late } = require('../utils/queryOverlap');
const {
  PAYABLE_STATUSES, NOT_DUE_STATUSES, isPayable, loadSessionMoney, loadRates, loadHistory, rowCounts, withPaidSessions, rowsFor, r2, num,
} = require('../services/financeMoney');
const { buildDashboard } = require('../services/financeDashboard');
const { listPending, listSettled, markPaid } = require('../services/payouts');
/** TDS deducted from every therapist payout (fixed by the company). */
const PAYOUT_TDS_PERCENT = 10;
const auditLogger = require('../utils/auditLogger');
const {
  getSessionBookingCreatedAtIso,
  getSessionBookingCreatedIstDateString,
} = require('../utils/sessionBookingCreatedAt');

/** IST calendar YYYY-MM-DD from API/query → inclusive timestamptz window on booking_created_at. */
const IST_DAY_START_SUFFIX = 'T00:00:00.000+05:30';
const IST_DAY_END_SUFFIX = 'T23:59:59.999+05:30';
const { getBookingTimeColumnKey, appendBookingTimeSelectFragment } = require('../utils/sessionsBookingTimeColumn');

const { searchTerm, ilikeAny, likeLiteral } = require('../utils/searchTerm');
/** One page of a list, also when the page asked for is larger than the 1,000 rows of one read. */
/** An id the database could not even look up. It answers 400; the database would fail with 500. */
const notAnId = (id) => !UUID_RE.test(String(id ?? ''));
const refuseId = (res) => fail(res, 400, 'That id is not valid.');

/** Who a settled session was paid to, when it is under another therapist now; else null. */
const paidTo = (session, commission, therapists) => {
  const id = isPaidCommission(commission) ? commission.psychologist_id : null;
  if (!id || id === session.psychologist_id) return null;
  const p = therapists.get(id);
  return { id, first_name: p?.first_name || null, last_name: p?.last_name || null };
};

const readWindow = (makeQuery, offset, limit) => fetchWindow(makeQuery, offset, limit)
  .then(({ rows, count }) => ({ data: rows, error: null, count }), (error) => ({ data: null, error, count: null }));

/** 'December 2026' */
const monthName = (year, month) => new Date(Date.UTC(year, month - 1, 1))
  .toLocaleDateString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' });

const FINANCE_EXPENSE_SELECT = [
  'id',
  'date',
  'created_at',
  'category',
  'custom_category',
  'description',
  'amount',
  'payment_method',
  'vendor_supplier',
  'receipt_url',
  'reference_number',
  'notes',
  'approval_status',
  'status',
  'approved_by',
  'approved_at',
  'updated_at',
  'is_recurring',
  'recurring_frequency',
  'expense_type',
  'subscription_id',
].join(', ');

const FINANCE_EXPENSE_LEGACY_SELECT = [
  'id',
  'created_at',
  'category',
  'custom_category',
  'description',
  'amount',
  'payment_method',
  'vendor_supplier',
  'receipt_url',
  'reference_number',
  'notes',
  'status',
  'approved_by',
  'approved_at',
  'updated_at',
  'is_recurring',
  'recurring_frequency',
  'expense_type',
  'subscription_id',
].join(', ');

const FINANCE_INCOME_SELECT = [
  'id',
  'date',
  'created_at',
  'income_source',
  'description',
  'amount',
  'payment_method',
  'reference_number',
  'notes',
  'updated_at',
].join(', ');

const FINANCE_INCOME_LEGACY_SELECT = [
  'id',
  'created_at',
  'income_source',
  'description',
  'amount',
  'payment_method',
  'reference_number',
  'notes',
  'updated_at',
].join(', ');

const FINANCE_DOCTOR_COMMISSION_SELECT = [
  'id',
  'psychologist_id',
  'commission_amount_individual',
  'commission_amount_package',
  'commission_percentage',
  'commission_amounts',
  'doctor_commission_first_session',
  'doctor_commission_followup',
  'doctor_commission_individual',
  'doctor_commission_first_session_package',
  'doctor_commission_followup_package',
  'doctor_commission_packages',
  'is_active',
  'effective_from',
  'notes',
  'created_at',
  'updated_at',
].join(', ');

const FINANCE_PAYMENT_SELECT = [
  'id',
  'transaction_id',
  'razorpay_order_id',
  'razorpay_payment_id',
  'amount',
  'currency',
  'status',
  'payment_method',
  'completed_at',
  'created_at',
  'receipt_url',
  'reference_number',
  'notes',
  'razorpay_params',
  'razorpay_response',
].join(', ');

const FINANCE_RECEIPT_SELECT = [
  'receipt_number',
  'receipt_number_long',
  'receipt_url',
  'file_path',
  'file_url',
  'created_at',
].join(', ');

const FINANCE_CATEGORY_SELECT = 'id, name, description, is_active, created_at, updated_at';
const FINANCE_INCOME_SOURCE_SELECT = 'id, name, description, is_auto_calculated, is_active, created_at, updated_at';


const DEFAULT_SALARY_EMPLOYEES = [
  { employee_id: 'KT001', name: 'ATHULYA O', email: 'koott.athulya@gmail.com', designation: 'CARE MANAGER / PSYCHOLOGIST', location: 'Calicut, India' },
  { employee_id: 'KT002', name: 'JISHNULAL M', email: 'Jishnulal954@gmail.com', designation: 'TEAM MARKETING', location: 'Calicut, India' },
  { employee_id: 'KT003', name: 'DR. ASWATHI PR', email: 'dr.aswathi.raman.koott@gmail.com', designation: 'CHIEF PSYCHOLOGIST', location: 'Calicut, India' },
  { employee_id: 'KT004', name: 'IRENE CHERIAN', email: 'irene.Koott@gmail.com', designation: 'CONSULTANT PSYCHOLOGIST', location: 'Calicut, India' },
  { employee_id: 'KT005', name: 'SHUHAIMA KATTI', email: 'shuhaima.koott@gmail.com', designation: 'CONSULTANT PSYCHOLOGIST', location: 'Calicut, India' },
  { employee_id: 'KT006', name: 'SHINAS KD', email: 'Shinaschungam@mail.com', designation: 'MARKETING TEAM', location: 'Calicut, India' },
  { employee_id: 'KT007', name: 'FAISAL VP', email: 'faisal@koott.in', designation: 'CEO / FOUNDER', location: 'Calicut, India' },
  { employee_id: 'KT008', name: 'LIANA SAMEER', email: 'liana.koott@gmail.com', designation: 'CONSULTANT PSYCHOLOGIST', location: 'Calicut, India' },
  { employee_id: 'KT009', name: 'ABHISHEK R', email: 'abhishekravi063@gmail.com', designation: 'DEVELOPER TEAM', location: 'Calicut, India' },
  { employee_id: 'KT0010', name: 'SIMSARUL HAQUE', email: 'simsar280108@gmail.com', designation: 'GROUP ACCOUNTANT', location: 'Calicut, India' },
  { employee_id: 'KT0011', name: 'SREERAG BABU', email: 'sreerag.koott@gmail.com', designation: 'CONSULTANT PSYCHOLOGIST', location: 'Calicut, India' },
  { employee_id: 'KT0012', name: 'AISWARYA', email: 'aiswaryasanthosh801@gamil.com', designation: 'TEAM MARKETING', location: 'Calicut, India' },
  { employee_id: 'KT0013', name: 'SREEDEVI V V', email: 'Sreedevi.koott@gmail.com', designation: 'TEAM OPERATION', location: 'Calicut, India' },
  { employee_id: 'KT0014', name: 'RAHNAS FATHIMA', email: 'rahnaskoott@gmail.com', designation: 'TEAM OPERATION', location: 'Calicut, India' },
  { employee_id: 'KT0015', name: 'SREELAKSHMI N', email: 'sreelakshmi.koott@gmail.com', designation: 'CONSULTANT PSYCHOLOGIST', location: 'Calicut, India' },
  { employee_id: 'KT0016', name: 'SIKHA K', email: 'sikha.koott@gmail.com', designation: 'TEAM OPERATION', location: 'Calicut, India' },
];

const mapSalaryEmployeeForApi = (row) => ({
  id: row.id || null,
  employeeId: row.employee_id || row.employeeId || '',
  name: row.name || '',
  email: row.email || '',
  designation: row.designation || '',
  location: row.location || 'Calicut, India',
});

// The one HTML escaper (story 12.2, requirement 5).
const { escapeHtml } = require('../utils/escapeHtml');

function sanitizeReceiptFileName(value = 'koott-receipt.pdf') {
  const cleaned = String(value || 'koott-receipt.pdf')
    .replace(/[^\w.\-() ]+/g, '-')
    .replace(/\s+/g, '-')
    .slice(0, 120);
  return cleaned.toLowerCase().endsWith('.pdf') ? cleaned : `${cleaned || 'koott-receipt'}.pdf`;
}

/**
 * Finance Controller
 * Handles all finance-related operations with security protection
 */

// ============================================
// DASHBOARD & OVERVIEW
// ============================================

/**
 * Get Finance Dashboard Data
 * GET /api/finance/dashboard — the figures: services/financeDashboard.js. A read that fails
 * answers 500, never a lower total.
 */
const getDashboard = async (req, res) => {
  try {
    const userRole = req.user.role;

    if (!['finance', 'admin', 'superadmin'].includes(userRole)) {
      return res.status(403).json(
        errorResponse('Access denied. Finance role required.')
      );
    }

    const { dateFrom, dateTo, includeCharts, allTime } = req.query;
    const isTrue = (value) => String(value || '').toLowerCase() === 'true';
    const data = await buildDashboard({ dateFrom, dateTo, allTime: isTrue(allTime), includeCharts: isTrue(includeCharts) });

    /* not awaited: the reply does not depend on it */ auditLogger.logAction({
      userId: req.user.id,
      userEmail: req.user.email,
      userRole,
      action: AUDIT.FINANCE_DASHBOARD_VIEWED,
      resource: 'finance_dashboard',
      endpoint: '/api/finance/dashboard',
      method: 'GET',
      ip: req.ip,
      userAgent: req.headers['user-agent']
    }).catch(err => console.error('Audit log error:', err));

    res.json(successResponse(data, 'Dashboard data fetched successfully'));

  } catch (error) {
    console.error('Finance dashboard error:', error);
    res.status(500).json(
      errorResponse(`Internal server error while fetching dashboard data`)
    );
  }
};

/**
 * Get Doctor-Level Payouts
 * GET /api/finance/payouts/doctors
 *   status=completed       what has been paid, by the session's date (the Completed tab)
 *   listOnly=true          totals per therapist; session_details stays empty
 *   psychologistId         one therapist only
 */
const getDoctorPayouts = async (req, res) => {
  try {
    const userRole = req.user.role;

    if (!['finance', 'admin', 'superadmin'].includes(userRole)) {
      return res.status(403).json(
        errorResponse('Access denied. Finance role required.')
      );
    }

    const { dateFrom, dateTo, status } = req.query; // status: 'pending' or 'completed'
    const psychologistId = req.query.psychologistId || req.query.psychologist_id || null;
    if (psychologistId && notAnId(psychologistId)) return refuseId(res);
    const payouts = await listSettled({
      from: dateFrom,
      to: dateTo,
      status,
      psychologistId,
      listOnly: String(req.query.listOnly ?? 'false').toLowerCase() === 'true',
    });

    /* not awaited: the reply does not depend on it */ auditLogger.logAction({
      userId: req.user.id,
      userEmail: req.user.email,
      userRole,
      action: AUDIT.FINANCE_DOCTOR_PAYOUTS_VIEWED,
      resource: 'payouts',
      endpoint: '/api/finance/payouts/doctors',
      method: 'GET',
      ip: req.ip,
      userAgent: req.headers['user-agent']
    }).catch(err => console.error('Audit log error:', err));

    res.json(successResponse({ payouts }, 'Doctor payouts fetched successfully'));

  } catch (error) {
    console.error('Get doctor payouts error:', error);
    res.status(500).json(
      errorResponse('Internal server error while fetching doctor payouts')
    );
  }
};

// ============================================
// SESSIONS MANAGEMENT
// ============================================

/**
 * Get All Sessions with Filters
 * GET /api/finance/sessions
 */
const getSessions = async (req, res) => {
  try {
    const userRole = req.user.role;

    if (!['finance', 'admin', 'superadmin'].includes(userRole)) {
      return res.status(403).json(
        errorResponse('Access denied. Finance role required.')
      );
    }

    const bookingTimeCol = await getBookingTimeColumnKey(supabaseAdmin, { strict: true });
    const sessBcf = appendBookingTimeSelectFragment(bookingTimeCol);

    const {
      dateFrom,
      dateTo,
      dateBasis = 'scheduled',
      includeUnpaid = 'false',
      psychologistId,
      status,
      page = 1,
      limit = 50,
      search
    } = req.query;
    if (psychologistId && notAnId(psychologistId)) return refuseId(res);
    const normalizedDateBasis = String(dateBasis || 'scheduled').toLowerCase() === 'booked' ? 'booked' : 'scheduled';
    const shouldIncludeUnpaid = String(includeUnpaid || 'false').toLowerCase() === 'true';

    const buildQuery = () => {
      // Exclude free assessments. Finance sessions can optionally include unpaid rows
      // so the page can mirror the admin booking list when needed.
      let query = supabaseAdmin
        .from('sessions')
        .select(`
        id,
        created_at,
        ${sessBcf}
        scheduled_date,
        scheduled_time,
        price,
        status,
        payment_id,
        psychologist_id,
        client_id,
        session_type,
        source,
        package_session_number,
        session_count,
        package_id,
        package_group_id,
        payment_verified,
        payment_verified_at
      `)
        .or(NOT_ASSESSMENT);

      if (!shouldIncludeUnpaid) {
        // Include paid sessions OR manual/plan-credit sessions (price > 0, no payment_id)
        // Also include ₹0 package follow-ups (they belong to a paid package) so a package's
        // later sessions show alongside its paid first session.
        query = query.or('payment_id.not.is.null,source.eq.admin_manual,price.gt.0,package_group_id.not.is.null');
      }

      // Apply date filter. A session belongs to a month if
      // it was either SCHEDULED in that month OR BOOKED in that month (OR-union). So a
      // July-booked / August-scheduled session shows under BOTH July AND August — otherwise the
      // 'booked' basis hides August-scheduled bookings from the August view (they were booked in
      // July), leaving the current month nearly empty. Applied whenever a full range is given.
      if (dateFrom && dateTo) {
        query = query.or(
          `and(scheduled_date.gte.${dateFrom},scheduled_date.lte.${dateTo}),` +
          `and(${bookingTimeCol}.gte.${dateFrom}${IST_DAY_START_SUFFIX},${bookingTimeCol}.lte.${dateTo}${IST_DAY_END_SUFFIX})`
        );
      } else if (dateFrom) {
        if (normalizedDateBasis === 'booked') query = query.gte(bookingTimeCol, `${dateFrom}${IST_DAY_START_SUFFIX}`);
        else query = query.gte('scheduled_date', dateFrom);
      } else if (dateTo) {
        if (normalizedDateBasis === 'booked') query = query.lte(bookingTimeCol, `${dateTo}${IST_DAY_END_SUFFIX}`);
        else query = query.lte('scheduled_date', dateTo);
      }
      if (psychologistId) query = query.eq('psychologist_id', psychologistId);
      if (status) query = query.eq('status', status);
      // Filter and paginate in memory so totals match the rows actually shown.
      return query
        .order(normalizedDateBasis === 'booked' ? bookingTimeCol : 'scheduled_date', { ascending: false })
        .order('id');
    };
    const sessions = (await fetchAll(buildQuery)).filter((s) => s.session_type !== 'free_assessment');

    const safePage = Math.max(1, parseInt(page, 10) || 1);
    const safeLimit = Math.max(1, parseInt(limit, 10) || 50);

    // Payment proof image for the manual booking approval popup, and whether each payment went
    // through; names for the search.
    const [payments, psychologists, clients] = await Promise.all([
      rowsFor('payments', 'id, status, receipt_url', 'id', sessions.map((s) => s.payment_id)),
      rowsFor('psychologists', 'id, first_name, last_name', 'id', sessions.map((s) => s.psychologist_id)),
      rowsFor('clients', 'id, first_name, last_name, child_name, email, phone_number', 'id', sessions.map((s) => s.client_id)),
    ]);
    const byId = (rows) => new Map(rows.map((row) => [row.id, row]));
    const paymentById = byId(payments.filter((p) => ['paid', 'success', 'completed', 'cash'].includes(p.status)));
    const psychologistById = byId(psychologists);
    const clientById = byId(clients);

    // A session with no `payments` row still counts as PAID when it is an admin-recorded
    // booking with a real price, or a ₹0 package follow-up belonging to an already-paid
    // package. Without this, every later session of a package silently vanishes from the
    // finance list even though its package was paid for up front.
    const isPaidWithoutPaymentRow = (s) => {
      if (Number(s.price) > 0) return true;
      if (s.package_group_id || s.package_id || Number(s.session_count) > 1) return true;
      return false;
    };

    // Search: session id, therapist or client.
    const wanted = String(search || '').toLowerCase();
    const matches = (s) => {
      if (!wanted) return true;
      const name = (person) => `${person?.first_name || ''} ${person?.last_name || ''}`.toLowerCase();
      return String(s.id).toLowerCase().includes(wanted)
        || name(psychologistById.get(s.psychologist_id)).includes(wanted)
        || name(clientById.get(s.client_id)).includes(wanted);
    };
    const visible = sessions.filter((s) => (shouldIncludeUnpaid || paymentById.has(s.payment_id) || isPaidWithoutPaymentRow(s)) && matches(s));

    const shown = visible.slice((safePage - 1) * safeLimit, safePage * safeLimit);
    // For the rows on this page: the ledger, how each was paid (Razorpay keeps a fee) and couples.
    const [history, payInfo] = await Promise.all([
      loadHistory(shown),
      paymentsForSessions(shown),
      markCoupleSessions(supabaseAdmin, shown),
    ]);

    const payees = byId(await rowsFor('psychologists', 'id, first_name, last_name', 'id', shown.map((s) => history.get(s.id)?.psychologist_id)));

    const paginatedSessions = shown.map((session) => {
      const commission = rowCounts(session, history.get(session.id)) ? history.get(session.id) : null;
      const psychologist = psychologistById.get(session.psychologist_id);
      const client = clientById.get(session.client_id);
      const recorded = Number(commission?.commission_amount) || 0;
      // An old row can give Koott more than the whole amount: it gets the amount, as on every screen.
      const koott = Number(commission?.session_amount) > 0 ? Math.min(recorded, Number(commission.session_amount)) : recorded;
      return {
        ...session,
        booking_created_at: getSessionBookingCreatedAtIso(session),
        // Map backend fields to frontend expected fields
        session_date: session.scheduled_date,
        amount: session.price,
        session_type: session.session_type || 'Individual', // Default to Individual if not set
        is_couple: isCoupleSession(session),
        psychologist: psychologist ? {
          id: psychologist.id,
          first_name: psychologist.first_name,
          last_name: psychologist.last_name,
        } : null,
        client: client ? {
          id: client.id,
          first_name: client.first_name,
          last_name: client.last_name,
          child_name: client.child_name,
          phone_number: client.phone_number || null,
          email: client.email || null,
          // Frontend reads client.user.email — nest it too.
          user: client.email ? { email: client.email } : undefined,
        } : null,
        commission_amount: koott,
        // What Koott keeps is its revenue on the session: no other cost is taken off here.
        company_revenue: koott,
        net_company_revenue: koott,
        commission_payment_status: commission?.payment_status || null,
        paid_to: paidTo(session, commission, payees),
        source: session.source || 'platform',
        // Payment proof image for manual booking approval popup
        receipt_url: paymentById.get(session.payment_id)?.receipt_url || null,
      };
    });
    applyPaymentChannel(paginatedSessions, payInfo);

    /* not awaited: the reply does not depend on it */ auditLogger.logAction({
      userId: req.user.id,
      userEmail: req.user.email,
      userRole,
      action: AUDIT.FINANCE_SESSIONS_VIEWED,
      resource: 'sessions',
      endpoint: '/api/finance/sessions',
      method: 'GET',
      details: { filters: req.query },
      ip: req.ip,
      userAgent: req.headers['user-agent']
    }).catch(err => console.error('Audit log error:', err));

    res.json(successResponse({
      sessions: paginatedSessions,
      filters: {
        dateBasis: normalizedDateBasis,
      },
      pagination: {
        page: safePage,
        limit: safeLimit,
        total: visible.length,
        totalPages: Math.max(1, Math.ceil(visible.length / safeLimit))
      }
    }, 'Sessions fetched successfully'));

  } catch (error) {
    console.error('Get sessions error:', error);
    res.status(500).json(
      errorResponse('Internal server error while fetching sessions')
    );
  }
};

/**
 * Get compact doctor booking list for Finance doctor card modal
 * GET /api/finance/doctors/:psychologistId/bookings
 */
/**
 * Full financial profile for ONE therapist.
 * GET /api/finance/doctors/:psychologistId/profile?dateFrom=&dateTo=&dateBasis=
 *
 * Returns every session with its money broken out (session amount, doctor commission,
 * company commission) plus payout status, and a summary. Uses computeSessionDoctorWallet —
 * the same source of truth the rest of finance uses — so the numbers reconcile.
 */
const buildDoctorFinanceProfilePayload = async (psychologistId, { dateFrom, dateTo, dateBasis = 'scheduled' } = {}) => {
    if (!psychologistId) {
      const err = new Error('psychologistId is required');
      err.statusCode = 400;
      throw err;
    }

    const basis = String(dateBasis || '').toLowerCase();
    const inPeriod = () => {
      let q = supabaseAdmin
        .from('sessions')
        .select('id, psychologist_id, scheduled_date, scheduled_time, status, session_type, session_count, package_id, package_group_id, package_session_number, price, amount, therapist_commission, client_id, source, payment_id, completion_date, created_at, booking_created_at')
        .or(NOT_ASSESSMENT);
      if (dateFrom && dateTo) {
        if (basis === 'booked') q = q.gte('booking_created_at', `${dateFrom}T00:00:00+05:30`).lte('booking_created_at', `${dateTo}T23:59:59.999+05:30`);
        else {
          const column = basis === 'completed' || basis === 'completion' ? 'completion_date' : 'scheduled_date';
          q = q.gte(column, dateFrom).lte(column, dateTo);
        }
      }
      return q.order('scheduled_date', { ascending: false }).order('id');
    };
    const [doctorRes, sessionRows] = await Promise.all([
      supabaseAdmin
        .from('psychologists')
        .select('id, first_name, last_name, email, phone, area_of_expertise, designation, created_at')
        .eq('id', psychologistId)
        .maybeSingle(),
      fetchAll(() => inPeriod().eq('psychologist_id', psychologistId))
        .then((own) => withPaidSessions(psychologistId, own, inPeriod)),
    ]);
    if (doctorRes.error) throw doctorRes.error;
    const doctor = doctorRes.data;
    if (!doctor) {
      const err = new Error('Therapist not found');
      err.statusCode = 404;
      throw err;
    }
    // A session counts for the therapist who was paid for it, also when it was moved since.
    const money = await loadSessionMoney(sessionRows);
    const sessions = sessionRows.filter((s) => s.session_type !== 'free_assessment' && money.countsFor(s, psychologistId))
      .sort((a, b) => String(b.scheduled_date || '').localeCompare(String(a.scheduled_date || '')) || String(a.id).localeCompare(String(b.id)));

    const readPayments = (columns) => rowsFor('payments', columns, 'id', sessions.map((s) => s.payment_id));
    const [clients, payments] = await Promise.all([
      rowsFor('clients', 'id, first_name, last_name, user_id, email', 'id', sessions.map((s) => s.client_id)),
      readPayments('id, status, receipt_url, razorpay_params').catch((error) => {
        if (!isMissing(error)) throw error;
        return readPayments('id, status, receipt_url');
      }),
    ]);
    // clients.email is usually empty: the address is on users.email.
    const users = await rowsFor('users', 'id, email', 'id', clients.filter((c) => !c.email).map((c) => c.user_id));
    const clientById = new Map(clients.map((c) => [c.id, c]));
    const userEmailById = new Map(users.map((u) => [u.id, u.email]));
    const paymentById = new Map(payments.map((p) => [p.id, p]));


    const rows = sessions.map((s) => {
      const ch = money.history(s);
      const status = String(s.status || '').toLowerCase();
      const isPackage = isPackageSessionLike(s);
      const isCouple = isCoupleSession(s);
      const isPackageFirstForClient = money.isPackageFirst(s);
      const rateIsFirstSession = money.isFirst(s);
      // Its own part of a package, as on the payout lists: the three add up, so saving a row as
      // it is shown changes nothing. The summary below goes by where the money came in.
      const line = shownLine(money, s);
      const c = clientById.get(s.client_id);
      const payment = s.payment_id ? paymentById.get(s.payment_id) : null;
      const paymentParams = typeof payment?.razorpay_params === 'string'
        ? (() => { try { return JSON.parse(payment.razorpay_params); } catch { return null; } })()
        : payment?.razorpay_params;
      const isAdminPayment = String(s.source || '').toLowerCase().includes('admin') ||
        !!payment?.receipt_url ||
        !!paymentParams?.notes?.admin_created ||
        !!paymentParams?.notes?.manual;
      const paymentSource = isAdminPayment ? 'admin' : (s.source || 'razorpay');
      return {
        session_id: s.id,
        order_id: s.payment_id || null,
        session_date: s.scheduled_date,
        session_time: s.scheduled_time,
        booked_at: s.booking_created_at || s.created_at,
        completion_date: s.completion_date,
        client_name: c ? `${c.first_name || ''} ${c.last_name || ''}`.trim() || '—' : '—',
        client_email: c?.email || userEmailById.get(c?.user_id) || null,
        client_id: s.client_id,
        session_type: s.session_type,
        package_label: Number(s.session_count) > 1 && s.package_session_number
          ? `${isCouple ? 'Couple ' : ''}Package ${s.package_session_number}/${s.session_count}`
          : (s.session_type || '—'),
        status: s.status,
        source: paymentSource,
        raw_source: s.source || null,
        payment_proof_url: payment?.receipt_url || null,
        is_first_session: money.isClientFirst(s),
        is_package: isPackage,
        is_couple: isCouple,
        is_package_first_for_client: isPackageFirstForClient,
        session_sequence: rateIsFirstSession ? 'first' : 'followup',
        session_sequence_label: rateIsFirstSession ? 'First' : 'Follow-up',
        package_session_number: s.package_session_number || null,
        session_count: s.session_count || null,
        session_amount: line.amount,
        doctor_amount: line.therapist,
        company_amount: line.koott,
        // Paid once settled. Until then a completed session or a no-show is due, one still to be
        // held is not yet due, and a cancelled or refunded one pays nothing.
        payout_status: isPaidCommission(ch) ? 'paid' : (isPayable(s) ? 'pending' : (NOT_DUE_STATUSES.includes(status) ? 'not_due' : 'void')),
        settled: !!ch,
      };
    });

    // A package is paid on one session, which carries its price and the whole of Koott's share, also
    // when the package is split across months (services/financeMoney.js).
    const counted = sessions.filter((s) => !isVoid(s));
    const sum = (arr, k) => r2(arr.reduce((t, r) => t + (Number(r[k]) || 0), 0));
    const completed = rows.filter((r) => String(r.status).toLowerCase() === 'completed');
    const paidRows = rows.filter((r) => r.payout_status === 'paid');
    const pendingRows = rows.filter((r) => r.payout_status === 'pending');
    const upcoming = rows.filter((r) => r.payout_status === 'not_due');

    return {
      doctor: {
        id: doctor.id,
        name: `${doctor.first_name || ''} ${doctor.last_name || ''}`.trim(),
        email: doctor.email,
        phone: doctor.phone,
        area_of_expertise: doctor.area_of_expertise,
        joined_at: doctor.created_at,
      },
      summary: {
        total_sessions: rows.length,
        completed_sessions: completed.length,
        no_show_sessions: rows.filter((r) => ['no_show', 'noshow'].includes(String(r.status).toLowerCase())).length,
        upcoming_sessions: upcoming.length,
        cancelled_sessions: rows.filter((r) => r.payout_status === 'void').length,
        gross_revenue: r2(sessions.reduce((t, s) => t + (parseFloat(s.price ?? s.amount ?? 0) || 0), 0)),
        doctor_earnings: sum(rows, 'doctor_amount'),
        company_earnings: r2(counted.reduce((t, s) => t + money.koott(s), 0)),
        payout_paid: sum(paidRows, 'doctor_amount'),
        payout_pending: sum(pendingRows, 'doctor_amount'),
        payout_not_due: sum(upcoming, 'doctor_amount'),
      },
      sessions: rows,
      filters: { dateFrom: dateFrom || null, dateTo: dateTo || null, dateBasis },
    };
};

const getDoctorFinanceProfile = async (req, res) => {
  try {
    const { psychologistId } = req.params;
    if (notAnId(psychologistId)) return refuseId(res);
    const { dateFrom, dateTo, dateBasis = 'scheduled' } = req.query;
    const payload = await buildDoctorFinanceProfilePayload(psychologistId, { dateFrom, dateTo, dateBasis });
    return res.json(successResponse(payload, 'Doctor finance profile fetched'));
  } catch (error) {
    console.error('getDoctorFinanceProfile error:', error);
    return res
      .status(error.statusCode || 500)
      .json(errorResponse(publicMessage(error, 'Internal server error while building doctor profile')));
  }
};

const getDoctorBookings = async (req, res) => {
  try {
    const userRole = req.user.role;
    const { psychologistId } = req.params;
    const { limit = 100, page = 1, dateFrom, dateTo, dateBasis = 'booked' } = req.query;

    if (!['finance', 'admin', 'superadmin'].includes(userRole)) {
      return res.status(403).json(
        errorResponse('Access denied. Finance role required.')
      );
    }
    if (!psychologistId) {
      return res.status(400).json(errorResponse('psychologistId is required'));
    }
    if (notAnId(psychologistId)) return refuseId(res);

    const docBookingTimeCol = await getBookingTimeColumnKey(supabaseAdmin, { strict: true });
    const docSelBcf = appendBookingTimeSelectFragment(docBookingTimeCol);

    const safeLimit = Math.min(300, Math.max(1, parseInt(limit, 10) || 100));
    const safePage = Math.max(1, parseInt(page, 10) || 1);
    const offset = (safePage - 1) * safeLimit;

    const normalizedDateBasis = String(dateBasis || 'booked').toLowerCase() === 'scheduled' ? 'scheduled' : 'booked';

    let query = supabaseAdmin
      .from('sessions')
      .select(
        `id,${docSelBcf}created_at,source,scheduled_date,scheduled_time,status,payment_id,client_id,price,package_group_id`,
        { count: 'exact' }
      )
      .eq('psychologist_id', psychologistId)
      .or(NOT_ASSESSMENT)
      .in('status', ['booked', 'pending', 'completed', 'rescheduled', 'reschedule_requested', 'no_show', 'noshow', 'refunded']);

    if (dateFrom) {
      if (normalizedDateBasis === 'booked') {
        query = query.gte(docBookingTimeCol, `${dateFrom}${IST_DAY_START_SUFFIX}`);
      } else {
        query = query.gte('scheduled_date', dateFrom);
      }
    }
    if (dateTo) {
      if (normalizedDateBasis === 'booked') {
        query = query.lte(docBookingTimeCol, `${dateTo}${IST_DAY_END_SUFFIX}`);
      } else {
        query = query.lte('scheduled_date', dateTo);
      }
    }

    const { data: sessions, error, count } = await query
      .order(normalizedDateBasis === 'booked' ? docBookingTimeCol : 'scheduled_date', { ascending: false })
      .order('id')
      .range(offset, offset + safeLimit - 1);

    if (error) {
      console.error('Error fetching doctor bookings:', error);
      return res.status(500).json(errorResponse('Failed to fetch doctor bookings'));
    }

    const rows = sessions || [];
    const clients = await rowsFor('clients', 'id,user_id,first_name,last_name,child_name,email', 'id', rows.map((s) => s.client_id));
    const users = await rowsFor('users', 'id,email', 'id', clients.map((c) => c.user_id));
    const userEmailById = new Map(users.map((u) => [u.id, u.email || null]));
    const clientById = new Map(clients.map((c) => [c.id, c]));

    applyPaymentChannel(rows, await paymentsForSessions(rows)); // Razorpay or Bank per booking
    const bookings = rows.map((s) => {
      const c = clientById.get(s.client_id);
      return {
        id: s.id,
        payment_channel: s.payment_channel || null,
        gateway_fee: s.gateway_fee || 0,
        order_id: s.payment_id || s.id,
        booked_at: getSessionBookingCreatedAtIso(s),
        session_date: s.scheduled_date || null,
        session_time: s.scheduled_time || null,
        status: s.status || null,
        client: c
          ? {
              id: c.id,
              first_name: c.first_name,
              last_name: c.last_name,
              child_name: c.child_name,
              email: c.email || userEmailById.get(c.user_id) || null,
            }
          : null,
      };
    });

    return res.json(
      successResponse(
        {
          bookings,
          filters: {
            dateBasis: normalizedDateBasis,
            ...(dateFrom && dateTo ? { dateFrom, dateTo } : {}),
          },
          pagination: {
            page: safePage,
            limit: safeLimit,
            total: count || 0,
            totalPages: Math.ceil((count || 0) / safeLimit),
          },
        },
        'Doctor bookings fetched successfully'
      )
    );
  } catch (error) {
    console.error('Get doctor bookings error:', error);
    return res.status(500).json(errorResponse('Internal server error while fetching doctor bookings'));
  }
};

/**
 * Get Session Details
 * GET /api/finance/sessions/:sessionId
 */
const getSessionDetails = async (req, res) => {
  try {
    const userRole = req.user.role;
    const { sessionId } = req.params;

    if (!['finance', 'admin', 'superadmin'].includes(userRole)) {
      return res.status(403).json(
        errorResponse('Access denied. Finance role required.')
      );
    }
    if (notAnId(sessionId)) return refuseId(res);

    // Named columns: the row also holds notes and the raw Wix booking, which this screen has no use for.
    const { data: session, error } = await supabaseAdmin
      .from('sessions')
      .select(`
        id, psychologist_id, client_id, source, scheduled_date, original_scheduled_date, scheduled_time, status, session_type, price,
        therapist_commission, payment_id, package_id, package_group_id, package_session_number, session_count,
        booking_created_at, created_at, updated_at,
        psychologist:psychologists!sessions_psychologist_id_fkey(id, first_name, last_name, email, phone, cover_image_url, experience_years),
        client:clients(
          id,
          first_name,
          last_name,
          child_name,
          child_age,
          phone_number,
          email,
          user:users(
            email
          )
        )
      `)
      .eq('id', sessionId)
      .maybeSingle();

    if (error) throw error;
    if (!session) {
      return res.status(404).json(
        errorResponse('Session not found')
      );
    }

    const moneyP = early(loadSessionMoney([session]));

    // Get complete payment details
    let paymentDetails = null;
    if (session.payment_id) {
      const { data: payment, error: paymentError } = await supabaseAdmin
        .from('payments')
        .select(FINANCE_PAYMENT_SELECT)
        .eq('id', session.payment_id)
        .maybeSingle();
      if (paymentError) throw paymentError;

      if (payment) {
        // Extract payment method from payment record or Razorpay response
        let paymentMethod = payment.payment_method;
        
        // If payment_method is not stored, try to extract from razorpay_response
        if (!paymentMethod && payment.razorpay_response) {
          const razorpayResponse = typeof payment.razorpay_response === 'string' 
            ? JSON.parse(payment.razorpay_response) 
            : payment.razorpay_response;
          
          // Razorpay stores method in payment.entity.method
          if (razorpayResponse.payment?.entity?.method) {
            paymentMethod = razorpayResponse.payment.entity.method;
          } else if (razorpayResponse.method) {
            paymentMethod = razorpayResponse.method;
          } else if (razorpayResponse.razorpay_payment_id) {
            // If there's a payment ID but no method, it's an online payment
            paymentMethod = 'online';
          }
        }
        
        // Map Razorpay method names to readable format
        let paymentMethodDisplay = paymentMethod;
        if (paymentMethod && paymentMethod !== 'cash') {
          const methodMap = {
            'netbanking': 'Net Banking',
            'card': 'Card Payment',
            'credit_card': 'Card Payment',
            'debit_card': 'Card Payment',
            'upi': 'UPI Payment',
            'wallet': 'Wallet Payment',
            'online': 'Online Payment',
            'razorpay': 'Razorpay',
            'razorpay_link': 'Razorpay payment link',
            'bank_transfer': 'Bank Transfer',
            'cheque': 'Cheque',
          };
          paymentMethodDisplay = methodMap[paymentMethod.toLowerCase()] || 'Online Payment';
        } else if (paymentMethod === 'cash') {
          paymentMethodDisplay = 'Cash Payment';
        }
        
        paymentDetails = {
          id: payment.id,
          transaction_id: payment.transaction_id,
          razorpay_order_id: payment.razorpay_order_id,
          razorpay_payment_id: payment.razorpay_payment_id,
          amount: payment.amount,
          currency: payment.currency || 'INR',
          status: payment.status,
          payment_method: paymentMethodDisplay || paymentMethod || 'Online Payment',
          payment_date: payment.completed_at || payment.created_at,
          receipt_url: payment.receipt_url,
          reference_number: payment.reference_number,
          notes: payment.notes,
          razorpay_params: payment.razorpay_params
        };
        // Razorpay (fee kept by Razorpay, rest settled later) or direct to our account.
        const chan = (await paymentsForSessions([session])).get(session.id) || feeOf(payment);
        paymentDetails.payment_channel = chan.channel;
        paymentDetails.gateway_fee = Math.round((chan.fee || 0) * 100) / 100;
        paymentDetails.gateway_fee_estimated = !!(chan.estimated && chan.channel === 'razorpay');
        paymentDetails.net_received = Math.round(((Number(payment.amount) || 0) - (chan.fee || 0)) * 100) / 100;
      }
    }

    // Get receipt details if available
    let receiptDetails = null;
    if (paymentDetails?.transaction_id) {
      const { data: receipt, error: receiptError } = await supabaseAdmin
        .from('receipts')
        .select(FINANCE_RECEIPT_SELECT)
        .eq('transaction_id', paymentDetails.transaction_id)
        .maybeSingle();
      if (receiptError) throw receiptError;

      if (receipt) {
        receiptDetails = {
          receipt_number: receipt.receipt_number,
          receipt_number_long: receipt.receipt_number_long,
          receipt_url: receipt.receipt_url,
          file_path: receipt.file_path,
          file_url: receipt.file_url,
          created_at: receipt.created_at
        };
      }
    }

    // What it is worth and to whom: the same figures as the payout screens, so a package shows
    // this session's part of it.
    const money = await late(moneyP);
    const commission = money.history(session);
    const isFirstSession = money.isFirst(session);
    const line = shownLine(money, session);
    let commissionSource = 'unavailable';
    if (commission?.commission_amount != null) commissionSource = 'commission_history';
    else if (parseFloat(session.therapist_commission) > 0) commissionSource = 'session';
    else if (money.rate(session)) commissionSource = 'calculated';
    const payees = new Map((await rowsFor('psychologists', 'id, first_name, last_name', 'id', [commission?.psychologist_id])).map((p) => [p.id, p]));
    const known = commissionSource !== 'unavailable';
    const sessionAmount = line.amount;
    const companyCommission = known ? line.koott : null;
    const doctorWallet = known ? line.therapist : null;

    /* not awaited: the reply does not depend on it */ auditLogger.logAction({
      userId: req.user.id,
      userEmail: req.user.email,
      userRole,
      action: AUDIT.FINANCE_SESSION_DETAILS_VIEWED,
      resource: 'sessions',
      resourceId: sessionId,
      endpoint: `/api/finance/sessions/${sessionId}`,
      method: 'GET',
      ip: req.ip,
      userAgent: req.headers['user-agent']
    }).catch(err => console.error('Audit log error:', err));

    const bookedInstant = getSessionBookingCreatedAtIso(session);

    res.json(successResponse({
      session: {
        id: session.id,
        source: session.source || null,
        scheduled_date: session.scheduled_date,
        scheduled_time: session.scheduled_time,
        original_scheduled_date: session.original_scheduled_date ?? null,
        session_date: session.scheduled_date,   // legacy alias
        session_time: session.scheduled_time,   // legacy alias
        status: session.status,
        session_type: session.session_type,
        is_couple: isCoupleSession(session),
        price: session.price,
        therapist_commission: session.therapist_commission ?? null,
        package_id: session.package_id,
        package_group_id: session.package_group_id ?? null,
        package_session_number: session.package_session_number ?? null,
        session_count: session.session_count ?? null,
        booking_created_at: bookedInstant,
        created_at: session.created_at,
        updated_at: session.updated_at,
        psychologist: session.psychologist ? {
          id: session.psychologist.id,
          first_name: session.psychologist.first_name,
          last_name: session.psychologist.last_name,
          email: session.psychologist.email,
          phone: session.psychologist.phone,
          cover_image_url: session.psychologist.cover_image_url,
          experience_years: session.psychologist.experience_years
        } : null,
        client: session.client ? {
          id: session.client.id,
          first_name: session.client.first_name,
          last_name: session.client.last_name,
          child_name: session.client.child_name,
          child_age: session.client.child_age,
          phone_number: session.client.phone_number,
          email: session.client.email || session.client.user?.email || null,
        } : null,
        payment: paymentDetails,
        receipt: receiptDetails,
        is_first_session: isFirstSession,
        commission: commission || null,
        commission_split: {
          session_amount: sessionAmount,
          company_commission: companyCommission,
          doctor_wallet: doctorWallet,
          is_first_session: isFirstSession,
          commission_payment_status: commission?.payment_status || null,
          paid_to: paidTo(session, commission, payees),
          source: commissionSource,
        }
      }
    }, 'Session details fetched successfully'));

  } catch (error) {
    console.error('Get session details error:', error);
    res.status(500).json(
      errorResponse('Internal server error while fetching session details')
    );
  }
};

const getPsychologistOptions = async (req, res) => {
  try {
    const userRole = req.user.role;
    if (!['finance', 'admin', 'superadmin'].includes(userRole)) {
      return res.status(403).json(errorResponse('Access denied. Finance role required.'));
    }

    const psychologists = await fetchAll(() => supabaseAdmin
      .from('psychologists')
      .select('id, first_name, last_name, email')
      .order('first_name', { ascending: true })
      .order('id'));

    res.json(successResponse({ psychologists }, 'Psychologists fetched successfully'));
  } catch (error) {
    console.error('Get finance psychologist options error:', error);
    res.status(500).json(errorResponse('Internal server error while fetching psychologists'));
  }
};

const getSalaryEmployees = async (req, res) => {
  try {
    const userRole = req.user.role;
    if (!['finance', 'admin', 'superadmin'].includes(userRole)) {
      return res.status(403).json(errorResponse('Access denied. Finance role required.'));
    }

    const { data, error } = await supabaseAdmin
      .from('finance_salary_employees')
      .select('id, employee_id, name, email, designation, location, is_active')
      .eq('is_active', true)
      .order('employee_id', { ascending: true });

    if (error) {
      if (String(error.message || '').includes('finance_salary_employees')) {
        return res.json(successResponse({
          employees: DEFAULT_SALARY_EMPLOYEES.map(mapSalaryEmployeeForApi),
          source: 'fallback',
        }, 'Salary employees fetched from fallback seed'));
      }
      throw error;
    }

    res.json(successResponse({
      employees: (data || []).map(mapSalaryEmployeeForApi),
      source: 'database',
    }, 'Salary employees fetched successfully'));
  } catch (error) {
    console.error('Get salary employees error:', error);
    res.status(500).json(errorResponse('Internal server error while fetching salary employees'));
  }
};

const upsertSalaryEmployee = async (req, res) => {
  try {
    const userRole = req.user.role;
    if (!['finance', 'admin', 'superadmin'].includes(userRole)) {
      return res.status(403).json(errorResponse('Access denied. Finance role required.'));
    }

    const employeeId = String(req.body?.employeeId || req.body?.employee_id || '').trim();
    const name = String(req.body?.name || '').trim();
    const email = String(req.body?.email || '').trim();
    const designation = String(req.body?.designation || '').trim();
    const location = String(req.body?.location || 'Calicut, India').trim() || 'Calicut, India';

    if (!employeeId || !name) {
      return res.status(400).json(errorResponse('Employee ID and name are required.'));
    }
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json(errorResponse('Valid employee email is required.'));
    }

    const { data, error } = await supabaseAdmin
      .from('finance_salary_employees')
      .upsert({
        employee_id: employeeId,
        name,
        email: email || null,
        designation: designation || null,
        location,
        is_active: true,
        updated_at: new Date().toISOString(),
      }, { onConflict: 'employee_id' })
      .select('id, employee_id, name, email, designation, location, is_active')
      .single();

    if (error) throw error;

    await auditLogger.logAction({
      userId: req.user.id,
      userEmail: req.user.email,
      userRole,
      action: AUDIT.FINANCE_SALARY_EMPLOYEE_SAVED,
      resource: 'finance_salary_employees',
      resourceId: data?.id,
      endpoint: '/api/finance/settings/salary-employees',
      method: 'POST',
      details: { employee_id: employeeId, name, email: email || null },
      ip: req.ip,
      userAgent: req.headers['user-agent'],
    }).catch(err => console.error('Audit log error:', err));

    res.json(successResponse({ employee: mapSalaryEmployeeForApi(data) }, 'Salary employee saved successfully'));
  } catch (error) {
    console.error('Upsert salary employee error:', error);
    res.status(500).json(errorResponse('Internal server error while saving salary employee'));
  }
};

const sendReceiptEmail = async (req, res) => {
  try {
    const userRole = req.user.role;
    if (!['finance', 'admin', 'superadmin'].includes(userRole)) {
      return res.status(403).json(errorResponse('Access denied. Finance role required.'));
    }

    const {
      to,
      recipientName,
      template,
      receiptNo,
      fileName,
      pdfBase64,
      message,
    } = req.body || {};

    const email = String(to || '').trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json(errorResponse('Valid recipient email is required.'));
    }
    if (!['payoutReceipt', 'salaryCertificate'].includes(template)) {
      return res.status(400).json(errorResponse('Only the 2026 payout receipt and salary certificate templates are supported.'));
    }

    const cleanBase64 = String(pdfBase64 || '').replace(/^data:application\/pdf;base64,/, '');
    if (!cleanBase64) {
      return res.status(400).json(errorResponse('PDF attachment is required.'));
    }

    const pdfBuffer = Buffer.from(cleanBase64, 'base64');
    if (!pdfBuffer.length || pdfBuffer.length > 8 * 1024 * 1024) {
      return res.status(400).json(errorResponse('PDF attachment is empty or too large.'));
    }

    const receiptLabel = template === 'salaryCertificate' ? 'Salary Certificate' : 'Payout Receipt';
    const safeReceiptNo = String(receiptNo || '').trim() || 'Draft';
    const safeRecipientName = String(recipientName || '').trim() || 'Doctor';
    const attachmentName = sanitizeReceiptFileName(fileName || `koott-${receiptLabel}-${safeReceiptNo}.pdf`);

    const emailService = require('../utils/emailService');
    await emailService.sendCustomEmail({
      to: email,
      subject: `Koott ${receiptLabel} - ${safeReceiptNo}`,
      text: [
        `Dear ${safeRecipientName},`,
        '',
        `Please find attached your Koott ${receiptLabel.toLowerCase()} (${safeReceiptNo}).`,
        message ? `\n${message}` : '',
        '',
        'Warm regards,',
        'Team Koott',
      ].join('\n'),
      html: `
        <div style="font-family: Arial, sans-serif; max-width: 620px; margin: 0 auto; color: #1f2937; line-height: 1.6;">
          <div style="border-bottom: 3px solid #025545; padding: 18px 0;">
            <h2 style="margin: 0; color: #025545;">Koott ${escapeHtml(receiptLabel)}</h2>
          </div>
          <div style="padding: 22px 0;">
            <p>Dear <strong>${escapeHtml(safeRecipientName)}</strong>,</p>
            <p>Please find attached your Koott ${escapeHtml(receiptLabel.toLowerCase())}.</p>
            <p style="background: #f0fdf4; border-left: 4px solid #025545; padding: 12px 14px;">
              <strong>Receipt No:</strong> ${escapeHtml(safeReceiptNo)}
            </p>
            ${message ? `<p>${escapeHtml(message).replace(/\n/g, '<br>')}</p>` : ''}
            <p>Warm regards,<br><strong>Team Koott</strong></p>
          </div>
        </div>
      `,
      attachments: [{
        filename: attachmentName,
        content: pdfBuffer,
        contentType: 'application/pdf',
        contentDisposition: 'attachment',
      }],
    });

    await auditLogger.logAction({
      userId: req.user.id,
      userEmail: req.user.email,
      userRole,
      action: AUDIT.FINANCE_RECEIPT_EMAIL_SENT,
      resource: 'finance_receipts',
      details: { to: email, template, receiptNo: safeReceiptNo, fileName: attachmentName },
      endpoint: '/api/finance/receipts/send-email',
      method: 'POST',
      ip: req.ip,
      userAgent: req.headers['user-agent'],
    }).catch(() => {});

    res.json(successResponse({ sent: true, to: email }, 'Receipt email sent successfully'));
  } catch (error) {
    console.error('Send finance receipt email error:', error);
    res.status(500).json(errorResponse('Internal server error while sending receipt email'));
  }
};

/** What finance's client picker offers at most, for one search or before anything is typed. */
const CLIENT_OPTIONS_MAX = 50;

/**
 * GET /api/finance/clients
 *   search=…   at most 50 clients, by name: every word is part of the first or last name or of
 *              the email. Empty (`?search=`) gives the first 50 by name.
 *   Without `search`: every client, as before, for a site that does not send it yet.
 */
const getClientOptions = async (req, res) => {
  try {
    const userRole = req.user.role;
    if (!['finance', 'admin', 'superadmin'].includes(userRole)) {
      return res.status(403).json(errorResponse('Access denied. Finance role required.'));
    }

    const words = searchTerm(req.query.search).split(/\s+/).filter(Boolean).slice(0, 5);
    // The address can be on the client or on their login, which is another table: one hidden
    // embed per word (w0, w1 …) answers whether the login's address has it.
    const buildQuery = () => {
      let query = supabaseAdmin
        .from('clients')
        .select(`
        id,
        user_id,
        first_name,
        last_name,
        phone_number,
        email,
        user:users(email)${words.map((_, i) => `, w${i}:users(id)`).join('')}
      `);
      words.forEach((word, i) => {
        query = query.ilike(`w${i}.email`, `%${likeLiteral(word)}%`)
          .or(`${ilikeAny(['first_name', 'last_name', 'email'], word)},w${i}.not.is.null`);
      });
      return query
        .order('first_name', { ascending: true })
        .order('last_name', { ascending: true })
        .order('id');
    };

    const rows = req.query.search === undefined
      ? await fetchAll(buildQuery)
      : (await fetchWindow(buildQuery, 0, CLIENT_OPTIONS_MAX)).rows;

    const clients = rows.map((client) => {
      const login = Array.isArray(client.user) ? client.user[0]?.email : client.user?.email;
      const email = login || client.email || null;
      return {
        id: client.id,
        user_id: client.user_id,
        first_name: client.first_name,
        last_name: client.last_name,
        phone_number: client.phone_number,
        user: client.user,
        email,
        display_name: `${client.first_name || ''} ${client.last_name || ''}`.trim() || email || 'Unknown',
      };
    });

    res.json(successResponse({ clients }, 'Clients fetched successfully'));
  } catch (error) {
    console.error('Get finance client options error:', error);
    res.status(500).json(errorResponse('Internal server error while fetching clients'));
  }
};

// ============================================
// REVENUE MANAGEMENT
// ============================================

/**
 * Get Revenue Summary
 * GET /api/finance/revenue
 */
const getRevenue = async (req, res) => {
  try {
    const userRole = req.user.role;

    if (!['finance', 'admin', 'superadmin'].includes(userRole)) {
      return res.status(403).json(
        errorResponse('Access denied. Finance role required.')
      );
    }

    const { dateFrom, dateTo, psychologistId } = req.query;
    if (psychologistId && notAnId(psychologistId)) return refuseId(res);

    // Completed sessions in the period. Free assessments are not sold.
    const inPeriod = () => {
      let query = supabaseAdmin
        .from('sessions')
        .select('id, scheduled_date, price, therapist_commission, psychologist_id, client_id, status, session_type, session_count, package_id, package_group_id, package_session_number')
        .eq('status', 'completed')
        .or(NOT_ASSESSMENT);
      if (dateFrom) query = query.gte('scheduled_date', dateFrom);
      if (dateTo) query = query.lte('scheduled_date', dateTo);
      return query.order('id');
    };
    const own = await fetchAll(() => (psychologistId ? inPeriod().eq('psychologist_id', psychologistId) : inPeriod()));
    const rows = await withPaidSessions(psychologistId, own, inPeriod);
    const money = await loadSessionMoney(rows);
    // A session counts for the therapist who was paid for it, also when it was moved since.
    const sessions = rows.filter((s) => s.session_type !== 'free_assessment' && money.countsFor(s, psychologistId));
    const psychologists = await rowsFor('psychologists', 'id, first_name, last_name', 'id', sessions.map(money.payee));
    const psychologistById = new Map(psychologists.map((p) => [p.id, p]));

    // Net: what Koott keeps after the therapists' share. The ledger's own net column is empty on
    // every record copied from production, so it is worked out like on the other screens.
    const totalRevenue = r2(sessions.reduce((sum, s) => sum + num(s.price), 0));
    const totalTherapist = r2(sessions.reduce((sum, s) => sum + money.therapist(s), 0));
    const totalNetRevenue = r2(sessions.reduce((sum, s) => sum + money.koott(s), 0));

    // Revenue by doctor
    const revenueByDoctor = {};
    sessions?.forEach(s => {
      const therapist = money.payee(s);
      const psychologist = psychologistById.get(therapist);
      if (!revenueByDoctor[therapist]) {
        revenueByDoctor[therapist] = {
          id: therapist,
          psychologist_id: therapist,
          first_name: psychologist?.first_name || 'Unknown',
          last_name: psychologist?.last_name || '',
          revenue: 0,
          session_count: 0
        };
      }
      revenueByDoctor[therapist].revenue += parseFloat(s.price) || 0;
      revenueByDoctor[therapist].session_count += 1;
    });

    // Revenue by session type
    const revenueByType = {};
    sessions?.forEach(s => {
      const sessionType = s.session_type || 'Individual';
      if (!revenueByType[sessionType]) {
        revenueByType[sessionType] = {
          session_type: sessionType,
          revenue: 0,
          session_count: 0
        };
      }
      revenueByType[sessionType].revenue += parseFloat(s.price) || 0;
      revenueByType[sessionType].session_count += 1;
    });

    // Monthly breakdown
    const monthlyBreakdown = {};
    sessions?.forEach(s => {
      if (s.scheduled_date) {
        const monthKey = s.scheduled_date.substring(0, 7); // YYYY-MM
        const dateObj = new Date(s.scheduled_date + 'T00:00:00');
        const monthName = dateObj.toLocaleDateString('en-US', { month: 'long', year: 'numeric' });
        if (!monthlyBreakdown[monthKey]) {
          monthlyBreakdown[monthKey] = {
            month: monthName,
            monthKey: monthKey,
            revenue: 0
          };
        }
        monthlyBreakdown[monthKey].revenue += parseFloat(s.price) || 0;
      }
    });

    [revenueByDoctor, revenueByType, monthlyBreakdown].forEach((group) => Object.values(group)
      .forEach((row) => { row.revenue = r2(row.revenue); }));

    // Sort monthly breakdown by monthKey (chronologically)
    const sortedMonthlyBreakdown = Object.values(monthlyBreakdown).sort((a, b) => {
      return a.monthKey.localeCompare(b.monthKey);
    });

    /* not awaited: the reply does not depend on it */ auditLogger.logAction({
      userId: req.user.id,
      userEmail: req.user.email,
      userRole,
      action: AUDIT.FINANCE_REVENUE_VIEWED,
      resource: 'revenue',
      endpoint: '/api/finance/revenue',
      method: 'GET',
      ip: req.ip,
      userAgent: req.headers['user-agent']
    }).catch(err => console.error('Audit log error:', err));

    res.json(successResponse({
      total_revenue: totalRevenue,
      net_revenue: totalNetRevenue,
      therapist_share: totalTherapist,
      total_sessions: sessions?.length || 0,
      monthly_breakdown: sortedMonthlyBreakdown,
      by_doctor: Object.values(revenueByDoctor),
      by_session_type: Object.values(revenueByType)
    }, 'Revenue data fetched successfully'));

  } catch (error) {
    console.error('Get revenue error:', error);
    res.status(500).json(
      errorResponse('Internal server error while fetching revenue data')
    );
  }
};

// ============================================
// EXPENSE MANAGEMENT
// ============================================

/**
 * Get Expenses
 * GET /api/finance/expenses
 */
const getExpenses = async (req, res) => {
  try {
    const userRole = req.user.role;

    if (!['finance', 'admin', 'superadmin'].includes(userRole)) {
      return res.status(403).json(
        errorResponse('Access denied. Finance role required.')
      );
    }

    const { dateFrom, dateTo, category, approvalStatus, expenseType, page = 1, limit = 50 } = req.query;

    const offset = (parseInt(page) - 1) * parseInt(limit);
    let expenses = [];
    let count = 0;

    const buildQuery = (dated) => {
      let query = supabaseAdmin
        .from('expenses')
        .select(dated ? FINANCE_EXPENSE_SELECT : FINANCE_EXPENSE_LEGACY_SELECT, { count: 'exact' });
      if (dated && dateFrom) query = query.gte('date', dateFrom);
      if (dated && dateTo) query = query.lte('date', dateTo);
      if (category) query = query.eq('category', category);
      if (approvalStatus) query = query.eq('approval_status', approvalStatus);
      if (expenseType) query = query.eq('expense_type', expenseType);
      return query.order(dated ? 'date' : 'created_at', { ascending: false }).order('id');
    };

    let result = await readWindow(() => buildQuery(true), offset, parseInt(limit));

    // Fallback for older schema where `date` column does not exist.
    if (result.error && String(result.error.message || '').includes('column expenses.date does not exist')) {
      result = await readWindow(() => buildQuery(false), offset, parseInt(limit));
    }

    if (result.error) {
      // If expenses table is missing, return empty state instead of 500.
      if (result.error.code === '42P01' || result.error.code === 'PGRST205') {
        return res.json(successResponse({
          expenses: [],
          pagination: {
            page: parseInt(page),
            limit: parseInt(limit),
            total: 0,
            totalPages: 0
          }
        }, 'Expenses table not found; returning empty data'));
      }
      throw result.error;
    }

    expenses = result.data || [];
    count = result.count || 0;

    /* not awaited: the reply does not depend on it */ auditLogger.logAction({
      userId: req.user.id,
      userEmail: req.user.email,
      userRole,
      action: AUDIT.FINANCE_EXPENSES_VIEWED,
      resource: 'expenses',
      endpoint: '/api/finance/expenses',
      method: 'GET',
      ip: req.ip,
      userAgent: req.headers['user-agent']
    }).catch(err => console.error('Audit log error:', err));

    // For subscription expenses, also fetch history (every month of the same subscription).
    // One query for all subscriptions on the page, not one per row, so long periods stay fast.
    const subIds = [...new Set((expenses || []).filter((e) => e.expense_type === 'subscription' && e.subscription_id).map((e) => e.subscription_id))];
    const historyBySub = new Map();
    for (let i = 0; i < subIds.length; i += 100) {
      let historyRes = await supabaseAdmin
        .from('expenses')
        .select('id, date, amount, total_amount, description, subscription_id')
        .in('subscription_id', subIds.slice(i, i + 100))
        .order('date', { ascending: false })
      .order('id');
      if (historyRes.error && String(historyRes.error.message || '').includes('column expenses.date does not exist')) {
        historyRes = await supabaseAdmin
          .from('expenses')
          .select('id, amount, total_amount, description, created_at, subscription_id')
          .in('subscription_id', subIds.slice(i, i + 100))
          .order('created_at', { ascending: false })
        .order('id');
      }
      if (historyRes.error) throw historyRes.error;
      (historyRes.data || []).forEach((h) => {
        if (!historyBySub.has(h.subscription_id)) historyBySub.set(h.subscription_id, []);
        historyBySub.get(h.subscription_id).push(h);
      });
    }
    const expensesWithHistory = await Promise.all((expenses || []).map(async (expense) => {
      if (expense.expense_type === 'subscription' && expense.subscription_id) {
        expense.history = historyBySub.get(expense.subscription_id) || [];
      }
      // Use custom_category if available, otherwise use category
      if (expense.custom_category) {
        expense.display_category = expense.custom_category;
      } else {
        expense.display_category = expense.category;
      }
      // Map approval_status to status for frontend compatibility
      expense.status = expense.approval_status || 'pending';
      return expense;
    }));

    res.json(successResponse({
      expenses: expensesWithHistory || [],
      pagination: {
        page: parseInt(page),
        limit: parseInt(limit),
        total: count || 0,
        totalPages: Math.ceil((count || 0) / parseInt(limit))
      }
    }, 'Expenses fetched successfully'));

  } catch (error) {
    console.error('Get expenses error:', error);
    res.status(500).json(
      errorResponse('Internal server error while fetching expenses')
    );
  }
};

/**
 * Create Expense
 * POST /api/finance/expenses
 */
const createExpense = async (req, res) => {
  try {
    const userRole = req.user.role;
    const userId = req.user.id;

    if (!['finance', 'admin', 'superadmin'].includes(userRole)) {
      return res.status(403).json(
        errorResponse('Access denied. Finance role required.')
      );
    }

    const {
      date,
      category,
      custom_category,
      description,
      amount,
      payment_method,
      vendor_supplier,
      receipt_url,
      is_recurring = false,
      recurring_frequency,
      expense_type = 'additional',
      subscription_id
    } = req.body;

    // Use custom_category if provided, otherwise use category
    const finalCategory = custom_category && custom_category.trim() ? custom_category.trim() : category;

    if (!date || (!category && !custom_category) || !amount) {
      return res.status(400).json(
        errorResponse('Date, category (or custom category), and amount are required')
      );
    }

    const total_amount = parseFloat(amount);
    const expenseDate = new Date(date);
    const expenseMonth = expenseDate.getMonth() + 1;
    const expenseYear = expenseDate.getFullYear();

    let finalSubscriptionId = subscription_id;
    let finalAmount = parseFloat(amount);

    // For subscription expenses, handle history and auto-fill amount
    if (expense_type === 'subscription') {
      // If subscription_id is provided, this is updating an existing subscription
      if (subscription_id) {
        finalSubscriptionId = subscription_id;
      } else {
        // Multiple subscriptions are allowed (even in same month/category).
        // If there is a prior subscription chain for this category, reuse its subscription_id.
        // Find previous month's expense for this category to get subscription_id and amount
        // Match by either category or custom_category
        const { data: previousExpenses } = await supabaseAdmin
          .from('expenses')
          .select('id, amount, subscription_id')
          .eq('expense_type', 'subscription')
          .or(`category.eq.${finalCategory},custom_category.eq.${finalCategory}`)
          .lt('date', `${expenseYear}-${expenseMonth < 10 ? '0' : ''}${expenseMonth}-01`)
          .order('date', { ascending: false })
          .limit(1);

        if (previousExpenses && previousExpenses.length > 0) {
          const prevExpense = previousExpenses[0];
          finalSubscriptionId = prevExpense.subscription_id || prevExpense.id;
          // If amount not provided, use previous month's amount
          if (!amount || amount === '') {
            finalAmount = parseFloat(prevExpense.amount) || 0;
          }
        } else {
          // First time creating this subscription - create new subscription_id
          finalSubscriptionId = null; // Will be set to this expense's id after insert
        }
      }
    }

    const { data: expense, error } = await supabaseAdmin
      .from('expenses')
      .insert([{
        date,
        category: finalCategory,
        custom_category: custom_category && custom_category.trim() ? custom_category.trim() : null,
        description,
        amount: finalAmount,
        total_amount: finalAmount,
        payment_method,
        vendor_supplier,
        receipt_url,
        is_recurring,
        recurring_frequency,
        expense_type: expense_type === 'subscription' ? 'subscription' : 'additional',
        subscription_id: finalSubscriptionId,
        approval_status: 'pending',
        created_by: userId,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString()
      }])
      .select(FINANCE_EXPENSE_SELECT)
      .single();

    // If this is the first subscription expense, update it to use its own id as subscription_id
    if (expense_type === 'subscription' && !finalSubscriptionId && expense) {
      await supabaseAdmin
        .from('expenses')
        .update({ subscription_id: expense.id })
        .eq('id', expense.id);
      expense.subscription_id = expense.id;
    }

    if (error) throw error;

    await auditLogger.logAction({
      userId,
      userEmail: req.user.email,
      userRole,
      action: AUDIT.FINANCE_EXPENSE_CREATED,
      resource: 'expenses',
      resourceId: expense.id,
      endpoint: '/api/finance/expenses',
      method: 'POST',
      details: { amount, category },
      ip: req.ip,
      userAgent: req.headers['user-agent']
    }).catch(err => console.error('Audit log error:', err));

    res.status(201).json(
      successResponse(expense, 'Expense created successfully')
    );

  } catch (error) {
    console.error('Create expense error:', error);
    res.status(500).json(
      errorResponse('Internal server error while creating expense')
    );
  }
};

/**
 * Approve Expense
 * POST /api/finance/expenses/:expenseId/approve
 */
const approveExpense = async (req, res) => {
  try {
    const userRole = req.user.role;
    const userId = req.user.id;
    const { expenseId } = req.params;

    if (!['finance', 'admin', 'superadmin'].includes(userRole)) {
      return res.status(403).json(
        errorResponse('Access denied. Finance role required.')
      );
    }

    const { data: expense, error: fetchError } = await supabaseAdmin
      .from('expenses')
      .select(FINANCE_EXPENSE_SELECT)
      .eq('id', expenseId)
      .single();

    if (fetchError || !expense) {
      return res.status(404).json(
        errorResponse('Expense not found')
      );
    }

    const { data: updatedExpense, error } = await supabaseAdmin
      .from('expenses')
      .update({
        approval_status: 'approved',
        approved_by: userId,
        approved_at: new Date().toISOString(),
        updated_at: new Date().toISOString()
      })
      .eq('id', expenseId)
      .select(FINANCE_EXPENSE_SELECT)
      .single();

    if (error) throw error;

    await auditLogger.logAction({
      userId,
      userEmail: req.user.email,
      userRole,
      action: AUDIT.FINANCE_EXPENSE_APPROVED,
      resource: 'expenses',
      resourceId: expenseId,
      endpoint: `/api/finance/expenses/${expenseId}/approve`,
      method: 'POST',
      ip: req.ip,
      userAgent: req.headers['user-agent']
    }).catch(err => console.error('Audit log error:', err));

    res.json(
      successResponse(updatedExpense, 'Expense approved successfully')
    );

  } catch (error) {
    console.error('Approve expense error:', error);
    res.status(500).json(
      errorResponse('Internal server error while approving expense')
    );
  }
};

/**
 * Update Expense
 * PUT /api/finance/expenses/:expenseId
 */
const updateExpense = async (req, res) => {
  try {
    const userRole = req.user.role;
    const userId = req.user.id;
    const { expenseId } = req.params;

    if (!['finance', 'admin', 'superadmin'].includes(userRole)) {
      return res.status(403).json(
        errorResponse('Access denied. Finance role required.')
      );
    }

    const {
      date,
      category,
      custom_category,
      description,
      amount,
      payment_method,
      vendor_supplier,
      receipt_url,
      reference_number,
      notes,
      is_recurring,
      recurring_frequency,
      expense_type,
      subscription_id
    } = req.body;

    // Use custom_category if provided, otherwise use category
    const finalCategory = custom_category && custom_category.trim() ? custom_category.trim() : category;

    // Check if expense exists
    const { data: existingExpense, error: checkError } = await supabaseAdmin
      .from('expenses')
      .select(FINANCE_EXPENSE_SELECT)
      .eq('id', expenseId)
      .single();

    if (checkError || !existingExpense) {
      return res.status(404).json(
        errorResponse('Expense not found')
      );
    }

    // Build update data - only include fields that have actually changed
    const updateData = {
      updated_at: new Date().toISOString()
    };

    // Only update fields that are provided AND different from existing values
    if (date && date !== existingExpense.date) updateData.date = date;
    if (category !== undefined || custom_category !== undefined) {
      const newCategory = finalCategory;
      const newCustomCategory = custom_category && custom_category.trim() ? custom_category.trim() : null;
      const existingCustomCategory = existingExpense.custom_category || null;
      if (newCategory !== existingExpense.category || newCustomCategory !== existingCustomCategory) {
        updateData.category = newCategory;
        updateData.custom_category = newCustomCategory;
      }
    }
    if (description !== undefined && description !== (existingExpense.description || '')) updateData.description = description;
    if (subscription_id !== undefined && subscription_id !== existingExpense.subscription_id) updateData.subscription_id = subscription_id;
    if (amount !== undefined) {
      const parsedAmount = parseFloat(amount);
      const existingAmount = parseFloat(existingExpense.amount || 0);
      if (parsedAmount !== existingAmount) {
        updateData.amount = parsedAmount;
        // Recalculate total_amount if amount changed
        updateData.total_amount = parsedAmount;
      }
    }
    if (payment_method !== undefined && payment_method !== (existingExpense.payment_method || '')) updateData.payment_method = payment_method;
    if (vendor_supplier !== undefined && vendor_supplier !== (existingExpense.vendor_supplier || '')) updateData.vendor_supplier = vendor_supplier;
    if (receipt_url !== undefined && receipt_url !== (existingExpense.receipt_url || '')) updateData.receipt_url = receipt_url;
    if (reference_number !== undefined && reference_number !== (existingExpense.reference_number || '')) updateData.reference_number = reference_number;
    if (notes !== undefined && notes !== (existingExpense.notes || '')) updateData.notes = notes;
    if (is_recurring !== undefined && is_recurring !== existingExpense.is_recurring) updateData.is_recurring = is_recurring;
    if (recurring_frequency !== undefined && recurring_frequency !== (existingExpense.recurring_frequency || '')) updateData.recurring_frequency = recurring_frequency;
    if (expense_type !== undefined) {
      const newExpenseType = expense_type === 'subscription' ? 'subscription' : 'additional';
      if (newExpenseType !== existingExpense.expense_type) {
        updateData.expense_type = newExpenseType;
      }
    }

    // A Razorpay settlement's fee is always collected − received: it can't be edited on its own;
    // change collected / received and the fee follows.
    const { data: stl } = await supabaseAdmin.from('expenses').select('settlement_gross, settlement_received').eq('id', expenseId).maybeSingle()
      .then((r) => r, () => ({ data: null }));
    if (stl && stl.settlement_gross != null) {
      const wantsSettlement = req.body.settlement_gross !== undefined || req.body.settlement_received !== undefined;
      if (wantsSettlement) {
        const g = Math.round((req.body.settlement_gross !== undefined ? Number(req.body.settlement_gross) : Number(stl.settlement_gross)) * 100) / 100;
        const r = Math.round((req.body.settlement_received !== undefined ? Number(req.body.settlement_received) : Number(stl.settlement_received)) * 100) / 100;
        if (!(g > 0) || !(r >= 0) || r > g) {
          return res.status(400).json(errorResponse('Received must be between 0 and what Razorpay collected.'));
        }
        const fee = Math.round((g - r) * 100) / 100;
        Object.assign(updateData, { settlement_gross: g, settlement_received: r, amount: fee, total_amount: fee });
        if (description === undefined) updateData.description = `Razorpay settlement: collected ₹${g.toLocaleString('en-IN')}, received ₹${r.toLocaleString('en-IN')}`;
      } else if (updateData.amount !== undefined) {
        return res.status(400).json(errorResponse('This is a Razorpay settlement: its fee is collected − received. Change those amounts instead of the fee.'));
      }
    }

    // Only perform update if there are actual changes (besides updated_at)
    let updatedExpense;
    let error;

    if (Object.keys(updateData).length > 1) {
      const { data, error: updateError } = await supabaseAdmin
        .from('expenses')
        .update(updateData)
        .eq('id', expenseId)
        .select(FINANCE_EXPENSE_SELECT)
        .single();
      
      updatedExpense = data;
      error = updateError;
    } else {
      // No changes, return existing expense
      updatedExpense = existingExpense;
      error = null;
    }

    if (error) {
      console.error('Error updating expense:', error);
      throw error;
    }

    await auditLogger.logAction({
      userId,
      userEmail: req.user.email,
      userRole,
      action: AUDIT.FINANCE_EXPENSE_UPDATED,
      resource: 'expenses',
      resourceId: expenseId,
      endpoint: `/api/finance/expenses/${expenseId}`,
      method: 'PUT',
      details: { amount: updatedExpense.amount, category: updatedExpense.category },
      ip: req.ip,
      userAgent: req.headers['user-agent']
    }).catch(err => console.error('Audit log error:', err));

    res.json(
      successResponse(updatedExpense, 'Expense updated successfully')
    );

  } catch (error) {
    console.error('Update expense error:', error);
    res.status(500).json(
      errorResponse('Internal server error while updating expense')
    );
  }
};

/**
 * Delete Expense
 * DELETE /api/finance/expenses/:expenseId
 */
const deleteExpense = async (req, res) => {
  try {
    const userRole = req.user.role;
    const userId = req.user.id;
    const { expenseId } = req.params;

    if (!['finance', 'admin', 'superadmin'].includes(userRole)) {
      return res.status(403).json(
        errorResponse('Access denied. Finance role required.')
      );
    }

    // Check if expense exists
    const { data: existingExpense, error: checkError } = await supabaseAdmin
      .from('expenses')
      .select('id')
      .eq('id', expenseId)
      .single();

    if (checkError || !existingExpense) {
      return res.status(404).json(
        errorResponse('Expense not found')
      );
    }

    // A purchase moved to Fixed Assets is still linked to its expense: remove the asset first,
    // so the asset never points at an expense that is gone.
    const { data: linkedAsset } = await supabaseAdmin.from('fixed_assets').select('id, name').eq('expense_id', expenseId).maybeSingle()
      .then((r) => r, () => ({ data: null }));
    if (linkedAsset) {
      return res.status(409).json(errorResponse(`This expense is the fixed asset "${linkedAsset.name}". Remove it from Fixed Assets first.`));
    }

    // Delete expense
    const { error } = await supabaseAdmin
      .from('expenses')
      .delete()
      .eq('id', expenseId);

    if (error) {
      console.error('Error deleting expense:', error);
      throw error;
    }

    await auditLogger.logAction({
      userId,
      userEmail: req.user.email,
      userRole,
      action: AUDIT.FINANCE_EXPENSE_DELETED,
      resource: 'expenses',
      resourceId: expenseId,
      endpoint: `/api/finance/expenses/${expenseId}`,
      method: 'DELETE',
      ip: req.ip,
      userAgent: req.headers['user-agent']
    }).catch(err => console.error('Audit log error:', err));

    res.json(
      successResponse(null, 'Expense deleted successfully')
    );

  } catch (error) {
    console.error('Delete expense error:', error);
    res.status(500).json(
      errorResponse('Internal server error while deleting expense')
    );
  }
};

// ============================================
// COMMISSION MANAGEMENT
// ============================================

/** `booked` = filter by booking_created_at when present, else created_at. `scheduled` = scheduled_date / therapy day. */
function parseFinanceDoctorDateBasis(query) {
  const raw = String(query?.dateBasis ?? 'booked').toLowerCase();
  return raw === 'scheduled' ? 'scheduled' : 'booked';
}

/**
 * Get Doctor Commissions
 * GET /api/finance/commissions
 */
const getCommissions = async (req, res) => {
  try {
    const userRole = req.user.role;

    if (!['finance', 'admin', 'superadmin'].includes(userRole)) {
      return res.status(403).json(
        errorResponse('Access denied. Finance role required.')
      );
    }

    const { psychologistId, month, year, dateFrom, dateTo } = req.query;
    if (psychologistId && notAnId(psychologistId)) return refuseId(res);
    const listOnly = String(req.query.listOnly ?? 'false').toLowerCase() === 'true';
    const doctorDateBasis = parseFinanceDoctorDateBasis(req.query);

    // The period, by session date: a range, a month, or everything.
    let from = dateFrom || null;
    let to = dateTo || null;
    if (!(from && to)) {
      from = month && year ? `${year}-${String(month).padStart(2, '0')}-01` : null;
      to = month && year ? lastDayOfMonthYmd(Number(year), Number(month)) : null;
    }

    // Get ALL psychologists (not just those with sessions)
    // Filter out assessment specialist
    const assessmentEmail = (env.FREE_ASSESSMENT_PSYCHOLOGIST_EMAIL || 'assessment.koott@gmail.com').toLowerCase();
    const readPsychologists = (columns) => fetchAll(() => {
      const query = supabaseAdmin
        .from('psychologists')
        .select(columns)
        // Include psychologists even when email is null/empty.
        // Exclude only the configured assessment specialist email.
        .or(`email.is.null,email.neq.${assessmentEmail}`);
      return (psychologistId ? query.eq('id', psychologistId) : query).order('first_name', { ascending: true }).order('id');
    });
    const PSYCHOLOGIST_COLUMNS = 'id, first_name, last_name, email, phone, experience_years, cover_image_url, profile_picture_url, created_at, updated_at';
    let psychologists = await readPsychologists(`${PSYCHOLOGIST_COLUMNS}, individual_session_price`)
      .catch((error) => {
        if (!isUnknownColumn(error)) throw error;
        return readPsychologists(PSYCHOLOGIST_COLUMNS);
      });
    const everyPsychologist = psychologists;

    // Deduplicate psychologists by identity key:
    // - prefer email when available
    // - fallback to normalized full name
    // This prevents repeated rows when duplicate psychologist records exist.
    const identityOf = (p) => {
      const emailKey = String(p.email || '').trim().toLowerCase();
      const nameKey = `${String(p.first_name || '').trim().toLowerCase()} ${String(p.last_name || '').trim().toLowerCase()}`.trim();
      return emailKey ? `email:${emailKey}` : `name:${nameKey || p.id}`;
    };
    const psychIdentityMap = new Map();
    for (const p of (psychologists || [])) {
      const key = identityOf(p);

      const existing = psychIdentityMap.get(key);
      if (!existing) {
        psychIdentityMap.set(key, p);
        continue;
      }

      // Keep the richer profile row (email/phone/image), fallback to latest updated_at.
      const score = (row) => {
        let s = 0;
        if (row?.email) s += 4;
        if (row?.phone) s += 2;
        if (row?.cover_image_url || row?.profile_picture_url) s += 1;
        if (row?.updated_at) s += 0.5;
        return s;
      };
      const existingScore = score(existing);
      const candidateScore = score(p);
      if (candidateScore > existingScore) {
        psychIdentityMap.set(key, p);
      } else if (candidateScore === existingScore) {
        const existingUpdated = new Date(existing.updated_at || existing.created_at || 0).getTime();
        const candidateUpdated = new Date(p.updated_at || p.created_at || 0).getTime();
        if (candidateUpdated > existingUpdated) {
          psychIdentityMap.set(key, p);
        }
      }
    }
    psychologists = Array.from(psychIdentityMap.values());
    // A session under a repeated record counts for the record that is shown.
    const shownAs = new Map();
    for (const p of everyPsychologist) shownAs.set(p.id, psychIdentityMap.get(identityOf(p))?.id || p.id);

    const inPeriod = () => {
      let query = supabaseAdmin
        .from('sessions')
        .select('id, psychologist_id, client_id, session_type, package_id, price, therapist_commission, scheduled_date, status, created_at, completion_date, booking_created_at, source, package_session_number, session_count, package_group_id')
        .or(NOT_ASSESSMENT)
        .in('status', [...PAYABLE_STATUSES, ...NOT_DUE_STATUSES]);
      if (from && to) query = query.gte('scheduled_date', from).lte('scheduled_date', to);
      return query.order('id');
    };
    const [plans, rates, sessions] = await Promise.all([
      fetchAll(() => supabaseAdmin
        .from('packages')
        .select('id, psychologist_id, package_type, price, session_count, name')
        .order('session_count', { ascending: true })
        .order('id')),
      loadRates(),
      listOnly ? [] : fetchAll(() => (psychologistId ? inPeriod().eq('psychologist_id', psychologistId) : inPeriod()))
        .then((own) => withPaidSessions(psychologistId, own, inPeriod)),
    ]);

    // Package prices, and the "individual" plan as a fallback for the single-session price.
    const packagePricesMap = {};
    const individualPriceMap = {};
    for (const plan of plans) {
      if (plan.package_type === 'individual') {
        if (!individualPriceMap[plan.psychologist_id]) individualPriceMap[plan.psychologist_id] = num(plan.price);
        continue;
      }
      (packagePricesMap[plan.psychologist_id] = packagePricesMap[plan.psychologist_id] || []).push({
        id: plan.id,
        type: plan.package_type,
        name: plan.name || `${plan.session_count} Session Package`,
        price: num(plan.price),
        session_count: plan.session_count || 1,
        price_per_session: num(plan.price) / (plan.session_count || 1),
      });
    }

    /** What a therapist and Koott get per kind of session, as set. */
    const rateFields = (psych) => {
      const sheet = rates[psych.id] || {};
      const isSet = (value) => value !== null && value !== undefined;
      const packageRates = sheet.doctor_commission_packages || {};
      const amounts = sheet.commission_amounts && typeof sheet.commission_amounts === 'object'
        ? sheet.commission_amounts
        : { individual: num(sheet.commission_amount_individual), package: num(sheet.commission_amount_package) };
      const packages = packagePricesMap[psych.id] || [];
      const individualSessionPrice = num(psych.individual_session_price ?? individualPriceMap[psych.id]);
      const first = isSet(sheet.doctor_commission_first_session)
        ? num(sheet.doctor_commission_first_session)
        : Math.max(0, individualSessionPrice - num(amounts.individual));
      const couple = packageRates.couple_session ?? packageRates.cpl_session;
      return {
        commission_amounts: amounts,
        commission_amount_individual: amounts.individual || 0,
        commission_amount_package: amounts.package || 0,
        doctor_commission_first_session: first,
        doctor_commission_followup: isSet(sheet.doctor_commission_followup) ? num(sheet.doctor_commission_followup) : first,
        doctor_commission_couple: isSet(couple) ? num(couple) : null,
        doctor_commission_individual: sheet.doctor_commission_individual || null,
        doctor_commission_first_session_package: isSet(sheet.doctor_commission_first_session_package) ? num(sheet.doctor_commission_first_session_package) : null,
        doctor_commission_followup_package: isSet(sheet.doctor_commission_followup_package) ? num(sheet.doctor_commission_followup_package) : null,
        doctor_commission_packages: packageRates,
        package_commissions: packages.map((pkg) => {
          const type = pkg.type || 'package';
          const company = num(amounts[pkg.type] || amounts.package);
          const rest = Math.max(0, pkg.price - company);
          const firstTotal = num(packageRates[`${type}_first_session`] ?? sheet.doctor_commission_first_session_package ?? rest);
          return {
            ...pkg,
            commission_amount: company,
            doctor_commission_first_session: firstTotal,
            doctor_commission_followup: num(packageRates[`${type}_followup`] ?? sheet.doctor_commission_followup_package ?? (listOnly ? rest : firstTotal)),
          };
        }),
        individual_session_price: individualSessionPrice,
        package_prices: packages,
      };
    };
    const psychologistFields = (psych) => ({
      id: psych.id,
      first_name: psych.first_name,
      last_name: psych.last_name,
      email: psych.email,
      experience_years: psych.experience_years,
      cover_image_url: psych.cover_image_url,
    });

    let commissions;
    if (listOnly) {
      const NOT_WORKED_OUT = ['total_sessions', 'total_sessions_finance', 'pending_sessions', 'upcoming_sessions', 'completed_sessions', 'cancelled_sessions', 'total_revenue', 'gross_revenue', 'total_commission_to_company', 'company_earnings', 'total_to_doctor_wallet', 'doctor_earnings', 'pending_payout', 'payout_pending', 'completed_payout', 'payout_paid', 'not_due_payout', 'payout_not_due', 'average_individual_price', 'average_package_price'];
      commissions = psychologists.map((psych) => ({
        psychologist_id: psych.id,
        is_fast_list: true,
        ...rateFields(psych),
        ...Object.fromEntries(NOT_WORKED_OUT.map((field) => [field, null])),
        monthly_breakdown: [],
        psychologist: psychologistFields(psych),
      }));
    } else {
      const money = await loadSessionMoney(sessions);
      // A session counts for the therapist who was paid for it, also when it was moved since.
      const counted = sessions.filter((s) => s.session_type !== 'free_assessment' && shownAs.has(money.payee(s)));
      const sessionsOf = new Map(psychologists.map((psych) => [psych.id, []]));
      counted.forEach((s) => sessionsOf.get(shownAs.get(money.payee(s)))?.push(s));
      const total = (rows, amountOf) => r2(rows.reduce((sum, s) => sum + num(amountOf(s)), 0));
      const priceOf = (s) => s.price;
      const average = (rows) => (rows.length ? total(rows, priceOf) / rows.length : 0);

      commissions = psychologists.map((psych) => {
        const rows = sessionsOf.get(psych.id);
        const packages = rows.filter(isPackageSessionLike);
        const singles = rows.filter((s) => !isPackageSessionLike(s));
        // Due: held, or the client did not show up; paid once Mark as paid has settled it.
        const due = rows.filter(isPayable);
        const later = rows.filter((s) => !isPayable(s));
        const revenue = total(rows, priceOf);
        const company = total(rows, money.koott);
        const therapist = total(rows, money.therapist);
        const pending = total(due.filter((s) => !isPaidCommission(money.history(s))), money.therapist);
        const paid = total(rows.filter((s) => isPaidCommission(money.history(s))), money.therapist);
        const notDue = total(later.filter((s) => !isPaidCommission(money.history(s))), money.therapist);

        const months = {};
        for (const s of rows) {
          const day = doctorDateBasis === 'booked' ? getSessionBookingCreatedIstDateString(s) : String(s.scheduled_date || '').slice(0, 10);
          if (day.length >= 7) (months[day.slice(0, 7)] = months[day.slice(0, 7)] || []).push(s);
        }
        return {
          psychologist_id: psych.id,
          ...rateFields(psych),
          individual_sessions: singles.length,
          package_sessions: packages.length,
          total_sessions: rows.length,
          total_sessions_finance: rows.length,
          pending_sessions: later.length,
          upcoming_sessions: later.length,
          completed_sessions: rows.filter((s) => s.status === 'completed').length,
          no_show_sessions: due.filter((s) => s.status !== 'completed').length,
          cancelled_sessions: 0,
          total_revenue: revenue,
          gross_revenue: revenue,
          total_commission_to_company: company,
          company_earnings: company,
          total_to_doctor_wallet: therapist,
          doctor_earnings: therapist,
          pending_payout: pending,
          payout_pending: pending,
          completed_payout: paid,
          payout_paid: paid,
          not_due_payout: notDue,
          payout_not_due: notDue,
          monthly_breakdown: Object.entries(months)
            .sort((a, b) => b[0].localeCompare(a[0]))
            .map(([key, list]) => ({
              month: key,
              individual_sessions: list.filter((s) => !isPackageSessionLike(s)).length,
              package_sessions: list.filter(isPackageSessionLike).length,
              total_revenue: total(list, priceOf),
              commission_to_company: total(list, money.koott),
              to_doctor_wallet: total(list, money.therapist),
            })),
          average_individual_price: average(singles),
          average_package_price: average(packages),
          psychologist: psychologistFields(psych),
        };
      });
    }

    /* not awaited: the reply does not depend on it */ auditLogger.logAction({
      userId: req.user.id,
      userEmail: req.user.email,
      userRole,
      action: AUDIT.FINANCE_COMMISSIONS_VIEWED,
      resource: 'commissions',
      endpoint: '/api/finance/commissions',
      method: 'GET',
      ...(listOnly ? { details: { filters: req.query, listOnly: true } } : {}),
      ip: req.ip,
      userAgent: req.headers['user-agent']
    }).catch(err => console.error('Audit log error:', err));

    res.json(successResponse({
      commissions,
      filters: {
        dateBasis: doctorDateBasis,
        ...(dateFrom && dateTo ? { dateFrom, dateTo } : {}),
        ...(listOnly ? { listOnly: true } : {}),
      },
    }, listOnly ? 'Doctors listed successfully' : 'Commissions fetched successfully'));

  } catch (error) {
    console.error('Get commissions error:', error);
    res.status(500).json(
      errorResponse('Internal server error while fetching commissions')
    );
  }
};

/**
 * Update Commission Rate (Fixed Amounts)
 * PUT /api/finance/commissions/:psychologistId
 */
const updateCommissionRate = async (req, res) => {
  try {
    const userRole = req.user.role;
    const userId = req.user.id;
    const { psychologistId } = req.params;
    const { 
      commission_amounts, // New: JSONB object with package types as keys
      commission_amount_individual, // Legacy support
      commission_amount_package, // Legacy support
      doctor_commission_first_session, // Doctor commission for first session (individual)
      doctor_commission_followup, // Doctor commission for follow-up session (individual)
      doctor_commission_individual, // Doctor commission for individual session (base)
      doctor_commission_first_session_package, // Doctor commission for first session (package) - legacy
      doctor_commission_followup_package, // Doctor commission for follow-up session (package) - legacy
      doctor_commission_packages, // Package-specific doctor commissions JSONB: { "package_3_first_session": 100, "package_3_followup": 150, ... }
      effective_from, 
      notes 
    } = req.body;

    if (!['finance', 'admin', 'superadmin'].includes(userRole)) {
      return res.status(403).json(
        errorResponse('Access denied. Finance role required.')
      );
    }

    // Build commission amounts object
    let commissionAmountsObj = {};
    
    if (commission_amounts && typeof commission_amounts === 'object') {
      // New format: JSONB object
      for (const [packageType, amount] of Object.entries(commission_amounts)) {
        const parsedAmount = parseFloat(amount);
        if (isNaN(parsedAmount) || parsedAmount < 0) {
          return res.status(400).json(
            errorResponse(`Invalid commission amount for ${packageType}: must be ≥ 0`)
          );
        }
        commissionAmountsObj[packageType] = parsedAmount;
      }
    } else {
      // Legacy format: individual and package
      const individualAmount = commission_amount_individual ? parseFloat(commission_amount_individual) : null;
      const packageAmount = commission_amount_package ? parseFloat(commission_amount_package) : null;

      if (individualAmount !== null && (isNaN(individualAmount) || individualAmount < 0)) {
        return res.status(400).json(
          errorResponse('Valid commission amount for individual sessions (≥ 0) is required')
        );
      }

      if (packageAmount !== null && (isNaN(packageAmount) || packageAmount < 0)) {
        return res.status(400).json(
          errorResponse('Valid commission amount for package sessions (≥ 0) is required')
        );
      }

      if (individualAmount === null && packageAmount === null) {
        return res.status(400).json(
          errorResponse('At least one commission amount must be provided')
        );
      }

      if (individualAmount !== null) {
        commissionAmountsObj.individual = individualAmount;
      }
      if (packageAmount !== null) {
        commissionAmountsObj.package = packageAmount;
      }
    }

    const hasDoctorCommissionInput =
      (doctor_commission_first_session !== undefined && doctor_commission_first_session !== null && doctor_commission_first_session !== '') ||
      (doctor_commission_followup !== undefined && doctor_commission_followup !== null && doctor_commission_followup !== '') ||
      (doctor_commission_individual !== undefined && doctor_commission_individual !== null && doctor_commission_individual !== '') ||
      (doctor_commission_first_session_package !== undefined && doctor_commission_first_session_package !== null && doctor_commission_first_session_package !== '') ||
      (doctor_commission_followup_package !== undefined && doctor_commission_followup_package !== null && doctor_commission_followup_package !== '') ||
      (doctor_commission_packages && typeof doctor_commission_packages === 'object' && Object.keys(doctor_commission_packages).length > 0);

    if (Object.keys(commissionAmountsObj).length === 0 && !hasDoctorCommissionInput) {
      return res.status(400).json(
        errorResponse('At least one commission value must be provided')
      );
    }

    // Deactivate old commission record
    await supabaseAdmin
      .from('doctor_commissions')
      .update({ is_active: false, effective_to: new Date().toISOString().split('T')[0] })
      .eq('psychologist_id', psychologistId)
      .eq('is_active', true);

    // Create new commission record with fixed amounts
    const effectiveDate = effective_from || new Date().toISOString().split('T')[0];

    // Check if a record already exists with this psychologist_id and effective_from.
    // Fallback for older schemas where effective_from may be missing.
    let existingRecord = null;
    {
      const { data, error: existingErr } = await supabaseAdmin
        .from('doctor_commissions')
        .select('id')
        .eq('psychologist_id', psychologistId)
        .eq('effective_from', effectiveDate)
        .maybeSingle();

      if (existingErr && String(existingErr.message || '').includes('effective_from')) {
        const { data: fallbackRows } = await supabaseAdmin
          .from('doctor_commissions')
          .select('id')
          .eq('psychologist_id', psychologistId)
          .limit(1);
        existingRecord = fallbackRows?.[0] || null;
      } else {
        existingRecord = data || null;
      }
    }

    const commissionData = {
      psychologist_id: psychologistId,
      effective_from: effectiveDate,
      is_active: true,
      notes,
      updated_at: new Date().toISOString(),
      commission_percentage: 0 // Keep for backward compatibility
    };
    // Store JSONB commissions when supported; legacy schemas will fall back automatically.
    commissionData.commission_amounts = commissionAmountsObj;

    // Also set legacy columns for backward compatibility
    if (commissionAmountsObj.individual !== undefined) {
      commissionData.commission_amount_individual = commissionAmountsObj.individual;
    }
    if (commissionAmountsObj.package !== undefined) {
      commissionData.commission_amount_package = commissionAmountsObj.package;
    }

    // Set doctor commission amounts (what doctor gets)
    if (doctor_commission_first_session !== undefined && doctor_commission_first_session !== null && doctor_commission_first_session !== '') {
      const amount = parseFloat(doctor_commission_first_session);
      if (isNaN(amount) || amount < 0) {
        return res.status(400).json(
          errorResponse('Invalid doctor commission amount for first session: must be ≥ 0')
        );
      }
      commissionData.doctor_commission_first_session = amount;
    }
    if (doctor_commission_followup !== undefined && doctor_commission_followup !== null && doctor_commission_followup !== '') {
      const amount = parseFloat(doctor_commission_followup);
      if (isNaN(amount) || amount < 0) {
        return res.status(400).json(
          errorResponse('Invalid doctor commission amount for follow-up session: must be ≥ 0')
        );
      }
      commissionData.doctor_commission_followup = amount;
    }
    if (doctor_commission_individual !== undefined && doctor_commission_individual !== null && doctor_commission_individual !== '') {
      const amount = parseFloat(doctor_commission_individual);
      if (isNaN(amount) || amount < 0) {
        return res.status(400).json(
          errorResponse('Invalid doctor commission amount for individual session: must be ≥ 0')
        );
      }
      commissionData.doctor_commission_individual = amount;
    }
    if (doctor_commission_first_session_package !== undefined && doctor_commission_first_session_package !== null && doctor_commission_first_session_package !== '') {
      const amount = parseFloat(doctor_commission_first_session_package);
      if (isNaN(amount) || amount < 0) {
        return res.status(400).json(
          errorResponse('Invalid doctor commission amount for first session (package): must be ≥ 0')
        );
      }
      commissionData.doctor_commission_first_session_package = amount;
    }
    if (doctor_commission_followup_package !== undefined && doctor_commission_followup_package !== null && doctor_commission_followup_package !== '') {
      const amount = parseFloat(doctor_commission_followup_package);
      if (isNaN(amount) || amount < 0) {
        return res.status(400).json(
          errorResponse('Invalid doctor commission amount for follow-up session (package): must be ≥ 0')
        );
      }
      commissionData.doctor_commission_followup_package = amount;
    }
    
    // Handle package-specific doctor commissions (JSONB object)
    if (doctor_commission_packages && typeof doctor_commission_packages === 'object') {
      // Validate all values are valid numbers ≥ 0
      for (const [key, value] of Object.entries(doctor_commission_packages)) {
        const amount = parseFloat(value);
        if (isNaN(amount) || amount < 0) {
          return res.status(400).json(
            errorResponse(`Invalid doctor commission amount for ${key}: must be ≥ 0`)
          );
        }
        doctor_commission_packages[key] = amount; // Ensure it's a number
      }
      commissionData.doctor_commission_packages = doctor_commission_packages;
    }

    let newCommission;
    let error;

    if (existingRecord && existingRecord.id) {
      // Update existing record - only update changed fields
      const { data: existingCommissionData } = await supabaseAdmin
        .from('doctor_commissions')
        .select(FINANCE_DOCTOR_COMMISSION_SELECT)
        .eq('id', existingRecord.id)
        .single();

      // Build update data with only changed fields
      const updateData = {
        updated_at: new Date().toISOString()
      };

      // Only update fields that have actually changed
      if (commissionData.commission_amounts && JSON.stringify(commissionData.commission_amounts) !== JSON.stringify(existingCommissionData?.commission_amounts)) {
        updateData.commission_amounts = commissionData.commission_amounts;
      }
      if (commissionData.commission_amount_individual !== undefined && commissionData.commission_amount_individual !== existingCommissionData?.commission_amount_individual) {
        updateData.commission_amount_individual = commissionData.commission_amount_individual;
      }
      if (commissionData.commission_amount_package !== undefined && commissionData.commission_amount_package !== existingCommissionData?.commission_amount_package) {
        updateData.commission_amount_package = commissionData.commission_amount_package;
      }
      if (commissionData.doctor_commission_first_session !== undefined && commissionData.doctor_commission_first_session !== existingCommissionData?.doctor_commission_first_session) {
        updateData.doctor_commission_first_session = commissionData.doctor_commission_first_session;
      }
      if (commissionData.doctor_commission_followup !== undefined && commissionData.doctor_commission_followup !== existingCommissionData?.doctor_commission_followup) {
        updateData.doctor_commission_followup = commissionData.doctor_commission_followup;
      }
      if (commissionData.doctor_commission_individual !== undefined && commissionData.doctor_commission_individual !== existingCommissionData?.doctor_commission_individual) {
        updateData.doctor_commission_individual = commissionData.doctor_commission_individual;
      }
      if (commissionData.doctor_commission_first_session_package !== undefined && commissionData.doctor_commission_first_session_package !== existingCommissionData?.doctor_commission_first_session_package) {
        updateData.doctor_commission_first_session_package = commissionData.doctor_commission_first_session_package;
      }
      if (commissionData.doctor_commission_followup_package !== undefined && commissionData.doctor_commission_followup_package !== existingCommissionData?.doctor_commission_followup_package) {
        updateData.doctor_commission_followup_package = commissionData.doctor_commission_followup_package;
      }
      if (commissionData.doctor_commission_packages && JSON.stringify(commissionData.doctor_commission_packages) !== JSON.stringify(existingCommissionData?.doctor_commission_packages)) {
        updateData.doctor_commission_packages = commissionData.doctor_commission_packages;
      }
      if (commissionData.notes !== undefined && commissionData.notes !== existingCommissionData?.notes) {
        updateData.notes = commissionData.notes;
      }
      if (commissionData.effective_from && commissionData.effective_from !== existingCommissionData?.effective_from) {
        updateData.effective_from = commissionData.effective_from;
      }

      // Only perform update if there are actual changes (besides updated_at)
      if (Object.keys(updateData).length > 1) {
        let result = await supabaseAdmin
          .from('doctor_commissions')
          .update(updateData)
          .eq('id', existingRecord.id)
          .select(FINANCE_DOCTOR_COMMISSION_SELECT)
          .single();

        // Legacy schema fallback: if JSONB column is missing, retry without it.
        if (result.error && String(result.error.message || '').includes('commission_amounts')) {
          const retryData = { ...updateData };
          delete retryData.commission_amounts;
          result = await supabaseAdmin
            .from('doctor_commissions')
            .update(retryData)
            .eq('id', existingRecord.id)
            .select(FINANCE_DOCTOR_COMMISSION_SELECT)
            .single();
        }
        
        newCommission = result.data;
        error = result.error;
      } else {
        // No changes, return existing record
        const { data } = await supabaseAdmin
          .from('doctor_commissions')
          .select(FINANCE_DOCTOR_COMMISSION_SELECT)
          .eq('id', existingRecord.id)
          .single();
        newCommission = data;
        error = null;
      }
    } else {
      // Create new record
      commissionData.created_by = userId;
      commissionData.created_at = new Date().toISOString();
      
      let result = await supabaseAdmin
        .from('doctor_commissions')
        .insert([commissionData])
        .select(FINANCE_DOCTOR_COMMISSION_SELECT)
        .single();

      // Legacy schema fallback: if JSONB column is missing, retry without it.
      if (result.error && String(result.error.message || '').includes('commission_amounts')) {
        const retryData = { ...commissionData };
        delete retryData.commission_amounts;
        result = await supabaseAdmin
          .from('doctor_commissions')
          .insert([retryData])
          .select(FINANCE_DOCTOR_COMMISSION_SELECT)
          .single();
      }
      
      newCommission = result.data;
      error = result.error;
    }

    if (error) throw error;

    await auditLogger.logAction({
      userId,
      userEmail: req.user.email,
      userRole,
      action: AUDIT.FINANCE_COMMISSION_UPDATED,
      resource: 'commissions',
      resourceId: psychologistId,
      endpoint: `/api/finance/commissions/${psychologistId}`,
      method: 'PUT',
      details: { 
        commission_amounts: commissionAmountsObj
      },
      ip: req.ip,
      userAgent: req.headers['user-agent']
    }).catch(err => console.error('Audit log error:', err));

    res.json(
      successResponse(newCommission, 'Commission amounts updated successfully')
    );

  } catch (error) {
    console.error('Update commission error:', error);
    res.status(500).json(
      errorResponse('Internal server error while updating commission')
    );
  }
};

// ============================================
// PAYOUTS MANAGEMENT
// ============================================

/**
 * Get Pending Payouts
 * GET /api/finance/payouts/pending
 *   month, year            the sessions of one month (default: this month in India), or
 *   dateFrom, dateTo       the sessions of a period; used when both are given
 *   psychologistId         one therapist only
 *   listOnly=true          totals per therapist; session_details stays empty
 * Due: completed sessions and no-shows not yet paid. Not yet due: still to be held.
 */
const getPendingPayouts = async (req, res) => {
  try {
    const userRole = req.user.role;

    if (!['finance', 'admin', 'superadmin'].includes(userRole)) {
      return res.status(403).json(
        errorResponse('Access denied. Finance role required.')
      );
    }

    const current = istMonth();
    const targetMonth = parseInt(req.query.month, 10) || current.month;
    const targetYear = parseInt(req.query.year, 10) || current.year;
    const { dateFrom, dateTo } = req.query;
    const psychologistId = req.query.psychologistId || req.query.psychologist_id || null;
    if (psychologistId && notAnId(psychologistId)) return refuseId(res);
    const isDay = (value) => /^\d{4}-\d{2}-\d{2}$/.test(String(value || ''));
    const byRange = isDay(dateFrom) && isDay(dateTo);
    const period = byRange
      ? { from: dateFrom, to: dateTo }
      : { from: `${targetYear}-${String(targetMonth).padStart(2, '0')}-01`, to: lastDayOfMonthYmd(targetYear, targetMonth) };
    const listOnly = String(req.query.listOnly ?? 'false').toLowerCase() === 'true';
    const payouts = await listPending({
      ...period,
      psychologistId,
      listOnly,
      includeDetails: String(req.query.includeDetails ?? 'true').toLowerCase() !== 'false',
    });

    /* not awaited: the reply does not depend on it */ auditLogger.logAction({
      userId: req.user.id,
      userEmail: req.user.email,
      userRole,
      action: AUDIT.FINANCE_PENDING_PAYOUTS_VIEWED,
      resource: 'payouts',
      endpoint: '/api/finance/payouts/pending',
      method: 'GET',
      ip: req.ip,
      userAgent: req.headers['user-agent']
    }).catch(err => console.error('Audit log error:', err));

    let message = 'Pending payouts fetched successfully';
    if (!payouts.length) message = 'No payout sessions found for the selected month';
    else if (listOnly) message = 'Pending payout doctors listed successfully';
    res.json(successResponse({
      payouts,
      month: targetMonth,
      year: targetYear,
      month_name: monthName(targetYear, targetMonth),
      ...(byRange ? { dateFrom, dateTo } : {}),
    }, message));

  } catch (error) {
    console.error('Get pending payouts error:', error);
    res.status(500).json(
      errorResponse('Internal server error while fetching pending payouts')
    );
  }
};

/**
 * Process Payout
 * POST /api/finance/payouts
 */
const processPayout = async (req, res) => {
  try {
    const userRole = req.user.role;
    const userId = req.user.id;

    if (!['finance', 'admin', 'superadmin'].includes(userRole)) {
      return res.status(403).json(
        errorResponse('Access denied. Finance role required.')
      );
    }

    const {
      psychologist_id,
      payout_date,
      total_commission,
      tds_percentage = 0,
      payment_method,
      bank_account_number,
      ifsc_code,
      upi_id,
      cheque_number,
      transaction_id,
      reference_number,
      notes
    } = req.body;

    if (!psychologist_id || !payout_date || !total_commission || !payment_method) {
      return res.status(400).json(
        errorResponse('Psychologist ID, payout date, commission amount, and payment method are required')
      );
    }

    // Calculate TDS and net payout
    const tds_amount = (parseFloat(total_commission) * parseFloat(tds_percentage)) / 100;
    const net_payout = parseFloat(total_commission) - tds_amount;

    // Create payout record
    const { data: payout, error } = await supabaseAdmin
      .from('payouts')
      .insert([{
        psychologist_id,
        payout_date,
        total_commission: parseFloat(total_commission),
        tds_amount,
        tds_percentage: parseFloat(tds_percentage),
        net_payout,
        payment_method,
        bank_account_number,
        ifsc_code,
        upi_id,
        cheque_number,
        transaction_id,
        reference_number,
        status: 'paid',
        processed_by: userId,
        processed_at: new Date().toISOString(),
        notes,
        created_by: userId,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString()
      }])
      .select('id, psychologist_id, payout_amount, net_payout, payout_date, status, payment_method, notes, created_at')
      .single();

    if (error) throw error;

    // Update commission history to mark as paid
    await supabaseAdmin
      .from('commission_history')
      .update({
        payment_status: 'paid',
        updated_at: new Date().toISOString()
      })
      .eq('psychologist_id', psychologist_id)
      .eq('payment_status', 'pending');

    await auditLogger.logAction({
      userId,
      userEmail: req.user.email,
      userRole,
      action: AUDIT.FINANCE_PAYOUT_PROCESSED,
      resource: 'payouts',
      resourceId: payout.id,
      endpoint: '/api/finance/payouts',
      method: 'POST',
      details: { psychologist_id, amount: net_payout },
      ip: req.ip,
      userAgent: req.headers['user-agent']
    }).catch(err => console.error('Audit log error:', err));

    res.status(201).json(
      successResponse(payout, 'Payout processed successfully')
    );

  } catch (error) {
    console.error('Process payout error:', error);
    res.status(500).json(
      errorResponse('Internal server error while processing payout')
    );
  }
};

/**
 * Mark Payout as Paid
 * POST /api/finance/payouts/mark-paid
 * Pays one therapist for the given sessions, or for everything due in a month or period:
 * completed sessions and no-shows. All of it or nothing, and once (services/payouts.js).
 * A refusal says why, in `message` and in `code`.
 */
const markPayoutAsPaid = async (req, res) => {
  try {
    const userRole = req.user.role;
    const userId = req.user.id;

    if (!['finance', 'admin', 'superadmin'].includes(userRole)) {
      return res.status(403).json(
        errorResponse('Access denied. Finance role required.')
      );
    }

    const { psychologist_id, month, year, dateFrom, dateTo, sessionIds } = req.body;
    // TDS on therapist payouts is fixed at 10% (professional fees): deducted from the therapist's
    // amount and owed to the government until deposited. Same for plain Mark as Paid and for
    // Mark as Paid with a receipt. receipt_no is the number the receipt will carry: it is emailed
    // after this answers, so nothing here says that it was sent.
    const tdsPercent = PAYOUT_TDS_PERCENT;
    const receiptNo = req.body.receipt_no ? String(req.body.receipt_no).slice(0, 40) : null;

    if (!psychologist_id) {
      return res.status(400).json(
        errorResponse('Psychologist ID is required')
      );
    }

    const explicitSessionIds = Array.isArray(sessionIds) ? sessionIds.filter(Boolean) : [];
    if (notAnId(psychologist_id) || explicitSessionIds.some(notAnId)) return refuseId(res);
    let from = dateFrom || null;
    let to = dateTo || null;
    if (!explicitSessionIds.length && !(from && to)) {
      if (!month || !year) {
        return res.status(400).json(
          errorResponse('Either sessionIds, month/year, or dateFrom/dateTo are required')
        );
      }
      from = `${year}-${String(month).padStart(2, '0')}-01`;
      to = lastDayOfMonthYmd(Number(year), Number(month));
    }

    const { refused, payout, sessionCount, therapistTotal } = await markPaid({
      psychologistId: psychologist_id,
      sessionIds: explicitSessionIds,
      from,
      to,
      tdsPercent,
      userId,
      note: (count) => {
        let period = `${count} selected session${count === 1 ? '' : 's'}`;
        if (month && year) period = monthName(Number(year), Number(month));
        else if (from && to) period = `${from} to ${to}`;
        return `Marked as paid for ${period}${receiptNo ? ` · receipt ${receiptNo}` : ''}`;
      },
    });
    if (refused) {
      return fail(res, refused.status, refused.message, refused.code);
    }

    await auditLogger.logAction({
      userId,
      userEmail: req.user.email,
      userRole,
      action: AUDIT.FINANCE_PAYOUT_MARKED_PAID,
      resource: 'payouts',
      resourceId: payout.id,
      endpoint: '/api/finance/payouts/mark-paid',
      method: 'POST',
      details: { psychologist_id, month, year, dateFrom, dateTo, session_count: sessionCount, amount: therapistTotal, tds_percent: tdsPercent, receipt_no: receiptNo },
      ip: req.ip,
      userAgent: req.headers['user-agent']
    }).catch(err => console.error('Audit log error:', err));

    res.json(
      successResponse({ ...payout, session_count: sessionCount, total_doctor_wallet: therapistTotal }, 'Payout marked as paid successfully')
    );

  } catch (error) {
    console.error('Mark payout as paid error:', error);
    res.status(500).json(
      errorResponse('Internal server error while marking payout as paid')
    );
  }
};

// ============================================
// INCOME MANAGEMENT
// ============================================

/**
 * Get Income Entries
 * GET /api/finance/income
 */
const getIncome = async (req, res) => {
  try {
    const userRole = req.user.role;

    if (!['finance', 'admin', 'superadmin'].includes(userRole)) {
      return res.status(403).json(
        errorResponse('Access denied. Finance role required.')
      );
    }

    const { dateFrom, dateTo, incomeSource, page = 1, limit = 50 } = req.query;

    let sourceTable = 'income_entries';
    const offset = (parseInt(page) - 1) * parseInt(limit);
    const buildQuery = (dated) => {
      let query = supabaseAdmin
        .from(sourceTable)
        .select(dated ? FINANCE_INCOME_SELECT : FINANCE_INCOME_LEGACY_SELECT, { count: 'exact' });
      if (dated && dateFrom) query = query.gte('date', dateFrom);
      if (dated && dateTo) query = query.lte('date', dateTo);
      if (incomeSource) query = query.eq('income_source', incomeSource);
      return query.order(dated ? 'date' : 'created_at', { ascending: false }).order('id');
    };

    let { data: income, error, count } = await readWindow(() => buildQuery(true), offset, parseInt(limit));

    if (error && (error.code === '42P01' || error.code === 'PGRST205')) {
      // Fallback for environments where table is named `income`.
      sourceTable = 'income';
      ({ data: income, error, count } = await readWindow(() => buildQuery(true), offset, parseInt(limit)));
    }

    if (error && String(error.message || '').includes('column') && String(error.message || '').includes('.date')) {
      // Fallback if date column is missing.
      ({ data: income, error, count } = await readWindow(() => buildQuery(false), offset, parseInt(limit)));
    }

    if (error) {
      console.error('Error fetching income:', error);
      if (error.code === '42P01' || error.code === 'PGRST205') {
        return res.json(successResponse({
          income: [],
          pagination: {
            page: parseInt(page),
            limit: parseInt(limit),
            total: 0,
            totalPages: 0
          }
        }, 'Income table not found; returning empty data'));
      }
      return res.status(500).json(
        errorResponse('Internal server error while fetching income')
      );
    }

    /* not awaited: the reply does not depend on it */ auditLogger.logAction({
      userId: req.user.id,
      userEmail: req.user.email,
      userRole,
      action: AUDIT.FINANCE_INCOME_VIEWED,
      resource: 'income',
      endpoint: '/api/finance/income',
      method: 'GET',
      ip: req.ip,
      userAgent: req.headers['user-agent']
    }).catch(err => console.error('Audit log error:', err));

    res.json(successResponse({
      income: income || [],
      pagination: {
        page: parseInt(page),
        limit: parseInt(limit),
        total: count || 0,
        totalPages: Math.ceil((count || 0) / parseInt(limit))
      }
    }, 'Income entries fetched successfully'));

  } catch (error) {
    console.error('Get income error:', error);
    res.status(500).json(
      errorResponse('Internal server error while fetching income')
    );
  }
};

/**
 * Create Income Entry
 * POST /api/finance/income
 */
const createIncome = async (req, res) => {
  try {
    const userRole = req.user.role;
    const userId = req.user.id;

    if (!['finance', 'admin', 'superadmin'].includes(userRole)) {
      return res.status(403).json(
        errorResponse('Access denied. Finance role required.')
      );
    }

    const {
      date,
      income_source,
      description,
      amount,
      payment_method,
      reference_number,
      notes
    } = req.body;

    if (!date || !income_source || !amount) {
      return res.status(400).json(
        errorResponse('Date, income source, and amount are required')
      );
    }

    const { data: income, error } = await supabaseAdmin
      .from('income_entries')
      .insert([{
        date,
        income_source,
        description,
        amount: parseFloat(amount),
        payment_method,
        reference_number,
        notes,
        created_by: userId,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString()
      }])
      .select(FINANCE_CATEGORY_SELECT)
      .single();

    if (error) {
      console.error('Error creating income:', error);
      throw error;
    }

    await auditLogger.logAction({
      userId,
      userEmail: req.user.email,
      userRole,
      action: AUDIT.FINANCE_INCOME_CREATED,
      resource: 'income',
      resourceId: income.id,
      endpoint: '/api/finance/income',
      method: 'POST',
      details: { amount, income_source },
      ip: req.ip,
      userAgent: req.headers['user-agent']
    }).catch(err => console.error('Audit log error:', err));

    res.status(201).json(
      successResponse(income, 'Income entry created successfully')
    );

  } catch (error) {
    console.error('Create income error:', error);
    res.status(500).json(
      errorResponse('Internal server error while creating income entry')
    );
  }
};

// ============================================
// EXPENSE CATEGORIES
// ============================================

/**
 * Get Expense Categories
 * GET /api/finance/settings/categories
 */
const getExpenseCategories = async (req, res) => {
  try {
    const userRole = req.user.role;

    if (!['finance', 'admin', 'superadmin'].includes(userRole)) {
      return res.status(403).json(
        errorResponse('Access denied. Finance role required.')
      );
    }

    let { data: categories, error } = await supabaseAdmin
      .from('expense_categories')
      .select(FINANCE_CATEGORY_SELECT)
      .eq('is_active', true)
      .order('name', { ascending: true });

    // Fallback if `is_active` column doesn't exist.
    if (error && String(error.message || '').includes('is_active')) {
      ({ data: categories, error } = await supabaseAdmin
        .from('expense_categories')
        .select(FINANCE_CATEGORY_SELECT)
        .order('name', { ascending: true }));
    }

    if (error) {
      if (error.code === '42P01' || error.code === 'PGRST205') {
        return res.json(successResponse({
          categories: []
        }, 'Expense categories table not found; returning empty data'));
      }
      console.error('Error fetching expense categories:', error);
      throw error;
    }

    res.json(successResponse({
      categories: categories || []
    }, 'Expense categories fetched successfully'));

  } catch (error) {
    console.error('Get expense categories error:', error);
    res.status(500).json(
      errorResponse('Internal server error while fetching expense categories')
    );
  }
};

/**
 * Create Expense Category
 * POST /api/finance/settings/categories
 */
const createExpenseCategory = async (req, res) => {
  try {
    const userRole = req.user.role;

    if (!['finance', 'admin', 'superadmin'].includes(userRole)) {
      return res.status(403).json(
        errorResponse('Access denied. Finance role required.')
      );
    }

    const { name, description, parent_category_id } = req.body;

    if (!name) {
      return res.status(400).json(
        errorResponse('Category name is required')
      );
    }

    const { data: category, error } = await supabaseAdmin
      .from('expense_categories')
      .insert([{
        name,
        description,
        parent_category_id,
        is_active: true,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString()
      }])
      .select(FINANCE_CATEGORY_SELECT)
      .single();

    if (error) {
      console.error('Error creating expense category:', error);
      if (error.code === '23505') {
        return res.status(400).json(
          errorResponse('Category with this name already exists')
        );
      }
      throw error;
    }

    await auditLogger.logAction({
      userId: req.user.id,
      userEmail: req.user.email,
      userRole,
      action: AUDIT.FINANCE_EXPENSE_CATEGORY_CREATED,
      resource: 'expense_categories',
      resourceId: category.id,
      endpoint: '/api/finance/settings/categories',
      method: 'POST',
      details: { name },
      ip: req.ip,
      userAgent: req.headers['user-agent']
    }).catch(err => console.error('Audit log error:', err));

    res.status(201).json(
      successResponse(category, 'Expense category created successfully')
    );

  } catch (error) {
    console.error('Create expense category error:', error);
    res.status(500).json(
      errorResponse('Internal server error while creating expense category')
    );
  }
};

// ============================================
// INCOME SOURCES
// ============================================

/**
 * Get Income Sources
 * GET /api/finance/settings/income-sources
 */
const getIncomeSources = async (req, res) => {
  try {
    const userRole = req.user.role;

    if (!['finance', 'admin', 'superadmin'].includes(userRole)) {
      return res.status(403).json(
        errorResponse('Access denied. Finance role required.')
      );
    }

    let { data: sources, error } = await supabaseAdmin
      .from('income_sources')
      .select(FINANCE_INCOME_SOURCE_SELECT)
      .eq('is_active', true)
      .order('name', { ascending: true });

    if (error && String(error.message || '').includes('is_active')) {
      ({ data: sources, error } = await supabaseAdmin
        .from('income_sources')
        .select(FINANCE_INCOME_SOURCE_SELECT)
        .order('name', { ascending: true }));
    }

    if (error) {
      if (error.code === '42P01' || error.code === 'PGRST205') {
        return res.json(successResponse({
          sources: []
        }, 'Income sources table not found; returning empty data'));
      }
      console.error('Error fetching income sources:', error);
      throw error;
    }

    res.json(successResponse({
      sources: sources || []
    }, 'Income sources fetched successfully'));

  } catch (error) {
    console.error('Get income sources error:', error);
    res.status(500).json(
      errorResponse('Internal server error while fetching income sources')
    );
  }
};

/**
 * Create Income Source
 * POST /api/finance/settings/income-sources
 */
const createIncomeSource = async (req, res) => {
  try {
    const userRole = req.user.role;

    if (!['finance', 'admin', 'superadmin'].includes(userRole)) {
      return res.status(403).json(
        errorResponse('Access denied. Finance role required.')
      );
    }

    const { name, description, is_auto_calculated } = req.body;

    if (!name) {
      return res.status(400).json(
        errorResponse('Income source name is required')
      );
    }

    const { data: source, error } = await supabaseAdmin
      .from('income_sources')
      .insert([{
        name,
        description,
        is_auto_calculated: is_auto_calculated || false,
        is_active: true,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString()
      }])
      .select(FINANCE_INCOME_SOURCE_SELECT)
      .single();

    if (error) {
      console.error('Error creating income source:', error);
      if (error.code === '23505') {
        return res.status(400).json(
          errorResponse('Income source with this name already exists')
        );
      }
      throw error;
    }

    await auditLogger.logAction({
      userId: req.user.id,
      userEmail: req.user.email,
      userRole,
      action: AUDIT.FINANCE_INCOME_SOURCE_CREATED,
      resource: 'income_sources',
      resourceId: source.id,
      endpoint: '/api/finance/settings/income-sources',
      method: 'POST',
      details: { name },
      ip: req.ip,
      userAgent: req.headers['user-agent']
    }).catch(err => console.error('Audit log error:', err));

    res.status(201).json(
      successResponse(source, 'Income source created successfully')
    );

  } catch (error) {
    console.error('Create income source error:', error);
    res.status(500).json(
      errorResponse('Internal server error while creating income source')
    );
  }
};

/**
 * Update commission split for a single session.
 * Upserts into commission_history (source of truth for finance dashboard).
 * Also syncs sessions.therapist_commission as a fallback field.
 */
const updateSessionCommission = async (req, res) => {
  try {
    const userRole = req.user.role;
    if (!['finance', 'admin', 'superadmin'].includes(userRole)) {
      return res.status(403).json(errorResponse('Access denied. Finance role required.'));
    }

    const { sessionId } = req.params;
    if (notAnId(sessionId)) return refuseId(res);
    const { commission_amount, session_amount, payout_status, session_sequence, doctor_wallet } = req.body;

    // Optional First / Follow-up override. The UI can't know the therapist's rate card, so it
    // just sends the sequence and the server derives the doctor amount from doctor_commissions.
    let sequenceOverride = null;
    if (session_sequence !== undefined && session_sequence !== null && session_sequence !== '') {
      const sq = String(session_sequence).toLowerCase();
      if (!['first', 'followup'].includes(sq)) {
        return res.status(400).json(errorResponse("session_sequence must be 'first' or 'followup'"));
      }
      sequenceOverride = sq;
    }

    if (commission_amount === undefined || commission_amount === null || isNaN(Number(commission_amount))) {
      return res.status(400).json(errorResponse('commission_amount is required and must be a number'));
    }

    // Optional per-session payout status. Setting it to 'paid' settles THIS session alone —
    // it then leaves the Pending tab and appears under Completed, without touching any of the
    // therapist's other sessions (unlike the whole-month "Mark as Paid" action).
    let payoutStatusToSet = null;
    if (payout_status !== undefined && payout_status !== null && payout_status !== '') {
      const ps = String(payout_status).toLowerCase();
      if (!['paid', 'pending'].includes(ps)) {
        return res.status(400).json(errorResponse("payout_status must be 'paid' or 'pending'"));
      }
      payoutStatusToSet = ps;
    }

    const { data: session, error: sessionError } = await supabaseAdmin
      .from('sessions')
      .select('id, price, amount, psychologist_id, client_id, payment_id, session_type, session_count, package_id, package_group_id, package_session_number, status, therapist_commission, updated_at')
      .eq('id', sessionId)
      .maybeSingle();

    if (sessionError) throw sessionError;
    if (!session) {
      return res.status(404).json(errorResponse('Session not found'));
    }
    const money = await loadSessionMoney([session]);
    const auditCommission = (details) => auditLogger.logAction({
      userId: req.user.id,
      userEmail: req.user.email,
      userRole,
      action: AUDIT.SESSION_COMMISSION_UPDATED,
      resource: 'sessions',
      resourceId: sessionId,
      details,
      endpoint: `/api/finance/sessions/${sessionId}/commission`,
      method: 'PUT',
      ip: req.ip,
      userAgent: req.headers['user-agent'],
    }).catch(() => {});

    // Without an amount (the sessions page sends only Koott's share), the one the screens show. A
    // package session counts for its own part of the package. Its price does not say: all of the
    // package on the first session, ₹0 on the others.
    const inPackage = (parseInt(session.session_count, 10) || 1) > 1;
    const shown = shownLine(money, session);
    let sessionAmount = Number(session_amount);
    if (session_amount === undefined || session_amount === null || session_amount === '') sessionAmount = shown.amount;
    const companyCommission = Number(commission_amount);

    if (!Number.isFinite(sessionAmount) || sessionAmount < 0) {
      return res.status(400).json(errorResponse('session_amount must be a valid non-negative number'));
    }
    if (!Number.isFinite(companyCommission)) {
      return res.status(400).json(errorResponse('commission_amount must be a valid number'));
    }
    // Optional: the therapist's amount as it was typed. It is saved exactly, or refused.
    const typedWallet = doctor_wallet === undefined || doctor_wallet === null || doctor_wallet === '' ? null : Number(doctor_wallet);
    if (typedWallet !== null && !Number.isFinite(typedWallet)) {
      return res.status(400).json(errorResponse('doctor_wallet must be a valid number'));
    }
    const existing = money.ledger(session);

    // Cancelled or refunded: shown with its price and no shares, and nothing is paid for it.
    // Saved like that, its row would read as the whole price for the therapist. Only a payout set
    // to paid before can still be taken back; what was paid stays on the row.
    if (isVoid(session)) {
      const asShown = sessionAmount === shown.amount && companyCommission === shown.koott && (typedWallet ?? shown.therapist) === shown.therapist;
      if (!asShown || sequenceOverride || payoutStatusToSet === 'paid') {
        return fail(res, 400, `This session is ${String(session.status).toLowerCase()}, so nothing is paid for it and its amounts can't be changed.`, 'SESSION_NOT_PAID');
      }
      if (payoutStatusToSet && isPaidCommission(existing)) {
        const { data: back, error } = await supabaseAdmin.from('commission_history').update({ payment_status: payoutStatusToSet })
          .eq('id', existing.id).eq('payment_status', existing.payment_status).select('id');
        if (error) throw error;
        if (!back?.length) return refuseChanged(res);
        await auditCommission({ payment_status: payoutStatusToSet });
      }
      return res.json(successResponse({
        session_id: sessionId, session_amount: shown.amount, commission_amount: shown.koott, doctor_wallet: shown.therapist,
      }, 'Commission updated successfully'));
    }

    // First / Follow-up chosen by hand: the therapist's amount is that rate, whatever the UI sent.
    let effectiveCompany = companyCommission;
    if (sequenceOverride) {
      const first = sequenceOverride === 'first';
      const rate = computeSessionDoctorWallet(
        { ...session, price: inPackage ? session.price : sessionAmount, therapist_commission: null, package_session_number: first ? 1 : 2 },
        money.rate(session),
        null,
        { isFirstSession: first }
      );
      if (rate > 0) effectiveCompany = r2(sessionAmount - rate);
    }
    const doctorWallet = r2(sessionAmount - effectiveCompany);
    if (typedWallet !== null && typedWallet !== doctorWallet) {
      return fail(res, 400, `The amounts don't add up: ₹${sessionAmount} less Koott's ₹${effectiveCompany} is ₹${doctorWallet} for the therapist, not ₹${typedWallet}.`, 'AMOUNTS_DO_NOT_MATCH');
    }
    // A row sent back as it was shown is no correction: nothing is saved, so its amounts still
    // follow the price and the rate.
    const asShown = !sequenceOverride && sessionAmount === shown.amount && effectiveCompany === shown.koott;
    const wasPaid = isPaidCommission(existing);
    if (asShown && (!payoutStatusToSet || (wasPaid && payoutStatusToSet === 'paid'))) {
      return res.json(successResponse({
        session_id: sessionId, session_amount: shown.amount, commission_amount: shown.koott, doctor_wallet: shown.therapist,
      }, 'Commission updated successfully'));
    }
    // Paid out: the payout says what the therapist got, so the row goes on saying the same.
    const alreadyPaid = async (row) => refusePaidAmounts(res, await whoWasPaid(session, row));
    if (wasPaid && !asShown) return alreadyPaid(existing);
    // Koott's share may be the whole amount, or below zero, but not more than the amount.
    if (doctorWallet < 0) {
      return fail(res, 400, `Koott's share can't be more than ₹${sessionAmount} for this session: the therapist would get less than ₹0.`, 'SHARE_TOO_HIGH');
    }

    const rowsOf = async () => {
      const { data, error } = await supabaseAdmin.from('commission_history').select('id, psychologist_id, payment_status, session_amount, commission_amount').eq('session_id', sessionId).order('id');
      if (error) throw error;
      return data || [];
    };
    // Someone else was first: it was paid out meanwhile, or changed in another way.
    const refuseLate = async () => {
      const paid = (await rowsOf()).find(isPaidCommission);
      return paid ? alreadyPaid(paid) : refuseChanged(res);
    };
    /** Narrows an update to a row that still holds these values. */
    const holding = (q, row) => ['session_amount', 'commission_amount', 'payment_status']
      .reduce((query, k) => (row[k] === null || row[k] === undefined ? query.is(k, null) : query.eq(k, row[k])), q);

    // The row is saved first and the session after it, each only while nobody else changed it. A
    // payout or a move that came in between is noticed by the session's updated_at, and the row
    // is then put back.
    const typed = {
      // Whoever was paid stays; a row not yet paid is this session's therapist's.
      psychologist_id: wasPaid ? existing.psychologist_id : session.psychologist_id,
      commission_amount: effectiveCompany,
      session_amount: sessionAmount,
      // Tag the row so recalculation/backfill jobs leave it alone. Without this, the
      // next backfill recomputes from config and silently wipes the manual correction —
      // which is why edits "saved" and then reverted.
      notes: MANUAL_COMMISSION_EDIT_TAG + (sequenceOverride ? `|SEQ:${sequenceOverride}` : ''),
      payment_status: payoutStatusToSet || existing?.payment_status || 'pending',
    };
    const table = () => supabaseAdmin.from('commission_history');
    const { data: saved, error: saveError } = await (existing
      ? holding(table().update(typed).eq('id', existing.id), existing)
      : table().insert({ session_id: sessionId, payment_id: session.payment_id || null, ...typed })).select('id');
    if (saveError?.code === '23505') return refuseLate(); // a row for this session came in meanwhile
    if (saveError) {
      console.error('updateSessionCommission save error:', saveError.message);
      return res.status(500).json(errorResponse('Failed to update commission record'));
    }
    if (!saved?.length) return refuseLate();
    const rowId = saved[0].id;

    // Sync session money fields so all finance views reconcile after manual edits. Not the price
    // of a package session: the amount here is its part of the package, while the price is what
    // the client paid for all of it (₹0 on the follow-ups), which the revenue is added up from.
    // Nor an amount that is only what was shown, which for a ₹0 session is not its price.
    const syncSession = (narrow) => narrow(ofTherapist(supabaseAdmin
      .from('sessions')
      .update({
        ...(inPackage || sessionAmount === shown.amount ? {} : { price: sessionAmount, amount: sessionAmount }),
        therapist_commission: doctorWallet,
        updated_at: nextStamp(session.updated_at),
      })
      .eq('id', sessionId), session.psychologist_id))
      .select('id');
    let { data: synced, error: syncError } = await syncSession((q) => unchangedSince(q, session.updated_at));
    if (syncError || !synced?.length) {
      // Put the row back as it was, unless it is no longer as it was typed. Of a session that has
      // moved the row goes: its amount was the last therapist's.
      const { data: now, error: nowError } = await supabaseAdmin.from('sessions').select('id, psychologist_id').eq('id', sessionId).maybeSingle();
      if (nowError) throw nowError;
      const moved = now?.psychologist_id !== session.psychologist_id;
      const { data: undone, error: undoError } = await holding(existing && (wasPaid || !moved)
        ? table().update(Object.fromEntries(Object.keys(typed).map((k) => [k, existing[k] ?? null])))
        : table().delete(), typed).eq('id', rowId).select('id');
      if (undoError) throw undoError;
      if (syncError) throw syncError;
      // Paid out in between, with the amount that was just typed: then it is saved after all.
      const paid = undone?.length ? null : (await rowsOf()).find((r) => r.id === rowId && isPaidCommission(r));
      const asTyped = paid && Number(paid.session_amount) === sessionAmount && Number(paid.commission_amount) === effectiveCompany;
      if (!asTyped || payoutStatusToSet === 'pending') return refuseLate();
      ({ data: synced, error: syncError } = await syncSession((q) => q));
      if (syncError) throw syncError;
      if (!synced?.length) return refuseLate();
    }

    await auditCommission({ commission_amount: effectiveCompany, doctor_wallet: doctorWallet, session_amount: sessionAmount });

    return res.json(successResponse({
      session_id: sessionId,
      session_amount: sessionAmount,
      commission_amount: effectiveCompany,
      doctor_wallet: doctorWallet,
    }, 'Commission updated successfully'));

  } catch (error) {
    console.error('updateSessionCommission error:', error);
    return res.status(500).json(errorResponse('Internal server error'));
  }
};

module.exports = {
  getDashboard,
  getSessions,
  getDoctorBookings,
  getDoctorFinanceProfile,
  getSessionDetails,
  getPsychologistOptions,
  getClientOptions,
  getSalaryEmployees,
  upsertSalaryEmployee,
  sendReceiptEmail,
  getRevenue,
  getExpenses,
  createExpense,
  approveExpense,
  updateExpense,
  deleteExpense,
  getCommissions,
  updateCommissionRate,
  updateSessionCommission,
  getPendingPayouts,
  processPayout,
  getIncome,
  createIncome,
  getExpenseCategories,
  createExpenseCategory,
  getIncomeSources,
  createIncomeSource
};

// ============================================
// INCOME MANAGEMENT (UPDATE & DELETE)
// ============================================

/**
 * Update Income Entry
 * PUT /api/finance/income/:incomeId
 */
const updateIncome = async (req, res) => {
  try {
    const userRole = req.user.role;
    const userId = req.user.id;
    const { incomeId } = req.params;

    if (!['finance', 'admin', 'superadmin'].includes(userRole)) {
      return res.status(403).json(
        errorResponse('Access denied. Finance role required.')
      );
    }

    const {
      date,
      income_source,
      description,
      amount,
      payment_method,
      reference_number,
      notes
    } = req.body;

    // Check if income entry exists
    const { data: existingIncome, error: checkError } = await supabaseAdmin
      .from('income_entries')
      .select(FINANCE_INCOME_SELECT)
      .eq('id', incomeId)
      .single();

    if (checkError || !existingIncome) {
      return res.status(404).json(
        errorResponse('Income entry not found')
      );
    }

    // Build update data - only include fields that have actually changed
    const updateData = {
      updated_at: new Date().toISOString()
    };

    // Only update fields that are provided AND different from existing values
    if (date && date !== existingIncome.date) updateData.date = date;
    if (income_source && income_source !== (existingIncome.income_source || '')) updateData.income_source = income_source;
    if (description !== undefined && description !== (existingIncome.description || '')) updateData.description = description;
    if (amount !== undefined) {
      const parsedAmount = parseFloat(amount);
      const existingAmount = parseFloat(existingIncome.amount || 0);
      if (parsedAmount !== existingAmount) {
        updateData.amount = parsedAmount;
      }
    }
    if (payment_method !== undefined && payment_method !== (existingIncome.payment_method || '')) updateData.payment_method = payment_method;
    if (reference_number !== undefined && reference_number !== (existingIncome.reference_number || '')) updateData.reference_number = reference_number;
    if (notes !== undefined && notes !== (existingIncome.notes || '')) updateData.notes = notes;

    // Only perform update if there are actual changes (besides updated_at)
    let updatedIncome;
    let error;
    
    if (Object.keys(updateData).length > 1) {
      const { data, error: updateError } = await supabaseAdmin
        .from('income_entries')
        .update(updateData)
        .eq('id', incomeId)
        .select(FINANCE_INCOME_SELECT)
        .single();
      
      updatedIncome = data;
      error = updateError;
    } else {
      // No changes, return existing income
      updatedIncome = existingIncome;
      error = null;
    }

    if (error) {
      console.error('Error updating income:', error);
      throw error;
    }

    await auditLogger.logAction({
      userId,
      userEmail: req.user.email,
      userRole,
      action: AUDIT.FINANCE_INCOME_UPDATED,
      resource: 'income',
      resourceId: incomeId,
      endpoint: `/api/finance/income/${incomeId}`,
      method: 'PUT',
      ip: req.ip,
      userAgent: req.headers['user-agent']
    }).catch(err => console.error('Audit log error:', err));

    res.json(
      successResponse(updatedIncome, 'Income entry updated successfully')
    );

  } catch (error) {
    console.error('Update income error:', error);
    res.status(500).json(
      errorResponse('Internal server error while updating income entry')
    );
  }
};

/**
 * Delete Income Entry
 * DELETE /api/finance/income/:incomeId
 */
const deleteIncome = async (req, res) => {
  try {
    const userRole = req.user.role;
    const userId = req.user.id;
    const { incomeId } = req.params;

    if (!['finance', 'admin', 'superadmin'].includes(userRole)) {
      return res.status(403).json(
        errorResponse('Access denied. Finance role required.')
      );
    }

    // Check if income entry exists
    const { data: existingIncome, error: checkError } = await supabaseAdmin
      .from('income_entries')
      .select(FINANCE_INCOME_SELECT)
      .eq('id', incomeId)
      .single();

    if (checkError || !existingIncome) {
      return res.status(404).json(
        errorResponse('Income entry not found')
      );
    }

    // Delete income entry
    const { error } = await supabaseAdmin
      .from('income_entries')
      .delete()
      .eq('id', incomeId);

    if (error) {
      console.error('Error deleting income:', error);
      throw error;
    }

    await auditLogger.logAction({
      userId,
      userEmail: req.user.email,
      userRole,
      action: AUDIT.FINANCE_INCOME_DELETED,
      resource: 'income',
      resourceId: incomeId,
      endpoint: `/api/finance/income/${incomeId}`,
      method: 'DELETE',
      ip: req.ip,
      userAgent: req.headers['user-agent']
    }).catch(err => console.error('Audit log error:', err));

    res.json(
      successResponse(null, 'Income entry deleted successfully')
    );

  } catch (error) {
    console.error('Delete income error:', error);
    res.status(500).json(
      errorResponse('Internal server error while deleting income entry')
    );
  }
};

// ============================================
// PAYOUTS (GET ALL & DETAILS)
// ============================================

/**
 * Get All Payouts
 * GET /api/finance/payouts
 */
const getPayouts = async (req, res) => {
  try {
    const userRole = req.user.role;

    if (!['finance', 'admin', 'superadmin'].includes(userRole)) {
      return res.status(403).json(
        errorResponse('Access denied. Finance role required.')
      );
    }

    const { dateFrom, dateTo, psychologistId, status, page = 1, limit = 50 } = req.query;

    let query = supabaseAdmin
      .from('payouts')
      .select(`
        *,
        psychologist:psychologists(id, first_name, last_name)
      `, { count: 'exact' })
      .order('payout_date', { ascending: false })
      .order('id');

    if (dateFrom) query = query.gte('payout_date', dateFrom);
    if (dateTo) query = query.lte('payout_date', dateTo);
    if (psychologistId) query = query.eq('psychologist_id', psychologistId);
    if (status) query = query.eq('status', status);

    const offset = (parseInt(page) - 1) * parseInt(limit);
    query = query.range(offset, offset + parseInt(limit) - 1);

    const { data: payouts, error, count } = await query;

    if (error) {
      console.error('Error fetching payouts:', error);
      throw error;
    }

    /* not awaited: the reply does not depend on it */ auditLogger.logAction({
      userId: req.user.id,
      userEmail: req.user.email,
      userRole,
      action: AUDIT.FINANCE_PAYOUTS_VIEWED,
      resource: 'payouts',
      endpoint: '/api/finance/payouts',
      method: 'GET',
      ip: req.ip,
      userAgent: req.headers['user-agent']
    }).catch(err => console.error('Audit log error:', err));

    res.json(successResponse({
      payouts: payouts || [],
      pagination: {
        page: parseInt(page),
        limit: parseInt(limit),
        total: count || 0,
        totalPages: Math.ceil((count || 0) / parseInt(limit))
      }
    }, 'Payouts fetched successfully'));

  } catch (error) {
    console.error('Get payouts error:', error);
    res.status(500).json(
      errorResponse('Internal server error while fetching payouts')
    );
  }
};

/**
 * Get Payout Details
 * GET /api/finance/payouts/:payoutId
 */
const getPayoutDetails = async (req, res) => {
  try {
    const userRole = req.user.role;
    const { payoutId } = req.params;

    if (!['finance', 'admin', 'superadmin'].includes(userRole)) {
      return res.status(403).json(
        errorResponse('Access denied. Finance role required.')
      );
    }

    const { data: payout, error } = await supabaseAdmin
      .from('payouts')
      .select(`
        *,
        psychologist:psychologists(id, first_name, last_name, email, phone)
      `)
      .eq('id', payoutId)
      .single();

    if (error || !payout) {
      return res.status(404).json(
        errorResponse('Payout not found')
      );
    }

    // commission_history has no payout_id column — payout↔commission link not stored
    const commissions = [];

    /* not awaited: the reply does not depend on it */ auditLogger.logAction({
      userId: req.user.id,
      userEmail: req.user.email,
      userRole,
      action: AUDIT.FINANCE_PAYOUT_DETAILS_VIEWED,
      resource: 'payouts',
      resourceId: payoutId,
      endpoint: `/api/finance/payouts/${payoutId}`,
      method: 'GET',
      ip: req.ip,
      userAgent: req.headers['user-agent']
    }).catch(err => console.error('Audit log error:', err));

    res.json(successResponse({
      payout: {
        ...payout,
        commissions: commissions || []
      }
    }, 'Payout details fetched successfully'));

  } catch (error) {
    console.error('Get payout details error:', error);
    res.status(500).json(
      errorResponse('Internal server error while fetching payout details')
    );
  }
};

module.exports = {
  getDashboard,
  getSessions,
  getDoctorBookings,
  getSessionDetails,
  getPsychologistOptions,
  getClientOptions,
  getRevenue,
  getExpenses,
  createExpense,
  approveExpense,
  updateExpense,
  deleteExpense,
  getCommissions,
  updateCommissionRate,
  getPendingPayouts,
  processPayout,
  getIncome,
  createIncome,
  updateIncome,
  deleteIncome,
  getExpenseCategories,
  createExpenseCategory,
  getIncomeSources,
  createIncomeSource,
  getPayouts,
  getPayoutDetails
};

// ============================================
// FREE ASSESSMENTS MANAGEMENT
// ============================================

/**
 * Get All Free Assessments
 * GET /api/finance/free-assessments
 */
const getFreeAssessments = async (req, res) => {
  try {
    const userRole = req.user.role;

    if (!['finance', 'admin', 'superadmin'].includes(userRole)) {
      return res.status(403).json(
        errorResponse('Access denied. Finance role required.')
      );
    }

    const {
      dateFrom,
      dateTo,
      psychologistId,
      status,
      page = 1,
      limit = 50,
      search
    } = req.query;

    if (psychologistId && notAnId(psychologistId)) return refuseId(res);

    // Build query for free assessments
    let query = supabaseAdmin
      .from('free_assessments')
      .select(`
        id,
        assessment_number,
        scheduled_date,
        scheduled_time,
        status,
        psychologist_id,
        client_id,
        user_id,
        session_id,
        created_at
      `, { count: 'exact' });

    // Apply filters
    if (dateFrom) {
      query = query.gte('scheduled_date', dateFrom);
    }
    if (dateTo) {
      query = query.lte('scheduled_date', dateTo);
    }
    if (psychologistId) {
      query = query.eq('psychologist_id', psychologistId);
    }
    if (status) {
      query = query.eq('status', status);
    }
    if (searchTerm(search)) {
      // The id is a uuid: it can be equal to the search, not contain it.
      const number = ilikeAny(['assessment_number'], searchTerm(search));
      query = query.or(notAnId(searchTerm(search)) ? number : `id.eq.${searchTerm(search)},${number}`);
    }

    // Pagination
    const offset = (parseInt(page) - 1) * parseInt(limit);
    query = query.range(offset, offset + parseInt(limit) - 1);
    query = query.order('scheduled_date', { ascending: false });
    query = query.order('scheduled_time', { ascending: false }).order('id');

    // A failed read is an error, never an empty list.
    const { data: assessments, error, count } = await query;
    if (error) throw error;

    const assessmentsData = assessments || [];

    // Get psychologist and client details separately
    const [psychologists, clients, sessions] = await Promise.all([
      rowsFor('psychologists', 'id, first_name, last_name, email', 'id', assessmentsData.map((a) => a.psychologist_id)),
      rowsFor('clients', 'id, first_name, last_name, child_name', 'id', assessmentsData.map((a) => a.client_id)),
      // Meet links, by session_id
      rowsFor('sessions', 'id, google_meet_link', 'id', assessmentsData.map((a) => a.session_id)),
    ]);

    const assessmentsWithDetails = assessmentsData.map(assessment => {
      if (!assessment) return null;
      const psychologist = psychologists.find(p => p.id === assessment.psychologist_id);
      const client = clients.find(c => c.id === assessment.client_id);
      // Match session by session_id from free_assessments table
      const session = assessment.session_id ? sessions.find(s => s && s.id === assessment.session_id) : null;
      
      return {
        id: assessment.id,
        assessment_number: assessment.assessment_number,
        scheduled_date: assessment.scheduled_date,
        scheduled_time: assessment.scheduled_time,
        status: assessment.status,
        created_at: assessment.created_at || null,
        psychologist: psychologist ? {
          id: psychologist.id,
          first_name: psychologist.first_name,
          last_name: psychologist.last_name,
          email: psychologist.email
        } : null,
        client: client ? {
          id: client.id,
          first_name: client.first_name,
          last_name: client.last_name,
          child_name: client.child_name
        } : null,
        meet_link: session?.google_meet_link || null
      };
    }).filter(Boolean);

    /* not awaited: the reply does not depend on it */ auditLogger.logAction({
      userId: req.user.id,
      userEmail: req.user.email,
      userRole,
      action: AUDIT.FINANCE_FREE_ASSESSMENTS_VIEWED,
      resource: 'free_assessments',
      endpoint: '/api/finance/free-assessments',
      method: 'GET',
      details: { filters: req.query },
      ip: req.ip,
      userAgent: req.headers['user-agent']
    }).catch(err => console.error('Audit log error:', err));

    res.json(successResponse({
      assessments: assessmentsWithDetails || [],
      pagination: {
        page: parseInt(page),
        limit: parseInt(limit),
        total: count || 0,
        totalPages: Math.ceil((count || 0) / parseInt(limit))
      }
    }, 'Free assessments fetched successfully'));

  } catch (error) {
    console.error('Get free assessments error:', error);
    res.status(500).json(
      errorResponse('Internal server error while fetching free assessments')
    );
  }
};

module.exports = {
  getDashboard,
  getSessions,
  getDoctorBookings,
  getDoctorFinanceProfile,
  getSessionDetails,
  getPsychologistOptions,
  getClientOptions,
  getSalaryEmployees,
  upsertSalaryEmployee,
  sendReceiptEmail,
  getRevenue,
  getExpenses,
  createExpense,
  approveExpense,
  updateExpense,
  deleteExpense,
  getCommissions,
  updateCommissionRate,
  updateSessionCommission,
  getPendingPayouts,
  processPayout,
  getIncome,
  createIncome,
  updateIncome,
  deleteIncome,
  getExpenseCategories,
  createExpenseCategory,
  getIncomeSources,
  createIncomeSource,
  getPayouts,
  getPayoutDetails,
  getFreeAssessments,
  markPayoutAsPaid,
  getDoctorPayouts
};
