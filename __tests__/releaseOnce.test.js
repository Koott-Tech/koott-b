/** @jest-environment node */
/**
 * Story 10.2: what a person starts before the first release, against the made-up AWS of support/awsWorld.cjs.
 * No call leaves this process, and no image is built: the program is given both.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { run } = require('../deploy/release/once');
const images = require('../deploy/release/targets/images');
const { createAws } = require('./support/awsWorld.cjs');

const COMMIT = 'c'.repeat(40);
const SECRETS = { bootstrap: ['ADMIN_DATABASE_URL', 'DB_OWNER_PASSWORD', 'DB_AUTHENTICATOR_PASSWORD'], api: ['DATABASE_URL', 'JWT_SECRET', 'LISTING_WEBHOOK_SECRET'], fill: ['DEMO_USERS_PASSWORD'] };

function setUp(target = 'staging') {
  const w = createAws(target);
  w.role = 'a-person';
  w.outputs = [{ OutputKey: 'OnceRole', OutputValue: 'arn:aws:iam::x:role/once' }];
  for (const [place, all] of Object.entries(SECRETS)) all.forEach((name) => w.param(place, name, 'made-up-value', 'SecureString'));
  w.param('api', 'KOOTT_ENV', target); w.param('fill', 'LISTING_WEBHOOK_URL', 'https://api.staging.example/x');
  ['api', 'jobs', 'site'].forEach((app) => w.param('running', app, 'none'));
  w.services[`koott-${target}-rest`] = { serviceName: `koott-${target}-rest`, status: 'ACTIVE', desiredCount: 1, runningCount: 1 };
  for (const kind of ['first', 'fill']) w.images.set(`koott-b:${kind}-${COMMIT}`, `sha256:${kind}`);
  w.define(w.n.task, 'task', 'x@sha256:none', { environment: [{ name: 'KOOTT_ENV', value: target }, { name: 'TRUST_PROXY_HOPS', value: '2' }] });
  // Every service at 0, as before a first release; the scheduler of this made-up AWS must leave rest alone.
  for (const app of ['api', 'jobs', 'site']) delete w.services[w.n.services[app]];
  const rest = w.services[`koott-${target}-rest`];
  w.scheduler = () => {};
  w.lines = [];
  const once = (...argv) => run({ argv: [...argv, '--target', target, '--commit', COMMIT], call: w.callAs('a-person'), say: (l) => w.lines.push(l), sleep: w.sleep, now: () => w.time });
  const definition = () => [...w.definitions.values()].find((d) => d.family === w.n.once);
  return { w, once, definition, rest };
}
const started = (w) => w.calls.filter((c) => /run-task|register-task/.test(c));

it.each([
  ['bootstrap', 'first', ['node', 'scripts/bootstrap-database.js'], ['ADMIN_DATABASE_URL', 'DB_AUTHENTICATOR_PASSWORD', 'DB_OWNER_PASSWORD'], ['KOOTT_ENV', 'TRUST_PROXY_HOPS']],
  ['migrate', 'first', ['node', 'scripts/migrate.js'], ['DATABASE_URL', 'JWT_SECRET', 'KOOTT_ENV', 'LISTING_WEBHOOK_SECRET'], ['TRUST_PROXY_HOPS']],
  ['fill', 'fill', ['node', 'scripts/beta/fill.js'], ['DATABASE_URL', 'DEMO_USERS_PASSWORD', 'JWT_SECRET', 'KOOTT_ENV', 'LISTING_WEBHOOK_SECRET', 'LISTING_WEBHOOK_URL'], ['TRUST_PROXY_HOPS']],
])('%s runs its own command, with its own secrets by name and in a family of its own', async (what, image, command, secrets, environment) => {
  const { w, once, definition } = setUp();
  w.oneOff = () => ({ code: 0, out: 'line one\nline two' });
  expect(await once(what)).toBe(0);
  const d = definition();
  const [c] = d.containerDefinitions;
  expect([d.family, d.executionRoleArn, c.command, c.image.split('@')[1]]).toEqual(['koott-staging-once', 'arn:aws:iam::x:role/once', command, `sha256:${image}`]);
  expect([c.secrets.map((s) => s.name).sort(), c.environment.map((e) => e.name).sort()]).toEqual([secrets, environment]);
  expect(w.taskNetwork).toEqual({ subnets: ['subnet-1a'], securityGroups: ['sg-2b'], assignPublicIp: 'ENABLED' });
  expect(w.lines).toEqual(expect.arrayContaining(['  line one', '  line two', `${what} ended with exit code 0.`]));
  expect(w.log.at(-1)).toBe('definition gone koott-staging-once:1');
  expect(JSON.stringify([d, w.lines])).not.toContain('made-up-value');
  expect(JSON.stringify(w.lines)).not.toMatch(/\d{12}/); // no account number on the screen
});

it('a release sees its own family unchanged', async () => {
  const { w, once } = setUp();
  const before = [...w.definitions.values()].filter((d) => d.family === w.n.task).length;
  await once('migrate');
  expect([...w.definitions.values()].filter((d) => d.family === w.n.task)).toHaveLength(before);
});

it('the exit code of the task is the one of the command, and the fill\'s 2 is explained', async () => {
  const { w, once } = setUp();
  w.oneOff = () => ({ code: 1, out: 'Refusing' });
  expect(await once('bootstrap')).toBe(1);
  w.oneOff = () => ({ code: 2, out: 'Filled.' });
  expect(await once('fill')).toBe(2);
  expect(w.lines.at(-1)).toContain('expected before the first release');
});

it.each([
  ['a password of the new logins is not stored', 'bootstrap', ({ w }) => w.params.delete('/koott/staging/bootstrap/DB_OWNER_PASSWORD'), /DB_OWNER_PASSWORD.*settings\.js/],
  ['the image is not stored', 'migrate', ({ w }) => w.images.delete(`koott-b:first-${COMMIT}`), /is not stored\. First: once\.js images/],
  ['there was a release', 'migrate', ({ w }) => w.param('running', 'api', 'koott-staging-api:7'), /There was a release already/],
  ['there was a release, so the database is there', 'bootstrap', ({ w }) => w.param('running', 'api', 'koott-staging-api:7'), /There was a release already/],
  ['the database API is off', 'fill', ({ rest }) => { rest.runningCount = 0; }, /DatabaseReady=yes, or wake/],
  ['another one runs', 'fill', ({ w }) => { w.begin(null, w.define(w.n.once, 'task', 'x@y')); }, /koott-staging-once still runs/],
  ['a one-off task of a release runs', 'migrate', ({ w }) => { w.begin(null, [...w.definitions.values()].find((d) => d.family === w.n.task).taskDefinitionArn); }, /koott-staging-task still runs/],
  ['a release has not ended', 'fill', ({ w }) => { w.files.set(`${w.n.records}/turns/000001.json`, JSON.stringify({ release: 'r1', seen: w.time, over: false })); }, /r1 has not ended/],
  ['the set-up is older', 'migrate', ({ w }) => { w.outputs = []; }, /has no OnceRole/],
])('nothing is started when %s', async (_, what, change, why) => {
  const s = setUp();
  change(s);
  expect(await s.once(what)).toBe(1);
  expect(s.w.lines).toEqual([expect.stringMatching(why)]);
  expect(started(s.w)).toEqual([]);
});

it('production: never filled, and made and migrated only with the word of the user', async () => {
  const { w, once, definition } = setUp('production');
  for (const argv of [['fill', '--allow-production'], ['fill'], ['bootstrap'], ['migrate']]) expect(await once(...argv)).toBe(1);
  expect(w.calls).toEqual([]);
  expect(await once('migrate', '--allow-production')).toBe(0);
  expect(definition().containerDefinitions[0].command).toEqual(['node', 'scripts/migrate.js', '--allow-production']);
});

it.each([[['dance']], [['migrate', '--commit']], [['migrate', '--force']], [[]]])('an unknown word starts nothing: %j', async (argv) => {
  const said = [];
  expect(await run({ argv, say: (l) => said.push(l), call: () => { throw new Error('called'); } })).toBe(1);
  expect(said).toEqual([expect.stringMatching(/^Refused/)]);
});

it('a task that takes too long is left running, and said so', async () => {
  const { w, once } = setUp();
  w.oneOff = () => ({ never: true, code: 0, out: '' });
  expect(await once('bootstrap')).toBe(1);
  expect(w.lines.at(-1)).toContain('NOT stopped');
  expect(w.calls).not.toContain('ecs stop-task');
});

describe('the two images', () => {
  const build = (made) => ({
    buildApi: ({ ref }) => made.push(`api ${ref.split('-').slice(0, 2).join('-')}`), buildFill: ({ from, ref }) => made.push(`${ref.slice(8, 12)} on ${from.slice(8, 13)}`),
    inspect: () => ({ Config: { Labels: { 'org.opencontainers.image.revision': COMMIT } }, Os: 'linux', Architecture: 'arm64' }), mustBe: images.mustBe, push: async (_, ref) => { made.push(`push ${ref.slice(8, 13)}`); },
  });
  const store = async (w, target, made) => run({ argv: ['images', '--target', target, '--commit', COMMIT], call: w.callAs('a-person'), say: () => {}, build: build(made) });
  it('are made in order, and neither has the name of the plain commit, which would stop its release', async () => {
    const { w } = setUp(); w.images.clear();
    const made = [];
    expect(await store(w, 'staging', made)).toBe(0);
    expect(made).toEqual(['api koott-b:first', 'push first', 'api koott-b:first', 'fill on first', 'push fill-']);
  });
  it('production gets no image that fills', async () => {
    const { w } = setUp('production'); w.images.clear();
    const made = [];
    expect(await store(w, 'production', made)).toBe(0);
    expect(made.join()).not.toContain('fill');
  });
  it('one that is stored is left alone', async () => { const { w } = setUp(); const made = []; expect([await store(w, 'staging', made), made]).toEqual([0, []]); });
  it('a commit that does not say what fills the beta gives no fill image', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'koott-fill-'));
    try {
      const git = (...a) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...a], { encoding: 'utf8' }).trim();
      fs.mkdirSync(path.join(dir, 'scripts/image-check'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'scripts/image-check/commands.js'), 'module.exports = {};');
      git('init', '-q'); git('add', '-A'); git('commit', '-q', '-m', 'x');
      expect(() => images.buildFill({ repo: dir, commit: git('rev-parse', 'HEAD'), from: 'x', ref: 'y' })).toThrow('does not say what fills the beta');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});
