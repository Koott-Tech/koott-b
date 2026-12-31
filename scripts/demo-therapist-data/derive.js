/**
 * The therapist data for the full demo (19 Dec batch, D11.1), worked out from each row's own
 * text. Pure: rows and the Concerns vocabulary in, field values out; no database, no clock, no
 * randomness (anything "random" is seeded by the therapist id, so a second run gives the same).
 *
 *   priorityPlan(rows)            → [{ target, place, id | null }]   the demo order (DEMO_ORDER)
 *   concernsFor(row, rows, extraText) → Concerns values, most central first, at least 5
 *   concernLinesFor(concerns, rows, conditions) → "condition | short line" text, one a line
 *   therapyKindsFor(row, concerns, extraText) → any of individual, couple, sexual, child (extraText:
 *                                   the live page's services and booking options, when captured)
 *   cardTagsFor(row, kinds)       → 1–3 role tags
 *   registrationFor(row)          → "A41893" (RCI CRR style) or "TCMC 48215" (psychiatrists)
 *   educationFor(row)             → { ug_college, pg_college, mphil_college, phd_college }
 *   mediaFor(row, concerns, rows) → profile_media text (article / video / podcast lines)
 *
 * `rows` (the Concerns list) is [{ value, label, conditions }] in sort order: tag_options kind
 * 'expertise', the list the filters use.
 */
const { matchPhrase } = require('../../utils/concernMatcher');
const { imagesFor } = require('./mediaImages');

/** The demo's first places, in order (the user's list, 19 Dec; again on 31 Dec, with Madhuri back in her place). "Irene" twice: see priorityPlan. */
const DEMO_ORDER = ['Dr. Aswathi Raman', 'Irene', 'Sampath', 'Prijitha', 'Balan', 'Irene', 'Madhuri', 'Shuhaima', 'Jalita', 'Dr. Sangeetha'];

const MIN_CONCERNS = 5;
const MAX_CONCERNS = 10;

