/** @jest-environment node */
/**
 * Story 9.2: releasing to AWS, against a made-up AWS (support/awsWorld.cjs). Nothing here can reach the
 * real one: the calls are answered in this process, and the only test that starts the `aws` command
 * puts a stand-in first in PATH and takes every key, profile and file of the real one away.
 */
const fs = require('fs');
const https = require('https');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { close, run, back, finish, plan, page, main, ending } = require('../deploy/release/release');
const { records, masked } = require('../deploy/release/record');
const { METHODS, openTarget } = require('../deploy/release/targets');
const awsTarget = require('../deploy/release/targets/aws');
const images = require('../deploy/release/targets/images');
const { createAws, ACCOUNT } = require('./support/awsWorld.cjs');

const B = 'b'.repeat(40); const A = 'a'.repeat(40);
const OLD_ENV = process.env;
let dir;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'koott-aws-'));
  process.env = { ...OLD_ENV, GITHUB_ACTIONS: 'true', AWS_CONFIG_FILE: '/dev/null', AWS_SHARED_CREDENTIALS_FILE: '/dev/null', AWS_EC2_METADATA_DISABLED: 'true' };
  ['AWS_PROFILE', 'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN'].forEach((k) => delete process.env[k]);
});
afterEach(() => { process.env = OLD_ENV; fs.rmSync(dir, { recursive: true, force: true }); });

/** One small repository that stands for both, with a settings list for the site that asks for nothing. */
function repository() {
  const git = (...args) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  fs.mkdirSync(path.join(dir, 'deploy/release/notes'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'supabase/migrations'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'deploy/release/settings.mjs'), 'export const SETTINGS = []; export const problems = () => [];');
  git('init', '-q', '-b', 'work');
  const commit = (name) => {
    fs.writeFileSync(path.join(dir, `supabase/migrations/${name}.sql`), `create table t_${name} (id int);`);
    fs.writeFileSync(path.join(dir, `deploy/release/notes/${name}.json`), JSON.stringify({ story: name, why: 'Because.', swap: 'may run side by side', backIsSafe: true, migrations: [name] }));
    git('add', '-A'); git('commit', '-q', '-m', name);
    return git('rev-parse', 'HEAD');
  };
  const first = commit('0001_a'); const second = commit('0002_b');
  /** Another list of settings for the site, in a commit of its own, on the release branch. */
  const site = (text) => {
    fs.writeFileSync(path.join(dir, 'deploy/release/settings.mjs'), text);
    git('add', '-A'); git('commit', '-q', '-m', 'site'); git('update-ref', 'refs/remotes/origin/staging', 'HEAD');
    return git('rev-parse', 'HEAD');
  };
  git('update-ref', 'refs/remotes/origin/staging', second);
  return { first, second, site, git };
}

const KEY = 'k'.repeat(40);
const SETTINGS = {
  NODE_ENV: 'production', KOOTT_ENV: 'staging', TRUST_PROXY_HOPS: '2', ERROR_TRACKING: 'on', LIVE_JOBS: 'on', EMAILS_OFF: 'on', STORAGE_MODE: 'supabase', DATABASE_API_URL: 'https://rest.staging.example', STORAGE_URL: 'https://files.staging.example', AUTH_URL: 'https://auth.staging.example',
  FRONTEND_URL: 'https://staging.example', ALLOWED_ORIGINS: 'https://staging.example', FRONTEND_REVALIDATE_URL: 'https://staging.example/api/revalidate', SESSION_COOKIE_DOMAIN: 'staging.example', SESSION_COOKIE_NAME: 'koott_staging', GOOGLE_SIGN_IN: 'supabase',
  GOOGLE_REDIRECT_URI: 'https://api.staging.example/a', GOOGLE_OAUTH_REDIRECT_URI: 'https://api.staging.example/b', GOOGLE_CLIENT_ID: 'id', RAZORPAY_USE_PRODUCTION: 'off', RAZORPAY_TEST_KEY_ID: 'id', EMAIL_USER: 'someone@example.com', PRODUCTION_SUPABASE_REFS: 'db.production.example',
};
const SECRETS = { DATABASE_API_KEY: KEY, DATABASE_URL: 'postgres://koott:pw@db.staging.example:5432/koott', STORAGE_KEY: KEY, AUTH_KEY: KEY, JWT_SECRET: KEY, CONTACT_RELAY_SECRET: KEY, KNOWN_PASSWORD_RULES: '["example"]', FRONTEND_REVALIDATE_SECRET: KEY, GOOGLE_CLIENT_SECRET: KEY, RAZORPAY_TEST_KEY_SECRET: KEY, RAZORPAY_TEST_WEBHOOK_SECRET: KEY, EMAIL_PASSWORD: KEY };

function setUp(options) {
  const w = createAws('staging', options);
  const repo = repository();
  Object.entries(SETTINGS).forEach(([k, v]) => w.param('api', k, v));
  Object.entries(SECRETS).forEach(([k, v]) => w.param('api', k, v, 'SecureString'));
  w.oneOff = (args) => (args.includes('--status') ? { code: 0, out: 'applied  0001_a.sql  (applied x)\n1 recorded, 1 pending.' } : { code: 0, out: 'ok' });
  const images = { api: { ref: 'koott-b:new', id: 'sha256:api-new', commit: repo.second }, site: { ref: 'koott-f:new', id: 'sha256:site-new', commit: repo.second } };
  const before = { api: { ref: 'koott-b:old', id: w.old.api, commit: repo.first }, site: { ref: 'koott-f:old', id: w.old.site, commit: repo.first } };
  for (const i of [...Object.values(images), ...Object.values(before)]) { w.images.set(i.ref, i.id); w.commits[i.id] = i.commit; }
  const ended = { id: '20261201-000000-old', kind: 'release', state: 'good', images: before, runningNow: before, back: { safe: true }, steps: [{ step: 'The database changes', seconds: 3 }] };
  w.files.set(`${w.n.records}/releases/20261201-000000-old.json`, JSON.stringify(ended));
  w.lines = [];
  const ctx = (approvedBy, { spoil } = {}) => {
    const real = w.callAs(approvedBy ? w.n.deployRole : w.n.prepareRole);
    const target = w.target(approvedBy, spoil && { call: async (...args) => { spoil(...args); return real(...args); } }); return { target, records: records(target.store, { now: () => w.time, every: () => () => {} }), say: (l) => w.lines.push(l), now: () => w.time, sleep: w.sleep, apiRepo: dir, siteRepo: dir }; };
  const planned = async (site = repo.second) => ({ ...(await plan({ ...ctx(''), api: repo.second, site })), images: { ...images, site: { ...images.site, commit: site } } });
  return { w, repo, ctx, planned, images, before };
}

it('has every method a target needs', () => {
  const t = createAws().target();
  expect(METHODS.filter((m) => typeof t[m] !== 'function')).toEqual([]);
});

