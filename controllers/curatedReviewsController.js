/**
 * Curated reviews, initials only (story 3.13, requirement 6; H3; migration 0048).
 *
 *   GET    /api/public/reviews          no login: the active reviews by sort_order, at most 20,
 *                                       { reviews: [{ id, quote, initials, rating, concern, sessions, reviewedOn }] }
 *   GET    /api/admin/reviews           admin / superadmin / marketing: every review, hidden ones too
 *   POST   /api/admin/reviews           add one
 *   PUT    /api/admin/reviews/:id       change any field
 *   DELETE /api/admin/reviews/:id       remove one (the audit entry keeps what it said)
 *
 * No name, photo, client id or session id is in the table or any answer: `initials` must be one or
 * two capital letters, each with an optional full stop ("A.", "A. K."); anything else is 400.
 * Every write is audited (REVIEW_CREATED / REVIEW_UPDATED / REVIEW_DELETED, utils/auditActions):
 * the review and each field changed (old and new), and who. The routes clear koott-f's `pages` tag
 * once the write answers 2xx (utils/revalidate); koott-b's own public cache is cleared by any
 * successful write (utils/cache clearPublicCacheOnWrite). Invalid input answers
 * 400 { success: false, message, code: 'INVALID_REVIEW', field } and changes nothing.
 */
const { supabaseAdmin } = require('../config/supabase');
const auditLogger = require('../utils/auditLogger');
const AUDIT = require('../utils/auditActions').A;
const logger = require('../utils/logger');
const { fail } = require('../utils/envelope');
const { successResponse } = require('../utils/helpers');

const TABLE = 'curated_reviews';
const PUBLIC_LIMIT = 20;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** One or two capital letters, each with an optional full stop, one optional space between. */
const INITIALS_RE = /^[A-Z]\.?( ?[A-Z]\.?)?$/;
const YMD_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_QUOTE = 1000;
const MAX_CONCERN = 120;

const COLUMNS = 'id, quote, initials, rating, concern, sessions, reviewed_on, sort_order, is_active, created_at, updated_at, updated_by';
const missingTable = (error) => ['42P01', 'PGRST205'].includes(error?.code);

/** The public shape: no staff field. */
const publicReview = (r) => ({
  id: r.id,
  quote: r.quote,
  initials: r.initials,
  rating: r.rating,
  concern: r.concern ?? null,
  sessions: r.sessions ?? null,
  reviewedOn: r.reviewed_on ?? null,
});

/** The staff shape: the public one plus order, visibility and times. */
const staffReview = (r) => ({
  ...publicReview(r),
  sortOrder: r.sort_order ?? 0,
  isActive: r.is_active !== false,
  createdAt: r.created_at ?? null,
  updatedAt: r.updated_at ?? null,
});

