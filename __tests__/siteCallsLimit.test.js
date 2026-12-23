/**
 * The general rate limit and the site's own server (found by story 2.4's joint check): koott-f's server
 * asks koott-b for most pages. Counted by its address, 150 wrong addresses of one visitor closed koott-b
 * to the whole site for 15 minutes.
 *   - with the right CONTACT_RELAY_SECRET a call counts for the visitor it is made for;
 *   - for no visitor (a page built ahead or in the background) this one limit does not count it;
 *   - without the secret, or with a wrong one, everything counts by the caller's address, as before.
 */
jest.mock('dotenv', () => ({ config: () => ({ parsed: {} }) }));
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
const stub = () => require('./support/fakeSupabase.cjs').stubModule();
jest.mock('../utils/emailService', () => stub());
jest.mock('../utils/interaktService', () => stub());
jest.mock('../utils/meetLinkService', () => stub());
jest.mock('../utils/userInteractionLogger', () => stub());
jest.mock('../utils/auditLogger', () => stub());
jest.mock('../utils/securityNotifications', () => stub());
jest.mock('../utils/securityMonitor', () => stub());
jest.setTimeout(30000);

const express = require('express');
const request = require('supertest');

const SECRET = 'made-up-relay-secret-for-tests-0123456789';
const SITE = '10.20.0.5'; // koott-f's own address, appended by koott-b's proxy
const LIMIT = 150; // production's
const before = { ...process.env };

let app;
const start = (hops = 1) => {
  process.env.NODE_ENV = 'production';
  process.env.CONTACT_RELAY_SECRET = SECRET;
  process.env.TRUST_PROXY_HOPS = String(hops);
  const { createRateLimiters } = require('../middleware/security');
  app = express();
  app.set('trust proxy', hops);
  app.use(createRateLimiters().generalLimiter);
  app.get('/found', (req, res) => res.json({}));
  app.use((req, res) => res.status(404).json({}));
};
const get = async (path, from, secret = SECRET, more = {}) => {
  const r = request(app).get(path).set('User-Agent', 'node').set({ ...(from ? { 'X-Forwarded-For': from } : {}), ...more });
  return (await (secret === null ? r : r.set('x-koott-relay', secret))).status;
};
const wrong = async (n, from, secret, more) => { const seen = []; for (let i = 0; i < n; i += 1) seen.push(await get(`/wrong-${i}`, typeof from === 'function' ? from(i) : from, secret, typeof more === 'function' ? more(i) : more)); return seen.filter((s) => s === 429).length; };

beforeEach(() => { ['log', 'warn', 'error'].forEach((k) => jest.spyOn(console, k).mockImplementation(() => {})); start(); });
afterEach(() => { process.env = { ...before }; jest.restoreAllMocks(); });

it('200 wrong addresses of one visitor through the site stop that visitor, and nobody else', async () => {
  const [one, other] = ['198.51.100.20', '198.51.100.21'];
  expect(await wrong(200, `${one}, ${SITE}`)).toBe(200 - LIMIT);
  expect(await get('/found', `${one}, ${SITE}`)).toBe(429);
  expect(await get('/found', `${other}, ${SITE}`)).toBe(200);
  expect(await get('/wrong', `${other}, ${SITE}`)).toBe(404);
  expect(await get('/found', SITE)).toBe(200); // the site, for a page it builds in the background
});

it('for no visitor the site is not counted', async () => {
  expect(await wrong(LIMIT + 50, SITE)).toBe(0);
});

it('a forged first address gains nothing: the visitor is the one the site’s proxy saw', async () => {
  expect(await wrong(LIMIT + 20, (i) => `203.0.113.${i % 250}, 198.51.100.30, ${SITE}`)).toBe(20);
});

it.each([['none', null], ['a wrong one', 'x'.repeat(SECRET.length)], ['one of the same length in other letters', 'é'.repeat(SECRET.length)], ['an empty one', '']])('the secret, %s: counted by the caller’s address, whatever visitor it names', async (_n, secret) => {
  expect(await wrong(LIMIT + 20, (i) => `203.0.113.${i % 250}, 10.9.9.9`, secret)).toBe(20);
  expect(await get('/found', '203.0.113.7, 10.9.9.8', secret)).toBe(200);
});

