/**
 * scripts/database-copy/tryRights.js (story 2.3): where it refuses to run, before anything connects or is changed.
 * What it answers on real servers: deploy/local-aws/proveTryRights.js.
 */
const { run, verdict, WORD } = require('../scripts/database-copy/tryRights');
const { KNOWN_PRODUCTION_SUPABASE_REFS } = require('../config/env');

const never = class { constructor() { throw new Error('it connected'); } };
const url = (ref) => `postgresql://postgres.${ref}:made-up@aws-0-ap-south-1.pooler.supabase.com:5432/postgres?sslmode=verify-full&sslrootcert=${__filename}`;
const tried = async (env, argv = [WORD], Client = never) => { const lines = []; const code = await run({ argv, env, out: (l) => lines.push(l), Client }); return { code, text: lines.join('\n') }; };

it.each(KNOWN_PRODUCTION_SUPABASE_REFS)('refuses production\'s project %s under every KOOTT_ENV', async (ref) => {
  for (const KOOTT_ENV of ['local', 'demo', 'staging', 'production', undefined]) {
    const r = await tried({ KOOTT_ENV, OLD_DATABASE_URL: url(ref) });
    expect(r).toEqual({ code: 2, text: expect.stringMatching(/^Refusing: .*(production Supabase project|KOOTT_ENV is production|KOOTT_ENV is local)/) });
    expect(r.text).not.toMatch(/made-up/);
  }
});
it('refuses KOOTT_ENV=production, and a project the settings name as production', async () => {
  expect((await tried({ KOOTT_ENV: 'production', OLD_DATABASE_URL: url('madeuptestproject') })).code).toBe(2);
  expect((await tried({ KOOTT_ENV: 'demo', PRODUCTION_SUPABASE_REFS: 'madeuptestproject', OLD_DATABASE_URL: url('madeuptestproject') })).code).toBe(2);
});
it('needs its own word, alone', async () => {
  for (const argv of [[], ['--allow-production'], [WORD, '--allow-production'], ['--yes']]) expect(await tried({ KOOTT_ENV: 'demo', OLD_DATABASE_URL: url('madeuptestproject') }, argv)).toEqual({ code: 2, text: expect.stringMatching(/^Say --try-on-test-database/) });
});
it.each([[null, 'demo'], [null, undefined], ['koott environment: production', 'demo'], ['koott environment: staging', 'demo'], ['koott environment: demo', undefined], ['a test database', 'demo']])('a database that says %s is not touched while KOOTT_ENV is %s', async (said, KOOTT_ENV) => {
  const asked = [];
  const Client = class { on() {} async connect() {} async end() {} async query(sql) { asked.push(sql); return { rows: [{ said, name: 'postgres', super: false, things: true }] }; } };
  const r = await tried({ KOOTT_ENV, OLD_DATABASE_URL: url('madeuptestproject') }, [WORD], Client);
  expect(r).toEqual({ code: 2, text: expect.stringMatching(/Refusing: this database .*Nothing was changed/) });
  expect(asked.filter((sql) => !/^(select|discard all)/i.test(sql))).toEqual([]);
});

it('a login of our own goes before `postgres` when both work, and only when it gets past the row rules', () => {
  const all = (works) => Object.fromEntries(['1', '2a', '2b', '3'].map((n) => [n, works.includes(n) ? { works: true } : { code: '42501' }]));
  expect(verdict(all(['2b', '3']), { yes: true }, 'postgres')).toMatch(/^2b\. .*not postgres, though 3 works too/);
  expect(verdict(all(['2b', '3']), { code: '42501' }, 'postgres')).toMatch(/^3\. .*2b works, but/);
  expect(verdict(all(['3']), { yes: true }, 'postgres')).toMatch(/^3\. .*may not switch them off/);
  expect(verdict(all(['2b']), { code: '42501' }, 'postgres')).toMatch(/^not yet\./);
  expect(verdict({ ...all(['3']), '2b': { unknown: true } }, { yes: true }, 'postgres')).toMatch(/^not known\. 2b could not be told; 3 works/);
  expect(verdict(all([]), { yes: true }, 'postgres')).toMatch(/^none works/);
});
