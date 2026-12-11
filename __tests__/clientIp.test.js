/**
 * Story 13.3, requirement 8 (epic Decision 2026-12-10, IPv6 rate limits; spine "Client IP"):
 * every rate limit keys by utils/clientIp.
 *
 *   - IPv4 counts per address; an IPv4-mapped IPv6 address as IPv4; any other IPv6 address
 *     per /64 block: two addresses in one /64 share a counter and get 429 together, two /64
 *     blocks do not.
 *   - behind TRUST_PROXY_HOPS proxies (default 1) the key is the visitor's IP.
 *   - the contact relay (POST /api/leads/inbound): with the right CONTACT_RELAY_SECRET the
 *     visitor's IP from the relayed X-Forwarded-For is the key, TRUST_PROXY_HOPS entries left
 *     of req.ip, never anything further left (a spoofed leftmost entry changes nothing);
 *     without the secret, the caller's own IP.
 *   - no limiter's key generator reads req.ip itself (express-rate-limit 8's IPv6 warning).
 */
jest.mock('dotenv', () => ({ config: () => ({ parsed: {} }) }));
jest.setTimeout(30000);
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
const stub = () => require('./support/fakeSupabase.cjs').stubModule();
jest.mock('../utils/emailService', () => stub());
jest.mock('../utils/interaktService', () => stub());
jest.mock('../utils/meetLinkService', () => stub());
jest.mock('../utils/userInteractionLogger', () => stub());
jest.mock('../utils/auditLogger', () => stub());
jest.mock('../utils/securityNotifications', () => stub());

const fs = require('fs');
const path = require('path');
const request = require('supertest');
const journey = require('./support/journeyApp.cjs');
const fake = require('./support/fakeSupabase.cjs');

const SECRET = 'relay-secret-for-tests-only';
const ip = () => require('../utils/clientIp');

