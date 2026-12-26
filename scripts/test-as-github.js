#!/usr/bin/env node
/**
 * The backend tests here, as GitHub runs them: its settings, its command, its clock (UTC). Settings and
 * command are read from the workflow file, so the two cannot drift apart. A shell's own settings stay out.
 *
 *   npm run test:as-github                                     all tests, as GitHub: with coverage, then those that measure time
 *   npm run test:as-github -- __tests__/packageRefunds.test.js  only these, with coverage; any option of jest goes on too
 *
 * A test that measures time is run by GitHub without coverage: npm run test:timing. Named here it is an
 * error, because the step with coverage leaves it out and would be green without having run it.
 *
 * Not the same: the machine (macOS has other files, ports and speed than ubuntu), and a .env in this folder.
 */
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const WORKFLOW = '.github/workflows/hari-dev-ci.yml';
const STEP = 'Backend tests with coverage (npm test)';
const TIMED_STEP = 'Tests that measure time (npm run test:timing)';
// What a program needs of the machine; nothing else of the shell goes on.
const OF_THE_MACHINE = ['PATH', 'HOME', 'USER', 'LANG', 'TMPDIR', 'SHELL', 'TERM'];

const isNothing = (line) => /^\s*(#.*)?$/.test(line);
/** The lines under `line`, up to the next one that stands as far left as it. */
function under(lines, at) {
  const depth = lines[at].search(/\S/);
  const end = lines.findIndex((l, i) => i > at && !isNothing(l) && l.search(/\S/) <= depth);
  return lines.slice(at + 1, end < 0 ? undefined : end);
}
/** NAME: value lines. Only the simple ones the workflow uses: anything else is an error, never a guess. */
function settings(lines) {
  return Object.fromEntries(lines.filter((l) => !isNothing(l)).map((line) => {
    const m = /^\s+([A-Z][A-Z0-9_]*):\s+(?:'([^']*)'|"([^"\\]*)"|([^\s'"{}[\]&*!|>%@`#][^\s#]*))\s*(?:#.*)?$/.exec(line);
    if (!m || line.includes('${{')) throw new Error(`${WORKFLOW}: this line of the settings cannot be read here: ${line.trim()}`);
    return [m[1], m[2] ?? m[3] ?? m[4]];
  }));
}

/** { env, command, node } of a step that runs tests, from the workflow's text. */
function asGithub(text, name = STEP) {
  const lines = text.split('\n');
  const find = (what, rx) => {
    const found = lines.flatMap((l, i) => (rx.test(l) ? [i] : []));
    if (found.length !== 1) throw new Error(`${WORKFLOW}: ${what} is there ${found.length} times, not once`);
    return found[0];
  };
  const env = settings(under(lines, find('the block of settings', /^env:\s*$/)));
  if (lines.some((l) => /^ {4}env:/.test(l))) throw new Error(`${WORKFLOW}: a job has settings of its own, and this script does not read them yet`);
  const step = under(lines, find(`the step "${name}"`, new RegExp(`^\\s+- name: ${name.replace(/[()]/g, '\\$&')}\\s*$`)));
  const own = step.findIndex((l) => /^\s+env:\s*$/.test(l));
  if (own >= 0) Object.assign(env, settings(under(step, own)));
  const run = step.map((l) => /^\s+run:\s+(npm run test:[\w-]+(?:\s+[\w./=-]+)*)\s*$/.exec(l)).filter(Boolean);
  if (run.length !== 1) throw new Error(`${WORKFLOW}: the step "${name}" does not run one plain "npm run test:…"`);
  const node = /^\s+node-version:\s*'?(\d+)/m.exec(text);
  return { env, command: run[0][1].split(/\s+/), node: node && node[1] };
}

const readWorkflow = (name) => asGithub(fs.readFileSync(path.join(ROOT, WORKFLOW), 'utf8'), name);
/** The files of the step for time, by the script that runs it. */
const timedFiles = () => require('../package.json').scripts['test:timing'].match(/__tests__\S+/g);

function run({ env, command }, extra = []) {
  const [program, ...rest] = command;
  const args = [...rest, ...(extra.length && !rest.includes('--') ? ['--'] : []), ...extra];
  const machine = Object.fromEntries(OF_THE_MACHINE.filter((k) => process.env[k] !== undefined).map((k) => [k, process.env[k]]));
  const r = spawnSync(program, args, { cwd: ROOT, stdio: 'inherit', env: { ...machine, TZ: 'UTC', ...env } });
  if (r.error) console.error(r.error.message);
  return r.status ?? 1;
}

function main(extra) {
  const covered = readWorkflow();
  const timed = timedFiles().filter((f) => extra.some((e) => path.basename(e) === path.basename(f)));
  if (timed.length) { console.error(`GitHub runs these without coverage: npm run test:timing. Nothing was run. ${timed.join(' ')}`); return 1; }
  if (covered.node !== process.versions.node.split('.')[0]) console.warn(`GitHub uses Node ${covered.node}, this is ${process.version}`);
  if (fs.existsSync(path.join(ROOT, '.env'))) console.warn('There is a .env in this folder; GitHub has none');
  return run(covered, extra) || (extra.length ? 0 : run(readWorkflow(TIMED_STEP)));
}

module.exports = { asGithub, readWorkflow, main, WORKFLOW, TIMED_STEP };
if (require.main === module) process.exitCode = main(process.argv.slice(2));
