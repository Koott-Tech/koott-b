/**
 * Expertise: Figma's Expertise labels as a mapping layer over the condition vocabulary (story
 * 3.13, requirement 3; F1; Q5 2026-12-13; migration 0048).
 *
 * Therapists are tagged with conditions only (psychologists.area_of_expertise, kind 'condition'
 * values). Each active `tag_options` row of kind 'expertise' names the conditions it stands for
 * (`conditions`); a therapist "has" an Expertise when any of those conditions is in their
 * area_of_expertise. The public list and /details answer that as `expertise` (the Expertise
 * values, in sort_order). The conditions are the exact values stored plus those the free text
 * names (utils/concernMatcher, 18 Dec design update): most rows came from Wix as phrases.
 *
 *   const vocab = await readVocabulary();       // one read of tag_options; never throws
 *   expertiseFor(psych.area_of_expertise, vocab.expertise)   → ['anxiety-disorders', ...]
 *   vocab.conditions                            → Set of active condition values
 *
 * Before migration 0048 there is no `conditions` column: every therapist's expertise is [].
 * Before 0020 there is no table: both lists are empty. A failed read is logged (no personal data)
 * and answers empty, so the therapist pages still load.
 */
const logger = require('./logger');
const { conditionsFor } = require('./concernMatcher');

const missingColumn = (error) => error?.code === '42703' || /conditions/.test(error?.message || '');
const missingTable = (error) => ['42P01', 'PGRST205'].includes(error?.code);

const EMPTY = () => ({ expertise: [], conditions: new Set(), ready: false });

/** Active condition values and active Expertise rows ({ value, sortOrder, conditions }). */
async function readVocabulary() {
  const { supabaseAdmin } = require('../config/supabase'); // here, so expertiseFor needs no database
  const run = (cols) => supabaseAdmin
    .from('tag_options')
    .select(cols)
    .in('kind', ['condition', 'expertise'])
    .eq('is_active', true)
    .order('sort_order');
  try {
    let { data, error } = await run('kind, value, sort_order, conditions');
    let mapped = true;
    if (error && missingColumn(error) && !missingTable(error)) {
      mapped = false;
      ({ data, error } = await run('kind, value, sort_order'));
    }
    if (error) {
      if (!missingTable(error)) logger.warn({ event: 'expertise.read-failed', err: error }, 'Tag vocabulary could not be read');
      return EMPTY();
    }
    const rows = data || [];
    const conditions = new Set(rows.filter((r) => r.kind === 'condition').map((r) => r.value));
    const expertise = rows
      .filter((r) => r.kind === 'expertise')
      .map((r) => ({
        value: r.value,
        sortOrder: Number.isFinite(Number(r.sort_order)) ? Number(r.sort_order) : 0,
        conditions: mapped && Array.isArray(r.conditions) ? r.conditions : [],
      }))
      .sort((a, b) => a.sortOrder - b.sortOrder || (a.value < b.value ? -1 : a.value > b.value ? 1 : 0));
    return { expertise, conditions, ready: mapped };
  } catch (err) {
    logger.warn({ event: 'expertise.read-failed', err }, 'Tag vocabulary could not be read');
    return EMPTY();
  }
}

/**
 * The Expertise values any of whose conditions the therapist carries, in sort order ([] when none).
 * A therapist carries a condition when area_of_expertise holds its value exactly (as admin and the
 * seeds store it) or names it in free text, as the Wix import does (utils/concernMatcher): the two
 * add up, so a value staff type in admin always counts.
 */
function expertiseFor(areaOfExpertise, expertiseRows) {
  const areas = Array.isArray(areaOfExpertise) ? areaOfExpertise : [];
  const tags = new Set([...areas, ...conditionsFor(areas)]);
  if (!tags.size || !Array.isArray(expertiseRows)) return [];
  return expertiseRows.filter((e) => e.conditions.some((c) => tags.has(c))).map((e) => e.value);
}

module.exports = { readVocabulary, expertiseFor };
