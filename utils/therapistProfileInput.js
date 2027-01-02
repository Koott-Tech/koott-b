/**
 * The checks on a therapist's public profile as staff save it (HR and Admin; POST and PUT
 * /api/admin/psychologists): the photo, the media, the texts and the lists. The voice intro, the
 * concern lines and the qualifications have checks of their own (utils/voiceIntro, utils/qualifications).
 *
 *   CHECKS                   [field, check] in the order they are checked; check(v) → { value } | { error }
 *   checkProfile(body)       → { values } (only the fields that were sent) | { error, field }
 *
 * A link is an https:// address, or a path on the site itself (an upload answers /api/images/…, the
 * first photos are /therapists/<name>.webp). Anything else, such as javascript:, is refused. An address of
 * a file store becomes the one on the site (story 8.3). Empty → null; an empty list → [].
 */
const { parseVideos, parseMedia } = require('./profileLists');

const MAX_URL_LENGTH = 2048;
const MAX_ROWS_LENGTH = 10000;
const THERAPY_KINDS = Object.freeze(['individual', 'couple', 'sexual', 'child']);

function linkInput(value, label) {
  if (value === null || value === undefined) return { value: null };
  if (typeof value !== 'string') return { error: `${label} must be a link.` };
  const v = value.trim();
  if (!v) return { value: null };
  if (v.length > MAX_URL_LENGTH) return { error: `${label} is too long.` };
  const own = require('./imageUrlConverter').sitePathOf(v);
  if (own) return { value: own };
  const refused = { error: `${label} must be an https:// link.` };
  if (/[\s\\|]/.test(v)) return refused;
  if (/^\/(?!\/)/.test(v)) return { value: v };
  try {
    const url = new URL(v);
    return url.protocol === 'https:' && url.hostname ? { value: v } : refused;
  } catch (_) { return refused; }
}

function textInput(value, label, max) {
  if (value === null || value === undefined) return { value: null };
  if (typeof value !== 'string') return { error: `${label} must be text.` };
  const v = value.replace(/\r\n/g, '\n').trim();
  return v.length > max ? { error: `${label} can be up to ${max} characters.` } : { value: v || null };
}

/** The line format of utils/profileLists, every link in it checked. */
function rowsInput(value, label, parse) {
  const text = textInput(value, label, MAX_ROWS_LENGTH);
  if (text.error || !text.value) return text;
  for (const row of parse(text.value)) {
    for (const key of ['url', 'thumb']) {
      const link = linkInput(row[key], `${label}: the ${key === 'url' ? 'link' : 'picture'} of “${row.title.slice(0, 60)}”`);
      if (link.error) return link;
    }
  }
  return text;
}

function listInput(value, label, { max = 50, length = 80, allowed } = {}) {
  if (value === null || value === undefined) return { value: [] };
  if (!Array.isArray(value) || value.some((v) => typeof v !== 'string')) return { error: `${label} must be a list.` };
  const out = [...new Set(value.map((v) => v.trim()).filter(Boolean))];
  if (out.length > max) return { error: `${label}: choose up to ${max}.` };
  if (out.some((v) => v.length > length)) return { error: `${label}: each can be up to ${length} characters.` };
  if (allowed && out.some((v) => !allowed.includes(v))) return { error: `${label}: one of these is not on the list.` };
  return { value: out };
}

const link = (label) => (v) => linkInput(v, label);
const text = (label, max) => (v) => textInput(v, label, max);

const CHECKS = Object.freeze([
  ['cover_image_url', link('The photo')],
  ['profile_picture_url', link('The photo')],
  ['intro_video_url', link('The intro video')],
  ['intro_video_thumb', link('The intro video’s picture')],
  ['profile_videos', (v) => rowsInput(v, 'Videos', parseVideos)],
  ['profile_media', (v) => rowsInput(v, 'Writing and media', parseMedia)],
  ['approaches', text('Approaches', MAX_ROWS_LENGTH)],
  ['registration_number', text('The registration number', 100)],
  ...['ug_college', 'pg_college', 'mphil_college', 'phd_college'].map((f) => [f, text('A qualification', 300)]),
  ...[1, 2, 3].flatMap((n) => [[`faq_question_${n}`, text('A question', 300)], [`faq_answer_${n}`, text('An answer', 3000)]]),
  ['seo_title', text('The search title', 200)],
  ['seo_description', text('The search description', 500)],
  ['office_address', text('The clinic address', 500)],
  ['office_maps_url', link('The map link')],
  ['languages', (v) => listInput(v, 'Languages')],
  ['therapy_methods', (v) => listInput(v, 'Therapy methods')],
  ['concerns', (v) => listInput(v, 'Concerns')],
  ['therapy_kinds', (v) => listInput(v, 'Kinds of therapy', { allowed: THERAPY_KINDS })],
  ['card_tags', (v) => listInput(v, 'Card tags', { max: 3, length: 60 })],
]);

function checkProfile(body) {
  const values = {};
  for (const [field, check] of CHECKS) {
    if (body?.[field] === undefined) continue;
    const checked = check(body[field]);
    if (checked.error) return { error: checked.error, field };
    values[field] = checked.value;
  }
  // One photo: the public pages read cover_image_url, the dashboards and emails profile_picture_url.
  if (values.cover_image_url !== undefined && values.profile_picture_url === undefined) values.profile_picture_url = values.cover_image_url;
  return { values };
}

module.exports = { CHECKS, checkProfile, linkInput, THERAPY_KINDS };
