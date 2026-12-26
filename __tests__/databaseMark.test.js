/** What a database says it is, and who may fill it (parallel AWS story 10.2, criterion 6). */
const fs = require('fs');
const path = require('path');
const { ENVIRONMENTS, markSql, markIn, throughApi, throughPg, whyNot } = require('../utils/databaseMark');
const { run: markRun } = require('../scripts/beta/mark');
const { run: bootstrap } = require('../scripts/bootstrap-database');
const { run: load } = require('../scripts/wix-backup/new-load');

const asked = (mark, { real = 0, unknown = 0 } = {}) => ({ mark: async () => mark, people: async ({ unknownToo }) => real + (unknownToo ? unknown : 0) });

describe('who may be filled or emptied', () => {
  it.each([
    ['production, whatever KOOTT_ENV says', asked('production'), 'staging', /says that it is production/],
    ['production with nothing set', asked('production'), '', /says that it is production/],
    ['staging while KOOTT_ENV is local', asked('staging'), 'local', /is staging, and KOOTT_ENV is local/],
    ['no word and a real address', asked(null, { real: 1 }), 'staging', /counts as production/],
    ['no word and a person without an address', asked(null, { unknown: 1 }), 'local', /counts as production/],
    ['staging with a real address', asked('staging', { real: 1 }), 'staging', /made-up people only/],
  ])('no: %s', async (_, ask, KOOTT_ENV, expected) => { expect(await whyNot(ask, { KOOTT_ENV })).toMatch(expected); });

  it.each([
    ['staging, made-up people only', asked('staging', { unknown: 2 }), 'staging'],
    ['your own database, with a test address in it', asked('local', { real: 3 }), 'local'],
    ['your own, KOOTT_ENV not set', asked('local'), undefined],
    ['no word and nobody in it', asked(null), 'local'],
  ])('yes: %s', async (_, ask, KOOTT_ENV) => { expect(await whyNot(ask, { KOOTT_ENV })).toBeNull(); });
});

describe('asking', () => {
  const sb = ({ rpc, count = 0, error = null }) => {
    const filters = [];
    const answer = { count, error };
    const chain = { select: () => chain, limit: () => chain, or: (f) => { filters.push(f); return Promise.resolve(answer); }, not: (...f) => { filters.push(f.join(' ')); return Promise.resolve(answer); } };
    return { filters, rpc: async () => rpc, from: () => chain };
  };
  it('over the API: the word, none before migration 0089, and an error is never "no word"', async () => {
    expect(await throughApi(sb({ rpc: { data: 'staging', error: null } })).mark()).toBe('staging');
    expect(await throughApi(sb({ rpc: { data: null, error: { code: 'PGRST202' } } })).mark()).toBeNull();
    await expect(throughApi(sb({ rpc: { data: null, error: { code: '57014', message: 'zz-value' } } })).mark()).rejects.toThrow(/^what the database is could not be read \(57014\)$/);
  });
  it('people: three tables, and a table that cannot be read is an error, one that is not there holds nobody', async () => {
    const some = sb({ rpc: {}, count: 2 });
    expect(await throughApi(some).people({ unknownToo: true })).toBe(6);
    expect(some.filters).toEqual(Array(3).fill('email.is.null,email.not.ilike.*.invalid'));
    await expect(throughApi(sb({ rpc: {}, error: { code: '42501' } })).people({ unknownToo: false })).rejects.toThrow(/42501/);
    expect(await throughApi(sb({ rpc: {}, error: { code: 'PGRST205' } })).people({ unknownToo: false })).toBe(0);
  });
  it('the migration reads the same words as the script writes', () => {
    const sql = fs.readFileSync(path.join(__dirname, '../supabase/migrations/0089_what_this_database_is.sql'), 'utf8');
    const pattern = new RegExp(/'(\^koott environment: [^']+)'/.exec(sql)[1]);
    ENVIRONMENTS.forEach((e) => { const [, said] = /is '(.*)'$/.exec(markSql('koott', e)); expect([pattern.exec(said)[1], markIn(said)]).toEqual([e, e]); });
    expect(() => markSql('koott; drop', 'local')).toThrow();
    expect(() => markSql('koott', "x'")).toThrow();
    expect(markIn('koott environment: production too')).toBeNull();
  });
});

