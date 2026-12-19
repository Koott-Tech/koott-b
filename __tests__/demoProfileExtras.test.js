/**
 * 19 Dec batch, D11.1c: the rest of the demo profile (scripts/demo-therapist-data/profileExtras.js,
 * scripts/seedDemoProfileExtras.js patchFor) and the in-person city on the public profile.
 * Pure functions; no database.
 */
jest.mock('dotenv', () => ({ config: () => ({ parsed: {} }) }));
jest.mock('../config/supabase', () => ({ supabaseAdmin: {} }));

const X = require('../scripts/demo-therapist-data/profileExtras');
const { patchFor, defaultModes, placeholderSwaps } = require('../scripts/seedDemoProfileExtras');
const { parseApproaches, parseVideos, parseMedia } = require('../utils/profileLists');
const IMG = require('../scripts/demo-therapist-data/mediaImages');
const { formatPublicPsychologist, inPersonCity } = require('../utils/publicPsychologistFormat');

const psychologist = {
  id: '11111111-1111-1111-1111-111111111111', slug: 'anu-k', first_name: 'Anu', last_name: 'K',
  designation: 'Clinical Psychologist - M.Phil', description: 'Anu works with adults using mindfulness.',
  languages: ['Malayalam', 'English'], concerns: ['anxiety-disorders', 'ocd', 'relationship-skills', 'trauma', 'grief-and-loss'],
  therapy_kinds: ['individual', 'couple'], cover_image_url: '/therapists/anu-k.webp', session_modes: ['online'],
};
const psychiatrist = {
  ...psychologist, id: '22222222-2222-2222-2222-222222222222', slug: 'dr-b', designation: 'Consultant Psychiatrist', description: 'Dr. B is a psychiatrist.',
  concerns: ['depressive-disorders', 'sleep-disorders', 'bipolar-disorder'], therapy_kinds: ['individual'],
};

describe('profileExtras', () => {
  test('approaches: stated ones first, then fitting ones, 4-5, no repeats', () => {
    const items = parseApproaches(X.approachesFor(psychologist));
    expect(items[0].title).toBe('Mindfulness-Based Approaches');
    expect(items.map((a) => a.title)).toEqual(expect.arrayContaining(['Cognitive Behavioural Therapy (CBT)', 'Exposure and Response Prevention (ERP)']));
    expect(items.length).toBeGreaterThanOrEqual(4);
    expect(items.length).toBeLessThanOrEqual(5);
    expect(new Set(X.methodsFor(items.map((a) => a.title).join('\n'))).size).toBe(X.methodsFor(items.map((a) => a.title).join('\n')).length);
  });

  test("approaches: the live page's own list wins, all of it", () => {
    const live = { approaches: ['CBT', 'MBCT', 'SFBT', 'Behavioural Therapy', 'Cognitive Retraining', 'and Neurofeedback-informed interventions'] };
    const titles = parseApproaches(X.approachesFor(psychologist, live)).map((a) => a.title);
    expect(titles.slice(0, 6)).toEqual(['CBT', 'MBCT', 'SFBT', 'Behavioural Therapy', 'Cognitive Retraining', 'Neurofeedback-informed interventions']);
  });

  test('psychiatrists get psychiatric approaches and a medicines question', () => {
    expect(X.approachesFor(psychiatrist)).toMatch(/^Psychiatric assessment/);
    expect(X.faqsFor(psychiatrist).faq_question_3).toBe('Will I need to take medicines?');
    expect(X.sessionModesFor(psychiatrist, null)).toEqual(['online', 'audio']);
    expect(X.categoryFor(psychiatrist)).toBe('psychiatrist');
  });

  test('methods map to the method vocabulary', () => {
    expect(X.methodsFor('CBT\nDialectical Behaviour Therapy (DBT)\nPerson-Centred Approach\nPlay-Based Work with Children'))
      .toEqual(['cbt', 'dbt', 'person-centred', 'play-therapy']);
  });

  test('FAQs are three, first person, never about cancelling', () => {
    const f = X.faqsFor(psychologist);
    [1, 2, 3].forEach((n) => { expect(f[`faq_question_${n}`]).toBeTruthy(); expect(f[`faq_answer_${n}`]).toBeTruthy(); });
    expect(Object.values(f).join(' ')).not.toMatch(/cancel|reschedul/i);
    expect(f.faq_question_3).toBe('Can my partner join the sessions?');
    expect(f.faq_answer_2).toMatch(/Malayalam and English/);
  });

  test('in person only from an office address or a live page placing them in Calicut', () => {
    expect(X.inPersonCity({ office_address: 'First Floor Koott Office, Kochi' })).toBe('Kochi');
    expect(X.inPersonCity({}, { og_description: 'a trusted provider in Calicut, Kerala' })).toBe('Calicut');
    expect(X.inPersonCity({}, { og_description: 'Online therapy' })).toBeNull();
    expect(X.sessionModesFor(psychologist, 'Calicut')).toContain('offline');
  });

  test('stories use the demo clips with a topic photo each; the intro keeps their own photo', () => {
    const v = parseVideos(X.videosFor(psychologist));
    expect(v).toHaveLength(3);
    v.forEach((x) => { expect(IMG.ALL).toContain(x.thumb); expect(x.url).toMatch(/^\/demo\/story-[12]\.mp4$/); });
    expect(new Set(v.map((x) => x.thumb)).size).toBe(3);
    expect(v[0].thumb).toBe(IMG.ROOM);
    expect(X.introVideoFor(psychologist).intro_video_thumb).toBe('/therapists/anu-k.webp');
    expect(X.introVideoFor({ id: 'x' }).intro_video_thumb).toBe(IMG.ROOM);
  });
});

