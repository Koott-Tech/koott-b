/**
 * Public therapist reads, no login:
 *
 *   GET /api/public/psychologists              the listed therapists (is_active), as cards.
 *                                              Moved here from server.js; same path, query and
 *                                              envelope, plus slug / seo_title / seo_description.
 *   GET /api/public/psychologists/:id/details  one therapist's full profile (education, FAQs,
 *                                              profile lists, counts and reviews). Moved here
 *                                              from server.js; no email since 15.1 follow-up.
 *   GET /api/public/psychologists/by-slug/:slug one therapist by public URL slug (migration 0041),
 *                                              listed or not: a profile kept only so its old
 *                                              koott.in URL still opens (is_active = false) is
 *                                              found too, with bookable: false. 404 when unknown.
 *
 * All answers are built from whitelists (utils/publicPsychologistFormat.js): never email,
 * phone, user_id, password, Google or calendar fields. The free-assessment account is never returned.
 */
const { supabaseAdmin } = require('../config/supabase');
const { formatPublicPsychologist, formatPublicPsychologistCard } = require('../utils/publicPsychologistFormat');
const { profileLists } = require('../utils/profileLists');
const { profileStats } = require('../utils/therapistStats');

const LIST_COLUMNS = [
  'id', 'first_name', 'last_name', 'area_of_expertise', 'description', 'card_intro',
  'experience_years', 'cover_image_url', 'individual_session_price', 'display_order', 'created_at',
  'designation', 'specialist_category', 'better_parent_pricing', 'session_modes', 'languages',
  'slug', 'seo_title', 'seo_description',
];

/** Lower-case letters, digits and single hyphens (the 0041 check). */
const SLUG_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;

const assessmentEmail = () => (process.env.FREE_ASSESSMENT_PSYCHOLOGIST_EMAIL || 'assessment.koott@gmail.com').toLowerCase();

/** "column … does not exist" for one of the optional columns: card_intro (0003) or slug/seo (0041). */
const OPTIONAL = [
  { re: /card_intro/, cols: ['card_intro'], migration: '0003_psychologist_card_intro.sql' },
  { re: /slug|seo_title|seo_description/, cols: ['slug', 'seo_title', 'seo_description'], migration: '0041_psychologist_slug_seo.sql' },
];

/**
 * Runs `query(columns)`; while it fails because an optional column is missing (a database
 * the migration has not reached yet), drops those columns and tries again rather than
 * taking the page down.
 */
async function selectTolerant(query, columns) {
  let cols = [...columns];
  let result = await query(cols.join(', '));
  for (let i = 0; i < OPTIONAL.length && result.error?.code === '42703'; i += 1) {
    const missing = OPTIONAL.find((o) => o.re.test(result.error.message || '') && o.cols.some((c) => cols.includes(c)));
    if (!missing) break;
    console.warn(`psychologists is missing ${missing.cols.join('/')} — run supabase/migrations/${missing.migration}`);
    cols = cols.filter((c) => !missing.cols.includes(c));
    result = await query(cols.join(', '));
  }
  return result;
}

/** display_order first (ascending), unordered after; newest first within a tie. */
function byDisplayOrder(a, b) {
  const aOrder = a.display_order ?? null;
  const bOrder = b.display_order ?? null;
  if (aOrder !== null && bOrder === null) return -1;
  if (aOrder === null && bOrder !== null) return 1;
  if (aOrder !== null && bOrder !== null && aOrder !== bOrder) return aOrder - bOrder;
  return new Date(b.created_at) - new Date(a.created_at);
}

async function list(req, res) {
  try {
    const { data, error } = await selectTolerant((columns) => supabaseAdmin
      .from('psychologists')
      .select(columns)
      .neq('email', assessmentEmail())
      .eq('is_active', true) // Only listed therapists on client-facing pages
      .order('created_at', { ascending: false }), LIST_COLUMNS);

    if (error) {
      console.error('Error fetching psychologists:', error.message);
      throw new Error('Failed to fetch psychologists');
    }

    const psychologists = [...(data || [])].sort(byDisplayOrder);
    const formattedPsychologists = psychologists.map(formatPublicPsychologistCard).filter(Boolean);

    // 5 minutes browser cache, 1 hour CDN (egress reduction)
    res.set({
      'Cache-Control': 'public, max-age=300, s-maxage=3600',
      ETag: `"psychologists-${Date.now()}"`,
    });
    res.json({
      success: true,
      data: {
        psychologists: formattedPsychologists,
        cache_version: Date.now(), // frontend cache invalidation
      },
    });
  } catch (error) {
    console.error('Error fetching psychologists:', error.message);
    res.status(500).json({ success: false, error: 'Failed to fetch psychologists', message: error.message });
  }
}

