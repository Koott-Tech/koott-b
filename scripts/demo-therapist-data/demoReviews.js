/**
 * "What clients say" for the full demo (19 Dec batch, D11.9): 2–3 short reviews per therapist,
 * written from their own Concerns (most central first) and role, stored in
 * psychologists.demo_reviews (migration 0058) and sent on GET /api/public/psychologists/:id/details
 * after the real reviews (utils/therapistStats demoReviewsOf). Pure: no database, no clock; the
 * picks are seeded by the id, so a second run gives the same.
 *
 *   reviewsFor(row) → [{ id, rating, words, tags, by, concern, sessions, at }]
 *
 * Each review: a first name and an initial (Malayali names), the concern the client came for, a
 * session count, a date a few weeks before 19 Dec 2026, 1–2 tags and 1–2 sentences. The words
 * speak of how it felt (heard, unhurried, in Malayalam, practical), never of outcomes or cures.
 *
 * DEMO copy, made up for the demo: never for production (copy review before go-live).
 */
const D = require('./derive');

/** The day the dates count back from (fixed, so the module stays pure). */
const ANCHOR = Date.UTC(2026, 11, 19);
const DAY = 24 * 60 * 60 * 1000;

const NAMES = [
  'Anjali', 'Arun', 'Aswin', 'Athira', 'Abhijith', 'Devika', 'Fathima', 'Gokul', 'Haritha', 'Jithin',
  'Keerthana', 'Lakshmi', 'Meera', 'Midhun', 'Nandana', 'Nikhil', 'Neethu', 'Rahul', 'Reshma', 'Riya',
  'Sandeep', 'Sneha', 'Sreelakshmi', 'Sruthi', 'Thomas', 'Vishnu', 'Aiswarya', 'Anu', 'Basil', 'Divya',
  'Febin', 'Hiba', 'Jasmine', 'Mariya', 'Nihal', 'Shahana', 'Sarath', 'Akhila', 'Ann', 'Ameen',
];
const INITIALS = 'ABGJKMNPRSTV';

/** The label a review's meta line uses ("Anxiety · 6 sessions"). */
const CONCERN = {
  'anxiety-disorders': 'Anxiety', 'depressive-disorders': 'Low mood', 'relationship-skills': 'Relationships',
  'stress-management': 'Stress', addiction: 'Drinking', 'anger-management': 'Anger', 'grief-and-loss': 'Grief',
  loneliness: 'Loneliness', 'lack-of-motivation': 'Motivation', 'negative-thinking': 'Negative thoughts',
  overthinking: 'Overthinking', 'self-improvement': 'Self-worth', 'sleep-disorders': 'Sleep', 'bipolar-disorder': 'Mood swings',
  ocd: 'OCD', schizophrenia: 'Psychiatric care', 'sexual-dysfunctions': 'Sexual health', 'general-well-being': 'Well-being',
  'lgbtqia-concerns': 'Identity', 'adult-adhd': 'Adult ADHD', 'personality-disorders': 'Emotions',
  trauma: 'Trauma', 'eating-disorders': 'Food and body', 'trauma-related-disorders': 'Trauma', 'adult-autism': 'Autism',
  'geriatric-mental-health': 'Elder care', 'fertility-pregnancy-concerns': 'Pregnancy', 'work-related-concerns': 'Work stress',
  'parenting-concerns': 'Parenting', 'life-transitions': 'Life changes', 'academic-concerns': 'Exam stress',
  'communication-skills': 'Communication', 'emotions-and-behaviour': 'Big emotions', 'suicide-self-harm': 'Dark days',
  'memory-and-thinking': 'Memory and focus', 'physical-symptoms': 'Stress in the body', 'womens-health': "Women's health",
};

/** Quotes by the group a concern falls in. */
const GROUP = {
  anxiety: ['anxiety-disorders', 'overthinking', 'stress-management', 'negative-thinking', 'physical-symptoms'],
  mood: ['depressive-disorders', 'lack-of-motivation', 'self-improvement', 'bipolar-disorder', 'suicide-self-harm'],
  couple: ['relationship-skills', 'communication-skills'],
  family: ['parenting-concerns', 'academic-concerns', 'emotions-and-behaviour', 'fertility-pregnancy-concerns'],
  work: ['work-related-concerns', 'adult-adhd', 'memory-and-thinking'],
  away: ['loneliness', 'life-transitions', 'lgbtqia-concerns'],
  grief: ['grief-and-loss', 'geriatric-mental-health'],
  trauma: ['trauma', 'trauma-related-disorders', 'personality-disorders'],
  sleep: ['sleep-disorders'],
  sexual: ['sexual-dysfunctions', 'womens-health'],
  ocd: ['ocd', 'eating-disorders'],
  habits: ['addiction', 'anger-management'],
};
const groupOf = (c) => Object.keys(GROUP).find((g) => GROUP[g].includes(c)) || 'general';

