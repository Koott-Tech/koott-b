#!/usr/bin/env node
/**
 * What a release asks from GitHub (story 9.2, criteria 1 and 7). It only reads; ask() with a body is for look.js alone.
 *
 *   guard(environment)            what is wrong with the approval: []. GitHub makes an environment that
 *                                 is not there by itself, without any rule, and it stops asking for
 *                                 approvals when a repository becomes private on a small plan. Then the
 *                                 release would go out unasked, so it is looked at every time.
 *                                 For staging nobody has to be asked (names.js, free), only the branch counts
 *   approver(environment)         who approved this very run for this environment, or null. For staging, when nobody
 *                                 was asked: who started it, or that it was released automatically
 *   byItself()                    whether this run was started by a program and not by a person
 *   checks(repository, commit)    { ok, said }: the newest check run of that commit
 *
 * For the workflow, before it signs in to AWS (exit 1: stop):
 *   node deploy/release/github.js guard production        whether a person would be asked
 *   node deploy/release/github.js approver production     the name of who approved
 */
const names = require('./names');

async function ask(path, body) {
  const { env } = process;
  const res = await fetch(`${env.GITHUB_API_URL || 'https://api.github.com'}${path}`, {
    headers: { accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28', ...(env.GITHUB_TOKEN ? { authorization: `Bearer ${env.GITHUB_TOKEN}` } : {}) },
    ...(body && { method: 'POST', body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(20000),
  });
  if (res.status === 404 && !body) return null;
  if (!res.ok) throw new Error(`GitHub answered ${res.status}`);
  return body ? null : res.json();
}
/** Everything that is not surely a person: another event than the button, GitHub's own actor, none at all, or the look's own word. */
function byItself() {
  const { GITHUB_EVENT_NAME: event, GITHUB_ACTOR: actor, GITHUB_TRIGGERING_ACTOR: again, BY_ITSELF } = process.env;
  return BY_ITSELF === 'true' || event !== 'workflow_dispatch' || [actor, again].some((who) => !who || who.endsWith('[bot]'));
}
const asks = (environment) => !names.free.includes(environment);
const here = () => `/repos/${process.env.GITHUB_REPOSITORY}`;

/** What is wrong with the approval of an environment that has to ask a person. */
function askedFirst(environment, found) {
  const out = [];
  if (byItself()) out.push(`This run was not started by a person, and a release to ${environment} is.`);
  const rules = (found.protection_rules || []).filter((r) => r.type === 'required_reviewers');
  if (!rules.flatMap((r) => r.reviewers || []).length) out.push(`GitHub asks nobody before a release to ${environment}: the environment has no required reviewer. On the smaller plans GitHub offers that only while the repository is public.`);
  if (!rules.every((r) => r.prevent_self_review === true) && names.selfApproval !== 'allowed') out.push(`Whoever starts a release to ${environment} could approve it alone. Switch on "Prevent self-review" for the environment, or decide otherwise in deploy/release/names.js (selfApproval).`);
  if (found.can_admins_bypass === undefined) out.push(`GitHub does not say whether administrators can go past the approval of ${environment}. Then nobody can be sure that a person is asked. If the switch is off and GitHub no longer names it, deploy/release/github.js has to be changed.`);
  else if (found.can_admins_bypass !== false) out.push(`Administrators can go past the approval of ${environment}. Switch off "Allow administrators to bypass" for the environment.`);
  return out;
}

async function guard(environment) {
  const read = (name) => ask(`${here()}/environments/${encodeURIComponent(name)}`);
  const found = await read(environment);
  if (!found) return [`The environment ${environment} is not set up on GitHub${asks(environment) ? ', so nobody would be asked' : ''}.`];
  const out = asks(environment) ? askedFirst(environment, found) : [];
  // Whoever may push any branch could otherwise change the release itself there and sign in with it.
  for (const name of [environment, `${environment}-prepare`]) {
    const own = name === environment ? found : await read(name);
    const list = await ask(`${here()}/environments/${encodeURIComponent(name)}/deployment-branch-policies`);
    const taken = list?.branch_policies || [];
    // The list stays when somebody switches back to "every branch": only the switch says that it counts.
    if (own?.deployment_branch_policy?.custom_branch_policies !== true || taken.length !== 1 || taken[0].name !== names.branch || taken[0].type !== 'branch') out.push(`The environment ${name} on GitHub must take the branch ${names.branch} and no other branch or tag.`);
  }
  return out;
}

/** Whoever started it, in the words of the record. No approval: nobody was asked. */
const startedBy = () => (byItself() ? 'nobody (released automatically)' : `${process.env.GITHUB_TRIGGERING_ACTOR} (started it by hand)`);

async function approver(environment) {
  // GitHub does not say whether a second attempt asks again, and the first approval would still be listed.
  if (Number(process.env.GITHUB_RUN_ATTEMPT || 1) > 1) return null;
  const list = await ask(`${here()}/actions/runs/${encodeURIComponent(process.env.GITHUB_RUN_ID)}/approvals`);
  const mine = (list || []).filter((a) => (a.environments || []).some((e) => e.name === environment));
  if (!mine.length && !asks(environment)) return startedBy();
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

module.exports = { ask, guard, approver, byItself, checks, main };

async function main([what, environment]) {
  if (!['guard', 'approver'].includes(what) || !environment) throw new Error('Say: guard <environment>, or approver <environment>.');
  if (what === 'guard') {
    const wrong = await guard(environment);
    if (wrong.length) throw new Error(wrong.join('\n'));
    return;
  }
  const name = await approver(environment);
  if (!name) throw new Error(`Nobody approved this run for ${environment}. A run is never repeated: start a new one.`);
  console.log(name);
}
if (require.main === module) main(process.argv.slice(2)).catch((err) => { console.error(err.message); process.exitCode = 1; });
