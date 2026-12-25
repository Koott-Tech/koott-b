/**
 * Story 5.9, criterion 4: while 20 requests with the longest text allowed go to each public form one
 * after another, /health is asked every 50 ms, and none of its answers takes over 100 ms.
 *
 * Then the requests that work on a password, which passes every check and is hashed: twenty one after
 * another, and twenty at once.
 *
 * The real server.js on the in-memory database. A form gets nearly 100 KB in the text fields it reads
 * (an assessment as much as its own limit), made of the signs that patterns stop at. A slow pattern is slow at every try and a busy machine is
 * not, so a form that goes over is asked once more.
 */
jest.mock('dotenv', () => ({ config: () => ({ parsed: {} }) }));
jest.setTimeout(120000);
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
const stub = () => require('./support/fakeSupabase.cjs').stubModule();
jest.mock('../utils/emailService', () => stub());
jest.mock('../utils/whatsapp', () => stub());
jest.mock('../utils/securityNotifications', () => stub());

const http = require('http');
const request = require('supertest');
const fake = require('./support/fakeSupabase.cjs');
const { loadServer, listen, close } = require('./support/serverApp.cjs');
const { PLACES, seed } = require('./support/emailPlaces.cjs');
const { fill } = require('./support/slowPatterns.cjs');
const passwordPlaces = require('./support/passwordPlaces.cjs');

const KB = 1024;
const scale = (n) => Object.fromEntries(Array.from({ length: n }, (_, i) => [i + 1, 1]));
const ANSWERS = { 'big-five': () => scale(44), 'dass-21': () => scale(21), 'kalyana-raman': () => Array.from({ length: 10 }, () => ['a', 'b', 'c']) };
let keys = 0;
const assessment = (slug) => ({
  request_key: `00000000-0000-4000-8000-${String(keys += 1).padStart(12, '0')}`,
  name: 'Test Person', email: 'person@example.test', phone: '9876543210', dob: '1990-05-03', sex: 'Other',
  consent: { agreed: true, agreedAt: '2026-12-22T10:00:00.000Z' }, answers: ANSWERS[slug](), ...(slug === 'kalyana-raman' ? { partner: 'A' } : {}),
});
/** In turn: every field of the person long, then one answer; the third is the longest that is stored. */
const longAssessment = (slug, max) => (i) => {
  const body = assessment(slug);
  const long = SIGNS[i % SIGNS.length];
  const room = max - KB - Buffer.byteLength(JSON.stringify(body));
  if (i % 3 === 0) ['name', 'email', 'phone', 'dob', 'sex'].forEach((k) => { body[k] = long(Math.floor(room / 5)); });
  else if (i % 3 === 1) body.answers = Array.isArray(body.answers) ? [[long(room), 'b', 'c'], ...body.answers.slice(1)] : { ...body.answers, 1: long(room) };
  else if (Array.isArray(body.answers)) body.answers = body.answers.map((three) => three.map(() => long(5000)));
  return body;
};
const ASSESSMENTS = Object.fromEntries(Object.entries({ 'big-five': 16 * KB, 'dass-21': 16 * KB, 'kalyana-raman': 512 * KB })
  .map(([slug, max]) => [`assessment ${slug}`, { path: `/api/assessment-reports/${slug}`, long: longAssessment(slug, max), statuses: [200, 400] }]));

const FORMS = {
  ...Object.fromEntries(Object.entries(PLACES).filter(([, p]) => !p.role)),
  'visit counter': { path: '/api/analytics/events', body: () => ({ events: [{ name: 'page_view', url: 'x', referrer: 'x', props: { a: 'x' } }], visitor_id: 'x', session_id: 'x' }) },
  'forgotten password': { path: '/api/auth/forgot-password', body: (email) => ({ email }) },
  'sign in with Google': { path: '/api/auth/google-login', body: () => ({ credential: 'x', access_token: 'x' }) },
  'check of a phone number': { path: '/api/phone-verification/send', body: () => ({ phone: 'x', countryCode: 'x' }) },
  // The code first: it is the one field that is long while the number is a right one.
  'code of a phone number': { path: '/api/phone-verification/verify', body: () => ({ code: 'x', phone: '9876543210', psychologistId: 'x' }), statuses: [400] },
  ...ASSESSMENTS,
};
/** Long everywhere: the form's own fields, and the free text such forms have. */
const FREE_TEXT = ['message', 'notes', 'cover_note', 'background', 'source', 'page'];
const SIGNS = [(n) => `m@${fill('.', n - 3)}@`, (n) => fill('1 ', n), (n) => fill('<', n), (n) => `a${fill(' ', n - 2)}a`];
const longBody = (form, i) => {
  if (form.long) return form.long(i);
  const body = form.body('m@example.com');
  // The address takes all of it, with the rest as a visitor fills it in; or every field has a share.
  const only = i % 3 === 0 ? ['email', ...Object.keys(body)].find((k) => typeof body[k] === 'string') : null;
  FREE_TEXT.forEach((k) => { if (!(k in body) && !only) body[k] = 'x'; });
  const fields = only ? [only] : Object.keys(body).filter((k) => typeof body[k] === 'string');
  const text = SIGNS[i % SIGNS.length](Math.floor(95000 / fields.length));
  fields.forEach((k) => { body[k] = text; });
  return body;
};

