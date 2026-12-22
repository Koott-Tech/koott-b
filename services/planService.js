/**
 * The plans Koott sells (story 8.1; R8; OQ-1; migration 0047 `plans`).
 *
 * One place decides whether a plan can be bought, for the public list (GET /api/plans) and
 * for 8.2's orders:
 *
 *   isBuyable(plan)      true only for an on-sale package with a price above 0, a session
 *                        count and a validity
 *   missingForSale(plan) what a package still lacks: 'price', 'sessions', 'validity'
 *                        (empty for a per-session plan: that is paid through booking)
 *   planOrderPrice(plan) what an order for it is charged, or null when it cannot be bought
 *   publicPlan(row)      the display fields a visitor gets, plus `buyable`; never who
 *                        changed it, ids, therapist types or status
 *   staffPlan(row)       every column, plus `buyable` and `missing`
 *   validatePlan(input, { partial })  → { value } | { error: { field, message } }
 *
 * Reads and writes through supabaseAdmin.from('plans') only (AD-15). A plan is never deleted:
 * retiring sets status 'retired', so a purchase that points at it keeps its plan.
 */
const { supabaseAdmin } = require('../config/supabase');
const { orderPrice } = require('../utils/orderPrice');

const KINDS = Object.freeze(['per_session', 'package']);
const STATUSES = Object.freeze(['draft', 'on_sale', 'retired']);
const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/; // as 0047's check
const PUBLIC_FIELDS = Object.freeze(['slug', 'name', 'kind', 'price', 'unit', 'note', 'features', 'highlight', 'session_count', 'validity_days']);
const STAFF_FIELDS = Object.freeze(['id', ...PUBLIC_FIELDS, 'therapist_types', 'status', 'sort_order', 'created_at', 'updated_at', 'updated_by']);
const LIMITS = Object.freeze({ slug: 80, name: 120, line: 200, features: 20, sessions: 1000, validityDays: 3650, price: 10000000 });

/** Before migration 0047 the table does not exist; the public read answers an empty list. */
const notMigrated = (error) => error?.code === '42P01' || error?.code === 'PGRST205'
  || /does not exist|could not find the table/i.test(error?.message || '');

const priceOf = (v) => (v === null || v === undefined || v === '' ? null : Number(v));

/** A row as koott-b answers it: numeric price as a number, lists always lists. */
function normalise(row) {
  if (!row) return row;
  return {
    ...row,
    price: priceOf(row.price),
    features: Array.isArray(row.features) ? row.features : [],
    therapist_types: Array.isArray(row.therapist_types) ? row.therapist_types : [],
    highlight: Boolean(row.highlight),
  };
}

function missingForSale(plan) {
  if (!plan || plan.kind !== 'package') return [];
  const missing = [];
  if (orderPrice(priceOf(plan.price)) === null) missing.push('price');
  if (!(Number.isInteger(plan.session_count) && plan.session_count >= 1)) missing.push('sessions');
  if (!(Number.isInteger(plan.validity_days) && plan.validity_days >= 1)) missing.push('validity');
  return missing;
}

function isBuyable(plan) {
  return Boolean(plan && plan.kind === 'package' && plan.status === 'on_sale' && missingForSale(plan).length === 0);
}

/** What an order for this plan is charged, or null when it cannot be bought (story 8.2's orders). */
const planOrderPrice = (plan) => (isBuyable(plan) ? orderPrice(plan.price) : null);

function publicPlan(row) {
  const plan = normalise(row);
  return { ...Object.fromEntries(PUBLIC_FIELDS.map((k) => [k, plan[k] === undefined ? null : plan[k]])), buyable: isBuyable(plan) };
}

function staffPlan(row) {
  const plan = normalise(row);
  return {
    ...Object.fromEntries(STAFF_FIELDS.map((k) => [k, plan[k] === undefined ? null : plan[k]])),
    buyable: isBuyable(plan),
    missing: missingForSale(plan),
  };
}

// ── Validation ────────────────────────────────────────────────────────────────────────────
const bad = (field, message) => ({ error: { field, message } });
const text = (v) => (v === null || v === undefined ? '' : v);

