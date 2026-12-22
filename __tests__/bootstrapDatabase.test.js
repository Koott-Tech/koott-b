/**
 * Story 1.2, requirement 1 (R2): scripts/bootstrap-database.js, what it sends. Its effect on a real
 * server, a second run and the grants compared with Supabase: deploy/local-aws/prove.js.
 */
const crypto = require('crypto');
const { run, scramVerifier } = require('../scripts/bootstrap-database');
const { KNOWN_PRODUCTION_SUPABASE_REFS: [REF] } = require('../config/env');

const PASSWORD = 'made-up-password-123';
const ENV = {
  ADMIN_DATABASE_URL: 'postgresql://admin:admin-password@127.0.0.1:1/postgres',
  DB_OWNER_PASSWORD: PASSWORD, DB_AUTHENTICATOR_PASSWORD: `${PASSWORD}4`,
};

/** A fake `pg` client: answers with the rows given for the first matching pattern. */
function fakePg(answers = []) {
  const sent = [];
  class Client {
    constructor({ connectionString }) { this.db = new URL(connectionString).pathname.slice(1); }
    async connect() {}
    async end() {}
    async query(sql) {
      sent.push(`${this.db}: ${sql}`);
      const hit = answers.find(([re]) => re.test(sql));
      if (hit && hit[1] instanceof Error) throw hit[1];
      return { rows: hit ? hit[1] : [] };
    }
  }
  return { Client, sent };
}
async function go({ argv, env = ENV, answers } = {}) {
  const pg = fakePg(answers);
  const lines = [];
  const code = await run({ argv, env, Client: pg.Client, out: (l) => lines.push(l) });
  return { code, sent: pg.sent, all: pg.sent.join('\n'), text: lines.join('\n') };
}

it('makes the roles, the database and the grants, and never asks for superuser', async () => {
  const { code, all } = await go();
  expect(code).toBe(0);
  ['anon nologin', 'authenticated nologin', 'service_role nologin', 'authenticator login noinherit', 'koott_owner login']
    .forEach((r) => expect(all).toContain(`create role ${r}`));
  expect(all).toContain('alter role service_role bypassrls');
  expect(all).toContain('grant anon, authenticated, service_role to authenticator with inherit false, set true');
  expect(all).toMatch(/create database koott owner koott_owner template template0 encoding 'UTF8' locale_provider icu icu_locale 'en-US'/);
  expect(all).toContain('koott: create extension if not exists pgcrypto with schema extensions');
  expect(all).not.toMatch(/\bsuperuser\b/i);
});

