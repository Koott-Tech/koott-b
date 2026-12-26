/**
 * Story 1.4 (parallel AWS), requirements 3, 4 and 5 (R2; AD-18): KOOTT_ENV names the
 * environment, and the guards in config/env.js work on any database.
 *
 *   3  KOOTT_ENV=production refuses a phone code bypass on any address; NODE_ENV=production
 *      without KOOTT_ENV refuses to start
 *   4  a known production Supabase project is production whatever KOOTT_ENV says, however the
 *      address is written; no setting switches that off
 *   5  KOOTT_ENV=local takes this machine and the containers in LOCAL_SERVICE_HOSTS, nothing else
 *
 * The big table's answers are written by hand from the rules, not worked out by code. Nothing here
 * connects anywhere: every address is made up, but for the built-in production refs (public in
 * config/env.js), which are only ever text.
 */
jest.setTimeout(60000);

const http = require('http');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const { domainToASCII } = require('url');
const { ROOT, REQUIRED_OK, STAGING_OK } = require('./support/envTestKit.cjs');
const env = require('../config/env');

const [REF, OLD_REF] = env.KNOWN_PRODUCTION_SUPABASE_REFS;
const SECRET = 'hidden-word-9';
const pg = (host, user = 'app') => `postgresql://${user}:${SECRET}@${host}:5432/koott`;
const names = (problems) => [...new Set(problems.map((p) => p.name))].sort();

describe('every pairing of KOOTT_ENV, NODE_ENV, address and bypass', () => {
  const ADDRESSES = [
    ['laptop', 'SUPABASE_URL', 'http://127.0.0.1:54321'],
    ['listed container', 'DATABASE_URL', pg('postgres')],
    ['unlisted container', 'DATABASE_URL', pg('otherbox')],
    ['production by host', 'SUPABASE_URL', `https://${REF}.supabase.co`],
    ['production by pooler user', 'DATABASE_URL', pg('aws-0-ap-south-1.pooler.supabase.com', `postgres.${REF}`)],
    ['production in upper case', 'SUPABASE_URL', `https://${REF.toUpperCase()}.SUPABASE.CO`],
    ['demo project', 'SUPABASE_URL', 'https://madeupdemoref00000002.supabase.co'],
    ['plain remote Postgres', 'DATABASE_URL', pg('db.madeup-plain.example.invalid')],
  ];
  /**
   * One cell per address, in the order above: what is named with the bypass off / on.
   * A the address setting, K KOOTT_ENV, N NODE_ENV, B the bypass, - nothing (it starts).
   * PRODUCTION_SUPABASE_REFS is unset.
   */
  const TABLE = `
    unset      development  -/-    A/AB   A/AB   A/AB   A/AB   A/AB   A/AB   A/AB
    unset      test         -/-    -/B    -/B    A/AB   A/AB   A/AB   -/B    -/B
    unset      production   K/K    K/KB   K/KB   K/KB   K/KB   K/KB   K/KB   K/KB
    local      development  -/-    -/-    A/AB   K/KB   K/KB   K/KB   A/AB   A/AB
    local      test         -/-    -/-    A/AB   K/KB   K/KB   K/KB   A/AB   A/AB
    local      production   -/-    -/-    A/AB   K/KB   K/KB   K/KB   A/AB   A/AB
    demo       development  -/-    A/AB   A/AB   K/KB   K/KB   K/KB   A/AB   A/AB
    demo       test         -/-    -/B    -/B    K/KB   K/KB   K/KB   -/B    -/B
    demo       production   -/-    -/B    -/B    K/KB   K/KB   K/KB   -/B    -/B
    staging    development  -/B    A/AB   A/AB   K/KB   K/KB   K/KB   A/AB   A/AB
    staging    test         -/B    -/B    -/B    K/KB   K/KB   K/KB   -/B    -/B
    staging    production   -/B    -/B    -/B    K/KB   K/KB   K/KB   -/B    -/B
    production development  N/NB   N/NB   N/NB   N/NB   N/NB   N/NB   N/NB   N/NB
    production test         N/NB   N/NB   N/NB   N/NB   N/NB   N/NB   N/NB   N/NB
    production production   -/B    -/B    -/B    -/B    -/B    -/B    -/B    -/B
    prodution  development  K/K    KA/KAB KA/KAB KA/KAB KA/KAB KA/KAB KA/KAB KA/KAB
    prodution  test         K/K    K/KB   K/KB   KA/KAB KA/KAB KA/KAB K/KB   K/KB
    prodution  production   K/K    K/KB   K/KB   K/KB   K/KB   K/KB   K/KB   K/KB
  `;
  /** The same with PRODUCTION_SUPABASE_REFS set: the rows that matter (demo production is the demo today). */
  const TABLE_REFS_SET = `
    unset      development  -/-    A/A    A/A    A/AB   A/AB   A/AB   A/A    A/A
    unset      test         -/-    -/-    -/-    A/AB   A/AB   A/AB   -/-    -/-
    demo       test         -/-    -/-    -/-    K/KB   K/KB   K/KB   -/-    -/-
    unset      production   K/K    K/K    K/K    K/KB   K/KB   K/KB   K/K    K/K
    local      production   -/-    -/-    A/A    K/KB   K/KB   K/KB   A/A    A/A
    demo       production   -/-    -/-    -/-    K/KB   K/KB   K/KB   -/-    -/-
    staging    production   -/B    -/B    -/B    K/KB   K/KB   K/KB   -/B    -/B
    production production   -/B    -/B    -/B    -/B    -/B    -/B    -/B    -/B
    prodution  production   K/K    K/K    K/K    K/KB   K/KB   K/KB   K/K    K/K
  `;
  const rows = (table, extra) => table.trim().split('\n').flatMap((line) => {
    const [koott, node, ...cells] = line.trim().split(/\s+/);
    expect(cells).toHaveLength(ADDRESSES.length);
    return cells.flatMap((cell, i) => cell.split('/').map((want, on) => [koott, node, ADDRESSES[i][0], on ? 'on' : 'off', want, ADDRESSES[i], extra]));
  });
  const ALL = [...rows(TABLE, {}), ...rows(TABLE_REFS_SET, { PRODUCTION_SUPABASE_REFS: 'someotherref0000000001' })];

  it('covers 6 names x 3 NODE_ENV x 8 addresses x 2, plus the demo list', () => {
    expect(rows(TABLE, {})).toHaveLength(288);
    expect(new Set(ALL.map((r) => JSON.stringify(r))).size).toBe(288 + 144);
  });

  it.each(ALL)('KOOTT_ENV %s, NODE_ENV %s, %s, bypass %s: %s', (koott, node, _where, bypass, want, [, setting, address], extra) => {
    const vars = { ...REQUIRED_OK, ...STAGING_OK, NODE_ENV: node, LOCAL_SERVICE_HOSTS: 'postgrest,postgres', ...extra, [setting]: address };
    if (koott !== 'unset') vars.KOOTT_ENV = koott;
    if (bypass === 'on') vars.PHONE_OTP_ANY_NUMBER = 'on';
    const problems = env.check(vars);
    const named = { A: setting, K: 'KOOTT_ENV', N: 'NODE_ENV', B: 'PHONE_OTP_ANY_NUMBER' };
    expect(names(problems)).toEqual(want === '-' ? [] : [...want].map((c) => named[c]).sort());
    const text = env.describe(problems).toLowerCase();
    [address, new URL(address).hostname, SECRET, REF, 'someotherref', 'prodution']
      .filter((v) => !env.LOCAL_HOSTS.includes(v) && v !== 'postgres')
      .forEach((v) => expect(text).not.toContain(v.toLowerCase()));
  });
});

