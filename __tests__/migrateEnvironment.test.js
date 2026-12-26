/**
 * Story 1.4 (parallel AWS), requirements 3 to 5 for scripts/migrate.js (AD-16, AD-18, AD-22):
 * what it refuses, in every mode (apply, --baseline, --status), before it connects. The fake
 * `pg` client fails the test if anything connects when it should not.
 */
const path = require('path');
const { spawnSync } = require('child_process');
const { ROOT, REQUIRED_OK } = require('./support/envTestKit.cjs');
const { run, describeTarget } = require('../scripts/migrate');
const { createFakeDb, tempMigrations } = require('./support/fakeMigrationDb.cjs');
const env = require('../config/env');

const [REF] = env.KNOWN_PRODUCTION_SUPABASE_REFS;
const SECRET = 'hidden-word-9';
const pg = (host, user = 'app') => `postgresql://${user}:${SECRET}@${host}:5432/koott`;
const LAPTOP = pg('127.0.0.1');
const DEMO_POOLER = pg('aws-0-ap-south-1.pooler.supabase.com', 'postgres.madeupdemoref00000002');
const KNOWN_PRODUCTION = pg('aws-0-ap-south-1.pooler.supabase.com', `postgres.${REF}`);
const PLAIN = pg('db.madeup-plain.example.invalid');
/** The settings a laptop's .env gives, bypass on. */
const LAPTOP_ENV = { NODE_ENV: 'development', SUPABASE_URL: 'http://127.0.0.1:54321', PHONE_OTP_ANY_NUMBER: 'on' };
const FILES = { '0001_a.sql': 'select 1;' };
const MODES = [[], ['--status'], ['--baseline', '0001_a.sql']];

async function go(connectionString, source, argv, Client) {
  const lines = [];
  const code = await run({ argv, connectionString, source, dir: tempMigrations(FILES), Client, out: (l) => lines.push(l) });
  return { code, text: lines.join('\n') };
}
class NeverConnect {
  constructor() { throw new Error('migrate.js made a client: it must refuse first'); }
}

async function refused(connectionString, source, flags, expected) {
  for (const mode of MODES) {
    // eslint-disable-next-line no-await-in-loop
    const { code, text } = await go(connectionString, source, [...mode, ...flags], NeverConnect);
    expect([mode, code]).toEqual([mode, 1]);
    expect(text).toMatch(expected);
    expect(text).not.toContain(SECRET);
    text.split('\n').filter((l) => /^Refusing/.test(l)).forEach((l) => expect(l).not.toMatch(new RegExp(`${REF}|madeup|prodution`)));
  }
}
async function allowed(connectionString, source, flags = []) {
  for (const mode of MODES) {
    const fake = createFakeDb();
    fake.db.upgraded = true; // in production an empty database needs that (migrateReplaced.test.js)
    // eslint-disable-next-line no-await-in-loop
    const { code, text } = await go(connectionString, source, [...mode, ...flags], fake.Client);
    expect([mode, code, /Refusing/.test(text), fake.db.connections]).toEqual([mode, 0, false, 1]);
  }
}
const FLAG = ['--allow-production'];