/** A positive whole number, null (unknown), or undefined when it is not one. */
function countOrNull(v, max) {
  if (v === null || v === '') return null;
  const n = typeof v === 'string' && /^\d+$/.test(v.trim()) ? Number(v) : v;
  return Number.isInteger(n) && n >= 1 && n <= max ? n : undefined;
}

/**
 * Check what staff sent. `partial` (an edit): only the fields present are checked and
 * returned (anything else in the body — id, times, updated_by — is ignored). A create needs a
 * slug, a name and a kind. Therapist types are checked against the
 * vocabulary separately (unknownTherapistTypes), since that needs a read.
 */
function validatePlan(input, { partial = false } = {}) {
  const body = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const has = (k) => Object.prototype.hasOwnProperty.call(body, k) && body[k] !== undefined;
  const value = {};

  if (!partial || has('name')) {
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    if (!name) return bad('name', 'Name is required.');
    if (name.length > LIMITS.name) return bad('name', `Name can be at most ${LIMITS.name} characters.`);
    value.name = name;
  }
  if (!partial || has('slug')) {
    const slug = typeof body.slug === 'string' ? body.slug.trim() : '';
    if (!slug) return bad('slug', 'Slug is required.');
    if (slug.length > LIMITS.slug || !SLUG_RE.test(slug)) return bad('slug', 'Slug may use lower-case letters, digits and single hyphens.');
    value.slug = slug;
  }
  if (!partial || has('kind')) {
    if (!KINDS.includes(body.kind)) return bad('kind', 'Kind must be per_session or package.');
    value.kind = body.kind;
  }
  if (has('status')) {
    if (!STATUSES.includes(body.status)) return bad('status', 'Status must be draft, on_sale or retired.');
    value.status = body.status;
  } else if (!partial) value.status = 'draft';
  if (has('price')) {
    const raw = body.price;
    if (raw === null || raw === '') value.price = null;
    else {
      const n = typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : raw;
      if (typeof n !== 'number' || !Number.isFinite(n) || n < 0) return bad('price', 'Price must be 0 or more.');
      if (n > LIMITS.price) return bad('price', 'Price is too large.');
      value.price = Math.round(n * 100) / 100;
    }
  } else if (!partial) value.price = null;
  for (const [k, label] of [['unit', 'Unit'], ['note', 'Note']]) {
    if (has(k)) {
      if (body[k] !== null && typeof body[k] !== 'string') return bad(k, `${label} must be text.`);
      const v = text(body[k]).trim();
      if (v.length > LIMITS.line) return bad(k, `${label} can be at most ${LIMITS.line} characters.`);
      value[k] = v;
    } else if (!partial) value[k] = '';
  }
  if (has('features')) {
    const f = body.features;
    if (!Array.isArray(f) || f.some((line) => typeof line !== 'string')) return bad('features', 'Features must be a list of lines.');
    const lines = f.map((line) => line.trim()).filter(Boolean);
    if (lines.length > LIMITS.features) return bad('features', `A plan can have at most ${LIMITS.features} feature lines.`);
    if (lines.some((line) => line.length > LIMITS.line)) return bad('features', `Each feature line can be at most ${LIMITS.line} characters.`);
    value.features = lines;
  } else if (!partial) value.features = [];
  if (has('highlight')) {
    if (typeof body.highlight !== 'boolean') return bad('highlight', 'Highlight must be true or false.');
    value.highlight = body.highlight;
  } else if (!partial) value.highlight = false;
  if (has('session_count')) {
    const n = countOrNull(body.session_count, LIMITS.sessions);
    if (n === undefined) return bad('session_count', 'Sessions must be a whole number, 1 or more.');
    value.session_count = n;
  } else if (!partial) value.session_count = null;
  if (has('validity_days')) {
    const n = countOrNull(body.validity_days, LIMITS.validityDays);
    if (n === undefined) return bad('validity_days', 'Validity must be a whole number of days, 1 or more.');
    value.validity_days = n;
  } else if (!partial) value.validity_days = null;
  if (has('therapist_types')) {
    const t = body.therapist_types;
    if (!Array.isArray(t) || t.some((v) => typeof v !== 'string' || !v.trim())) return bad('therapist_types', 'Therapist types must be a list of type tags.');
    value.therapist_types = [...new Set(t.map((v) => v.trim()))];
  } else if (!partial) value.therapist_types = [];
  if (has('sort_order')) {
    const n = typeof body.sort_order === 'string' && /^-?\d+$/.test(body.sort_order.trim()) ? Number(body.sort_order) : body.sort_order;
    if (!Number.isInteger(n) || Math.abs(n) > 1000000) return bad('sort_order', 'Order must be a whole number.');
    value.sort_order = n;
  }
  return { value };
}

