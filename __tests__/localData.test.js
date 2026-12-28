/**
 * Story 13.4a, requirement 6 (SB-20): a laptop runs on local data only.
 *
 *   - NODE_ENV=development with SUPABASE_URL (or NEXT_PUBLIC_SUPABASE_URL) or DATABASE_URL
 *     pointing anywhere but 127.0.0.1, localhost, ::1 or host.docker.internal: refused,
 *     naming the setting (never its value).
 *   - Any NODE_ENV but production with a production project ref in either: refused.
 *   - There is no switch to run a laptop against remote data.
 *
 * check() is what `node server.js` runs at boot (configEnv.test.js shows a refused start
 * exits before it listens). The debug routes' removal is in debugRoutesGone.test.js.
 */
const { REQUIRED_OK } = require('./support/envTestKit.cjs');
const { freePort } = require('./support/ownServer.cjs');

const loadEnv = () => require('../config/env');

describe('requirement 6: a laptop runs on local data only', () => {
  const dev = (over) => loadEnv().check({ ...REQUIRED_OK, NODE_ENV: 'development', ...over });

  it('development against a remote Supabase URL is refused, naming the setting', () => {
    const problems = dev({ SUPABASE_URL: 'https://abcdefghijklmnopqrst.supabase.co' });
    expect(problems).toEqual([{ name: 'SUPABASE_URL', problem: expect.stringMatching(/local data/) }]);
    expect(JSON.stringify(problems)).not.toMatch(/abcdefghij/);
  });

  it('development against a remote DATABASE_URL is refused', () => {
    expect(dev({ DATABASE_URL: 'postgresql://postgres:pw@db.example.com:5432/postgres' }).map((p) => p.name)).toEqual(['DATABASE_URL']);
  });

  it('development against 127.0.0.1, localhost, ::1 and host.docker.internal is allowed', () => {
    expect(dev({ SUPABASE_URL: 'http://127.0.0.1:54321', DATABASE_URL: 'postgresql://postgres:postgres@127.0.0.1:54322/postgres' })).toEqual([]);
    expect(dev({ SUPABASE_URL: 'http://localhost:54321' })).toEqual([]);
    expect(dev({ SUPABASE_URL: 'http://[::1]:54321' })).toEqual([]);
    expect(dev({ SUPABASE_URL: 'http://host.docker.internal:54321' })).toEqual([]);
  });

  it.each(['test', 'staging', 'development'])('NODE_ENV=%s with a production project ref is refused', (nodeEnv) => {
    const env = loadEnv();
    const [ref] = env.KNOWN_PRODUCTION_SUPABASE_REFS;
    // staging is no longer a NODE_ENV word (story 1.4), so it is named as well.
    const check = (vars) => env.check(vars).filter((p) => !(nodeEnv === 'staging' && p.name === 'NODE_ENV'));
    const problems = check({ ...REQUIRED_OK, NODE_ENV: nodeEnv, SUPABASE_URL: `https://${ref}.supabase.co` });
    expect(problems).toEqual([{ name: 'SUPABASE_URL', problem: expect.stringMatching(/production Supabase project/) }]);
    const pooled = check({ ...REQUIRED_OK, NODE_ENV: nodeEnv, DATABASE_URL: `postgresql://postgres.${ref}:pw@aws-0-ap-south-1.pooler.supabase.com:6543/postgres` });
    expect(pooled.map((p) => p.name)).toEqual(['DATABASE_URL']);
  });

  it('NODE_ENV=production may name a production project', () => {
    const env = loadEnv();
    // KOOTT_ENV: needed with NODE_ENV=production since story 1.4.
    expect(env.check({ ...REQUIRED_OK, NODE_ENV: 'production', KOOTT_ENV: 'production', SUPABASE_URL: `https://${env.KNOWN_PRODUCTION_SUPABASE_REFS[0]}.supabase.co` })).toEqual([]);
  });
});


describe('requirement 6: no way around it', () => {
  it('declares no setting that would let development use remote data', () => {
    const names = loadEnv().SETTINGS.map((s) => s.name);
    expect(names.filter((n) => /REMOTE|ALLOW_PROD|OVERRIDE|UNSAFE/.test(n))).toEqual([]);
  });

  it('`node server.js` in development against a remote Supabase URL exits 1, naming SUPABASE_URL only', async () => {
    const path = require('path');
    const { spawn } = require('child_process');
    const env = {
      PATH: process.env.PATH, HOME: process.env.HOME, PORT: String(await freePort()),
      LIVE_JOBS: 'off', AUTO_TASKS: 'off', BOOKING_SWEEPER: 'off',
      ...REQUIRED_OK, NODE_ENV: 'development', SUPABASE_URL: 'https://remote-project-fake.supabase.co',
    };
    const child = spawn(process.execPath, ['-r', path.join(__dirname, 'support', 'noDotenv.cjs'), 'server.js'], { cwd: path.join(__dirname, '..'), env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (c) => { out += c; });
    child.stderr.on('data', (c) => { out += c; });
    const code = await new Promise((resolve) => {
      const timer = setTimeout(() => { child.kill('SIGKILL'); resolve('still running after 15 s'); }, 15000);
      child.on('exit', (c) => { clearTimeout(timer); resolve(c); });
    });
    expect(code).toBe(1);
    expect(out).toMatch(/SUPABASE_URL \(must point at local data in development/);
    expect(out).not.toMatch(/remote-project-fake/);
  }, 30000);
});
