/**
 * A therapist's own public profile (2 January 2027): videos and articles go live at once, everything on the
 * card and the rest of the profile waits for HR or Admin, and what is staff's is refused.
 * The real server.js app on the in-memory fake Supabase. Mock data, no network.
 */
jest.mock('dotenv', () => ({ config: () => ({ parsed: {} }) }));
jest.setTimeout(30000);
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
jest.mock('../utils/securityNotifications', () => require('./support/fakeSupabase.cjs').stubModule());

const request = require('supertest');
const jwt = require('jsonwebtoken');
const fs = require('fs');
const path = require('path');
const fake = require('./support/fakeSupabase.cjs');
const { loadServer, listen, close } = require('./support/serverApp.cjs');
const { LIVE, REVIEWED } = require('../utils/profileChanges');

const app = loadServer(require, { SUPABASE_URL: 'http://127.0.0.1:54321' });
let srv;
beforeAll(async () => {
  ['log', 'warn', 'error'].forEach((m) => jest.spyOn(console, m).mockImplementation(() => {}));
  srv = await listen(app);
});
afterAll(() => { jest.restoreAllMocks(); return close(srv); });

const id = (n) => `00980000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const WHO = { admin: id(1), hr: id(2), operations: id(3), marketing: id(4), client: id(5), therapist: id(9), other: id(10) };
const isTherapist = (who) => ['therapist', 'other'].includes(who);
const token = (who) => jwt.sign({ userId: WHO[who], role: isTherapist(who) ? 'psychologist' : who }, process.env.JWT_SECRET, { expiresIn: '1h' });
const call = (method, url, who, body) => {
  const r = request(srv)[method](url).set('Authorization', `Bearer ${token(who)}`).set('Origin', 'http://localhost:3000');
  return body === undefined ? r : r.send(body);
};
const row = (who = 'therapist') => fake.table('psychologists').find((t) => t.id === WHO[who]);
const save = (body, who) => call('put', '/api/psychologists/profile', who || 'therapist', body);
const open = async (who = 'hr') => (await call('get', '/api/admin/profile-changes', who)).body.data.changes;
const decide = (body, who = 'hr') => call('post', '/api/admin/profile-changes/decide', who, body);

beforeEach(() => {
  const therapist = (who, first_name) => ({
    id: WHO[who], first_name, last_name: 'K', email: `${who}@therapists.koott.invalid`, phone: '+910000000000', is_active: true, shown_on_site: true,
    designation: 'Psychologist', description: 'About me.', card_intro: 'Hi', experience_years: 4, individual_session_price: 999, languages: ['English'],
    cover_image_url: '/old.webp', profile_picture_url: '/old.webp', profile_media: null, slug: null, password_hash: 'x',
  });
  fake.reset({
    psychologists: [therapist('therapist', 'Tara'), therapist('other', 'Omar')],
    users: ['admin', 'hr', 'operations', 'marketing', 'client'].map((role) => ({ id: WHO[role], role, name: role, email: `${role}@koott.invalid`, is_active: true })),
    tag_options: [],
    profile_changes: [],
  });
});

test('articles and videos are live at once', async () => {
  const res = await save({ profile_media: 'article | On sleep | 5 min | https://koott.in/post/sleep' });
  expect(res.status).toBe(200);
  expect(res.body.data.waiting).toBe(0);
  expect(row().profile_media).toContain('On sleep');
  expect(await open()).toEqual([]);
});

test('the photo and the card wait: nothing changes until HR approves, then both photo columns do', async () => {
  const res = await save({ cover_image_url: '/api/images/profile-pictures/new.webp', languages: ['English', 'Tamil'], experience_years: '5' });
  expect(res.body).toMatchObject({ success: true, data: { waiting: 3 } });
  expect(res.body.message).toMatch(/approval/);
  expect(row()).toMatchObject({ cover_image_url: '/old.webp', languages: ['English'], experience_years: 4 });
  const list = await open();
  expect(list).toHaveLength(3);
  expect(list[0]).toMatchObject({ status: 'open', outdated: false, therapist: { id: WHO.therapist, name: 'Tara K' } });
  expect((await decide({ ids: list.map((c) => c.id), approve: true })).status).toBe(200);
  expect(row()).toMatchObject({ cover_image_url: '/api/images/profile-pictures/new.webp', profile_picture_url: '/api/images/profile-pictures/new.webp', languages: ['English', 'Tamil'], experience_years: 5 });
  expect((await decide({ ids: [list[0].id], approve: false })).status).toBe(409); // decided already
});

test('refused with a reason: the therapist reads it, the profile stays', async () => {
  await save({ description: 'New text' });
  const [change] = await open('admin');
  expect((await decide({ ids: [change.id], approve: false, note: 'Too short' }, 'admin')).status).toBe(200);
  expect(row().description).toBe('About me.');
  const own = (await call('get', '/api/psychologists/profile/own', 'therapist')).body.data;
  expect(own.changes).toEqual([expect.objectContaining({ field: 'description', status: 'refused', note: 'Too short' })]);
  expect((await call('get', '/api/psychologists/profile/own', 'other')).body.data.changes).toEqual([]);
});

test('a newer one takes the place of the open one; the stored value takes it back', async () => {
  await save({ card_intro: 'One' });
  await save({ card_intro: 'Two' });
  expect((await open()).map((c) => c.new_value)).toEqual(['Two']);
  await save({ card_intro: 'Hi' });
  expect(await open()).toEqual([]);
});

test('staff changed the field meanwhile: shown as outdated, and not approved over it', async () => {
  await save({ card_intro: 'Mine' });
  row().card_intro = 'From HR';
  const [change] = await open();
  expect(change.outdated).toBe(true);
  const res = await decide({ ids: [change.id], approve: true });
  expect([res.status, res.body.code]).toEqual([409, 'PROFILE_CHANGED']);
  expect(row().card_intro).toBe('From HR');
});

test.each([['email', 'a@b.in'], ['phone', '+911111111111'], ['individual_session_price', 1], ['display_order', 1], ['shown_on_site', false], ['session_modes', ['offline']], ['seo_title', 'x'], ['profile_picture_url', '/x.webp']])(
  '%s is staff’s: refused, and nothing beside it is saved', async (field, value) => {
    const before = JSON.stringify(row());
    const res = await save({ profile_videos: 'A | | https://youtu.be/x', [field]: value });
    expect([res.status, res.body.field]).toEqual([400, field]);
    expect(JSON.stringify(row())).toBe(before);
    expect(fake.table('profile_changes')).toEqual([]);
  });

test.each([['cover_image_url', 'javascript:alert(1)'], ['profile_media', 'article | X | | javascript:alert(1)'], ['first_name', ' '], ['card_tags', ['a', 'b', 'c', 'd']], ['experience_years', 'many'], ['card_intro', 'x'.repeat(221)], ['description', 'Individual Session Price: ₹1']])(
  'a wrong %s is refused', async (field, value) => {
    const res = await save({ [field]: value });
    expect([400, 403]).toContain(res.status);
    expect(fake.table('profile_changes')).toEqual([]);
  });

test('who may: HR and Admin decide, nobody else; a therapist never', async () => {
  await save({ card_intro: 'New' });
  const ids = fake.table('profile_changes').map((c) => c.id);
  for (const who of ['operations', 'marketing', 'client', 'therapist']) {
    expect([who, (await call('get', '/api/admin/profile-changes', who)).status]).toEqual([who, 403]);
    expect([who, (await decide({ ids, approve: true }, who)).status]).toEqual([who, 403]);
  }
  expect((await save({ card_intro: 'x' }, 'hr')).status).toBe(403);
  expect(row().card_intro).toBe('Hi');
  expect((await call('get', '/api/admin/inbox', 'admin')).body.data.items).toEqual([expect.objectContaining({ type: 'profile', href: '/admin/profile-changes', title: 'Profile change to approve · Tara K' })]);
});

test('uploads: a picture and nothing else', async () => {
  const send = (type) => request(srv).post('/api/psychologists/profile/image').set('Authorization', `Bearer ${token('therapist')}`).attach('file', Buffer.from('x'), { filename: 'a.html', contentType: type });
  const res = await send('image/png');
  expect(res.body).toMatchObject({ success: true, bucket: 'profile-pictures' });
  expect(res.body.url).toMatch(/^\/api\/images\/profile-pictures\/[0-9a-f-]+\.png$/);
  expect((await send('text/html')).status).toBe(400);
});

test('the database lets through just the fields that are named here', () => {
  const sql = fs.readFileSync(path.join(__dirname, '../supabase/migrations/0098_profile_changes.sql'), 'utf8');
  const fields = [...sql.match(/check \(field in \(([\s\S]*?)\)\)/)[1].matchAll(/'(\w+)'/g)].map((m) => m[1]);
  expect(fields.sort()).toEqual([...REVIEWED].sort());
  LIVE.forEach((f) => expect(fields).not.toContain(f));
});
