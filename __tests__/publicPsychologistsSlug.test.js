/**
 * Public therapist list and lookup by URL slug (story 15.1 follow-up, migration 0041):
 *   GET /api/public/psychologists               listed therapists, now with slug / seo_title / seo_description
 *   GET /api/public/psychologists/by-slug/:slug one therapist, listed or not (bookable: false), 404 when unknown
 *   GET /api/public/psychologists/:id/details   the full profile
 * None returns contact, login or calendar fields (email, phone, user_id, Google tokens...).
 */
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
jest.mock('../utils/therapistStats', () => ({
  profileStats: jest.fn(async () => ({ sessions_done: 12, clients_helped: 5, reviews: [] })),
}));
const fs = require('fs');
const path = require('path');
const request = require('supertest');
const express = require('express');
const fake = require('./support/fakeSupabase.cjs');
const ctrl = require('../controllers/publicPsychologistsController');

const app = express();
app.get('/api/public/psychologists', ctrl.list);
app.get('/api/public/psychologists/by-slug/:slug', ctrl.bySlug);
app.get('/api/public/psychologists/:psychologistId/details', ctrl.details);

// Columns that must never leave the server on a public answer.
const PRIVATE = ['email', 'phone', 'password_hash', 'google_id', 'user_id', 'google_calendar_credentials',
  'private_note_password_hash', 'is_active', 'working_hours', 'therapist_group_id', 'employment_type',
  'phone_number', 'google_calendar_id', 'google_access_token', 'google_refresh_token'];
// None of the seeded private values may appear anywhere in a public answer, under any key.
const PRIVATE_VALUES = ['therapists.koott.invalid', '+910000000000', 'refresh_token', 'hash2', 'gid', 'uid-secret', 'ya29.'];

const row = (over) => ({
  id: over.id,
  first_name: 'First',
  last_name: 'Last',
  email: `${over.id}@therapists.koott.invalid`,
  phone: '+910000000000',
  password_hash: 'hash',
  google_id: 'gid',
  user_id: 'uid-secret',
  google_calendar_credentials: { refresh_token: 'x', access_token: 'ya29.x' },
  private_note_password_hash: 'hash2',
  working_hours: null,
  therapist_group_id: null,
  employment_type: 'full_time',
  designation: 'Consultant Psychologist',
  description: 'About me.',
  card_intro: 'Hello',
  experience_years: 3,
  area_of_expertise: ['Anxiety'],
  languages: ['Malayalam', 'English'],
  session_modes: ['online'],
  individual_session_price: 999,
  cover_image_url: '/therapists/x.webp',
  display_order: null,
  created_at: '2026-12-01T00:00:00Z',
  is_active: true,
  slug: null,
  seo_title: null,
  seo_description: null,
  ...over,
});

beforeEach(() => {
  fake.reset({
    psychologists: [
      row({ id: 'listed', first_name: 'Liana', last_name: 'Sameer', slug: 'fathima-liana', seo_title: 'Liana Sameer | Koott', seo_description: 'Book Liana.', display_order: 1 }),
      row({ id: 'noslug', first_name: 'Rahul', last_name: 'Nair', display_order: 2 }),
      row({ id: 'hidden', first_name: 'Neeraja S', last_name: 'Mahesh', is_active: false, slug: 'neeraja-s-mahesh', seo_title: 'Neeraja S | Koott', seo_description: 'Book Neeraja.', cover_image_url: 'https://static.wixstatic.com/media/a~mv2.webp' }),
      row({ id: 'assess', email: 'assessment.koott@gmail.com', slug: 'assessment' }),
    ],
  });
});

const noPrivate = (obj) => {
  PRIVATE.forEach((k) => expect(obj).not.toHaveProperty(k));
  const text = JSON.stringify(obj);
  PRIVATE_VALUES.forEach((v) => expect(text).not.toContain(v));
};

describe('GET /api/public/psychologists', () => {
  it('carries slug, seo_title and seo_description for each listed therapist, in the same envelope', async () => {
    const res = await request(app).get('/api/public/psychologists');
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(Object.keys(res.body.data).sort()).toEqual(['cache_version', 'psychologists']);
    const list = res.body.data.psychologists;
    expect(list.map((p) => p.id)).toEqual(['listed', 'noslug']); // not the hidden one, not the assessment account
    expect(list[0]).toMatchObject({ slug: 'fathima-liana', seo_title: 'Liana Sameer | Koott', seo_description: 'Book Liana.', name: 'Liana Sameer' });
    expect(list[1]).toMatchObject({ slug: null, seo_title: null, seo_description: null });
    list.forEach(noPrivate);
  });

  it('still lists when migration 0041 has not run yet (slug columns missing)', async () => {
    fake.failNext('psychologists', 'select', { code: '42703', message: 'column psychologists.slug does not exist' });
    const res = await request(app).get('/api/public/psychologists');
    expect(res.status).toBe(200);
    expect(res.body.data.psychologists).toHaveLength(2);
    const selects = fake.log.filter((l) => l.table === 'psychologists' && l.op === 'select');
    expect(selects).toHaveLength(2);
  });
});

