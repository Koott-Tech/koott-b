/**
 * Who is shown on koott.in (story 2.4; psychologists.shown_on_site, migration 0068):
 *   - the mark alone decides the public answers; is_active decides sign-in and booking;
 *   - a therapist who is not shown is answered exactly as one who does not exist, at every public
 *     address, unless staff or one of their own clients asks, signed in;
 *   - GET /api/clients/therapists/:key gives a client their own therapist, shown or not;
 *   - scripts/shown-therapists.js and 0068 name everyone who has a live page.
 * The real server.js app on the in-memory fake Supabase. No network.
 */
jest.mock('dotenv', () => ({ config: () => ({ parsed: {} }) }));
jest.setTimeout(30000);
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
jest.mock('../utils/securityNotifications', () => require('./support/fakeSupabase.cjs').stubModule());

const fs = require('fs');
const path = require('path');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const fake = require('./support/fakeSupabase.cjs');
const { loadServer, listen, close } = require('./support/serverApp.cjs');

const app = loadServer(require);
let srv;
beforeAll(async () => {
  ['log', 'warn', 'error'].forEach((k) => jest.spyOn(console, k).mockImplementation(() => {}));
  srv = await listen(app);
});
afterAll(() => { jest.restoreAllMocks(); return close(srv); });

const { globalCache } = require('../utils/cache');

