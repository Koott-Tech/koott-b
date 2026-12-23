/**
 * Parallel AWS story 4.1: how koott-b listens to Google. A real server on this machine answers in
 * place of one of Google's two addresses; the stand-in answers the other. Everybody is made up.
 */
const crypto = require('crypto');
const http = require('http');
const zlib = require('zlib');
const { standIn } = require('../deploy/local-aws/googleStandIn');

const CLIENT = 'sign-in.apps.example.invalid';
const PAGE = 'https://site.example.invalid/auth/callback';
const PEOPLE = { client: { sub: '110000000000000000001', email: 'meera_client@gmail.com' } };
const google = standIn({ clientId: CLIENT, clientSecret: 'made-up-secret', returnUrls: [PAGE] });
const realFetch = global.fetch;
beforeEach(() => {
  Object.assign(process.env, { GOOGLE_SIGN_IN: 'direct', GOOGLE_SIGN_IN_CLIENT_ID: CLIENT, GOOGLE_SIGN_IN_CLIENT_SECRET: 'made-up-secret' });
  global.fetch = (input, init) => google.fetch(input, init);
});
afterEach(() => {
  jest.restoreAllMocks();
  global.fetch = realFetch;
  Object.keys(process.env).filter((k) => k.startsWith('GOOGLE_')).forEach((k) => delete process.env[k]);
});

/** Google's token address, then its keys, answered by a real server on this machine; the other by the stand-in. */
describe.each(['https://oauth2.googleapis.com/token', 'https://www.googleapis.com/oauth2/v1/certs'])('koott-b asks %s', (address) => {
  const reason = address.includes('certs') ? 'google-id-token' : 'google-unreachable';
  let server; let reply; let closed;
  beforeEach(async () => {
    closed = 0;
    server = http.createServer((req, res) => { res.on('close', () => { closed += 1; }); req.resume(); reply(req, res); });
    await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
    const local = `http://127.0.0.1:${server.address().port}/`;
    const usual = global.fetch;
    global.fetch = (input, init) => (String(input) === address ? realFetch(local, init) : usual(input, init));
    jest.resetModules();
  });
  afterEach(async () => { server.closeAllConnections(); await new Promise((r) => { server.close(r); }); });
  /** In a process of its own: Google's keys are kept for as long as Google says. */
  const ask = async () => {
    const { verifyGoogleCode } = require('../utils/googleIdentity');
    const verifier = 'v'.repeat(43);
    const url = new URL('https://accounts.google.com/o/oauth2/v2/auth');
    url.search = new URLSearchParams({ client_id: CLIENT, redirect_uri: PAGE, response_type: 'code', code_challenge_method: 'S256', code_challenge: crypto.createHash('sha256').update(verifier).digest('base64url'), nonce: 'n1', state: 's' });
    const { code } = google.signIn(url.href, PEOPLE.client);
    const form = new URLSearchParams({ grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: PAGE, client_id: CLIENT, client_secret: 'made-up-secret' });
    const good = () => JSON.stringify(google.answer(address, form)[1]);
    return { good, answer: () => verifyGoogleCode({ code, codeVerifier: verifier, redirectUri: PAGE, nonce: 'n1' }).then((id) => id.subject, (e) => e.reason) };
  };

  test('a usual answer signs in; the same one behind a redirect does not', async () => {
    const first = await ask();
    reply = (req, res) => (req.url === '/' ? res.writeHead(307, { location: '/there' }).end() : res.end(first.good()));
    expect(await first.answer()).toBe(reason);
    const second = await ask();
    reply = (req, res) => res.writeHead(200, { 'content-type': 'application/json' }).end(second.good());
    expect(await second.answer()).toBe(PEOPLE.client.sub);
  });

  test('no answer, or one that never ends: refused after ten seconds at most', async () => {
    const real = AbortSignal.timeout.bind(AbortSignal);
    const limits = [];
    jest.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => { limits.push(ms); return real(ms / 100); });
    for (const how of [() => {}, (req, res) => { res.writeHead(200); res.write('{'); }]) {
      reply = how;
      expect(await (await ask()).answer()).toBe(reason); // eslint-disable-line no-await-in-loop
    }
    expect(limits.length).toBeGreaterThan(0);
    expect(Math.max(...limits)).toBeLessThanOrEqual(10000);
  });

  test.each([['plain', (b) => b, {}], ['packed', (b) => zlib.gzipSync(b), { 'content-encoding': 'gzip' }]])('a good answer made larger than 64 KB (%s): refused, and the rest is not read', async (_n, pack, headers) => {
    const asked = await ask();
    reply = (req, res) => res.writeHead(200, { 'content-type': 'application/json', ...headers }).end(pack(`${asked.good()}${' '.repeat(65536)}`));
    expect(await asked.answer()).toBe(reason);
    const endless = await ask();
    let sent = 0;
    reply = (req, res) => { res.writeHead(200); const more = () => { while (!res.destroyed && res.write(Buffer.alloc(65536, 32))) sent += 65536; }; res.on('drain', more); more(); };
    const before = closed;
    expect(await endless.answer()).toBe(reason);
    await new Promise((r) => { setTimeout(r, 50); });
    expect(closed).toBeGreaterThan(before);
    expect(sent).toBeLessThan(20 * 1024 * 1024);
  });
});
