/**
 * Public therapist reads, no login:
 *
 *   GET /api/public/psychologists              the therapists shown on koott.in, as cards.
 *                                              Moved here from server.js; same path, query and
 *                                              envelope, plus slug / seo_title / seo_description.
 *   GET /api/public/psychologists/:id/details  one therapist's full profile (education, FAQs,
 *                                              profile lists, counts and reviews). Moved here
 *                                              from server.js; no email since 15.1 follow-up.
 *   GET /api/public/psychologists/by-slug/:slug one therapist by public URL slug (migration 0041),
 *                                              shown on koott.in. 404 for anyone else.
 *
 * Shown means psychologists.shown_on_site and nothing else (story 2.4; utils/shownOnSite.js, which
 * also has the signed-in way for a hidden therapist's own clients). Someone shown who cannot be
 * booked (is_active = false) has bookable: false, in the list and by slug.
 *
 * The list, by-slug (the same card fields as the list) and /details also carry the 12 Dec
 * fields (story 3.13): voice_intro_url, therapy_methods and expertise
 * (utils/publicPsychologistFormat therapistDataFields), qualifications { roles, degrees }
 * (migration 0054; 18 Dec design update D0.1), and /details concern_lines
 * ([{ condition, line }], utils/profileLists).
 *
 * All answers are built from whitelists (utils/publicPsychologistFormat.js): never email,
 * phone, user_id, password, Google or calendar fields. The free-assessment account is never returned.
 */
const crypto = require('crypto');
const { supabaseAdmin } = require('../config/supabase');
const { formatPublicPsychologist, formatPublicPsychologistCard, therapistDataFields } = require('../utils/publicPsychologistFormat');
const { profileLists, parseConcernLines } = require('../utils/profileLists');
const { readVocabulary } = require('../utils/expertise');
const { profileStats } = require('../utils/therapistStats');
const { withDemoReviews } = require('../utils/demoReviews');
const { isShown, assessmentEmail, therapistsOfClient, notFound } = require('../utils/shownOnSite');
const { fail } = require('../utils/envelope');

const LIST_COLUMNS = [
  'id', 'first_name', 'last_name', 'area_of_expertise', 'description', 'card_intro',
  'experience_years', 'cover_image_url', 'individual_session_price', 'display_order', 'created_at',
  'designation', 'specialist_category', 'better_parent_pricing', 'session_modes', 'languages',
  'slug', 'seo_title', 'seo_description', 'is_active',
];
/**
 * The card columns plus the 12 Dec ones (story 3.13) and qualifications (0054, D0.1); read
 * through selectTolerant, so a database before 0048 / 0054 still answers.
 */
const CARD_COLUMNS = [
  ...LIST_COLUMNS, 'therapy_methods', 'voice_intro_url', 'qualifications', 'registration_number',
  // D11.1 (0056): pinned place, Concerns most central first, therapy kinds, card tags.
  'listing_priority', 'concerns', 'therapy_kinds', 'card_tags',
];

/** Lower-case letters, digits and single hyphens (the 0041 check). */
const SLUG_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;

/**
 * "column … does not exist" for one of the optional columns: card_intro (0003), therapy_methods
 * (0020), slug/seo (0041), voice_intro_url (0048) or qualifications (0054).
 */
const OPTIONAL = [
  { re: /card_intro/, cols: ['card_intro'], migration: '0003_psychologist_card_intro.sql' },
  { re: /therapy_methods/, cols: ['therapy_methods'], migration: '0020_therapist_tags.sql' },
  { re: /slug|seo_title|seo_description/, cols: ['slug', 'seo_title', 'seo_description'], migration: '0041_psychologist_slug_seo.sql' },
  { re: /voice_intro_url/, cols: ['voice_intro_url'], migration: '0048_therapist_voice_expertise_reviews.sql' },
  { re: /qualifications/, cols: ['qualifications'], migration: '0054_psychologist_qualifications.sql' },
  { re: /registration_number/, cols: ['registration_number'], migration: '0031 (registration_number)' },
  {
    re: /listing_priority|concerns|therapy_kinds|card_tags/,
    cols: ['listing_priority', 'concerns', 'therapy_kinds', 'card_tags'],
    migration: '0056_therapist_listing_priority_concerns_kinds_tags.sql',
  },
];

