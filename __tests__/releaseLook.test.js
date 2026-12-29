/** @jest-environment node */
/**
 * The beta releases itself (deploy/release/look.js, .github/workflows/beta.yml), and production with one start
 * (production.yml). GitHub's answers are made up here, in the forms its public pages gave on 29 December 2026.
 */
const fs = require('fs');
const path = require('path');
const yaml = require('js-yaml');
const names = require('../deploy/release/names');
const look = require('../deploy/release/look');

const source = (file) => fs.readFileSync(path.join(__dirname, '../.github/workflows', file), 'utf8');
const flows = Object.fromEntries(['release.yml', 'beta.yml', 'production.yml', names.checks].map((f) => [f, yaml.load(source(f))]));
const [A, B, C, D] = ['a', 'b', 'c', 'd'].map((x) => x.repeat(40));

describe('look.js', () => {
  const old = { fetch: global.fetch, env: process.env };
  const base = '/repos/someone/koott-b/actions';
  let g; let said;
  /** One run of Release. `ends`: the conclusions of the steps of its last job, by name; null: that job never began. */
  const run = (number, { pair, to = 'staging', title, status = 'completed', conclusion = 'success', ends = { Release: 'success' }, chosen } = {}) => {
    g.runs.push({ id: 1000 + number, run_number: number, status, conclusion: status === 'completed' ? conclusion : null, display_title: title ?? `release to ${to}: koott-b ${pair?.[0] ?? '(not given)'}, koott-f ${pair?.[1] ?? '(not given)'}` });
    g.jobs[1000 + number] = [{ name: 'Plan and images', steps: [] }, { name: chosen ? `The release of koott-b ${chosen[0]}, koott-f ${chosen[1]}` : 'The release', steps: Object.entries(ends || {}).map(([name, is]) => ({ name, status: is ? 'completed' : 'in_progress', conclusion: is })) }];
  };
  beforeEach(() => {
    process.env = { ...old.env, GITHUB_REPOSITORY: 'someone/koott-b', GITHUB_API_URL: 'https://github.example' };
    delete process.env.GITHUB_TOKEN; delete process.env.GITHUB_STEP_SUMMARY;
    g = { heads: { 'koott-b': A, 'koott-f': B }, checks: {}, runs: [], jobs: {}, started: [], broken: null, lists: true };
    said = [];
    global.fetch = jest.fn(async (address, { method = 'GET', body } = {}) => {
      const url = new URL(address); const p = url.pathname;
      if (g.broken?.test(p)) return { ok: false, status: 502 };
      const give = (v) => ({ ok: v !== undefined, status: v === undefined ? 404 : 200, json: async () => structuredClone(v) });
      const branch = /^\/repos\/someone\/(koott-[bf])\/branches\/staging$/.exec(p);
      if (branch) return give(g.heads[branch[1]] && { commit: { sha: g.heads[branch[1]] } });
      if (p.endsWith(`/workflows/${names.checks}/runs`)) { const c = url.searchParams.get('head_sha'); const is = g.checks[c] ?? 'success'; return give({ workflow_runs: is === 'none' ? [] : [{ head_sha: c, run_number: 1, status: is === 'runs' ? 'in_progress' : 'completed', conclusion: is }] }); }
      if (p === `${base}/workflows/release.yml/runs`) { expect(url.searchParams.get('branch')).toBe('staging'); return give({ workflow_runs: [...g.runs].reverse() }); }
      if (p === `${base}/workflows/release.yml/dispatches` && method === 'POST') { const b = JSON.parse(body); g.started.push(b); if (g.lists) run(500, { pair: [b.inputs.api, b.inputs.site], status: 'queued', ends: null }); return { ok: true, status: 204, json: async () => { throw new Error('no body'); } }; }
      const jobs = new RegExp(`^${base}/runs/(\\d+)/jobs$`).exec(p);
      if (jobs) return give({ jobs: g.jobs[jobs[1]] });
      throw new Error(`Nobody asks for ${method} ${p}`);
    });
  });
  afterEach(() => { global.fetch = old.fetch; process.env = old.env; });
  const go = async (...argv) => { said.length = 0; await look.main(argv, { say: (l) => said.push(l), sleep: async () => {} }); return said.join('\n'); };
  const nothing = async (words) => { expect(await go()).toMatch(words); expect(g.started).toEqual([]); };

  it('starts a new pair with green checks for staging, whole, and says so; the next look finds it at work', async () => {
    run(1, { pair: [C, D] });
    expect(await go()).toBe('koott-b aaaaaaa, koott-f bbbbbbb goes to the beta by itself: run 500 of the workflow Release.');
    expect(g.started).toEqual([{ ref: 'staging', inputs: { environment: 'staging', what: 'release', api: A, site: B, by_itself: 'true' } }]);
    expect(await go()).toMatch(/^Nothing was done\. .*run 500 is at it \(queued\)/);
    expect(g.started).toHaveLength(1);
  });
  it.each([['koott-b', [C, B]], ['koott-f', [A, C]]])('a new commit of %s alone is a new pair', async (_, before) => {
    run(1, { pair: before }); await go(); expect(g.started).toHaveLength(1);
  });
  it('--dry-run starts nothing', async () => {
    expect(await go('--dry-run')).toBe('It would release koott-b aaaaaaa, koott-f bbbbbbb to the beta.');
    expect(g.started).toEqual([]);
  });
  it('writes why into the summary of the run', async () => {
    const dir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'koott-look-'));
    process.env.GITHUB_STEP_SUMMARY = path.join(dir, 'summary');
    run(1, { pair: [A, B] });
    await go();
    expect(fs.readFileSync(process.env.GITHUB_STEP_SUMMARY, 'utf8')).toBe('Nothing was done. Nothing new: koott-b aaaaaaa, koott-f bbbbbbb went out in run 1.\n');
    fs.rmSync(dir, { recursive: true });
  });

  it.each([
    ['went back', { conclusion: 'failure', ends: { Release: 'failure', [look.STEP.back]: 'success' } }],
    ['was refused by its plan', { conclusion: 'failure', ends: null }],
    ['was cancelled', { conclusion: 'cancelled', ends: null }],
  ])('a pair whose release %s is not tried again by itself, also when others came after it', async (_, how) => {
    run(1, { pair: [A, B], ...how });
    await nothing(/was tried in run 1 and ended with .*not tried again by itself.*start Release by hand/);
    run(2, { pair: [C, D] });
    await nothing(/was tried in run 1/);
  });
  it('the same pair started by hand without commits is known by the name of its job', async () => {
    run(1, { chosen: [A, B] });
    await nothing(/^Nothing was done\. Nothing new/);
  });
  it('the same pair in production is none on the beta', async () => {
    run(1, { pair: [A, B], to: 'production', status: 'waiting', ends: null });
    await go(); expect(g.started).toHaveLength(1);
  });

  it.each(['queued', 'in_progress', 'waiting', 'pending', 'requested'])('waits while another release to the beta is %s', async (status) => {
    run(1, { pair: [C, D], status, ends: null });
    await nothing(new RegExp(`Another release to the beta runs or waits \\(run 1, ${status}\\)`));
  });
  it.each([
    ['still run', 'runs', /the checks still run/], ['failed', 'failure', /ended with "failure"/], ['were never there', 'none', /GitHub never checked/],
  ])('waits when the checks of either commit %s', async (_, is, words) => {
    for (const commit of [A, B]) { g.checks = { [commit]: is }; await nothing(words); }
    g.checks = {}; await go(); expect(g.started).toHaveLength(1); // and goes at a later look
  });

  it.each([
    ['cut off half way', { Release: 'failure', 'Cut off half way': 'failure' }], ['ended at its limit', { Release: 'cancelled' }], ['lost with its machine', { Release: null }],
    ['closed, and somebody has to decide', { Release: 'failure', [look.STEP.back]: 'skipped', [look.STEP.refused]: 'skipped' }], ['from before these names', { Release: 'failure', 'Cut off half way': 'skipped' }],
  ])('goes over no release that was %s, until a person has ended it', async (_, ends) => {
    run(1, { pair: [C, D], conclusion: 'failure', ends });
    await nothing(/last release to the beta \(run 1\) was cut off, or somebody has to decide.*finish, undo or back/);
    // Tries that never began, or were refused, change nothing about that.
    run(2, { title: 'finish to staging: koott-b (not given), koott-f (not given)', conclusion: 'failure', ends: null });
    run(3, { title: 'finish to staging: koott-b (not given), koott-f (not given)', conclusion: 'failure', ends: { Release: 'failure', [look.STEP.refused]: 'success' } });
    await nothing(/\(run 1\) was cut off/);
    run(4, { title: 'undo to staging: koott-b (not given), koott-f (not given)', conclusion: 'failure', ends: { Release: 'failure', [look.STEP.back]: 'success' } });
    await go(); expect(g.started).toHaveLength(1);
  });
  it('a release that went back does not hold up the next pair', async () => {
    run(1, { pair: [C, D], conclusion: 'failure', ends: { Release: 'failure', [look.STEP.back]: 'success' } });
    await go(); expect(g.started).toHaveLength(1);
  });

  it.each([['the branches', /branches/], ['the runs', /release\.yml\/runs/], ['the jobs', /jobs/], ['the checks', /hari-dev-ci/]])('starts nothing when GitHub does not show %s', async (_, broken) => {
    run(1, { pair: [C, D] }); g.broken = broken;
    await nothing(/^Nothing was done: GitHub answered 502\. The next look tries again\.$/);
  });
  it('a branch that is not there starts nothing', async () => { delete g.heads['koott-f']; await nothing(/does not show the branch staging of koott-f/); });
  it('a start that GitHub refuses, or does not list, is a red run', async () => {
    g.broken = /dispatches/; await expect(go()).rejects.toThrow('GitHub answered 502');
    g.broken = null; g.lists = false; await expect(go()).rejects.toThrow('does not list the run yet');
  });
});