/** A made-up Postgres: `said` is the database's comment, `real` how many real people each table holds. */
function pg({ said = null, used = false, real = 0, there = true, roles = [], isThere = false } = {}) {
  const sent = [];
  class Client {
    on() {} async connect() {} async end() {}
    async query(sql) {
      sent.push(sql);
      if (/shobj_description/.test(sql)) return { rows: [{ said, used }] };
      if (/to_regclass/.test(sql)) return { rows: [{ there }] };
      if (/count\(\*\)/.test(sql)) return { rows: [{ n: real }] };
      if (/current_database\(\) as name/.test(sql)) return { rows: [{ name: 'koott' }] };
      if (/from pg_roles where rolname = any/.test(sql)) return { rows: roles.map((rolname) => ({ rolname, rolbypassrls: true })) };
      if (/datlocprovider/.test(sql)) return { rows: isThere ? [{ datlocprovider: 'i', datlocale: 'en-US' }] : [] };
      return { rows: [] };
    }
  }
  return { Client, sent, marks: () => sent.filter((s) => /^comment on database/.test(s)) };
}
const collect = async (fn) => { const said = []; const code = await fn((l) => said.push(l)); return { code, text: said.join('\n') }; };

describe('bootstrap writes the word', () => {
  const ENV = { ADMIN_DATABASE_URL: 'postgresql://admin:pw@127.0.0.1:1/postgres', DB_OWNER_PASSWORD: 'made-up-password-1', DB_AUTHENTICATOR_PASSWORD: 'made-up-password-2', KOOTT_ENV: 'staging' };
  const REMOTE = { ...ENV, ADMIN_DATABASE_URL: 'postgresql://admin:pw@db.example.invalid:5432/postgres' };
  const ALL = ['anon', 'authenticated', 'service_role', 'authenticator', 'koott_owner'];
  const go = (db, env = REMOTE, argv = []) => collect((out) => bootstrap({ argv, env, Client: db.Client, out }));

  it('into a new database, and leaves it on a second run', async () => {
    const db = pg();
    expect((await go(db)).code).toBe(0);
    expect(db.marks()).toEqual(["comment on database koott is 'koott environment: staging'"]);
    const again = pg({ said: 'koott environment: staging', used: true, roles: ALL, isThere: true });
    expect((await go(again)).code).toBe(0);
    expect(again.marks()).toEqual([]);
  });
  it('never over another word', async () => {
    const db = pg({ said: 'koott environment: production', used: true, roles: ALL, isThere: true });
    expect(await go(db)).toMatchObject({ code: 1, text: expect.stringMatching(/says that it is production, and KOOTT_ENV is staging/) });
    expect(db.marks()).toEqual([]);
  });
  it('an older database with tables is only ever called production', async () => {
    const older = { used: true, roles: ALL, isThere: true };
    const staging = pg(older);
    expect(await go(staging)).toMatchObject({ code: 0, text: expect.stringMatching(/does not say what it is, and it has tables already/) });
    expect(staging.marks()).toEqual([]);
    const production = pg(older);
    expect((await go(production, { ...REMOTE, KOOTT_ENV: 'production', NODE_ENV: 'production' }, ['--allow-production'])).code).toBe(0);
    expect(production.marks()).toEqual(["comment on database koott is 'koott environment: production'"]);
  });
  it('makes no login without its password, and names the setting before anything is made', async () => {
    const db = pg();
    const none = await go(db, { ...REMOTE, DB_OWNER_PASSWORD: '', DB_AUTHENTICATOR_PASSWORD: '' });
    expect(none).toMatchObject({ code: 1, text: expect.stringMatching(/DB_AUTHENTICATOR_PASSWORD and DB_OWNER_PASSWORD not set/) });
    expect(db.sent.filter((s) => /^(create|alter|grant)/.test(s))).toEqual([]);
    expect((await go(pg({ said: 'koott environment: staging', roles: ALL, isThere: true }), { ...REMOTE, DB_OWNER_PASSWORD: '', DB_AUTHENTICATOR_PASSWORD: '' })).code).toBe(0);
  });
});

