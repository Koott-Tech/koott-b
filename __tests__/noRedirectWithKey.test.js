/**
 * Story 1.4 (parallel AWS): a call that carries a key never follows a redirect, because fetch
 * would send the `apikey` header on to the new host. Real servers on this machine: one answers
 * every call with a redirect to the other, which must see nothing.
 */
const http = require('http');
const { REQUIRED_OK, withEnv } = require('./support/envTestKit.cjs');

const seen = { first: 0, other: [] };
const servers = [];
const listen = async (handler) => {
  const server = http.createServer(handler);
  await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
  servers.push(server);
  return server.address().port;
};
let first;
let status;
beforeAll(async () => {
  const other = await listen((req, res) => { seen.other.push(`${req.method} ${req.url}`); res.setHeader('Content-Type', 'application/json'); res.end('[]'); });
  first = `http://127.0.0.1:${await listen((req, res) => {
    seen.first += 1;
    req.resume();
    res.writeHead(status, { Location: `http://localhost:${other}${req.url}` });
    res.end();
  })}`;
});
beforeEach(() => { jest.resetModules(); seen.first = 0; seen.other = []; });
afterAll(() => Promise.all(servers.map((s) => new Promise((r) => { s.closeAllConnections(); s.close(r); }))));

const OWN = () => ({ DATABASE_API_URL: first, DATABASE_API_KEY: 'k', STORAGE_URL: first, STORAGE_KEY: 'k', AUTH_URL: first, AUTH_KEY: 'k' });

describe.each([['one address', () => ({ SUPABASE_URL: first })], ['three addresses', OWN]])('%s', (_, settings) => {
  it.each([301, 302, 307, 308])('a %i answer is an error, not followed', async (code) => {
    status = code;
    await withEnv({ ...REQUIRED_OK, ...settings() }, async () => {
      const supabase = require('../config/supabase');
      const storage = require('../utils/storage');
      const results = await Promise.all([
        supabase.supabaseAdmin.from('t').insert({ a: 1 }),
        supabase.supabaseAdmin.rpc('f', { p: 1 }),
        storage.put('task-files', 'a', Buffer.from('x'), {}),
        storage.signedUrl('task-files', 'a', 60).then((data) => data, (error) => ({ error })),
        supabase.auth.getUser('a.b.c'),
      ]);
      expect(results.filter((r) => r && r.error).length).toBeGreaterThanOrEqual(4);
    });
    expect(seen.first).toBeGreaterThanOrEqual(5);
    expect(seen.other).toEqual([]);
  });
});
