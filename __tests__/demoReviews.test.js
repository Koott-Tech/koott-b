/**
 * D11.9: the demo reviews on the profile. scripts/demo-therapist-data/demoReviews.js writes them
 * (2–3 per therapist, seeded by id), utils/demoReviews.js serves them after the real ones without
 * touching the rating, and scripts/seedDemoProfileExtras.js fills them only where empty.
 * Pure functions; no database.
 */
jest.mock('dotenv', () => ({ config: () => ({ parsed: {} }) }));
jest.mock('../config/supabase', () => ({ supabaseAdmin: {} }));

const { reviewsFor, CONCERN } = require('../scripts/demo-therapist-data/demoReviews');
const { demoReviewsOf, withDemoReviews } = require('../utils/demoReviews');
const { patchFor } = require('../scripts/seedDemoProfileExtras');

const row = {
  id: '11111111-1111-1111-1111-111111111111', slug: 'anu-k', first_name: 'Anu', last_name: 'K',
  designation: 'Clinical Psychologist', concerns: ['anxiety-disorders', 'relationship-skills', 'grief-and-loss', 'ocd'],
  therapy_kinds: ['individual', 'couple'], session_modes: ['online'],
};
const psychiatrist = { ...row, id: '22222222-2222-2222-2222-222222222222', designation: 'Consultant Psychiatrist', concerns: ['depressive-disorders', 'sleep-disorders'] };
const OUTCOME = /\b(cured?|fixed|healed|recovered|better now|no longer|guarantee)/i;

describe('reviewsFor', () => {
  test('2 or 3 short reviews, the same on every run', () => {
    const a = reviewsFor(row);
    expect(a.length).toBeGreaterThanOrEqual(2);
    expect(a.length).toBeLessThanOrEqual(3);
    expect(reviewsFor(row)).toEqual(a);
  });

  test('first name and initial, a concern they list, a session count, no outcome claims', () => {
    for (const r of [...reviewsFor(row), ...reviewsFor(psychiatrist)]) {
      expect(r.by).toMatch(/^[A-Z][a-z]+ [A-Z]\.$/);
      expect(r.sessions).toBeGreaterThanOrEqual(3);
      expect(r.words.length).toBeLessThan(130);
      expect(r.words).not.toMatch(OUTCOME);
      expect(r.at).toMatch(/^2026-\d{2}-\d{2}$/);
      expect(r.rating).toBe(5);
      expect(r.tags.length).toBeGreaterThanOrEqual(1);
    }
    const own = row.concerns.map((c) => CONCERN[c]);
    reviewsFor(row).forEach((r) => expect(own).toContain(r.concern));
  });

  test('no quote or name twice for one therapist; psychiatrists get a psychiatry review', () => {
    const a = reviewsFor(row);
    expect(new Set(a.map((r) => r.words)).size).toBe(a.length);
    expect(new Set(a.map((r) => r.by.split(' ')[0])).size).toBe(a.length);
    expect(reviewsFor(psychiatrist)[0].words).toMatch(/doctor|medicine|explained|follow-ups/i);
  });

  test('nothing without an id', () => {
    expect(reviewsFor({})).toEqual([]);
  });
});

describe('demoReviewsOf / withDemoReviews', () => {
  test('stored value → reviews marked demo, words required, at most 3', () => {
    const out = demoReviewsOf(JSON.stringify([
      { id: 'demo-1', words: ' Felt heard. ', tags: 'Felt heard, Patient', by: 'Anu K.', concern: 'Anxiety', sessions: 4, rating: 9 },
      { words: '' }, { words: 'b' }, { words: 'c' }, { words: 'd' },
    ]));
    expect(out).toHaveLength(3);
    expect(out[0]).toEqual({ id: 'demo-1', rating: 5, words: 'Felt heard.', tags: ['Felt heard', 'Patient'], at: null, by: 'Anu K.', concern: 'Anxiety', sessions: 4, demo: true });
    expect(out[1]).toMatchObject({ id: 'demo-2', by: 'A client', sessions: null, concern: null });
    expect(demoReviewsOf(null)).toEqual([]);
    expect(demoReviewsOf('not json')).toEqual([]);
    expect(demoReviewsOf({ words: 'x' })).toEqual([]);
  });

  test('real reviews first, demo after; the rating is left alone', () => {
    const stats = { rating_average: 4.5, rating_count: 2, reviews: [{ id: 's1', words: 'real' }] };
    const out = withDemoReviews(stats, reviewsFor(row));
    expect(out.rating_average).toBe(4.5);
    expect(out.rating_count).toBe(2);
    expect(out.reviews[0].id).toBe('s1');
    expect(out.reviews.slice(1).every((r) => r.demo)).toBe(true);
    expect(withDemoReviews({ rating_average: null, rating_count: 0, reviews: [] }, null).reviews).toEqual([]);
  });
});

describe('seed: demo_reviews only where empty', () => {
  test('empty → filled; filled → kept; --force rewrites', () => {
    expect(patchFor({ ...row, demo_reviews: null }).demo_reviews).toEqual(reviewsFor(row));
    expect(patchFor({ ...row, demo_reviews: [] }).demo_reviews).toEqual(reviewsFor(row));
    const own = [{ words: 'staff wrote this' }];
    expect(patchFor({ ...row, demo_reviews: own }).demo_reviews).toBeUndefined();
    expect(patchFor({ ...row, demo_reviews: own }, { force: true }).demo_reviews).toEqual(reviewsFor(row));
  });
});
