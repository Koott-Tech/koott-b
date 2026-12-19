/**
 * The rest of the therapist profile for the full demo (19 Dec batch, D11.1c), worked out from
 * each row's own fields (concerns, therapy_kinds, languages, designation, description, photo)
 * and, by slug, the live-site capture. Pure: no database, no clock; anything "random" is seeded
 * by the id, so a second run gives the same.
 *
 *   approachesFor(row, live)     → "Approaches I use" lines (utils/profileLists parseApproaches):
 *                                  the ones the profile or live page states, then ones that fit
 *                                  the role and Concerns, 4–5 in all
 *   methodsFor(approachesText)   → therapy_methods values (tag_options kind 'method') those name
 *   cardIntroFor(row)            → the card's one-line intro
 *   faqsFor(row)                 → { faq_question_1..3, faq_answer_1..3 }, first person
 *   inPersonCity(row, live)      → 'Kochi' | 'Calicut' | null (office address, or a live page that
 *                                  places them in Calicut)
 *   sessionModesFor(row, city)   → online (video) and audio for everyone, chat for some, offline
 *                                  where they meet in person
 *   videosFor(row)               → 3 "See how … works" lines (Title | thumb | clip)
 *   introVideoFor(row)           → { intro_video_url, intro_video_thumb }
 *   categoryFor(row)             → specialist_category (tag_options kind 'type'), by title
 *
 * Clips are koott-f's placeholder portrait clips (public/demo). Each story's thumbnail is a photo
 * fitting its title (mediaImages.js, D11.15); the intro ("Meet <name>") keeps the therapist's own
 * photo. All of it is DEMO copy: review before production.
 */
const D = require('./derive');
const { imagesFor, ROOM } = require('./mediaImages');

/** Koott's clinic, as Home's "Offline - Kozhikode" option writes it (koott-f koottHomeContent). */
const CALICUT_ADDRESS = '2nd floor, 7M-450, 4th Main Rd, Nadakkavu, Kozhikode';

const list = (v) => (Array.isArray(v) ? v.filter(Boolean).map(String) : []);
const topicOf = (c) => D.TOPIC[c] || String(c || '').replace(/-/g, ' ');
const topics = (row) => list(row.concerns).map(topicOf);
const kinds = (row) => new Set(list(row.therapy_kinds));
const psychiatrist = (row) => D.isPsychiatrist(row);
const joinAnd = (xs) => (xs.length <= 1 ? xs.join('') : `${xs.slice(0, -1).join(', ')} and ${xs[xs.length - 1]}`);
const languagesOf = (row) => (list(row.languages).length ? list(row.languages) : ['Malayalam', 'English']);

/* ── Approaches ── */

/** Approach names a text may state, each with the one title it is written as. */
const STATED = [
  [/\bCBT\b|cognitive[- ]behaviou?r(al)?\s+therapy/i, 'Cognitive Behavioural Therapy (CBT)'],
  [/\bDBT\b|dialectical/i, 'Dialectical Behaviour Therapy (DBT)'],
  [/\bACT\b|acceptance and commitment/i, 'Acceptance and Commitment Therapy (ACT)'],
  [/\bREBT\b|rational emotive/i, 'Rational Emotive Behaviour Therapy (REBT)'],
  [/\bEMDR\b/, 'EMDR-Informed Care'],
  [/mindful/i, 'Mindfulness-Based Approaches'],
  [/solution[- ]focused|\bSFBT\b/i, 'Solution-Focused Brief Therapy (SFBT)'],
  [/person[- ]cent|client[- ]cent/i, 'Person-Centred Approach'],
  [/psychodynamic/i, 'Psychodynamic Therapy'],
  [/schema therapy/i, 'Schema Therapy'],
  [/narrative therapy/i, 'Narrative Therapy'],
  [/play therapy/i, 'Play Therapy'],
  [/family therapy|family counsel/i, 'Family Counselling'],
  [/gottman/i, 'Gottman Method'],
  [/emotion[- ]focused/i, 'Emotion-Focused Therapy (EFT)'],
  [/exposure (and response|therapy)|\bERP\b/i, 'Exposure Therapy'],
  [/behaviou?r(al)? (therapy|modification)/i, 'Behaviour Therapy'],
];