describe('before anybody approved', () => {
  it('the plan reads what it needs, starts nothing and says no secret', async () => {
    const { w, planned } = setUp();
    const p = await planned();
    expect(p.problems).toEqual([]);
    expect(p.migrations).toEqual(['0002_b']); // from the records, without asking the database
    expect(p.notices.join()).toContain('Before the approval nobody can read the secrets');
    expect(w.log).toEqual([]);
    expect(w.calls.filter((c) => !/ (describe|list|get|head)-/.test(c))).toEqual([]);
    expect(JSON.stringify(p)).not.toMatch(/kkkk|sealed|postgres:/);
  });

  it('a missing setting is named, a changed one too, with both words where people notice it', async () => {
    const { w, planned } = setUp();
    w.params.delete('/koott/staging/api/JWT_SECRET');
    w.param('api', 'GOOGLE_SIGN_IN', 'direct', 'String', w.time - 1000);
    const p = await planned();
    expect(p.problems.join('\n')).toContain('Setting JWT_SECRET of koott-b: is missing.');
    expect(p.differ).toContainEqual({ app: 'api', name: 'GOOGLE_SIGN_IN', change: 'changed', from: 'supabase', to: 'direct' });
  });

  it('the site\'s build settings are checked, and one that changed since the last release is on the page', async () => {
    const { w, planned, repo } = setUp();
    const site = repo.site(`export const SETTINGS = [{ name: 'NEXT_PUBLIC_GOOGLE_SIGN_IN', when: 'build', sameAs: 'GOOGLE_SIGN_IN' }, { name: 'NEXT_PUBLIC_API_URL', when: 'build' }];
      export const problems = (environment, when, values) => (when === 'build' && !values.NEXT_PUBLIC_API_URL ? [{ name: 'NEXT_PUBLIC_API_URL', problem: 'is missing' }] : []);`);
    Object.assign(process.env, { NEXT_PUBLIC_GOOGLE_SIGN_IN: 'direct', OTHER: 'x' });
    expect((await planned(site)).problems).toEqual(["Setting NEXT_PUBLIC_API_URL of the site's build: is missing.", "Setting NEXT_PUBLIC_GOOGLE_SIGN_IN of the site's build: is not the same as koott-b's GOOGLE_SIGN_IN."]);
    Object.assign(process.env, { NEXT_PUBLIC_GOOGLE_SIGN_IN: 'supabase', NEXT_PUBLIC_API_URL: 'https://new.example' });
    const file = `${w.n.records}/releases/20261201-000000-old.json`;
    w.files.set(file, JSON.stringify({ ...JSON.parse(w.files.get(file)), siteBuild: { NEXT_PUBLIC_GOOGLE_SIGN_IN: 'supabase', NEXT_PUBLIC_API_URL: 'https://old.example' } }));
    const p = await planned(site);
    expect([p.problems, p.siteBuild]).toEqual([[], { NEXT_PUBLIC_GOOGLE_SIGN_IN: 'supabase', NEXT_PUBLIC_API_URL: 'https://new.example' }]);
    expect(p.differ).toContainEqual({ app: 'site', name: 'NEXT_PUBLIC_API_URL', change: 'changed' });
  });

  it('a secret that lies there as plain text is refused, of the site too', async () => {
    const { w, planned, repo, ctx } = setUp();
    const site = repo.site("export const SETTINGS = [{ name: 'REVALIDATE_SECRET', when: 'run', secret: true }, { name: 'LOG_LEVEL', when: 'run' }]; export const problems = () => [];");
    const good = await planned(site);
    expect(good.problems).toEqual([]);
    w.params.delete('/koott/staging/api/JWT_SECRET');
    w.param('api', 'JWT_SECRET', KEY);
    w.param('site', 'REVALIDATE_SECRET', KEY);
    w.param('site', 'LOG_LEVEL', 'info');
    const { problems } = await planned(site);
    expect(problems).toEqual(['JWT_SECRET of koott-b', 'REVALIDATE_SECRET of the site'].map((x) => `Setting ${x} is a secret and stored as plain text. Make a new value and store that as SecureString.`));
    await expect(run(ctx('asha'), good, 'asha')).rejects.toThrow(/JWT_SECRET of koott-b is a secret and stored as plain text/);
  });

  it('everything stored for one-off tasks is a secret, whatever its name', async () => {
    const { w, planned } = setUp();
    w.param('task', 'OLD_DATABASE_URL', 'postgres://old');
    w.param('task', 'COPY_LOGIN_URL', 'postgres://old', 'SecureString');
    expect((await planned()).problems).toEqual(['Setting OLD_DATABASE_URL of one-off tasks is a secret and stored as plain text. Make a new value and store that as SecureString.']);
  });

  it('a new build setting of the site that the workflow does not hand on stops the plan', async () => {
    const { planned, repo } = setUp();
    const site = repo.site("export const SETTINGS = [{ name: 'NEXT_PUBLIC_BRAND_NEW', when: 'build' }]; export const problems = () => [];");
    expect((await planned(site)).problems).toEqual([expect.stringMatching(/NEXT_PUBLIC_BRAND_NEW of the site's build: is not handed on by the workflow yet/)]);
  });

  it.each([
    ['no person is asked on GitHub', (w) => { w.github.guard = async () => ['GitHub asks nobody']; }, 'GitHub asks nobody'],
    ['no sign-in', (w) => { w.role = null; }, 'There is no sign-in to AWS.'],
    ['another sign-in', (w) => { w.role = 'Administrator'; }, 'somebody else than koott-staging-prepare'],
    ['no cluster', (w) => { w.noCluster = true; }, 'a release never makes it'],
    ['a service that lets two run', (w) => { w.services[w.n.services.api].deploymentConfiguration.maximumPercent = 200; }, 'two could run at once'],
    ['a service that goes back alone', (w) => { w.services[w.n.services.site].deploymentConfiguration.deploymentCircuitBreaker.rollback = true; }, 'goes back by itself, alone'],
    ['a network of one-off tasks that nobody could use', (w) => { w.param('release', 'task-network', 'subnet-1a'); }, '/koott/staging/release/task-network'],
    ['a front that is not CloudFront\'s own name', (w) => { w.param('release', 'site-front', 'www.staging.example'); }, '/koott/staging/release/site-front must be CloudFront\'s own name'],
    ['a value of the release that is not stored', (w) => { w.params.delete('/koott/staging/release/database-copy'); }, '/koott/staging/release/database-copy'],
  ])('stops at step 1: %s', async (_, change, words) => {
    const { w } = setUp();
    const target = w.target();
    change(w);
    expect((await target.ready()).join(' ')).toContain(words);
    expect(w.log).toEqual([]);
  });

  it('stops on a laptop before the first call to AWS', async () => {
    delete process.env.GITHUB_ACTIONS;
    const { w } = setUp();
    expect((await w.target('asha').ready()).join()).toContain('runs on GitHub only');
    expect(w.calls).toEqual([]);
  });

  it('cannot start, stop or run anything, whoever asks', async () => {
    const t = openTarget('staging', { call: async () => { throw new Error('called'); } });
    for (const f of [() => t.start('api', {}, 'x'), () => t.stop('api'), () => t.task({}, ['node', 'x'])]) await expect(f()).rejects.toThrow('Nobody has approved this');
  });
});

describe('an approved release', () => {
  it('goes through all steps, with never two of one kind and the old one STOPPED first', async () => {
    const { w, ctx, planned, images } = setUp();
    const r = await run(ctx('asha'), await planned(), 'asha');
    expect([r.state, r.reason]).toEqual(['good', undefined]);
    expect(w.broken).toEqual([]);
    expect(w.log.filter((l) => !l.includes('--status'))).toEqual(['task scripts/migrate.js', 'task scripts/release-task.js knows t_0002_b', 'jobs wants 0', 'api wants 0', 'api wants 0', 'api wants 1', 'site wants 0', 'site wants 0', 'site wants 1', 'task scripts/release-task.js refresh', 'jobs wants 0', 'jobs wants 1']);
    for (const app of ['api', 'jobs', 'site']) expect((await ctx('asha').target.running(app)).id).toBe(app === 'site' ? images.site.id : images.api.id);
    // The new version gets every setting that is stored, by name; no value stands in it.
    const made = w.definitions.get(w.services[w.n.services.api].taskDefinition).containerDefinitions[0];
    expect(made.secrets.map((s) => s.name)).toEqual(expect.arrayContaining([...Object.keys(SETTINGS), ...Object.keys(SECRETS)]));
    expect(JSON.stringify(made)).not.toContain(KEY);
    // What everybody may read names no account and no image store.
    expect([...w.files.values()].join()).not.toMatch(new RegExp(`${ACCOUNT}|amazonaws`));
  });

  it('says which version each service gets before it gets it, also when it goes back', async () => {
    const { w, ctx, planned } = setUp({ behave: { 'sha256:site-new': { unhealthy: true } } });
    expect((await run(ctx('asha'), await planned(), 'asha')).state).toBe('went back');
    expect(w.toldBefore).toBe(true);
    for (const app of ['api', 'jobs', 'site']) expect(w.params.get(`/koott/staging/running/${app}`).at(-1)).toMatchObject({ Type: 'String', Value: w.services[w.n.services[app]].taskDefinition });
    // The version's name holds the account's number: it is for AWS only.
    expect(JSON.stringify([w.lines, [...w.files.values()]])).not.toContain('task-definition');
  });

  it('runs the one-off tasks in their own network, which the set-up wrote down', async () => {
    const { w, ctx, images: i } = setUp();
    await ctx('asha').target.task(i.api, ['node', 'x']);
    expect(w.taskNetwork).toEqual({ subnets: ['subnet-1a'], securityGroups: ['sg-2b'], assignPublicIp: 'ENABLED' });
    w.param('release', 'task-network', 'subnet-1a');
    expect(await ctx('asha').target.task(i.api, ['node', 'x'])).toMatchObject({ code: null, why: expect.stringMatching(/has not written the network/) });
  });

  it('gives what is stored for one-off tasks to them alone', async () => {
    const { w, ctx, images: i } = setUp();
    w.param('task', 'OLD_DATABASE_URL', 'postgres://old', 'SecureString');
    const { target } = ctx('asha');
    await target.task(i.api, ['node', 'x']);
    await target.stop('api'); for (let n = 0; n < 60 && await target.running('api'); n += 1) await w.sleep(1000);
    await target.start('api', i.api, 'r');
    const secrets = (family) => [...w.definitions.values()].filter((d) => d.family === family).at(-1).containerDefinitions[0].secrets.map((x) => x.valueFrom);
    expect(secrets(w.n.task)).toContain('/koott/staging/task/OLD_DATABASE_URL');
    expect(secrets(w.n.services.api).join()).not.toContain('/task/');
    expect(secrets(w.n.services.api).length).toBeGreaterThan(5);
  });

  it('tells the API, the jobs and the one-off tasks where the site and the API are, once, and not the site', async () => {
    const { w, ctx, images: i, planned } = setUp();
    await run(ctx('asha'), await planned(), 'asha');
    const given = (name) => [...w.definitions.values()].filter((d) => d.family === name).at(-1).containerDefinitions[0].environment.filter((e) => /_FRONT$/.test(e.name));
    for (const family of [w.n.task, w.n.services.api, w.n.services.jobs]) expect(given(family)).toEqual([{ name: 'SITE_FRONT', value: 'site.cloudfront.net' }, { name: 'API_FRONT', value: 'api.cloudfront.net' }]);
    expect(given(w.n.services.site)).toEqual([]);
    // Another name later: the new one takes the place of the old one, also in a version made from the one that ran.
    w.param('release', 'site-front', 'moved.cloudfront.net'); w.param('release', 'api-front', 'moved2.cloudfront.net');
    await ctx('asha').target.task(i.api, ['node', 'x'], { from: [...w.definitions.keys()].filter((k) => k.includes(`${w.n.task}:`)).at(-1) });
    expect(given(w.n.task)).toEqual([{ name: 'SITE_FRONT', value: 'moved.cloudfront.net' }, { name: 'API_FRONT', value: 'moved2.cloudfront.net' }]);
  });

  it('does not wait for the look at the database copy, and a wait for another task is not its own time', async () => {
    const { w, ctx, images: i } = setUp();
    const { target } = ctx('asha');
    const other = (more) => w.begin(null, w.define(w.n.task, 'task', 'x@sha256:none'), { from: w.time - 60000, oneOff: { code: 0, out: '' }, ...more });
    other({ group: w.n.copyLook });
    expect(await target.task(i.api, ['node', 'x'])).toMatchObject({ code: 0 });
    other({ stopAt: w.time + 100000 });
    expect(await target.task(i.api, ['node', 'y'], { ms: 101000 })).toMatchObject({ code: 0 });
  });

  it('a record that cannot be written once it has begun is no refusal: a person is called', async () => {
    const { w, ctx, planned } = setUp();
    const file = path.join(dir, 'plan.json');
    fs.writeFileSync(file, JSON.stringify(await planned()));
    const go = async (lostAt) => {
      w.figures = [];
      const target = w.target('asha');
      const { put, create } = target.store;
      const lost = () => { if (w.log.includes(lostAt)) throw new Error('AWS refused s3api put-object (ExpiredToken)'); };
      Object.assign(target.store, { put: async (...a) => { if (lostAt === 'first') throw new Error('no'); lost(); return put(...a); }, create });
      const said = [];
      const code = await main(['run', '--target', 'staging', '--plan', file, '--approved-by', 'asha', '--api-repo', dir, '--site-repo', dir], { say: (l) => said.push(l), open: () => target, now: () => w.time, sleep: w.sleep });
      return [code, w.figures.length, said.join(' ')];
    };
    expect(await go('first')).toEqual([1, 0, expect.stringContaining('nothing was begun')]);
    expect(await go('api wants 0')).toEqual([3, 1, expect.stringMatching(/KOOTT MAY BE CLOSED.*ExpiredToken.*release\.js finish/)]);
    expect(await ctx('asha').records.unfinished()).not.toBeNull();
  });

  it('raises no alarm for a good release', async () => {
    const { w, ctx, planned } = setUp();
    expect(await close(ctx('asha'), await run(ctx('asha'), await planned(), 'asha'))).toBe(0);
    expect(w.figures).toBe(undefined);
  });

  it('raises the alarm when a release went back', async () => {
    const { w, ctx, planned } = setUp({ behave: { 'sha256:site-new': { unhealthy: true } } });
    const r = await run(ctx('asha'), await planned(), 'asha');
    expect(await close(ctx('asha'), r)).toBe(2);
    expect(w.figures).toEqual([{ Namespace: 'Koott/staging', MetricData: [{ MetricName: 'ReleaseWentBack', Value: 1, Unit: 'Count' }] }]);
    w.noAlarm = true;
    expect(await close(ctx('asha'), r)).toBe(2); // how it ended stays the same
    expect(w.lines.at(-1)).toMatch(/alarm for this could not be raised/);
  });

  describe('a change of the set-up', () => {
    const newSetUp = (w, memory = '4096') => { w.definitions.get(w.define(w.n.services.api, 'api', 'x', {})).memory = memory; };
    const runs = (w) => { const d = w.definitions.get(w.services[w.n.services.api].taskDefinition); return [d.memory, d.containerDefinitions[0].image.split('@')[1]]; };

    it('is on the page with both numbers, and goes along with the release', async () => {
      const { w, ctx, planned } = setUp();
      newSetUp(w);
      const p = await planned();
      expect(page(p)).toMatch(/## The set-up on AWS changes too\n\n- the API: from version 1 to version 2\n\n/);
      expect(page(p)).toContain('The set-up on AWS: the API version 2, the jobs process version 1, the site version 1, one-off tasks version 1');
      expect(runs(w)).toEqual(['1024', w.old.api]); // nothing changes by itself
      expect((await run(ctx('asha'), p, 'asha')).state).toBe('good');
      expect(runs(w)).toEqual(['4096', p.images.api.id]);
      // Nothing new the next time, although the release made versions of its own.
      expect(page({ ...p, setUp: await ctx('').target.setUp() })).not.toContain('changes too');
      expect([...w.files.values()].join()).not.toMatch(new RegExp(ACCOUNT));
    });
    it.each(['api', 'jobs', 'site', 'task'])('stops the release when it came after the page (%s)', async (app) => {
      const { w, ctx, planned } = setUp();
      const p = await planned();
      w.define(app === 'task' ? w.n.task : w.n.services[app], app, 'x', {});
      await expect(run(ctx('asha'), p, 'asha')).rejects.toThrow(/The set-up of .* on AWS changed after the page was made/);
      expect(w.log).toEqual([]);
    });
    it('that comes while the release runs waits for the next one', async () => {
      const { w, ctx, planned } = setUp();
      const p = await planned();
      const c = ctx('asha');
      const { stop } = c.target;
      c.target.stop = async (app) => { if (app === 'jobs') newSetUp(w); return stop(app); };
      expect((await run(c, p, 'asha')).state).toBe('good');
      expect(runs(w)[0]).toBe('1024');
      expect((await ctx('').target.setUp()).api).toEqual({ next: 'koott-staging-api:2', now: 'koott-staging-api:1' });
    });
    it('that breaks the API is not used for the way back, and is still what the next release takes', async () => {
      const { w, ctx, planned } = setUp({ behave: { 'sha256:api-new': { unhealthy: true } } });
      newSetUp(w, '64');
      expect((await run(ctx('asha'), await planned(), 'asha')).state).toBe('went back');
      expect(runs(w)).toEqual(['1024', w.old.api]);
      expect((await ctx('').target.setUp()).api).toEqual({ next: 'koott-staging-api:2', now: 'koott-staging-api:1' });
    });
    it('does not go along when somebody goes back by choice: the old pair runs as it ran', async () => {
      const { w, ctx, planned } = setUp();
      await run(ctx('asha'), await planned(), 'asha');
      w.oneOff = () => ({ code: 0, out: 'applied  0001_a.sql  (x)\napplied  0002_b.sql  (x)\n2 recorded, 0 pending.' });
      const first = w.lines.join().match(/Release (\S+),/)[1];
      newSetUp(w);
      const next = await planned();
      next.images = { ...next.images, api: { ...next.images.api, ref: 'koott-b:newer', id: 'sha256:api-newer' } };
      w.images.set('koott-b:newer', 'sha256:api-newer'); w.commits['sha256:api-newer'] = next.images.api.commit;
      w.time += 60000;
      expect((await run(ctx('asha'), next, 'asha')).state).toBe('good');
      expect(runs(w)).toEqual(['4096', 'sha256:api-newer']);
      w.time += 60000;
      expect((await back(ctx('asha'), { to: first, approvedBy: 'asha' })).state).toBe('good');
      expect(runs(w)).toEqual(['1024', 'sha256:api-new']);
    });
  });

  it.each([
    ['never healthy', { unhealthy: true }, 'did not become healthy'],
    ['keeps the code of a Google sign-in in its log', { keepsCode: true }, 'keeps the one-time code'],
  ])('puts the old three back when the new site is %s', async (_, behaves, reason) => {
    const { w, ctx, planned, before } = setUp({ behave: { 'sha256:site-new': behaves } });
    const r = await run(ctx('asha'), await planned(), 'asha');
    expect(r.state).toBe('went back');
    expect(r.reason).toContain(reason);
    expect(w.broken).toEqual([]);
    for (const app of ['api', 'jobs', 'site']) expect((await ctx('asha').target.running(app)).id).toBe(app === 'site' ? before.site.id : before.api.id);
  });

  it('starts no second one beside a process that does not end: the release stops', async () => {
    const { w, ctx, planned } = setUp({ stopMs: 3600000 });
    const r = await run(ctx('asha'), await planned(), 'asha');
    expect(r.reason).toContain('the jobs process did not end within 240 s');
    expect(w.broken).toEqual([]);
    expect(w.present('api')).toHaveLength(1);
  });

  it('also when AWS leaves a stopping task out of its list', async () => {
    const { w, ctx, planned } = setUp();
    w.tasks.forEach((t) => { t.hidden = true; });
    const r = await run(ctx('asha'), await planned(), 'asha');
    expect([r.state, w.broken]).toEqual(['good', []]);
  });

  it.each([
    ['nobody approved on GitHub', (w) => { w.approvedBy = null; }, 'GitHub does not say that asha approved'],
    ['somebody else approved', (w) => { w.approvedBy = 'other'; }, 'GitHub does not say that asha approved'],
    ['a secret is too short', (w) => { w.param('api', 'JWT_SECRET', 'x', 'SecureString'); }, 'JWT_SECRET of koott-b: needs 32'],
    ['settings changed after the page', (w) => { w.param('api', 'LIVE_JOBS', 'off', 'String', w.time); w.param('api', 'RAZORPAY_TEST_KEY_SECRET', 'z'.repeat(40), 'SecureString', w.time); }, /LIVE_JOBS of koott-b was changed.*\n.*RAZORPAY_TEST_KEY_SECRET of koott-b was changed/],
    ['a setting was removed and stored anew', (w) => { w.params.delete('/koott/staging/api/JWT_SECRET'); w.param('api', 'JWT_SECRET', 'z'.repeat(40), 'SecureString', w.time); }, 'JWT_SECRET of koott-b was changed'],
    ['the database lacks more than the page said', (w) => { w.oneOff = () => ({ code: 0, out: '0 recorded, 2 pending.' }); }, 'not on the page: 0001_a'],
  ])('changes nothing when %s', async (_, change, words) => {
    const { w, ctx, planned } = setUp();
    const p = await planned();
    change(w);
    await expect(run(ctx('asha'), p, 'asha')).rejects.toThrow(words);
    expect(w.log.filter((l) => !l.includes('--status'))).toEqual([]);
  });

  it('a failing database change leaves the old version running', async () => {
    const { w, ctx, planned } = setUp();
    const status = w.oneOff;
    w.oneOff = (args) => (args.length === 2 && args[1] === 'scripts/migrate.js' ? { code: 1, out: 'FAILED 0002_b.sql: employee number No-4711' } : status(args));
    const r = await run(ctx('asha'), await planned(), 'asha');
    expect([r.state, r.reason]).toEqual(['not changed', expect.stringMatching(/0002_b failed. The full text is in CloudWatch, the log of koott-staging-task, task \d+$/)]);
    expect(JSON.stringify([w.lines, r])).not.toContain('No-4711'); // the digits alone also stand in a commit's name now and then
    expect(w.log.filter((l) => l.includes('wants'))).toEqual([]);
  });

  it('a one-off task over its time is stopped, and seen to be gone', async () => {
    const { w, ctx, images } = setUp();
    w.oneOff = () => ({ code: 0, out: '', never: true });
    expect(await ctx('asha').target.task(images.api, ['node', 'x'], { ms: 30000 })).toEqual({ code: null, out: '', why: 'it took longer than 30 s' });
    expect(w.tasks.at(-1).stopAt).not.toBeNull();
  });

  it('goes back to an earlier release', async () => {
    const { w, ctx, planned, before } = setUp();
    await run(ctx('asha'), await planned(), 'asha');
    w.time += 60000;
    expect((await back(ctx('asha'), { to: '20261201-000000-old', approvedBy: 'asha' })).state).toBe('good');
    expect((await ctx('asha').target.running('api')).id).toBe(before.api.id);
    expect(w.broken).toEqual([]);
  });

  it.each([
    ['jobs wants 0', false, 'good'], ['api wants 0', false, 'good'], ['api wants 1', false, 'good'], ['site wants 1', false, 'good'], ['jobs wants 1', false, 'good'],
    ['api wants 1', true, 'went back'], ['site wants 0', true, 'went back'],
  ])('a program that dies after "%s" is ended by the next one (undo: %s)', async (moment, undo, state) => {
    const { w, ctx, planned, images, before } = setUp();
    const p = await planned();
    w.dieAfter = moment;
    await run(ctx('asha'), p, 'asha').catch(() => {});
    expect(w.dead).toBe(true);
    Object.assign(w, { dead: false, dieAfter: null, time: w.time + 10 * 60000 });
    // First only told, with the sign-in that can change nothing.
    const soFfar = w.log.length;
    expect(await finish(ctx(''), { undo })).toBeNull();
    expect([w.log.length, w.lines.at(-1)]).toEqual([soFfar, expect.stringContaining('Nothing was changed.')]);
    const r = await finish(ctx('asha'), { approvedBy: 'asha', undo });
    expect([r.state, w.broken]).toEqual([state, []]);
    const pair = undo ? before : images;
    for (const app of ['api', 'jobs', 'site']) expect((await ctx('asha').target.running(app)).id).toBe(app === 'site' ? pair.site.id : pair.api.id);
  });
});

describe('ECS as it was measured on the beta', () => {
  const UNSAFE = { safe: false, why: 'It could refund twice.', decides: 'the founder' };
  const wants = (w) => ['api', 'jobs', 'site'].map((app) => [w.services[w.n.services[app]].desiredCount, w.present(app).length]);
  /** The very first release of an environment: nothing ran, and nothing is known. */
  const first = (options) => {
    const s = setUp(options);
    s.w.files.clear();
    s.w.tasks.filter((t) => t !== s.w.rest).forEach((t) => { t.stopAt = s.w.time - 3600000; });
    for (const app of ['api', 'jobs', 'site']) s.w.services[s.w.n.services[app]].desiredCount = 0;
    s.w.oneOff = (args) => (args.includes('--status') ? { code: 0, out: '0 recorded, 2 pending.' } : { code: 0, out: 'ok' });
    return s;
  };

  it('a start gives the version first and wants one only when it is alone, so no older version is started, at the first release and at a later one', async () => {
    for (const make of [first, setUp]) {
      const { w, ctx, planned } = make();
      const p = await planned();
      expect(p.problems).toEqual([]);
      expect((await run(ctx('asha'), p, 'asha')).state).toBe('good');
      expect(w.broken).toEqual([]);
      expect(w.tasks.filter((t) => t.stray)).toEqual([]);
      fs.rmSync(dir, { recursive: true, force: true }); fs.mkdirSync(dir);
    }
  });

  it.each([
    ['AWS goes on listing the older version', (s) => { s.deployments.at(-1).until = Infinity; }, /after 180 s AWS still lists the older version of koott-staging-api/],
    ['somebody gives it another version', (s) => { s.taskDefinition = 'x:9'; }, /somebody gave koott-staging-api another version meanwhile/],
  ])('nothing is started when %s', async (_, spoil, words) => {
    const { w, ctx, images: i } = setUp();
    const { target } = ctx('asha');
    await target.stop('api'); await w.sleep(120000);
    const s = w.services[w.n.services.api]; let done = false;
    const { sleep } = w;
    const slow = w.target('asha', { sleep: async (ms) => { if (!done) { done = true; spoil(s); } return sleep(ms); } });
    const from = w.time;
    await expect(slow.start('api', i.api, 'r1')).rejects.toThrow(words);
    expect((w.time - from) / 1000).toBeLessThan(190);
    expect([s.desiredCount, w.present('api').length, w.log.includes('api wants 1')]).toEqual([0, 0, false]);
  });

  describe('AWS is slow to create a task (28 December: 352 s, without a word)', () => {
    const NEW = /-new$/;
    /** How many tasks of the new version each service ever had. */
    const made = (w) => ['api', 'site', 'jobs'].map((app) => w.tasks.filter((t) => t.service === w.n.services[app] && NEW.test(w.definitions.get(t.taskDefinitionArn).containerDefinitions[0].image)).length);
    const asks = (w) => w.log.filter((l) => l.endsWith('asked again'));
    const go = async (lazy, { options, before = () => {}, more = {} } = {}) => {
      const s = setUp(options);
      const p = { ...(await s.planned()), ...more };
      s.w.lazy = lazy; before(s.w);
      const from = s.w.time;
      const c = s.ctx('asha');
      const r = await run(c, p, 'asha');
      return { ...s, c, r, minutes: (s.w.time - from) / 60000, text: ending(r).lines.join(' ') };
    };

    it.each(['api', 'site', 'jobs'])('%s: after 350 s it comes, and the release is good', async (slow) => {
      const { w, r } = await go((app, { waited }) => app === slow && waited < 350000);
      expect([r.state, r.reason, w.broken, made(w)]).toEqual(['good', undefined, [], [1, 1, 1]]);
    });

    it.each(['api', 'site', 'jobs'])('%s: left aside until it is asked again, once: good, with exactly one task', async (slow) => {
      const { w, r } = await go((app, { again }) => app === slow && !again);
      expect([r.state, r.reason, w.broken, made(w), asks(w)]).toEqual(['good', undefined, [], [1, 1, 1], [`${slow} asked again`]]);
      expect(w.lines.join('\n')).toMatch(/AWS has created no container for the (API|site|jobs process) after 6\d s\. It was asked again \(1 of 2\)\./);
    });

    it('never: asked again twice and no more, its own sentence after 480 s, and everything is closed', async () => {
      const { w, r, text } = await go((app) => app === 'api', { more: { back: UNSAFE } });
      expect([r.state, r.reason]).toEqual(['waiting for a decision', 'AWS created no container for the API within 480 s']);
      expect([asks(w).length, made(w), wants(w).slice(0, 2), w.broken]).toEqual([2, [0, 0, 0], [[0, 0], [0, 0]], []]);
      expect(text).toContain('BOOKINGS ARE PAUSED');
      w.lazy = null; await w.sleep(3600000);
      expect(wants(w).slice(0, 2)).toEqual([[0, 0], [0, 0]]);
    });

    it('on the way back the same: the previous API comes late, or only when asked again', async () => {
      for (const late of [({ waited }) => waited < 350000, ({ again }) => !again]) {
        const { w, r, before, c } = await go((app, how) => app === 'api' && w0.old && late(how), { options: { behave: { 'sha256:api-new': { unhealthy: true } } }, before: (w) => { w0 = { get old() { return !NEW.test(w.definitions.get(w.services[w.n.services.api].taskDefinition).containerDefinitions[0].image); } }; } });
        expect([r.state, r.reason, w.broken]).toEqual(['went back', 'the API did not become healthy within 300 s', []]);
        expect((await c.target.running('api')).id).toBe(before.api.id);
        fs.rmSync(dir, { recursive: true, force: true }); fs.mkdirSync(dir);
      }
    });
    let w0;

    it('no second asking once a task was seen, though it never becomes healthy', async () => {
      const { w, r } = await go(null, { options: { behave: { 'sha256:api-new': { unhealthy: true } } } });
      expect([r.state, r.reason, asks(w)]).toEqual(['went back', 'the API did not become healthy within 300 s', []]);
    });

    it('nor when a stop was asked for, a task is there, or the turn is lost', async () => {
      const { w, ctx, images: i } = setUp();
      const { target } = ctx('asha');
      expect(await target.again('api')).toBe(false); // one runs
      await target.stop('api'); await w.sleep(120000);
      w.lazy = () => true;
      await target.start('api', i.api, 'r1');
      await target.stop('api');
      expect(await target.again('api')).toBe(false);
      expect([asks(w), w.services[w.n.services.api].desiredCount]).toEqual([[], 0]);

      fs.rmSync(dir, { recursive: true, force: true }); fs.mkdirSync(dir);
      const s = setUp(); const p = await s.planned();
      s.w.lazy = (app, { waited }) => { if (app === 'api' && waited > 40000) s.w.files.set(`${s.w.n.records}/turns/000099.json`, JSON.stringify({ release: 'x', seen: s.w.time, over: false })); return app === 'api'; };
      await expect(run(s.ctx('asha'), p, 'asha')).rejects.toThrow('Another run has taken over');
      expect(asks(s.w)).toEqual([]);
    });

    it('a task that comes in the moment of the asking is replaced by AWS: never two, and not "stopped by itself"', async () => {
      const { w, ctx, planned } = setUp();
      const p = await planned();
      w.lazy = (app, { waited, again }) => app === 'api' && !again && waited < 1e9;
      // Made after the last look and before AWS hears the asking.
      const c = ctx('asha', { spoil: (_, name, input) => {
        if (!input?.forceNewDeployment) return;
        const s = w.services[input.service];
        w.begin(s.serviceName, s.taskDefinition, { startedBy: s.deployments[0].id });
      } });
      const r = await run(c, p, 'asha');
      expect([r.state, r.reason, asks(w), made(w)]).toEqual(['good', undefined, ['api asked again'], [2, 1, 1]]);
      const [one, two] = w.tasks.filter((t) => t.service === w.n.services.api).slice(-2);
      expect(two.from).toBeGreaterThanOrEqual(one.stopAt + 10000);
    });

    it('one is wanted only once AWS calls the deployment COMPLETED; when it never does, after 180 s all the same', async () => {
      const usual = await go(null);
      expect([usual.r.state, ...['api', 'site', 'jobs'].map((app) => usual.w.services[usual.w.n.services[app]].wantedWhile)]).toEqual(['good', 'COMPLETED', 'COMPLETED', 'COMPLETED']);
      fs.rmSync(dir, { recursive: true, force: true }); fs.mkdirSync(dir);
      const stuck = await go(null, { before: (w) => { w.completes = Infinity; } });
      expect([stuck.r.state, stuck.w.broken, stuck.w.services[stuck.w.n.services.api].wantedWhile]).toEqual(['good', [], 'IN_PROGRESS']);
    });

    it.each([['going back is safe', {}], ['going back is not safe', { back: UNSAFE }]])('nothing is ever created, after 25 minutes of database changes, and %s: it ends by itself within the 52 minutes of the workflow', async (_, more) => {
      const { w, r, minutes } = await go(() => true, { more, before: (x) => { x.completes = Infinity; const { oneOff } = x; x.oneOff = (args, d) => { if (args[1] === 'scripts/migrate.js' && !args.includes('--status')) x.time += 25 * 60000; return oneOff(args, d); }; } });
      expect(FINISHED_OR_PERSON).toContain(r.state);
      expect(minutes).toBeLessThan(50);
      expect(w.broken).toEqual([]);
    });
    const FINISHED_OR_PERSON = ['needs a person', 'waiting for a decision'];
  });

  it('should AWS start an older one all the same, that is waited for: it is not "the API stopped by itself"', async () => {
    const { w, ctx, planned } = setUp();
    const p = await planned(); // after the approval nobody is left who could look
    w.alwaysOld = true;
    const r = await run(ctx('asha'), p, 'asha');
    expect([r.state, r.reason]).toEqual(['good', undefined]);
    expect(w.tasks.filter((t) => t.stray).length).toBe(3);
  });

  it.each([['at once', 0, 190], ['while the three are watched', 370000, 700]])('a process of ours that ends %s is noticed, with the words of AWS', async (_, dies, limit) => {
    const { w, ctx, planned } = setUp({ behave: { 'sha256:api-new': { dies } } });
    const p = await planned();
    const r = await run(ctx('asha'), p, 'asha');
    expect([r.state, r.reason]).toEqual(['went back', 'the API stopped by itself (Essential container in task exited)']);
    const died = w.tasks.find((t) => t.fell).stopAt;
    expect((Date.parse(r.steps.find((s) => s.step === 'The new version stops').at) - died) / 1000).toBeLessThan(20);
    expect((died - Date.parse(r.steps.find((s) => s.step.startsWith('The old API stops')).at)) / 1000).toBeLessThan(limit);
    expect(w.broken).toEqual([]);
  });

  describe('where going back is not safe, "paused" is said only of what was seen', () => {
    const stopped = async ({ options, before = () => {}, make = setUp } = {}) => {
      const s = make({ behave: { 'sha256:api-new': { unhealthy: true } }, ...options });
      const p = { ...(await s.planned()), back: UNSAFE };
      before(s.w);
      const r = await run(s.ctx('asha'), p, 'asha');
      return { ...s, r, text: ending(r).lines.join(' ') };
    };
    it.each([['an older one was started beside it', (w) => { w.alwaysOld = true; }], ['only the new one is there', () => {}]])('%s: both are told to stop, and none is wanted or left', async (_, before) => {
      for (const make of [setUp, first]) {
        const { w, r, text } = await stopped({ before, make });
        expect([r.state, text]).toEqual(['waiting for a decision', expect.stringContaining('BOOKINGS ARE PAUSED')]);
        expect(wants(w).slice(0, 2)).toEqual([[0, 0], [0, 0]]);
        expect(w.log.slice(-2).sort()).toEqual(['api wants 0', 'jobs wants 0']);
        await w.sleep(120000);
        expect(wants(w).slice(0, 2)).toEqual([[0, 0], [0, 0]]); // and nothing comes later
        expect(w.lines.join()).toContain('none is wanted any more, and none is left');
        fs.rmSync(dir, { recursive: true, force: true }); fs.mkdirSync(dir);
      }
    });
    it('the new API is started after the look: it is stopped all the same', async () => {
      const { w, ctx, planned } = setUp();
      const c = ctx('asha');
      const { running } = c.target;
      // As in the run of 27 December: what is looked at is another one, of no release.
      c.target.running = async (app) => { const is = await running(app); return is && is.alive && w.log.includes('api wants 1') && app === 'api' ? { ...is, release: null, alive: false, said: 'x' } : is; };
      const r = await run(c, { ...(await planned()), back: UNSAFE }, 'asha');
      expect([r.state, wants(w).slice(0, 2)]).toEqual(['waiting for a decision', [[0, 0], [0, 0]]]);
    });
    it.each([['it does not end', (c, w) => { w.tasks.at(-1).stopAt = null; c.target.stop = async () => {}; }], ['AWS does not answer', (c) => { c.target.running = async () => { throw new Error('AWS refused ecs describe-services (Failed)'); }; }]])('%s: a person is called, and nobody reads that bookings are paused', async (_, spoil) => {
      const { w, ctx, planned } = setUp({ behave: { 'sha256:api-new': { unhealthy: true } } });
      const c = ctx('asha');
      const { start } = c.target;
      c.target.start = async (app, ...more) => { await start(app, ...more); if (app === 'api') spoil(c, w); };
      const r = await run(c, { ...(await planned()), back: UNSAFE }, 'asha');
      const { code, lines } = ending(r);
      expect([r.state, code]).toEqual(['needs a person', 3]);
      expect(lines.join(' ')).toMatch(/BOOKINGS MAY BE OPEN.*nobody could see.*cluster koott-staging, set koott-staging-api and koott-staging-jobs to 0 desired tasks.*release\.js finish/);
      expect([...lines, ...w.lines].join(' ')).not.toMatch(/BOOKINGS ARE PAUSED|none is left/);
    });
    it.each([
      ['no earlier site: it is stopped, and AWS does not start it again', first, {}, 'stopped', 0, /THE SITE IS STOPPED TOO/],
      ['an earlier site: that one runs again, without the API', setUp, {}, 'previous', 1, /The previous one runs again, for reading only/],
      ['an earlier site that is ill too: none', setUp, { 'sha256:site-old': { unhealthy: true } }, 'stopped', 0, /THE SITE IS STOPPED TOO/],
    ])('a new site that is never healthy, with %s', async (_, make, more, is, count, words) => {
      const { w, ctx, planned, images: i } = make({ behave: { 'sha256:site-new': { unhealthy: true } } });
      const p = { ...(await planned()), back: UNSAFE };
      if (p.previous) for (const b of Object.values(more)) w.behave[p.previous.images.site.id] = b;
      const r = await run(ctx('asha'), p, 'asha');
      expect([r.state, r.site]).toEqual(['waiting for a decision', is]);
      expect(ending(r).lines.join(' ')).toMatch(words);
      expect(ending(r).lines.join(' ')).toMatch(/BOOKINGS ARE PAUSED/);
      const before = w.tasks.length;
      await w.sleep(3600000);
      expect([wants(w), w.tasks.length, w.broken]).toEqual([[[0, 0], [0, 0], [count, count]], before, []]);
      if (count) expect((await ctx('').target.running('site')).id).not.toBe(i.site.id);
      w.behave = {};
      expect(page(await planned())).toContain(`| koott-f (site) | ${count ? 'open for reading only' : 'nothing'} |`);
    });
    it.each([['API first: the site was not touched', 'API first', 'as before'], ['site first: the new one is healthy', 'site first', 'new']])('an API that is ill, %s and stays', async (_, order, is) => {
      const { w, ctx, planned } = setUp({ behave: { 'sha256:api-new': { unhealthy: true } } });
      const r = await run(ctx('asha'), { ...(await planned()), back: UNSAFE, order }, 'asha');
      expect([r.state, r.site, wants(w)[2]]).toEqual(['waiting for a decision', is, [1, 1]]);
      expect(ending(r).lines.join(' ')).toMatch(/stays, for reading only/);
    });
    it('a site that an earlier release left ill is stopped too, when the next one fails before it comes to the site', async () => {
      const { w, ctx, planned } = await stopped({ make: first });
      const s = w.services[w.n.services.site];
      s.desiredCount = 1; w.behave['sha256:site-old'] = { unhealthy: true }; w.scheduler(); await w.sleep(60000);
      w.behave[w.definitions.get(s.taskDefinition).containerDefinitions[0].image.split('@')[1]] = { unhealthy: true };
      const r = await run(ctx('asha'), { ...(await planned()), order: 'API first' }, 'asha');
      expect([r.state, r.site, wants(w)]).toEqual(['waiting for a decision', 'stopped', [[0, 0], [0, 0], [0, 0]]]);
    });
    it('a site that AWS restarts all night is not "open for reading" on the next page', async () => {
      const { w, planned } = await stopped();
      w.behave[(await w.target('').running('site')).id] = { unhealthy: true };
      const text = page(await planned());
      expect(text).toContain('| koott-f (site) | not healthy, see below |');
      expect(text).toMatch(/ATTENTION: the site that is there now is NOT HEALTHY/);
      expect(text).not.toMatch(/site stays open|open for reading/);
    });
    it('HOSTNAME of the set-up is in the version that a release registers; without it no site is healthy', async () => {
      const { w, ctx, planned } = setUp();
      expect((await run(ctx('asha'), await planned(), 'asha')).state).toBe('good');
      const of = () => w.definitions.get(w.services[w.n.services.site].taskDefinition).containerDefinitions[0];
      expect(of().environment).toContainEqual({ name: 'HOSTNAME', value: '0.0.0.0' });
      fs.rmSync(dir, { recursive: true, force: true }); fs.mkdirSync(dir);
      const other = setUp();
      for (const d of other.w.definitions.values()) if (d.containerDefinitions[0].name === 'site') d.containerDefinitions[0].environment = [];
      const r = await run(other.ctx('asha'), { ...(await other.planned()), order: 'API first' }, 'asha');
      expect(r.reason).toMatch(/site did not become healthy/);
    });
    it('a next release goes out from there, and its page says what is there and not what the record says', async () => {
      const { w, ctx, planned, images } = await stopped();
      w.behave = {}; w.time += 60000;
      expect(page(await planned())).toMatch(/nothing, bookings are paused[^]*Bookings are paused already/);
      // Somebody started the API in the meantime.
      Object.assign(w.services[w.n.services.api], { desiredCount: 1 }); w.scheduler(); await w.sleep(30000);
      const p = await planned();
      expect(page(p)).toMatch(/NOT PAUSED, see below/);
      expect(page(p)).toMatch(/ATTENTION: BOOKINGS MAY BE OPEN.*the API is there now/);
      expect(page(p)).not.toContain('Bookings are paused already');
      w.oneOff = () => ({ code: 0, out: 'applied  0001_a.sql  (x)\napplied  0002_b.sql  (x)\n2 recorded, 0 pending.' });
      const r = await run(ctx('asha'), p, 'asha');
      expect([r.state, r.images.api.id, w.broken]).toEqual(['good', images.api.id, []]);
      expect(ending(r).lines.join()).toMatch(/Bookings are open again/);
      expect(ending(r).lines.join()).not.toMatch(/paused for \d+ s/);
    });
    it('after the first release of all: the page does not say that a site is open, and the next one goes out', async () => {
      const { w, ctx, planned } = await stopped({ make: first });
      w.time += 60000;
      w.behave = {};
      const p = await planned();
      const text = page(p);
      expect(text).toContain('| koott-f (site) | nothing |');
      expect(text).not.toMatch(/site stays open|open for reading/);
      const r = await run(ctx('asha'), p, 'asha');
      expect([r.state, w.broken, p.unknownDatabase]).toEqual(['good', [], true]);
    });
  });

  it('the first release of all that fails: everything is stopped, and seen to be', async () => {
    const { w, ctx, planned } = first({ behave: { 'sha256:site-new': { unhealthy: true } } });
    const r = await run(ctx('asha'), await planned(), 'asha');
    expect([r.state, wants(w)]).toEqual(['nothing runs', [[0, 0], [0, 0], [0, 0]]]);
  });

  it.each([
    ['does not run', (w) => { w.rest.stopAt = w.time - 3600000; }, /The database API \(koott-staging-rest\) does not run\. Start the database, then this one service alone.*the API would open bookings/],
    ['does not reach the database', (w) => { w.restIll = true; }, /runs, but is not healthy.*does not reach the database/],
  ])('a database API that %s stops the plan, and the release after its approval', async (_, spoil, words) => {
    const { w, ctx, planned } = setUp();
    const p = await planned();
    spoil(w);
    expect((await planned()).problems.join()).toMatch(words);
    await expect(run(ctx('asha'), p, 'asha')).rejects.toThrow(words);
    expect(w.log).toEqual([]);
  });

  it('the first release asks the database before it stops or starts anything', async () => {
    const { w, ctx, planned } = first();
    const p = await planned();
    w.oneOff = () => ({ code: 1, out: 'could not connect' });
    await expect(run(ctx('asha'), p, 'asha')).rejects.toThrow('The database did not say which changes it has. Is it available');
    expect(w.log.filter((l) => l.includes('wants'))).toEqual([]);
  });

  it('one question that AWS does not answer takes no release back', async () => {
    const { w, ctx, planned } = setUp();
    const c = ctx('asha');
    const { running } = c.target; let n = 0;
    const p = await planned();
    c.target.running = async (app) => { n += 1; if (n > 0 && n % 7 === 0) throw new Error('AWS refused ecs list-tasks (Failed)'); return running(app); };
    n = -3; // whatRuns asks before
    expect([(await run(c, p, 'asha')).state, w.broken]).toEqual(['good', []]);
  });

  it('a question that the network lost is asked again, everywhere; a no of AWS and a change are not', async () => {
    const { w, ctx, planned } = setUp();
    const p = await planned();
    let [n, lost] = [0, 0]; const twice = [];
    const c = ctx('asha', { spoil: (service, name) => {
      n += 1;
      if (n % 5 === 0 && /^(describe|list|get|filter)-/.test(name)) { lost += 1; throw Object.assign(new Error(`AWS refused ${service} ${name} (Failed)`), { code: 'Failed' }); }
    } });
    expect([(await run(c, p, 'asha')).state, w.broken]).toEqual(['good', []]);
    expect(lost).toBeGreaterThan(20);
    for (const [name, code] of [['list-tasks', 'AccessDeniedException'], ['update-service', 'Failed']]) {
      const { target } = ctx('asha', { spoil: (_, is) => { if (is === name) { twice.push(name); throw Object.assign(new Error('no'), { code }); } } });
      await expect(target.stop('api')).rejects.toThrow('no');
      // Told to stop all the same, though nobody could look.
      if (name === 'list-tasks') expect(w.services[w.n.services.api].desiredCount).toBe(0);
    }
    expect(twice).toEqual(['list-tasks', 'list-tasks', 'update-service']);
  });

  it('a look at the database API that AWS refuses stops the plan', async () => {
    const { ctx, repo } = setUp();
    const spoiled = ctx('', { spoil: (_, name, input) => { if (name === 'list-tasks' && /-rest$/.test(input.serviceName)) throw Object.assign(new Error('AWS refused ecs list-tasks (AccessDeniedException)'), { code: 'AccessDeniedException' }); } });
    const p = await plan({ ...spoiled, api: repo.second, site: repo.second });
    expect(p.problems.join()).toContain('The database API cannot be read: AWS refused ecs list-tasks (AccessDeniedException).');
  });

  describe('what the second reviewer found', () => {
    const lost = (name) => Object.assign(new Error(`AWS refused ${name} (Failed)`), { code: 'Failed' });

    it('`finish` stops what must stop also while the database API is ill', async () => {
      const { w, ctx, planned } = setUp({ behave: { 'sha256:api-new': { unhealthy: true } } });
      let off = true;
      const c = ctx('asha', { spoil: (_, name, input) => { if (off && name === 'update-service' && input.desiredCount === 0 && w.log.includes('api wants 1')) throw lost(name); } });
      expect((await run(c, { ...(await planned()), back: UNSAFE }, 'asha')).state).toBe('needs a person');
      expect(wants(w)[0]).toEqual([1, 1]);
      off = false; w.restIll = true; w.time += 200000;
      const r = await finish(c, { approvedBy: 'asha' });
      expect([r.state, wants(w)[0]]).toEqual(['waiting for a decision', [0, 0]]);
      expect(w.lines.join()).toMatch(/ATTENTION: The database API .* is not healthy/);
    });

    it('a record that cannot be written does not hold up the stop, and the last words do not say that it is closed', async () => {
      const { w, ctx, planned } = setUp({ behave: { 'sha256:api-new': { unhealthy: true } } });
      const c = ctx('asha', { spoil: (_, name) => { if (name === 'put-object' && w.log.includes('api wants 1') && w.time > w.until) throw lost(name); } });
      const p = { ...(await planned()), back: UNSAFE };
      w.until = Infinity;
      const { start } = c.target; c.target.start = async (app, ...more) => { await start(app, ...more); if (app === 'api') w.until = w.time; };
      await expect(run(c, p, 'asha')).rejects.toThrow('put-object');
      await w.sleep(120000);
      expect(wants(w).slice(0, 2)).toEqual([[0, 0], [0, 0]]);
    });

    it.each([['once', 1, true], ['for good', Infinity, false]])('a good release stays when S3 does not take its record %s, and `finish` ends it', async (_, times, ends) => {
      const { w, ctx, planned, images: i } = setUp();
      const over = () => w.lines.some((l) => /^All three are watched.*done/.test(l));
      let [left, seen] = [times, 0];
      const spoil = (_s, name, input) => { if (name === 'put-object' && !input.IfNoneMatch && over() && left > 0) { left -= 1; seen += 1; throw lost(name); } };
      const going = run(ctx('asha', { spoil }), { ...(await planned()), back: UNSAFE }, 'asha');
      if (ends) expect((await going).state).toBe('good');
      else await expect(going).rejects.toMatchObject({ cause: { isGood: true } });
      expect(seen).toBeGreaterThan(0);
      await w.sleep(120000);
      expect(wants(w)).toEqual([[1, 1], [1, 1], [1, 1]]);
      if (ends) return;
      left = 0; w.time += 200000;
      expect((await finish(ctx('asha'), { approvedBy: 'asha' })).state).toBe('good');
      expect([(await ctx('').target.running('api')).id, w.log.filter((l) => l === 'api wants 1').length]).toEqual([i.api.id, 1]);
    });

    it('an old API that was never touched and is ill holds up neither the site nor the jobs', async () => {
      const { w, ctx, planned } = setUp({ behave: { 'sha256:site-new': { unhealthy: true } } });
      const p = { ...(await planned()), order: 'site first' };
      const c = ctx('asha');
      // Ill from soon after the new site was started until some time after the jobs are back.
      const { healthy, start } = c.target; let [ill, jobs, until] = [false, false, 0];
      c.target.start = async (app, ...more) => { await start(app, ...more); if (app === 'site') ill = true; if (app === 'jobs') { jobs = ill; until = w.time + 60000; } };
      c.target.healthy = async (app) => (app === 'api' && ill && !(until && w.time > until) ? false : healthy(app));
      const r = await run(c, p, 'asha');
      expect([r.state, jobs, w.broken]).toEqual(['went back', true, []]);
      expect(w.log.filter((l) => l.startsWith('api'))).toEqual([]);
    });

    it('after 30 minutes it goes back, whatever each wait would still allow', async () => {
      const { w, ctx, planned, images: i } = setUp({ stopMs: 200000, startMs: 200000, behave: { 'sha256:api-new': {} } });
      const c = ctx('asha');
      const { task } = c.target;
      c.target.task = async (image, args, more) => { if (args[1] === 'scripts/migrate.js' && !args.includes('--status')) await w.sleep(18 * 60000); return task(image, args, more); };
      const p = await planned(); const from = w.time;
      const r = await run(c, p, 'asha');
      expect([r.state, r.reason]).toEqual(['went back', 'the release took longer than 30 minutes in all']);
      expect((w.time - from) / 60000).toBeLessThan(52);
      expect((await c.target.running('api')).id).not.toBe(i.api.id);
    });

    it('a stop without an earlier version names only what is possible', async () => {
      const { r, text } = await stopped2();
      expect([r.state, text]).toEqual(['waiting for a decision', expect.stringContaining('There is no earlier version to go back to')]);
      expect(text).not.toContain('--decided-by');
    });
    const stopped2 = async () => {
      const s = first({ behave: { 'sha256:api-new': { unhealthy: true } } });
      const r = await run(s.ctx('asha'), { ...(await s.planned()), back: UNSAFE }, 'asha');
      return { r, text: ending(r).lines.join(' ') };
    };

    it('the page names what runs though no release says so', async () => {
      const { w, planned } = first();
      w.services[w.n.services.api].desiredCount = 1; w.scheduler(); await w.sleep(30000);
      const text = page(await planned());
      expect(text).toContain('| koott-b (API and jobs) | unknown, see below |');
      expect(text).toMatch(/ATTENTION: the API runs now, and no release says so/);
    });

    it('a service that wants one and has none is not "what runs", and one that is ill is said on the page', async () => {
      const { w, planned, ctx } = setUp();
      const api = w.n.services.api;
      const old = w.tasks.find((t) => t.service === api);
      w.behave[(await ctx('').target.running('api')).id] = { unhealthy: true };
      const p = await planned();
      expect(p.problems).toEqual([]); // what goes out can be the repair
      expect(page(p)).toMatch(/ATTENTION: the API that runs now is NOT HEALTHY/);
      w.givenUp = [api]; old.stopAt = w.time - 2 * 3600000;
      expect((await planned()).problems.join()).toMatch(/nothing runs as api/);
    });

    it('an API that fell over once while the site changed is not good, though AWS has started another', async () => {
      const { w, ctx, planned } = setUp();
      const c = ctx('asha');
      const { start } = c.target;
      c.target.start = async (app, ...more) => {
        await start(app, ...more);
        if (app === 'site' && !w.fellOnce) { w.fellOnce = true; const t = w.tasks.find((x) => x.service === w.n.services.api && x.stopAt === null); Object.assign(t, { fell: true, stopAt: w.time, why: 'Essential container in task exited' }); }
      };
      const r = await run(c, await planned(), 'asha');
      expect([r.state, r.reason]).toEqual(['went back', 'the API stopped by itself and was started again']);
    });
  });

  it('a one-off task gets its time from when it begins, and one that never begins is said to be that', async () => {
    const { w, ctx, images: i } = setUp();
    expect(await ctx('asha').target.task(i.api, ['node', 'x'], { ms: 10000 })).toMatchObject({ code: 0 }); // AWS alone needs longer than that
    const { target } = ctx('asha');
    w.oneOff = () => ({ code: 0, out: '', never: true, neverBegan: true });
    expect(await target.task(i.api, ['node', 'x'], { ms: 10000 })).toMatchObject({ code: null, why: 'it did not begin within 240 s' });
  });

  it('a log that is empty was not looked at, and the end says so', async () => {
    const { ctx, planned } = setUp();
    const c = ctx('asha');
    c.target.logs = async (app) => (app === 'site' ? '' : 'started');
    const r = await run(c, await planned(), 'asha');
    expect(ending(r)).toMatchObject({ code: 0, lines: [expect.stringMatching(/^Good/), expect.stringMatching(/^NOT LOOKED AT: the log of the site was empty/)] });
  });

  it('a sign of life that is still on its way does not open the turn again', async () => {
    const files = new Map(); let beat; let slow = false;
    const store = { get: async (k) => files.get(k) || null, list: async () => [...files.keys()].map((k) => k.slice(6)), create: async (k, v) => { files.set(k, structuredClone(v)); return true; }, put: async (k, v) => { const is = structuredClone(v); if (slow) { slow = false; await new Promise((ok) => { setTimeout(ok, 30); }); } files.set(k, is); } };
    const turn = await records(store, { now: () => 1, every: (_, fn) => { beat = fn; return () => {}; } }).take('r', 0);
    slow = true; beat();
    await turn.end();
    await new Promise((ok) => { setTimeout(ok, 60); });
    expect(files.get('turns/000001').over).toBe(true);
  });
});

describe('code of koott-f', () => {
  // What a program can read of the job: its keys, its token, the way to a new sign-in.
  const KEYS = { AWS_SECRET_ACCESS_KEY: 'x', AWS_SESSION_TOKEN: 'x', GITHUB_TOKEN: 'x', ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'x', ACTIONS_RUNTIME_TOKEN: 'x', PLAN: 'x', SOMETHING_NEW: 'x' };
  const seen = () => { try { return JSON.parse(fs.readFileSync(path.join(dir, 'seen'), 'utf8')); } catch (_) { return null; } };
  const tells = () => `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(path.join(dir, 'seen'))}, JSON.stringify(Object.keys(process.env))); export const SETTINGS = []; export const problems = () => [];`;

  it('runs from the approved commit only, not from the newest one of the branch', async () => {
    const { w, repo, ctx, planned } = setUp();
    const p = await planned();
    repo.site(tells()); // pushed after the page was made, and also what lies in the folder
    w.commits['sha256:site-new'] = p.commits.site;
    expect((await run(ctx('asha'), p, 'asha')).state).toBe('good');
    expect(seen()).toBeNull();
  });

  it('sees no key of the job, neither the list of settings nor the build', async () => {
    const { repo, planned } = setUp();
    Object.assign(process.env, KEYS);
    const site = repo.site(tells());
    expect((await planned(site)).problems).toEqual([]);
    expect(seen()).toContain('PATH');
    const few = ['PATH', 'HOME', 'TMPDIR', 'LANG', 'DOCKER_HOST', 'DOCKER_CONTEXT', '__CF_USER_TEXT_ENCODING'];
    expect(seen().filter((k) => !few.includes(k))).toEqual([]);

    fs.rmSync(path.join(dir, 'seen'));
    fs.writeFileSync(path.join(dir, 'deploy/release/build-image.mjs'), tells());
    const built = repo.site(tells());
    images.buildSite({ repo: dir, commit: built, ref: 'x', environment: 'staging', values: { NEXT_PUBLIC_API_URL: 'x' } });
    expect(seen()).toContain('NEXT_PUBLIC_API_URL');
    expect(seen().filter((k) => Object.keys(KEYS).includes(k))).toEqual([]);
  });

  it('does not run at all when the commit is not on the release branch', async () => {
    const { repo, planned } = setUp();
    const stray = repo.site(tells());
    repo.git('update-ref', 'refs/remotes/origin/staging', repo.second);
    expect((await planned(stray)).problems.join()).toMatch(/is not on the release branch/);
    expect(seen()).toBeNull();
  });
});

describe('the records in a bucket', () => {
  it('only the first of two gets the turn', async () => {
    const { ctx } = setUp();
    const { store } = ctx('asha').target;
    expect(await Promise.all([store.create('turns/000001', { a: 1 }), store.create('turns/000001', { a: 2 })])).toEqual([true, false]);
    expect(await store.get('turns/000001')).toEqual({ a: 1 });
    expect([await store.get('turns/000009'), await store.list('turns')]).toEqual([null, ['000001']]);
  });
});

describe('the images', () => {
  it('are built as one image each, without a list around them', () => {
    const bin = path.join(dir, 'bin'); fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'docker'), `#!${process.execPath}\nrequire('fs').writeFileSync(${JSON.stringify(path.join(dir, 'docker.json'))}, JSON.stringify({ args: process.argv.slice(2), off: process.env.BUILDX_NO_DEFAULT_ATTESTATIONS }));`, { mode: 0o755 });
    const { repo } = setUp();
    const said = () => JSON.parse(fs.readFileSync(path.join(dir, 'docker.json'), 'utf8'));
    process.env.PATH = `${bin}:${process.env.PATH}`;
    images.buildApi({ repo: dir, commit: repo.second, ref: 'x' });
    expect(said().args).toEqual(expect.arrayContaining(['--provenance=false', '--sbom=false']));
    fs.writeFileSync(path.join(dir, 'deploy/release/build-image.mjs'), "import { execFileSync } from 'node:child_process'; execFileSync('docker', ['build']);");
    images.buildSite({ repo: dir, commit: repo.site('export const SETTINGS = [];'), ref: 'x', environment: 'staging' });
    expect(said()).toEqual({ args: ['build'], off: '1' });
  });

  it('a list of images is refused: ECS would name another fingerprint', async () => {
    const { w, ctx } = setUp();
    w.listed = true;
    await expect(ctx('').target.imageId('koott-b:new')).rejects.toThrow('a list of images');
  });
});

describe('the real command and the real way to CloudFront', () => {
  it('the `aws` command is a stand-in here, and its refusals keep AWS\'s own word but no detail', async () => {
    const bin = path.join(dir, 'bin');
    fs.mkdirSync(bin);
    const seen = path.join(dir, 'seen.json');
    fs.writeFileSync(path.join(bin, 'aws'), `#!${process.execPath}\nconst a = process.argv.slice(2); require('fs').writeFileSync(${JSON.stringify(seen)}, JSON.stringify(a));\nif (a[1] === 'head-bucket') { console.error('An error occurred (AccessDenied) when calling the HeadBucket operation: arn:aws:iam::${ACCOUNT}:role/x'); process.exit(254); }\nconsole.log('{"ok":true}');\n`, { mode: 0o755 });
    process.env.PATH = bin;
    const call = awsTarget.cli('ap-south-1');
    expect(await call('ecs', 'list-tasks', { cluster: 'x' })).toEqual({ ok: true });
    expect(JSON.parse(fs.readFileSync(seen, 'utf8'))).toEqual(['ecs', 'list-tasks', '--cli-input-json', '{"cluster":"x"}', '--region', 'ap-south-1', '--output', 'json', '--no-cli-pager']);
    await expect(call('s3api', 'head-bucket')).rejects.toMatchObject({ code: 'AccessDenied', message: 'AWS refused s3api head-bucket (AccessDenied)' });
    // Without the stand-in there is none: the real one is out of reach.
    fs.rmSync(path.join(bin, 'aws'));
    await expect(call('sts', 'get-caller-identity')).rejects.toMatchObject({ code: 'NotInstalled' });
  });

  it('asks CloudFront\'s own name for the page of the real address', async () => {
    const [key, cert] = [path.join(dir, 'k.pem'), path.join(dir, 'c.pem')];
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=www.koott.test', '-addext', 'subjectAltName=DNS:www.koott.test', '-keyout', key, '-out', cert], { stdio: 'ignore' });
    const server = https.createServer({ key: fs.readFileSync(key), cert: fs.readFileSync(cert) }, (req, res) => res.end(`${req.headers.host} ${req.url}${req.headers.authorization ? ` ${Buffer.from(req.headers.authorization.slice(6), 'base64')}` : ''}`));
    await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
    const { port } = server.address();
    const ask = (address, password) => awsTarget.askFront({ front: '127.0.0.1', address, where: '/health', port, ca: fs.readFileSync(cert), password });
    expect(await ask('https://www.koott.test')).toEqual({ status: 200, text: 'www.koott.test /health' });
    expect(await ask('https://www.koott.test', 'made-up')).toEqual({ status: 200, text: 'www.koott.test /health release:made-up' });
    expect(await ask('https://other.koott.test')).toEqual({ status: 0, text: '' }); // its certificate is for another name
    await new Promise((r) => { server.close(r); });
  });
});

it('a record names no account, image store or private address', () => {
  expect(JSON.stringify(masked({ a: `${ACCOUNT}.dkr.ecr.ap-south-1.amazonaws.com/koott-b@sha256:x`, b: [`arn:aws:iam::${ACCOUNT}:role/x`, 'x.abc.ap-south-1.rds.amazonaws.com', '10.0.3.4'] }))).not.toMatch(/\d{12}|amazonaws|10\.0/);
});

describe('the sender of the way back (infra, returnFeed) runs beside every release', () => {
  // Its family and its service as the set-up makes them (infra/lib/services.js): no release has either in its list.
  const beside = (w) => {
    const name = `${w.n.cluster}-sender`;
    const own = w.define(name, 'sender', 'koott-b@sha256:sender-own');
    w.services[name] = { serviceName: name, status: 'ACTIVE', desiredCount: 1, taskDefinition: own, availabilityZoneRebalancing: 'DISABLED', deploymentConfiguration: {} };
    w.begin(name, own, { from: w.time - 3600000 });
    return { name, own, all: () => w.tasks.filter((t) => t.service === name || t.taskDefinitionArn.includes('-sender:')) };
  };
  const untouched = (w, { name, own, all }) => {
    expect(all().map((t) => [t.stopAt, t.taskDefinitionArn])).toEqual([[null, own]]); // the same one, never stopped, and no second
    expect(w.services[name]).toMatchObject({ desiredCount: 1, taskDefinition: own });
    expect([...w.definitions.values()].filter((d) => d.family === name).map((d) => [d.revision, d.containerDefinitions[0].image])).toEqual([[1, 'koott-b@sha256:sender-own']]);
    expect(w.log.join()).not.toContain('sender');
  };

  it('a good release neither waits for it nor stops it, starts no second one, and leaves its image', async () => {
    const seconds = async (put) => {
      const { w, ctx, planned } = setUp();
      const sender = put && beside(w);
      const [p, from] = [await planned(), w.time];
      expect((await run(ctx('asha'), p, 'asha')).state).toBe('good');
      if (put) untouched(w, sender);
      fs.rmSync(dir, { recursive: true, force: true }); fs.mkdirSync(dir);
      return Math.round((w.time - from) / 1000);
    };
    expect(await seconds(true)).toBe(await seconds(false));
  });

  it('a release that goes back does not touch it either', async () => {
    const { w, ctx, planned } = setUp({ behave: { 'sha256:site-new': { unhealthy: true } } });
    const sender = beside(w);
    expect((await run(ctx('asha'), await planned(), 'asha')).state).not.toBe('good');
    untouched(w, sender);
  });

  it('the set-up gives it a name that no release knows', () => {
    const { namesOf, tasksOf } = require('../infra/lib/parts');
    for (const environment of ['staging', 'production']) {
      const n = namesOf(environment);
      expect(Object.keys(tasksOf({ environment, returnFeed: true }))).toContain('sender');
      expect(JSON.stringify(require('../deploy/release/names').aws(environment))).not.toContain('sender');
      expect([n.task, n.once, ...Object.values(n.services)]).not.toContain(`${n.prefix}-sender`);
    }
  });
});

it('a one-off task of a release waits for one that a person started (once.js)', async () => {
  const { w, ctx, images } = setUp();
  const theirs = w.begin(null, w.define(w.n.once, 'task', 'x@y'), { oneOff: { code: 0, out: '' }, stopAt: w.time + 30000 });
  const { target } = ctx('asha');
  expect((await target.task(images.api, ['node', 'scripts/migrate.js'])).code).toBe(0);
  // This made-up AWS runs a one-off task for five seconds.
  expect(w.tasks.at(-1).stopAt - 5000).toBeGreaterThanOrEqual(theirs.stopAt);
});

it('the beta\'s shared password goes to the site of staging alone, and only after the approval', async () => {
  const sent = async (environment, approvedBy) => {
    const w = createAws(environment); const seen = [];
    w.param('front', 'SITE_PASSWORD', 'made-up-password', 'SecureString');
    const target = w.target(approvedBy, { front: async ({ front, password }) => { seen.push([front.split('.')[0], password]); return { status: 200, text: '' }; } });
    await target.ask('site', '/'); await target.ask('api', '/health');
    return seen;
  };
  expect(await sent('staging', 'asha')).toEqual([['site', 'made-up-password'], ['api', undefined]]);
  expect(await sent('staging', '')).toEqual([['site', undefined], ['api', undefined]]);
  expect(await sent('production', 'asha')).toEqual([['site', undefined], ['api', undefined]]);
});
