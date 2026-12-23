/**
 * "From ₹X" for Home's Our Services cards (18 Dec design update, D0.2; decision H5): the lowest
 * price among the listed (shown_on_site) therapists who offer each service, from live data.
 *
 *   SERVICE_KEYS          the eight services, in the cards' order
 *   fromPrices({ therapists, packages, assessmentPrices }) → { individual: 749 | null, … }
 *
 * The keys follow koott-b's own types (packages.package_type, psychologists.specialist_category,
 * the 0020 condition values):
 *
 *   individual   a non-psychiatrist's individual_session_price (what the booking charges for one
 *                session; packages.package_type 'individual')
 *   couple       an active `couple` package of a non-psychiatrist (package_type 'couple')
 *   psychiatry   a psychiatrist's active `psychiatry_15` / `psychiatry_30` package, or the
 *                psychiatrist_15min_price / psychiatrist_30min_price column (utils/psychiatryPackages)
 *   child        individual_session_price of a therapist for children and teens: specialist_category
 *                'child_specialist', qualifications role "Child Psychologist", a condition value
 *                child-behaviour / exam-stress / bullying / screen-time, or an area_of_expertise
 *                text naming children, adolescents or teens
 *   sexual       … with condition sexual-dysfunction, or text naming sexual / intimacy concerns
 *   parenting    … specialist_category 'better_parent', condition parenting, or text naming parenting
 *   elderly      … condition geriatric, or text naming geriatric / elderly / old age
 *   assessment   the lowest assessment_price of a published assessment (not a therapist price)
 *
 * null = nobody offers it at a price today (the card then shows no "From"). Prices of 0 or
 * less, or not numbers, never count. area_of_expertise is still free text on most rows (the Wix
 * import), so the topic services match the condition value or the text.
 */

const SERVICE_KEYS = Object.freeze(['individual', 'couple', 'psychiatry', 'child', 'sexual', 'parenting', 'elderly', 'assessment']);

const TOPICS = Object.freeze({
  child: {
    specialist: 'child_specialist',
    role: 'Child Psychologist',
    conditions: ['child-behaviour', 'exam-stress', 'bullying', 'screen-time'],
    text: /\b(child|children|kids?|adolescen\w*|teen\w*)\b/i,
  },
  sexual: { conditions: ['sexual-dysfunction'], text: /\b(sexual\w*|intimacy)\b/i },
  parenting: { specialist: 'better_parent', conditions: ['parenting'], text: /\bparent\w*/i },
  elderly: { conditions: ['geriatric'], text: /\b(geriatric|elder\w*|old age|ageing|aging)\b/i },
});

const PSYCHIATRY_TYPES = new Set(['psychiatry_15', 'psychiatry_30']);

const price = (v) => {
  const n = Number(v);
  return v !== null && v !== undefined && v !== '' && Number.isFinite(n) && n > 0 ? n : null;
};
const isPsychiatrist = (t) => /psychiatr/i.test(String(t?.designation || ''));
const lowest = (values) => {
  const nums = values.map(price).filter((n) => n !== null);
  return nums.length ? Math.min(...nums) : null;
};

function offersTopic(t, topic) {
  if (topic.specialist && t.specialist_category === topic.specialist) return true;
  const roles = Array.isArray(t.qualifications?.roles) ? t.qualifications.roles : [];
  if (topic.role && roles.includes(topic.role)) return true;
  const areas = (Array.isArray(t.area_of_expertise) ? t.area_of_expertise : []).filter((a) => typeof a === 'string');
  return areas.some((a) => topic.conditions.includes(a) || topic.text.test(a));
}

function fromPrices({ therapists = [], packages = [], assessmentPrices = [] } = {}) {
  const listed = therapists.filter((t) => t && t.id);
  const byId = new Map(listed.map((t) => [String(t.id), t]));
  const therapistsOnly = listed.filter((t) => !isPsychiatrist(t));
  const psychiatrists = listed.filter(isPsychiatrist);
  const activePackages = packages.filter((p) => p && p.is_active !== false && byId.has(String(p.psychologist_id)));

  const out = {
    individual: lowest(therapistsOnly.map((t) => t.individual_session_price)),
    couple: lowest(activePackages
      .filter((p) => p.package_type === 'couple' && !isPsychiatrist(byId.get(String(p.psychologist_id))))
      .map((p) => p.price)),
    psychiatry: lowest([
      ...activePackages
        .filter((p) => PSYCHIATRY_TYPES.has(p.package_type) && isPsychiatrist(byId.get(String(p.psychologist_id))))
        .map((p) => p.price),
      ...psychiatrists.flatMap((t) => [t.psychiatrist_15min_price, t.psychiatrist_30min_price]),
    ]),
  };
  Object.entries(TOPICS).forEach(([key, topic]) => {
    out[key] = lowest(listed.filter((t) => offersTopic(t, topic)).map((t) => t.individual_session_price));
  });
  out.assessment = lowest(assessmentPrices);
  return Object.fromEntries(SERVICE_KEYS.map((k) => [k, out[k] ?? null]));
}

module.exports = { SERVICE_KEYS, TOPICS, fromPrices };
