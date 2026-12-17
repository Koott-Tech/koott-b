/**
 * Story 3.14 koott-b follow-up (H68): PUT /api/admin/psychologists/:id keeps a package's stored
 * package_type on update. Before, every package it was sent was rewritten to
 * `sessions > 1 ? package_<n> : individual`, so sending a couple or psychiatry pack back (for
 * example to set its validity) turned it into a plain therapy pack.
 *
 *   - couple, psychiatry and the odd Wix-era `package` rows keep their type round-trip;
 *   - plain `package_<n>` / `individual` rows are still typed from their session count (a pack
 *     whose count changes is retyped, as today);
 *   - new packages are typed as today.
 */

jest.mock('dotenv', () => ({ config: () => ({ parsed: {} }) }));
// eslint-disable-next-line global-require
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
// eslint-disable-next-line global-require
jest.mock('../utils/securityNotifications', () => require('./support/fakeSupabase.cjs').stubModule());

const request = require('supertest');
const jwt = require('jsonwebtoken');
const fake = require('./support/fakeSupabase.cjs');
const { loadServer, listen, close } = require('./support/serverApp.cjs');

const app = loadServer(require);
let srv;
beforeAll(async () => { srv = await listen(app); });
afterAll(async () => { await close(srv); });

const { globalCache } = require('../utils/cache');

const id = (n) => `03140068-0000-4000-8000-${String(n).padStart(12, '0')}`;
const ADMIN = id(1);
const THERAPIST = id(5);
const PKG = { couple: id(20), psychiatry: id(21), wix: id(22), plain: id(23), single: id(24) };

function seed() {
  fake.reset({
    users: [{ id: ADMIN, email: 'admin-h68@e2e.test', role: 'admin', is_active: true, name: 'Admin' }],
    psychologists: [{ id: THERAPIST, first_name: 'Tara', last_name: 'T', email: 't-h68@e2e.test', is_active: true, individual_session_price: 1500 }],
    packages: [
      { id: PKG.couple, psychologist_id: THERAPIST, package_type: 'couple_package_3', session_count: 3, price: 7000, name: 'Couple 3', validity_days: null },
      { id: PKG.psychiatry, psychologist_id: THERAPIST, package_type: 'psychiatry_15_package_3', session_count: 3, price: 3000, name: 'Psychiatry 3', validity_days: null },
      { id: PKG.wix, psychologist_id: THERAPIST, package_type: 'package', session_count: 4, price: 5000, name: 'Wix pack', validity_days: null },
      { id: PKG.plain, psychologist_id: THERAPIST, package_type: 'package_3', session_count: 3, price: 4000, name: '3 sessions', validity_days: null },
      { id: PKG.single, psychologist_id: THERAPIST, package_type: 'individual', session_count: 1, price: 1500, name: 'Single', validity_days: null },
    ],
    audit_logs: [],
  });
}
beforeEach(() => { globalCache.clear(); seed(); });

let token;
const tokenOf = () => {
  if (!token) token = jwt.sign({ userId: ADMIN, role: 'admin', iat_ms: Date.now(), jti: 'admin-h68' }, process.env.JWT_SECRET, { algorithm: 'HS256', expiresIn: '1h' });
  return token;
};
let ip = 0;
const put = (body) => request(srv)
  .put(`/api/admin/psychologists/${THERAPIST}`)
  .set('X-Forwarded-For', `198.51.100.${(ip += 1) % 250}`)
  .set('Origin', 'http://localhost:3000')
  .set('Authorization', `Bearer ${tokenOf()}`)
  .send(body);
const pkg = (pid) => fake.rows('packages').find((p) => p.id === pid);

describe('H68: PUT /api/admin/psychologists/:id keeps a package\'s stored type', () => {
  it('a couple pack sent back with a validity stays couple', async () => {
    const res = await put({ packages: [{ id: PKG.couple, name: 'Couple 3', price: 7000, sessions: 3, validity_days: 90 }] });
    expect(res.status).toBe(200);
    expect(pkg(PKG.couple)).toMatchObject({ package_type: 'couple_package_3', session_count: 3, price: 7000, validity_days: 90 });
  });

  it('a psychiatry pack sent back stays psychiatry', async () => {
    const res = await put({ packages: [{ id: PKG.psychiatry, name: 'Psychiatry 3', price: 3200, sessions: 3 }] });
    expect(res.status).toBe(200);
    expect(pkg(PKG.psychiatry)).toMatchObject({ package_type: 'psychiatry_15_package_3', price: 3200 });
  });

  it('a Wix-era `package` row stays `package`', async () => {
    const res = await put({ packages: [{ id: PKG.wix, name: 'Wix pack', price: 5000, sessions: 4 }] });
    expect(res.status).toBe(200);
    expect(pkg(PKG.wix).package_type).toBe('package');
  });

  it('the whole list round-trips: every stored type is unchanged', async () => {
    const before = fake.rows('packages').map((p) => [p.id, p.package_type]);
    const res = await put({
      packages: fake.rows('packages').map((p) => ({ id: p.id, name: p.name, price: p.price, sessions: p.session_count })),
    });
    expect(res.status).toBe(200);
    expect(fake.rows('packages').map((p) => [p.id, p.package_type])).toEqual(before);
  });

  it('a plain pack whose session count changes is retyped from the count, as today', async () => {
    const res = await put({ packages: [{ id: PKG.plain, name: '4 sessions', price: 5000, sessions: 4 }] });
    expect(res.status).toBe(200);
    expect(pkg(PKG.plain)).toMatchObject({ package_type: 'package_4', session_count: 4 });
  });

  it('a new package is typed from its count, as today', async () => {
    const res = await put({ packages: [{ id: 'pkg-new-1', name: '6 sessions', price: 8000, sessions: 6 }] });
    expect(res.status).toBe(200);
    expect(fake.rows('packages').find((p) => p.session_count === 6)).toMatchObject({ package_type: 'package_6', price: 8000 });
  });
});