/**
 * Runs `query(columns)`; while it fails because an optional column is missing (a database
 * the migration has not reached yet), drops those columns and tries again rather than
 * taking the page down.
 */
async function selectTolerant(query, columns, optional = OPTIONAL) {
  let cols = [...columns];
  let result = await query(cols.join(', '));
  for (let i = 0; i < optional.length && result.error?.code === '42703'; i += 1) {
    const missing = optional.find((o) => o.re.test(result.error.message || '') && o.cols.some((c) => cols.includes(c)));
    if (!missing) break;
    console.warn(`psychologists is missing ${missing.cols.join('/')} — run supabase/migrations/${missing.migration}`);
    cols = cols.filter((c) => !missing.cols.includes(c));
    result = await query(cols.join(', '));
  }
  return result;
}

/** A pinned place (listing_priority, 0056; D11.1) as a number, or null. */
const priorityOf = (t) => (Number.isInteger(t?.listing_priority) && t.listing_priority >= 1 ? t.listing_priority : null);

/**
 * Pinned therapists first (listing_priority ascending), then display_order (ascending),
 * unordered after; newest first within a tie.
 */
function byDisplayOrder(a, b) {
  const aPin = priorityOf(a);
  const bPin = priorityOf(b);
  if (aPin !== null || bPin !== null) {
    if (aPin === null) return 1;
    if (bPin === null) return -1;
    if (aPin !== bPin) return aPin - bPin;
  }
  const aOrder = a.display_order ?? null;
  const bOrder = b.display_order ?? null;
  if (aOrder !== null && bOrder === null) return -1;
  if (aOrder === null && bOrder !== null) return 1;
  if (aOrder !== null && bOrder !== null && aOrder !== bOrder) return aOrder - bOrder;
  return new Date(b.created_at) - new Date(a.created_at);
}

