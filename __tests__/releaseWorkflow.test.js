/** @jest-environment node */
/**
 * Story 9.2: .github/workflows/release.yml and what it asks from GitHub (deploy/release/github.js).
 * The workflow's own shell steps run here, with a stand-in for `node`. GitHub itself never ran it.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const yaml = require('js-yaml');
const names = require('../deploy/release/names');
const github = require('../deploy/release/github');

const FILE = path.join(__dirname, '../.github/workflows/release.yml');
const source = fs.readFileSync(FILE, 'utf8');
const flow = yaml.load(source);
const step = (job, name) => flow.jobs[job].steps.find((s) => s.name === name);

describe('release.yml', () => {
  it('is started by hand only, one at a time, and a running one is never cancelled', () => {
    expect(Object.keys(flow.on)).toEqual(['workflow_dispatch']);
    expect(flow.concurrency).toEqual({ group: 'release-${{ inputs.environment }}', 'cancel-in-progress': false });
  });

  it('gives each job only what it needs', () => {
    const job = { contents: 'read', actions: 'read', 'id-token': 'write' };
    expect([flow.permissions, flow.jobs['set-up'].permissions, flow.jobs.prepare.permissions, flow.jobs.release.permissions]).toEqual([{}, undefined, job, job]);
  });

  it('asks a person between the two sign-ins, and names no environment before it is set up', () => {
    expect(flow.jobs['set-up'].environment).toBeUndefined();
    expect([flow.jobs.prepare.needs, flow.jobs.prepare.environment]).toEqual(['set-up', '${{ inputs.environment }}-prepare']);
    expect([flow.jobs.release.needs, flow.jobs.release.environment]).toEqual(['prepare', '${{ inputs.environment }}']);
  });

  it('asks GitHub about the person before each sign-in to AWS', () => {
    for (const [job, name] of [['prepare', 'Would a person be asked?'], ['release', 'Who approved?']]) {
      const { steps } = flow.jobs[job];
      const at = steps.findIndex((s) => s.name === name);
      expect(at).toBeGreaterThan(0);
      expect(at).toBeLessThan(steps.findIndex((s) => s.uses?.startsWith('aws-actions/')));
      expect(steps[at].run).toContain('github.js guard');
    }
  });

  it('takes other people\'s steps by commit, and what a person typed never into a command', () => {
    const steps = Object.values(flow.jobs).flatMap((j) => j.steps);
    steps.filter((s) => s.uses).forEach((s) => expect(s.uses).toMatch(/@[0-9a-f]{40}$/));
    steps.filter((s) => s.run).forEach((s) => expect(s.run).not.toContain('${{'));
    steps.filter((s) => s.uses?.startsWith('actions/checkout@')).forEach((s) => expect(s.with).toMatchObject({ 'fetch-depth': 0, 'persist-credentials': false }));
  });

  it('holds no account number, role or key, and the packages come before the sign-in', () => {
    expect(source).not.toMatch(/\d{12}(?![0-9a-f])|arn:aws|AKIA|ASIA/);
    for (const j of ['prepare', 'release']) {
      const at = (test) => flow.jobs[j].steps.findIndex(test);
      expect(at((s) => s.run?.startsWith('npm ci'))).toBeLessThan(at((s) => s.uses?.startsWith('aws-actions/')));
      expect(flow.jobs[j].steps.filter((s) => /cache/.test(JSON.stringify(s.with || {})))).toEqual([expect.objectContaining({ with: { 'node-version': '26', 'package-manager-cache': false } })]);
    }
  });

  it('builds on the processor type of the images, in the region and from the branch of names.js', () => {
    expect(flow.jobs.prepare['runs-on'].endsWith('-arm')).toBe(names.platform === 'linux/arm64');
    Object.values(flow.jobs).flatMap((j) => j.steps).filter((s) => s.with?.['aws-region']).forEach((s) => expect(s.with['aws-region']).toBe(names.aws('staging').region));
    expect(step('set-up', 'Look').run).toContain(`refs/heads/${names.branch}`);
    expect(step('prepare', 'Check out koott-f').with.ref).toBe(names.branch);
  });
});

describe('what everybody can read of a run', () => {
  it('no step gets all variables or secrets, only the site\'s own build settings by name', () => {
    expect(source).not.toMatch(/toJSON|\$\{\{\s*(vars|secrets)\s*\}\}/);
    const given = Object.values(flow.jobs).flatMap((j) => j.steps).flatMap((s) => Object.entries(s.env || {})).filter(([, v]) => /vars\b/.test(v) && !v.includes('RELEASES_SET_UP'));
    expect(given).toEqual(names.siteBuild.map((k) => [k, `\${{ vars.${k} }}`]));
    names.siteBuild.forEach((k) => expect(k).toMatch(/^NEXT_PUBLIC_|^SITE_ADDRESSES$/));
  });
  it('who decided is chosen from the roles, not typed', () => {
    const { inputs } = flow.on.workflow_dispatch;
    for (const k of ['decided_by', 'not_on_staging', 'fresh_may_wait']) {
      expect(inputs[k]).toMatchObject({ type: 'choice', options: [names.nobody, ...names.roles] });
      expect(inputs[k].description).toMatch(/everybody can read this run/);
    }
  });
});

describe('its shell steps', () => {
  let dir;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'koott-flow-')); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });
  /** `node` writes down what it was given. GNU's base64 is what GitHub has; the Mac's takes other words. */
  function shell(job, name, env, answers = {}) {
    const bin = path.join(dir, 'bin');
    fs.mkdirSync(bin, { recursive: true });
    fs.writeFileSync(path.join(bin, 'node'), `#!${process.execPath}
const fs = require('fs'); const a = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(path.join(dir, 'calls'))}, JSON.stringify(a) + '\\n');
const out = a.find((x) => x.startsWith('--out='));
if (out) { fs.mkdirSync(out.slice(6), { recursive: true }); fs.writeFileSync(out.slice(6) + '/page.md', 'THE PAGE'); fs.writeFileSync(out.slice(6) + '/plan.json', '{"a":"plan"}'); }
const said = ${JSON.stringify(answers)}[a[1]] || { code: 0, out: 'said ' + a[1] };
console.log(said.out); process.exitCode = said.code;`, { mode: 0o755 });
    fs.writeFileSync(path.join(bin, 'base64'), `#!${process.execPath}
let t = ''; process.stdin.on('data', (c) => { t += c; }).on('end', () => process.stdout.write(process.argv[2] === '-d' ? Buffer.from(t, 'base64') : Buffer.from(t).toString('base64')));`, { mode: 0o755 });
    const base = { ENVIRONMENT: 'staging', WHAT: 'release', API: '', SITE: '', NOT_ON_STAGING: '', FRESH_MAY_WAIT: '', TO: '', DECIDED_BY: '', PATH: `${bin}:/usr/bin:/bin`, RUNNER_TEMP: dir, GITHUB_STEP_SUMMARY: path.join(dir, 'summary'), GITHUB_OUTPUT: path.join(dir, 'output') };
    const r = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', step(job, name).run], { cwd: dir, env: { ...base, ...env }, encoding: 'utf8' });
    const read = (f) => { try { return fs.readFileSync(path.join(dir, f), 'utf8'); } catch (_) { return ''; } };
    return { code: r.status, said: r.stdout + r.stderr, calls: read('calls').split('\n').filter(Boolean).map((l) => JSON.parse(l)), summary: read('summary'), output: read('output') };
  }

  it.each([
    [{ READY: '' }, 1, 'Not set up yet: releases to staging wait for story 9.1'],
    [{ READY: 'production' }, 1, 'Not set up yet'],
    [{ READY: 'staging production', REF: 'refs/heads/other' }, 1, 'from the branch staging'],
    [{ READY: 'staging production', REF: 'refs/heads/hari-dev' }, 1, 'from the branch staging'],
    [{ READY: 'staging production' }, 0, ''],
  ])('set-up with %j ends with %s', (env, code, words) => {
    const r = shell('set-up', 'Look', { REF: 'refs/heads/staging', ...env });
    expect([r.code, r.said.includes(words), r.calls]).toEqual([code, true, []]);
  });

  it('plans, builds and hands the plan on; nobody is named as approving', () => {
    const r = shell('prepare', 'Plan', { API: 'abc1234', SITE: 'def5678', FRESH_MAY_WAIT: 'founder' });
    expect(r.code).toBe(0);
    expect(r.calls.map((c) => c[1])).toEqual(['plan', 'build']);
    expect(r.calls[0]).toEqual(expect.arrayContaining(['--api=abc1234', '--site=def5678', '--fresh-may-wait=founder', '--target=staging', '--site-repo=../koott-f']));
    expect(JSON.stringify(r.calls)).not.toMatch(/approved|old-system-leads/);
    expect([r.summary, r.output]).toEqual(['THE PAGE', `plan=${Buffer.from('{"a":"plan"}').toString('base64')}\n`]);
  });

  it('--old-system-leads goes to the plan and to back, and only when it was chosen', () => {
    expect(flow.on.workflow_dispatch.inputs.old_system_leads).toMatchObject({ type: 'boolean', default: false });
    const given = (job, name, WHAT, OLD_SYSTEM_LEADS) => shell(job, name, { WHAT, OLD_SYSTEM_LEADS, PLAN: '', APPROVER: 'asha' }).calls.filter((c) => c.includes('--old-system-leads')).map((c) => c[1]);
    const both = (chosen) => [['prepare', 'Plan'], ['release', 'Release']].flatMap(([job, name]) => ['release', 'back', 'finish'].flatMap((what) => { fs.rmSync(path.join(dir, 'calls'), { force: true }); return given(job, name, what, chosen); }));
    expect(both('true')).toEqual(['plan', 'back', 'back']);
    expect(both('false')).toEqual([]);
  });

  it('a plan with problems shows them and hands nothing on, so nobody is asked', () => {
    const r = shell('prepare', 'Plan', {}, { plan: { code: 1, out: 'missing' } });
    expect([r.code, r.summary, r.output, r.calls.length]).toEqual([1, 'THE PAGE', '', 1]);
  });

  it('nothing typed by hand is run, or becomes a word of its own', () => {
    const typed = '$(touch hacked); `touch hacked` --approved-by=me "x';
    for (const [job, name] of [['prepare', 'Plan'], ['release', 'Release']]) for (const WHAT of ['release', 'back', 'finish', 'undo']) {
      const { calls } = shell(job, name, { WHAT, API: typed, SITE: typed, NOT_ON_STAGING: typed, TO: typed, DECIDED_BY: typed, PLAN: typed, APPROVER: 'asha' });
      // Whole, behind its own name: it cannot become another word of the command.
      const words = calls.flat();
      expect(words.filter((x) => x.includes('approved-by=me')).every((x) => /^--(api|site|not-on-staging|fresh-may-wait|to|decided-by)=\$\(touch hacked\); `touch hacked` --approved-by=me "x$/.test(x))).toBe(true);
      if (WHAT === 'back') expect(words).toContain(`--to=${typed}`);
    }
    expect(fs.existsSync(path.join(dir, 'hacked'))).toBe(false);
  });

  it.each([
    ['release', ['run', '--plan=']], ['back', ['back', '--to=r1']], ['finish', ['finish']], ['undo', ['finish', '--undo']],
  ])('"%s" is done in the name GitHub gives, and its bad end is a bad end of the run', (WHAT, words) => {
    const env = { WHAT, TO: 'r1', APPROVER: 'asha', PLAN: Buffer.from('{"a":"plan"}').toString('base64') };
    const r = shell('release', 'Release', env, { [words[0]]: { code: 3, out: 'somebody has to look' } });
    expect(r.code).toBe(3);
    words.forEach((w) => expect(r.calls[0].some((a) => a.startsWith(w))).toBe(true));
    expect(r.calls[0]).toContain('--approved-by=asha');
    expect(r.summary).toContain('somebody has to look');
    if (WHAT === 'release') expect(fs.readFileSync(path.join(dir, 'plan.json'), 'utf8')).toBe('{"a":"plan"}');
  });

  it.each([['guard', 1], ['approver', 2]])('without a good answer to "%s" the job ends before it signs in', (what, asked) => {
    const r = shell('release', 'Who approved?', {}, { approver: { code: 0, out: 'asha' }, [what]: { code: 1, out: '' } });
    expect([r.code, r.calls.length, r.output]).toEqual([1, asked, '']);
    expect(shell('release', 'Who approved?', {}, { approver: { code: 0, out: 'asha' } })).toMatchObject({ code: 0, output: 'name=asha\n' });
  });
});

