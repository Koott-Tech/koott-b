/**
 * Story 13.4a, requirements 1 and 2 (AD-18): koott-b reads every setting from one module,
 * config/env.js.
 *
 *   1  process.env is read only in config/env.js (runtime code: everything but scripts/ and
 *      __tests__/); every setting is declared with a type, a default or "required", whether
 *      it is a secret, and one line on what it does; flags read on/off, true/false, 1/0.
 *   2  a missing required setting, a port that is not a number or a flag that is not on/off
 *      is named by check(), never with its value; `node server.js` stops before it listens.
 *   7  DATABASE_URL is a secret Postgres URL, optional for the API (which opens no pg
 *      connection of its own), the local Supabase on a laptop.
 *
 * Every value here is fake.
 */
jest.setTimeout(30000);

const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');
const loadEnv = () => require('../config/env');

const { runtimeFiles, read, REQUIRED_OK } = require('./support/envTestKit.cjs');
const { freePort } = require('./support/ownServer.cjs');

describe('requirement 1: process.env is read in config/env.js only', () => {
  it('no runtime file but config/env.js reads process.env', () => {
    const readers = runtimeFiles()
      .filter((rel) => rel !== path.join('config', 'env.js'))
      .filter((rel) => /process\.env\b/.test(read(rel)));
    expect(readers).toEqual([]);
  });

  it('every env.NAME read in runtime code is a declared setting', () => {
    const { SETTINGS } = loadEnv();
    const declared = new Set(SETTINGS.map((s) => s.name));
    const unknown = [];
    runtimeFiles().filter((rel) => rel !== path.join('config', 'env.js')).forEach((rel) => {
      const src = read(rel);
      for (const m of src.matchAll(/\benv\.([A-Z][A-Z0-9_]*)\b/g)) if (!declared.has(m[1])) unknown.push(`${rel}: ${m[1]}`);
    });
    expect(unknown).toEqual([]);
  });

  it('declares every setting with a type, a default or required, secret or not, and one line on what it does', () => {
    const { SETTINGS } = loadEnv();
    expect(SETTINGS.length).toBeGreaterThanOrEqual(125);
    const names = SETTINGS.map((s) => s.name);
    expect(new Set(names).size).toBe(names.length);
    SETTINGS.forEach((s) => {
      expect(s.name).toMatch(/^[A-Z][A-Z0-9_]*$/);
      expect(['string', 'url', 'list', 'int', 'number', 'port', 'flag', 'enum', 'json', 'postgres']).toContain(s.type);
      expect(typeof s.doc).toBe('string');
      expect(s.doc.length).toBeGreaterThan(5);
      expect(s.doc).not.toMatch(/\n/);
      if (s.required) expect(s.default).toBeUndefined();
    });
    // 13.3's settings live here now.
    expect(names).toEqual(expect.arrayContaining(['LOG_LEVEL', 'ERROR_TRACKING', 'TRUST_PROXY_HOPS']));
  });

  it('a misspelt setting throws instead of reading as undefined', () => {
    expect(() => loadEnv().FRONTEND_ULR).toThrow(/no setting named FRONTEND_ULR/);
  });

  it.each([
    ['on', true], ['ON', true], ['true', true], ['1', true],
    ['off', false], ['Off', false], ['false', false], ['0', false], [' off ', false],
  ])('flag value %p reads as %p', (raw, value) => {
    const before = process.env.EMAILS_OFF;
    try {
      process.env.EMAILS_OFF = raw;
      expect(loadEnv().EMAILS_OFF).toBe(value);
    } finally {
      if (before === undefined) delete process.env.EMAILS_OFF; else process.env.EMAILS_OFF = before;
    }
  });

  it('yes / no and other words are not flag values: they read as the default and check() names them', () => {
    const env = loadEnv();
    const before = process.env.ERROR_TRACKING;
    try {
      process.env.ERROR_TRACKING = 'yes';
      expect(env.ERROR_TRACKING).toBe(false);
      expect(env.check({ ...REQUIRED_OK, ERROR_TRACKING: 'yes' })).toEqual([{ name: 'ERROR_TRACKING', problem: 'not on or off' }]);
    } finally {
      if (before === undefined) delete process.env.ERROR_TRACKING; else process.env.ERROR_TRACKING = before;
    }
  });

  it('reads each value at the moment it is asked for (a test can change a setting without a reload)', () => {
    const env = loadEnv();
    const before = process.env.SUPABASE_TIMEOUT_MS;
    try {
      delete process.env.SUPABASE_TIMEOUT_MS;
      expect(env.SUPABASE_TIMEOUT_MS).toBe(20000);
      process.env.SUPABASE_TIMEOUT_MS = '1500';
      expect(env.SUPABASE_TIMEOUT_MS).toBe(1500);
      process.env.SUPABASE_TIMEOUT_MS = 'soon';
      expect(env.SUPABASE_TIMEOUT_MS).toBe(20000); // wrong type: the default (boot refuses it)
    } finally {
      if (before === undefined) delete process.env.SUPABASE_TIMEOUT_MS; else process.env.SUPABASE_TIMEOUT_MS = before;
    }
  });
});