/** FNV-1a over a string: the seed for anything "random". */
function hash(s, salt = '') {
  let h = 0x811c9dc5;
  const str = `${salt}:${String(s || '')}`;
  for (let i = 0; i < str.length; i += 1) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

const nameWords = (s) => String(s || '').toLowerCase().replace(/\bdr\.?(?=\s|$)/g, ' ').split(/[^a-z]+/).filter(Boolean);
const fullName = (r) => `${r.first_name || ''} ${r.last_name || ''}`.replace(/\s+/g, ' ').trim();
const isPsychiatrist = (r) => /psychiatr/i.test(r.designation || '') || (r.qualifications?.roles || []).includes('Psychiatrist');

/**
 * The demo order against the listed rows. A target matches a row when every word of it (Dr.
 * left out) is a word of the row's name: "Irene" → Irene Cherian, "Balan" → Aswathy Balan,
 * "Aswathi Raman" → Aswathi Usha Raman. Each row is used once, so a second "Irene" takes the
 * next Irene, or nobody. Places are 1.. over the matched targets only (no gaps).
 */
function priorityPlan(rows, order = DEMO_ORDER) {
  const listed = [...rows].filter((r) => r.is_active)
    .sort((a, b) => (a.display_order ?? 1e9) - (b.display_order ?? 1e9) || fullName(a).localeCompare(fullName(b)));
  const used = new Set();
  let place = 0;
  return order.map((target) => {
    const want = nameWords(target);
    const hit = listed.find((r) => !used.has(r.id) && want.every((w) => nameWords(fullName(r)).includes(w)));
    if (!hit) return { target, place: null, id: null, name: null };
    used.add(hit.id);
    place += 1;
    return { target, place, id: hit.id, name: fullName(hit) };
  });
}

/* ── Concerns ── */

/** condition value → the one Concerns row that stands for it (first in sort order; dissociation → trauma related). */
function conditionIndex(rows) {
  const idx = new Map();
  rows.forEach((r) => (r.conditions || []).forEach((c) => { if (!idx.has(c)) idx.set(c, r.value); }));
  if (rows.some((r) => r.value === 'trauma-related-disorders')) idx.set('dissociation', 'trauma-related-disorders');
  return idx;
}

/** Defaults that fill a short list, by role (most likely first). */
const FILL = {
  psychiatrist: ['depressive-disorders', 'anxiety-disorders', 'bipolar-disorder', 'sleep-disorders', 'ocd', 'schizophrenia', 'addiction'],
  child: ['parenting-concerns', 'academic-concerns', 'anxiety-disorders', 'emotions-and-behaviour', 'adult-adhd'],
  psychologist: ['anxiety-disorders', 'depressive-disorders', 'stress-management', 'relationship-skills', 'overthinking', 'self-improvement', 'grief-and-loss'],
};

/** A sentence about degrees, ranks or publications, not concerns ("First Rank academic record"). */
const CREDENTIALS = /universit|college|\brank\b|publication|conference|institute|\bdegree\b|school of/i;

/** Words about the therapist's own way of working, not a client's concern. */
const NOT_A_CONCERN = /academic (depth|record|excellence|background)|somatic elements?|attachment[- ]informed/gi;

/** The profile's text in reading order: [{ text, weight }]. Earlier and listed counts more. */
function sources(row, extraText = '') {
  const out = [];
  (Array.isArray(row.area_of_expertise) ? row.area_of_expertise : []).forEach((t, i) => {
    out.push({ text: String(t || ''), weight: 10 / (1 + 0.12 * i) });
  });
  out.push({ text: String(row.designation || ''), weight: 4 });
  String(row.description || '')
    .split(/\n+|(?<=[.!?])\s+/)
    .map((s) => s.trim())
    .filter((s) => s && !CREDENTIALS.test(s))
    .map((s) => s.replace(NOT_A_CONCERN, ' '))
    .forEach((s, j) => out.push({ text: s, weight: 3 / (1 + 0.08 * j) }));
  // The live page's fuller text (services, lists the import left out) mostly fills gaps: every
  // page has the same couples section, so it must not outweigh the therapist's own list.
  String(extraText || '')
    .split(/\n+|(?<=[.!?])\s+/)
    .map((s) => s.trim())
    .filter((s) => s && !CREDENTIALS.test(s) && !/\bINR\b|₹|session|package/i.test(s))
    .map((s) => s.replace(NOT_A_CONCERN, ' '))
    .forEach((s, j) => out.push({ text: s, weight: 0.4 / (1 + 0.05 * j) }));
  return out;
}

/**
 * The Concerns values, most central first: every phrase in area_of_expertise, the designation
 * and each sentence of the description is read with the Concerns matcher; each Concern scores
 * the weight of every place it is named (listed concerns weigh most, earlier ones more), the
 * highest first, ties by first mention. Fewer than 5 are topped up with the role's usual ones.
 */
function concernsFor(row, rows, extraText = '') {
  const active = new Set(rows.map((r) => r.value));
  const byCondition = conditionIndex(rows);
  const score = new Map();
  const first = new Map();
  let seq = 0;
  sources(row, extraText).forEach(({ text, weight }) => {
    matchPhrase(text).forEach((c, k) => {
      const v = byCondition.get(c);
      if (!v || !active.has(v)) return;
      score.set(v, (score.get(v) || 0) + weight / (1 + 0.05 * k));
      if (!first.has(v)) { first.set(v, seq); seq += 1; }
    });
  });
  const ranked = [...score.keys()].sort((a, b) => score.get(b) - score.get(a) || first.get(a) - first.get(b));
  const text = `${row.designation || ''} ${(row.area_of_expertise || []).join(' ')} ${row.description || ''}`;
  const fill = isPsychiatrist(row) ? FILL.psychiatrist
    : /\bchild|adolescen/i.test(row.designation || '') ? FILL.child
      : FILL.psychologist;
  const out = ranked.slice(0, MAX_CONCERNS);
  for (const v of fill) {
    if (out.length >= MIN_CONCERNS) break;
    if (active.has(v) && !out.includes(v)) out.push(v);
  }
  // A psychologist who names children or couples gets that Concern when it is still missing.
  if (!isPsychiatrist(row) && /\bchild|children|adolescen|parent/i.test(text) && active.has('parenting-concerns') && !out.includes('parenting-concerns') && out.length < MAX_CONCERNS) out.push('parenting-concerns');
  return out;
}

/** One short line per Concern, for "Concerns I can help you with" (concern_lines). */
const SHORT_LINES = {
  'anxiety-disorders': 'Worry, panic and a mind that will not settle',
  'depressive-disorders': 'Low mood, emptiness and losing interest',
  'relationship-skills': 'Closer, calmer relationships at home and in love',
  'stress-management': 'Pressure that keeps building, day after day',
  addiction: 'Alcohol, substances, porn or screens taking over',
  'anger-management': 'Anger that flares up and hurts the people you love',
  'grief-and-loss': 'Living with the loss of someone or something',
  loneliness: 'Feeling alone, even among people',
  'lack-of-motivation': 'When getting started feels impossible',
  'negative-thinking': 'Harsh self-talk and the worst-case story',
  overthinking: 'Thoughts that loop, especially at night',
  'self-improvement': 'Confidence, self-worth and who you want to be',
  'sleep-disorders': 'Trouble falling asleep or staying asleep',
  'bipolar-disorder': 'Highs and lows that are hard to steady',
  ocd: 'Intrusive thoughts and the urge to check or repeat',
  schizophrenia: 'Care and steady support through psychosis',
  'sexual-dysfunctions': 'Desire, performance and intimacy worries',
  'general-well-being': 'Feeling more like yourself again',
  'lgbtqia-concerns': 'A safe space for identity and coming out',
  'adult-adhd': 'Focus, time and follow-through as an adult',
  'personality-disorders': 'Patterns in feelings and relationships that keep repeating',
  trauma: 'Painful memories that still feel present',
  'eating-disorders': 'A difficult relationship with food and body',
  'trauma-related-disorders': 'Flashbacks, numbness and feeling on edge',
  'adult-autism': 'Understanding and support for autistic adults',
  'geriatric-mental-health': 'Mental health in later life',
  'fertility-pregnancy-concerns': 'Fertility, pregnancy and the months after birth',
  'work-related-concerns': 'Burnout, career confusion and work stress',
  'parenting-concerns': 'Parenting, and children and teens who are struggling',
  'life-transitions': 'Big changes: moving, marriage, a new job',
  'academic-concerns': 'Exams, studies and school pressure',
  'communication-skills': 'Saying what you mean, and being heard',
  'emotions-and-behaviour': 'Big feelings that are hard to manage',
  'suicide-self-harm': 'Support when life feels too heavy',
  'memory-and-thinking': 'Memory, focus and thinking changes',
  'physical-symptoms': 'Body symptoms that stress makes worse',
  'womens-health': "Women's health, PMS and menopause",
};

/**
 * "condition | short line" for the first 5 Concerns (the condition each Concern stands for
 * first that is an active condition), in the Concerns' order.
 */
function concernLinesFor(concerns, rows, conditions) {
  const active = conditions instanceof Set ? conditions : new Set(conditions || []);
  const byValue = new Map(rows.map((r) => [r.value, r]));
  return concerns.slice(0, MIN_CONCERNS)
    .map((v) => {
      const c = (byValue.get(v)?.conditions || []).find((x) => active.has(x));
      return c && SHORT_LINES[v] ? `${c} | ${SHORT_LINES[v]}` : null;
    })
    .filter(Boolean)
    .join('\n');
}

/* ── Therapy kinds and card tags ── */

const RE = {
  couple: /\bcouples?\b|marital|marriage|pre-?marital|relationship\s*(&|and)?\s*couple|intimate partner/i,
  // "Intimacy" alone is couples work (trust, closeness), not sexual therapy.
  sexual: /sexual|psychosexual|\bsex\b|vaginismus|erectile|libido/i,
  child: /\bchild|children|adolescen|\bteens?\b|\bkids?\b|school/i,
};

/** Kinds the profile supports: individual always; couple / sexual / child where the text names them. */
function therapyKindsFor(row, concerns = [], extraText = '') {
  const text = `${row.designation || ''}\n${(row.area_of_expertise || []).join('\n')}\n${row.description || ''}\n${extraText || ''}`;
  const kinds = ['individual'];
  if (RE.couple.test(text) || (!isPsychiatrist(row) && concerns.slice(0, 3).includes('relationship-skills'))) kinds.push('couple');
  if (RE.sexual.test(text) || concerns.includes('sexual-dysfunctions')) kinds.push('sexual');
  if (!isPsychiatrist(row) && RE.child.test(text)) kinds.push('child');
  return kinds;
}

/** The main role, as the card names it. */
function primaryRole(row) {
  const d = String(row.designation || '');
  if (/psychiatr/i.test(d)) return 'Psychiatrist';
  if (/child/i.test(d)) return 'Child Psychologist';
  if (/clinical\s+psycholog/i.test(d)) return 'Clinical Psychologist';
  if (/couples?\s+(therap|counsel)/i.test(d)) return 'Couples Therapist';
  if (/counsel+or/i.test(d)) return 'Counsellor';
  if (/consultant\s+psycholog/i.test(d)) return 'Consultant Psychologist';
  const role = (row.qualifications?.roles || [])[0];
  return role || 'Psychologist';
}

/** 1–3 tags: the role, then Couples Therapist / Child Specialist / Sexual Wellness where offered. */
function cardTagsFor(row, kinds) {
  const tags = [primaryRole(row)];
  if (kinds.includes('couple') && !tags.includes('Couples Therapist')) tags.push('Couples Therapist');
  if (kinds.includes('child') && tags[0] !== 'Child Psychologist') tags.push('Child Specialist');
  if (kinds.includes('sexual')) tags.push(isPsychiatrist(row) ? 'Sexual Medicine' : 'Sexual Wellness');
  return tags.slice(0, 3);
}

/* ── Registration number ── */

/**
 * Looks real and never changes: seeded by the id. Psychologists: RCI CRR style, "A" and 5
 * digits. Psychiatrists: Travancore-Cochin Medical Council (Kerala) style, "TCMC" and 5 digits.
 */
function registrationFor(row) {
  const n = 10000 + (hash(row.id, 'reg') % 90000);
  return isPsychiatrist(row) ? `TCMC ${n}` : `A${n}`;
}

/* ── Education ── */

const clean = (s) => String(s || '')
  .replace(/^[^A-Za-z]+/, '')
  .replace(/\s+/g, ' ')
  .replace(/[\s,;:–-]+$/, '')
  .trim();

/** Cut at a word boundary to at most `max` characters. */
const cap = (s, max = 90) => (s.length <= max ? s : s.slice(0, s.lastIndexOf(' ', max)).replace(/[\s,;:–-]+$/, ''));

/**
 * The degree as the description states it, from the degree up to the end of its clause: a bullet
 * ("▫️ PhD in Psychology – CHRIST University") or a phrase ("an MD in Psychiatry ... from Kerala
 * University of Health Sciences"). null when the description does not state it.
 */
function stated(description, re) {
  const text = String(description || '');
  const m = text.match(re);
  if (!m) return null;
  const from = m.index;
  const rest = text.slice(from);
  // The clause ends at a line break, ";", "|", a comma, a full stop before a capital or the end
  // ("M.Phil. in" goes on), or "and" before a lower-case word ("and two years of …").
  // A full stop ends it only after a word of three or more lower-case letters other than "Phil",
  // so "M.Sc. Clinical", "St. Joseph's" and "Dr. SMCSI" go on.
  const end = rest.search(/\n|;|\||,|(?<=[a-z]{3})(?<!Phil)\.(?=\s+[A-Z]|\s*$)|\s+and\s+(?=[a-z0-9])|\s+(with|affiliated)\s+/);
  const s = cap(clean(end > 0 ? rest.slice(0, end) : rest));
  return s.length >= 3 ? s : null;
}

const DEGREE = {
  phd: /\bPh\.?\s?D(?![.\s]*(scholar|candidate|student|research))/i,
  mphil: /\bM\.?\s?Phil\.?/i,
  md: /\b(MD|DPM|DNB)\b(\s+(in\s+)?Psychiatry|\s*\()/,
  pg: /\b(M\.?\s?Sc\.?|M\.?\s?A\.?|MSW|Master[’']?s?(\s+degree)?)\s+(in\s+|of\s+)?[A-Z(]/,
  mbbs: /\bMBBS\b/,
  ug: /\b(B\.?\s?Sc\.?|B\.?\s?A\.?|Bachelor[’']?s?(\s+degree)?)\s+(in\s+|of\s+)?[A-Z(]/,
};

/**
 * Graduation / Post-graduation / M.Phil / Doctorate. What the description states wins; where it
 * says nothing, a placeholder that fits the title (degree only, no institution): MBBS and MD
 * Psychiatry for a psychiatrist; B.Sc Psychology and M.Sc Clinical Psychology for a
 * psychologist, plus M.Phil Clinical Psychology for a clinical psychologist and PhD Psychology for
 * one whose title or degrees say PhD.
 */
function educationFor(row) {
  const d = row.description || '';
  const degrees = row.qualifications?.degrees || [];
  const desig = String(row.designation || '');
  if (isPsychiatrist(row)) {
    return {
      ug_college: stated(d, DEGREE.mbbs) || 'MBBS',
      pg_college: stated(d, DEGREE.md) || 'MD Psychiatry',
      mphil_college: null,
      phd_college: degrees.includes('PhD') ? stated(d, DEGREE.phd) || 'PhD' : null,
    };
  }
  const clinical = /clinical/i.test(desig) || degrees.includes('M.Phil');
  return {
    ug_college: stated(d, DEGREE.ug) || 'B.Sc Psychology',
    pg_college: stated(d, DEGREE.pg) || (clinical || /consultant/i.test(desig) ? 'M.Sc Clinical Psychology' : 'M.Sc Psychology'),
    mphil_college: stated(d, DEGREE.mphil) || (clinical ? 'M.Phil Clinical Psychology' : null),
    phd_college: stated(d, DEGREE.phd) || (degrees.includes('PhD') || /\bph\.?\s?d\b/i.test(desig) ? 'PhD Psychology' : null),
  };
}

/* ── Media ── */

/** The earlier placeholder thumbnails (koott-f public/design); kept for reference — thumbs now come from mediaImages.js (D11.15). */
const THUMBS = [
  '/design/helps-2.webp', '/design/cta-1.webp', '/design/cta-2.webp', '/design/cta-3.webp',
  '/design/about-mobile.webp', '/design/why-video.webp', '/design/types.webp', '/design/hero.webp',
];
const CLIPS = ['/demo/story-1.mp4', '/demo/story-2.mp4'];
const PODCAST_AUDIO = '/audio/voice-placeholder.m4a';
const MONTHS = ['Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** Each Concern as a short topic for a title ("anxiety", not "Anxiety disorders"). */
const TOPIC = {
  'anxiety-disorders': 'anxiety', 'depressive-disorders': 'depression', 'relationship-skills': 'relationships',
  'stress-management': 'stress', addiction: 'addiction', 'anger-management': 'anger', 'grief-and-loss': 'grief',
  loneliness: 'loneliness', 'lack-of-motivation': 'low motivation', 'negative-thinking': 'negative thinking',
  overthinking: 'overthinking', 'self-improvement': 'self-worth', 'sleep-disorders': 'sleep', 'bipolar-disorder': 'bipolar disorder',
  ocd: 'OCD', schizophrenia: 'psychosis', 'sexual-dysfunctions': 'sexual health', 'general-well-being': 'everyday well-being',
  'lgbtqia-concerns': 'identity and coming out', 'adult-adhd': 'adult ADHD', 'personality-disorders': 'personality patterns',
  trauma: 'trauma', 'eating-disorders': 'food and body image', 'trauma-related-disorders': 'PTSD', 'adult-autism': 'autism in adults',
  'geriatric-mental-health': 'mental health in later life', 'fertility-pregnancy-concerns': 'pregnancy and new parenthood',
  'work-related-concerns': 'burnout', 'parenting-concerns': 'parenting', 'life-transitions': 'big life changes',
  'academic-concerns': 'exam stress', 'communication-skills': 'communication', 'emotions-and-behaviour': 'big emotions',
  'suicide-self-harm': 'dark days', 'memory-and-thinking': 'memory and focus', 'physical-symptoms': 'stress in the body',
  'womens-health': "women's health",
};
const upper = (s) => s.charAt(0).toUpperCase() + s.slice(1);

const ARTICLE_TITLES = [
  (t) => `${upper(t)}: the signs worth noticing early`,
  (t) => `Living with ${t}: five small steps that help`,
  (t) => `What therapy for ${t} actually looks like`,
  (t) => `How to talk to your family about ${t}`,
];
const VIDEO_TITLES = [
  (t) => `${upper(t)}, explained in two minutes`,
  (t) => `One exercise for ${t}`,
  (t) => `Three myths about ${t}`,
];
const PODCAST_TITLES = [
  (t) => `Koott Conversations: ${t}`,
  (t) => `Koott Conversations: ${t} in everyday life`,
];

/**
 * Two articles, two videos and two podcasts on the therapist's first Concerns:
 * "type | Title | meta | url | thumb" lines (utils/profileLists parseMedia). Articles open the
 * blog, videos and podcasts play the placeholder clips and audio koott-f ships; each thumb is a
 * photo fitting its title (mediaImages.js).
 */
function mediaFor(row, concerns, rows) {
  const label = new Map(rows.map((r) => [r.value, r.label]));
  const labels = concerns.map((c) => TOPIC[c] || (label.get(c) || '').toLowerCase()).filter(Boolean);
  if (!labels.length) return null;
  const at = (i) => labels[i % labels.length];
  const h = hash(row.id, 'media');
  const pick = (list, i) => list[(h + i) % list.length];
  const month = (i) => `${MONTHS[(h + i) % MONTHS.length]} 2026`;
  const line = (...parts) => parts.join(' | ');
  const items = [
    ['article', pick(ARTICLE_TITLES, 0)(at(0)), `${4 + (h % 4)} min read · ${month(0)}`, '/blog'],
    ['article', pick(ARTICLE_TITLES, 1)(at(1)), `${5 + ((h >>> 3) % 4)} min read · ${month(2)}`, '/blog'],
    ['video', pick(VIDEO_TITLES, 0)(at(2)), `${2 + (h % 3)} min · Video`, CLIPS[h % 2]],
    ['video', pick(VIDEO_TITLES, 1)(at(0)), `${3 + ((h >>> 2) % 3)} min · Video`, CLIPS[(h + 1) % 2]],
    ['podcast', pick(PODCAST_TITLES, 0)(at(1)), `${18 + (h % 15)} min · Episode ${3 + (h % 20)}`, PODCAST_AUDIO],
    ['podcast', pick(PODCAST_TITLES, 1)(at(3)), `${20 + ((h >>> 4) % 15)} min · Episode ${4 + ((h >>> 5) % 20)}`, PODCAST_AUDIO],
  ];
  const thumbs = imagesFor(items.map(([type, title]) => ({ type, title })));
  return items.map((parts, i) => line(...parts, thumbs[i])).join('\n');
}

module.exports = {
  DEMO_ORDER,
  hash,
  nameWords,
  priorityPlan,
  concernsFor,
  concernLinesFor,
  therapyKindsFor,
  cardTagsFor,
  primaryRole,
  registrationFor,
  educationFor,
  mediaFor,
  SHORT_LINES,
  THUMBS,
  TOPIC,
  CLIPS,
  isPsychiatrist,
  MIN_CONCERNS,
};