/** Approaches that fit the role and the Concerns, in the order they are tried. */
const PSYCHIATRY = [
  'Psychiatric assessment and diagnosis',
  'Medication review and management',
  'Psychoeducation for you and your family',
  'Supportive psychotherapy',
];
function fitting(row) {
  const c = new Set(list(row.concerns));
  const k = kinds(row);
  const has = (...xs) => xs.some((x) => c.has(x));
  const out = ['Cognitive Behavioural Therapy (CBT)'];
  if (has('ocd')) out.push('Exposure and Response Prevention (ERP)');
  if (has('trauma', 'trauma-related-disorders')) out.push('Trauma-Informed Therapy');
  if (has('personality-disorders', 'emotions-and-behaviour', 'suicide-self-harm', 'anger-management')) out.push('Dialectical Behaviour Therapy (DBT)');
  if (k.has('couple') || has('relationship-skills', 'communication-skills')) out.push('Couples and Family Counselling');
  if (k.has('child') || has('parenting-concerns', 'academic-concerns')) out.push('Play-Based Work with Children', 'Parent Guidance');
  if (k.has('sexual') || has('sexual-dysfunctions')) out.push('Psychosexual Counselling');
  if (has('anxiety-disorders', 'stress-management', 'overthinking', 'sleep-disorders', 'work-related-concerns')) out.push('Mindfulness-Based Approaches');
  if (has('depressive-disorders', 'lack-of-motivation')) out.push('Behavioural Activation');
  if (has('grief-and-loss', 'self-improvement', 'life-transitions', 'negative-thinking')) out.push('Acceptance and Commitment Therapy (ACT)');
  if (has('academic-concerns', 'work-related-concerns', 'life-transitions')) out.push('Solution-Focused Brief Therapy (SFBT)');
  out.push('Person-Centred Approach');
  return out;
}

/** Two titles name the same approach when they map to the same method, or read the same. */
const keyOf = (title) => methodsFor(title)[0] || String(title).toLowerCase().replace(/[^a-z]+/g, '');

/**
 * "Approaches I use", one title a line: what the live page lists (its own words), else what the
 * description states, then ones that fit, up to 5 (at least 4 where there are that many).
 */
function approachesFor(row, live = null) {
  const own = list(live?.approaches).map((a) => a.replace(/^and\s+/i, '').trim()).filter((a) => a.length > 1);
  const text = [row.description, live?.description_full, list(live?.approaches_prose).join('\n')].filter(Boolean).join('\n');
  const stated = STATED.filter(([re]) => re.test(text)).map(([, t]) => t);
  const pool = [...own, ...stated, ...(psychiatrist(row) ? PSYCHIATRY : fitting(row))];
  const seen = new Set();
  const out = [];
  for (const t of pool) {
    const k = keyOf(t);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(t);
  }
  return out.slice(0, Math.max(5, own.length)).join('\n');
}

/** tag_options kind 'method' values the approach titles name. */
const METHOD = [
  ['cbt', /\bCBT\b|cognitive[- ]behaviou?r/i],
  ['dbt', /\bDBT\b|dialectical/i],
  ['act', /\bACT\b|acceptance and commitment/i],
  ['rebt', /\bREBT\b|rational emotive/i],
  ['psychodynamic', /psychodynamic/i],
  ['person-centred', /person[- ]cent|client[- ]cent/i],
  ['solution-focused', /solution[- ]focused|\bSFBT\b/i],
  ['mindfulness', /mindful|\bMBCT\b/i],
  ['emdr', /\bEMDR\b/],
  ['family-systems', /family (counsel|therap|systems)|couples and family/i],
  ['narrative', /narrative/i],
  ['play-therapy', /\bplay\b/i],
  ['gottman', /gottman/i],
];
function methodsFor(approachesText) {
  const text = String(approachesText || '');
  return METHOD.filter(([, re]) => re.test(text)).map(([v]) => v);
}

/* ── The card's intro ── */

function cardIntroFor(row) {
  const t = topics(row).slice(0, 3);
  if (!t.length) return null;
  const k = kinds(row);
  const h = D.hash(row.id, 'intro');
  let lines;
  if (psychiatrist(row)) {
    lines = [
      `Careful assessment and clear, shared treatment plans for ${joinAnd(t)}.`,
      `Unhurried psychiatric care for ${joinAnd(t)}, with every option explained.`,
    ];
  } else if (k.has('child')) {
    lines = [
      `Warm, practical support for children, teens and parents: ${joinAnd(t.slice(0, 2))}.`,
      `Helps children, teens and their families with ${joinAnd(t)}.`,
    ];
  } else if (k.has('couple')) {
    lines = [
      `Helps individuals and couples work through ${joinAnd(t)}.`,
      `A calm space for you, or the two of you, to work on ${joinAnd(t)}.`,
    ];
  } else {
    lines = [
      `A calm, practical space to work through ${joinAnd(t)}.`,
      `Down-to-earth support with ${joinAnd(t)}, at your pace.`,
    ];
  }
  const langs = languagesOf(row);
  return `${lines[h % lines.length]} Sessions in ${joinAnd(langs.slice(0, 3))}.`;
}

/* ── "You might be wondering" ── */

