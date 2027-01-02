/**
 * The tag vocabulary (migration 0020).
 *
 *   GET  /api/tags              every kind, for the booking filters
 *   GET  /api/admin/tags        the same, plus inactive values
 *   POST /api/admin/tags        add or edit a value
 *
 * Values are controlled rather than typed: seven therapists had produced 37
 * different conditions, most used once, and the booking filter is built from
 * whatever is stored. The admin picks from these lists instead.
 *
 * Kind 'expertise' (story 3.13, requirement 3; migration 0048): Figma's Expertise labels, each
 * mapped onto condition values in `conditions`. Its rows answer
 * { value, label, sortOrder, isActive, conditions }; every other kind's rows are unchanged
 * ({ value, label, sortOrder, isActive }). A save of an expertise row may send `conditions`
 * (one or more existing condition values; an unknown one refuses the save with 400).
 *
 * The public read is open. It is a list of therapy topics and languages with no
 * one's data in it, the booking page needs it before anyone signs in, and the
 * kinds clients never see are left out rather than filtered in the browser.
 */

const { supabaseAdmin } = require('../config/supabase');
const { successResponse, errorResponse } = require('../utils/helpers');
const { fail } = require('../utils/envelope');

/** Everything a client can filter by. Team and employment are internal. */
const PUBLIC_KINDS = ['condition', 'language', 'method', 'type', 'mode', 'expertise'];
/** The kind whose rows map onto conditions (tag_options.conditions, 0048). */
const EXPERTISE = 'expertise';
const MAX_CONDITIONS = 50;
const ALL_KINDS = [...PUBLIC_KINDS, 'employment'];

/** Before migration 0020 the table does not exist; the page should still load. */
const notMigrated = (error) => error?.code === '42P01'
  || /does not exist/i.test(error?.message || '');

const EMPTY = () => Object.fromEntries(ALL_KINDS.map((k) => [k, []]));

/** Rows grouped by kind, each already in display order. */
async function readTags({ kinds, includeInactive = false }) {
  const run = (cols) => {
    let q = supabaseAdmin
      .from('tag_options')
      .select(cols)
      .in('kind', kinds)
      .order('kind')
      .order('sort_order');
    if (!includeInactive) q = q.eq('is_active', true);
    return q;
  };

  let { data, error } = await run('kind, value, label, sort_order, is_active, conditions');
  // Before 0048 there is no `conditions` column: expertise rows (none yet) answer conditions [].
  if (error && error.code === '42703') ({ data, error } = await run('kind, value, label, sort_order, is_active'));
  if (error) {
    if (notMigrated(error)) return { tags: EMPTY(), ready: false };
    throw error;
  }

  const tags = Object.fromEntries(kinds.map((k) => [k, []]));
  (data || []).forEach((r) => {
    const item = { value: r.value, label: r.label, sortOrder: r.sort_order, isActive: r.is_active };
    if (r.kind === EXPERTISE) item.conditions = Array.isArray(r.conditions) ? r.conditions : [];
    (tags[r.kind] ||= []).push(item);
  });
  return { tags, ready: true };
}

/**
 * An expertise row's `conditions`, checked: a list of one or more existing condition values
 * (any state; slugged like `value`). Answers { conditions } or { error } (a message for a 400).
 * undefined → { conditions: undefined } (an edit that does not send them keeps the stored ones).
 */
async function checkConditions(raw) {
  if (raw === undefined) return { conditions: undefined };
  if (!Array.isArray(raw) || raw.some((c) => typeof c !== 'string')) return { error: 'conditions must be a list of condition values' };
  const conditions = [...new Set(raw.map((c) => c.trim().toLowerCase().replace(/\s+/g, '-')).filter(Boolean))];
  if (!conditions.length) return { error: 'An Expertise row needs at least one condition' };
  if (conditions.length > MAX_CONDITIONS) return { error: `Keep it to ${MAX_CONDITIONS} conditions or fewer` };
  const { data, error } = await supabaseAdmin.from('tag_options').select('value').eq('kind', 'condition').in('value', conditions);
  if (error) throw error;
  const known = new Set((data || []).map((r) => r.value));
  const unknown = conditions.filter((c) => !known.has(c));
  if (unknown.length) return { error: `Unknown condition: ${unknown.join(', ')}`, unknown };
  return { conditions };
}

