/**
 * Story 5.5, criterion 9: finance can pick any of 2,500 clients. The search runs over all of
 * them and gives at most 50.
 */
jest.mock('../config/supabase', () => require('./support/pagedDatabase.cjs').mockModule());
jest.mock('../utils/auditLogger', () => ({ logAction: jest.fn(async () => {}) }));
const db = require('./support/pagedDatabase.cjs');
const { call, quiet } = require('./support/financeCalls.cjs');
const seed = require('../scripts/finance-check/seed');
const { getClientOptions } = require('../controllers/financeController');

beforeAll(quiet);
beforeEach(() => db.load(seed.build(['clients'])));
afterAll(() => jest.restoreAllMocks());
const search = async (term) => (await call(getClientOptions, { query: { search: term } })).data.clients;

test.each(['Zoya', 'oya', 'THOMAS', 'zoya thomas', 'Thomas Zoya', 'zoya.thomas@pick', '  zoya   thomas '])('"%s" finds the last client by name', async (term) => {
  const found = await search(term);
  expect(found).toEqual([expect.objectContaining({ id: seed.id('client zoya'), first_name: 'Zoya', last_name: 'Thomas', email: 'zoya.thomas@pick.example.test', display_name: 'Zoya Thomas' })]);
});

test('before anything is typed: the first 50 by name', async () => {
  const first = await search('');
  expect(first).toHaveLength(50);
  const names = first.map((c) => c.display_name);
  expect(names).toEqual([...names].sort());
  expect(names[0]).toBe('Aarav Nair 0000');
});

test('at most 50 matches, however many there are, in one request', async () => {
  const found = await search('nair');
  expect(found).toHaveLength(50);
  expect(db.requests).toHaveLength(1);
});

test('no match is an empty list, and a sign typed is only a sign', async () => {
  expect(await search('nobody here')).toEqual([]);
  expect(await search('%')).toEqual([]);
  expect(await search('a),or(id.not.is.null')).toEqual([]);
});

test('an address kept on the client itself is found too', async () => {
  db.table('clients').push({ id: seed.id('own'), user_id: null, first_name: 'Omana', last_name: null, email: 'own.address@pick.example.test', phone_number: null });
  expect((await search('own.address')).map((c) => [c.display_name, c.email])).toEqual([['Omana', 'own.address@pick.example.test']]);
});

test('a site that does not send a search yet still gets every client', async () => {
  const { clients } = (await call(getClientOptions)).data;
  expect(new Set(clients.map((c) => c.id)).size).toBe(2500);
});

test('a failed search is an error, not an empty list; only finance may ask', async () => {
  db.fail({ table: 'clients' });
  expect(await call(getClientOptions, { query: { search: 'zoya' } })).toMatchObject({ status: 500, success: false });
  expect((await call(getClientOptions, { user: { id: 'x', role: 'psychologist' } })).status).toBe(403);
});