describe('beta.yml and production.yml', () => {
  const beta = flows['beta.yml']; const production = flows['production.yml']; const release = flows['release.yml'];
  it('the look has no sign-in, no environment and no secret, may start a workflow and nothing more, and only from staging', () => {
    expect([beta.permissions, beta.jobs.look.permissions]).toEqual([{}, { contents: 'read', actions: 'write' }]);
    expect(Object.keys(beta.jobs)).toEqual(['look']);
    expect(source('beta.yml')).not.toMatch(/secrets\.|id-token|environment:|aws-actions/);
    expect(beta.jobs.look.if).toContain("github.ref == 'refs/heads/staging'");
    expect(beta.jobs.look.steps.find((s) => s.uses).with).toMatchObject({ ref: names.branch, 'persist-credentials': false });
    expect(beta.jobs.look.steps.find((s) => s.uses).uses).toMatch(/@[0-9a-f]{40}$/);
    expect(beta.concurrency).toEqual({ group: 'beta-look', 'cancel-in-progress': false });
  });
  it('it looks on a schedule, after a push to staging and when the checks have ended', () => {
    expect(Object.keys(beta.on)).toEqual(['schedule', 'push', 'workflow_run', 'workflow_dispatch']);
    expect(beta.on.push).toEqual({ branches: [names.branch] });
    expect(beta.on.workflow_run.workflows).toEqual([flows[names.checks].name]);
  });
  it('look.js can name no environment but staging', () => {
    const code = fs.readFileSync(path.join(__dirname, '../deploy/release/look.js'), 'utf8');
    expect(code.match(/environment: '[^']*'/g)).toEqual(["environment: 'staging'"]);
    expect(code).not.toMatch(/process\.argv\[|production/i);
  });
  it('the names that look.js reads are those of release.yml', () => {
    const steps = release.jobs.release.steps.map((s) => s.name);
    Object.values(look.STEP).forEach((name) => expect(steps).toContain(name));
    expect(steps.indexOf(look.STEP.does)).toBeLessThan(steps.indexOf(look.STEP.refused));
    expect(release.jobs.release.steps.filter((s) => [look.STEP.refused, look.STEP.back].includes(s.name)).map((s) => s.if)).toEqual(["failure() && steps.release.outputs.code == '1'", "failure() && steps.release.outputs.code == '2'"]);
    expect(release.jobs.release.name.startsWith(look.JOB)).toBe(true);
    const title = (inputs) => release['run-name'].replace(/\$\{\{ inputs\.(\w+)(?: \|\| '([^']*)')? \}\}/g, (_, k, or) => inputs[k] || or);
    expect(look.PAIR.exec(title({ environment: 'staging', api: A, site: B }))[0]).toBe(`koott-b ${A}, koott-f ${B}`);
    expect(title({ environment: 'staging', api: A, site: B })).toMatch(/^release to staging: /);
    expect(title({ environment: 'production', what: 'back' })).toBe('back to production: koott-b (not given), koott-f (not given)');
    expect(Object.keys(release.on.workflow_dispatch.inputs)).toEqual(expect.arrayContaining(['environment', 'what', 'api', 'site', 'by_itself']));
  });
  it('production has one button and no field, and is release.yml itself, by which AWS knows it', () => {
    expect(production.on).toEqual({ workflow_dispatch: null });
    expect(production.permissions).toEqual({});
    expect(production.jobs).toEqual({ production: { name: 'Production', uses: './.github/workflows/release.yml', permissions: { contents: 'read', actions: 'read', 'id-token': 'write' }, with: { environment: 'production' }, secrets: 'inherit' } });
    const rights = fs.readFileSync(path.join(__dirname, '../infra/lib/access.js'), 'utf8');
    expect(rights).toContain('/.github/workflows/release.yml@refs/heads/${branch}');
  });
});