it('no secret set here: a caller that sends one is counted by its address', async () => {
  delete process.env.CONTACT_RELAY_SECRET;
  expect(await wrong(LIMIT + 5, SITE, 'anything')).toBe(5);
});

it('two proxies in front of each app (CloudFront and the load balancer)', async () => {
  start(2);
  const through = (visitor) => `6.6.6.6, ${visitor}, 172.16.0.9, ${SITE}, 172.16.0.10`;
  expect(await wrong(LIMIT + 10, through('198.51.100.40'))).toBe(10);
  expect(await get('/found', through('198.51.100.41'))).toBe(200);
  expect(await get('/found', `${SITE}, 172.16.0.10`)).toBe(200);
});

describe('a call inside the network, past no proxy of koott-b’s (x-koott-relay-direct: 1)', () => {
  const DIRECT = { 'x-koott-relay-direct': '1' };
  it.each([
    [1, (visitor, forged) => `${forged}, ${visitor}`],
    [2, (visitor, forged) => `${forged}, 9.9.9.9, ${visitor}, 172.16.0.9`],
  ])('%i proxies in front of the site: the visitor its edge saw, whatever they wrote in front', async (hops, from) => {
    start(hops);
    expect(await wrong(LIMIT + 10, (i) => from('198.51.100.60', `203.0.113.${i % 250}`), SECRET, DIRECT)).toBe(10);
    expect(await get('/found', from('198.51.100.61', '6.6.6.6'), SECRET, DIRECT)).toBe(200);
    expect(await wrong(LIMIT + 10, '', SECRET, DIRECT)).toBe(0); // for nobody
  });
  it('one count for a person, on both ways', async () => {
    start(2);
    await wrong(LIMIT, `198.51.100.62, 172.16.0.9, ${SITE}, 172.16.0.10`);
    expect(await get('/found', '198.51.100.62, 172.16.0.9', SECRET, DIRECT)).toBe(429);
  });
  it('without the secret the header says nothing', async () => {
    expect(await wrong(LIMIT + 10, (i) => `203.0.113.${i % 250}, 10.9.9.9`, null, DIRECT)).toBe(10);
  });
});

it('a relayed visitor who changes the browser’s name stays one visitor', async () => {
  expect(await wrong(LIMIT + 10, `198.51.100.70, ${SITE}`, SECRET, (i) => ({ 'User-Agent': `made-up-${i}` }))).toBe(10);
});

it('an address the site passed on that is none: counted as before, not as the site itself', async () => {
  expect(await wrong(LIMIT + 10, `not-an-address, ${SITE}`)).toBe(10);
});

describe('at the start of a production process', () => {
  const said = (secret, NODE_ENV = 'production') => {
    Object.assign(process.env, { NODE_ENV });
    if (secret === undefined) delete process.env.CONTACT_RELAY_SECRET; else process.env.CONTACT_RELAY_SECRET = secret;
    console.error.mockClear();
    require('../utils/clientIp').reportSetup();
    return console.error.mock.calls.map((c) => c.join(' '));
  };
  it('a missing or short secret is said aloud, without its value', () => {
    expect(said(undefined)).toEqual([expect.stringMatching(/CONTACT_RELAY_SECRET is not set.*closes the whole site/)]);
    const short = said('short-made-up');
    expect(short).toEqual([expect.stringMatching(/CONTACT_RELAY_SECRET is shorter than 32/)]);
    expect(short[0]).not.toContain('short-made-up');
    expect(said(SECRET)).toEqual([]);
    expect(said(undefined, 'development')).toEqual([]);
  });
});

it('server.js mounts it: counted for a visitor, not counted for the site itself', async () => {
  process.env = { ...before, CONTACT_RELAY_SECRET: SECRET };
  const serverApp = require('./support/serverApp.cjs');
  const srv = await serverApp.listen(serverApp.loadServer(require));
  try {
    const left = async (from) => (await request(srv).get('/api/no-such-address').set('X-Forwarded-For', from).set('x-koott-relay', SECRET)).headers['ratelimit-remaining'];
    expect(Number(await left(`198.51.100.50, ${SITE}`))).toBeGreaterThan(0);
    expect(await left(SITE)).toBeUndefined();
  } finally { await serverApp.close(srv); }
});
