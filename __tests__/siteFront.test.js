/** @jest-environment node */
/**
 * The site is told to draw its pages again at CloudFront's own name (utils/siteFront.js, utils/revalidate.js):
 * before the web addresses move the site's name leads to the old site, which may not get the secret.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const https = require('https');
const http = require('http');
const { execFileSync } = require('child_process');
const { isFront, callFront } = require('../utils/siteFront');

const SECRET = 'made-up-secret';
const HOOK = 'https://www.koott.test/api/revalidate';
const FRONT = 'd0madeup0000.cloudfront.net';

it.each([
  [FRONT, true], ['www.koott.test', false], [`https://${FRONT}`, false], [`${FRONT}.other.test`, false], ['a.b.cloudfront.net', false],
  ['cloudfront.net', false], [`${FRONT}/x`, false], ['', false], [undefined, false],
])('CloudFront\'s own name? %s: %s', (name, is) => { expect(isFront(name)).toBe(is); });

describe('the call', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'koott-front-'));
  const [key, cert] = [path.join(dir, 'key.pem'), path.join(dir, 'cert.pem')];
  const seen = []; let server; let answer;
  beforeAll(async () => {
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-keyout', key, '-out', cert, '-subj', '/CN=www.koott.test', '-addext', 'subjectAltName=DNS:www.koott.test'], { stdio: 'ignore' });
    server = https.createServer({ key: fs.readFileSync(key), cert: fs.readFileSync(cert) }, (req, res) => {
      let body = ''; req.on('data', (d) => { body += d; }).on('end', () => { seen.push({ method: req.method, url: req.url, headers: req.headers, body }); answer(res); });
    });
    await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
  });
  afterAll(async () => { await new Promise((r) => { server.close(r); }); fs.rmSync(dir, { recursive: true, force: true }); });
  beforeEach(() => { seen.length = 0; answer = (res) => res.end('ok'); });
  const call = (address, more = {}) => callFront({ front: '127.0.0.1', address, method: 'POST', headers: { 'x-revalidate-secret': SECRET }, timeoutMs: 3000, port: server.address().port, ca: fs.readFileSync(cert), ...more });

  it('goes to the front, under the site\'s name', async () => {
    expect(await call(HOOK, { body: '{"tags":["blog"]}' })).toEqual({ status: 200, text: 'ok' });
    expect(seen).toEqual([{ method: 'POST', url: '/api/revalidate', headers: expect.objectContaining({ host: 'www.koott.test', 'x-revalidate-secret': SECRET, 'content-length': '17' }), body: '{"tags":["blog"]}' }]);
  });
  it('sends nothing to one whose certificate is for another name', async () => {
    await expect(call('https://other.koott.test/api/revalidate')).rejects.toThrow();
    expect(seen).toEqual([]);
  });
  it('sends nothing to one whose certificate nobody signed', async () => {
    await expect(call(HOOK, { ca: undefined })).rejects.toThrow();
    expect(seen).toEqual([]);
  });
  it('follows no redirect', async () => {
    answer = (res) => res.writeHead(308, { location: 'https://www.koott.test/elsewhere' }).end();
    expect((await call(HOOK)).status).toBe(308);
    expect(seen).toHaveLength(1);
  });
});

describe('revalidateTags and refresh', () => {
  const NAMES = ['KOOTT_ENV', 'SITE_FRONT', 'FRONTEND_REVALIDATE_URL', 'FRONTEND_REVALIDATE_SECRET', 'DATABASE_URL'];
  const before = Object.fromEntries(NAMES.map((n) => [n, process.env[n]]));
  const put = (values) => NAMES.forEach((n) => { if (values[n] === undefined) delete process.env[n]; else process.env[n] = values[n]; });
  const realFetch = global.fetch;
  let atFront; let direct; let load;
  beforeEach(() => {
    jest.resetModules();
    atFront = []; direct = jest.fn(async () => ({ ok: true, status: 200 }));
    global.fetch = direct;
    jest.doMock('../utils/siteFront', () => ({ ...jest.requireActual('../utils/siteFront'), callFront: async (x) => { atFront.push(x); return { status: 200, text: '' }; } }));
    load = () => require('../utils/revalidate');
  });
  afterEach(() => { put(before); global.fetch = realFetch; jest.dontMock('../utils/siteFront'); });
  const set = (KOOTT_ENV, SITE_FRONT) => put({ KOOTT_ENV, SITE_FRONT, FRONTEND_REVALIDATE_URL: HOOK, FRONTEND_REVALIDATE_SECRET: SECRET });

  it.each(['production', 'staging'])('%s with the front: there, and nothing to the site\'s own address', async (environment) => {
    set(environment, FRONT);
    expect(await load().revalidateTags(['blog'])).toEqual({ status: 200 });
    expect(atFront).toEqual([expect.objectContaining({ front: FRONT, address: HOOK, method: 'POST', body: '{"tags":["blog"]}' })]);
    expect(direct).not.toHaveBeenCalled();
  });
  it.each([['production', undefined], ['production', 'www.koott.test'], ['staging', 'www.koott.test']])('%s with %s as the front: nothing is sent, and it says so', async (environment, front) => {
    set(environment, front);
    const { revalidateTags, NO_FRONT } = load();
    expect(await revalidateTags(['blog'])).toEqual({ skipped: true, reason: NO_FRONT });
    expect(await revalidateTags()).toEqual({ skipped: true, reason: NO_FRONT });
    const r = await require('../scripts/release-task').refresh();
    expect(r).toEqual({ ok: false, said: expect.stringContaining('Store the output SiteAddress of the stack front as release/site-front') });
    expect([atFront, direct.mock.calls]).toEqual([[], []]);
  });
  it.each([[undefined, 'production'], ['prod', 'production'], ['prod', 'test'], [undefined, undefined]])('KOOTT_ENV %s with NODE_ENV %s and no front: nothing is sent', async (environment, node) => {
    const was = process.env.NODE_ENV;
    const { revalidateTags, NO_FRONT } = load();
    set(environment, undefined);
    if (node) process.env.NODE_ENV = node; else delete process.env.NODE_ENV;
    try { expect(await revalidateTags(['blog'])).toEqual({ skipped: true, reason: NO_FRONT }); } finally { process.env.NODE_ENV = was; }
    expect([atFront, direct.mock.calls]).toEqual([[], []]);
  });
  it('elsewhere without a front: the address as it stands', async () => {
    set('local', undefined);
    expect(await load().revalidateTags(['blog'])).toEqual({ status: 200 });
    expect(direct).toHaveBeenCalledWith(HOOK, expect.objectContaining({ redirect: 'manual' }));
  });
  it('a redirect of the plain address is refused, and never gets the secret', async () => {
    const got = [];
    const listen = (fn) => new Promise((r) => { const s = http.createServer(fn).listen(0, '127.0.0.1', () => r(s)); });
    const there = await listen((req, res) => { got.push(req.headers['x-revalidate-secret']); res.end(); });
    const here = await listen((req, res) => res.writeHead(307, { location: `http://127.0.0.1:${there.address().port}/` }).end());
    global.fetch = realFetch;
    set('local', undefined); process.env.FRONTEND_REVALIDATE_URL = `http://127.0.0.1:${here.address().port}/api/revalidate`;
    expect(await load().revalidateTags(['blog'])).toEqual({ status: 307 });
    expect(got).toEqual([]);
    here.close(); there.close();
  });
});

describe('callHook: the API is told of a changed therapist list', () => {
  const ROW = { url: 'https://api.koott.test/api/internal/listing-changed', secret: SECRET };
  const NAMES = ['KOOTT_ENV', 'API_FRONT'];
  const before = Object.fromEntries(NAMES.map((n) => [n, process.env[n]]));
  const put = (values) => NAMES.forEach((n) => { if (values[n] === undefined) delete process.env[n]; else process.env[n] = values[n]; });
  const realFetch = global.fetch;
  let atFront; let answers; let load;
  beforeEach(() => {
    jest.resetModules();
    atFront = []; answers = async () => ({ status: 202, text: '' });
    global.fetch = jest.fn(async () => ({ status: 202 }));
    jest.doMock('../utils/siteFront', () => ({ ...jest.requireActual('../utils/siteFront'), callFront: async (x) => { atFront.push(x); return answers(); } }));
    load = () => require('../utils/listingChanged');
  });
  afterEach(() => { put(before); global.fetch = realFetch; jest.dontMock('../utils/siteFront'); });

  it.each(['production', 'staging'])('%s with the front: there, under the name in the row, and nothing to that name itself', async (KOOTT_ENV) => {
    put({ KOOTT_ENV, API_FRONT: FRONT });
    expect(await load().callHook(ROW, { op: 'x' })).toBeNull();
    expect(atFront).toEqual([{ front: FRONT, address: ROW.url, method: 'POST', headers: { 'content-type': 'application/json', 'x-webhook-secret': SECRET }, body: '{"op":"x"}', timeoutMs: 5000 }]);
    expect(fetch).not.toHaveBeenCalled();
  });
  it('an answer that is not a yes, a redirect too, and nobody there: the reason, without address or secret', async () => {
    put({ KOOTT_ENV: 'production', API_FRONT: FRONT });
    const { callHook } = load();
    for (const status of [308, 401]) { answers = async () => ({ status, text: '' }); expect(await callHook(ROW, {})).toBe(`status ${status}`); }
    answers = async () => { throw new Error(`${ROW.url} ${SECRET}`); };
    expect(await callHook(ROW, {})).toBe('unreachable');
  });
  it.each([['production', undefined], ['production', 'api.koott.test'], ['staging', 'api.koott.test'], ['prod', undefined]])('%s with %s as the front: nothing is sent, and the job keeps its rows', async (KOOTT_ENV, API_FRONT) => {
    put({ KOOTT_ENV, API_FRONT });
    const { NO_API_FRONT } = load();
    jest.doMock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
    const fake = require('./support/fakeSupabase.cjs');
    fake.reset({ listing_changes: [{ id: 1, changed_at: new Date().toISOString() }], internal_webhooks: [{ name: 'listing_changed', ...ROW }] });
    expect(await require('../jobs/listingRefreshJob').runListingRefresh()).toEqual({ success: false, reason: NO_API_FRONT });
    expect([atFront, fetch.mock.calls, fake.rows('listing_changes').length]).toEqual([[], [], 1]);
    jest.dontMock('../config/supabase');
  });
  it('elsewhere without a front: the address as it stands, and no redirect followed', async () => {
    put({ KOOTT_ENV: 'local' });
    expect(await load().callHook(ROW, {})).toBeNull();
    expect(fetch).toHaveBeenCalledWith(ROW.url, expect.objectContaining({ redirect: 'manual', headers: expect.objectContaining({ 'x-webhook-secret': SECRET }) }));
  });
});