describe('utils/clientIp', () => {
  afterEach(() => { delete process.env.TRUST_PROXY_HOPS; delete process.env.CONTACT_RELAY_SECRET; });

  it.each([
    ['203.0.113.7', '203.0.113.7'],
    ['::ffff:203.0.113.7', '203.0.113.7'],
    ['2001:db8:aa:bb:1:2:3:4', '2001:db8:aa:bb::/64'],
    ['2001:db8:aa:bb:ffff:ffff:ffff:ffff', '2001:db8:aa:bb::/64'],
    ['2001:db8:aa:bc::1', '2001:db8:aa:bc::/64'],
    ['[2001:db8:aa:bb::9]:443', '2001:db8:aa:bb::/64'],
    ['203.0.113.7:51000', '203.0.113.7'],
  ])('ipKey(%s) → %s', (given, key) => {
    expect(ip().ipKey(given)).toBe(key);
  });

  it('clientIp reads req.ip through ipKey', () => {
    expect(ip().clientIp({ ip: '2001:db8:1:2::77', socket: {} })).toBe('2001:db8:1:2::/64');
    expect(ip().clientIp({ socket: { remoteAddress: '::ffff:10.1.2.3' } })).toBe('10.1.2.3');
  });

  it.each([[undefined, 1], ['1', 1], ['2', 2], ['0', 0], ['nonsense', 1], ['-3', 1]])('TRUST_PROXY_HOPS=%s → %i', (value, hops) => {
    if (value !== undefined) process.env.TRUST_PROXY_HOPS = value;
    expect(ip().trustProxyHops()).toBe(hops);
  });

  const relayReq = (xff, secret = SECRET) => ({
    headers: { 'x-forwarded-for': xff, ...(secret ? { 'x-koott-relay': secret } : {}) },
    socket: { remoteAddress: '127.0.0.1' },
    ip: xff.split(',').pop().trim(),
  });

  it('one hop: the visitor is the entry left of koott-f\'s own address; a spoofed leftmost entry is ignored', () => {
    process.env.CONTACT_RELAY_SECRET = SECRET;
    expect(ip().relayedVisitorIp(relayReq('198.51.100.20, 10.0.0.5'))).toBe('198.51.100.20');
    expect(ip().relayedVisitorIp(relayReq('6.6.6.6, 198.51.100.20, 10.0.0.5'))).toBe('198.51.100.20');
    expect(ip().limiterKey(relayReq('6.6.6.6, 198.51.100.20, 10.0.0.5'))).toBe('relay:198.51.100.20');
    expect(ip().relayedVisitorIp(relayReq('2001:db8:5:6::1, 10.0.0.5'))).toBe('2001:db8:5:6::/64');
  });

  it('two hops: the visitor is two entries further left than req.ip', () => {
    process.env.CONTACT_RELAY_SECRET = SECRET;
    process.env.TRUST_PROXY_HOPS = '2';
    // visitor → CloudFront → ALB → koott-f → CloudFront → ALB → koott-b
    const xff = '6.6.6.6, 198.51.100.21, 172.16.0.9, 10.0.0.5, 172.16.0.10';
    expect(ip().relayedVisitorIp({ ...relayReq(xff), socket: { remoteAddress: '172.16.0.11' } })).toBe('198.51.100.21');
  });

  it('no secret, a wrong secret, no secret configured, or no visitor entry → null (the caller\'s own IP is the key)', () => {
    expect(ip().relayedVisitorIp(relayReq('198.51.100.20, 10.0.0.5'))).toBeNull(); // none configured
    process.env.CONTACT_RELAY_SECRET = SECRET;
    expect(ip().relayedVisitorIp(relayReq('198.51.100.20, 10.0.0.5', null))).toBeNull();
    expect(ip().relayedVisitorIp(relayReq('198.51.100.20, 10.0.0.5', 'wrong-secret-same-length-xx'))).toBeNull();
    expect(ip().relayedVisitorIp(relayReq('10.0.0.5'))).toBeNull();
    expect(ip().relayedVisitorIp(relayReq('not-an-ip, 10.0.0.5'))).toBeNull();
    expect(ip().limiterKey(relayReq('198.51.100.20, 10.0.0.5', null))).toBe('10.0.0.5');
  });
});

