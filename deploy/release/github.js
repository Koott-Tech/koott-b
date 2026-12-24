#!/usr/bin/env node
/**
 * What a release asks from GitHub (story 9.2, criteria 1 and 7). It only reads.
 *
 *   guard(environment)            what is wrong with the approval: []. GitHub makes an environment that
 *                                 is not there by itself, without any rule, and it stops asking for
 *                                 approvals when a repository becomes private on a small plan. Then the
 *                                 release would go out unasked, so it is looked at every time
 *   approver(environment)         who approved this very run for this environment, or null
 *   checks(repository, commit)    { ok, said }: the newest check run of that commit
 *
 *   node deploy/release/github.js approver production     the name, for the workflow. Exit 1: nobody
 */
const names = require('./names');

async function ask(path) {
  const { env } = process;
  const res = await fetch(`${env.GITHUB_API_URL || 'https://api.github.com'}${path}`, {
    headers: { accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28', ...(env.GITHUB_TOKEN ? { authorization: `Bearer ${env.GITHUB_TOKEN}` } : {}) },
    signal: AbortSignal.timeout(20000),
  });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`GitHub answered ${res.status}`);
  return res.json();
}
const here = () => `/repos/${process.env.GITHUB_REPOSITORY}`;

async function guard(environment) {
  const found = await ask(`${here()}/environments/${encodeURIComponent(environment)}`);
  if (!found) return [`The environment ${environment} is not set up on GitHub, so nobody would be asked.`];
  const out = [];
  const people = (found.protection_rules || []).filter((r) => r.type === 'required_reviewers').flatMap((r) => r.reviewers || []);
  if (!people.length) out.push(`GitHub asks nobody before a release to ${environment}: the environment has no required reviewer. On the smaller plans GitHub offers that only while the repository is public.`);
  // Whoever may push any branch could otherwise change the release itself there and sign in with it.
  for (const name of [environment, `${environment}-prepare`]) {
    const list = await ask(`${here()}/environments/${encodeURIComponent(name)}/deployment-branch-policies`);
    const taken = (list?.branch_policies || []).map((p) => p.name);
    if (taken.length !== 1 || taken[0] !== names.branch) out.push(`The environment ${name} on GitHub must take the branch ${names.branch} and no other.`);
  }
  return out;
}

async function approver(environment) {
  // GitHub does not say whether a second attempt asks again, and the first approval would still be listed.
  if (Number(process.env.GITHUB_RUN_ATTEMPT || 1) > 1) return null;
  const list = await ask(`${here()}/actions/runs/${encodeURIComponent(process.env.GITHUB_RUN_ID)}/approvals`);
  const mine = (list || []).filter((a) => (a.environments || []).some((e) => e.name === environment));
  return mine.length && mine.every((a) => a.state === 'approved') ? mine.at(-1).user?.login || null : null;
}

async function checks(repository, commit) {
  const owner = String(process.env.GITHUB_REPOSITORY).split('/')[0];
  const found = await ask(`/repos/${owner}/${repository}/actions/workflows/${names.checks}/runs?head_sha=${commit}&per_page=100`);
  const newest = (found?.workflow_runs || []).filter((r) => r.head_sha === commit).sort((a, b) => b.run_number - a.run_number)[0];
  if (!newest) return { ok: false, said: 'GitHub never checked this commit' };
  if (newest.status !== 'completed') return { ok: false, said: 'the checks still run' };
  return { ok: newest.conclusion === 'success', said: newest.conclusion === 'success' ? `checks green on GitHub (run ${newest.run_number})` : `the checks ended with "${newest.conclusion}"` };
}

module.exports = { guard, approver, checks };

if (require.main === module) {
  const [what, environment] = process.argv.slice(2);
  (what === 'approver' && environment ? approver(environment) : Promise.reject(new Error('Say: approver <environment>'))).then((name) => {
    if (!name) throw new Error(`Nobody approved this run for ${environment}. A run is never repeated: start a new one.`);
    console.log(name);
  }).catch((err) => { console.error(err.message); process.exitCode = 1; });
}