describe('GET /api/public/psychologists/by-slug/:slug', () => {
  it('finds a listed therapist with the same card fields as the list, bookable', async () => {
    const [res, listRes] = await Promise.all([
      request(app).get('/api/public/psychologists/by-slug/fathima-liana'),
      request(app).get('/api/public/psychologists'),
    ]);
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    const p = res.body.data.psychologist;
    expect(p).toMatchObject({ id: 'listed', slug: 'fathima-liana', seo_title: 'Liana Sameer | Koott', bookable: true });
    const listed = listRes.body.data.psychologists.find((x) => x.id === 'listed');
    expect(Object.keys(p).sort()).toEqual([...Object.keys(listed), 'bookable'].sort());
    noPrivate(p);
  });

  it('finds a not-listed therapist (kept for an old URL) as not bookable', async () => {
    const res = await request(app).get('/api/public/psychologists/by-slug/neeraja-s-mahesh');
    expect(res.status).toBe(200);
    expect(res.body.data.psychologist).toMatchObject({
      id: 'hidden', name: 'Neeraja S Mahesh', slug: 'neeraja-s-mahesh', bookable: false,
      cover_image_url: 'https://static.wixstatic.com/media/a~mv2.webp',
    });
    noPrivate(res.body.data.psychologist);
  });

  it('matches regardless of case', async () => {
    const res = await request(app).get('/api/public/psychologists/by-slug/Fathima-Liana');
    expect(res.status).toBe(200);
    expect(res.body.data.psychologist.id).toBe('listed');
  });

  it.each(['no-such-person', 'bad_slug', '-x-', 'a--b'])('404 for unknown or malformed %s', async (slug) => {
    const res = await request(app).get(`/api/public/psychologists/by-slug/${slug}`);
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ success: false, error: 'Psychologist not found' });
  });

  it('never returns the free-assessment account', async () => {
    const res = await request(app).get('/api/public/psychologists/by-slug/assessment');
    expect(res.status).toBe(404);
  });

  it('404, not 500, before migration 0041', async () => {
    fake.failNext('psychologists', 'select', { code: '42703', message: 'column psychologists.slug does not exist' });
    const res = await request(app).get('/api/public/psychologists/by-slug/fathima-liana');
    expect(res.status).toBe(404);
  });
});

describe('GET /api/public/psychologists/:id/details', () => {
  it('returns the full profile with no email, phone, user_id, login or Google fields', async () => {
    const res = await request(app).get('/api/public/psychologists/listed/details');
    expect(res.status).toBe(200);
    const p = res.body.data.psychologist;
    expect(p).toMatchObject({ id: 'listed', name: 'Liana Sameer', slug: 'fathima-liana', experience_years: 3, sessions_done: 12 });
    expect(p).toHaveProperty('faq_question_1');
    expect(p).toHaveProperty('approaches');
    noPrivate(p);
  });

  it('the same for a not-listed therapist', async () => {
    const res = await request(app).get('/api/public/psychologists/hidden/details');
    expect(res.status).toBe(200);
    noPrivate(res.body.data.psychologist);
  });

  it('404 for an unknown id', async () => {
    const res = await request(app).get('/api/public/psychologists/nobody/details');
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ success: false, error: 'Psychologist not found' });
  });
});

describe('server.js wiring', () => {
  it('serves details from the controller (no inline handler left that could leak a row)', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
    expect(src).toMatch(/app\.get\('\/api\/public\/psychologists\/:psychologistId\/details', cachePublic\([^)]*\), publicPsychologists\.details\)/);
  });

  it('serves both paths from the controller, cached like the other public reads', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
    expect(src).toMatch(/app\.get\('\/api\/public\/psychologists', cachePublic\([^)]*\), publicPsychologists\.list\)/);
    expect(src).toMatch(/app\.get\('\/api\/public\/psychologists\/by-slug\/:slug', cachePublic\([^)]*\), publicPsychologists\.bySlug\)/);
  });
});
