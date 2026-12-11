/**
 * Story 13.4a, requirement 6 (SB-20), through the real server.js (support/serverApp.cjs):
 * the debug routes (the user dump, clear-test-data, seed-availability and the session
 * readers) are deleted. Even in development with ENABLE_DEBUG_ROUTES=true (the old switch)
 * /api/debug/* answers the catch-all 404.
 */
jest.mock('dotenv', () => ({ config: () => ({ parsed: {} }) }));
jest.setTimeout(30000);
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
const stub = () => require('./support/fakeSupabase.cjs').stubModule();
jest.mock('../utils/emailService', () => stub());
jest.mock('../utils/interaktService', () => stub());
jest.mock('../utils/meetLinkService', () => stub());
jest.mock('../utils/securityNotifications', () => stub());

const request = require('supertest');
const fake = require('./support/fakeSupabase.cjs');

let srv;
let serverApp;
let ipSeq = 10;
const from = (r) => r.set('X-Forwarded-For', `203.0.113.${ipSeq++}`);

beforeAll(async () => {
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
  serverApp = require('./support/serverApp.cjs');
  srv = await serverApp.listen(serverApp.loadServer(require, { NODE_ENV: 'development', ENABLE_DEBUG_ROUTES: 'true' }));
});
afterAll(async () => { await serverApp.close(srv); jest.restoreAllMocks(); });
beforeEach(() => fake.reset({}));

describe('requirement 6: the debug routes are deleted', () => {
  it.each([
    ['get', '/api/debug/users'],
    ['delete', '/api/debug/clear-test-data'],
    ['post', '/api/debug/seed-availability'],
    ['get', '/api/debug/sessions/abc/2026-12-10'],
    ['get', '/api/debug/client-sessions/abc'],
  ])('%s %s answers the catch-all 404 even in development with ENABLE_DEBUG_ROUTES=true', async (method, url) => {
    const res = await from(request(srv)[method](url));
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ success: false, message: 'Route not found', code: 'NOT_FOUND' });
  });
});
