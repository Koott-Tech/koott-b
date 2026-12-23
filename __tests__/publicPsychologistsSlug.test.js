/**
 * Public therapist list and lookup by URL slug (story 15.1 follow-up, migration 0041):
 *   GET /api/public/psychologists               therapists shown on koott.in (shown_on_site), with slug / seo_title / seo_description
 *   GET /api/public/psychologists/by-slug/:slug one of them; bookable: false when switched off; 404 for anyone else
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
  'private_note_password_hash', 'is_active', 'shown_on_site', 'working_hours', 'therapist_group_id', 'employment_type',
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
  shown_on_site: true,
  slug: null,
  seo_title: null,
  seo_description: null,
  ...over,
});

beforeEach(() => {
  fake.reset({
    psychologists: [
      row({ id: 'listed', first_name: 'Test', last_name: 'Listed', slug: 'test-listed', seo_title: 'Test Listed | Koott', seo_description: 'Book Test.', display_order: 1 }),
      row({ id: 'noslug', first_name: 'Rahul', last_name: 'Nair', display_order: 2 }),
      row({ id: 'off', first_name: 'Test S', last_name: 'Away', is_active: false, slug: 'test-s-away', seo_title: 'Test S | Koott', seo_description: 'Book Test.', cover_image_url: 'https://static.wixstatic.com/media/a~mv2.webp' }),
      row({ id: 'hidden', first_name: 'Not', last_name: 'Shown', shown_on_site: false, slug: 'not-shown' }), // may sign in and work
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
    expect(list.map((p) => p.id)).toEqual(['listed', 'noslug', 'off']); // the switched-off one has a page; not the hidden one, not the assessment account
    expect(list.map((p) => p.bookable)).toEqual([true, true, false]);
    expect(list[0]).toMatchObject({ slug: 'test-listed', seo_title: 'Test Listed | Koott', seo_description: 'Book Test.', name: 'Test Listed' });
    expect(list[1]).toMatchObject({ slug: null, seo_title: null, seo_description: null });
    list.forEach(noPrivate);
  });

  it('still lists when migration 0041 has not run yet (slug columns missing)', async () => {
    fake.failNext('psychologists', 'select', { code: '42703', message: 'column psychologists.slug does not exist' });
    const res = await request(app).get('/api/public/psychologists');
    expect(res.status).toBe(200);
    expect(res.body.data.psychologists).toHaveLength(3);
    const selects = fake.log.filter((l) => l.table === 'psychologists' && l.op === 'select');
    expect(selects).toHaveLength(2);
  });
});

describe('GET /api/public/psychologists/by-slug/:slug', () => {
  it('finds a listed therapist with the same card fields as the list, bookable', async () => {
    const [res, listRes] = await Promise.all([
      request(app).get('/api/public/psychologists/by-slug/test-listed'),
      request(app).get('/api/public/psychologists'),
    ]);
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    const p = res.body.data.psychologist;
    expect(p).toMatchObject({ id: 'listed', slug: 'test-listed', seo_title: 'Test Listed | Koott', bookable: true });
    const listed = listRes.body.data.psychologists.find((x) => x.id === 'listed');
    expect(Object.keys(p).sort()).toEqual(Object.keys(listed).sort());
    noPrivate(p);
  });

  it('finds a shown therapist who is switched off, as not bookable', async () => {
    const res = await request(app).get('/api/public/psychologists/by-slug/test-s-away');
    expect(res.status).toBe(200);
    expect(res.body.data.psychologist).toMatchObject({
      id: 'off', name: 'Test S Away', slug: 'test-s-away', bookable: false,
      cover_image_url: 'https://static.wixstatic.com/media/a~mv2.webp',
    });
    noPrivate(res.body.data.psychologist);
  });

  it('matches regardless of case', async () => {
    const res = await request(app).get('/api/public/psychologists/by-slug/Test-Listed');
    expect(res.status).toBe(200);
    expect(res.body.data.psychologist.id).toBe('listed');
  });

  it.each(['not-shown', 'no-such-person', 'bad_slug', '-x-', 'a--b'])('404 for unknown or malformed %s', async (slug) => {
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
    const res = await request(app).get('/api/public/psychologists/by-slug/test-listed');
    expect(res.status).toBe(404);
  });
});

describe('GET /api/public/psychologists/:id/details', () => {
  it('returns the full profile with no email, phone, user_id, login or Google fields', async () => {
    const res = await request(app).get('/api/public/psychologists/listed/details');
    expect(res.status).toBe(200);
    const p = res.body.data.psychologist;
    expect(p).toMatchObject({ id: 'listed', name: 'Test Listed', slug: 'test-listed', experience_years: 3, sessions_done: 12 });
    expect(p).toHaveProperty('faq_question_1');
    expect(p).toHaveProperty('approaches');
    noPrivate(p);
  });

  it('the same for a shown therapist who is switched off', async () => {
    const res = await request(app).get('/api/public/psychologists/off/details');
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
    expect(src).toMatch(/app\.get\('\/api\/public\/psychologists\/:psychologistId\/details', hiddenAsUnknown\('psychologistId'\), cachePublic\([^)]*\), publicPsychologists\.details\)/);
  });

  it('serves both paths from the controller, cached like the other public reads', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
    expect(src).toMatch(/app\.get\('\/api\/public\/psychologists', cachePublic\([^)]*\), publicPsychologists\.list\)/);
    expect(src).toMatch(/app\.get\('\/api\/public\/psychologists\/by-slug\/:slug', cachePublic\([^)]*\), publicPsychologists\.bySlug\)/);
  });
});

// Story 5.3, criterion 6: "unchanged" is said when it is so, through the server's own cache too.
describe('the tag of the therapist list', () => {
  const { cachePublic, clearPublicCacheOnWrite } = require('../utils/cache');
  const cached = express();
  cached.use(clearPublicCacheOnWrite);
  cached.get('/api/public/psychologists', cachePublic(60000), ctrl.list);
  cached.put('/api/admin/psychologists/:id', (req, res) => res.json({ success: true }));
  const save = () => request(cached).put('/api/admin/psychologists/listed').send({});
  const list = (tag) => { const r = request(cached).get('/api/public/psychologists'); return tag ? r.set('If-None-Match', tag) : r; };

  it.each([['the server reads it anew', save], ['the server has it in its cache', async () => {}]])('the same list: 304 without a body, when %s', async (_, before) => {
    await save();
    const first = await list();
    await before();
    const again = await list(first.headers.etag);
    expect([again.status, again.text]).toEqual([304, '']);
    expect(again.headers.etag).toBe(first.headers.etag);
  });

  it('the time of asking is not in it, and it does not move with the order of the tables', async () => {
    await save();
    const a = (await list()).headers.etag;
    await save();
    fake.table('psychologists').reverse();
    await new Promise((r) => { setTimeout(r, 5); });
    expect((await list()).headers.etag).toBe(a);
  });

  it.each([
    ['a card changes', () => { fake.table('psychologists')[0].card_intro = 'New words'; }],
    ['one is hidden', () => { fake.table('psychologists')[0].shown_on_site = false; }],
    ['one is added', () => { fake.table('psychologists').push(row({ id: 'added' })); }],
    ['one is switched off', () => { fake.table('psychologists')[0].is_active = false; }],
  ])('%s: the new list at once', async (_, change) => {
    await save();
    const first = await list();
    change();
    await save();
    const again = await list(first.headers.etag);
    expect(again.status).toBe(200);
    expect(again.headers.etag).not.toBe(first.headers.etag);
    expect(again.body.data.psychologists).not.toEqual(first.body.data.psychologists);
  });
});
