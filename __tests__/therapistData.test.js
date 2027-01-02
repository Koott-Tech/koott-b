/**
 * Story 3.13, requirements 2–4 and 8 (koott-b; R3; P5, P7, F1, F2; Q5 2026-12-13):
 *
 *   - GET /api/public/psychologists, /by-slug/:slug and /:id/details: every therapist carries
 *     voice_intro_url (string | null), therapy_methods (stored values, [] when none) and
 *     expertise (the active Expertise rows any of whose conditions the therapist carries, in
 *     sort_order; [] when none); /details also concern_lines [{ condition, line }] (only lines
 *     naming an active condition and with a short line). Every key they had stays. A database
 *     without 0048 still serves them, the new keys empty.
 *   - GET /api/tags: tags.expertise [{ value, label, sortOrder, isActive, conditions }], other
 *     kinds' rows unchanged. POST /api/admin/tags saves an Expertise row's conditions and
 *     refuses an unknown (or no) condition with 400, changing nothing.
 *   - PUT /api/admin/psychologists/:id saves voice_intro_url (https:// or the upload's own
 *     Supabase link; '' → null; anything else 400) and concern_lines.
 *   - POST /api/admin/upload/audio: admins and HR (the roles that save a therapist); the six
 *     audio types up to 10 MB into the public `therapist-voice` bucket under a generated name,
 *     answering { success, url, bucket, path }; any other type, a file that is not that audio,
 *     or a bigger file → 400 with nothing stored; clients, therapists and other staff 403,
 *     signed out 401.
 *   - None of these answers carries a private-note key.
 *
 * The real server.js app on the in-memory fake Supabase (support/fakeSupabase.cjs, storage
 * included). Mock data, no network.
 */
jest.mock('dotenv', () => ({ config: () => ({ parsed: {} }) }));
jest.setTimeout(30000);
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
jest.mock('../utils/securityNotifications', () => require('./support/fakeSupabase.cjs').stubModule());
jest.mock('../utils/therapistStats', () => ({ profileStats: jest.fn(async () => ({ sessions_done: 0, clients_helped: 0, reviews: [] })) }));

const request = require('supertest');
const jwt = require('jsonwebtoken');
const fake = require('./support/fakeSupabase.cjs');
const { loadServer, listen, close } = require('./support/serverApp.cjs');

const SUPABASE_URL = 'http://127.0.0.1:54321';
const app = loadServer(require, { SUPABASE_URL });
let srv;
beforeAll(async () => {
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
  srv = await listen(app);
});
afterAll(() => { jest.restoreAllMocks(); return close(srv); });

const { globalCache } = require('../utils/cache');