const notFound = (res) => res.status(404).json({ success: false, error: 'Psychologist not found' });

async function bySlug(req, res) {
  const slug = String(req.params.slug || '').toLowerCase();
  if (!SLUG_RE.test(slug) || slug.length > 120) return notFound(res);
  try {
    const { data, error } = await supabaseAdmin
      .from('psychologists')
      .select([...LIST_COLUMNS, 'is_active'].join(', '))
      .eq('slug', slug)
      .neq('email', assessmentEmail())
      .maybeSingle();

    if (error) {
      // Before migration 0041 there are no slugs, so nothing can be found.
      if (error.code === '42703') return notFound(res);
      console.error('Error fetching psychologist by slug:', error.message);
      return res.status(500).json({ success: false, error: 'Failed to fetch psychologist' });
    }
    if (!data) return notFound(res);

    const psychologist = { ...formatPublicPsychologistCard(data), bookable: data.is_active === true };
    res.json({ success: true, data: { psychologist } });
  } catch (error) {
    console.error('Error fetching psychologist by slug:', error.message);
    res.status(500).json({ success: false, error: 'Failed to fetch psychologist' });
  }
}

/** The full public profile, by id. */
async function details(req, res) {
  try {
    const { psychologistId } = req.params;
    const { data: psychologist, error } = await supabaseAdmin
      .from('psychologists')
      .select('*')
      .eq('id', psychologistId)
      .single();

    if (error || !psychologist) {
      if (error && error.code !== 'PGRST116' && error.code !== '22P02') console.error('Error fetching psychologist details:', error.message);
      return res.status(404).json({ success: false, error: 'Psychologist not found' });
    }

    const formattedPsychologist = formatPublicPsychologist(psychologist);
    // Include FAQ + education (studies) + area_of_expertise for profile page (list omits these for payload size)
    Object.assign(formattedPsychologist, {
      faq_question_1: psychologist.faq_question_1 ?? null,
      faq_answer_1: psychologist.faq_answer_1 ?? null,
      faq_question_2: psychologist.faq_question_2 ?? null,
      faq_answer_2: psychologist.faq_answer_2 ?? null,
      faq_question_3: psychologist.faq_question_3 ?? null,
      faq_answer_3: psychologist.faq_answer_3 ?? null,
      ug_college: psychologist.ug_college ?? null,
      pg_college: psychologist.pg_college ?? null,
      mphil_college: psychologist.mphil_college ?? null,
      phd_college: psychologist.phd_college ?? null,
      area_of_expertise: psychologist.area_of_expertise ?? formattedPsychologist.area_of_expertise ?? [],
      specialist_category: psychologist.specialist_category ?? null,
      better_parent_pricing: psychologist.better_parent_pricing ?? null,
      // The Koott 2.0 profile blocks (SQL 0031). Sent parsed, so the page does not have to
      // know the stored line format; absent columns simply come back empty.
      registration_number: psychologist.registration_number ?? null,
      intro_video_url: psychologist.intro_video_url ?? null,
      intro_video_thumb: psychologist.intro_video_thumb ?? null,
      ...profileLists(psychologist),
    });

    // The design's two numbers and its reviews (tracker K-165, K-171), counted from
    // completed sessions. This answer is cached for ten minutes, so the counting runs
    // at most that often per therapist.
    Object.assign(formattedPsychologist, await profileStats(psychologistId));

    res.json({ success: true, data: { psychologist: formattedPsychologist } });
  } catch (error) {
    console.error('Error fetching psychologist details:', error.message);
    res.status(500).json({ success: false, error: 'Failed to fetch psychologist details', message: error.message });
  }
}

module.exports = { list, bySlug, details, LIST_COLUMNS, SLUG_RE };
