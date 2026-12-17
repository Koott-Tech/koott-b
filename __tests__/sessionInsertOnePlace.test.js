/**
 * Story 12.1, requirement 3 (R12; CH-06; AD-15): one place writes a session row.
 *
 * Scans controllers/, services/, utils/ and jobs/ for `.from('sessions').insert(` or
 * `.upsert(` and fails on any outside services/sessionCreationService.js insertSessionRow,
 * apart from the three unreachable copies the story's Notes name (no route reaches them;
 * deleting them is held for the user): sessionController.bookSession,
 * sessionController.createSession and clientController.bookSession.
 *
 * Written first: on the code before the change it found the eleven live copies.
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const DIRS = ['controllers', 'services', 'utils', 'jobs'];

const ALLOWED = [
  'services/sessionCreationService.js#insertSessionRow', // the one place
  // Unreachable (story 12.1 Notes, held question 7): left in place until the user says to delete them.
  'controllers/sessionController.js#bookSession',
  'controllers/sessionController.js#createSession',
  'controllers/clientController.js#bookSession',
];

const INSERT = /\.from\(\s*['"`]sessions['"`]\s*\)\s*\.\s*(insert|upsert)\s*\(/g;

function files(dir, out = []) {
  fs.readdirSync(dir, { withFileTypes: true }).forEach((e) => {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) files(full, out);
    else if (/\.(c|m)?js$/.test(e.name)) out.push(full);
  });
  return out;
}

/** Comments blanked (same length), so line positions and the code around them stay put. */
const withoutComments = (src) => src
  .replace(/\/\*[\s\S]*?\*\//g, (c) => c.replace(/[^\n]/g, ' '))
  .replace(/(^|[^:'"`\\])\/\/[^\n]*/g, (m, pre) => pre + ' '.repeat(m.length - pre.length));

/** The top-level function a position sits in: the last `const x =` / `function x` at column 0. */
function enclosing(src, index) {
  const before = src.slice(0, index);
  const re = /^(?:const|let|var|async function|function)\s+([A-Za-z0-9_$]+)/gm;
  let name = '(top level)';
  for (const m of before.matchAll(re)) name = m[1];
  return name;
}

/** Every sessions insert / upsert in `src`: "file#function". */
function sessionWrites(rel, src) {
  const clean = withoutComments(src);
  return [...clean.matchAll(INSERT)].map((m) => `${rel}#${enclosing(clean, m.index)}`);
}

function allWrites() {
  return DIRS.flatMap((d) => files(path.join(ROOT, d)))
    .flatMap((full) => sessionWrites(path.relative(ROOT, full).split(path.sep).join('/'), fs.readFileSync(full, 'utf8')));
}

describe('the scanner', () => {
  it('finds an insert or upsert into sessions, across lines, and names its function', () => {
    const src = [
      'const a = async () => {',
      "  await supabaseAdmin.from('sessions')",
      '    .insert([row]).select().single();',
      '};',
      'async function b() {',
      '  return supabase.from("sessions").upsert(row, { onConflict: "id" });',
      '}',
      '// supabaseAdmin.from(\'sessions\').insert(row) in a comment is not code',
      "const c = () => supabaseAdmin.from('sessions').update(row);",
    ].join('\n');
    expect(sessionWrites('x.js', src)).toEqual(['x.js#a', 'x.js#b']);
  });
});

describe('one place writes a session row', () => {
  it('no sessions insert or upsert outside insertSessionRow (and the three unreachable copies)', () => {
    const outside = allWrites().filter((w) => !ALLOWED.includes(w));
    expect(outside).toEqual([]);
  });

  it('insertSessionRow is where the insert is', () => {
    expect(allWrites()).toContain('services/sessionCreationService.js#insertSessionRow');
  });
});
