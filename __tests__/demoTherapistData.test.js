/**
 * 19 Dec batch, D11.1: the demo therapist data (scripts/demo-therapist-data/derive.js and
 * scripts/seedDemoTherapistData.js patchFor) and the pinned order (migration 0056):
 *   - the demo order matches names loosely, uses each therapist once, skips names nobody has;
 *   - registration numbers look real and never change for an id;
 *   - Concerns come from the profile text, most central first, at least 5, only real Concerns;
 *   - therapy kinds, card tags, education and media fit the profile;
 *   - the seed fills only what is empty, so a second run changes nothing;
 *   - pinned therapists lead the public list, in priority order, before display_order;
 *   - the public fields keep only active Concerns and known therapy kinds.
 * Pure functions; no database.
 */
jest.mock('dotenv', () => ({ config: () => ({ parsed: {} }) }));
jest.mock('../config/supabase', () => ({ supabaseAdmin: {} }));

const D = require('../scripts/demo-therapist-data/derive');
const { patchFor } = require('../scripts/seedDemoTherapistData');
const { parseMedia } = require('../utils/profileLists');
const { byDisplayOrder } = require('../controllers/publicPsychologistsController');
const { therapistDataFields } = require('../utils/publicPsychologistFormat');
const { splitPinned } = require('../utils/therapistListing');

const VOCAB = [
  { value: 'anxiety-disorders', label: 'Anxiety disorders', conditions: ['anxiety', 'social-anxiety', 'panic-attacks'] },
  { value: 'depressive-disorders', label: 'Depressive disorders', conditions: ['depression'] },
  { value: 'relationship-skills', label: 'Relationship skills', conditions: ['relationships', 'couples'] },
  { value: 'stress-management', label: 'Stress management', conditions: ['stress'] },
  { value: 'grief-and-loss', label: 'Grief & loss', conditions: ['grief'] },
  { value: 'overthinking', label: 'Overthinking', conditions: ['overthinking'] },
  { value: 'self-improvement', label: 'Self improvement', conditions: ['self-esteem'] },
  { value: 'sleep-disorders', label: 'Sleep disorders', conditions: ['sleep'] },
  { value: 'bipolar-disorder', label: 'Bipolar disorder', conditions: ['bipolar'] },
  { value: 'ocd', label: 'OCD', conditions: ['ocd'] },
  { value: 'schizophrenia', label: 'Schizophrenia', conditions: ['schizophrenia'] },
  { value: 'addiction', label: 'Addiction', conditions: ['addiction'] },
  { value: 'parenting-concerns', label: 'Parenting concerns', conditions: ['parenting'] },
  { value: 'academic-concerns', label: 'Academic concerns', conditions: ['exam-stress'] },
  { value: 'emotions-and-behaviour', label: 'Managing emotions & behaviour', conditions: ['emotional-regulation'] },
  { value: 'adult-adhd', label: 'Adult ADHD', conditions: ['adhd'] },
];
const CONDITIONS = new Set(VOCAB.flatMap((r) => r.conditions));

