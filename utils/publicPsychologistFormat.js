/**
 * The public shape of a psychologist (no login needed): the full profile
 * (GET /api/public/psychologists/:id/details) and the lighter card used by the list
 * (GET /api/public/psychologists) and the slug lookup (GET .../by-slug/:slug).
 * Moved out of server.js unchanged, plus slug / seo_title / seo_description (0041).
 */
const { expertiseFor } = require('./expertise');
const { publicQualifications } = require('./qualifications');

/** slug, seo_title, seo_description — null when the row has none (or before migration 0041). */
const seoFields = (psych) => ({
  slug: psych?.slug ?? null,
  seo_title: psych?.seo_title ?? null,
  seo_description: psych?.seo_description ?? null,
});

const formatPublicPsychologist = (psych) => {
  if (!psych) return null;

  let extractedPrice = psych.individual_session_price;
  if (!extractedPrice) {
    const priceMatch = psych.description?.match(/Individual Session Price: [₹\$](\d+(?:\.\d+)?)/);
    extractedPrice = priceMatch ? parseInt(priceMatch[1]) : null;
  }

  // OPTIMIZED: Removed languages_json processing (not displayed on frontend)
  // Default languages for all psychologists (if needed in future)
  const defaultLanguages = ['English', 'Malayalam'];
  // The therapist's own languages (migration 0020) when they are filled in.
  const languages = Array.isArray(psych.languages) && psych.languages.length ? psych.languages : null;
  const mergedLanguagesJson = JSON.stringify(languages || defaultLanguages);

  return {
    id: psych.id,
    name: `${psych.first_name} ${psych.last_name}`.trim(),
    first_name: psych.first_name,
    last_name: psych.last_name,
    // No email, phone, user_id, login or calendar fields: these answers need no login.
    area_of_expertise: psych.area_of_expertise || [],
    personality_traits: [],
    experience_years: psych.experience_years || 0,
    designation: psych.designation || '',
    languages_json: mergedLanguagesJson,
    languages: languages || defaultLanguages,
    description: psych.description || 'Professional psychologist dedicated to helping clients achieve mental wellness.',
    card_intro: psych.card_intro || '',
    profile_picture_url: null,
    cover_image_url: psych.cover_image_url,
    price: extractedPrice,
    specialist_category: psych.specialist_category ?? null,
    better_parent_pricing: psych.better_parent_pricing ?? null,
    session_modes: psych.session_modes?.length ? psych.session_modes : ['online'],
    // Public URL slug and hand-written SEO text (migration 0041); null when not set.
    ...seoFields(psych)
    // OPTIMIZED: Removed unused fields (phone, ug_college, pg_college, phd_college, faq fields)
  };
};

// Lightweight card shape for public psychologist lists (reduced JSON payload)
const formatPublicPsychologistCard = (psych) => {
  const full = formatPublicPsychologist(psych);
  if (!full) return null;

  const fullDesc = full.description || '';
  const short =
    fullDesc.length > 160 ? `${fullDesc.slice(0, 157)}...` : fullDesc;

  return {
    id: full.id,
    name: full.name,
    first_name: full.first_name,
    last_name: full.last_name,
    designation: full.designation,
    experience_years: full.experience_years,
    cover_image_url: full.cover_image_url,
    price: full.price,
    short_description: short,
    card_intro: full.card_intro,
    description: full.description || fullDesc,
    personality_traits: [],
    area_of_expertise: full.area_of_expertise || [],
    specialist_category: full.specialist_category ?? null,
    session_modes: full.session_modes,
    languages: full.languages,
    slug: full.slug,
    seo_title: full.seo_title,
    seo_description: full.seo_description,
  };
};

/**
 * The 12 Dec profile, listing and Home fields (story 3.13, requirements 2–4), on every therapist
 * of the public list and /details (not by-slug, whose answer is unchanged):
 *   voice_intro_url  the voice intro's public URL, or null (migration 0048; null before it)
 *   therapy_methods  the stored method values (kind 'method'; labels from GET /api/tags), [] when none
 *   expertise        the Expertise values mapped from the therapist's conditions (utils/expertise)
 *   qualifications   { roles: [text], degrees: [text] } (migration 0054, utils/qualifications;
 *                    empty lists when not set or before it). 18 Dec design update, D0.1 (F2)
 * `expertiseRows` is readVocabulary().expertise.
 */
const therapistDataFields = (psych, expertiseRows) => ({
  voice_intro_url: typeof psych?.voice_intro_url === 'string' && psych.voice_intro_url.trim() ? psych.voice_intro_url.trim() : null,
  therapy_methods: Array.isArray(psych?.therapy_methods) ? psych.therapy_methods.filter((m) => typeof m === 'string' && m) : [],
  expertise: expertiseFor(psych?.area_of_expertise, expertiseRows),
  qualifications: publicQualifications(psych?.qualifications),
});

module.exports = { formatPublicPsychologist, formatPublicPsychologistCard, seoFields, therapistDataFields };
