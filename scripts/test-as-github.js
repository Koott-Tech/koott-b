#!/usr/bin/env node
/**
 * The backend tests here, as GitHub runs them: its settings, its command, its clock (UTC). Settings and
 * command are read from the workflow file, so the two cannot drift apart. A shell's own settings stay out.
 *
 *   npm run test:as-github                                     all tests, as GitHub
 *   npm run test:as-github -- __tests__/packageRefunds.test.js  only these; any option of jest goes on too
 *
 * Not the same: the machine (macOS has other files, ports and speed than ubuntu), and a .env in this folder.
 */
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const WORKFLOW = '.github/workflows/hari-dev-ci.yml';
const STEP = 'Backend tests with coverage (npm test)';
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

/** { env, command, node } of the step that runs the tests, from the workflow's text. */
function asGithub(text) {
  const lines = text.split('\n');
  const find = (what, rx) => {
    const found = lines.flatMap((l, i) => (rx.test(l) ? [i] : []));
    if (found.length !== 1) throw new Error(`${WORKFLOW}: ${what} is there ${found.length} times, not once`);
    return found[0];
  };
  const env = settings(under(lines, find('the block of settings', /^env:\s*$/)));
  if (lines.some((l) => /^ {4}env:/.test(l))) throw new Error(`${WORKFLOW}: a job has settings of its own, and this script does not read them yet`);
  const step = under(lines, find(`the step "${STEP}"`, new RegExp(`^\\s+- name: ${STEP.replace(/[()]/g, '\\$&')}\\s*$`)));
  const own = step.findIndex((l) => /^\s+env:\s*$/.test(l));
  if (own >= 0) Object.assign(env, settings(under(step, own)));
  const run = step.map((l) => /^\s+run:\s+(npm test(?:\s+[\w./=-]+)*)\s*$/.exec(l)).filter(Boolean);
  if (run.length !== 1) throw new Error(`${WORKFLOW}: the step "${STEP}" does not run one plain "npm test"`);
  const node = /^\s+node-version:\s*'?(\d+)/m.exec(text);
  return { env, command: run[0][1].split(/\s+/), node: node && node[1] };
}

const readWorkflow = () => asGithub(fs.readFileSync(path.join(ROOT, WORKFLOW), 'utf8'));

function main(extra) {
  const { env, command, node } = readWorkflow();
  if (node !== process.versions.node.split('.')[0]) console.warn(`GitHub uses Node ${node}, this is ${process.version}`);
  if (fs.existsSync(path.join(ROOT, '.env'))) console.warn('There is a .env in this folder; GitHub has none');
  const [program, ...rest] = command;
  const args = [...rest, ...(extra.length && !rest.includes('--') ? ['--'] : []), ...extra];
  const machine = Object.fromEntries(OF_THE_MACHINE.filter((k) => process.env[k] !== undefined).map((k) => [k, process.env[k]]));
  const r = spawnSync(program, args, { cwd: ROOT, stdio: 'inherit', env: { ...machine, TZ: 'UTC', ...env } });
  if (r.error) console.error(r.error.message);
  return r.status ?? 1;
}

module.exports = { asGithub, readWorkflow, WORKFLOW };
if (require.main === module) process.exitCode = main(process.argv.slice(2));