const id = (n) => `02040000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const T = { shown: id(1), off: id(2), hidden: id(3), gone: id(4), assessment: id(5) };
const U = { ops: id(10), withSession: id(11), withPack: id(12), withOldPack: id(13), withRefundedPack: id(14), nobody: id(15) };
const C = { withSession: id(21), withPack: id(22), withOldPack: id(23), withRefundedPack: id(24), nobody: id(25) };
const UNKNOWN = id(99);

const therapist = (pid, over) => ({
  id: pid, first_name: 'Test', last_name: 'Shown', email: `t${pid.slice(-2)}@e2e.test`, phone: '+910000000002', designation: 'Psychologist',
  individual_session_price: 1500, is_active: true, shown_on_site: true, slug: null, created_at: '2026-12-01T00:00:00Z', ...over,
});

beforeEach(() => {
  globalCache.clear();
  fake.reset({
    users: [{ id: U.ops, email: 'ops-24@e2e.test', role: 'operations', is_active: true },
      ...Object.keys(C).map((k) => ({ id: U[k], email: `${k.toLowerCase()}-24@e2e.test`, role: 'client', is_active: true }))],
    clients: Object.keys(C).map((k) => ({ id: C[k], user_id: U[k], first_name: 'Client', last_name: k })),
    psychologists: [
      therapist(T.shown, { slug: 'test-shown' }),
      therapist(T.off, { last_name: 'Off', slug: 'test-off', is_active: false }),
      therapist(T.hidden, { last_name: 'Hidden', shown_on_site: false }),
      therapist(T.gone, { last_name: 'Gone', shown_on_site: false, is_active: false }),
      therapist(T.assessment, { email: 'assessment.koott@gmail.com', shown_on_site: false }),
    ],
    packages: [T.shown, T.hidden].map((t, i) => ({ id: id(40 + i), psychologist_id: t, package_type: 'package_3', session_count: 3, price: 4000, name: '3 sessions', is_active: true })),
    client_packages: [
      { id: id(50), client_id: C.withPack, psychologist_id: T.hidden, package_id: id(41), status: 'active' },
      { id: id(51), client_id: C.withOldPack, psychologist_id: null, package_id: id(41), status: null }, // as copied from the old system
      { id: id(52), client_id: C.withRefundedPack, psychologist_id: T.hidden, package_id: id(41), status: 'refunded' },
    ],
    sessions: [
      { id: id(60), client_id: C.withSession, psychologist_id: T.hidden, status: 'completed', scheduled_date: '2026-11-01', scheduled_time: '10:00:00' },
      { id: id(61), client_id: C.withSession, psychologist_id: T.gone, status: 'completed', scheduled_date: '2026-10-01', scheduled_time: '10:00:00' },
    ],
  });
});

let ip = 0;
function call(address, who) {
  const r = request(srv).get(address).set('X-Forwarded-For', `198.51.100.${(ip += 1) % 250}`).set('Origin', 'http://localhost:3000');
  if (!who) return r;
  const role = who === 'ops' ? 'operations' : 'client';
  return r.set('Authorization', `Bearer ${jwt.sign({ userId: U[who], role, iat_ms: Date.now(), jti: `${who}-24` }, process.env.JWT_SECRET, { algorithm: 'HS256', expiresIn: '1h' })}`);
}
const PUBLIC_BY_ID = [
  (t) => `/api/public/psychologists/${t}/details`,
  (t) => `/api/public/psychologists/${t}/packages`,
  (t) => `/api/availability/psychologist/${t}?startDate=2027-01-04&endDate=2027-01-05`,
  (t) => `/api/availability/psychologist/${t}/range?startDate=2027-01-04&endDate=2027-01-05`,
  (t) => `/api/availability/psychologist/${t}/working-hours`,
  (t) => `/api/availability/public/psychologist/${t}/slots?date=2027-01-04`,
  (t) => `/api/availability/public/psychologist/${t}?startDate=2027-01-04&endDate=2027-01-05`,
];

describe('the mark alone decides the public answers', () => {
  it('the list has whoever is shown, also when switched off, and says who can be booked', async () => {
    const { body } = await call('/api/public/psychologists');
    expect(body.data.psychologists.map((p) => [p.id, p.bookable]).sort()).toEqual([[T.shown, true], [T.off, false]]);
  });

  it('the listing order has the same people', async () => {
    const { body } = await call('/api/public/psychologists/order?list=default');
    expect(body.data.order.map((o) => o.id).sort()).toEqual([T.shown, T.off]);
  });

  it.each(PUBLIC_BY_ID.map((f) => [f(':id'), f]))('%s: a hidden therapist is answered as an unknown id', async (_, address) => {
    const [hidden, unknown, stranger] = [await call(address(T.hidden)), await call(address(UNKNOWN)), await call(address(T.hidden), 'nobody')];
    expect(unknown.status).toBe(404);
    expect([hidden.status, hidden.body]).toEqual([unknown.status, unknown.body]);
    expect([stranger.status, stranger.body]).toEqual([unknown.status, unknown.body]);
    expect((await call(address(T.shown))).status).not.toBe(404);
  });

  it('a signed-in stranger cannot tell from the packages either', async () => {
    const address = (t) => `/api/clients/psychologists/${t}/packages`;
    const [hidden, unknown] = [await call(address(T.hidden), 'nobody'), await call(address(UNKNOWN), 'nobody')];
    expect([hidden.status, hidden.body]).toEqual([404, unknown.body]);
    expect((await call(address(T.hidden), 'withPack')).body.data.packages).toHaveLength(1);
  });

  it.each([
    ['/get', 'start_date=2027-01-04&end_date=2027-01-05'], ['/time-slots', 'date=2027-01-04'], ['/google-calendar-busy-times', 'start_date=2027-01-04&end_date=2027-01-05'],
  ])('availability-controller%s: signed in, a hidden therapist is unknown but to their own clients and staff', async (at, rest) => {
    const address = (t) => `/api/availability-controller${at}?psychologist_id=${t}&${rest}`;
    const [hidden, unknown] = [await call(address(T.hidden), 'nobody'), await call(address(UNKNOWN), 'nobody')];
    expect(unknown.status).toBe(404);
    expect([hidden.status, hidden.body]).toEqual([404, unknown.body]);
    for (const [who, t] of [['withPack', T.hidden], ['withSession', T.hidden], ['ops', T.hidden], ['nobody', T.shown]]) {
      // eslint-disable-next-line no-await-in-loop
      const res = await call(address(t), who);
      expect(res.body).not.toEqual(unknown.body);
      expect(res.status).toBe(at === '/google-calendar-busy-times' ? 400 : 200); // 400: no calendar is connected
      if (t === T.hidden) expect(res.headers['cache-control']).toBe('private, no-store');
    }
    expect((await call(`/api/availability-controller${at}?${rest}`, 'nobody')).status).toBe(400);
    expect((await call(address(T.shown))).status).toBe(401);
    expect((await call(address(T.hidden).replace('psychologist_id=', 'psychologist_id[]='), 'nobody')).status).toBe(400);
  });

  it('the free-assessment account still answers its times', async () => {
    expect((await call(PUBLIC_BY_ID[4](T.assessment))).status).not.toBe(404);
  });

  it('what a client or staff may see is not kept for the next visitor', async () => {
    const address = PUBLIC_BY_ID[1](T.hidden);
    for (const who of ['withPack', 'ops']) {
      // eslint-disable-next-line no-await-in-loop
      const res = await call(address, who);
      expect(res.status).toBe(200);
      expect(res.body.data.packages).toHaveLength(1);
      expect(res.headers['cache-control']).toBe('private, no-store');
    }
    expect((await call(address)).status).toBe(404);
  });
});

describe('GET /api/clients/therapists/:key', () => {
  it.each([['withSession'], ['withPack'], ['withOldPack']])('%s: opens their hidden therapist, by id or by name', async (who) => {
    for (const key of [T.hidden, 'test-hidden', 'Test-Hidden']) {
      // eslint-disable-next-line no-await-in-loop
      const res = await call(`/api/clients/therapists/${key}`, who);
      expect(res.status).toBe(200);
      expect(res.body.data.psychologist).toMatchObject({ id: T.hidden, name: 'Test Hidden', shown_on_site: false, bookable: false, can_use_paid: true });
      ['email', 'phone', 'is_active', 'user_id'].forEach((k) => expect(res.body.data.psychologist).not.toHaveProperty(k));
      expect(res.headers['cache-control']).toBe('private, no-store');
    }
  });

  it('someone with a stored address is found by it and by their name; a name that fits two is nobody', async () => {
    const person = (t) => fake.table('psychologists').find((p) => p.id === t);
    const opened = async (key) => { const res = await call(`/api/clients/therapists/${key}`, 'withSession'); return res.status === 200 ? res.body.data.psychologist.id : res.status; };
    person(T.hidden).slug = 'stored-address';
    expect([await opened('stored-address'), await opened('test-hidden')]).toEqual([T.hidden, T.hidden]);
    person(T.gone).last_name = 'Hidden';
    expect([await opened('test-hidden'), await opened(T.gone), await opened('stored-address')]).toEqual([404, T.gone, T.hidden]);
    person(T.gone).slug = 'test-hidden'; // a stored address wins over somebody else's name
    expect(await opened('test-hidden')).toBe(T.gone);
  });

  it('has the by-slug answer\'s fields and two more', async () => {
    const [own, slug] = [await call(`/api/clients/therapists/${T.hidden}`, 'withPack'), await call('/api/public/psychologists/by-slug/test-shown')];
    expect(Object.keys(own.body.data.psychologist).sort()).toEqual([...Object.keys(slug.body.data.psychologist), 'can_use_paid', 'shown_on_site'].sort());
  });

  it('someone hidden who stopped working can be looked at, and nothing booked', async () => {
    const res = await call(`/api/clients/therapists/${T.gone}`, 'withSession');
    expect(res.body.data.psychologist).toMatchObject({ bookable: false, can_use_paid: false });
  });

  it('anyone else gets the answer for nobody; without a sign-in, 401', async () => {
    const unknown = await call(`/api/clients/therapists/${UNKNOWN}`, 'nobody');
    expect(unknown.status).toBe(404);
    for (const [who, key] of [['nobody', T.hidden], ['nobody', 'test-hidden'], ['withRefundedPack', T.hidden], ['withPack', T.gone]]) {
      // eslint-disable-next-line no-await-in-loop
      const res = await call(`/api/clients/therapists/${key}`, who);
      expect([res.status, res.body]).toEqual([404, unknown.body]);
    }
    expect((await call(`/api/clients/therapists/${T.hidden}`)).status).toBe(401);
  });
});

describe('booking', () => {
  const { checkBookableTherapist } = require('../utils/bookableTherapist');

  it('a new booking needs someone shown and working; what is paid for needs only someone working', async () => {
    const ok = async (t, opts) => (await checkBookableTherapist(t, opts)).ok;
    expect(await Promise.all([ok(T.shown), ok(T.hidden), ok(T.off), ok(T.assessment)])).toEqual([true, false, false, true]);
    expect(await Promise.all([ok(T.hidden, { paid: 'package' }), ok(T.gone, { paid: 'package' })])).toEqual([true, false]);
  });

  it('the refusal for a hidden therapist is the one for nobody', async () => {
    expect(await checkBookableTherapist(T.hidden)).toEqual(await checkBookableTherapist(UNKNOWN));
  });

  it('a hidden therapist is not in the signed-in client\'s list of therapists', async () => {
    const { body } = await call('/api/clients/psychologists', 'nobody');
    expect(body.data.map((p) => p.id)).toEqual([T.shown, T.off]);
  });
});

describe('who is marked', () => {
  const live = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'live-therapists-2026-12-09.json'), 'utf8')).therapists.map((t) => t.slug).sort();
  const sql = fs.readFileSync(path.join(__dirname, '..', 'supabase', 'migrations', '0068_psychologists_shown_on_site.sql'), 'utf8');

  it('0068 marks exactly the live addresses, the three switched-off people with them', () => {
    const named = [...sql.slice(sql.indexOf('slug in ('), sql.indexOf('end $$')).matchAll(/'([^']+)'/g)].map((m) => m[1]).sort();
    expect(named).toEqual(live);
    expect(named).toEqual(expect.arrayContaining(['madhuri-anil-pawar', 'neeraja-s-mahesh', 'renima-k-prema-1']));
  });

  /** A database with these rows of psychologists, for scripts/shown-therapists.js. */
  const databaseOf = (rows) => class {
    async connect() {} async end() {} on() {}
    async query(text, values) {
      if (/update public\.psychologists/.test(text)) {
        const hit = rows.filter((r) => values[0].includes(r.slug) && !r.shown_on_site);
        hit.forEach((r) => { r.shown_on_site = true; });
        return { rows: hit };
      }
      if (/count\(\*\)::int as hidden/.test(text)) return { rows: [{ hidden: rows.filter((r) => !r.shown_on_site).length }] };
      if (/where shown_on_site/.test(text)) return { rows: rows.filter((r) => r.shown_on_site) };
      return { rows: [{ locked: true, there: true, yes: true }] };
    }
  };
  const go = async (rows, argv = []) => {
    const lines = [];
    const code = await require('../scripts/shown-therapists').run({ argv, env: { DATABASE_URL: 'postgresql://u:p@127.0.0.1:1/x' }, Client: databaseOf(rows), out: (l) => lines.push(l) });
    return { code, text: lines.join('\n') };
  };
  const everyone = () => live.map((slug, i) => ({ id: id(200 + i), slug, shown_on_site: true, email: 'private@e2e.test' }));

  it('the check passes when the marks are the live pages', async () => {
    expect(await go(everyone())).toEqual({ code: 0, text: expect.stringMatching(/35 live pages, 35 therapists shown, 0 hidden\. They match\./) });
  });

  it('it stops on a live page without a mark, and on a mark without a page', async () => {
    const rows = everyone();
    rows[0].shown_on_site = false;
    rows.push({ id: id(300), slug: null, shown_on_site: true, email: 'private@e2e.test' });
    const { code, text } = await go(rows);
    expect(code).toBe(1);
    expect(text).toContain(`live, not shown here: ${live[0]}`);
    expect(text).toContain(`therapist ${id(300)}, who has no address`);
    expect(text).not.toContain('private@');
  });

  it('--mark marks whoever has a page and nobody else', async () => {
    const rows = everyone().map((r) => ({ ...r, shown_on_site: false }));
    rows.push({ id: id(301), slug: 'not-live', shown_on_site: false });
    expect((await go(rows, ['--mark'])).code).toBe(0);
    expect(rows.at(-1).shown_on_site).toBe(false);
  });
});
