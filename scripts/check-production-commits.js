#!/usr/bin/env node
/**
 * `npm run check:production-commits` (parallel AWS move, story 5.4): which production commits
 * has nobody judged yet? Production is koott-frontend and koott-backend, branch `price`; every
 * commit there since the fork needs a row (port, already equivalent, not needed) in
 * koott-frontend-fixes.md or koott-backend-fixes.md.
 *
 *   node scripts/check-production-commits.js
 *     --root <dir>    the folder that holds both production repos; default: beside koott-b
 *     --lists <dir>   the folder that holds both lists; default:
 *                     <root>/_bmad-output/initiative-frontend-consistency/golive
 *
 * Exit codes:
 *   0   every commit on origin/price has a row
 *   1   some commits have no row; each is printed, oldest first
 *   2   it cannot tell (fetch failed, a repo or list is missing, no rows, a row that is not on
 *       origin/price); never read this as "none"
 *
 * The lists are the only record. A commit is judged when the first cell of a table row is its
 * hash in backticks, the second its date, and another cell is one of the three verdicts. The
 * start of the search is the first hash of the list's "range `start..end`", which never moves.
 *
 * In the production repos it only runs `git fetch origin price` and reads history: no checkout,
 * merge or pull, and no file in their working folders changes.
 */
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const BRANCH = 'price';
const REPOS = Object.freeze([
  { name: 'koott-frontend', list: 'koott-frontend-fixes.md' },
  { name: 'koott-backend', list: 'koott-backend-fixes.md' },
]);
const DEFAULT_ROOT = path.join(__dirname, '..', '..');
const LISTS_DIR = path.join('_bmad-output', 'initiative-frontend-consistency', 'golive');
const VERDICTS = ['port', 'already equivalent', 'not needed'];
const FETCH_TIMEOUT_MS = 120000;

const HASH_CELL = /^`([0-9a-f]{7,40})`$/;
const DATE_CELL = /^\d{4}-\d{2}-\d{2}$/;
const RANGE = /range `([0-9a-f]{7,40})\.\.[0-9a-f]{7,40}`/;

/** The start of the range and the judged hashes in a list's text. Throws when either is missing. */
function parseList(text) {
  const range = RANGE.exec(text);
  if (!range) throw new Error('the list has no "range `start..end`" line');
  const judged = [];
  text.split(/\r?\n/).forEach((line) => {
    if (!line.trim().startsWith('|')) return;
    const cells = line.split('|').slice(1).map((c) => c.trim());
    const hash = HASH_CELL.exec(cells[0]);
    if (hash && DATE_CELL.test(cells[1]) && cells.slice(2).some((c) => VERDICTS.includes(c))) judged.push(hash[1]);
  });
  if (!judged.length) throw new Error('no judged commits found in the list');
  return { start: range[1], judged };
}

/** The environment without GIT_* (a git hook sets GIT_DIR, which would point git at another repo). */
function gitEnv() {
  const kept = Object.entries(process.env).filter(([k]) => !/^GIT_(DIR|WORK_TREE|INDEX_FILE|COMMON_DIR|OBJECT_DIRECTORY|NAMESPACE|PREFIX)$/.test(k));
  return { ...Object.fromEntries(kept), GIT_TERMINAL_PROMPT: '0' }; // fail instead of asking for a password
}

function git(dir, args, options = {}) {
  try {
    return execFileSync('git', ['-C', dir, ...args], {
      encoding: 'utf8', env: gitEnv(), stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024, ...options,
    }).trim();
  } catch (err) {
    const why = String(err.stderr || err.message).trim().split('\n')[0];
    throw new Error(`git ${args[0]} failed: ${why}`);
  }
}

/** For printing: no email address, no control characters. */
const printable = (text) => text
  // eslint-disable-next-line no-control-regex
  .replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ')
  .replace(/[^\s@<>()]+@[^\s@<>()]+/g, '(email hidden)');

/** Commits on origin/price with no row in the list, oldest first: [{ hash, date, subject }]. */
function unjudgedCommits({ repoDir, listFile }) {
  if (!fs.existsSync(path.join(repoDir, '.git'))) throw new Error(`no git repo at ${repoDir}`);
  if (!fs.existsSync(listFile)) throw new Error(`no list at ${listFile}`);
  const { start, judged } = parseList(fs.readFileSync(listFile, 'utf8'));

  git(repoDir, ['fetch', 'origin', BRANCH], { timeout: FETCH_TIMEOUT_MS });
  const ref = `refs/remotes/origin/${BRANCH}`;
  const tip = git(repoDir, ['rev-parse', '--verify', '--quiet', 'FETCH_HEAD^{commit}']);
  if (git(repoDir, ['rev-parse', '--verify', `${ref}^{commit}`]) !== tip) {
    throw new Error(`origin/${BRANCH} did not move to what was fetched`);
  }

  try {
    git(repoDir, ['merge-base', '--is-ancestor', `${start}^{commit}`, tip]);
  } catch (_) {
    throw new Error(`the list starts at ${start}, which is not in the history of origin/${BRANCH}`);
  }
  const log = git(repoDir, ['log', '--reverse', '--topo-order', '--date=short', '--format=%H%x1f%ad%x1f%s', `${start}..${tip}`]);
  const commits = log ? log.split('\n').map((line) => {
    const [hash, date, subject] = line.split('\x1f');
    return { hash, date, subject };
  }) : [];

  const strays = judged.filter((h) => !commits.some((c) => c.hash.startsWith(h)));
  if (strays.length) throw new Error(`the list has rows for commits not on origin/${BRANCH}: ${strays.join(', ')}`);
  return commits.filter((c) => !judged.some((h) => c.hash.startsWith(h)));
}

function parseArgs(argv) {
  const args = { root: DEFAULT_ROOT, lists: null };
  for (let i = 0; i < argv.length; i += 2) {
    const name = { '--root': 'root', '--lists': 'lists' }[argv[i]];
    if (!name) throw new Error(`unknown argument ${argv[i]}`);
    if (!argv[i + 1]) throw new Error(`${argv[i]} needs a folder`);
    args[name] = path.resolve(argv[i + 1]);
  }
  return { root: args.root, lists: args.lists || path.join(args.root, LISTS_DIR) };
}

/** Checks both repos, prints what it finds and returns the exit code. */
function run(argv, print = console.log) {
  let args;
  try {
    args = parseArgs(argv);
  } catch (err) {
    print(`CANNOT TELL: ${err.message}`);
    return 2;
  }
  let found = 0;
  let unknown = 0;
  REPOS.forEach(({ name, list }) => {
    try {
      const commits = unjudgedCommits({ repoDir: path.join(args.root, name), listFile: path.join(args.lists, list) });
      found += commits.length;
      print(commits.length ? `${name}: ${commits.length} commit(s) with no row in ${list}` : `${name}: every commit has a row`);
      commits.forEach((c) => print(`  ${c.hash.slice(0, 7)} ${c.date} ${printable(c.subject)}`));
    } catch (err) {
      unknown += 1;
      print(`${name}: CANNOT TELL: ${printable(err.message)}`);
    }
  });
  if (unknown) return 2;
  return found ? 1 : 0;
}

module.exports = { parseList, unjudgedCommits, run };

if (require.main === module) {
  try {
    process.exitCode = run(process.argv.slice(2));
  } catch (err) {
    console.log(`CANNOT TELL: ${err.message}`);
    process.exitCode = 2;
  }
}
