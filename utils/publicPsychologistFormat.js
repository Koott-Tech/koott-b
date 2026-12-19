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

/**
 * The city of an in-person therapist, for the profile's "In person · Kochi" (D11.1c): read from
 * office_address (Kochi / Ernakulam → Kochi, Kozhikode / Calicut → Calicut), only when their
 * session_modes include offline. null otherwise; the address itself is not sent.
 */
const inPersonCity = (psych) => {
  const modes = Array.isArray(psych?.session_modes) ? psych.session_modes : [];
  if (!modes.includes('offline') && !modes.includes('in_person')) return null;
  const a = String(psych?.office_address || '');
  if (/kochi|cochin|ernakulam/i.test(a)) return 'Kochi';
  if (/calicut|kozhikode/i.test(a)) return 'Calicut';
  return null;
};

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
    city: inPersonCity(psych),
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
 *   concerns         Concerns values, most central first (0056, D11.1); also counted in expertise
 *   therapy_kinds    any of individual, couple, sexual, child, in that order (0056)
 *   card_tags        up to 3 role tags for the card (0056)
 *   registration_number  text or null
 * `expertiseRows` is readVocabulary().expertise.
 */
const strings = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim()) : []);
const THERAPY_KINDS = ['individual', 'couple', 'sexual', 'child'];

/**
 * The therapist's Concerns, most central first (psychologists.concerns, migration 0056; D11.1):
 * only values of active Concerns rows (`expertiseRows`), each once, in the stored order.
 */
const concernsOf = (psych, expertiseRows) => {
  const active = new Set((Array.isArray(expertiseRows) ? expertiseRows : []).map((e) => e.value));
  return [...new Set(strings(psych?.concerns))].filter((c) => active.has(c));
};

const therapistDataFields = (psych, expertiseRows) => {
  const concerns = concernsOf(psych, expertiseRows);
  const matched = new Set([...expertiseFor(psych?.area_of_expertise, expertiseRows), ...concerns]);
  return {
    voice_intro_url: typeof psych?.voice_intro_url === 'string' && psych.voice_intro_url.trim() ? psych.voice_intro_url.trim() : null,
    therapy_methods: Array.isArray(psych?.therapy_methods) ? psych.therapy_methods.filter((m) => typeof m === 'string' && m) : [],
    // The stored Concerns count for the filter too, so a card's concerns and the filter agree.
    expertise: (Array.isArray(expertiseRows) ? expertiseRows : []).map((e) => e.value).filter((v) => matched.has(v)),
    qualifications: publicQualifications(psych?.qualifications),
    // D11.1 (migration 0056; empty before it): Concerns most central first, the kinds of therapy
    // offered, the card's role tags, and the registration number (0031) on the card too.
    concerns,
    therapy_kinds: THERAPY_KINDS.filter((k) => strings(psych?.therapy_kinds).includes(k)),
    card_tags: strings(psych?.card_tags).slice(0, 3),
    registration_number: typeof psych?.registration_number === 'string' && psych.registration_number.trim() ? psych.registration_number.trim() : null,
  };
};

module.exports = { formatPublicPsychologist, formatPublicPsychologistCard, seoFields, therapistDataFields, inPersonCity };
