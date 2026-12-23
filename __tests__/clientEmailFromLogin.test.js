/**
 * A client's own row has no email since sign-ups store it on the login only. Every answer about the
 * signed-in person then gives the login's email, so the booking form does not ask for it again. An
 * email on the client's row stays what it is.
 *
 * The real server.js app on the in-memory fake Supabase. Every person here is made up.
 */
jest.mock('dotenv', () => ({ config: () => ({ parsed: {} }) }));
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
jest.mock('../utils/passwordCost', () => ({ PASSWORD_COST: 4 }));
jest.mock('../utils/auditLogger', () => require('./support/fakeSupabase.cjs').stubModule());

const request = require('supertest');
const bcrypt = require('bcryptjs');
const fake = require('./support/fakeSupabase.cjs');
const { loadServer, listen, close } = require('./support/serverApp.cjs');

const app = loadServer(require);
let srv;
beforeAll(async () => { srv = await listen(app); });
afterAll(() => close(srv));

const OWN = 'My-Own-Words-42!';
const LOGIN = 'made.up.person@e2e.test';
let n = 0;

/** Signs a client in whose own row holds `email`: the login's answer, then both profile answers. */
async function answers(email) {
  n += 1;
  const id = `0e590000-0000-4000-8000-00000000010${n}`;
  const clientId = `0e590000-0000-4000-8000-00000000020${n}`;
  fake.reset({
    users: [{ id, email: LOGIN, role: 'client', is_active: true, password_hash: bcrypt.hashSync(OWN, 4) }],
    clients: [{ id: clientId, user_id: id, first_name: 'Made', last_name: 'Up', email }],
    psychologists: [],
  });
  const login = await request(srv).post('/api/auth/login').set('X-Forwarded-For', `192.0.2.${n}`).send({ email: LOGIN, password: OWN });
  expect(login.status).toBe(200);
  const cookie = login.headers['set-cookie'].map((c) => c.split(';')[0]).join('; ');
  const get = async (path) => (await request(srv).get(path).set('Cookie', cookie)).body.data;
  return { login: login.body.data.user, auth: (await get('/api/auth/profile')).user, client: await get('/api/clients/profile'), id, clientId };
}

test.each([['none', null], ['an empty one', '']])('%s on the client\'s row: the login\'s email everywhere', async (_, email) => {
  const { login, auth, client, id, clientId } = await answers(email);
  // The ids are as before: /clients/profile answers with the login's, and the client's as client_id.
  expect([auth.id, auth.profile.id, client.id, client.client_id]).toEqual([id, clientId, id, clientId]);
  expect([login.email, login.profile.email, auth.email, auth.profile.email, client.email]).toEqual(Array(5).fill(LOGIN));
});

test('an email on the client\'s row stays', async () => {
  const { auth, client } = await answers('other.address@e2e.test');
  expect([auth.email, auth.profile.email, client.email]).toEqual(Array(3).fill('other.address@e2e.test'));
});
