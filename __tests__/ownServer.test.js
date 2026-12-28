/**
 * support/ownServer.cjs: a test's own server.js starts again only when its port was taken
 * (28 December 2026: a port drawn without looking turned GitHub's checks red by chance).
 */
jest.setTimeout(60000);

const net = require('net');
const { freePort, startServer, FROM, TO } = require('./support/ownServer.cjs');
const { REQUIRED_OK } = require('./support/envTestKit.cjs');

const env = { ...REQUIRED_OK, SUPABASE_URL: 'http://127.0.0.1:9' };
const open = [];
const callers = [];
const holdPort = async (host) => {
  const port = await freePort();
  const s = net.createServer((c) => { callers.push(c); c.on('error', () => {}); }); open.push(s); // takes a call and never answers
  await new Promise((r) => { s.listen({ port, host }, r); });
  return port;
};
afterEach(() => { callers.splice(0).forEach((c) => c.destroy()); return Promise.all(open.splice(0).map((s) => new Promise((r) => { s.close(r); }))); });

it('gives a port below those of outgoing connections, and never one that is taken', async () => {
  const [all, own] = [await holdPort(), await holdPort('127.0.0.1')];
  const random = jest.spyOn(Math, 'random');
  for (const port of [all, own]) {
    random.mockReturnValue((port - FROM) / (TO - FROM + 1) + 1e-9); // it looks at the taken one first
    const found = await freePort();
    expect(found).not.toBe(port);
    expect(found).toBeGreaterThanOrEqual(FROM);
    expect(found).toBeLessThanOrEqual(TO);
  }
  random.mockRestore();
});

it('a taken port is tried again on another one', async () => {
  const taken = await holdPort();
  const given = [];
  const run = await startServer({ env, take: async () => { given.push(given.length ? await freePort() : taken); return given.at(-1); } });
  run.child.kill('SIGTERM');
  expect(given.length).toBeGreaterThan(1); // more than twice when somebody takes the next one too
  expect([given[0], run.port === given.at(-1), run.port === taken, await run.exit]).toEqual([taken, true, false, { code: 0, signal: null }]);
});

it('a port that stays taken is an error in the end, with the words of the server', async () => {
  const taken = await holdPort();
  let asked = 0;
  await expect(startServer({ env, tries: 3, take: async () => { asked += 1; return taken; } })).rejects.toThrow(/did not start[\s\S]*"code":1[\s\S]*EADDRINUSE/);
  expect(asked).toBe(3);
});

it('any other end is not tried again, and the server\'s own words are told', async () => {
  let asked = 0;
  const { JWT_SECRET, ...rest } = env;
  await expect(startServer({ env: rest, take: () => { asked += 1; return freePort(); } })).rejects.toThrow(/did not start[\s\S]*"code":1[\s\S]*JWT_SECRET \(required, not set\)/);
  expect(asked).toBe(1);
});