describe('the content load looks at the word too', () => {
  it.each([['report'], ['write', '--code', 'x'], ['undo']])('production without a word: %s is refused before anything', async (...what) => {
    const made = pg({});
    const r = await collect((out) => load({ argv: [...what, '--target', 'production', '--approve', 'LOAD-NEW-PRODUCTION'], env: { KOOTT_ENV: 'production', NODE_ENV: 'production', DATABASE_URL: HOST }, out, Client: made.Client, storage: {} }));
    expect([r.code, made.sent.some((s) => /begin/.test(s))]).toEqual([1, false]);
    expect(r.text).toMatch(/Refusing: This database does not say what it is, and --target is production\. Nothing done\./);
  });
  const HOST = 'postgresql://u:pw@db.example.invalid:5432/koott';
  const go = (db, target, more = []) => collect((out) => load({ argv: ['report', '--target', target, ...more], env: { KOOTT_ENV: target, NODE_ENV: 'production', DATABASE_URL: HOST }, out, Client: db.Client, storage: {} }));
  it.each([
    ['production called staging', { said: 'koott environment: production' }, 'staging', [], /is production/],
    ['no word, with real people, as staging', { real: 1 }, 'staging', [], /counts as production/],
    ['staging called production', { said: 'koott environment: staging' }, 'production', ['--approve', 'LOAD-NEW-PRODUCTION'], /is staging, and --target is production/],
  ])('refuses %s', async (_, db, target, more, expected) => {
    const made = pg(db);
    const r = await go(made, target, more);
    expect([r.code, made.sent.some((s) => /begin/.test(s))]).toEqual([1, false]);
    expect(r.text).toMatch(expected);
  });
});

describe('scripts/beta/mark.js', () => {
  const LOCAL = { DATABASE_URL: 'postgresql://postgres:pw@127.0.0.1:1/postgres', NODE_ENV: 'development' };
  const go = (argv, env, db) => collect((out) => markRun({ argv, env, out, Client: db.Client }));
  it('looks without writing, writes local once, and changes no word', async () => {
    const db = pg({ real: 5, used: true });
    expect(await go([], LOCAL, db)).toMatchObject({ code: 0, text: expect.stringMatching(/does not say/) });
    expect(db.marks()).toEqual([]);
    expect((await go(['local'], LOCAL, db)).code).toBe(0);
    expect(db.marks()).toEqual(["comment on database koott is 'koott environment: local'"]);
    const production = pg({ said: 'koott environment: production' });
    expect((await go(['local'], LOCAL, production)).code).toBe(1);
    expect(production.marks()).toEqual([]);
  });
  it.each([
    [['staging'], LOCAL], [['production'], LOCAL], [['local'], { ...LOCAL, DATABASE_URL: 'postgresql://u:pw@db.example.invalid/x', KOOTT_ENV: 'demo' }],
    [['demo'], LOCAL], [['local'], { ...LOCAL, KOOTT_ENV: 'production' }], [['local'], {}],
  ])('refuses %j', async (argv, env) => {
    const db = pg();
    expect([(await go(argv, env, db)).code, db.sent]).toEqual([1, []]);
  });
});

it('asking over Postgres counts people without an address only when told to', async () => {
  const db = pg({ real: 1 });
  expect(await throughPg(new db.Client()).people({ unknownToo: false })).toBe(3);
  expect(db.sent.filter((s) => /count/.test(s)).some((s) => /is null/.test(s))).toBe(false);
});
