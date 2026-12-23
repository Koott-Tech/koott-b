#!/usr/bin/env node
/**
 * Is anything of the old staff list left in the code or in a finished build (story 5.11)? The list
 * used to be written into koott-b and koott-f. It is read from git at run time, into memory only.
 *
 *   node scripts/check-staff-list-gone.js --files <repo> [--built <folder>] ...
 *     --files <folder>      a git repo: its tracked files, and new ones git does not ignore
 *     --at <commit>         with one --files: the files as they were at that commit, read from git
 *     --built <folder>      any folder, every file in it: a build, public/, an unpacked image
 *     --allowed <file>      names that may stay, for the folders asked for:
 *                           [{ "file": "a/path.json", "people": 2, "reason": "..." }]; people: how
 *                           many different ones at most; * in a file name stands for any letters.
 *                           Keep that file out of every repository: it tells who was on the list.
 *                           Without it, every name counts as left
 *     --koott-b <folder>, --koott-b-commit <commit>   where the lists are read from: this repo and
 *     --koott-f <folder>, --koott-f-commit <commit>   ../koott-f, the last commit that holds one
 *
 * It looks for every email address, every name, and the sample person a new certificate used to
 * start with, in upper or lower case, also as a web address or a script writes them, in file names
 * too, and inside .gz, .br and PDF files. A name counts in any order of its words, written together
 * or with a few signs between. Addresses and names are also looked for in base64.
 *
 * It does not look for: a name spelled another way, shortened, or with only a part of it; what a
 * picture or a scan shows, or a PDF draws letter by letter; the inside of other packed files (zip,
 * docx, fonts); base64 broken over lines, or of a name in odd capitals; UTF-16; jobs, places, and
 * the employee numbers of anyone but the sample person.
 *
 * It prints file names and counts only, never what it found; a file name that holds a name is
 * printed without it. An email address or a sample value is never allowed.
 *
 * Exit codes: 0 nothing is left but what is allowed; 1 something is; 2 it cannot tell.
 */
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { readList, git, KOOTT_B_FILE, KOOTT_F_FILE } = require('./staff-list/oldList');

const ROOT = path.join(__dirname, '..');
const KINDS = ['emails', 'names', 'sample values'];

const plain = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const AT = '(?:@|%40|&#64;|&#x40;|\\\\u0040|\\\\x40)';
// Between two words of a name: nothing, a few signs, an escaped space, or the step from one field to the next.
const BETWEEN = '(?:[^a-z0-9]{0,6}|%20|&nbsp;|&#160;|\\\\u00a0|["\']\\s*,\\s*["\']?\\w{0,12}name["\']?\\s*:\\s*["\'])';

/** Every order of a few words. */
const orders = (words) => (words.length < 2 ? [words] : words.flatMap((w, i) => orders(words.filter((_, k) => k !== i)).map((rest) => [w, ...rest])));

/** A name in one order. An initial at either end stands alone, or it would be part of any word. */
const inOrder = (words) => (words.length > 1 && words[0].length === 1 ? '(?<![a-z])' : '') + words.join(BETWEEN)
  + (words.length > 1 && words[words.length - 1].length === 1 ? '(?![a-z])' : '');

/**
 * A value inside base64, in lower case as the text it is looked for in. What stands before it
 * decides at which of three places it starts; the letters it shares with its neighbours are left out.
 */