async function list(req, res) {
  try {
    const [{ data, error }, vocab] = await Promise.all([
      selectTolerant((columns) => supabaseAdmin
        .from('psychologists')
        .select(columns)
        .neq('email', assessmentEmail())
        .eq('shown_on_site', true)
        .order('created_at', { ascending: false }), CARD_COLUMNS),
      readVocabulary(),
    ]);

    if (error) {
      console.error('Error fetching psychologists:', error.message);
      throw new Error('Failed to fetch psychologists');
    }

    const psychologists = [...(data || [])].sort(byDisplayOrder);
    const formattedPsychologists = psychologists
      .map((p) => {
        const card = formatPublicPsychologistCard(p);
        return card && { ...card, ...therapistDataFields(p, vocab.expertise), bookable: p.is_active === true };
      })
      .filter(Boolean);

    // 5 minutes browser cache, 1 hour CDN (egress reduction). The tag is of the therapists alone, so
    // it stays the same until one of them changes; asked again with it, Express answers 304 (story 5.3).
    res.set({
      'Cache-Control': 'public, max-age=300, s-maxage=3600',
      ETag: `"psychologists-${crypto.createHash('sha1').update(JSON.stringify(formattedPsychologists)).digest('hex')}"`,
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
    res.status(500).json({ success: false, error: 'Failed to fetch psychologists' });
  }
}

async function bySlug(req, res) {
  const slug = String(req.params.slug || '').toLowerCase();
  if (!SLUG_RE.test(slug) || slug.length > 120) return notFound(res);
  try {
    const [{ data, error }, vocab] = await Promise.all([
      selectTolerant((columns) => supabaseAdmin
        .from('psychologists')
        .select(columns)
        .eq('slug', slug)
        .eq('shown_on_site', true)
        .neq('email', assessmentEmail())
        // Before 0041 there are no slugs, so nothing can be found (404 below): only the
        // 12 Dec columns are dropped when missing.
        .maybeSingle(), CARD_COLUMNS, OPTIONAL.filter((o) => !o.cols.includes('slug'))),
      readVocabulary(),
    ]);

    if (error) {
      // Before migration 0041 there are no slugs, so nothing can be found.
      if (error.code === '42703') return notFound(res);
      console.error('Error fetching psychologist by slug:', error.message);
      return res.status(500).json({ success: false, error: 'Failed to fetch psychologist' });
    }
    if (!data) return notFound(res);

    const psychologist = { ...formatPublicPsychologistCard(data), ...therapistDataFields(data, vocab.expertise), bookable: data.is_active === true };
    res.json({ success: true, data: { psychologist } });
  } catch (error) {
    console.error('Error fetching psychologist by slug:', error.message);
    res.status(500).json({ success: false, error: 'Failed to fetch psychologist' });
  }
}

const nameSlug = (p) => `${p.first_name || ''}-${p.last_name || ''}`.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

/**
 * GET /api/clients/therapists/:key, for a signed-in client: one of their own therapists, shown on
 * the site or not (utils/shownOnSite.js says what it answers).
 */
async function ofClient(req, res) {
  try {
    const key = String(req.params.key || '').toLowerCase();
    const own = await therapistsOfClient(req.user.id);
    if (!own.length || key.length > 120) return notFound(res);
    const [{ data, error }, vocab] = await Promise.all([
      selectTolerant((columns) => supabaseAdmin.from('psychologists').select(columns).in('id', own).neq('email', assessmentEmail()),
        [...CARD_COLUMNS, 'shown_on_site']),
      readVocabulary(),
    ]);
    if (error) throw error;
    const rows = data || [];
    // The site builds the address from the name where a row carries no stored one, so the name counts
    // for everyone here; a name that fits two of the client's therapists is nobody.
    const named = rows.filter((p) => nameSlug(p) === key);
    const row = rows.find((p) => p.id === key) || rows.find((p) => p.slug === key) || (named.length === 1 ? named[0] : null);
    if (!row) return notFound(res);
    const mayBeBooked = row.is_active !== false;
    res.set('Cache-Control', 'private, no-store');
    return res.json({
      success: true,
      data: { psychologist: {
        ...formatPublicPsychologistCard(row), ...therapistDataFields(row, vocab.expertise),
        shown_on_site: isShown(row), bookable: isShown(row) && mayBeBooked, can_use_paid: mayBeBooked,
      } },
    });
  } catch (error) {
    console.error('Error fetching a client\'s own therapist:', error.message);
    return fail(res, 500, 'Failed to fetch psychologist');
  }
}

/** The full public profile, by id. */
async function details(req, res) {
  try {
    const { psychologistId } = req.params;
    const [{ data: psychologist, error }, vocab] = await Promise.all([
      supabaseAdmin
        .from('psychologists')
        .select('*')
        .eq('id', psychologistId)
        .single(),
      readVocabulary(),
    ]);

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
      // The 12 Dec profile (story 3.13): voice intro, methods, Expertise, and the short line per
      // concern (only lines naming an active condition).
      ...therapistDataFields(psychologist, vocab.expertise),
      concern_lines: parseConcernLines(psychologist.concern_lines, vocab.conditions),
    });

    // The design's two numbers and its reviews (tracker K-165, K-171), counted from
    // completed sessions. This answer is cached for ten minutes, so the counting runs
    // at most that often per therapist. The demo reviews (0058, D11.9; demo database only) follow
    // the real ones; the rating stays the real sessions'.
    Object.assign(formattedPsychologist, withDemoReviews(await profileStats(psychologistId), psychologist.demo_reviews));

    res.json({ success: true, data: { psychologist: formattedPsychologist } });
  } catch (error) {
    console.error('Error fetching psychologist details:', error.message);
    res.status(500).json({ success: false, error: 'Failed to fetch psychologist details' });
  }
}

module.exports = { list, bySlug, ofClient, details, byDisplayOrder, LIST_COLUMNS, CARD_COLUMNS, SLUG_RE };
