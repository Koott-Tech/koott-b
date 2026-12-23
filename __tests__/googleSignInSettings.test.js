/**
 * Parallel AWS story 4.1, criterion 4: GOOGLE_SIGN_IN. A word that is not allowed, or `direct`
 * without its own client or return pages, stops koott-b at the start and names the setting, never a
 * value. The client for calendars and Meet does not count.
 */
const { spawnSync } = require('child_process');
const env = require('../config/env');
const { ROOT, REQUIRED_OK } = require('./support/envTestKit.cjs');

const SETTINGS = { GOOGLE_SIGN_IN: 'direct', GOOGLE_SIGN_IN_CLIENT_ID: 'id-value', GOOGLE_SIGN_IN_CLIENT_SECRET: 'secret-value', GOOGLE_SIGN_IN_RETURN_URLS: 'https://site.example.invalid/auth/callback,http://localhost:3000/auth/callback' };
const problems = (more) => env.check({ ...REQUIRED_OK, GOOGLE_CLIENT_ID: 'calendar-id', GOOGLE_CLIENT_SECRET: 'calendar-secret', FRONTEND_GOOGLE_CLIENT_ID: 'old-id', ...more });

test('missing, empty, supabase, and direct with all it needs: koott-b starts', () => {
  for (const more of [{}, { GOOGLE_SIGN_IN: '' }, { GOOGLE_SIGN_IN: 'supabase' }, SETTINGS]) expect(problems(more)).toEqual([]);
  expect(env.read('GOOGLE_SIGN_IN', {})).toBe('supabase');
});

test.each(['google', 'on', 'true', 'directly', 'supabase,direct'])('%s is not one of the words: named, without the value', (word) => {
  expect(problems({ GOOGLE_SIGN_IN: word })).toEqual([{ name: 'GOOGLE_SIGN_IN', problem: 'not one of supabase, direct' }]);
});

test.each(['GOOGLE_SIGN_IN_CLIENT_ID', 'GOOGLE_SIGN_IN_CLIENT_SECRET', 'GOOGLE_SIGN_IN_RETURN_URLS'])('direct without %s: named', (name) => {
  for (const value of [undefined, '', ' ']) {
    const found = problems({ ...SETTINGS, [name]: value });
    expect(found.map((p) => p.name)).toEqual([name]);
    expect(env.describe(found)).not.toMatch(/-value|calendar|old-id/);
  }
});

test.each(['*', 'https://*.example.invalid/auth/callback', 'https://site.example.invalid/*', 'https://site.example.invalid', 'http://site.example.invalid/auth/callback', 'https://Site.example.invalid/auth/callback', 'https://site.example.invalid/auth/callback?a=1', 'https://site.example.invalid/auth/callback#', 'https://a:b@site.example.invalid/auth/callback', 'site.example.invalid/auth/callback', ','])('no list entry stands for more than one page (%s)', (entry) => {
  const found = problems({ ...SETTINGS, GOOGLE_SIGN_IN_RETURN_URLS: `${SETTINGS.GOOGLE_SIGN_IN_RETURN_URLS},${entry}` });
  if (entry === ',') expect(found).toEqual([]); // only empty places
  else expect(found.map((p) => p.name)).toEqual(['GOOGLE_SIGN_IN_RETURN_URLS']);
  expect(env.describe(found)).not.toContain('example.invalid');
});

test.each([[{ GOOGLE_SIGN_IN: 'maybe-value' }, 'GOOGLE_SIGN_IN'], [{ GOOGLE_SIGN_IN: 'direct', GOOGLE_SIGN_IN_CLIENT_ID: 'id-value' }, 'GOOGLE_SIGN_IN_CLIENT_SECRET']])('node server.js stops and says so (%j)', (more, name) => {
  const { status, stdout, stderr } = spawnSync(process.execPath, ['-r', './__tests__/support/noDotenv.cjs', 'server.js'], { cwd: ROOT, encoding: 'utf8', timeout: 25000, env: { PATH: process.env.PATH, ...REQUIRED_OK, ...more } });
  expect(status).toBe(1);
  expect(stdout + stderr).toContain(`${name} (`);
  expect(stdout + stderr).not.toContain('-value"');
  expect(stdout + stderr).not.toMatch(/maybe-value|id-value/);
}, 30000);