function inBase64(value) {
  const title = value.toLowerCase().replace(/(?<![a-z])[a-z]/g, (c) => c.toUpperCase());
  const found = new Set();
  [value, value.toLowerCase(), value.toUpperCase(), title].forEach((v) => [0, 1, 2].forEach((before) => {
    const code = Buffer.concat([Buffer.alloc(before), Buffer.from(v)]).toString('base64').replace(/=+$/, '');
    const whole = code.slice(Math.ceil((before * 8) / 6), Math.floor(((before + v.length) * 8) / 6));
    if (whole.length >= 8) found.add(whole.toLowerCase());
  }));
  return [...found].map((code) => plain(code).replace(/\\\+/g, '[+-]').replace(/\//g, '[/_]'));
}

/** One pattern per value, for text in lower case. */
function patternsFor({ people, samples }) {
  const unique = (list) => [...new Map(list.filter(Boolean).map((v) => [v.toLowerCase(), v])).values()];
  const email = (v) => [v.toLowerCase().split('@').map(plain).join(AT), ...inBase64(v)].join('|');
  const name = (v) => [...orders(v.toLowerCase().match(/[a-z0-9]+/g) || []).map(inOrder), ...inBase64(v)].join('|');
  const sources = {
    emails: unique([...people.map((p) => p.email), ...samples.flatMap((s) => s.emails)]).map(email),
    names: unique([...people.map((p) => p.name), ...samples.map((s) => s.name)]).map(name),
    'sample values': unique(samples.map((s) => s.employeeId)).map((v) => `(?<![a-z0-9])${plain(v.toLowerCase())}(?![a-z0-9])`),
  };
  return KINDS.flatMap((kind) => sources[kind].map((source) => ({ kind, re: new RegExp(source, 'g') })));
}

/** Everything a file says: its bytes, and what is packed in it. */
function textsOf(name, bytes) {
  const texts = [bytes.toString('latin1')];
  if (/\.gz$/i.test(name)) texts.push(zlib.gunzipSync(bytes).toString('latin1'));
  if (/\.br$/i.test(name)) texts.push(zlib.brotliDecompressSync(bytes).toString('latin1'));
  if (/\.pdf$/i.test(name)) {
    for (const m of texts[0].matchAll(/stream\r?\n/g)) {
      if (texts[0].slice(m.index - 3, m.index) === 'end') continue;
      const start = m.index + m[0].length;
      const end = texts[0].indexOf('endstream', start);
      // Not every part of a PDF is packed this way; the others are in its bytes.
      try { texts.push(zlib.inflateSync(bytes.subarray(start, end), { finishFlush: zlib.constants.Z_SYNC_FLUSH }).toString('latin1')); } catch { /* not packed */ }
    }
  }
  return texts;
}

/** { emails: 2, names: 1 } for one file, and which of the values were met. */
function countIn(patterns, name, bytes, met) {
  const counts = {};
  [name, ...textsOf(name, bytes)].forEach((text) => {
    const lower = text.toLowerCase();
    patterns.forEach((p) => {
      const n = (lower.match(p.re) || []).length;
      if (n) { counts[p.kind] = (counts[p.kind] || 0) + n; met.add(p); }
    });
  });
  return counts;
}

/** A file name without the name it may hold. */
const shown = (patterns, name) => patterns.reduce((text, p) => text.replace(new RegExp(p.re.source, 'gi'), '(hidden)'), name)
  // eslint-disable-next-line no-control-regex
  .replace(/[\u0000-\u001f\u007f]/g, ' ');

const zeroSplit = (bytes) => bytes.toString('utf8').split('\0').filter(Boolean);

/** Reads a link as the text it is, so nothing outside the folder is opened. */
function readFile(full) {
  const stat = fs.lstatSync(full);
  if (stat.isSymbolicLink()) return Buffer.from(fs.readlinkSync(full));
  return stat.isFile() ? fs.readFileSync(full) : null;
}

function* repoFiles(folder) {
  const names = new Set(zeroSplit(git(folder, ['ls-files', '-z', '--cached', '--others', '--exclude-standard'])));
  for (const name of names) {
    const full = path.join(folder, name);
    if (!fs.lstatSync(full, { throwIfNoEntry: false })) continue; // deleted, not committed yet
    const bytes = readFile(full);
    if (bytes) yield [name, bytes];
  }
}

function* filesAt(folder, commit) {
  const entries = zeroSplit(git(folder, ['ls-tree', '-r', '-z', '--full-tree', commit])).map((line) => ({ hash: line.split(/\s/)[2], type: line.split(/\s/)[1], name: line.slice(line.indexOf('\t') + 1) }))
    .filter((e) => e.type === 'blob');
  const answer = git(folder, ['cat-file', '--batch'], { input: `${entries.map((e) => e.hash).join('\n')}\n` });
  let at = 0;
  for (const { name } of entries) {
    const eol = answer.indexOf(10, at);
    const size = Number(answer.toString('latin1', at, eol).split(' ')[2]);
    yield [name, answer.subarray(eol + 1, eol + 1 + size)];
    at = eol + 1 + size + 1;
  }
}

function* builtFiles(folder, under = '') {
  for (const entry of fs.readdirSync(path.join(folder, under)).sort()) {
    const name = path.posix.join(under, entry);
    if (fs.lstatSync(path.join(folder, name)).isDirectory()) yield* builtFiles(folder, name);
    else { const bytes = readFile(path.join(folder, name)); if (bytes) yield [name, bytes]; }
  }
}

/** The allowed files. A reason is needed, and must not hold what this looks for. */
function readAllowed(file, patterns) {
  const list = JSON.parse(fs.readFileSync(file, 'utf8'));
  return list.map((entry, i) => {
    if (!entry.file || !(entry.people > 0) || !String(entry.reason || '').trim()) throw new Error(`entry ${i + 1} of the allowed files needs a file, a number of people and a reason`);
    if (patterns.some((p) => String(entry.reason).toLowerCase().match(p.re))) throw new Error(`the reason of entry ${i + 1} of the allowed files holds a name`);
    return { ...entry, re: new RegExp(`^${entry.file.split('*').map(plain).join('.*')}$`) };
  });
}

function parseArgs(argv) {
  const args = { targets: [], at: null, allowed: null, koottB: ROOT, koottBCommit: null, koottF: path.join(ROOT, '..', 'koott-f'), koottFCommit: null };
  const names = { '--at': 'at', '--allowed': 'allowed', '--koott-b': 'koottB', '--koott-b-commit': 'koottBCommit', '--koott-f': 'koottF', '--koott-f-commit': 'koottFCommit' };
  for (let i = 0; i < argv.length; i += 2) {
    const value = argv[i + 1];
    if (!['--files', '--built'].includes(argv[i]) && !names[argv[i]]) throw new Error(`unknown argument ${argv[i]}`);
    if (!value || value.startsWith('-')) throw new Error(`${argv[i]} needs a value`);
    if (names[argv[i]]) args[names[argv[i]]] = value;
    else args.targets.push({ kind: argv[i].slice(2), folder: path.resolve(value) });
  }
  if (!args.targets.length) throw new Error('say where to look: --files <repo> or --built <folder>');
  if (args.at && (args.targets.length > 1 || args.targets[0].kind !== 'files')) throw new Error('--at goes with one --files');
  return args;
}

/** Looks through every folder asked for, prints what it finds, and returns the exit code. */
function run(argv, print = console.log) {
  const args = parseArgs(argv);
  const lists = [
    readList({ repo: args.koottB, file: KOOTT_B_FILE, commit: args.koottBCommit }),
    readList({ repo: args.koottF, file: KOOTT_F_FILE, commit: args.koottFCommit }),
  ];
  const patterns = patternsFor({ people: lists.flatMap((l) => l.people), samples: lists.map((l) => l.sample).filter(Boolean) });
  const total = (kind) => patterns.filter((p) => p.kind === kind).length;
  // The search shows on the old files themselves that it finds everything, before it says "nothing".
  const self = new Set();
  lists.forEach((l) => countIn(patterns, '', Buffer.from(l.text), self));
  if (self.size !== patterns.length || !total('emails') || !total('sample values')) throw new Error('the search does not find the whole list in the files it was read from');
  print(`The old list: koott-b at ${lists[0].commit.slice(0, 7)}, koott-f at ${lists[1].commit.slice(0, 7)}. Looking for ${KINDS.map((k) => `${total(k)} ${k}`).join(', ')}.`);

  const allowed = args.allowed ? readAllowed(args.allowed, patterns) : [];
  if (!args.allowed) print('No list of allowed files was given (--allowed): every name counts as left.');

  let left = 0;
  args.targets.forEach(({ kind, folder }) => {
    if (!fs.statSync(folder).isDirectory()) throw new Error(`${folder} is not a folder`);
    const files = kind === 'built' ? builtFiles(folder) : (args.at ? filesAt(folder, args.at) : repoFiles(folder));
    const met = new Set();
    let seen = 0;
    let here = 0;
    print(`${kind === 'built' ? 'Built folder' : 'Files of'} ${folder}${args.at ? ` at ${args.at}` : ''}`);
    for (const [name, bytes] of files) {
      seen += 1;
      const inFile = new Set();
      const counts = countIn(patterns, name, bytes, inFile);
      inFile.forEach((p) => met.add(p));
      if (!Object.keys(counts).length) continue;
      const entry = allowed.find((a) => a.re.test(name));
      const fine = entry && inFile.size <= entry.people && [...inFile].every((p) => p.kind === 'names');
      if (!fine) here += 1;
      print(`  ${fine ? 'allowed' : 'LEFT   '} ${shown(patterns, name)}: ${KINDS.filter((k) => counts[k]).map((k) => `${k} ${counts[k]}`).join(', ')}${fine ? ` (${entry.reason})` : ''}`);
    }
    if (!seen) throw new Error(`no file in ${folder}`);
    print(`  ${seen} files looked at, ${here} with something left. Different ones met: ${KINDS.map((k) => `${k} ${[...met].filter((p) => p.kind === k).length} of ${total(k)}`).join(', ')}.`);
    left += here;
  });
  print(left ? `LEFT: ${left} file(s).` : 'Nothing is left.');
  return left ? 1 : 0;
}

module.exports = { run };

if (require.main === module) {
  try {
    process.exitCode = run(process.argv.slice(2));
  } catch (err) {
    console.log(`CANNOT TELL: ${err.message}`);
    process.exitCode = 2;
  }
}