const isRealDate = (ymd) => {
  if (!YMD_RE.test(ymd)) return false;
  const d = new Date(`${ymd}T12:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === ymd;
};

/** body field → [column, check(value) → { value } | { message }] */
const FIELDS = {
  quote: ['quote', (v) => {
    const q = typeof v === 'string' ? v.trim() : '';
    if (!q) return { message: 'Write the review text.' };
    if (q.length > MAX_QUOTE) return { message: `Keep the review to ${MAX_QUOTE} characters or fewer.` };
    return { value: q };
  }],
  initials: ['initials', (v) => {
    const i = typeof v === 'string' ? v.trim() : '';
    if (!INITIALS_RE.test(i)) return { message: 'Initials only: one or two capital letters, e.g. "A." or "A. K."' };
    return { value: i };
  }],
  rating: ['rating', (v) => {
    const n = Number(v);
    if (v === null || v === '' || !Number.isInteger(n) || n < 1 || n > 5) return { message: 'The rating is a whole number from 1 to 5.' };
    return { value: n };
  }],
  concern: ['concern', (v) => {
    if (v === null || v === undefined || (typeof v === 'string' && !v.trim())) return { value: null };
    if (typeof v !== 'string') return { message: 'The concern must be text.' };
    if (v.trim().length > MAX_CONCERN) return { message: `Keep the concern to ${MAX_CONCERN} characters or fewer.` };
    return { value: v.trim() };
  }],
  sessions: ['sessions', (v) => {
    if (v === null || v === undefined || v === '') return { value: null };
    const n = Number(v);
    if (!Number.isInteger(n) || n < 1 || n > 10000) return { message: 'Sessions is a whole number from 1.' };
    return { value: n };
  }],
  reviewedOn: ['reviewed_on', (v) => {
    if (v === null || v === undefined || v === '') return { value: null };
    if (typeof v !== 'string' || !isRealDate(v)) return { message: 'The review date is a date (YYYY-MM-DD).' };
    return { value: v };
  }],
  sortOrder: ['sort_order', (v) => {
    const n = Number(v);
    if (v === null || v === '' || !Number.isInteger(n) || Math.abs(n) > 1000000) return { message: 'The order is a whole number.' };
    return { value: n };
  }],
  isActive: ['is_active', (v) => {
    if (typeof v !== 'boolean') return { message: 'Shown must be true or false.' };
    return { value: v };
  }],
};
const REQUIRED = ['quote', 'initials', 'rating'];

/** { value: { column: value } } or { error: { field, message } }. partial: only the fields sent. */
function validateReview(body, { partial }) {
  const src = body && typeof body === 'object' ? body : {};
  const value = {};
  for (const [field, [column, check]] of Object.entries(FIELDS)) {
    if (src[field] === undefined) {
      if (!partial && REQUIRED.includes(field)) return { error: { field, message: check(undefined).message } };
      continue;
    }
    const r = check(src[field]);
    if (r.message) return { error: { field, message: r.message } };
    value[column] = r.value;
  }
  return { value };
}

const invalid = (res, { field, message }) => fail(res, 400, message, { code: 'INVALID_REVIEW', field });
const notFound = (res) => fail(res, 404, 'Review not found.', 'REVIEW_NOT_FOUND');
const failed = (res, err, what) => {
  logger.error({ err, event: `reviews.${what}-failed` }, 'Reviews request failed');
  return fail(res, 500, 'Could not save the review. Please try again.');
};

async function getById(id) {
  const { data, error } = await supabaseAdmin.from(TABLE).select(COLUMNS).eq('id', id).maybeSingle();
  if (error) throw error;
  return data || null;
}

/** Audit details: the review (no person: initials only) and { column: { from, to } } per change. */
const details = (r, changes) => ({ review_id: r.id, initials: r.initials, changes });

const publicList = async (req, res) => {
  try {
    const { data, error } = await supabaseAdmin
      .from(TABLE)
      .select('id, quote, initials, rating, concern, sessions, reviewed_on')
      .eq('is_active', true)
      .order('sort_order', { ascending: true })
      .order('created_at', { ascending: true })
      .limit(PUBLIC_LIMIT);
    if (error && !missingTable(error)) throw error;
    return res.json({ success: true, data: { reviews: (data || []).map(publicReview) } });
  } catch (err) {
    logger.error({ err, event: 'reviews.public-list-failed' }, 'Reviews list failed');
    return fail(res, 500, 'Could not load reviews. Please try again.');
  }
};

const adminList = async (req, res) => {
  try {
    const { data, error } = await supabaseAdmin
      .from(TABLE)
      .select(COLUMNS)
      .order('sort_order', { ascending: true })
      .order('created_at', { ascending: true });
    if (error) {
      if (missingTable(error)) return res.json(successResponse({ reviews: [], ready: false }, 'Reviews'));
      throw error;
    }
    return res.json(successResponse({ reviews: (data || []).map(staffReview), ready: true }, 'Reviews'));
  } catch (err) {
    logger.error({ err, event: 'reviews.admin-list-failed' }, 'Reviews list failed');
    return fail(res, 500, 'Could not load reviews. Please try again.');
  }
};

const create = async (req, res) => {
  try {
    const { value, error } = validateReview(req.body, { partial: false });
    if (error) return invalid(res, error);
    const now = new Date().toISOString();
    const { data, error: insertError } = await supabaseAdmin
      .from(TABLE)
      .insert({ sort_order: 0, is_active: true, ...value, created_at: now, updated_at: now, updated_by: req.user.id })
      .select(COLUMNS)
      .single();
    if (insertError) throw insertError;
    const changes = Object.fromEntries(Object.entries(value).map(([k, v]) => [k, { from: null, to: v }]));
    await auditLogger.logRequest(req, AUDIT.REVIEW_CREATED, 'curated_review', data.id, details(data, changes));
    return res.status(201).json(successResponse({ review: staffReview(data) }, 'Review added'));
  } catch (err) {
    return failed(res, err, 'create');
  }
};

const update = async (req, res) => {
  try {
    const { id } = req.params;
    if (!UUID_RE.test(String(id))) return notFound(res);
    const { value, error } = validateReview(req.body, { partial: true });
    if (error) return invalid(res, error);
    const before = await getById(id);
    if (!before) return notFound(res);

    const changes = {};
    Object.entries(value).forEach(([column, to]) => {
      if ((before[column] ?? null) !== to) changes[column] = { from: before[column] ?? null, to };
    });
    if (!Object.keys(changes).length) {
      return res.json(successResponse({ review: staffReview(before), changed: false }, 'No change'));
    }
    const patch = Object.fromEntries(Object.entries(changes).map(([k, c]) => [k, c.to]));
    const { data, error: updateError } = await supabaseAdmin
      .from(TABLE)
      .update({ ...patch, updated_at: new Date().toISOString(), updated_by: req.user.id })
      .eq('id', id)
      .select(COLUMNS)
      .single();
    if (updateError) throw updateError;
    await auditLogger.logRequest(req, AUDIT.REVIEW_UPDATED, 'curated_review', id, details(data, changes));
    return res.json(successResponse({ review: staffReview(data), changed: true }, 'Review saved'));
  } catch (err) {
    return failed(res, err, 'update');
  }
};

const remove = async (req, res) => {
  try {
    const { id } = req.params;
    if (!UUID_RE.test(String(id))) return notFound(res);
    const before = await getById(id);
    if (!before) return notFound(res);
    const { error } = await supabaseAdmin.from(TABLE).delete().eq('id', id);
    if (error) throw error;
    // The entry keeps what the review said, so a deletion can be put back by hand.
    const gone = Object.fromEntries(['quote', 'initials', 'rating', 'concern', 'sessions', 'reviewed_on', 'sort_order', 'is_active']
      .map((k) => [k, { from: before[k] ?? null, to: null }]));
    await auditLogger.logRequest(req, AUDIT.REVIEW_DELETED, 'curated_review', id, details(before, gone));
    return res.json(successResponse({ id, deleted: true }, 'Review deleted'));
  } catch (err) {
    return failed(res, err, 'delete');
  }
};

module.exports = { publicList, adminList, create, update, remove, validateReview, INITIALS_RE, PUBLIC_LIMIT };