describe('requirement 2: a missing or wrong setting is named, never its value', () => {
  it('a full set of required settings has no problem', () => {
    expect(loadEnv().check({ ...REQUIRED_OK })).toEqual([]);
  });

  it('names a missing required setting', () => {
    const { JWT_SECRET, ...rest } = REQUIRED_OK;
    expect(loadEnv().check(rest)).toEqual([{ name: 'JWT_SECRET', problem: 'required, not set' }]);
    expect(loadEnv().check({ ...REQUIRED_OK, JWT_SECRET: '   ' })).toEqual([{ name: 'JWT_SECRET', problem: 'required, not set' }]);
  });

  it('names a port that is not a number and a flag that is not on or off, without their values', () => {
    const env = loadEnv();
    const problems = env.check({ ...REQUIRED_OK, PORT: 'eighty-eighty', LIVE_JOBS: 'sometimes' });
    expect(problems).toEqual([
      { name: 'PORT', problem: 'not a port number' },
      { name: 'LIVE_JOBS', problem: 'not on or off' },
    ]);
    const text = env.describe(problems);
    expect(text).toMatch(/PORT/);
    expect(text).toMatch(/LIVE_JOBS/);
    expect(text).not.toMatch(/eighty|sometimes/);
  });

  it('names every bad setting at once', () => {
    const env = loadEnv();
    const problems = env.check({ NODE_ENV: 'test', PORT: '0' });
    const required = env.SETTINGS.filter((s) => s.required && s.name !== 'NODE_ENV').map((s) => s.name);
    expect(required).toEqual(expect.arrayContaining(['SUPABASE_URL', 'SUPABASE_ANON_KEY', 'SUPABASE_SERVICE_ROLE_KEY', 'JWT_SECRET']));
    expect(problems.map((p) => p.name).sort()).toEqual([...required, 'PORT'].sort());
  });

  it('`node server.js` without JWT_SECRET exits non-zero before it listens, naming it and printing no value', async () => {
    const port = await freePort();
    const { JWT_SECRET, ...rest } = REQUIRED_OK;
    const env = { PATH: process.env.PATH, HOME: process.env.HOME, PORT: String(port), LIVE_JOBS: 'off', AUTO_TASKS: 'off', BOOKING_SWEEPER: 'off', ...rest };
    const child = spawn(process.execPath, ['-r', path.join(__dirname, 'support', 'noDotenv.cjs'), 'server.js'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (c) => { out += c; });
    child.stderr.on('data', (c) => { out += c; });
    const code = await new Promise((resolve) => {
      const timer = setTimeout(() => { child.kill('SIGKILL'); resolve('still running after 15 s'); }, 15000);
      child.on('exit', (c) => { clearTimeout(timer); resolve(c); });
    });
    expect(code).toBe(1);
    expect(out).toMatch(/JWT_SECRET \(required, not set\)/);
    Object.values(rest).filter((v) => /fake/.test(v)).forEach((v) => expect(out).not.toContain(v));
    expect(out).not.toMatch(/running on port/);
  });
});


describe('requirement 7: DATABASE_URL', () => {
  it('is a secret Postgres URL the API does not require, and the template gives the laptop value', () => {
    const env = loadEnv();
    const def = env.SETTINGS.find((s) => s.name === 'DATABASE_URL');
    expect(def).toMatchObject({ type: 'postgres', secret: true });
    expect(def.required).toBeFalsy();
    expect(env.check({ ...REQUIRED_OK, DATABASE_URL: 'mysql://x' })).toEqual([{ name: 'DATABASE_URL', problem: 'not a postgres:// URL' }]);
    expect(env.template()).toMatch(/^# .*127\.0\.0\.1:54322.*\nDATABASE_URL=$/m);
  });

  it('no runtime file opens a pg connection but the worker\'s job lock (AD-15: the worker and the migration runner only)', () => {
    const found = runtimeFiles().filter((rel) => /require\(['"]pg['"]\)/.test(read(rel)));
    expect(found).toEqual([path.join('jobs', 'lock.js')]);
  });
});