/** The lists the booking filters are built from. */
const publicTags = async (req, res) => {
  try {
    const { tags, ready } = await readTags({ kinds: PUBLIC_KINDS });
    res.set('Cache-Control', 'public, max-age=300');
    return res.json(successResponse({ tags, ready }, 'Tag options'));
  } catch (error) {
    console.error('Get tag options error:', error);
    return res.status(500).json(errorResponse('Could not load tag options'));
  }
};

/** Everything, including values switched off and the internal kinds. */
const adminTags = async (req, res) => {
  try {
    const { tags, ready } = await readTags({ kinds: ALL_KINDS, includeInactive: true });
    return res.json(successResponse({ tags, ready }, 'Tag options'));
  } catch (error) {
    console.error('Get admin tag options error:', error);
    return res.status(500).json(errorResponse('Could not load tag options'));
  }
};

/**
 * Add a value, or change one.
 *
 * `value` is what therapists carry and what filters compare, so it is written
 * once and then left alone — editing it would orphan every therapist already
 * tagged with it. The label is what people read and is free to change. To
 * retire a value, set is_active false: existing therapists keep it and it stops
 * being offered, which deleting it would not do.
 */
const upsertTag = async (req, res) => {
  const { kind, value, label, sortOrder, isActive } = req.body || {};
  if (!ALL_KINDS.includes(kind)) {
    return res.status(400).json(errorResponse(`kind must be one of: ${ALL_KINDS.join(', ')}`));
  }
  const slug = String(value || '').trim().toLowerCase().replace(/\s+/g, '-');
  if (!slug) return res.status(400).json(errorResponse('value is required'));
  if (!String(label || '').trim()) return res.status(400).json(errorResponse('label is required'));

  try {
    const row = {
      kind,
      value: slug,
      label: String(label).trim(),
      sort_order: Number.isFinite(Number(sortOrder)) ? Number(sortOrder) : 999,
      is_active: isActive !== false,
    };
    if (kind === EXPERTISE) {
      const checked = await checkConditions(req.body.conditions);
      if (checked.error) return fail(res, 400, checked.error, { code: 'INVALID_CONDITIONS', field: 'conditions' });
      if (checked.conditions) {
        row.conditions = checked.conditions;
      } else {
        // A new expertise row must name its conditions; an edit without them keeps the stored ones.
        const { data: existing, error: readError } = await supabaseAdmin
          .from('tag_options').select('value').eq('kind', EXPERTISE).eq('value', slug).maybeSingle();
        if (readError && !notMigrated(readError)) throw readError;
        if (!existing) return fail(res, 400, 'An Expertise row needs at least one condition', { code: 'INVALID_CONDITIONS', field: 'conditions' });
      }
    }
    const { data, error } = await supabaseAdmin
      .from('tag_options')
      .upsert(row, { onConflict: 'kind,value' })
      .select()
      .single();
    if (error) {
      if (notMigrated(error)) {
        return res.status(503).json(errorResponse('Run supabase/migrations/0020_therapist_tags.sql first.'));
      }
      if (error.code === '42703' && kind === EXPERTISE) {
        return fail(res, 503, 'Run supabase/migrations/0048_therapist_voice_expertise_reviews.sql first.');
      }
      throw error;
    }
    return res.json(successResponse(data, 'Tag saved'));
  } catch (error) {
    console.error('Save tag option error:', error);
    return res.status(500).json(errorResponse('Could not save that tag'));
  }
};

module.exports = { publicTags, adminTags, upsertTag, checkConditions, readTags, PUBLIC_KINDS, ALL_KINDS, EXPERTISE };
