/**
 * Story 13.4a, requirement 8 (production fix a3bf5f4), through the real server.js
 * (support/serverApp.cjs): GET /health and GET /api/health answer 200 without touching the
 * database, with a `commit` field: the first 7 characters of GIT_COMMIT, or `unknown` when it
 * is unset. Their other fields stay as today; server.js has one /health handler (the second
 * one never answered).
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
  srv = await serverApp.listen(serverApp.loadServer(require));
});
afterAll(async () => { await serverApp.close(srv); jest.restoreAllMocks(); });
beforeEach(() => fake.reset({}));
afterEach(() => { delete process.env.GIT_COMMIT; });

const dbCalls = () => fake.log.length;

describe('requirement 8: /health reports the deployed commit', () => {
  it('GET /health with GIT_COMMIT set: commit is its first 7 characters; the other fields as today', async () => {
    process.env.GIT_COMMIT = 'a3bf5f4c0ffee1234567890abcdef1234567890ab';
    const before = dbCalls();
    const res = await from(request(srv).get('/health'));
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      status: 'ok', timestamp: expect.any(Number), region: 'unknown', uptime: expect.any(Number), commit: 'a3bf5f4',
    });
    expect(dbCalls()).toBe(before);
  });

  it('GET /health with GIT_COMMIT unset: commit is "unknown"', async () => {
    const res = await from(request(srv).get('/health'));
    expect(res.status).toBe(200);
    expect(res.body.commit).toBe('unknown');
    expect(res.body.status).toBe('ok');
  });

  it('GET /api/health with GIT_COMMIT set and unset', async () => {
    process.env.GIT_COMMIT = 'deadbee';
    const before = dbCalls();
    let res = await from(request(srv).get('/api/health'));
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'ok', timestamp: expect.any(Number), service: 'api', commit: 'deadbee' });
    delete process.env.GIT_COMMIT;
    res = await from(request(srv).get('/api/health'));
    expect(res.body).toEqual({ status: 'ok', timestamp: expect.any(Number), service: 'api', commit: 'unknown' });
    expect(dbCalls()).toBe(before);
  });

  it('server.js has one /health handler', () => {
    const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'server.js'), 'utf8');
    expect(src.match(/app\.get\(['"]\/health['"]/g)).toHaveLength(1);
  });
});