function faqsFor(row) {
  const t = topics(row);
  const k = kinds(row);
  const langs = languagesOf(row);
  const first = psychiatrist(row)
    ? ['What happens in our first session?',
      'I take a careful history of what you are going through, including sleep, appetite, health and any medicines you already take. Then I explain what I think is going on and the options, and we decide the plan together.']
    : ['What happens in our first session?',
      `We talk about what brings you here and what you would like to be different. Whether it is ${t.slice(0, 2).join(' or ') || 'something else'}, we look at how it shows up in your days, only as far as you are comfortable, and agree on a plan together. Nothing is rushed.`];
  const second = langs.some((l) => /malayalam/i.test(l))
    ? ['Can we talk in Malayalam?',
      `Yes. I work in ${joinAnd(langs)}, and you can switch between them whenever it feels easier. Many people find it easier to say difficult things in their own language.`]
    : ['Which languages do you work in?', `I work in ${joinAnd(langs)}.`];
  let third;
  if (psychiatrist(row)) {
    third = ['Will I need to take medicines?',
      'Not always. If medicines could help, I explain why, what to expect and the possible side effects before you decide. We review how you are doing at every follow-up.'];
  } else if (k.has('child')) {
    third = ["Will I be part of my child's sessions?",
      'Usually, yes. I meet you first to understand the concern, then spend time with your child on their own, and we end with things you can try at home.'];
  } else if (k.has('couple')) {
    third = ['Can my partner join the sessions?',
      'Yes. We can meet as a couple, one to one, or a mix of both. Often I see you together first and then each of you once, so both sides are heard.'];
  } else if (k.has('sexual')) {
    third = ['Is it okay to talk about sexual concerns here?',
      'Yes. What you share stays confidential, and no question is too awkward. We go at your pace.'];
  } else {
    third = ['How many sessions will I need?',
      'It depends on what we are working on. We set small goals early and review them together, so you always know where we are, and we decide together how often to meet.'];
  }
  return {
    faq_question_1: first[0], faq_answer_1: first[1],
    faq_question_2: second[0], faq_answer_2: second[1],
    faq_question_3: third[0], faq_answer_3: third[1],
  };
}

/* ── How you can meet ── */

/** 'Kochi' | 'Calicut' from an address. */
function cityOf(address) {
  const a = String(address || '');
  if (/kochi|cochin|ernakulam/i.test(a)) return 'Kochi';
  if (/calicut|kozhikode/i.test(a)) return 'Calicut';
  return null;
}

/** Where they see people in person: their office address, else a live page placing them in Calicut. */
function inPersonCity(row, live = null) {
  const own = cityOf(row.office_address);
  if (own) return own;
  const meta = [live?.og_description, live?.description, live?.title, live?.og_title].filter(Boolean).join('\n');
  return /\bin (calicut|kozhikode)\b/i.test(meta) ? 'Calicut' : null;
}

/** online (video) + audio for everyone; chat for about two in three (not psychiatrists); offline in person. */
function sessionModesFor(row, city) {
  const modes = ['online', 'audio'];
  if (!psychiatrist(row) && D.hash(row.id, 'chat') % 3 !== 0) modes.push('chat');
  if (city) modes.push('offline');
  return modes;
}

/* ── Stories and the intro clip ── */

const photoOf = (row) => row.profile_picture_url || row.cover_image_url || null;

function videosFor(row) {
  const t = topics(row);
  const k = kinds(row);
  const h = D.hash(row.id, 'stories');
  const clip = (i) => D.CLIPS[(h + i) % D.CLIPS.length];
  let third = 'Is therapy right for me?';
  if (psychiatrist(row)) third = 'Medicines: the common questions';
  else if (k.has('child')) third = 'Helping your child open up';
  else if (k.has('couple')) third = 'When couples should reach out';
  const titles = ['What a first session looks like', t[0] ? `How I work with ${t[0]}` : 'How I work', third];
  const thumbs = imagesFor(titles.map((title) => ({ title, type: 'story' })));
  return titles.map((title, i) => [title, thumbs[i], clip(i)].join(' | ')).join('\n');
}

function introVideoFor(row) {
  const h = D.hash(row.id, 'intro-video');
  const url = D.CLIPS[h % D.CLIPS.length];
  return { intro_video_url: url, intro_video_thumb: photoOf(row) || ROOM };
}

/* ── Type ── */

/** Migration 0020's rule from the job title (tag_options kind 'type'). */
function categoryFor(row) {
  const d = String(row.designation || '');
  if (/psychiatrist/i.test(d)) return 'psychiatrist';
  if (/child|adolescent/i.test(d)) return 'child-psychologist';
  if (/couple/i.test(d)) return 'couples-therapist';
  if (/clinical/i.test(d)) return 'clinical-psychologist';
  if (/counselling/i.test(d)) return 'counselling-psychologist';
  if (/senior/i.test(d)) return 'senior-psychologist';
  if (/consultant/i.test(d)) return 'consultant-psychologist';
  return null;
}

module.exports = {
  CALICUT_ADDRESS,
  approachesFor,
  methodsFor,
  cardIntroFor,
  faqsFor,
  cityOf,
  inPersonCity,
  sessionModesFor,
  videosFor,
  introVideoFor,
  categoryFor,
};
