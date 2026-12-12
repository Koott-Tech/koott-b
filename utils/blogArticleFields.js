/**
 * The article fields marketing saves on POST / PUT /api/blogs/admin… (story 6.4,
 * requirement 2; migration 0050):
 *
 *   verified_by_slug  an existing blog_authors.slug, or '' / null → null. An unknown slug: 400.
 *   is_editors_pick   true / false (also the strings 'true' / 'false'). Anything else: 400.
 *   key_points        a list of strings, at most KEY_POINTS_MAX, each 1–KEY_POINT_MAX_LENGTH
 *                     characters after trimming (stored trimmed). null → []. Anything else: 400.
 *
 * articleFieldsFrom(body) → { fields } (only the keys the body sent) or { error } (a message
 * for a 400). It reads blog_authors only when a non-empty verified_by_slug is sent.
 */
const { supabaseAdmin } = require('../config/supabase');

const KEY_POINTS_MAX = 8;
const KEY_POINT_MAX_LENGTH = 200;

function editorsPickOf(v) {
  if (v === true || v === 'true') return true;
  if (v === false || v === 'false') return false;
  return undefined;
}

function keyPointsOf(v) {
  if (v === null) return [];
  if (!Array.isArray(v) || v.length > KEY_POINTS_MAX) return undefined;
  const out = [];
  for (const item of v) {
    if (typeof item !== 'string') return undefined;
    const t = item.trim();
    if (!t || t.length > KEY_POINT_MAX_LENGTH) return undefined;
    out.push(t);
  }
  return out;
}

async function articleFieldsFrom(body = {}) {
  const fields = {};
  if (body.verified_by_slug !== undefined) {
    const slug = body.verified_by_slug === null ? '' : String(body.verified_by_slug).trim();
    if (!slug) {
      fields.verified_by_slug = null;
    } else {
      const { data, error } = await supabaseAdmin.from('blog_authors').select('slug').eq('slug', slug).maybeSingle();
      if (error) throw error;
      if (!data) return { error: 'Verified by must be one of the blog authors.' };
      fields.verified_by_slug = data.slug;
    }
  }
  if (body.is_editors_pick !== undefined) {
    const pick = editorsPickOf(body.is_editors_pick);
    if (pick === undefined) return { error: "Editor's pick must be true or false." };
    fields.is_editors_pick = pick;
  }
  if (body.key_points !== undefined) {
    const points = keyPointsOf(body.key_points);
    if (points === undefined) {
      return { error: `Key points must be a list of at most ${KEY_POINTS_MAX}, each 1–${KEY_POINT_MAX_LENGTH} characters.` };
    }
    fields.key_points = points;
  }
  return { fields };
}

module.exports = { articleFieldsFrom, KEY_POINTS_MAX, KEY_POINT_MAX_LENGTH };