describe('the settings in use today', () => {
  const start = (vars) => env.check({ ...REQUIRED_OK, ...vars });

  it('the laptop: development, the local Supabase, any number takes the test code', () => {
    expect(start({ NODE_ENV: 'development', DATABASE_URL: pg('127.0.0.1'), PHONE_OTP_ANY_NUMBER: 'on' })).toEqual([]);
  });

  it("CI's own env block", () => {
    const yml = require('fs').readFileSync(path.join(ROOT, '.github', 'workflows', 'hari-dev-ci.yml'), 'utf8');
    const block = yml.slice(yml.indexOf('\nenv:\n'), yml.indexOf('\njobs:'));
    const vars = Object.fromEntries([...block.matchAll(/^ {2}([A-Z_]+): '?([^'\n]*)'?$/gm)].map((m) => [m[1], m[2]]));
    expect(vars).toMatchObject({ NODE_ENV: 'test', SUPABASE_URL: 'http://127.0.0.1:54321', LIVE_JOBS: 'off' });
    expect(env.check(vars)).toEqual([]);
  });

  const DEMO = {
    NODE_ENV: 'production', SUPABASE_URL: 'https://madeupdemoref00000002.supabase.co',
    DATABASE_URL: pg('aws-0-ap-south-1.pooler.supabase.com', 'postgres.madeupdemoref00000002'),
    PHONE_OTP_ANY_NUMBER: 'on', PHONE_OTP_DEV_ECHO: 'off', PRODUCTION_SUPABASE_REFS: `${REF},${OLD_REF}`,
  };
  it('the demo with KOOTT_ENV=demo added starts, and still needs PRODUCTION_SUPABASE_REFS', () => {
    expect(start({ ...DEMO, KOOTT_ENV: 'demo' })).toEqual([]);
    expect(start({ ...DEMO, KOOTT_ENV: 'demo', PRODUCTION_SUPABASE_REFS: '' }))
      .toEqual([{ name: 'PHONE_OTP_ANY_NUMBER', problem: expect.stringMatching(/needs PRODUCTION_SUPABASE_REFS/) }]);
  });
  it('the demo without it does not start, and is told which setting', () => {
    expect(start(DEMO)).toEqual([{ name: 'KOOTT_ENV', problem: expect.stringMatching(/required.*local, demo, staging, production/) }]);
  });
});

describe('requirement 3: production is named', () => {
  const PLAIN = { ...REQUIRED_OK, NODE_ENV: 'production', KOOTT_ENV: 'production', SUPABASE_URL: 'https://api.madeup-plain.example.invalid', DATABASE_URL: pg('db.madeup-plain.example.invalid') };

  it.each([['PHONE_OTP_ANY_NUMBER', 'on'], ['PHONE_OTP_TEST_NUMBERS', '+919800000009'], ['PHONE_OTP_DEV_ECHO', '1']])('%s on a plain Postgres production is refused', (name, value) => {
    expect(env.check(PLAIN)).toEqual([]);
    // With the refs listed too: listing them is not a way past it.
    [{}, { PRODUCTION_SUPABASE_REFS: 'someotherref0000000001' }].forEach((extra) => {
      expect(env.check({ ...PLAIN, ...extra, [name]: value })).toEqual([{ name, problem: expect.stringMatching(/must not run in production: turn it off/) }]);
    });
  });

  it.each(['prod', 'Production', 'staging', 'live'])('NODE_ENV=%s without KOOTT_ENV is refused too', (word) => {
    expect(names(env.check({ ...PLAIN, KOOTT_ENV: '', NODE_ENV: word }))).toEqual(['KOOTT_ENV', 'NODE_ENV']);
  });

  it.each(['prod', 'live', 'staging', 'Production', 'production ', ' test', 'TEST', 'constructor'])('NODE_ENV=%j is refused with any KOOTT_ENV, and opens no way past the bypass rule', (word) => {
    ['local', 'demo', 'staging', 'production'].forEach((KOOTT_ENV) => {
      expect(names(env.check({ ...REQUIRED_OK, ...STAGING_OK, SUPABASE_URL: 'http://127.0.0.1:54321', KOOTT_ENV, NODE_ENV: word }))).toEqual(['NODE_ENV']);
    });
    [undefined, 'demo', 'staging', 'production'].forEach((KOOTT_ENV) => {
      expect(names(env.check({ ...PLAIN, KOOTT_ENV, NODE_ENV: word, PHONE_OTP_ANY_NUMBER: 'on' }))).toEqual(expect.arrayContaining(['NODE_ENV', 'PHONE_OTP_ANY_NUMBER']));
    });
  });

  it.each(['constructor', 'toString', 'valueOf', '__proto__', 'hasOwnProperty'])('a flag set to %s is not a flag word: refused, and never on', (word) => {
    env.PHONE_BYPASS_SETTINGS.filter((name) => name !== 'PHONE_OTP_TEST_NUMBERS').forEach((name) => {
      expect(env.check({ ...PLAIN, [name]: word })).toEqual([{ name, problem: expect.stringMatching(/not on or off/) }]);
      expect(env.read(name, { [name]: word })).not.toBeInstanceOf(Function);
    });
    expect(names(env.check({ ...PLAIN, KOOTT_ENV: word }))).toEqual(['KOOTT_ENV']);
  });

  it('KOOTT_ENV reads in any case', () => {
    expect(env.check({ ...PLAIN, KOOTT_ENV: ' Production ' })).toEqual([]);
    expect(names(env.check({ ...PLAIN, KOOTT_ENV: 'PRODUCTION', PHONE_OTP_ANY_NUMBER: 'on' }))).toEqual(['PHONE_OTP_ANY_NUMBER']);
  });
});

describe('requirement 4: a known production project is production', () => {
  const others = { ...REQUIRED_OK, ...STAGING_OK, NODE_ENV: 'production', PRODUCTION_SUPABASE_REFS: 'someotherref0000000001', LOCAL_SERVICE_HOSTS: 'postgres', DATABASE_API_KEY: 'k', STORAGE_KEY: 'k', AUTH_KEY: 'k' };
  const encoded = (s) => [...s].map((c) => `%${c.charCodeAt(0).toString(16)}`).join('');
  const wide = (s) => [...s].map((c) => String.fromCodePoint(c.charCodeAt(0) + 0xfee0)).join('');

  it.each(env.DATA_SETTINGS)('in %s: KOOTT_ENV local, demo and staging are all refused, bypass or not', (setting) => {
    const value = setting === 'DATABASE_URL' ? pg(`db.${REF}.supabase.co`) : `https://${REF}.supabase.co`;
    ['local', 'demo', 'staging'].forEach((KOOTT_ENV) => {
      expect(names(env.check({ ...others, KOOTT_ENV, [setting]: value }))).toEqual(['KOOTT_ENV']);
      expect(names(env.check({ ...others, KOOTT_ENV, [setting]: value, PHONE_OTP_ANY_NUMBER: 'on' }))).toEqual(['KOOTT_ENV', 'PHONE_OTP_ANY_NUMBER']);
    });
    expect(env.check({ ...others, KOOTT_ENV: 'production', [setting]: value })).toEqual([]);
  });

  it.each([
    ['the older project', 'SUPABASE_URL', `https://${OLD_REF}.supabase.co`],
    ['percent-encoded', 'SUPABASE_URL', `https://${encoded(REF)}.supabase.co`],
    ['a pooler user percent-encoded twice', 'DATABASE_URL', pg('aws-0-ap-south-1.pooler.supabase.com', encoded(`postgres.${REF}`).replace(/%/g, '%25'))],
    ['one letter encoded, upper case', 'SUPABASE_URL', `https://${encoded(REF[0].toUpperCase())}${REF.slice(1).toUpperCase()}.supabase.co`],
    ['full-width letters', 'SUPABASE_URL', `https://${wide(REF)}.supabase.co`],
    ['a soft hyphen inside', 'SUPABASE_URL', `https://${REF.slice(0, 5)}\u00ad${REF.slice(5)}.supabase.co`],
    ['an encoded pooler user', 'DATABASE_URL', pg('aws-0-ap-south-1.pooler.supabase.com', encoded(`postgres.${REF}`))],
    ['a tab inside a percent code', 'SUPABASE_URL', `https://%\t${REF.charCodeAt(0).toString(16)}${REF.slice(1)}.supabase.co`],
    ['a line break inside a percent code', 'SUPABASE_URL', `https://${REF[0]}%${REF.charCodeAt(1).toString(16)[0]}\n${REF.charCodeAt(1).toString(16)[1]}${REF.slice(2)}.supabase.co`],
    ['a mixed-case pooler user', 'DATABASE_URL', pg('aws-0-ap-south-1.pooler.supabase.com', `postgres.${REF.slice(0, 9).toUpperCase()}${REF.slice(9)}`)],
    ['?host= on a local address', 'DATABASE_URL', `${pg('127.0.0.1')}?host=db.${REF}.supabase.co`],
    ['?user= on the pooler', 'DATABASE_URL', `${pg('aws-0-ap-south-1.pooler.supabase.com')}?user=postgres.${encoded(REF)}`],
  ])('%s', (_, setting, value) => {
    expect(names(env.check({ ...others, KOOTT_ENV: 'demo', [setting]: value, PHONE_OTP_ANY_NUMBER: 'on' }))).toEqual(['KOOTT_ENV', 'PHONE_OTP_ANY_NUMBER']);
    expect(names(env.check({ ...REQUIRED_OK, NODE_ENV: 'test', [setting]: value }))).toEqual([setting]);
  });

  // Which signs count as a letter depends on the Node: U+1DF95 is ss since Unicode 17 (Node 26.15 with ada 4.1),
  // and an older Node refuses the whole name. So every sign that this Node looks up as a part of the ref is tried.
  it('every sign that this Node looks up as a letter of the ref', () => {
    const signs = [];
    for (let i = 0x80; i < 0x110000; i += 1) {
      if (i === 0xd800) i = 0xe000;
      const sign = String.fromCodePoint(i);
      const letters = domainToASCII(`a${sign}b`).slice(1, -1);
      if (/^[a-z0-9]+$/.test(letters) && REF.includes(letters)) signs.push([sign, letters]);
    }
    expect(signs.map(([, letters]) => letters)).toEqual(expect.arrayContaining(['s', 'a']));
    expect(signs.length).toBeGreaterThan(200);
    const seen = (setting, address) => env.atProduction({ [setting]: address }).includes(setting);
    expect(signs.filter(([sign, letters]) => {
      const host = `${REF.replace(letters, sign)}.supabase.co`;
      return domainToASCII(host) !== `${REF}.supabase.co` || !seen('SUPABASE_URL', `https://${host}`) || !seen('DATABASE_URL', pg(`db.${host}`));
    })).toEqual([]);
  });

  it.each([['ss', '\u{1df95}'], ['ss', '\u{1d6a6}']])('for %s the sign %s: production, or a name that this Node cannot look up at all', async (letters, sign) => {
    const host = `${REF.replace(letters, sign)}.supabase.co`;
    const demo = { ...others, KOOTT_ENV: 'demo', PHONE_OTP_ANY_NUMBER: 'on' };
    const [byUrl, byDatabase] = [{ SUPABASE_URL: `https://${host}` }, { DATABASE_URL: pg(`db.${host}`) }].map((address) => names(env.check({ ...demo, ...address })));
    if (domainToASCII(host)) {
      expect([byUrl, byDatabase]).toEqual(Array(2).fill(['KOOTT_ENV', 'PHONE_OTP_ANY_NUMBER']));
    } else {
      expect(byUrl).toEqual(['SUPABASE_URL']); // not a URL: it does not start
      await expect(require('dns').promises.lookup(`db.${host}`)).rejects.toMatchObject({ code: 'EINVAL' }); // nobody is asked
    }
  });

  it('PRODUCTION_SUPABASE_REFS only adds: the built-in refs count whatever it says', () => {
    ['', 'someotherref0000000001', `-${REF}`, '!'].forEach((PRODUCTION_SUPABASE_REFS) => {
      expect(env.productionSupabaseRefs({ PRODUCTION_SUPABASE_REFS })).toEqual(expect.arrayContaining([REF, OLD_REF]));
    });
    expect(names(env.check({ ...others, KOOTT_ENV: 'demo', PRODUCTION_SUPABASE_REFS: 'MadeUpListedRef01', SUPABASE_URL: 'https://madeuplistedref01.supabase.co' }))).toEqual(['KOOTT_ENV']);
  });
});

describe('DATABASE_URL names its own host and user (pg would fill them from PGHOST and PGUSER)', () => {
  const POOLER = 'aws-0-ap-south-1.pooler.supabase.com';
  const PG = { PGHOST: `db.${REF}.supabase.co`, PGUSER: `postgres.${REF}` };

  it.each([
    ['no host', 'postgresql:///postgres'],
    ['no host, a user', `postgresql://app:${SECRET}@/postgres`],
    ['no user', `postgresql://${POOLER}:5432/postgres`],
    ['an empty user', `postgresql://:${SECRET}@${POOLER}/postgres`],
    ['an empty ?user=', `postgresql://${POOLER}/postgres?user=`],
    ['no user on this machine', 'postgresql://127.0.0.1/postgres'],
  ])('%s is refused in every environment', (_, DATABASE_URL) => {
    [{ NODE_ENV: 'development' }, { NODE_ENV: 'test' }, { NODE_ENV: 'production', KOOTT_ENV: 'demo' }, { NODE_ENV: 'production', KOOTT_ENV: 'local' }].forEach((vars) => {
      const problems = env.check({ ...REQUIRED_OK, SUPABASE_URL: 'http://127.0.0.1:54321', ...PG, ...vars, DATABASE_URL });
      expect(names(problems)).toEqual(['DATABASE_URL']);
      expect(env.describe(problems)).not.toMatch(new RegExp(`${SECRET}|${REF}|pooler`));
    });
  });

  it('with both in the URL, PGHOST and PGUSER change nothing', () => {
    expect(env.check({ ...REQUIRED_OK, NODE_ENV: 'development', SUPABASE_URL: 'http://127.0.0.1:54321', ...PG, DATABASE_URL: pg('127.0.0.1') })).toEqual([]);
    expect(env.check({ ...REQUIRED_OK, NODE_ENV: 'development', DATABASE_URL: 'postgresql:///koott?host=127.0.0.1&user=app' })).toEqual([]);
  });

  it('spaces around it are dropped, so pg connects where the guard looked', () => {
    expect(env.read('DATABASE_URL', { DATABASE_URL: ` ${pg('127.0.0.1')}\n` })).toBe(pg('127.0.0.1'));
  });

  it('a project named in PGOPTIONS, which the pooler reads, counts as the address', () => {
    expect(names(env.check({ ...REQUIRED_OK, NODE_ENV: 'production', KOOTT_ENV: 'demo', DATABASE_URL: pg(POOLER), PGOPTIONS: `reference=${REF}` }))).toEqual(['KOOTT_ENV']);
  });

  it.each(['4417/rest', '4417?rest', '4417#rest'])('an unencoded password %s is refused, not read as a host', (password) => {
    expect(names(env.check({ ...REQUIRED_OK, NODE_ENV: 'test', DATABASE_URL: `postgresql://app:${password}@127.0.0.1:5432/koott` }))).toEqual(['DATABASE_URL']);
  });
});

describe('the TLS options in DATABASE_URL', () => {
  const RDS = pg('db.madeup-plain.example.invalid');
  const DEMO = { ...REQUIRED_OK, NODE_ENV: 'production', KOOTT_ENV: 'demo' };
  const problem = (DATABASE_URL) => env.check({ ...DEMO, DATABASE_URL }).map((p) => `${p.name} ${p.problem}`);
  const missing = path.join(__dirname, 'no-such-folder', 'ca.pem');

  it.each(['sslrootcert', 'sslcert', 'sslkey', '%73slrootcert'])('a file in %s that cannot be read is named as that, without its path', (option) => {
    const said = `DATABASE_URL names a certificate file that cannot be read (${option.replace('%73', 's')})`;
    expect(problem(`${RDS}?${option}=${missing}`)).toEqual([said]);
    expect(problem(`${RDS}?sslmode=verify-full&${option}=${encodeURIComponent(missing)}`)).toEqual([said]);
    expect(env.hostsOf(`${RDS}?${option}=${missing}`)).toEqual([]);
  });

  it('a file that can be read is fine; verify-ca without one, where pg refuses it, is not', () => {
    expect(problem(`${RDS}?sslmode=verify-full&sslrootcert=${__filename}`)).toEqual([]);
    expect(problem(`${RDS}?uselibpqcompat=true&sslmode=verify-ca`)).toEqual(['DATABASE_URL sslmode=verify-ca needs sslrootcert']);
  });

  // In a process of its own: pg warns once per process, and only outside Jest's own console.
  it("check() prints no sslmode warning, and the client's own still comes after it", () => {
    const code = `const env = require('./config/env');
      const url = process.env.TRY_URL;
      env.check({ ...process.env, DATABASE_URL: url }); env.hostsOf(url); env.postgresProblem(url);
      setImmediate(() => { console.error('CHECKED'); new (require('pg').Client)({ connectionString: url }); });`;
    const r = spawnSync(process.execPath, ['-e', code], { cwd: ROOT, encoding: 'utf8', timeout: 20000, env: { PATH: process.env.PATH, ...DEMO, TRY_URL: `${RDS}?sslmode=require` } });
    const [checking, connecting] = r.stderr.split('CHECKED');
    expect([r.status, checking]).toEqual([0, '']);
    expect(connecting).toMatch(/SECURITY WARNING.*sslmode/s);
  });

  it('no guard is looser with them: the host, the user and a production project are still seen', () => {
    const ssl = `sslmode=require&sslrootcert=${__filename}`;
    expect(env.hostsOf(`${pg('127.0.0.1')}?${ssl}&host=db.example.invalid`)).toEqual(expect.arrayContaining(['127.0.0.1', 'db.example.invalid']));
    expect(names(env.check({ ...DEMO, DATABASE_URL: `${RDS}?${ssl}&host=db.${REF}.supabase.co` }))).toEqual(['KOOTT_ENV']);
    expect(names(env.check({ ...DEMO, DATABASE_URL: `${RDS}?sslmode=${REF}` }))).toEqual(['KOOTT_ENV']);
    expect(names(env.check({ ...DEMO, KOOTT_ENV: 'local', DATABASE_URL: `${pg('127.0.0.1')}?${ssl}&host=db.example.invalid` }))).toEqual(['DATABASE_URL']);
    expect(problem(`postgresql://127.0.0.1/koott?${ssl}`)).toEqual([expect.stringMatching(/must name a host and a user/)]);
    expect(problem(`postgresql://app:pw&sslmode=x@db.example.invalid?${ssl}@evil.example.invalid/koott`)).toEqual([expect.stringMatching(/percent-encode/)]);
  });
});

describe('a production on plain Postgres, listed in PRODUCTION_SUPABASE_REFS', () => {
  it('is production too, whatever KOOTT_ENV says', () => {
    const vars = { ...REQUIRED_OK, NODE_ENV: 'production', PRODUCTION_SUPABASE_REFS: 'db.madeup-plain', DATABASE_URL: pg('db.madeup-plain.example.invalid'), PHONE_OTP_ANY_NUMBER: 'on' };
    expect(names(env.check({ ...vars, KOOTT_ENV: 'demo' }))).toEqual(['KOOTT_ENV', 'PHONE_OTP_ANY_NUMBER']);
  });
});

describe('requirement 5: containers on this machine', () => {
  const local = { ...REQUIRED_OK, NODE_ENV: 'production', KOOTT_ENV: 'local', PHONE_OTP_ANY_NUMBER: 'on', DATABASE_API_KEY: 'k', STORAGE_KEY: 'k', AUTH_KEY: 'k' };
  const stack = { ...local, LOCAL_SERVICE_HOSTS: 'postgres, postgrest,koott_files', DATABASE_URL: pg('postgres'), DATABASE_API_URL: 'http://postgrest:3000', STORAGE_URL: 'http://koott_files:9000', AUTH_URL: 'http://host.docker.internal:54321' };

  it('listed names are accepted in every address, in any case, with a bypass on', () => {
    expect(env.check(stack)).toEqual([]);
    expect(env.check({ ...stack, LOCAL_SERVICE_HOSTS: 'Postgres,POSTGREST,koott_files' })).toEqual([]);
  });

  it.each([
    ['DATABASE_URL', pg('db.madeup-plain.example.invalid')],
    ['DATABASE_URL', pg('postgres.example.invalid')],
    ['DATABASE_URL', `${pg('postgres')}?host=db.madeup-plain.example.invalid`],
    ['DATABASE_URL', 'postgresql:///koott'],
    ['DATABASE_API_URL', 'http://postgrest.example.invalid:3000'],
    ['DATABASE_API_URL', 'http://postgrest@files.example.invalid'],
    ['STORAGE_URL', 'https://files.example.invalid'],
    ['AUTH_URL', 'http://unlisted:9999'],
    ['SUPABASE_URL', 'https://madeupdemoref00000002.supabase.co'],
    ['NEXT_PUBLIC_SUPABASE_URL', 'https://madeupdemoref00000002.supabase.co'],
  ])('%s = %s is refused, naming it', (setting, value) => {
    ['development', 'test', 'production'].forEach((NODE_ENV) => {
      // The bypass is named too: an address that is not on this machine is not proven to be local.
      expect(names(env.check({ ...stack, NODE_ENV, [setting]: value }))).toEqual([setting, 'PHONE_OTP_ANY_NUMBER'].sort());
      expect(names(env.check({ ...stack, NODE_ENV, [setting]: value, PHONE_OTP_ANY_NUMBER: 'off' }))).toEqual([setting]);
    });
  });

  it.each(['db.example.com', '10.0.0.5', '134744072', '0x8080808', '::2', 'a b', 'postgres.', 'https://postgres', '-x'])('LOCAL_SERVICE_HOSTS refuses %s, and it never counts', (entry) => {
    const problems = env.check({ ...stack, LOCAL_SERVICE_HOSTS: `postgres,postgrest,koott_files,${entry}` });
    expect(problems).toEqual([{ name: 'LOCAL_SERVICE_HOSTS', problem: expect.stringMatching(/container names only/) }]);
    expect(env.isLocalStack(`http://${entry.replace(/^https:\/\//, '')}/`, { LOCAL_SERVICE_HOSTS: entry })).toBe(false);
  });

  it('the list is not used in any other environment', () => {
    const { KOOTT_ENV, PHONE_OTP_ANY_NUMBER, ...laptop } = { ...stack, NODE_ENV: 'development' };
    expect(names(env.check(laptop))).toEqual(['DATABASE_API_URL', 'DATABASE_URL', 'STORAGE_URL']);
    expect(names(env.check({ ...laptop, KOOTT_ENV: 'demo' }))).toEqual(['DATABASE_API_URL', 'DATABASE_URL', 'STORAGE_URL']);
  });

  it('development: ?host= does not hide a remote database', () => {
    expect(names(env.check({ ...REQUIRED_OK, NODE_ENV: 'development', DATABASE_URL: `${pg('127.0.0.1')}?host=db.madeup-plain.example.invalid` }))).toEqual(['DATABASE_URL']);
  });
});

describe('the seed scripts refuse production', () => {
  const { productionRefusal } = require('../scripts/footer/footerData');

  it('by name, on any address', () => {
    expect(productionRefusal([], { KOOTT_ENV: 'production', DATABASE_API_URL: 'http://postgrest:3000' })).toMatch(/KOOTT_ENV is production/);
    expect(productionRefusal([], { KOOTT_ENV: 'prodution' })).toMatch(/KOOTT_ENV is not/);
    ['production', 'prod', 'live '].forEach((NODE_ENV) => expect(productionRefusal([], { NODE_ENV, SUPABASE_URL: 'http://127.0.0.1:54321' })).toMatch(/KOOTT_ENV is not set/));
    expect(productionRefusal([], { KOOTT_ENV: 'local', STORAGE_URL: 'https://files.example.invalid' })).toMatch(/KOOTT_ENV is local, but STORAGE_URL/);
    expect(productionRefusal([], { NODE_ENV: 'development', DATABASE_API_URL: 'https://api.example.invalid' })).toMatch(/DATABASE_API_URL is remote/);
    ['local', 'demo', 'staging', ''].forEach((KOOTT_ENV) => expect(productionRefusal([], { KOOTT_ENV, SUPABASE_URL: 'http://127.0.0.1:54321' })).toBeNull());
  });

  it.each(['DATABASE_API_URL', 'STORAGE_URL', 'AUTH_URL', 'SUPABASE_URL'])('by a known project in %s, in any case', (setting) => {
    expect(productionRefusal([], { KOOTT_ENV: 'demo', [setting]: `https://${REF.toUpperCase()}.supabase.co` })).toMatch(/production/);
    expect(productionRefusal(['--ref', REF.toUpperCase()], {})).toMatch(/production/);
  });
});

describe('node server.js and node worker.js, started for real', () => {
  const BASE = {
    PATH: process.env.PATH, HOME: process.env.HOME, LIVE_JOBS: 'off', AUTO_TASKS: 'off', BOOKING_SWEEPER: 'off',
    ...REQUIRED_OK, NODE_ENV: 'production', DATABASE_URL: pg('db.madeup-plain.example.invalid'),
  };
  const children = new Set();
  afterAll(() => children.forEach((c) => c.kill('SIGKILL')));

  function start(file, vars) {
    const port = 20000 + Math.floor(Math.random() * 20000);
    const child = spawn(process.execPath, ['-r', path.join(__dirname, 'support', 'noDotenv.cjs'), file], {
      cwd: ROOT, env: { ...BASE, PORT: String(port), ...vars }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    children.add(child);
    const run = { child, port, out: '' };
    child.stdout.on('data', (c) => { run.out += c; });
    child.stderr.on('data', (c) => { run.out += c; });
    run.exit = new Promise((resolve) => { child.on('close', (code) => { children.delete(child); resolve(code); }); });
    return run;
  }

  const BAD = [
    ['a bypass on a production of plain Postgres', { KOOTT_ENV: 'production', PHONE_OTP_ANY_NUMBER: 'on' }, /PHONE_OTP_ANY_NUMBER \(a phone code bypass must not run in production/],
    ['a bypass set to a word every object has', { KOOTT_ENV: 'production', PHONE_OTP_ANY_NUMBER: 'constructor' }, /PHONE_OTP_ANY_NUMBER \(not on or off/],
    ['a stray space in NODE_ENV', { KOOTT_ENV: 'demo', NODE_ENV: 'production ' }, /NODE_ENV \(/],
    ['no database host, and PGHOST set', { KOOTT_ENV: 'demo', DATABASE_URL: 'postgresql:///postgres', PGHOST: `db.${REF}.supabase.co`, PGUSER: 'postgres' }, /DATABASE_URL \(must name a host and a user/],
    ['NODE_ENV=production and no KOOTT_ENV', {}, /KOOTT_ENV \(required/],
    ['a known production project called demo', { KOOTT_ENV: 'demo', SUPABASE_URL: `https://${REF}.supabase.co` }, /KOOTT_ENV \(SUPABASE_URL points at a production/],
    ['an unlisted host called local', { KOOTT_ENV: 'local', LOCAL_SERVICE_HOSTS: 'postgres' }, /DATABASE_URL \(must point at this machine/],
    ['a storage address without its key', { KOOTT_ENV: 'demo', STORAGE_URL: 'https://files.madeup-plain.example.invalid' }, /STORAGE_KEY \(required with STORAGE_URL/],
  ];
  it.each(BAD.flatMap((row) => [['server.js', ...row], ['worker.js', ...row]]))('%s: %s exits 1, names the setting, prints no value', async (file, _, vars, expected) => {
    const run = start(file, vars);
    const timer = setTimeout(() => run.child.kill('SIGKILL'), 15000);
    expect(await run.exit).toBe(1);
    clearTimeout(timer);
    expect(run.out).toMatch(expected);
    expect(run.out).not.toMatch(/running on port|Worker started/);
    [SECRET, 'madeup-plain', REF, ...Object.values(REQUIRED_OK).filter((v) => /fake/.test(v))].forEach((v) => expect(run.out).not.toContain(v));
  });

  it('server.js starts and answers with KOOTT_ENV=local and a listed container name', async () => {
    const run = start('server.js', {
      KOOTT_ENV: 'local', LOCAL_SERVICE_HOSTS: 'postgres', DATABASE_URL: pg('postgres'), SUPABASE_URL: 'http://127.0.0.1:9', PHONE_OTP_ANY_NUMBER: 'on',
    });
    const health = () => new Promise((resolve) => {
      http.get({ host: '127.0.0.1', port: run.port, path: '/health' }, (res) => { res.resume(); resolve(res.statusCode); }).on('error', () => resolve(null));
    });
    let status = null;
    for (let i = 0; i < 60 && status !== 200 && run.child.exitCode === null; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      status = await health();
      // eslint-disable-next-line no-await-in-loop
      if (status !== 200) await new Promise((r) => { setTimeout(r, 250); });
    }
    run.child.kill('SIGTERM');
    await run.exit;
    expect([status, run.out.includes(SECRET)]).toEqual([200, false]);
  });
});
