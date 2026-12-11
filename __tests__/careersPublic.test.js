/**
 * Story 11.2, requirement 9 (epic Decision 2026-12-11): GET /api/careers is pinned.
 *
 * routes/careers.js → careerController.getAllCareers. The controller's own
 * successResponse(message, data) puts the list at data.careers, which koott-f's careerRows
 * (src/lib/api/public.ts) reads; a visitor sees only open careers.
 *
 * The real server.js app on the in-memory fake Supabase. No network.
 */
jest.mock('dotenv', () => ({ config: () => ({ parsed: {} }) }));
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());

const request = require('supertest');
const fake = require('./support/fakeSupabase.cjs');
const { loadServer, listen, close } = require('./support/serverApp.cjs');
const { globalCache } = require('../utils/cache');

const app = loadServer(require);
let srv;
beforeAll(async () => { srv = await listen(app); });
afterAll(() => close(srv));

const OPEN = { id: 'c-open', slug: 'child-psychologist', title: 'Child Psychologist', status: 'open', department: 'Clinical', location: 'Kochi', created_at: '2026-12-01T00:00:00Z' };
const DRAFT = { id: 'c-draft', slug: 'draft-role', title: 'Draft role', status: 'draft', department: 'Clinical', location: 'Kochi', created_at: '2026-12-02T00:00:00Z' };
beforeEach(() => { fake.reset({ careers: [OPEN, DRAFT] }); globalCache.clear(); });

test('a visitor gets { success, message, data: { careers, pagination } } with only the open career', async () => {
  const res = await request(srv).get('/api/careers');
  expect(res.status).toBe(200);
  expect(res.body.success).toBe(true);
  expect(res.body.message).toBe('Careers retrieved successfully');
  expect(Object.keys(res.body.data).sort()).toEqual(['careers', 'pagination']);
  expect(res.body.data.careers.map((c) => c.id)).toEqual(['c-open']);
  expect(res.body.data.careers[0]).toMatchObject({ slug: 'child-psychologist', title: 'Child Psychologist', status: 'open' });
  expect(res.body.data.pagination).toMatchObject({ page: 1, limit: 20 });
});

test('?status=all from a visitor still lists only open careers', async () => {
  const res = await request(srv).get('/api/careers?status=all');
  expect(res.status).toBe(200);
  expect(res.body.data.careers.map((c) => c.id)).toEqual(['c-open']);
});
