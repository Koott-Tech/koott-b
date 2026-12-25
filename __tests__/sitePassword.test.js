/** @jest-environment node */
/**
 * Story 10.2: the shared password in front of the beta's site. The program of infra/lib/password.js runs
 * here as CloudFront would run it: with its request, `crypto` and `Buffer`, and nothing else.
 */
const { execFileSync, spawnSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { fingerprintOf } = require('../deploy/release/site-password');

const PASSWORD = 'made-up: words ü';
/** The program's text, without aws-cdk-lib, which this folder does not have. */
const source = fs.readFileSync(path.join(__dirname, '../infra/lib/password.js'), 'utf8');
const program = /^function handler[\s\S]*?^}$/m.exec(source)[0];
function visit(request, fingerprint = fingerprintOf(PASSWORD)) {
  const event = { request: { method: 'GET', uri: '/', querystring: {}, cookies: {}, ...request, headers: { host: { value: 'beta.koott.in' }, ...request.headers } } };
  return JSON.parse(vm.runInNewContext(`var FINGERPRINT = ${JSON.stringify(fingerprint)};\n${program}\nJSON.stringify(handler(${JSON.stringify(event)}))`, { Buffer, require: (name) => (name === 'crypto' ? crypto : undefined) }));
}
const basic = (password, name = 'any') => ({ value: `Basic ${Buffer.from(`${name}:${password}`).toString('base64')}` });
const NAME = '__Host-koott-beta';
const opensAPage = { 'sec-fetch-mode': { value: 'navigate' } };
const cookieFrom = () => visit({ headers: { ...opensAPage, authorization: basic(PASSWORD) } }).cookies[NAME].value;

it.each([
  ['nothing', {}], ['a wrong password', { headers: { authorization: basic('made-up') } }], ['the password as the name', { headers: { authorization: basic('', PASSWORD) } }], ['an empty password', { headers: { authorization: basic('') } }],
  ['another kind of sign-in', { headers: { authorization: { value: `Bearer ${PASSWORD}` } } }], ['a cookie of somebody\'s own', { cookies: { [NAME]: { value: 'x' } } }],
  ['the fingerprint as the cookie', { cookies: { [NAME]: { value: fingerprintOf(PASSWORD) } } }], ['the fingerprint as the password', { headers: { authorization: basic(fingerprintOf(PASSWORD)) } }],
  ['a path like the open one', { uri: '/api/revalidate/' }], ['the open path in the query', { uri: '/', querystring: { a: { value: '/api/revalidate' } } }], ['robots.txt', { uri: '/robots.txt' }],
])('%s is asked for the password, and no search engine keeps the answer', (_, request) => {
  const said = visit(request);
  expect(said).toEqual({ statusCode: 401, statusDescription: 'Unauthorized', headers: { 'cache-control': { value: 'no-store' }, 'x-robots-tag': { value: 'noindex, nofollow' }, 'www-authenticate': { value: 'Basic realm="Koott beta", charset="UTF-8"' } } });
});

it('a browser gets a cookie and the same page once more, with its whole query, on the same address', () => {
  const said = visit({ uri: '//elsewhere.example/a%20b', querystring: { a: { value: '1', multiValue: [{ value: '1' }, { value: '2' }] }, 'b%20c': { value: 'x%26y' }, d: { value: '' } }, headers: { ...opensAPage, authorization: basic(PASSWORD) } });
  expect([said.statusCode, said.headers.location.value, said.headers['cache-control'].value]).toEqual([302, 'https://beta.koott.in//elsewhere.example/a%20b?a=1&a=2&b%20c=x%26y&d', 'no-store']);
  expect(said.cookies[NAME].attributes).toBe('Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=2592000');
  expect(JSON.stringify(said)).not.toContain(fingerprintOf(PASSWORD));
});

it('with the cookie everything passes, with the site\'s own sign-in and without the cookie itself', () => {
  const bearer = { value: 'Bearer own' };
  const said = visit({ method: 'POST', uri: '/api/x', cookies: { [NAME]: { value: cookieFrom() }, other: { value: '1' } }, headers: { authorization: bearer } });
  expect([said.statusCode, said.uri, said.cookies, said.headers.authorization]).toEqual([undefined, '/api/x', { other: { value: '1' } }, bearer]);
});

it.each([['a program', { method: 'GET' }], ['a page\'s own call', { method: 'GET', headers: { 'sec-fetch-mode': { value: 'cors' } } }], ['a form', { method: 'POST', headers: opensAPage }]])('%s with the password passes at once, and the site never sees it', (_, request) => {
  const said = visit({ ...request, headers: { ...request.headers, authorization: basic(PASSWORD) } });
  expect([said.statusCode, said.uri, said.headers.authorization]).toEqual([undefined, '/', undefined]);
});

it('"read again" has a secret of its own and passes', () => expect(visit({ method: 'POST', uri: '/api/revalidate' }).statusCode).toBeUndefined());

it('until somebody gives a password, nobody gets in', () => {
  for (const p of ['', 'none', PASSWORD]) expect(visit({ headers: { authorization: basic(p) } }, 'none').statusCode).toBe(401);
  expect(visit({ cookies: { [NAME]: { value: 'none' } } }, 'none').statusCode).toBe(401);
});

it('the fingerprint is made from a pipe, and nothing is printed for an empty one', () => {
  const file = path.join(__dirname, '../deploy/release/site-password.js');
  expect(execFileSync(process.execPath, [file], { input: `${PASSWORD}\n`, encoding: 'utf8' })).toBe(`${fingerprintOf(PASSWORD)}\n`);
  const none = spawnSync(process.execPath, [file], { input: '\n', encoding: 'utf8' });
  expect([none.status, none.stdout]).toEqual([1, '']);
});
