/**
 * Tests that were green here and red on GitHub (26 December 2026): GitHub sets ALLOWED_ORIGINS, a laptop
 * did not. `npm run test:as-github` runs them here with GitHub's settings, read from its workflow file;
 * and the shared test app has the Origin check on everywhere, as koott-b in production.
 */
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());

const fs = require('fs');
const path = require('path');
const { asGithub, readWorkflow, main, WORKFLOW, TIMED_STEP } = require('../scripts/test-as-github');

const TEXT = fs.readFileSync(path.join(__dirname, '..', WORKFLOW), 'utf8');

describe('what GitHub uses, from the workflow file', () => {
  it('every setting of its block, and the command', () => {
    const { env, command, node } = readWorkflow();
    const block = /^env:\n((?: .*\n)+)/m.exec(TEXT)[1].split('\n').filter((l) => l.trim() && !l.trim().startsWith('#'));
    expect(Object.keys(env)).toEqual(block.map((l) => l.trim().split(':')[0]));
    expect(env).toMatchObject({ NODE_ENV: 'test', CI: 'true', ALLOWED_ORIGINS: 'http://localhost:3000', LIVE_JOBS: 'off' });
    expect([command, node]).toEqual([['npm', 'run', 'test:untimed', '--', '--ci'], '26']);
  });

  it('a new setting, also one of the step alone, is taken over by itself', () => {
    const changed = TEXT.replace(/^env:\n/m, "env:\n  NEW_ONE: 'yes'  # why\n")
      .replace('        run: npm run test:untimed -- --ci', "        env:\n          OF_THE_STEP: http://localhost:1/x\n        run: npm run test:untimed -- --ci");
    expect(asGithub(changed).env).toMatchObject({ NEW_ONE: 'yes', OF_THE_STEP: 'http://localhost:1/x', NODE_ENV: 'test' });
  });

  it.each([
    ['a value GitHub works out', (t) => t.replace(/^env:\n/m, 'env:\n  REF: ${{ github.ref }}\n')],
    ['a value over several lines', (t) => t.replace(/^env:\n/m, 'env:\n  LONG: |\n    a\n')],
    ['settings of the job', (t) => t.replace(/^( {4})runs-on:/m, '$1env:\n      A: b\n$1runs-on:')],
    ['another command', (t) => t.replace('run: npm run test:untimed -- --ci', 'run: npx jest')],
    ['no such step', (t) => t.replace('Backend tests with coverage', 'Tests')],
  ])('%s is an error, not a guess', (_, change) => {
    expect(change(TEXT)).not.toBe(TEXT);
    expect(() => asGithub(change(TEXT))).toThrow(WORKFLOW);
  });
});

it('a test that measures time is never green here without having run', () => {
  expect(readWorkflow(TIMED_STEP).command).toEqual(['npm', 'run', 'test:timing', '--', '--ci']);
  const said = jest.spyOn(console, 'error').mockImplementation(() => {});
  expect(main(['__tests__/redactLongText.test.js'])).toBe(1);
  expect(said.mock.calls.join()).toContain('npm run test:timing');
  said.mockRestore();
});

describe('the shared test app checks where a request comes from', () => {
  const journey = require('./support/journeyApp.cjs');
  let app;
  beforeAll(() => {
    journey.setTestEnv();
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    const router = require('express').Router();
    router.use(require('../middleware/csrf'));
    router.post('/', (_req, res) => res.json({ ok: true }));
    app = journey.buildApp({ '/x': router });
  });
  afterAll(() => jest.restoreAllMocks());
  const post = (headers) => require('supertest')(app).post('/x').set(headers).send({}).then((r) => r.status);

  it.each([
    ['a signed-in person on the site', { Authorization: 'Bearer x' }, 200],
    ['a page of somebody else', { Authorization: 'Bearer x', Origin: 'https://evil.example' }, 403],
    ['a page of somebody else that only says so in the Referer', { Authorization: 'Bearer x', Referer: 'https://evil.example/a' }, 403],
    ['nobody signed in, no page named', {}, 403],
  ])('%s', async (_, headers, status) => { expect(await post(headers)).toBe(status); });
});