describe('seedDemoProfileExtras patchFor', () => {
  test('fills what is empty; a filled row changes nothing', () => {
    const patch = patchFor(psychologist);
    expect(Object.keys(patch)).toEqual(expect.arrayContaining(['approaches', 'card_intro', 'faq_question_1', 'session_modes', 'profile_videos', 'intro_video_url', 'specialist_category']));
    expect(patch.voice_intro_url).toBeUndefined();
    expect(patchFor({ ...psychologist, ...patch })).toEqual({});
  });

  test('keeps staff values; session_modes only replaced while still the default', () => {
    const own = { ...psychologist, approaches: 'Narrative Therapy', session_modes: ['online', 'offline'], card_intro: 'Mine.' };
    const patch = patchFor(own);
    expect(patch.approaches).toBeUndefined();
    expect(patch.card_intro).toBeUndefined();
    expect(patch.session_modes).toBeUndefined();
    expect(patch.therapy_methods).toEqual(['narrative']);
    expect(defaultModes(['online'])).toBe(true);
    expect(defaultModes(['online', 'audio'])).toBe(false);
  });
});

describe('topic photos (D11.15)', () => {
  test('a title gets the photo of its topic, without repeats in one list', () => {
    expect(IMG.imageFor('Living with anxiety: five small steps that help', 'article')).toBe('/design/profile-media/calm-lake-ripples.webp');
    expect(IMG.imageFor('Koott Conversations: grief', 'podcast')).toBe('/design/profile-media/candle-in-wildflowers.webp');
    expect(IMG.imageFor('Sleep and the racing mind', 'video')).toBe('/design/profile-media/bed-by-window.webp');
    expect(IMG.imageFor('Koott Conversations', 'podcast')).toBe('/design/profile-media/studio-microphone.webp');
    const two = IMG.imagesFor([{ title: 'How I work with relationships' }, { title: 'When couples should reach out' }]);
    expect(two[0]).not.toBe(two[1]);
  });

  test('swaps only what is still a placeholder; a second run changes nothing', () => {
    const row = {
      ...psychologist,
      profile_videos: 'What a first session looks like | /therapists/anu-k.webp | /demo/story-1.mp4\nMy own | /uploads/mine.webp | /uploads/mine.mp4',
      profile_media: 'article | Living with anxiety | 5 min read | /blog | /design/cta-1.webp\npodcast | Mine | 20 min | /a.m4a | /uploads/cover.webp',
      intro_video_thumb: '/demo/story-2.webp',
    };
    const out = placeholderSwaps(row);
    const v = parseVideos(out.profile_videos);
    expect(v[0].thumb).toBe(IMG.ROOM);
    expect(v[1]).toEqual({ title: 'My own', thumb: '/uploads/mine.webp', url: '/uploads/mine.mp4' });
    const m = parseMedia(out.profile_media);
    expect(m[0].thumb).toBe('/design/profile-media/calm-lake-ripples.webp');
    expect(m[1].thumb).toBe('/uploads/cover.webp');
    expect(out.intro_video_thumb).toBe('/therapists/anu-k.webp');
    expect(placeholderSwaps({ ...row, ...out })).toEqual({});
  });
});

describe('public profile city', () => {
  test('only for an in-person therapist with a known city; no address sent', () => {
    const row = { ...psychologist, session_modes: ['online', 'offline'], office_address: '2nd floor, Nadakkavu, Kozhikode' };
    expect(inPersonCity(row)).toBe('Calicut');
    expect(inPersonCity({ ...row, session_modes: ['online'] })).toBeNull();
    const out = formatPublicPsychologist(row);
    expect(out.city).toBe('Calicut');
    expect(out.office_address).toBeUndefined();
  });
});
