#!/usr/bin/env node
/**
 * The beta releases itself: is there a new pair for it, and may it go out now? (.github/workflows/beta.yml)
 *
 *   node deploy/release/look.js            looks, and starts the workflow Release for staging when there is something to do
 *   node deploy/release/look.js --dry-run  only says what it would do
 *
 * It knows only what GitHub shows everybody: the two branches, their checks and the runs of the workflow Release. No
 * sign-in to AWS and no waiting: what is not ready now is seen by the next look. A pair is the newest commit of `staging`
 * in both repositories. It is started when all of this is true:
 *   - no run of Release ever had this pair for staging, however that ended. So one that failed is never tried again by
 *     itself, and after a `back` the pair that somebody left does not return
 *   - the checks of both commits are green
 *   - no release to staging runs or waits
 *   - the last one that changed something ended by itself: nothing was cut off, and nobody has to decide
 * What it cannot see counts as no. The plan looks at the release's own records after that, and refuses once more.
 */
const fs = require('fs');
const names = require('./names');
const { ask, checks } = require('./github');

const FLOW = 'release.yml';
const JOB = 'The release';
/** The steps of release.yml by which a run says how it ended. __tests__/releaseLook.test.js holds the names against the file. */
const STEP = { does: 'Release', refused: 'Refused, nothing was changed', back: 'The previous version runs' };
const HEX = '[0-9a-f]{40}';
const PAIR = new RegExp(`koott-b (${HEX}), koott-f (${HEX})`);
const pairText = (p) => `koott-b ${p.api}, koott-f ${p.site}`;
const short = (p) => `koott-b ${p.api.slice(0, 7)}, koott-f ${p.site.slice(0, 7)}`;
/** The run-name of release.yml begins "release to staging: …". A run from before that name could only go to staging. */
const isStaging = (run) => { const to = /^\S+ to (\S+?)(:|$)/.exec(run.display_title || '')?.[1]; return !to || to === 'staging'; };
const numbered = (run) => `run ${run.run_number}`;
const sleepFor = (ms) => new Promise((r) => { setTimeout(r, ms); });

const here = () => `/repos/${process.env.GITHUB_REPOSITORY}`;
const runsNow = async () => {
  const found = await ask(`${here()}/actions/workflows/${FLOW}/runs?branch=${names.branch}&per_page=100`);
  if (!Array.isArray(found?.workflow_runs)) throw new Error('GitHub did not show the runs of Release');
  return found.workflow_runs.filter(isStaging).sort((a, b) => b.run_number - a.run_number);
};

/** → { pair, why }: `why` null when it is to be started. */
async function look() {
  const owner = String(process.env.GITHUB_REPOSITORY).split('/')[0];
  const pair = {};
  for (const [app, repository] of Object.entries(names.repositories)) {
    pair[app] = (await ask(`/repos/${owner}/${repository}/branches/${names.branch}`))?.commit?.sha;
    if (!new RegExp(`^${HEX}$`).test(pair[app] || '')) return { pair: null, why: `GitHub does not show the branch ${names.branch} of ${repository}.` };
  }
  const no = (why) => ({ pair, why });
  const runs = await runsNow();

  const kept = new Map();
  const jobOf = async (run) => {
    if (!kept.has(run.id)) kept.set(run.id, ((await ask(`${here()}/actions/runs/${run.id}/jobs?per_page=100`))?.jobs || []).find((j) => j.name.startsWith(JOB)));
    return kept.get(run.id);
  };
  // The pair stands in the run's name when it was given, and in the job's name when the plan chose it.
  const had = async (run) => PAIR.exec(run.display_title || '')?.[0] || PAIR.exec((await jobOf(run))?.name || '')?.[0];
  for (const run of runs) {
    if (await had(run) !== pairText(pair)) continue;
    if (run.status !== 'completed') return no(`${short(pair)}: ${numbered(run)} is at it (${run.status}).`);
    return no(run.conclusion === 'success' ? `Nothing new: ${short(pair)} went out in ${numbered(run)}.`
      : `${short(pair)} was tried in ${numbered(run)} and ended with "${run.conclusion}". It is not tried again by itself. To try it once more: start Release by hand, for staging. A new commit goes out by itself.`);
  }
  const open = runs.find((r) => r.status !== 'completed');
  if (open) return no(`Another release to the beta runs or waits (${numbered(open)}, ${open.status}).`);
  for (const [app, repository] of Object.entries(names.repositories)) {
    const { ok, said } = await checks(repository, pair[app]);
    if (!ok) return no(`The commit ${pair[app].slice(0, 7)} of ${repository} is not ready: ${said}.`);
  }
  for (const run of runs) {
    const steps = (await jobOf(run))?.steps || [];
    const ended = (name) => steps.find((s) => s.name === name)?.conclusion;
    const does = steps.find((s) => s.name === STEP.does);
    // Never begun, or refused before the first change: the one before it says how things are.
    if (!does || does.conclusion === 'skipped' || does.status === 'queued' || ended(STEP.refused) === 'success') continue;
    if (does.conclusion === 'success' || ended(STEP.back) === 'success') break;
    return no(`The last release to the beta (${numbered(run)}) was cut off, or somebody has to decide. Its last lines say what to do: start Release by hand with finish, undo or back, or with a corrected release.`);
  }
  return { pair, why: null };
}

/** Starts it, and stays until GitHub lists it: else the next look could start the same pair once more. */
async function start(pair, sleep) {
  await ask(`${here()}/actions/workflows/${FLOW}/dispatches`, { ref: names.branch, inputs: { environment: 'staging', what: 'release', api: pair.api, site: pair.site, by_itself: 'true' } });
  for (let i = 0; i < 20; i += 1) {
    const run = (await runsNow()).find((r) => PAIR.exec(r.display_title || '')?.[0] === pairText(pair));
    if (run) return numbered(run);
    await sleep(3000);
  }
  throw new Error('Release was started, but GitHub does not list the run yet. Look at the workflow Release');
}

async function main(argv, { say = console.log, sleep = sleepFor } = {}) {
  const tell = (line) => { say(line); if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${line}\n`); };
  let found;
  try { found = await look(); } catch (err) { tell(`Nothing was done: ${err.message}. The next look tries again.`); return; }
  if (found.why) { tell(`Nothing was done. ${found.why}`); return; }
  if (argv.includes('--dry-run')) { tell(`It would release ${short(found.pair)} to the beta.`); return; }
  tell(`${short(found.pair)} goes to the beta by itself: ${await start(found.pair, sleep)} of the workflow Release.`);
}

module.exports = { main, look, FLOW, JOB, STEP, PAIR };
if (require.main === module) main(process.argv.slice(2)).catch((err) => { console.error(err.message); process.exitCode = 1; });
