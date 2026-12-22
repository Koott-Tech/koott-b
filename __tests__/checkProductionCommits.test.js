/**
 * Parallel AWS move, story 5.4, requirement 3: `npm run check:production-commits`. Each case
 * runs the command on throwaway git repos in a temp folder: a "remote" and a clone of it for
 * each production repo, and two small lists. No network, no real repo.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const { parseList } = require('../scripts/check-production-commits');

jest.setTimeout(30000);

const SCRIPT = path.join(__dirname, '..', 'scripts', 'check-production-commits.js');
const REPOS = ['koott-frontend', 'koott-backend'];
const made = [];
let root;

const git = (dir, ...args) => execFileSync('git', [
  '-C', dir, '-c', 'user.name=Test', '-c', 'user.email=test@example.test', '-c', 'commit.gpgsign=false', ...args,
], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

const remote = (name) => path.join(root, 'remotes', name);
const clone = (name) => path.join(root, name);
const listFile = (name) => path.join(root, '_bmad-output', 'initiative-frontend-consistency', 'golive', `${name}-fixes.md`);

/** A new commit on the remote's price branch; returns its short hash. */
function commit(name, subject) {
  git(remote(name), 'commit', '--quiet', '--allow-empty', '-m', subject);
  return git(remote(name), 'rev-parse', '--short=7', 'HEAD');
}

const row = (hash, verdict = 'port') => `| \`${hash}\` | 2026-10-01 | a subject | ${verdict} | a reason | 5.1 |`;

function writeList(name, start, rows) {
  fs.mkdirSync(path.dirname(listFile(name)), { recursive: true });
  fs.writeFileSync(listFile(name), [
    `- **Source:** ${name}, range \`${start}..${start}\``, '',
    '| commit | date | subject | verdict | reason | carrier |', '|---|---|---|---|---|---|', ...rows, '',
  ].join('\n'));
}

/** Runs the command as a person would; returns { code, out }. */
function cli(args = ['--root', root], env = process.env) {
  const r = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', env });
  return { code: r.status, out: r.stdout + r.stderr };
}

const forks = {};
const judged = {};

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'koott-check-commits-'));
  made.push(root);
  REPOS.forEach((name) => {
    fs.mkdirSync(remote(name), { recursive: true });
    git(remote(name), 'init', '--quiet');
    git(remote(name), 'checkout', '--quiet', '-b', 'price');
    commit(name, 'before the fork');
    forks[name] = commit(name, 'the fork');
    judged[name] = [commit(name, 'first change'), commit(name, 'second change')];
    git(root, 'clone', '--quiet', '--branch', 'price', remote(name), clone(name));
    writeList(name, forks[name], [row(judged[name][0]), row(judged[name][1], 'not needed')]);
  });
});

afterAll(() => made.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true })));