// ── Reads and writes ──────────────────────────────────────────────────────────────────────
const plans = () => supabaseAdmin.from('plans');

/** On-sale plans in page order: { plans: [publicPlan], ready }. */
async function listOnSale() {
  const { data, error } = await plans()
    .select([...PUBLIC_FIELDS, 'status', 'sort_order', 'created_at'].join(', '))
    .eq('status', 'on_sale')
    .order('sort_order', { ascending: true })
    .order('created_at', { ascending: true });
  if (error) {
    if (notMigrated(error)) return { plans: [], ready: false };
    throw error;
  }
  return { plans: (data || []).map(publicPlan), ready: true };
}

/** Every plan, every status, in page order: [staffPlan]. */
async function listAll() {
  const { data, error } = await plans()
    .select(STAFF_FIELDS.join(', '))
    .order('sort_order', { ascending: true })
    .order('created_at', { ascending: true });
  if (error) throw error;
  return (data || []).map(staffPlan);
}

async function getById(id) {
  const { data, error } = await plans().select(STAFF_FIELDS.join(', ')).eq('id', id).maybeSingle();
  if (error) throw error;
  return data ? normalise(data) : null;
}

/** Is the slug used by a plan other than exceptId? */
async function slugTaken(slug, exceptId = null) {
  let q = plans().select('id').eq('slug', slug);
  if (exceptId) q = q.neq('id', exceptId);
  const { data, error } = await q.limit(1);
  if (error) throw error;
  return Boolean(data && data.length);
}

/** The given type tags that are not in 0020's vocabulary (tag_options kind 'type'). */
async function unknownTherapistTypes(types) {
  if (!types || !types.length) return [];
  const { data, error } = await supabaseAdmin.from('tag_options').select('value').eq('kind', 'type').in('value', types);
  if (error) throw error;
  const known = new Set((data || []).map((r) => r.value));
  return types.filter((t) => !known.has(t));
}

/** The next place at the end of the list (sort_order steps of 10, as the seed). */
async function nextSortOrder() {
  const { data, error } = await plans().select('sort_order').order('sort_order', { ascending: false }).limit(1);
  if (error) throw error;
  const last = data && data[0] && Number.isInteger(data[0].sort_order) ? data[0].sort_order : 0;
  return last + 10;
}

async function insertPlan(value, userId) {
  const now = new Date().toISOString();
  const row = {
    ...value,
    sort_order: Number.isInteger(value.sort_order) ? value.sort_order : await nextSortOrder(),
    created_at: now,
    updated_at: now,
    updated_by: userId || null,
  };
  const { data, error } = await plans().insert(row).select(STAFF_FIELDS.join(', ')).single();
  if (error) throw error;
  return normalise(data);
}

async function updatePlanRow(id, patch, userId) {
  const { data, error } = await plans()
    .update({ ...patch, updated_at: new Date().toISOString(), updated_by: userId || null })
    .eq('id', id)
    .select(STAFF_FIELDS.join(', '))
    .single();
  if (error) throw error;
  return normalise(data);
}

/** The fields whose value differs: { field: { from, to } } (lists compared by content). */
function changesBetween(before, patch) {
  const same = (a, b) => JSON.stringify(a === undefined ? null : a) === JSON.stringify(b === undefined ? null : b);
  return Object.fromEntries(Object.entries(patch)
    .filter(([k, v]) => !same(k === 'price' ? priceOf(before[k]) : before[k], v))
    .map(([k, v]) => [k, { from: k === 'price' ? priceOf(before[k]) : (before[k] === undefined ? null : before[k]), to: v }]));
}

module.exports = {
  KINDS, STATUSES, SLUG_RE, PUBLIC_FIELDS, STAFF_FIELDS,
  isBuyable, planOrderPrice, missingForSale, publicPlan, staffPlan, validatePlan, changesBetween,
  listOnSale, listAll, getById, slugTaken, unknownTherapistTypes, insertPlan, updatePlanRow,
};
