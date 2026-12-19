/**
 * Concern matcher: works out a therapist's condition values from the free text in
 * psychologists.area_of_expertise (18 Dec design update, Concerns filter, F1).
 *
 * The rows imported from Wix carry phrases such as "Anxiety and stress", "Trauma- and
 * Stressor-Related Disorders" or "Depression & Grief", not the condition slugs that the
 * tag_options 'expertise' rows map from. This reads each phrase and answers the condition
 * values it names, so utils/expertise can map them onto the Concerns list at runtime
 * (no data step on any database).
 *
 *   conditionsFor(['Anxiety, Depression and Grief'])   → ['anxiety', 'depression', 'grief']
 *   conditionsFor(['Post-traumatic stress disorder'])  → ['trauma']          (not 'stress')
 *   matchPhrase('Behaviour Therapy')                   → []                 (an approach)
 *
 * How a phrase is read:
 *   - lower case; "&" and "+" read as " and "/nothing; every other non-letter or digit is a space;
 *   - each word is made singular ("disorders" → "disorder", "difficulties" → "difficulty");
 *   - the curated patterns below are tried longest first, as whole words; a match consumes
 *     its words, so a shorter pattern cannot reuse them ("post traumatic stress" is trauma,
 *     and its "stress" is then gone). A pattern may stand for no condition at all, only to
 *     consume words (BLOCKERS).
 * Stored slugs ("bipolar-disorder", "school-stress") read the same way, and an exact
 * condition value still counts as itself (utils/expertise).
 */

/** condition value → phrases that name it. Written naturally; they go through normalise(). */
const SYNONYMS = {
  anxiety: [
    'anxiety', 'anxiety disorder', 'anxious', 'anxiousness', 'worry', 'worrying', 'worries', 'excessive worry',
    'constant worrying', 'nervousness', 'gad', 'generalised anxiety', 'generalized anxiety', 'phobia',
  ],
  'social-anxiety': ['social anxiety', 'social phobia'],
  'panic-attacks': ['panic', 'panic attack', 'panic disorder'],
  depression: [
    'depression', 'depressive', 'depressive disorder', 'low mood', 'mood', 'mood disorder', 'sadness',
    'persistent sadness', 'loss of interest',
  ],
  relationships: [
    'relationship', 'interpersonal', 'family', 'family conflict', 'family counselling', 'family counseling',
    'breakup', 'break up', 'trust issue', 'rebuilding trust', 'attachment',
  ],
  couples: ['couple', 'couples therapy', 'marital', 'marriage', 'premarital', 'pre marital', 'intimacy'],
  stress: ['stress', 'stress management', 'stress related', 'caregiver stress'],
  burnout: [
    'burnout', 'burn out', 'burnout syndrome', 'work related', 'workplace', 'occupational', 'career',
    'career confusion',
  ],
  addiction: [
    'addiction', 'addictive', 'addictive disorder', 'substance use', 'substance abuse', 'de addiction',
    'alcohol', 'porn',
  ],
  anger: ['anger', 'anger management', 'difficulty controlling reaction'],
  grief: ['grief', 'grief counselling', 'grief counseling', 'loss', 'bereavement'],
  loneliness: ['loneliness', 'lonely'],
  motivation: ['motivation', 'lack of motivation', 'procrastination'],
  'negative-thinking': ['negative thinking', 'negative thought', 'unhelpful thought', 'unhelpful thought pattern'],
  overthinking: ['overthinking', 'over thinking', 'repetitive thought', 'rumination'],
  'self-esteem': [
    'self esteem', 'self confidence', 'confidence', 'low confidence', 'self doubt', 'personal growth',
    'self development', 'self improvement', 'self exploration', 'personality development', 'self efficacy',
    'self acceptance', 'resilience', 'empowerment',
  ],
  sleep: ['sleep', 'insomnia', 'sleep disorder'],
  bipolar: ['bipolar', 'bipolar disorder'],
  ocd: ['ocd', 'obsessive compulsive', 'obsessive compulsive disorder', 'obsessive compulsive and related disorder'],
  schizophrenia: ['schizophrenia', 'schizophrenia spectrum', 'psychotic', 'psychotic disorder', 'psychosis'],
  'sexual-dysfunction': [
    'sexual dysfunction', 'sexual disorder', 'sexual concern', 'sexual', 'psychosexual', 'psychosexual disorder',
    'sex therapy',
  ],
  wellbeing: [
    'well being', 'wellbeing', 'wellness', 'happiness', 'mindfulness', 'mindfulness technique', 'relaxation',
    'relaxation technique', 'mind body',
  ],
  lgbtqia: [
    'lgbtqia', 'lgbtq', 'lgbt', 'queer', 'queer affirmative', 'coming out', 'gender identity', 'sexual orientation',
  ],
  adhd: [
    'adhd', 'adult adhd', 'attention deficit', 'attention and concentration', 'concentration difficulty',
    'executive functioning',
  ],
  'personality-disorders': ['personality disorder', 'personality concern', 'personality related', 'borderline personality'],
  trauma: [
    'trauma', 'traumatic', 'trauma related', 'ptsd', 'post traumatic', 'post traumatic stress',
    'post traumatic stress disorder', 'trauma and stressor related', 'trauma and stressor related disorder',
  ],
  eating: ['eating', 'eating disorder', 'anorexia', 'bulimia', 'binge eating'],
  autism: ['autism', 'autistic', 'asd', 'autism spectrum'],
  geriatric: ['geriatric', 'elderly', 'old age', 'older adult', 'dementia'],
  'fertility-pregnancy': ['fertility', 'infertility', 'pregnancy', 'prenatal', 'antenatal', 'perinatal'],
  postpartum: ['postpartum', 'post partum', 'postnatal'],
  parenting: ['parenting', 'parental', 'parent child', 'parental guidance', 'parental support'],
  'life-transitions': ['life transition', 'transition', 'adjustment', 'adjustmental', 'adjustment issue'],
  'exam-stress': [
    'academic', 'academic pressure', 'exam', 'exam stress', 'school stress', 'study related', 'learning disability',
    'learning difficulty', 'dyslexia', 'remedial',
  ],
  communication: ['communication', 'assertiveness', 'conflict resolution'],
};

