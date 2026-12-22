/**
 * Story 1.2 (R2; AD-15): on a database with its own address (DATABASE_API_URL: RDS, plain Postgres)
 * koott-b refuses an update or delete with no filter before any request, with the answer Supabase's
 * safeupdate gives through PostgREST. With only the SUPABASE_* settings nothing changes: the call
 * goes out and Supabase refuses it. The real config/supabase.js; the network is a stand-in.
 */
const { REQUIRED_OK } = require('./support/envTestKit.cjs');
const { refuseUnfiltered } = require('../utils/unfilteredWrite');

const OWN = { DATABASE_API_URL: 'http://127.0.0.1:55430', DATABASE_API_KEY: 'database-fake-key' };
const ORIGINAL_ENV = { ...process.env };
const setEnv = (vars) => {
  Object.keys(process.env).forEach((k) => { delete process.env[k]; });
  Object.assign(process.env, vars);
};
function admin(vars) {
  setEnv({ ...REQUIRED_OK, ...vars });
  const sent = jest.spyOn(global, 'fetch').mockImplementation(async () => new Response('[]', { status: 200, headers: { 'content-type': 'application/json' } }));
  let supabaseAdmin;
  jest.isolateModules(() => { ({ supabaseAdmin } = require('../config/supabase')); });
  return { db: supabaseAdmin, sent };
}
afterEach(() => { jest.restoreAllMocks(); setEnv(ORIGINAL_ENV); });

const UNFILTERED = {
  'update': [(t) => t.update({ a: 1 }), 'UPDATE'],
  'update, with select': [(t) => t.update({ a: 1 }).select('id, clients(name)'), 'UPDATE'],
  'update, with order and limit': [(t) => t.update({ a: 1 }).select().order('id').limit(5), 'UPDATE'],
  'delete': [(t) => t.delete(), 'DELETE'],
  'delete, with a count': [(t) => t.delete({ count: 'exact' }), 'DELETE'],
};
const ALLOWED = {
  'update with a filter': (t) => t.update({ a: 1 }).eq('id', 1),
  'update with or': (t) => t.update({ a: 1 }).or('id.eq.1,id.eq.2'),
  'delete with in': (t) => t.delete().in('id', [1, 2]),
  'delete with match and select': (t) => t.delete().match({ id: 1 }).select('id'),
  'insert': (t) => t.insert({ a: 1 }),
  'upsert': (t) => t.upsert({ a: 1 }, { onConflict: 'a' }),
  'select': (t) => t.select('*').limit(1),
};

describe('a database with its own address', () => {
  it.each(Object.entries(UNFILTERED))('refuses: %s', async (_, [build, statement]) => {
    const { db, sent } = admin(OWN);
    const answer = await build(db.from('clients'));
    expect(sent).not.toHaveBeenCalled();
    expect(answer).toMatchObject({ data: null, status: 400, error: { code: '21000', message: `${statement} requires a WHERE clause`, details: null, hint: null } });
  });

  it.each(Object.entries(ALLOWED))('sends: %s', async (_, build) => {
    const { db, sent } = admin(OWN);
    expect((await build(db.from('clients'))).error).toBeNull();
    expect(sent).toHaveBeenCalledTimes(1);
    expect(String(sent.mock.calls[0][0])).toMatch(/^http:\/\/127\.0\.0\.1:55430\/clients/);
  });

  it('sends a function call', async () => {
    const { db, sent } = admin(OWN);
    await db.rpc('redeem_coupon', { a: 1 });
    expect(sent).toHaveBeenCalledTimes(1);
  });
});

it.each([
  ['only the SUPABASE_* settings', {}],
  ['only file storage of its own', { STORAGE_URL: 'http://127.0.0.1:9000', STORAGE_KEY: 'storage-fake-key' }],
])('%s: every call goes to Supabase, which refuses for itself', async (_, vars) => {
  for (const [build] of Object.values(UNFILTERED)) {
    const { db, sent } = admin(vars);
    await build(db.from('clients'));
    expect(sent).toHaveBeenCalledTimes(1);
    expect(String(sent.mock.calls[0][0])).toMatch(/^http:\/\/127\.0\.0\.1:54321\/rest\/v1\/clients/);
    jest.restoreAllMocks();
  }
});

it('a filter on an embedded table does not choose the rows; not.or and not.and do', () => {
  expect(refuseUnfiltered('PATCH', '/sessions?select=id,clients(name)&clients.name=eq.x&clients.order=name')).not.toBeNull();
  expect(refuseUnfiltered('DELETE', '/sessions?columns=id&offset=1&on_conflict=id')).not.toBeNull();
  ['not.or=(a.eq.1,b.eq.2)', 'not.and=(a.eq.1,b.eq.2)', 'and=(a.eq.1,b.eq.2)', 'data-%3E%3Ea=eq.1'].forEach((q) => expect(refuseUnfiltered('PATCH', `/sessions?${q}`)).toBeNull());
  ['GET', 'HEAD', 'POST', 'PUT', undefined].forEach((m) => expect(refuseUnfiltered(m, '/sessions')).toBeNull());
});
