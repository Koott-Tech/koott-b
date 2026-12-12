/**
 * Story 6.4, requirement 4 (R6; W4, Q25; migration 0050): jobs answer their team, HR saves it,
 * and a general application is taken.
 *
 *   GET  /api/careers, /api/careers/slug/:slug   each job + team (clinical | care | builders | null)
 *   POST / PUT /api/careers/admin…               save team (any other value 400), clear `careers`
 *   POST /api/careers/apply                      a general application: career_id null,
 *                                                career_title "General application", HR's review
 *                                                task, 201 { received: true }
 *   POST /api/careers/slug/:slug/apply           unchanged
 *
 * The real server.js app on the in-memory fake Supabase; koott-f's revalidate webhook is a
 * mocked fetch. No network.
 */
jest.mock('dotenv', () => ({ config: () => ({ parsed: {} }) }));
jest.setTimeout(30000);
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
const stub = () => require('./support/fakeSupabase.cjs').stubModule();
jest.mock('../utils/auditLogger', () => stub());
jest.mock('../utils/securityNotifications', () => stub());

const request = require('supertest');
const journey = require('./support/journeyApp.cjs');
const fake = require('./support/fakeSupabase.cjs');
const { loadServer, listen, close } = require('./support/serverApp.cjs');

const HOOK = 'http://koott-f.test/api/revalidate';
const SECRET = 'test-revalidate-secret';
const realFetch = global.fetch;
const hookFetch = jest.fn();
global.fetch = (url, init) => (String(url) === HOOK ? hookFetch(url, init) : realFetch(url, init));

const app = loadServer(require, { FRONTEND_REVALIDATE_URL: HOOK, FRONTEND_REVALIDATE_SECRET: SECRET });
let srv;
beforeAll(async () => {
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  srv = await listen(app);
});
afterAll(() => { global.fetch = realFetch; jest.restoreAllMocks(); return close(srv); });

const { globalCache } = require('../utils/cache');

const HR = '0e2e0000-0000-4000-8000-0000000064c1';
const MARKETING = '0e2e0000-0000-4000-8000-0000000064c2';
const TEAM_HR = '0e2e0000-0000-4000-8000-0000000064c3';
const JOB = { clinical: '0e2e0000-0000-4000-8000-0000000064d1', none: '0e2e0000-0000-4000-8000-0000000064d2', old: '0e2e0000-0000-4000-8000-0000000064d3' };
let seq = 0;
const visitorIp = () => `203.0.113.${(seq += 1) % 250}`;
const as = (userId, role, r) => r
  .set('Authorization', `Bearer ${journey.tokenFor(userId, role)}`)
  .set('Origin', 'http://localhost:3000')
  .set('X-Forwarded-For', visitorIp());
const hr = (r) => as(HR, 'hr', r);

beforeEach(() => {
  hookFetch.mockReset();
  hookFetch.mockResolvedValue({ ok: true, status: 200 });
  globalCache.clear();
  fake.reset({
    users: [
      { id: HR, email: 'hr-64@e2e.test', role: 'hr', is_active: true },
      { id: MARKETING, email: 'mk-64@e2e.test', role: 'marketing', is_active: true },
    ],
    teams: [{ id: TEAM_HR, name: 'HR' }],
    careers: [
      { id: JOB.clinical, slug: 'child-psychologist', title: 'Child Psychologist', description: 'Work', status: 'open', team: 'clinical', created_at: '2026-12-03T00:00:00Z' },
      { id: JOB.none, slug: 'ops-lead', title: 'Ops lead', description: 'Work', status: 'open', team: null, created_at: '2026-12-02T00:00:00Z' },
      // a row from before 0050: no team column at all
      { id: JOB.old, slug: 'old-job', title: 'Old job', description: 'Work', status: 'open', created_at: '2026-12-01T00:00:00Z' },
    ],
  });
});

const settle = () => new Promise((r) => setTimeout(r, 30));
const sentTags = () => hookFetch.mock.calls.map(([, init]) => JSON.parse(init.body).tags);

describe('jobs answer their team', () => {
  test('GET /api/careers: every job carries team (a team or null), every key it had stays', async () => {
    const res = await request(srv).get('/api/careers').expect(200);
    expect(res.body.data.careers.map((c) => [c.slug, c.team])).toEqual([
      ['child-psychologist', 'clinical'], ['ops-lead', null], ['old-job', null],
    ]);
    expect(res.body.data.careers[0]).toMatchObject({ id: JOB.clinical, title: 'Child Psychologist', status: 'open', description: 'Work' });
  });

  test('GET /api/careers/slug/:slug: with and without a team', async () => {
    expect((await request(srv).get('/api/careers/slug/child-psychologist').expect(200)).body.data.team).toBe('clinical');
    const old = await request(srv).get('/api/careers/slug/old-job').expect(200);
    expect(old.body.data).toHaveProperty('team', null);
  });
});