describe('refused before connecting, whatever the mode', () => {
  const production = { NODE_ENV: 'production', KOOTT_ENV: 'production' };

  test.each([['plain Postgres', PLAIN], ['this machine', LAPTOP], ['a known project', KNOWN_PRODUCTION]])('KOOTT_ENV=production on %s without --allow-production', async (_, url) => {
    await refused(url, production, [], /--allow-production \(AD-22\)/);
  });
  test('it names KOOTT_ENV when the address itself says nothing', () => refused(PLAIN, production, [], /Refusing: KOOTT_ENV is production/));

  test.each([['PHONE_OTP_ANY_NUMBER', 'on'], ['PHONE_OTP_TEST_NUMBERS', '+919800000009'], ['PHONE_OTP_DEV_ECHO', 'on']])('KOOTT_ENV=production with %s on, even with the flag', async (name, value) => {
    await refused(PLAIN, { ...production, [name]: value }, FLAG, new RegExp(`Refusing: ${name}: .*Turn it off`));
    await refused(KNOWN_PRODUCTION, { ...production, [name]: value }, FLAG, new RegExp(`Refusing: ${name}`));
  });

  test.each(['local', 'demo', 'staging'])('a known project while KOOTT_ENV=%s, even with the flag', async (KOOTT_ENV) => {
    await refused(KNOWN_PRODUCTION, { ...LAPTOP_ENV, KOOTT_ENV }, FLAG, /KOOTT_ENV does not say production/);
    await refused(KNOWN_PRODUCTION.replace(REF, REF.toUpperCase()), { NODE_ENV: 'production', KOOTT_ENV }, FLAG, /KOOTT_ENV does not say production/);
    await refused(PLAIN, { KOOTT_ENV, SUPABASE_URL: `https://${REF}.supabase.co` }, FLAG, /SUPABASE_URL names a production/);
  });

  test('a known project without the flag: from a laptop, in upper case, or in ?host=', async () => {
    await refused(KNOWN_PRODUCTION, LAPTOP_ENV, [], /DATABASE_URL names a production Supabase project/);
    await refused(KNOWN_PRODUCTION.replace(REF, REF.toUpperCase()), LAPTOP_ENV, [], /DATABASE_URL names a production/);
    await refused(`${LAPTOP}?host=db.${REF}.supabase.co`, LAPTOP_ENV, [], /DATABASE_URL names a production/);
  });

  test.each([[LAPTOP], [DEMO_POOLER], [KNOWN_PRODUCTION], [PLAIN]])('NODE_ENV=production without KOOTT_ENV', async (url) => {
    await refused(url, { NODE_ENV: 'production' }, FLAG, /Refusing: KOOTT_ENV is not set/);
  });

  test('KOOTT_ENV that is no known word', () => refused(LAPTOP, { ...LAPTOP_ENV, KOOTT_ENV: 'prodution' }, FLAG, /Refusing: KOOTT_ENV is not local/));

  test.each([[PLAIN], [DEMO_POOLER], [pg('postgres')], [`${LAPTOP}?host=db.madeup-plain.example.invalid`]])('KOOTT_ENV=local with a host that is not local or listed', async (url) => {
    await refused(url, { NODE_ENV: 'production', KOOTT_ENV: 'local', LOCAL_SERVICE_HOSTS: 'otherbox' }, FLAG, /KOOTT_ENV is local, but DATABASE_URL/);
  });

  test('no KOOTT_ENV and a remote database that is not Supabase', async () => {
    await refused(PLAIN, LAPTOP_ENV, FLAG, /nothing says which one\. Set KOOTT_ENV/);
    await refused(pg('postgres'), {}, [], /nothing says which one/);
    await refused(pg('pooler.supabase.com.example.invalid'), LAPTOP_ENV, [], /nothing says which one/);
    await refused(`${DEMO_POOLER}?host=db.madeup-plain.example.invalid`, LAPTOP_ENV, [], /nothing says which one/);
  });
});

describe('the host and user pg would fill in from its own PG* settings', () => {
  const before = { ...process.env };
  beforeEach(() => Object.assign(process.env, { PGHOST: `db.${REF}.supabase.co`, PGUSER: `postgres.${REF}` }));
  afterEach(() => ['PGHOST', 'PGUSER'].forEach((k) => (before[k] === undefined ? delete process.env[k] : Object.assign(process.env, { [k]: before[k] }))));

  test.each([
    ['no host', 'postgresql:///postgres'],
    ['a user but no host', `postgresql://app:${SECRET}@/postgres`],
    ['the pooler with no user', 'postgresql://aws-0-ap-south-1.pooler.supabase.com:5432/postgres'],
    ['this machine with no user', 'postgresql://127.0.0.1/postgres'],
  ])('%s is refused, even with the flag', async (_, url) => {
    const expected = /^Target: \(unreadable DATABASE_URL\)\nRefusing: DATABASE_URL: (must name a host and a user|not a postgres:\/\/ URL)/;
    await refused(url, LAPTOP_ENV, [], expected);
    await refused(url, { NODE_ENV: 'production', KOOTT_ENV: 'demo' }, FLAG, expected);
    await refused(url, { NODE_ENV: 'production', KOOTT_ENV: 'local' }, FLAG, expected);
  });
  test('a full URL runs as before', () => allowed(LAPTOP, LAPTOP_ENV));
  test('a project named in PGOPTIONS needs the flag, like one in the URL', async () => {
    const vars = { ...LAPTOP_ENV, PGOPTIONS: `reference=${REF}` };
    await refused(DEMO_POOLER, vars, [], /DATABASE_URL names a production/);
    await refused(DEMO_POOLER, { ...vars, KOOTT_ENV: 'demo' }, FLAG, /KOOTT_ENV does not say production/);
  });
});