/** Phrases that name more than one condition, or a condition by words another one also uses. */
const COMPOUND = [
  ['work stress', ['burnout', 'stress']],
  ['workplace burnout', ['burnout']],
  ['occupational stress', ['burnout', 'stress']],
  ['academic stress', ['exam-stress']],
  ['relationship stress', ['relationships']],
  ['sexual and intimacy', ['sexual-dysfunction', 'couples']],
  ['parent child relationship', ['parenting']],
  ['gender transition', ['lgbtqia']],
];

/** Words consumed without naming a condition, so a shorter pattern cannot misread them. */
const BLOCKERS = [
  'fear of mistake', // perfectionism, not anxiety
  'stress hormone',
];

/** Singular form of one lower-case word (enough for this vocabulary; "stress", "analysis" stay). */
function singular(word) {
  if (word.length <= 3) return word;
  if (/(ss|us|is)$/.test(word)) return word;
  if (word.endsWith('ies')) return `${word.slice(0, -3)}y`;
  if (word.endsWith('s')) return word.slice(0, -1);
  return word;
}

/** A phrase as singular lower-case words. */
function normalise(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/\+/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map(singular);
}

/** Every pattern as { words, conditions }, longest first. */
const PATTERNS = (() => {
  const list = [];
  for (const [condition, phrases] of Object.entries(SYNONYMS)) {
    for (const p of phrases) list.push({ words: normalise(p), conditions: [condition] });
  }
  for (const [p, conditions] of COMPOUND) list.push({ words: normalise(p), conditions });
  for (const p of BLOCKERS) list.push({ words: normalise(p), conditions: [] });
  return list.sort((a, b) => b.words.length - a.words.length);
})();

/** The condition values one phrase names, in the order they first appear in it ([] when none). */
function matchPhrase(text) {
  const words = normalise(text);
  if (!words.length) return [];
  const used = new Array(words.length).fill(false);
  const hits = []; // [position, conditions]
  for (const { words: pw, conditions } of PATTERNS) {
    for (let i = 0; i + pw.length <= words.length; i += 1) {
      let ok = true;
      for (let j = 0; j < pw.length && ok; j += 1) ok = !used[i + j] && words[i + j] === pw[j];
      if (!ok) continue;
      for (let j = 0; j < pw.length; j += 1) used[i + j] = true;
      hits.push([i, conditions]);
    }
  }
  const out = [];
  for (const [, conditions] of hits.sort((a, b) => a[0] - b[0])) {
    for (const c of conditions) if (!out.includes(c)) out.push(c);
  }
  return out;
}

const cache = new Map();

/** The condition values a therapist's area_of_expertise names, across all its phrases. */
function conditionsFor(areaOfExpertise) {
  const out = new Set();
  for (const phrase of Array.isArray(areaOfExpertise) ? areaOfExpertise : []) {
    if (typeof phrase !== 'string') continue;
    let found = cache.get(phrase);
    if (!found) {
      found = matchPhrase(phrase);
      if (cache.size < 5000) cache.set(phrase, found);
    }
    for (const c of found) out.add(c);
  }
  return [...out];
}

module.exports = { conditionsFor, matchPhrase, normalise, SYNONYMS };