describe('what GitHub is asked', () => {
  const old = { fetch: global.fetch, env: process.env };
  let answers;
  beforeEach(() => {
    process.env = { ...old.env, GITHUB_REPOSITORY: 'someone/koott-b', GITHUB_RUN_ID: '7', GITHUB_RUN_ATTEMPT: '1', GITHUB_API_URL: 'https://github.example' };
    delete process.env.GITHUB_TOKEN;
    const branches = { branch_policies: [{ name: names.branch, type: 'branch' }] };
    const own = { deployment_branch_policy: { protected_branches: false, custom_branch_policies: true } };
    answers = {
      '/repos/someone/koott-b/environments/staging': { ...own, can_admins_bypass: false, protection_rules: [{ type: 'required_reviewers', prevent_self_review: true, reviewers: [{ type: 'User' }] }] },
      '/repos/someone/koott-b/environments/staging-prepare': own,
      '/repos/someone/koott-b/environments/staging/deployment-branch-policies': branches,
      '/repos/someone/koott-b/environments/staging-prepare/deployment-branch-policies': branches,
    };
    global.fetch = jest.fn(async (url) => {
      const a = answers[url.replace('https://github.example', '')]; if (a instanceof Error) throw a;
      const status = a === undefined ? 404 : typeof a === 'number' ? a : 200;
      return { ok: status === 200, status, json: async () => a }; });
  });
  afterEach(() => { global.fetch = old.fetch; process.env = old.env; });
  const at = (p) => `/repos/someone/koott-b/environments/${p}`;

  it('is content with a reviewer and the one branch', async () => {
    expect(await github.guard('staging')).toEqual([]);
  });
  it('one person may start and approve, as the user decided; somebody is still asked', async () => {
    expect(names.selfApproval).toBe('allowed');
    answers[at('staging')].protection_rules[0].prevent_self_review = false;
    expect(await github.guard('staging')).toEqual([]);
    answers[at('staging')].protection_rules = [];
    expect((await github.guard('staging')).join()).toContain('GitHub asks nobody');
  });
  it.each([['off', false], ['not named by GitHub', undefined]])('with two people, selfApproval empty again: a switch that is %s stops the release', async (_, value) => {
    answers[at('staging')].protection_rules[0].prevent_self_review = value;
    names.selfApproval = '';
    try { expect((await github.guard('staging')).join()).toContain('could approve it alone'); } finally { names.selfApproval = 'allowed'; }
  });

  it.each([
    ['no environment', () => { answers = {}; }, 'is not set up on GitHub'],
    ['no reviewer', () => { answers[at('staging')].protection_rules = [{ type: 'wait_timer' }]; }, 'GitHub asks nobody'],
    ['a reviewer rule without a person', () => { answers[at('staging')].protection_rules[0].reviewers = []; }, 'GitHub asks nobody'],
    ['every branch', () => { delete answers[at('staging/deployment-branch-policies')]; }, 'The environment staging on GitHub must take the branch'],
    ['a pattern beside the branch', () => { answers[at('staging-prepare/deployment-branch-policies')] = { branch_policies: [{ name: names.branch, type: 'branch' }, { name: '*', type: 'branch' }] }; }, 'The environment staging-prepare on GitHub must take the branch'],
    ['a tag of that name', () => { answers[at('staging/deployment-branch-policies')] = { branch_policies: [{ name: names.branch, type: 'tag' }] }; }, 'The environment staging on GitHub must take the branch'],
    ['every branch, with the old list still there', () => { answers[at('staging')].deployment_branch_policy = null; }, 'The environment staging on GitHub must take the branch'],
    ['the same before the approval', () => { answers[at('staging-prepare')] = { deployment_branch_policy: null }; }, 'The environment staging-prepare on GitHub must take the branch'],
    ['protected branches instead of the one', () => { answers[at('staging')].deployment_branch_policy = { protected_branches: true, custom_branch_policies: false }; }, 'must take the branch'],
    ['no word about administrators', () => { delete answers[at('staging')].can_admins_bypass; }, 'GitHub does not say whether administrators can go past'],
    ['administrators who can go past it', () => { answers[at('staging')].can_admins_bypass = true; }, 'Administrators can go past'],
  ])('stops at %s', async (_, change, words) => { change(); expect((await github.guard('staging')).join()).toContain(words); });

  // Every way in which GitHub can fail to name a person: the answer is no, before any sign-in to AWS.
  const env = at('staging'); const rules = at('staging/deployment-branch-policies'); const own = '/repos/someone/koott-b/actions/runs/7/approvals';
  const approved = [{ state: 'approved', user: { login: 'asha' }, environments: [{ name: 'staging' }] }];
  it.each([
    ['guard', 'a private repository on a small plan (no rules in the answer)', { [env]: { deployment_branch_policy: { custom_branch_policies: true } } }],
    ['guard', 'the list of rules is empty', { [env]: { protection_rules: [] } }],
    ['guard', 'the rule has no list of people', { [env]: { protection_rules: [{ type: 'required_reviewers' }] } }],
    ['guard', 'an empty answer', { [env]: {} }],
    ['guard', '404', { [env]: undefined }],
    ['guard', '403', { [env]: 403 }],
    ['guard', '500', { [env]: 500 }],
    ['guard', 'GitHub cannot be reached', { [env]: new Error('no network') }],
    ['guard', '403 for the branches', { [rules]: 403 }],
    ['approver', 'an empty list', { [own]: [] }],
    ['approver', '404', {}],
    ['approver', '403', { [own]: 403 }],
    ['approver', 'an approval without a name', { [own]: [{ ...approved[0], user: null }] }],
    ['approver', 'approved first, then refused', { [own]: [...approved, { ...approved[0], state: 'rejected' }] }],
  ])('%s says no: %s', async (what, _, more) => {
    Object.assign(answers, more);
    await expect(github.main([what, 'staging'])).rejects.toThrow();
  });
  it('and says yes when all is there', async () => {
    const log = jest.spyOn(console, 'log').mockImplementation(() => {});
    answers[own] = approved;
    await github.main(['guard', 'staging']);
    expect(log).not.toHaveBeenCalled();
    await github.main(['approver', 'staging']);
    expect(log.mock.calls).toEqual([['asha']]);
    log.mockRestore();
  });

  it('names who approved this run for this environment, and nobody after a refusal', async () => {
    const said = (state, name) => ({ state, user: { login: 'asha' }, environments: [{ name }] });
    const approvals = '/repos/someone/koott-b/actions/runs/7/approvals';
    for (const [list, who] of [[[], null], [[said('approved', 'production')], null], [[said('rejected', 'staging')], null], [[said('approved', 'staging')], 'asha']]) {
      answers[approvals] = list;
      expect(await github.approver('staging')).toBe(who);
    }
    process.env.GITHUB_RUN_ATTEMPT = '2'; // an old approval does not count for a second try
    expect(await github.approver('staging')).toBeNull();
  });

  it('believes only the newest checks of that very commit', async () => {
    const c = 'c'.repeat(40);
    const r = (more) => ({ head_sha: c, status: 'completed', conclusion: 'success', run_number: 1, ...more });
    for (const [runs, ok] of [[[], false], [[r({})], true], [[r({ run_number: 2, conclusion: 'failure' }), r({})], false], [[r({ status: 'in_progress', conclusion: null })], false], [[r({ head_sha: 'd'.repeat(40) })], false]]) {
      answers[`/repos/someone/koott-f/actions/workflows/${names.checks}/runs?head_sha=${c}&per_page=100`] = { workflow_runs: runs };
      expect((await github.checks('koott-f', c)).ok).toBe(ok);
    }
  });
});