describe('through server.js', () => {
  let srv;
  let serverApp;
  beforeAll(async () => {
    process.env.CONTACT_RELAY_SECRET = SECRET;
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
    serverApp = require('./support/serverApp.cjs');
    srv = await serverApp.listen(serverApp.loadServer(require));
  });
  afterAll(async () => { await serverApp.close(srv); delete process.env.CONTACT_RELAY_SECRET; jest.restoreAllMocks(); });
  beforeEach(() => fake.reset(journey.seedPeople()));

  // The auth limiter: 5 failed logins per 15 minutes per IP (+ email); the 6th is 429.
  const badLogin = (xff) => request(srv).post('/api/auth/login').set('X-Forwarded-For', xff).send({ email: 'not-an-email', password: 'x' });

  it('two IPv6 addresses in one /64 share a counter and get 429 together', async () => {
    for (let i = 1; i <= 5; i += 1) expect((await badLogin(`2001:db8:100:1::${i}`)).status).toBe(400);
    expect((await badLogin('2001:db8:100:1:ffff::9')).status).toBe(429);
    expect((await badLogin('2001:db8:100:1::1')).status).toBe(429);
  });

  it('addresses in two /64 blocks do not', async () => {
    for (let i = 1; i <= 5; i += 1) expect((await badLogin(`2001:db8:200:1::${i}`)).status).toBe(400);
    expect((await badLogin('2001:db8:200:2::1')).status).toBe(400);
  });

  it('IPv4 counts per address; an IPv4-mapped address is the same IPv4 address', async () => {
    for (let i = 0; i < 5; i += 1) expect((await badLogin('192.0.2.50')).status).toBe(400);
    expect((await badLogin('::ffff:192.0.2.50')).status).toBe(429);
    expect((await badLogin('192.0.2.51')).status).toBe(400);
  });

  it('behind one hop the key is the visitor\'s IP, whatever the client wrote in front', async () => {
    for (let i = 0; i < 5; i += 1) expect((await badLogin(`10.9.9.${i}, 192.0.2.60`)).status).toBe(400);
    expect((await badLogin('172.16.5.5, 192.0.2.60')).status).toBe(429);
  });

  describe('the contact relay (POST /api/leads/inbound, 10 per 15 minutes)', () => {
    const KOOTT_F = '10.20.0.5'; // koott-f's own address, appended by koott-b's nginx
    const inbound = (xff, secret) => {
      const r = request(srv).post('/api/leads/inbound').set('X-Forwarded-For', xff).send({});
      return secret ? r.set('x-koott-relay', secret) : r;
    };

    it('with the secret: counted per visitor; a spoofed leftmost entry changes nothing', async () => {
      const visitor = '198.51.100.70';
      for (let i = 0; i < 10; i += 1) expect((await inbound(`66.66.66.${i}, ${visitor}, ${KOOTT_F}`, SECRET)).status).not.toBe(429);
      const over = await inbound(`77.77.77.77, ${visitor}, ${KOOTT_F}`, SECRET);
      expect(over.status).toBe(429);
      expect(over.body).toMatchObject({ success: false, code: 'RATE_LIMITED' });
      // Another visitor through the same koott-f is not limited.
      expect((await inbound(`${visitor}, 198.51.100.71, ${KOOTT_F}`, SECRET)).status).not.toBe(429);
    });

    it('without the secret (or a wrong one): counted by the caller\'s own IP', async () => {
      const caller = '10.20.0.6';
      for (let i = 0; i < 10; i += 1) {
        const secret = i % 2 ? 'wrong-secret-of-the-same-len' : undefined;
        expect((await inbound(`198.51.100.${100 + i}, ${caller}`, secret)).status).not.toBe(429);
      }
      expect((await inbound(`198.51.100.200, ${caller}`)).status).toBe(429);
    });
  });
});

describe('no key generator reads req.ip itself', () => {
  const ROOT = path.join(__dirname, '..');
  const files = (dir) => fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true }).flatMap((e) => (e.isDirectory()
    ? files(path.join(dir, e.name)) : e.name.endsWith('.js') ? [path.join(dir, e.name)] : []));

  it('every keyGenerator in middleware/ and routes/ goes through utils/clientIp or a person key', () => {
    const offenders = [];
    for (const f of [...files('middleware'), ...files('routes')]) {
      const src = fs.readFileSync(path.join(ROOT, f), 'utf8');
      const re = /keyGenerator\s*:\s*(\([^)]*\)\s*=>\s*(?:\{[\s\S]*?\n\s*\}|[^\n]*))/g;
      let m;
      while ((m = re.exec(src))) if (/\breq(uest)?\.ip\b|connection\.remoteAddress|socket\.remoteAddress/.test(m[1])) offenders.push(`${f}: ${m[1].slice(0, 80)}`);
    }
    expect(offenders).toEqual([]);
  });

  it('every express-rate-limit / express-slow-down limiter sets a keyGenerator (none falls back to the /56 default)', () => {
    const missing = [];
    for (const f of [...files('middleware'), ...files('routes')]) {
      const src = fs.readFileSync(path.join(ROOT, f), 'utf8');
      const re = /(?:rateLimit|slowDown|require\('express-rate-limit'\))\(\{/g;
      let m;
      while ((m = re.exec(src))) {
        let depth = 0; let i = m.index + m[0].length - 1;
        for (; i < src.length; i += 1) { if (src[i] === '{') depth += 1; if (src[i] === '}') { depth -= 1; if (depth === 0) break; } }
        if (!/keyGenerator\s*:/.test(src.slice(m.index, i))) missing.push(`${f}:${src.slice(0, m.index).split('\n').length}`);
      }
    }
    expect(missing).toEqual([]);
  });
});