const id = (n) => `0d110000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const row = (over) => ({
  id: id(1), first_name: 'Asha', last_name: 'K', is_active: true, display_order: 1, designation: 'Consultant Psychologist',
  description: '', area_of_expertise: [], qualifications: { roles: [], degrees: [] }, ...over,
});

describe('priorityPlan', () => {
  const rows = [
    row({ id: id(1), first_name: 'Dr. Aswathi Usha', last_name: 'Raman', display_order: 7 }),
    row({ id: id(2), first_name: 'Irene', last_name: 'Cherian', display_order: 26 }),
    row({ id: id(3), first_name: 'Aswathy', last_name: 'Sampath', display_order: 14 }),
    row({ id: id(4), first_name: 'Dr. Aswathy', last_name: 'Balan', display_order: 8 }),
    row({ id: id(5), first_name: 'Shuhaima Hanna', last_name: 'Katti', display_order: 24 }),
    row({ id: id(6), first_name: 'Dr. Sangeetha O', last_name: 'S', display_order: 25 }),
    row({ id: id(7), first_name: 'Prijitha', last_name: '', display_order: 29 }),
    row({ id: id(8), first_name: 'Jalita', last_name: 'James', display_order: 17 }),
    row({ id: id(9), first_name: 'Madhuri', last_name: 'Unlisted', is_active: false }),
  ];

  test('matches loosely (Dr. left out, last names count), one Irene at place 2, no gaps', () => {
    const plan = D.priorityPlan(rows);
    expect(plan.map((p) => [p.target, p.place, p.id])).toEqual([
      ['Dr. Aswathi Raman', 1, id(1)], ['Irene', 2, id(2)], ['Sampath', 3, id(3)], ['Prijitha', 4, id(7)],
      ['Balan', 5, id(4)], ['Irene', null, null], ['Madhuri', null, null], ['Shuhaima', 6, id(5)],
      ['Jalita', 7, id(8)], ['Dr. Sangeetha', 8, id(6)],
    ]);
  });

  test('two therapists called Irene take places 2 and 6', () => {
    const plan = D.priorityPlan([...rows, row({ id: id(10), first_name: 'Irene', last_name: 'Mariam', display_order: 30 })]);
    expect(plan.filter((p) => p.target === 'Irene').map((p) => [p.place, p.id])).toEqual([[2, id(2)], [6, id(10)]]);
  });
});

describe('registrationFor', () => {
  test('RCI CRR style for psychologists, TCMC for psychiatrists, the same for an id on every call', () => {
    const psy = D.registrationFor(row({ id: id(1) }));
    expect(psy).toMatch(/^A\d{5}$/);
    expect(D.registrationFor(row({ id: id(1) }))).toBe(psy);
    expect(D.registrationFor(row({ id: id(2), designation: 'Consultant Psychiatrist' }))).toMatch(/^TCMC \d{5}$/);
    expect(D.registrationFor(row({ id: id(2) }))).not.toBe(psy);
  });
});

describe('concernsFor', () => {
  test('the listed concerns lead, in their order, then the description; at least 5', () => {
    const c = D.concernsFor(row({
      area_of_expertise: ['Grief and loss', 'Obsessive-Compulsive Disorder (OCD)'],
      description: 'I also help with stress. A First Rank academic record from the University of Kerala.',
    }), VOCAB);
    expect(c.slice(0, 3)).toEqual(['grief-and-loss', 'ocd', 'stress-management']);
    expect(c).not.toContain('academic-concerns'); // a credentials sentence is not a concern
    expect(c.length).toBeGreaterThanOrEqual(5);
    c.forEach((v) => expect(VOCAB.map((r) => r.value)).toContain(v));
  });

  test('a psychiatrist with no text gets the usual psychiatric concerns', () => {
    expect(D.concernsFor(row({ designation: 'Psychiatrist' }), VOCAB).slice(0, 5))
      .toEqual(['depressive-disorders', 'anxiety-disorders', 'bipolar-disorder', 'sleep-disorders', 'ocd']);
  });

  test('concern lines: a short line for the first 5, each on an active condition', () => {
    const text = D.concernLinesFor(['anxiety-disorders', 'grief-and-loss'], VOCAB, CONDITIONS);
    expect(text.split('\n')).toEqual([`anxiety | ${D.SHORT_LINES['anxiety-disorders']}`, `grief | ${D.SHORT_LINES['grief-and-loss']}`]);
  });
});

describe('therapy kinds and card tags', () => {
  test('individual always; couple, sexual and child where the text names them', () => {
    const kinds = D.therapyKindsFor(row({ description: 'Couple therapy, children and adolescents, and sexual concerns.' }));
    expect(kinds).toEqual(['individual', 'couple', 'sexual', 'child']);
    expect(D.cardTagsFor(row({}), kinds)).toEqual(['Consultant Psychologist', 'Couples Therapist', 'Child Specialist']);
    expect(D.therapyKindsFor(row({ description: 'Trust and intimacy concerns.' }))).toEqual(['individual']);
  });

  test('a psychiatrist gets no child or couple kind from text alone and is tagged Psychiatrist', () => {
    const r = row({ designation: 'Consultant Psychiatrist', description: 'Children and teens; psychosexual disorders.' });
    const kinds = D.therapyKindsFor(r);
    expect(kinds).toEqual(['individual', 'sexual']);
    expect(D.cardTagsFor(r, kinds)).toEqual(['Psychiatrist', 'Sexual Medicine']);
  });
});

describe('educationFor', () => {
  test('what the description states, cut at the clause end', () => {
    const e = D.educationFor(row({
      qualifications: { roles: [], degrees: ['M.Phil', 'PhD'] },
      description: '▫️ PhD in Psychology – CHRIST University\n▫️ M.Phil. in Psychology – University of Madras\n▫️ M.Sc. Clinical Psychology – University of Kerala\n▫️ B.Sc. Psychology – Kannur University',
    }));
    expect(e).toEqual({
      ug_college: 'B.Sc. Psychology – Kannur University', pg_college: 'M.Sc. Clinical Psychology – University of Kerala',
      mphil_college: 'M.Phil. in Psychology – University of Madras', phd_college: 'PhD in Psychology – CHRIST University',
    });
  });

  test('placeholders that fit the title when nothing is stated; a PhD scholar is not a PhD', () => {
    expect(D.educationFor(row({ designation: 'Clinical Psychologist - M.Phil', description: 'A Ph.D. Scholar at SRM.' }))).toEqual({
      ug_college: 'B.Sc Psychology', pg_college: 'M.Sc Clinical Psychology', mphil_college: 'M.Phil Clinical Psychology', phd_college: null,
    });
    expect(D.educationFor(row({ designation: 'Consultant Psychiatrist', description: 'She holds an MBBS from Government Medical College, Kozhikode.' })))
      .toEqual({ ug_college: 'MBBS from Government Medical College', pg_college: 'MD Psychiatry', mphil_college: null, phd_college: null });
  });
});

const { ALL: ALL_IMAGES } = require('../scripts/demo-therapist-data/mediaImages');

describe('mediaFor', () => {
  test('two of each kind on the therapist\'s concerns, with local assets, parsed by the profile reader', () => {
    const media = parseMedia(D.mediaFor(row({}), ['anxiety-disorders', 'grief-and-loss'], VOCAB));
    expect(media.map((m) => m.type)).toEqual(['article', 'article', 'video', 'video', 'podcast', 'podcast']);
    media.forEach((m) => {
      expect(m.title).toMatch(/anxiety|grief/i);
      expect(m.url).toMatch(/^\/(blog|demo\/story-[12]\.mp4|audio\/voice-placeholder\.m4a)$/);
      expect(ALL_IMAGES).toContain(m.thumb);
      expect(m.meta).not.toMatch(/-\d/);
    });
  });
});

describe('patchFor (the seed)', () => {
  const vocab = { rows: VOCAB, conditions: CONDITIONS };
  const live = new Map();

  test('fills what is empty and sets the priority; a second pass changes nothing', () => {
    const r = row({ id: id(2), first_name: 'Irene', area_of_expertise: ['Anxiety'], registration_number: 'A00001', listing_priority: null });
    const plan = [{ target: 'Irene', place: 2, id: id(2) }];
    const patch = patchFor(r, { plan, vocab, live });
    expect(patch).not.toHaveProperty('registration_number'); // a stored value stays
    expect(patch).toMatchObject({ listing_priority: 2, therapy_kinds: ['individual'] });
    expect(patch.concerns[0]).toBe('anxiety-disorders');
    expect(patchFor({ ...r, ...patch }, { plan, vocab, live })).toEqual({});
  });

  test('a row no longer in the plan loses its priority', () => {
    const r = row({ listing_priority: 4 });
    expect(patchFor(r, { plan: [], vocab, live })).toMatchObject({ listing_priority: null });
  });
});

describe('pinned order and public fields', () => {
  test('the public list puts pinned therapists first, lowest first, then display_order', () => {
    const t = (n, over) => ({ id: id(n), created_at: '2026-12-01T00:00:00Z', display_order: n, listing_priority: null, ...over });
    const list = [t(1), t(2, { listing_priority: 2 }), t(3), t(4, { listing_priority: 1 })].sort(byDisplayOrder);
    expect(list.map((x) => x.id)).toEqual([id(4), id(2), id(1), id(3)]);
  });

  test('the listing order splits off the pinned therapists in priority order', () => {
    const { pinned, rest } = splitPinned([
      { id: 'a', first_name: 'A', listing_priority: null }, { id: 'b', first_name: 'B', listing_priority: 3 }, { id: 'c', first_name: 'C', listing_priority: 1 },
    ]);
    expect(pinned.map((x) => x.id)).toEqual(['c', 'b']);
    expect(rest.map((x) => x.id)).toEqual(['a']);
  });

  test('concerns keep only active Concerns in the stored order and count for expertise; kinds in a fixed order', () => {
    const rows = VOCAB.map((r, i) => ({ ...r, sortOrder: i }));
    const f = therapistDataFields({
      area_of_expertise: [], concerns: ['ocd', 'retired-concern', 'anxiety-disorders', 'ocd'], therapy_kinds: ['child', 'bogus', 'individual'],
      card_tags: ['Clinical Psychologist', 'Couples Therapist', 'Child Specialist', 'Fourth'], registration_number: ' A12345 ',
    }, rows);
    expect(f.concerns).toEqual(['ocd', 'anxiety-disorders']);
    expect(f.expertise).toEqual(['anxiety-disorders', 'ocd']);
    expect(f.therapy_kinds).toEqual(['individual', 'child']);
    expect(f.card_tags).toEqual(['Clinical Psychologist', 'Couples Therapist', 'Child Specialist']);
    expect(f.registration_number).toBe('A12345');
  });
});