it('sends passwords as verifiers only, and prints none', async () => {
  const { all, text } = await go();
  expect(all).toMatch(/alter role authenticator password 'SCRAM-SHA-256\$4096:/);
  expect(`${all}\n${text}`).not.toContain(PASSWORD);
  expect(text).not.toContain('admin-password');
});

it('the verifier is the one Postgres makes', () => {
  const salt = Buffer.from('W22ZaJ0SNY7soEsUEjb6gQ==', 'base64');
  const verifier = scramVerifier(PASSWORD, salt);
  const [, iterations, , stored, server] = /^SCRAM-SHA-256\$(\d+):([^$]+)\$([^:]+):(.+)$/.exec(verifier);
  const salted = crypto.pbkdf2Sync(PASSWORD, salt, 4096, 32, 'sha256');
  const key = (t) => crypto.createHmac('sha256', salted).update(t).digest();
  expect([iterations, stored, server]).toEqual(['4096', crypto.createHash('sha256').update(key('Client Key')).digest('base64'), key('Server Key').toString('base64')]);
  expect(() => scramVerifier('short')).toThrow(/16 or more/);
});

it('a second run makes no role or database again and leaves the default grants 0046 changed', async () => {
  const { code, all } = await go({ answers: [
    [/rolbypassrls from pg_roles/, ['anon', 'authenticated', 'service_role', 'authenticator', 'koott_owner'].map((rolname) => ({ rolname, rolbypassrls: rolname === 'service_role' }))],
    [/from pg_database/, [{ datlocprovider: 'i', datlocale: 'en-US' }]],
    [/pg_default_acl/, ['r', 'S', 'f'].map((kind) => ({ kind }))],
  ] });
  expect(code).toBe(0);
  expect(all).not.toMatch(/create role|create database|alter default privileges|role service_role bypassrls/);
});

it('stopped half-way, it is taken back; what an older run left out is added', async () => {
  const GRANT = (things) => `koott: alter default privileges in schema public grant all on ${things} to anon, authenticated, service_role`;
  const first = await go();
  const inside = first.sent.slice(first.sent.indexOf('koott: begin') + 1, first.sent.indexOf('koott: commit'));
  expect(inside.filter((s) => /default privileges/.test(s))).toEqual(['tables', 'sequences', 'functions'].map(GRANT));
  expect(first.sent.filter((s) => /^koott: /.test(s))).toHaveLength(inside.length + 2);
  const later = await go({ answers: [[/pg_default_acl/, [{ kind: 'r' }]]] });
  expect(later.sent.filter((s) => /default privileges/.test(s))).toEqual(['sequences', 'functions'].map(GRANT));
});

it('refuses a Supabase database before it makes anything', async () => {
  const { code, sent, text } = await go({ answers: [[/supabase_admin/, [{}]]] });
  expect(code).toBe(1);
  expect(sent).toEqual([expect.stringMatching(/^postgres: select 1 from pg_roles/)]);
  expect(text).toMatch(/this is a Supabase database/);
});

it('an admin that may not grant BYPASSRLS: says so and goes on, and gives no owner rights instead', async () => {
  const { code, text, all } = await go({ answers: [[/bypassrls$/, Object.assign(new Error('permission denied to alter role'), { code: '42501' })]] });
  expect(code).toBe(0);
  expect(text).toMatch(/may not grant BYPASSRLS; scripts\/migrate\.js gives service_role a policy/);
  expect(all).not.toMatch(/grant koott_owner to service_role/);
});

it('a database that sorts another way stops it, since that cannot be changed; DB_ICU_LOCALE=none keeps it', async () => {
  const answers = [[/from pg_database/, [{ datlocprovider: 'c', datlocale: null, datcollate: 'en_US.UTF-8' }]]];
  const refused = await go({ answers });
  expect(refused).toMatchObject({ code: 1, text: expect.stringMatching(/sorts by en_US\.UTF-8, not ICU en-US\. That cannot be changed/) });
  expect((await go({ answers, env: { ...ENV, DB_ICU_LOCALE: 'none' } })).code).toBe(0);
});

it('refuses a missing address, an odd database name and an unknown argument, before connecting', async () => {
  for (const c of [{ env: {} }, { env: { ...ENV, DB_NAME: 'koott; drop' } }, { argv: ['--force'] }]) {
    const { code, sent } = await go(c);
    expect(code).toBe(1);
    expect(sent).toEqual([]);
  }
});

describe('production and unnamed databases, by the rules of scripts/migrate.js', () => {
  const at = (host, user = 'admin') => ({ ...ENV, ADMIN_DATABASE_URL: `postgresql://${user}:admin-password@${host}:5432/postgres` });
  const RDS = at('db.madeup-plain.example.invalid');
  const PRODUCTION = { NODE_ENV: 'production', KOOTT_ENV: 'production' };
  const FLAG = ['--allow-production'];

  it.each([
    ['KOOTT_ENV=production without the flag', { ...RDS, ...PRODUCTION }, [], /KOOTT_ENV is production.*--allow-production/],
    ['a known project without the flag', at(`db.${REF}.supabase.co`), [], /Refusing: ADMIN_DATABASE_URL names a production/],
    ['a known project while KOOTT_ENV=demo', { ...at(`db.${REF}.supabase.co`), KOOTT_ENV: 'demo' }, FLAG, /KOOTT_ENV does not say production/],
    ['production with a phone code bypass on', { ...RDS, ...PRODUCTION, PHONE_OTP_ANY_NUMBER: 'on' }, FLAG, /PHONE_OTP_ANY_NUMBER/],
    ['a remote database nobody named', RDS, FLAG, /ADMIN_DATABASE_URL is a remote database and nothing says which one/],
    ['KOOTT_ENV=local with a database elsewhere', { ...RDS, KOOTT_ENV: 'local' }, FLAG, /KOOTT_ENV is local, but ADMIN_DATABASE_URL/],
    ['NODE_ENV=production without KOOTT_ENV', { ...ENV, NODE_ENV: 'production' }, FLAG, /KOOTT_ENV is not set/],
    ['no user, which pg would take from PGUSER', { ...ENV, ADMIN_DATABASE_URL: 'postgresql://127.0.0.1/postgres' }, FLAG, /unreadable ADMIN_DATABASE_URL[^]*must name a host and a user/],
  ])('refuses %s, before connecting', async (_, env, argv, expected) => {
    const { code, sent, text } = await go({ env, argv });
    expect([code, sent]).toEqual([1, []]);
    expect(text).toMatch(expected);
    expect(text).not.toMatch(/admin-password|made-up-password/);
  });

  it.each([
    ['production with the flag', { ...RDS, ...PRODUCTION }, FLAG],
    ['a staging server', { ...RDS, NODE_ENV: 'production', KOOTT_ENV: 'staging' }, []],
  ])('runs on %s, and names the server first', async (_, env, argv) => {
    const { code, text } = await go({ env, argv });
    expect(code).toBe(0);
    expect(text).toMatch(/^Target: db\.madeup-plain\.example\.invalid:5432\/postgres, to make database koott\n/);
  });
});