let srv;
beforeAll(async () => {
  ['log', 'warn', 'error', 'info'].forEach((m) => jest.spyOn(console, m).mockImplementation(() => {}));
  srv = await listen(loadServer(require));
});
afterAll(async () => { srv.closeAllConnections(); await close(srv); jest.restoreAllMocks(); });

/** Asks /health every 50 ms until stop(); the times from when each was due to its answer. */
function askHealth() {
  const answers = [];
  const agent = new http.Agent({ keepAlive: true });
  let last = performance.now();
  const timer = setInterval(() => {
    // A held-up process also starts late. Due is 50 ms after the last start, so that the timer's own
    // small delays do not add up over a long round.
    const now = performance.now();
    const from = Math.min(last + 50, now);
    last = now;
    answers.push(new Promise((resolve, reject) => {
      http.get({ host: '127.0.0.1', port: srv.address().port, path: '/health', agent }, (res) => {
        res.resume();
        res.on('end', () => resolve({ status: res.statusCode, ms: performance.now() - from }));
      }).on('error', reject);
    }));
  }, 50);
  return async () => { clearInterval(timer); const all = await Promise.all(answers); agent.destroy(); return all; };
}

const worst = {};
async function round(form) {
  fake.reset(seed());
  const stop = askHealth();
  const statuses = [];
  for (let i = 0; i < 20; i += 1) {
    const res = await request(srv).post(form.path).set('Origin', 'http://localhost:3000').set('User-Agent', `health-${i}`)
      .set('X-Forwarded-For', `198.51.100.${i + 1}`).send(longBody(form, i));
    statuses.push(res.status);
  }
  await new Promise((r) => { setTimeout(r, 120); });
  const all = await stop();
  expect(all.every((a) => a.status === 200)).toBe(true);
  expect(all.length).toBeGreaterThan(1);
  return { ms: Math.max(...all.map((a) => a.ms)), statuses };
}

it.each(Object.entries(FORMS))('%s', async (name, form) => {
  let { ms, statuses } = await round(form);
  if (ms > 100) ({ ms, statuses } = await round(form));
  worst[name] = Math.round(ms);
  expect(statuses.filter((s) => s >= 500)).toEqual([]);
  // Read by the form itself, not turned away before it (too large, too many); each kind of answer came.
  if (form.statuses) expect([...new Set(statuses)].sort()).toEqual(form.statuses);
  expect(ms).toBeLessThanOrEqual(100);
});

describe('a password', () => {
  async function roundOf(place) {
    fake.reset(passwordPlaces.seed());
    const ask = (i) => passwordPlaces.ask(request, srv, place, i).then((r) => r.status);
    const stop = askHealth();
    const statuses = [];
    for (let i = 0; i < 5; i += 1) statuses.push(await ask(i));
    statuses.push(...await Promise.all(Array.from({ length: 20 }, (_, i) => ask(10 + i))));
    const all = await stop();
    expect(all.length).toBeGreaterThan(10);
    return { ms: Math.max(...all.map((a) => a.ms)), statuses };
  }

  it.each(['sign-in of a client', 'sign-in of a therapist', 'sign-in with a wrong password', 'sign-up', 'password reset with a code',
    'account after a verified phone', 'notes password: open the notes', 'notes password: change'])('%s', async (name) => {
    let { ms, statuses } = await roundOf(passwordPlaces.PLACES[name]);
    if (ms > 100) ({ ms, statuses } = await roundOf(passwordPlaces.PLACES[name]));
    worst[name] = Math.round(ms);
    const right = { 'sign-in with a wrong password': [401, 423, 429], 'notes password: open the notes': [200, 429] }[name] || [200, 201];
    expect(statuses.filter((s) => !right.includes(s))).toEqual([]);
    expect(right).toContain(statuses[0]);
    expect(ms).toBeLessThanOrEqual(100);
  });
});

it('the check sees a request that holds the process', async () => {
  const stop = askHealth();
  await new Promise((r) => { setTimeout(r, 60); });
  const until = performance.now() + 200;
  while (performance.now() < until); // what a slow pattern does
  await new Promise((r) => { setTimeout(r, 60); });
  expect(Math.max(...(await stop()).map((a) => a.ms))).toBeGreaterThan(100);
  if (process.env.SHOW) process.stdout.write(`${JSON.stringify(worst)}\n`);
});