const QUOTES = {
  anxiety: [
    'I used to rehearse every conversation in my head. Here I could just say it, half in Malayalam, half in English.',
    "Talking about my worries without anyone saying 'it's nothing' made it easy to keep coming back.",
    'The small exercises were simple enough to try on the bus to work.',
  ],
  mood: [
    'Some weeks I had very little to say, and that was okay. There was never any hurry.',
    "I didn't have to explain why I couldn't just 'think positive'. I felt heard.",
    'Small things to try each week, nothing that felt like homework.',
  ],
  couple: [
    'We were nervous about couple sessions. It felt fair to both of us, and no one took sides.',
    'Having someone neutral, outside the family, made it easier to say difficult things.',
    'We practised talking things through calmly, right there in the session.',
  ],
  family: [
    'As parents we got practical ideas for exam time, and no one blamed our son.',
    'My daughter was comfortable from the first call. That mattered a lot to us.',
    "Questions I couldn't ask relatives, I could ask here without feeling judged.",
  ],
  work: [
    'Sessions fit after my shift in Bengaluru. Talking in Malayalam after a long week felt like home.',
    'I came in about work pressure and found room to talk about everything around it.',
  ],
  away: [
    'Living in the Gulf, I missed talking to someone who understands home. This felt close to that.',
    'Moving abroad was harder than I let my family see. It helped to say that out loud.',
  ],
  grief: [
    'I could talk about my father for as long as I needed. No one rushed me.',
    'Grief made me quiet at home. Here I could talk about it openly.',
  ],
  trauma: [
    'Everything went at my pace. I was never pushed to talk before I was ready.',
    'I felt safe enough to bring up things I had kept to myself for years.',
  ],
  sleep: [
    'We looked at my evenings, phone and all, without any lecture.',
  ],
  sexual: [
    'I was embarrassed at first. The conversation was calm and matter-of-fact, which put me at ease.',
    'Things I could never ask our family doctor, I could ask here plainly.',
  ],
  ocd: [
    'I finally said out loud the thoughts I was ashamed of, and nothing I said was judged.',
  ],
  habits: [
    'No lecturing. We talked honestly, and I kept coming back.',
    'I could talk about my temper without feeling like a bad person.',
  ],
  psychiatry: [
    'The doctor explained the medicine, the side effects and the reason for each, in plain Malayalam.',
    'Unhurried follow-ups. Every question my mother and I had got a proper answer.',
    'I was worried about being labelled. Everything was explained clearly and kindly.',
  ],
  general: [
    'Booking was simple, and the video call felt private even from home.',
    "I could switch to English when the Malayalam words didn't come. No one minded.",
    "The first session was gentler than I expected. I didn't need the right words.",
  ],
};

const TAGS = ['Felt heard', 'Non-judgmental', 'Practical tools', 'Easy to talk to', 'Patient', 'In Malayalam'];
const PSYCHIATRY_TAGS = ['Clear explanations', 'Unhurried', 'Felt heard', 'Easy to talk to'];

const list = (v) => (Array.isArray(v) ? v.filter(Boolean).map(String) : []);

/** 2 or 3 reviews for one therapist row (id, concerns, designation, qualifications). */
function reviewsFor(row) {
  if (!row?.id) return [];
  const h = D.hash(row.id, 'reviews');
  const count = h % 3 === 0 ? 2 : 3;
  const psychiatrist = D.isPsychiatrist(row);
  const concerns = list(row.concerns);

  // One pick per group, in the order of the therapist's Concerns; psychiatrists lead with the
  // psychiatry group (tagged with their first concern), everyone ends on the general group.
  const picks = [];
  const usedGroups = new Set();
  if (psychiatrist) picks.push({ group: 'psychiatry', concern: concerns[0] || null });
  for (const c of concerns) {
    const g = groupOf(c);
    if (g === 'general' || usedGroups.has(g)) continue;
    usedGroups.add(g);
    picks.push({ group: g, concern: c });
  }
  if (psychiatrist) picks.push({ group: 'psychiatry', concern: concerns[1] || concerns[0] || null });
  picks.push({ group: 'general', concern: concerns[0] || null });

  const usedQuotes = new Set();
  const usedNames = new Set();
  const out = [];
  for (const [i, p] of picks.entries()) {
    if (out.length >= count) break;
    const pool = QUOTES[p.group];
    const start = (h >>> (i % 8)) + i;
    const words = pool.map((_, k) => pool[(start + k) % pool.length]).find((q) => !usedQuotes.has(q));
    if (!words) continue;
    usedQuotes.add(words);

    let n = (h + i * 7) % NAMES.length;
    while (usedNames.has(NAMES[n])) n = (n + 1) % NAMES.length;
    usedNames.add(NAMES[n]);
    const initial = INITIALS[(h >>> (4 + i)) % INITIALS.length];

    const tagPool = psychiatrist ? PSYCHIATRY_TAGS : TAGS;
    // The therapist's lead tag on every review, so the tag row counts it; sometimes one more.
    const t1 = tagPool[h % tagPool.length];
    const t2 = tagPool[(h + 1 + ((h >>> (i + 9)) % (tagPool.length - 1))) % tagPool.length];
    const tags = (h >>> (i + 2)) % 2 ? [t1, t2] : [t1];

    const weeks = 2 + out.length * 3 + ((h >>> (i + 5)) % 3);
    out.push({
      id: `demo-${i + 1}`,
      rating: 5,
      words,
      tags,
      by: `${NAMES[n]} ${initial}.`,
      concern: (p.concern && CONCERN[p.concern]) || null,
      sessions: 3 + ((h >>> (i * 3)) % 8),
      at: new Date(ANCHOR - weeks * 7 * DAY).toISOString().slice(0, 10),
    });
  }
  return out;
}

module.exports = { reviewsFor, CONCERN, QUOTES, GROUP };
