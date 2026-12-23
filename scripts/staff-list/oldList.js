/**
 * The staff list that used to stand in the code (story 5.11), read out of git into memory. It holds
 * real people: it is never written to disk and never printed, and no error here quotes the file.
 *
 *   readList({ repo, file, commit })   { commit, people: [{ employeeId, name, email, designation, location }], sample }
 *     commit   a commit that holds the list; without it, the last one in the history of HEAD that does
 *     sample   the person koott-f's new certificate used to start with, { name, employeeId, emails }, or null
 */
const { execFileSync } = require('child_process');

const KOOTT_B_FILE = 'controllers/financeController.js';
const KOOTT_F_FILE = 'src/lib/salaryCertificate.js';
const START = 'DEFAULT_SALARY_EMPLOYEES = [';
const SAMPLE_START = 'createDefaultSalaryCertificateData =';

/** The environment without GIT_* (a git hook sets GIT_DIR, which would point git at another repo). */
const gitEnv = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));

/** What git answers, as bytes. An error names the command only: git can quote what it read. */
function git(repo, args, options = {}) {
  try {
    return execFileSync('git', ['-C', repo, ...args], { env: gitEnv(), stdio: ['pipe', 'pipe', 'pipe'], maxBuffer: 1024 * 1024 * 1024, ...options });
  } catch (err) {
    throw new Error(`git ${args[0]} failed in ${repo} (${err.status ?? err.code})`);
  }
}

/** The fields of one object literal whose values are plain texts. */
function fieldsOf(source) {
  const out = {};
  for (const [, key, single, double] of source.matchAll(/(\w+):\s*(?:'((?:[^'\\]|\\.)*)'|"((?:[^"\\]|\\.)*)")/g)) out[key] = (single ?? double).replace(/\\(.)/g, '$1').trim();
  return out;
}

/** The people in a file's text, or null when it holds no list. */
function parseList(text) {
  const from = text.indexOf(START);
  if (from < 0) return null;
  const block = text.slice(from + START.length, text.indexOf('\n]', from));
  const people = [...block.matchAll(/\{([^{}]*)\}/g)].map(([, source]) => {
    const f = fieldsOf(source);
    return { employeeId: f.employeeId || f.employee_id || '', name: f.name || '', email: f.email || '', designation: f.designation || '', location: f.location || '' };
  });
  if (!people.length || people.length !== block.split('{').length - 1 || people.some((p) => !p.employeeId || !p.name)) {
    throw new Error('the old list could not be read whole');
  }
  return people;
}

function parseSample(text) {
  const from = text.indexOf(SAMPLE_START);
  if (from < 0) return null;
  const f = fieldsOf(text.slice(from));
  return { name: f.employeeName || '', employeeId: f.employeeId || '', emails: [...new Set([f.employeeContact, f.recipientEmail].filter(Boolean))] };
}

function readList({ repo, file, commit }) {
  const at = (hash) => git(repo, ['show', `${hash}:${file}`]).toString('utf8');
  // Newest first; one that deleted the file has nothing to show.
  const commits = commit ? [commit] : git(repo, ['rev-list', 'HEAD', '--', file]).toString('utf8').split('\n').filter(Boolean);
  for (const hash of commits) {
    let text;
    try { text = at(hash); } catch (err) { if (commit) throw err; continue; }
    const people = parseList(text);
    if (people) return { commit: hash, people, sample: parseSample(text), text };
  }
  throw new Error(commit ? `commit ${commit} of ${repo} holds no list` : `no commit of ${repo} holds the list`);
}

module.exports = { readList, git, KOOTT_B_FILE, KOOTT_F_FILE };
