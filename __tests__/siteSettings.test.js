/**
 * Parallel AWS story 8.1, criterion 3: the list of addresses, and the start that stops on a bad one.
 * fixtures/siteLists.json is koott-f's own file (src/lib/sites/__tests__/cases.json), copied as it
 * is: both apps take and refuse the same lists.
 */
const cases = require('./fixtures/siteLists.json');
const { REQUIRED_OK, withEnv } = require('./support/envTestKit.cjs');
const { MAIN, PORTAL, LIST, KEY } = require('./support/twoSites.cjs');
const env = require('../config/env');
const { parseSites } = require('../utils/sites');

const OK = { ...REQUIRED_OK, SITE_ADDRESSES: LIST, SITE_CALL_SECRET: KEY, FRONTEND_URL: MAIN.site };
const problems = (more) => env.check({ ...OK, ...more });

describe('the list', () => {
  test('koott-f’s cases are all here', () => {
    expect([cases.good.length, cases.bad.length]).toEqual([2, 24]);
  });
  test.each(cases.good.map((c) => [c.what, c.value]))('taken: %s', (_what, value) => {
    expect(parseSites(value).map((s) => s.role).sort()).toEqual(['main', 'portal']);
  });
  test.each(cases.bad.map((c) => [c.what, c]))('stops the start: %s', (_what, { value, names }) => {
    const found = env.check({ ...REQUIRED_OK, SITE_ADDRESSES: value });
    expect(found.map((p) => p.name)).toEqual(['SITE_ADDRESSES']);
    names.forEach((n) => expect(env.describe(found)).toContain(n));
    expect(() => parseSites(value)).toThrow();
  });
  test.each([undefined, '', '  '])('not set (%j): one address', (value) => {
    expect(parseSites(value)).toEqual([]);
    expect(env.check({ ...REQUIRED_OK, SITE_ADDRESSES: value })).toEqual([]);
  });
  test('a bad list never reads as one address, even past the start', () => {
    withEnv({ ...REQUIRED_OK, SITE_ADDRESSES: cases.bad[0].value }, () => {
      expect(() => require('../utils/sites').siteOf({})).toThrow('entry 1');
    });
  });
});

test('a request that did not pass ownPairsOnly has no site: an error, never "one address"', () => {
  withEnv(OK, () => {
    const { siteOf, siteAddress } = require('../utils/sites');
    [undefined, {}, { headers: { host: new URL(MAIN.api).host } }].forEach((req) => {
      expect(() => siteOf(req)).toThrow('did not pass ownPairsOnly');
      expect(() => siteAddress(req)).toThrow('did not pass ownPairsOnly');
    });
  });
});

describe('what goes with the list', () => {
  test('a good set starts, and ALLOWED_ORIGINS is not needed then', () => {
    expect(problems({})).toEqual([]);
    expect(problems({ ALLOWED_ORIGINS: '' })).toEqual([]);
    expect(env.check({ ...REQUIRED_OK, ALLOWED_ORIGINS: '' }).map((p) => p.name)).toEqual(['ALLOWED_ORIGINS']);
  });
  test.each([
    ['FRONTEND_URL is the portal', { FRONTEND_URL: PORTAL.site }, 'FRONTEND_URL'],
    ['FRONTEND_URL is another name', { FRONTEND_URL: 'https://one.example' }, 'FRONTEND_URL'],
    ['the revalidate address is an inner name', { FRONTEND_REVALIDATE_URL: 'http://site.internal:3000/api/revalidate' }, 'FRONTEND_REVALIDATE_URL'],
    ['the revalidate address is an API', { FRONTEND_REVALIDATE_URL: `${MAIN.api}/api/revalidate` }, 'FRONTEND_REVALIDATE_URL'],
    ['Google returns to one site only', { GOOGLE_SIGN_IN: 'direct', GOOGLE_SIGN_IN_CLIENT_ID: 'x', GOOGLE_SIGN_IN_CLIENT_SECRET: 'y', GOOGLE_SIGN_IN_RETURN_URLS: `${MAIN.site}/auth/callback` }, 'GOOGLE_SIGN_IN_RETURN_URLS'],
  ])('stops the start: %s', (_what, more, name) => {
    expect(problems(more).map((p) => p.name)).toEqual([name]);
  });
  test.each([[`${MAIN.site}/`, `${MAIN.site}/api/revalidate`], [MAIN.site, `${PORTAL.site}/api/revalidate`]])('FRONTEND_URL %s with the revalidate address %s starts', (FRONTEND_URL, FRONTEND_REVALIDATE_URL) => {
    expect(problems({ FRONTEND_URL, FRONTEND_REVALIDATE_URL })).toEqual([]);
  });
  test('in production the visitors behind the site’s server must be told apart', () => {
    const live = { ...require('./support/envTestKit.cjs').STAGING_OK, NODE_ENV: 'production', KOOTT_ENV: 'staging' };
    expect(problems(live).map((p) => p.name)).toEqual(['CONTACT_RELAY_SECRET']);
    expect(problems({ ...live, CONTACT_RELAY_SECRET: 'r'.repeat(32) })).toEqual([]);
  });
});

describe('the key and the name of the cookie', () => {
  test.each([['short', 'k'.repeat(31)], ['with a space', `${'k'.repeat(20)} ${'k'.repeat(20)}`], ['with a line break', `${'k'.repeat(20)}\n${'k'.repeat(20)}`], ['with a special letter', `${'k'.repeat(40)}é`]])('a key that is %s stops the start and is not repeated', (_what, SITE_CALL_SECRET) => {
    const found = problems({ SITE_CALL_SECRET });
    expect(found.map((p) => p.name)).toEqual(['SITE_CALL_SECRET']);
    expect(env.describe(found)).not.toMatch(/k{5}/);
  });
  test('spaces around a key do not count', () => {
    expect(problems({ SITE_CALL_SECRET: ` ${KEY}\n` })).toEqual([]);
  });
  test.each(['a b', 'a;b', 'a=b', '__Host-koott'])('the cookie name %j stops the start', (SESSION_COOKIE_NAME) => {
    expect(problems({ SESSION_COOKIE_NAME }).map((p) => p.name)).toEqual(['SESSION_COOKIE_NAME']);
  });
});