describe('check:production-commits', () => {
  test('every commit has a row: exit 0', () => {
    const { code, out } = cli();
    expect(out).toBe('koott-frontend: every commit has a row\nkoott-backend: every commit has a row\n');
    expect(code).toBe(0);
  });

  test('commits added later on the remote are fetched and listed, oldest first: exit 1', () => {
    const a = commit('koott-backend', 'a later fix');
    const b = commit('koott-backend', 'one more');
    const { code, out } = cli();
    expect(code).toBe(1);
    expect(out).toContain('koott-frontend: every commit has a row');
    expect(out).toMatch(new RegExp(`koott-backend: 2 commit\\(s\\) .*\\n  ${a} \\d{4}-\\d\\d-\\d\\d a later fix\\n  ${b} .* one more`));
  });

  test('a commit skipped in the middle, or the first one, is listed although later ones are judged', () => {
    const last = commit('koott-frontend', 'third change');
    writeList('koott-frontend', forks['koott-frontend'], [row(last)]);
    const { code, out } = cli();
    expect(code).toBe(1);
    judged['koott-frontend'].forEach((h) => expect(out).toContain(h));
    expect(out).not.toContain(last);
  });

  test('only a full row counts: not a hash in prose, in another table, or without a verdict', () => {
    const c = commit('koott-frontend', 'third change');
    fs.appendFileSync(listFile('koott-frontend'), `See \`${c}\`.\n| \`${c}\` | some/file.js | matches |\n${row(c, '')}\n`);
    const { code, out } = cli();
    expect(code).toBe(1);
    expect(out).toContain(c);
  });

  test('email addresses in a subject are not printed', () => {
    commit('koott-backend', 'Stop emailing someone@example.test');
    const { code, out } = cli();
    expect(code).toBe(1);
    expect(out).toContain('Stop emailing (email hidden)');
    expect(out).not.toContain('@');
  });

  test('it changes nothing in the production repos: same branch, commit and files', () => {
    commit('koott-frontend', 'a later fix');
    fs.writeFileSync(path.join(clone('koott-frontend'), 'draft.txt'), 'work in progress');
    const state = () => [git(clone('koott-frontend'), 'rev-parse', 'HEAD', 'price'), git(clone('koott-frontend'), 'status', '--porcelain'),
      git(clone('koott-frontend'), 'branch', '--show-current'), fs.readdirSync(clone('koott-frontend')).join()];
    const before = state();
    expect(cli().code).toBe(1);
    expect(state()).toEqual(before);
  });

  test('--lists reads the lists from another folder', () => {
    const lists = path.join(root, 'elsewhere');
    fs.renameSync(path.dirname(listFile('koott-backend')), lists);
    expect(cli().code).toBe(2);
    expect(cli(['--root', root, '--lists', lists]).code).toBe(0);
  });

  test('a GIT_DIR left by a git hook does not send it to another repo', () => {
    const c = commit('koott-backend', 'a later fix');
    const { code, out } = cli(undefined, { ...process.env, GIT_DIR: path.join(clone('koott-frontend'), '.git') });
    expect(code).toBe(1);
    expect(out).toContain(c);
  });

  describe('exit 2, never "none", when it cannot tell', () => {
    test.each([
      ['the fetch fails', () => fs.renameSync(remote('koott-backend'), `${remote('koott-backend')}-gone`), /git fetch failed/],
      ['the branch is gone', () => git(remote('koott-backend'), 'branch', '-m', 'price', 'main'), /git fetch failed/],
      ['a repo is missing', () => fs.rmSync(clone('koott-backend'), { recursive: true }), /no git repo at/],
      ['a list is missing', () => fs.rmSync(listFile('koott-backend')), /no list at/],
      ['a list has no rows', () => writeList('koott-backend', forks['koott-backend'], []), /no judged commits found/],
      ['a list has no range', () => fs.writeFileSync(listFile('koott-backend'), row(judged['koott-backend'][0])), /no "range/],
      ['the range starts at an unknown commit', () => writeList('koott-backend', 'abcdef1', [row(judged['koott-backend'][0])]), /starts at abcdef1/],
      ['a row names a commit that is not there', () => fs.appendFileSync(listFile('koott-backend'), `${row('abcdef1')}\n`), /not on origin\/price: abcdef1/],
      ['the clone does not follow price', () => {
        git(clone('koott-backend'), 'config', 'remote.origin.fetch', '+refs/heads/other:refs/remotes/origin/other');
        commit('koott-backend', 'a later fix');
      }, /did not move to what was fetched/],
    ])('%s', (_, breakIt, message) => {
      breakIt();
      const { code, out } = cli();
      expect(out).toMatch(message);
      expect(out).toContain('koott-backend: CANNOT TELL');
      expect(code).toBe(2);
    });

    test('one repo unknown and one with new commits: both are said, exit 2', () => {
      const c = commit('koott-frontend', 'a later fix');
      fs.rmSync(listFile('koott-backend'));
      const { code, out } = cli();
      expect(code).toBe(2);
      expect(out).toContain(c);
    });

    test('an unknown argument or a missing value', () => {
      expect(cli(['--rot', root]).code).toBe(2);
      expect(cli(['--root']).code).toBe(2);
    });
  });

  test('parseList reads the range start and the judged hashes', () => {
    expect(parseList(`range \`1234567..89abcde\`\n${row('aaaaaaa')}\n${row('bbbbbbb', 'already equivalent')}`))
      .toEqual({ start: '1234567', judged: ['aaaaaaa', 'bbbbbbb'] });
  });
});