describe('HR saves the team', () => {
  test.each(['clinical', 'care', 'builders'])('PUT team %s saves it and clears `careers`', async (team) => {
    const res = await hr(request(srv).put(`/api/careers/admin/${JOB.none}`)).send({ team });
    expect(res.status).toBe(200);
    expect(res.body.data.team).toBe(team);
    expect(fake.rows('careers').find((c) => c.id === JOB.none).team).toBe(team);
    await settle();
    expect(sentTags()).toEqual([['careers']]);
  });

  test('PUT team "" or null → null', async () => {
    expect((await hr(request(srv).put(`/api/careers/admin/${JOB.clinical}`)).send({ team: '' })).status).toBe(200);
    expect(fake.rows('careers').find((c) => c.id === JOB.clinical).team).toBeNull();
    await hr(request(srv).put(`/api/careers/admin/${JOB.none}`)).send({ team: 'care' });
    expect((await hr(request(srv).put(`/api/careers/admin/${JOB.none}`)).send({ team: null })).status).toBe(200);
    expect(fake.rows('careers').find((c) => c.id === JOB.none).team).toBeNull();
  });

  test('POST with a team saves it; without one sends no team column', async () => {
    const a = await hr(request(srv).post('/api/careers/admin')).send({ title: 'Builder role', description: 'Build', status: 'open', team: 'builders' });
    expect(a.status).toBe(201);
    expect(a.body.data.team).toBe('builders');
    const b = await hr(request(srv).post('/api/careers/admin')).send({ title: 'Plain role', description: 'Work', status: 'draft' });
    expect(b.status).toBe(201);
    expect(b.body.data.team).toBeNull();
    expect(fake.rows('careers').find((c) => c.slug === 'plain-role')).not.toHaveProperty('team');
    await settle();
    expect(sentTags()).toEqual([['careers'], ['careers']]);
  });

  test.each(['Clinical', 'care team', 'admin', 42])('any other value (%p) 400 on PUT and POST; nothing written or cleared', async (team) => {
    const before = fake.rows('careers');
    expect((await hr(request(srv).put(`/api/careers/admin/${JOB.none}`)).send({ team })).status).toBe(400);
    expect((await hr(request(srv).post('/api/careers/admin')).send({ title: 'X', description: 'Y', team })).status).toBe(400);
    expect(fake.rows('careers')).toEqual(before);
    await settle();
    expect(hookFetch).not.toHaveBeenCalled();
  });

  test('marketing (not HR) cannot save a job', async () => {
    expect((await as(MARKETING, 'marketing', request(srv).put(`/api/careers/admin/${JOB.none}`)).send({ team: 'care' })).status).toBe(403);
  });
});

describe('POST /api/careers/apply: a general application', () => {
  const body = { name: 'Asha K', email: 'Asha@Example.invalid', phone: '+91 90000 00000', linkedin_url: 'https://linkedin.example/asha', cover_note: 'Hello' };

  test('stores career_id null and "General application", gives HR the review task, 201 { received: true }', async () => {
    const res = await request(srv).post('/api/careers/apply').set('X-Forwarded-For', visitorIp()).send(body);
    expect(res.status).toBe(201);
    expect(res.body).toEqual({ success: true, data: { received: true } });
    const [row] = fake.rows('job_applications');
    expect(row).toMatchObject({ career_id: null, career_title: 'General application', name: 'Asha K', email: 'asha@example.invalid', linkedin_url: 'https://linkedin.example/asha', cover_note: 'Hello' });
    const task = fake.rows('tasks').find((t) => t.auto_key === `application:${row.id}`);
    expect(task).toMatchObject({ assignee_type: 'team', assignee_id: TEAM_HR, link_type: 'application', link_id: row.id, link_label: 'Asha K (General application)' });
    expect(task.title).toBe('Review the application: Asha K — General application');
  });

  test('HR sees it in the applications list as "General application"', async () => {
    await request(srv).post('/api/careers/apply').set('X-Forwarded-For', visitorIp()).send(body).expect(201);
    const res = await hr(request(srv).get('/api/careers/admin/applications')).expect(200);
    expect(res.body.data.applications).toEqual([expect.objectContaining({ career_id: null, career_title: 'General application', name: 'Asha K' })]);
  });

  test('the same checks: no name or a bad email 400, nothing stored', async () => {
    expect((await request(srv).post('/api/careers/apply').set('X-Forwarded-For', visitorIp()).send({ email: 'a@b.co' })).status).toBe(400);
    expect((await request(srv).post('/api/careers/apply').set('X-Forwarded-For', visitorIp()).send({ name: 'A', email: 'nope' })).status).toBe(400);
    expect(fake.rows('job_applications')).toEqual([]);
  });

  test('the same limiter: the 6th from one visitor in an hour is refused (429)', async () => {
    const ip = '203.0.113.251';
    for (let i = 0; i < 5; i += 1) {
      expect((await request(srv).post('/api/careers/apply').set('X-Forwarded-For', ip).send(body)).status).toBe(201);
    }
    expect((await request(srv).post('/api/careers/apply').set('X-Forwarded-For', ip).send(body)).status).toBe(429);
    expect(fake.rows('job_applications')).toHaveLength(5);
  });

  test('the job route is unchanged: a job application keeps its job; an unknown slug 404', async () => {
    const res = await request(srv).post('/api/careers/slug/child-psychologist/apply').set('X-Forwarded-For', visitorIp()).send(body);
    expect(res.status).toBe(201);
    expect(res.body).toEqual({ success: true, data: { received: true } });
    expect(fake.rows('job_applications')[0]).toMatchObject({ career_id: JOB.clinical, career_title: 'Child Psychologist' });
    expect(fake.rows('tasks')[0].title).toBe('Review the application: Asha K — Child Psychologist');
    expect((await request(srv).post('/api/careers/slug/nope/apply').set('X-Forwarded-For', visitorIp()).send(body)).status).toBe(404);
  });
});
