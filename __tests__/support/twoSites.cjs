/**
 * Two made-up addresses for the tests of parallel AWS story 8.1 (utils/sites.js).
 *
 *   ENV                    the settings that go with the list
 *   ask(srv, method, path, { at, origin, cookie, bearer, body, headers })
 *                          a request as a browser sends it to MAIN's or PORTAL's API: its Host and,
 *                          unless `origin: null`, the page's Origin
 *   insideFor(site, more)  the headers of a call of the site's own server for that site
 *   cookiesOf(res)         { name: value } of the answer's Set-Cookie
 */
const request = require('supertest');

const MAIN = Object.freeze({ site: 'https://www.one.example', api: 'https://api.one.example', cookie: 'one.example', host: 'api.one.example' });
const PORTAL = Object.freeze({ site: 'https://two.example', api: 'https://api.two.example', cookie: 'two.example', host: 'api.two.example' });
const LIST = [['main', MAIN], ['portal', PORTAL]].map(([role, s]) => `${role} ${s.site} ${s.api} ${s.cookie}`).join(', ');
const KEY = 'made-up-key-of-the-site-0123456789-abcdef';
const ENV = Object.freeze({ SITE_ADDRESSES: LIST, SITE_CALL_SECRET: KEY, FRONTEND_URL: MAIN.site, ALLOWED_ORIGINS: 'https://old.example' });

let n = 0;
/** An address of its own for each request, so no test spends another's limits. */
const nextIp = () => { n += 1; return `198.51.${100 + Math.floor(n / 250)}.${n % 250}`; };

function ask(srv, method, path, { at = MAIN, origin = at.site, cookie, bearer, body, headers = {} } = {}) {
  const r = request(srv)[method](path).set('Host', at.host).set('X-Forwarded-For', nextIp());
  if (origin) r.set('Origin', origin);
  if (cookie) r.set('Cookie', cookie);
  if (bearer) r.set('Authorization', `Bearer ${bearer}`);
  r.set(headers);
  return body === undefined ? r : r.send(body);
}
const insideFor = (site, more = {}) => ({ Host: '10.0.3.17:5001', 'x-koott-site': site.site, 'x-koott-site-key': KEY, ...more });
const setCookies = (res) => [].concat(res.headers['set-cookie'] || []);
const cookiesOf = (res) => Object.fromEntries(setCookies(res).map((line) => { const [pair] = line.split(';'); const at = pair.indexOf('='); return [pair.slice(0, at), pair.slice(at + 1)]; }));

module.exports = { MAIN, PORTAL, LIST, KEY, ENV, ask, insideFor, setCookies, cookiesOf };