const id = (n) => `03130000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const P = {
  superadmin: id(1), admin: id(2), operations: id(3), hr: id(4), marketing: id(5), finance: id(6),
  staff: id(7), client: id(8), therapist: id(9),
};
const ROLE_OF = { therapist: 'psychologist' };
const T = { full: id(101), empty: id(102) };

// Columns that must never leave on a public answer, and private-note keys no answer may carry.
const PRIVATE = ['email', 'phone', 'password_hash', 'user_id', 'google_calendar_credentials', 'private_note_password_hash', 'concern_lines_raw'];
const NOTE_KEYS = /"(summary_notes|private_notes|session_notes)"/;

const therapistRow = (over) => ({
  first_name: 'Test', last_name: 'Therapist', email: `${over.id}@therapists.koott.invalid`, phone: '+910000000000',
  password_hash: 'hash', user_id: 'uid', private_note_password_hash: 'hash2', is_active: true, shown_on_site: true,
  designation: 'Counselling Psychologist', description: 'About me.', card_intro: 'Hi', experience_years: 4,
  individual_session_price: 999, cover_image_url: '/t.webp', display_order: null, created_at: '2026-12-01T00:00:00Z',
  languages: ['Malayalam'], session_modes: ['online'], specialist_category: null, slug: null, seo_title: null, seo_description: null,
  ...over,
});

const CONCERN_LINES = [
  'anxiety | Calmer days, one step at a time',
  'grief|   ',
  'unknown-condition | Not a condition',
  'Panic-Attacks | Ride the wave | then breathe',
  'depression | Inactive condition',
  '',
  'no separator here',
].join('\n');

const TAGS = [
  { kind: 'condition', value: 'anxiety', label: 'Anxiety', sort_order: 10, is_active: true, conditions: [] },
  { kind: 'condition', value: 'social-anxiety', label: 'Social Anxiety', sort_order: 20, is_active: true, conditions: [] },
  { kind: 'condition', value: 'panic-attacks', label: 'Panic Attacks', sort_order: 30, is_active: true, conditions: [] },
  { kind: 'condition', value: 'depression', label: 'Depression', sort_order: 40, is_active: false, conditions: [] },
  { kind: 'condition', value: 'grief', label: 'Grief & Loss', sort_order: 130, is_active: true, conditions: [] },
  { kind: 'method', value: 'cbt', label: 'CBT', sort_order: 10, is_active: true, conditions: [] },
  { kind: 'expertise', value: 'grief-and-loss', label: 'Grief & loss', sort_order: 70, is_active: true, conditions: ['grief'] },
  { kind: 'expertise', value: 'anxiety-disorders', label: 'Anxiety disorders', sort_order: 10, is_active: true, conditions: ['anxiety', 'social-anxiety', 'panic-attacks'] },
  { kind: 'expertise', value: 'depressive-disorders', label: 'Depressive disorders', sort_order: 20, is_active: true, conditions: ['depression'] },
  { kind: 'expertise', value: 'retired-anxiety', label: 'Old anxiety', sort_order: 5, is_active: false, conditions: ['anxiety'] },
  { kind: 'employment', value: 'full-time', label: 'Full time', sort_order: 10, is_active: true, conditions: [] },
];

function seed({ migrated = true } = {}) {
  const strip = (r) => {
    if (migrated) return r;
    const { voice_intro_url: _v, concern_lines: _c, conditions: _k, ...rest } = r;
    return rest;
  };
  fake.reset({
    users: [
      ...['superadmin', 'admin', 'operations', 'hr', 'marketing', 'finance', 'staff'].map((r) => ({ id: P[r], email: `${r}-3-13@e2e.test`, role: r, is_active: true, name: `Test ${r}` })),
      { id: P.client, email: 'client-3-13@e2e.test', role: 'client', is_active: true, name: 'Client' },
    ],
    clients: [{ id: id(50), user_id: P.client, first_name: 'Client', last_name: 'One' }],
    psychologists: [
      therapistRow({ id: P.therapist, first_name: 'Zed', display_order: 3, area_of_expertise: ['grief'] }), // signs in as a therapist
      therapistRow({
        id: T.full, first_name: 'Asha', slug: 'asha-test', display_order: 1, area_of_expertise: ['anxiety', 'grief', 'not-a-tag'],
        therapy_methods: ['cbt', 'emdr'], voice_intro_url: 'https://cdn.koott.invalid/voice/asha.mp3', concern_lines: CONCERN_LINES,
      }),
      therapistRow({
        id: T.empty, first_name: 'Binu', slug: 'binu-test', display_order: 2, area_of_expertise: [],
        therapy_methods: null, voice_intro_url: null, concern_lines: null,
      }),
    ].map(strip),
    tag_options: TAGS.map(strip),
    audit_logs: [],
  });
}

beforeEach(() => {
  globalCache.clear();
  require('../utils/therapistListing').invalidateListingCache();
  seed();
});

const tokens = {};
const tokenOf = (who) => {
  if (!tokens[who]) tokens[who] = jwt.sign({ userId: P[who], role: ROLE_OF[who] || who, iat_ms: Date.now(), jti: `${who}-3-13` }, process.env.JWT_SECRET, { algorithm: 'HS256', expiresIn: '1h' });
  return tokens[who];
};
let ip = 0;
function call(method, path, who) {
  let r = request(srv)[method](path).set('X-Forwarded-For', `198.51.100.${(ip += 1) % 250}`).set('Origin', 'http://localhost:3000');
  if (who) r = r.set('Authorization', `Bearer ${tokenOf(who)}`);
  return r;
}
const noPrivate = (obj) => {
  PRIVATE.forEach((k) => expect(obj).not.toHaveProperty(k));
  expect(JSON.stringify(obj)).not.toMatch(NOTE_KEYS);
};

// The card keys the list answered before this story (story 15.1 follow-up).
const CARD_KEYS = ['id', 'name', 'first_name', 'last_name', 'designation', 'experience_years', 'cover_image_url', 'price',
  'short_description', 'card_intro', 'description', 'personality_traits', 'area_of_expertise', 'specialist_category',
  'session_modes', 'languages', 'slug', 'seo_title', 'seo_description'];
const NEW_KEYS = ['voice_intro_url', 'therapy_methods', 'expertise', 'qualifications', // qualifications: 0054 (D0.1)
  'concerns', 'therapy_kinds', 'card_tags', 'registration_number']; // 0056 (D11.1)

// ── requirement 2–4: the public reads ─────────────────────────────────────────────────────
describe('GET /api/public/psychologists', () => {
  test('each therapist carries voice_intro_url, therapy_methods and expertise beside every key it had', async () => {
    const res = await call('get', '/api/public/psychologists');
    expect(res.status).toBe(200);
    const byId = (pid) => res.body.data.psychologists.find((p) => p.id === pid);
    const [full, empty] = [byId(T.full), byId(T.empty)];
    expect(Object.keys(full).sort()).toEqual([...CARD_KEYS, ...NEW_KEYS, 'bookable'].sort());
    expect(full).toMatchObject({
      id: T.full, name: 'Asha Therapist', area_of_expertise: ['anxiety', 'grief', 'not-a-tag'],
      voice_intro_url: 'https://cdn.koott.invalid/voice/asha.mp3',
      therapy_methods: ['cbt', 'emdr'],
      expertise: ['anxiety-disorders', 'grief-and-loss'], // sort_order; the inactive row left out
    });
    expect(empty).toMatchObject({ id: T.empty, voice_intro_url: null, therapy_methods: [], expertise: [] });
    [full, empty].forEach(noPrivate);
  });

  test('a database without migration 0048 still lists, the new keys empty', async () => {
    seed({ migrated: false });
    fake.failNext('psychologists', 'select', { code: '42703', message: 'column psychologists.voice_intro_url does not exist' });
    fake.failNext('tag_options', 'select', { code: '42703', message: 'column tag_options.conditions does not exist' });
    const res = await call('get', '/api/public/psychologists');
    expect(res.status).toBe(200);
    const list = res.body.data.psychologists;
    expect(list.map((p) => p.id)).toEqual([T.full, T.empty, P.therapist]);
    expect(list[0]).toMatchObject({ id: T.full, voice_intro_url: null, therapy_methods: ['cbt', 'emdr'], expertise: [] });
    expect(list[1]).toMatchObject({ voice_intro_url: null, therapy_methods: [], expertise: [] });
    expect(fake.log.filter((l) => l.table === 'psychologists' && l.op === 'select')).toHaveLength(2);
  });

  test('a failed vocabulary read leaves expertise empty, not the page down', async () => {
    fake.failNext('tag_options', 'select', { code: 'XX000', message: 'boom' });
    const res = await call('get', '/api/public/psychologists');
    expect(res.status).toBe(200);
    expect(res.body.data.psychologists[0].expertise).toEqual([]);
  });

  test('by-slug carries the same card fields as the list (and bookable)', async () => {
    const [one, all] = await Promise.all([call('get', '/api/public/psychologists/by-slug/asha-test'), call('get', '/api/public/psychologists')]);
    expect(one.status).toBe(200);
    const listed = all.body.data.psychologists.find((p) => p.id === T.full);
    expect(one.body.data.psychologist).toEqual({ ...listed, bookable: true });
  });
});

describe('GET /api/public/psychologists/:id/details', () => {
  test('carries the new keys and concern_lines parsed, only lines naming an active condition with a short line', async () => {
    const res = await call('get', `/api/public/psychologists/${T.full}/details`);
    expect(res.status).toBe(200);
    const p = res.body.data.psychologist;
    expect(p).toMatchObject({
      voice_intro_url: 'https://cdn.koott.invalid/voice/asha.mp3',
      therapy_methods: ['cbt', 'emdr'],
      expertise: ['anxiety-disorders', 'grief-and-loss'],
      concern_lines: [
        { condition: 'anxiety', line: 'Calmer days, one step at a time' },
        { condition: 'panic-attacks', line: 'Ride the wave | then breathe' },
      ],
    });
    // The keys it had are all still there (approaches, FAQs, education …).
    ['approaches', 'profile_videos', 'profile_media', 'faq_question_1', 'ug_college', 'registration_number', 'intro_video_url', 'area_of_expertise', 'sessions_done']
      .forEach((k) => expect(p).toHaveProperty(k));
    noPrivate(p);
  });

  test('a therapist with none: null and empty lists', async () => {
    const res = await call('get', `/api/public/psychologists/${T.empty}/details`);
    expect(res.body.data.psychologist).toMatchObject({ voice_intro_url: null, therapy_methods: [], expertise: [], concern_lines: [] });
  });

  test('a database without migration 0048 still serves the profile, the new keys empty', async () => {
    seed({ migrated: false });
    fake.failNext('tag_options', 'select', { code: '42703', message: 'column tag_options.conditions does not exist' });
    const res = await call('get', `/api/public/psychologists/${T.full}/details`);
    expect(res.status).toBe(200);
    expect(res.body.data.psychologist).toMatchObject({ voice_intro_url: null, therapy_methods: ['cbt', 'emdr'], expertise: [], concern_lines: [] });
  });
});

describe('GET /api/public/psychologists/order', () => {
  test('items carry availability beside id, nextAvailableAt and slotsOnDay (no slots: all false)', async () => {
    const res = await call('get', '/api/public/psychologists/order?list=default');
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('public, max-age=60');
    res.body.data.order.forEach((o) => expect(o).toEqual({
      id: expect.any(String), nextAvailableAt: null, slotsOnDay: null, availability: { today: false, tomorrow: false, thisWeek: false },
    }));
  });
});

// ── requirement 3: the vocabulary ─────────────────────────────────────────────────────────
describe('GET /api/tags and /api/admin/tags', () => {
  test('tags.expertise lists the active rows with their conditions; other kinds unchanged', async () => {
    const res = await call('get', '/api/tags');
    expect(res.status).toBe(200);
    const { tags } = res.body.data;
    expect(tags.expertise).toEqual([
      { value: 'anxiety-disorders', label: 'Anxiety disorders', sortOrder: 10, isActive: true, conditions: ['anxiety', 'social-anxiety', 'panic-attacks'], keywords: [] },
      { value: 'depressive-disorders', label: 'Depressive disorders', sortOrder: 20, isActive: true, conditions: ['depression'], keywords: [] },
      { value: 'grief-and-loss', label: 'Grief & loss', sortOrder: 70, isActive: true, conditions: ['grief'], keywords: [] },
    ]);
    expect(tags.condition[0]).toEqual({ value: 'anxiety', label: 'Anxiety', sortOrder: 10, isActive: true });
    expect(tags.method).toEqual([{ value: 'cbt', label: 'CBT', sortOrder: 10, isActive: true }]);
    expect(tags).not.toHaveProperty('employment');
  });

  test('before 0048 the read still answers (no conditions column)', async () => {
    seed({ migrated: false });
    fake.failNext('tag_options', 'select', { code: '42703', message: 'column tag_options.conditions does not exist' });
    const res = await call('get', '/api/tags');
    expect(res.status).toBe(200);
    expect(res.body.data.tags.condition.map((c) => c.value)).toContain('anxiety');
  });

  test('the staff read includes inactive Expertise rows', async () => {
    const res = await call('get', '/api/admin/tags', 'admin');
    expect(res.status).toBe(200);
    expect(res.body.data.tags.expertise.map((e) => e.value)).toContain('retired-anxiety');
  });
});

describe('POST /api/admin/tags — an Expertise row\'s conditions', () => {
  const expertiseRow = (value) => fake.rows('tag_options').find((r) => r.kind === 'expertise' && r.value === value);

  test('saves conditions (slugged, de-duplicated) for an expertise row', async () => {
    const res = await call('post', '/api/admin/tags', 'admin').send({ kind: 'expertise', value: 'grief-and-loss', label: 'Grief & loss', sortOrder: 70, conditions: ['grief', 'Anxiety', 'grief'] });
    expect(res.status).toBe(200);
    expect(expertiseRow('grief-and-loss').conditions).toEqual(['grief', 'anxiety']);
  });

  test('HR may save (the Tags rule); a new row with conditions or without', async () => {
    const ok = await call('post', '/api/admin/tags', 'hr').send({ kind: 'expertise', value: 'Panic help', label: 'Panic help', conditions: ['panic-attacks'] });
    expect(ok.status).toBe(200);
    expect(expertiseRow('panic-help')).toMatchObject({ label: 'Panic help', conditions: ['panic-attacks'] });
    const none = await call('post', '/api/admin/tags', 'hr').send({ kind: 'expertise', value: 'exam-fear', label: 'Exam fear' });
    expect(none.status).toBe(200); // found by the therapists who tick it
    expect(expertiseRow('exam-fear')).toMatchObject({ label: 'Exam fear', is_active: true });
  });

  test('an edit without conditions keeps the stored ones', async () => {
    const res = await call('post', '/api/admin/tags', 'admin').send({ kind: 'expertise', value: 'anxiety-disorders', label: 'Anxiety', sortOrder: 15 });
    expect(res.status).toBe(200);
    expect(expertiseRow('anxiety-disorders')).toMatchObject({ label: 'Anxiety', sort_order: 15, conditions: ['anxiety', 'social-anxiety', 'panic-attacks'] });
  });

  test.each([
    ['an unknown condition', ['grief', 'not-a-condition']],
    ['an Expertise value as a condition', ['anxiety-disorders']],
    ['an empty list', []],
    ['not a list', 'grief'],
  ])('refuses %s with 400 and changes nothing', async (_label, conditions) => {
    const before = fake.rows('tag_options');
    const res = await call('post', '/api/admin/tags', 'admin').send({ kind: 'expertise', value: 'grief-and-loss', label: 'Changed', conditions });
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ success: false, code: 'INVALID_CONDITIONS', field: 'conditions' });
    expect(fake.rows('tag_options')).toEqual(before);
  });

  test('sub-concerns: trimmed, once each, public, kept by an edit without them, and cleared', async () => {
    const send = (body) => call('post', '/api/admin/tags', 'hr').send({ kind: 'expertise', value: 'anxiety-disorders', label: 'Anxiety disorders', sortOrder: 10, ...body });
    expect((await send({ keywords: [' Social  anxiety ', 'Family anxiety', 'social ANXIETY', ''] })).status).toBe(200);
    const shown = async () => (await call('get', '/api/tags')).body.data.tags.expertise.find((e) => e.value === 'anxiety-disorders');
    expect(await shown()).toMatchObject({ keywords: ['Social anxiety', 'Family anxiety'], conditions: ['anxiety', 'social-anxiety', 'panic-attacks'] });
    await send({});
    expect((await shown()).keywords).toEqual(['Social anxiety', 'Family anxiety']);
    await send({ keywords: [] });
    expect((await shown()).keywords).toEqual([]);
  });

  test.each([['not a list', 'social'], ['not words', [1]], ['too long', ['x'.repeat(61)]], ['too many', Array.from({ length: 101 }, (_, i) => `w${i}`)]])('sub-concerns %s: 400', async (_l, keywords) => {
    const res = await call('post', '/api/admin/tags', 'hr').send({ kind: 'expertise', value: 'grief-and-loss', label: 'Changed', keywords });
    expect([res.status, res.body.code, res.body.field]).toEqual([400, 'INVALID_KEYWORDS', 'keywords']);
    expect(expertiseRow('grief-and-loss').label).toBe('Grief & loss');
  });

  test('another kind\'s save writes no conditions', async () => {
    const res = await call('post', '/api/admin/tags', 'admin').send({ kind: 'condition', value: 'new-thing', label: 'New thing', conditions: ['anxiety'] });
    expect(res.status).toBe(200);
    const row = fake.rows('tag_options').find((r) => r.kind === 'condition' && r.value === 'new-thing');
    expect(row).not.toHaveProperty('conditions');
  });

  test.each([['marketing'], ['operations'], ['client'], ['therapist']])('%s may not save tags', async (who) => {
    const res = await call('post', '/api/admin/tags', who).send({ kind: 'expertise', value: 'x', label: 'X', conditions: ['anxiety'] });
    expect(res.status).toBe(403);
  });
});

// ── requirement 2: the therapist save ─────────────────────────────────────────────────────
describe('PUT /api/admin/psychologists/:id — voice_intro_url and concern_lines', () => {
  const stored = (pid = T.empty) => fake.rows('psychologists').find((p) => p.id === pid);

  test('saves an https:// voice intro and the concern lines (admin and HR)', async () => {
    const a = await call('put', `/api/admin/psychologists/${T.empty}`, 'admin')
      .send({ voice_intro_url: ' https://cdn.koott.invalid/v/binu.m4a ', concern_lines: 'anxiety | One line\r\ngrief | Two\n' });
    expect(a.status).toBe(200);
    expect(stored()).toMatchObject({ voice_intro_url: 'https://cdn.koott.invalid/v/binu.m4a', concern_lines: 'anxiety | One line\ngrief | Two' });
    const h = await call('put', `/api/admin/psychologists/${T.empty}`, 'hr').send({ voice_intro_url: '', concern_lines: '  ' });
    expect(h.status).toBe(200);
    expect(stored()).toMatchObject({ voice_intro_url: null, concern_lines: null });
    expect(JSON.stringify(h.body)).not.toMatch(NOTE_KEYS);
  });

  test('accepts the upload\'s own address, and stores a Supabase address of an intro as that', async () => {
    const url = '/api/images/therapist-voice/0e1.mp3';
    for (const sent of [url, `${SUPABASE_URL}/storage/v1/object/public/therapist-voice/0e1.mp3`, 'https://any-old-project.supabase.co/storage/v1/object/public/therapist-voice/0e1.mp3']) {
      const res = await call('put', `/api/admin/psychologists/${T.empty}`, 'admin').send({ voice_intro_url: sent });
      expect(res.status).toBe(200);
      expect(stored().voice_intro_url).toBe(url);
    }
  });

  test.each([
    ['an http link elsewhere', { voice_intro_url: 'http://cdn.koott.invalid/v.mp3' }, 'voice_intro_url'],
    ['a script link', { voice_intro_url: 'javascript:alert(1)' }, 'voice_intro_url'],
    ['a relative path of another kind', { voice_intro_url: '/api/images/profile-pictures/x.mp3' }, 'voice_intro_url'],
    ['a number', { voice_intro_url: 5 }, 'voice_intro_url'],
    ['concern lines that are not text', { concern_lines: ['anxiety | x'] }, 'concern_lines'],
  ])('refuses %s with 400 and changes nothing', async (_label, body, field) => {
    const before = stored(T.full);
    const res = await call('put', `/api/admin/psychologists/${T.full}`, 'admin').send(body);
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ success: false, code: 'INVALID_THERAPIST_FIELD', field });
    expect(stored(T.full)).toEqual(before);
  });

  test('a database without 0048: an empty voice intro is left out, not written', async () => {
    seed({ migrated: false });
    const res = await call('put', `/api/admin/psychologists/${T.empty}`, 'admin').send({ voice_intro_url: '', concern_lines: '', card_intro: 'New intro' });
    expect(res.status).toBe(200);
    const row = stored();
    expect(row).not.toHaveProperty('voice_intro_url');
    expect(row).not.toHaveProperty('concern_lines');
    expect(row.card_intro).toBe('New intro');
  });
});

describe('PUT /api/admin/psychologists/:id — the photo, the media and the rest of the profile', () => {
  const stored = (pid = T.empty) => fake.rows('psychologists').find((p) => p.id === pid);
  const save = (body, who = 'hr', pid = T.empty) => call('put', `/api/admin/psychologists/${pid}`, who).send(body);

  test.each(['hr', 'admin'])('%s changes all of it; the photo is stored for the dashboards too', async (who) => {
    const body = {
      cover_image_url: '/api/images/profile-pictures/new.jpg',
      intro_video_url: 'https://youtu.be/abc', intro_video_thumb: '/api/images/profile-pictures/still.jpg',
      profile_videos: 'Hello | /api/images/profile-pictures/a.jpg | https://youtu.be/x',
      profile_media: 'article | Sleep | 5 min read | https://koott.in/post/sleep | ',
      approaches: 'CBT | Thoughts and habits', registration_number: 'A123',
      languages: ['Malayalam', 'Tamil'], therapy_methods: ['cbt'], concerns: ['grief-and-loss', 'anxiety-disorders'],
      therapy_kinds: ['couple'], card_tags: ['Couples Therapist'], session_modes: ['offline', 'audio', 'online'],
      pg_college: 'MSc Psychology – Calicut University', faq_question_1: 'How long?', faq_answer_1: '50 minutes.',
    };
    expect((await save(body, who)).status).toBe(200);
    expect(stored()).toMatchObject({
      ...body, profile_media: 'article | Sleep | 5 min read | https://koott.in/post/sleep |',
      session_modes: ['online', 'audio', 'offline'], profile_picture_url: body.cover_image_url,
    });
  });

  test('a file store\'s address becomes the one on the site; an emptied photo is removed in both places', async () => {
    await save({ cover_image_url: 'https://any-old-project.supabase.co/storage/v1/object/public/profile-pictures/p.jpg' });
    expect(stored()).toMatchObject({ cover_image_url: '/api/images/profile-pictures/p.jpg', profile_picture_url: '/api/images/profile-pictures/p.jpg' });
    await save({ cover_image_url: '' });
    expect(stored()).toMatchObject({ cover_image_url: null, profile_picture_url: null });
  });

  test.each([
    ['a script as the photo', { cover_image_url: 'javascript:alert(1)' }, 'cover_image_url'],
    ['another site without https', { intro_video_url: 'http://x.invalid/v' }, 'intro_video_url'],
    ['a path that leaves the site', { intro_video_thumb: '//evil.invalid/x.jpg' }, 'intro_video_thumb'],
    ['a script in a list of videos', { profile_videos: 'Hi | | javascript:alert(1)' }, 'profile_videos'],
    ['a script in the media', { profile_media: 'article | Hi | | javascript:alert(1)' }, 'profile_media'],
    ['four card tags', { card_tags: ['a', 'b', 'c', 'd'] }, 'card_tags'],
    ['an unknown kind of therapy', { therapy_kinds: ['group'] }, 'therapy_kinds'],
    ['languages that are no list', { languages: 'Malayalam' }, 'languages'],
  ])('refuses %s with 400 and changes nothing', async (_label, body, field) => {
    const before = stored(T.full);
    const res = await save({ card_intro: 'changed', ...body }, 'hr', T.full);
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ code: 'INVALID_THERAPIST_FIELD', field });
    expect(stored(T.full)).toEqual(before);
  });

  test.each(['operations', 'marketing', 'finance', 'staff', 'therapist', 'client'])('%s may not save a profile', async (who) => {
    const res = await save({ cover_image_url: '/api/images/profile-pictures/new.jpg' }, who);
    expect(res.status).toBe(403);
  });

  test('HR can\'t change the price: the stored one stays', async () => {
    const before = stored(T.full).individual_session_price;
    await save({ price: 1, registration_number: 'A9' }, 'hr', T.full);
    expect(stored(T.full).individual_session_price).toBe(before);
  });
});

// ── requirement 2: the audio upload ───────────────────────────────────────────────────────
const AUDIO = {
  'audio/mpeg': [Buffer.concat([Buffer.from('ID3'), Buffer.alloc(64, 1)]), '.mp3'],
  'audio/mp4': [Buffer.concat([Buffer.from([0, 0, 0, 0x20]), Buffer.from('ftypM4A '), Buffer.alloc(64, 1)]), '.m4a'],
  'audio/x-m4a': [Buffer.concat([Buffer.from([0, 0, 0, 0x20]), Buffer.from('ftypM4A '), Buffer.alloc(64, 1)]), '.m4a'],
  'audio/aac': [Buffer.concat([Buffer.from([0xff, 0xf1, 0x50, 0x80]), Buffer.alloc(64, 1)]), '.aac'],
  'audio/ogg': [Buffer.concat([Buffer.from('OggS'), Buffer.alloc(64, 1)]), '.ogg'],
  'audio/webm': [Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(64, 1)]), '.webm'],
};
const upload = (who, buf, contentType, filename = 'my voice.mp3') => call('post', '/api/admin/upload/audio', who)
  .attach('file', buf, { filename, contentType });
const voiceBucket = () => fake.bucket('therapist-voice');
const storedCount = () => (voiceBucket() ? voiceBucket().objects.size : 0);

describe('POST /api/admin/upload/audio', () => {
  test.each(Object.entries(AUDIO))('takes %s into the public therapist-voice bucket under a generated name', async (type, [buf, ext]) => {
    const res = await upload('hr', buf, type, '../../evil name.exe');
    expect(res.status).toBe(200);
    expect(Object.keys(res.body).sort()).toEqual(['bucket', 'path', 'success', 'url']);
    expect(res.body.success).toBe(true);
    expect(res.body.bucket).toBe('therapist-voice');
    expect(res.body.path).toMatch(new RegExp(`^[0-9a-f-]{36}\\${ext}$`));
    expect(res.body.url).toBe(`/api/images/therapist-voice/${res.body.path}`);
    const b = voiceBucket();
    expect(b.public).toBe(true); // created public on first use
    expect(b.allowed_mime_types).toEqual(Object.keys(AUDIO));
    expect(b.file_size_limit).toBe(10 * 1024 * 1024);
    expect(b.objects.get(res.body.path)).toMatchObject({ contentType: type });
    expect(fake.bucket('session-attachments')).toBeUndefined();
  });

  test('a voice intro stored with an old Supabase address is given out as the one on the site', async () => {
    fake.table('psychologists').find((p) => p.id === T.empty).voice_intro_url = 'https://any-old-project.supabase.co/storage/v1/object/public/therapist-voice/live/a.mp3';
    globalCache.clear();
    const list = await call('get', '/api/public/psychologists');
    expect(list.body.data.psychologists.find((p) => p.id === T.empty).voice_intro_url).toBe('/api/images/therapist-voice/live/a.mp3');
  });

  test('the answer\'s url saves as the therapist\'s voice_intro_url and the public list serves it', async () => {
    const up = await upload('admin', AUDIO['audio/mpeg'][0], 'audio/mpeg');
    const save = await call('put', `/api/admin/psychologists/${T.empty}`, 'admin').send({ voice_intro_url: up.body.url });
    expect(save.status).toBe(200);
    globalCache.clear();
    const list = await call('get', '/api/public/psychologists');
    expect(list.body.data.psychologists.find((p) => p.id === T.empty).voice_intro_url).toBe(up.body.url);
  });

  test.each([
    ['an image', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]), 'image/png'],
    ['a video', Buffer.concat([Buffer.from([0, 0, 0, 0x20]), Buffer.from('ftypisom'), Buffer.alloc(16)]), 'video/mp4'],
    ['a wav (not on the list)', Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WAVE')]), 'audio/wav'],
    ['a page labelled audio/mpeg', Buffer.from('<html><script>alert(1)</script></html>'), 'audio/mpeg'],
    ['an ogg file labelled webm', Buffer.concat([Buffer.from('OggS'), Buffer.alloc(16)]), 'audio/webm'],
  ])('refuses %s with 400 and stores nothing', async (_label, buf, type) => {
    const res = await upload('admin', buf, type);
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ success: false, code: 'UNSUPPORTED_FILE_TYPE' });
    expect(storedCount()).toBe(0);
  });

  test('takes a file of exactly 10 MB; refuses one byte more with 400, storing nothing', async () => {
    const ten = Buffer.concat([Buffer.from('ID3'), Buffer.alloc(10 * 1024 * 1024 - 3, 1)]);
    const ok = await upload('admin', ten, 'audio/mpeg');
    expect(ok.status).toBe(200);
    const over = Buffer.concat([ten, Buffer.from([1])]);
    const res = await upload('admin', over, 'audio/mpeg');
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ success: false, code: 'FILE_TOO_LARGE' });
    expect(storedCount()).toBe(1);
  });

  test('no file: 400', async () => {
    const res = await call('post', '/api/admin/upload/audio', 'admin').field('x', '1');
    expect(res.status).toBe(400);
    expect(storedCount()).toBe(0);
  });

  test.each([['client'], ['therapist'], ['marketing'], ['operations'], ['finance'], ['staff']])('%s gets 403, nothing stored', async (who) => {
    const res = await upload(who, AUDIO['audio/mpeg'][0], 'audio/mpeg');
    expect(res.status).toBe(403);
    expect(storedCount()).toBe(0);
  });

  test('signed out: 401, nothing stored', async () => {
    const res = await upload(null, AUDIO['audio/mpeg'][0], 'audio/mpeg');
    expect(res.status).toBe(401);
    expect(storedCount()).toBe(0);
  });

  test('superadmin may upload', async () => {
    const res = await upload('superadmin', AUDIO['audio/ogg'][0], 'audio/ogg');
    expect(res.status).toBe(200);
  });
});

describe('request size', () => {
  test('the 5 MB body limit stays for every other route; the audio route takes up to its 10 MB file, four others files of 15 MB', () => {
    const { SIGNED_IN_LIMIT, SIGNED_IN_ROUTES } = require('../middleware/bodyLimits');
    expect(SIGNED_IN_LIMIT).toBe(5 * 1024 * 1024);
    expect(SIGNED_IN_ROUTES.map((r) => r.path)).toEqual(['/api/admin/upload/audio', '/api/admin/upload/image', '/api/psychologists/upload/file', '/api/tasks/:id/attachments', '/api/documents']);
  });

  test('another upload route still refuses a body over 5 MB (413)', async () => {
    const res = await call('post', '/api/admin/upload/document', 'admin')
      .attach('file', Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.alloc(6 * 1024 * 1024)]), { filename: 'a.png', contentType: 'image/png' });
    expect(res.status).toBe(413);
  });
});