describe('still runs', () => {
  test("the laptop's .env on 127.0.0.1", () => allowed(LAPTOP, LAPTOP_ENV));
  test('the Mac on the demo pooler, development and no KOOTT_ENV', () => allowed(DEMO_POOLER, LAPTOP_ENV));
  test("a known project with --allow-production from a laptop's .env", () => allowed(KNOWN_PRODUCTION, LAPTOP_ENV, FLAG));
  test('the demo server with KOOTT_ENV=demo', () => allowed(DEMO_POOLER, { NODE_ENV: 'production', KOOTT_ENV: 'demo', PHONE_OTP_ANY_NUMBER: 'on', PRODUCTION_SUPABASE_REFS: REF }));
  test('staging and demo on plain Postgres', async () => {
    await allowed(PLAIN, { NODE_ENV: 'production', KOOTT_ENV: 'staging' });
    await allowed(PLAIN, { NODE_ENV: 'production', KOOTT_ENV: 'demo' });
  });
  test('a listed container with KOOTT_ENV=local', () => allowed(pg('postgres'), { NODE_ENV: 'production', KOOTT_ENV: 'local', LOCAL_SERVICE_HOSTS: 'postgres', PHONE_OTP_ANY_NUMBER: 'on' }));
  test('production with the flag and no bypass', async () => {
    await allowed(PLAIN, { NODE_ENV: 'production', KOOTT_ENV: 'production' }, FLAG);
    await allowed(KNOWN_PRODUCTION, { NODE_ENV: 'production', KOOTT_ENV: 'production', PHONE_OTP_ANY_NUMBER: 'off' }, FLAG);
  });
});

test('the target line shows the host pg really connects to', () => {
  expect(describeTarget(`${LAPTOP}?host=db.example.invalid&port=6000`)).toBe('db.example.invalid:6000/koott');
});

test.each([
  ['postgresql://app:4417/hidden-word-9@db.example.invalid:5432/koott'],
  ['postgresql://app:4417?hidden-word-9@db.example.invalid/koott'],
  ['postgresql://app:4417#hidden-word-9@db.example.invalid/koott'],
  ['postgresql://app:441 7/hidden-word-9@db.example.invalid/koott'],
  [' postgresql://app:4417-hidden-word-9@127.0.0.1:5432/koott'],
])('no part of a badly written password is printed', async (url) => {
  expect(describeTarget(url)).toBe('(unreadable DATABASE_URL)');
  const { code, text } = await go(url, LAPTOP_ENV, FLAG, NeverConnect);
  expect([code, /4417|441|hidden-word/.test(text)]).toEqual([1, false]);
});

test.each([
  ['a database with no host, PGHOST set', { KOOTT_ENV: 'demo', DATABASE_URL: 'postgresql:///postgres', PGHOST: `db.${REF}.supabase.co`, PGUSER: 'postgres' }, FLAG, /Refusing: DATABASE_URL: must name a host/],
  ['no approval', { KOOTT_ENV: 'production' }, [], /Refusing: KOOTT_ENV is production/],
  ['a bypass on', { KOOTT_ENV: 'production', PHONE_OTP_ANY_NUMBER: 'on' }, FLAG, /Refusing: PHONE_OTP_ANY_NUMBER/],
  ['no name', {}, FLAG, /Refusing: KOOTT_ENV is not set/],
])('node scripts/migrate.js, started for real, %s: exits 1 before connecting', (_, vars, argv, expected) => {
  const r = spawnSync(process.execPath, ['-r', path.join(__dirname, 'support', 'noDotenv.cjs'), 'scripts/migrate.js', ...argv], {
    cwd: ROOT, encoding: 'utf8', timeout: 20000,
    env: { PATH: process.env.PATH, HOME: process.env.HOME, ...REQUIRED_OK, NODE_ENV: 'production', DATABASE_URL: PLAIN, ...vars },
  });
  expect(r.status).toBe(1);
  expect(r.stdout).toMatch(expected);
  expect(r.stdout + r.stderr).not.toMatch(/Could not connect|hidden-word/);
});
