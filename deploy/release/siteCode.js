/**
 * Code of koott-f that a release runs: its list of settings and its build script (story 9.2).
 *
 * Never from the checkout, whose newest commit nobody approved: from the one commit that goes out,
 * taken out of git into a folder of its own. And never in this process, which may hold the sign-in to
 * AWS: a program of its own gets only what it is given here.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const { pathToFileURL } = require('url');
const { Refused } = require('./record');

/** What a program needs to find its tools, and Docker. Named one by one: no AWS_*, no GITHUB_* or ACTIONS_*, no setting. */
const TOOLS = ['PATH', 'HOME', 'TMPDIR', 'LANG', 'DOCKER_HOST', 'DOCKER_CONTEXT'];
const smallEnv = () => Object.fromEntries(TOOLS.filter((k) => process.env[k]).map((k) => [k, process.env[k]]));

/** fn(folder): a small repository that holds deploy/release of that commit as files, and the rest in git. */
function withSiteCode(repo, commit, fn) {
  if (!/^[0-9a-f]{40}$/.test(commit || '')) throw new Error('The site\'s code is taken from a whole commit name only.');
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'koott-f-code-'));
  const git = (...args) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], { stdio: ['ignore', 'ignore', 'pipe'], env: smallEnv() });
  try {
    try {
      git('clone', '--quiet', '--shared', '--no-checkout', repo, folder);
      git('-C', folder, 'checkout', '--quiet', commit, '--', 'deploy/release');
    } catch (_) { throw new Refused(`koott-f has no deploy/release at ${commit.slice(0, 7)}, so nobody can say which settings it needs.`); }
    return fn(folder);
  } finally { fs.rmSync(folder, { recursive: true, force: true }); }
}

const ASK = `
let text = '';
for await (const part of process.stdin) text += part;
const { file, environment, run, build } = JSON.parse(text);
const { SETTINGS, problems } = await import(file);
const known = build && Object.fromEntries(SETTINGS.filter((s) => s.when === 'build').map((s) => [s.name, build[s.name] || '']));
process.stdout.write('\\n' + JSON.stringify({ settings: SETTINGS, built: known, problems: { run: problems(environment, 'run', run), build: known ? problems(environment, 'build', known) : [] } }));`;

/**
 * What the site itself says about its settings, at that commit:
 *   settings   its list      built      the build settings among `build`, each with its value; null without
 *   problems   { run, build }: what is wrong with these values
 * The values go in over stdin, so none stands in a command line.
 */
function askSite({ repo, commit, environment, run, build = null }) {
  return withSiteCode(repo, commit, (folder) => {
    const file = pathToFileURL(path.join(folder, 'deploy/release/settings.mjs')).href;
    const r = spawnSync(process.execPath, ['--input-type=module', '--eval', ASK], { input: JSON.stringify({ file, environment, run, build }), encoding: 'utf8', timeout: 60000, env: smallEnv(), cwd: folder });
    // Its own words are not repeated: they could hold a value.
    if (r.status !== 0) throw new Refused(`The site's list of settings at ${commit.slice(0, 7)} could not be read.`);
    return JSON.parse(r.stdout.slice(r.stdout.lastIndexOf('\n') + 1));
  });
}

module.exports = { withSiteCode, askSite, smallEnv };
