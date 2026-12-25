/**
 * Finds the regular expressions whose time grows with the square of a text's length (story 5.9,
 * criteria 2 and 6). Node answers nobody else while one runs, so a single long value from a
 * visitor would stop the API.
 *
 *   runningFiles()        every file koott-b runs (server.js, worker.js and RUNNING_DIRS)
 *   worstText(pattern)    { ms, make }: the text that made the pattern slowest among some
 *                         thousands built from its own words and signs; make(length) makes it
 *                         again at any length. Each is a start, a unit repeated, and an end; the
 *                         start may be the opening the pattern asks for (openingOf), and the end
 *                         may hold a line separator, where `.` stops.
 *   msAt(re, text)        the best of a few runs: a slow pattern is slow every time, a busy
 *                         machine is not.
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');
const RUNNING_DIRS = ['analytics', 'config', 'controllers', 'data', 'jobs', 'middleware', 'routes', 'services', 'templates', 'utils'];

function runningFiles(root = ROOT) {
  const found = ['server.js', 'worker.js'];
  const walk = (dir) => fs.readdirSync(path.join(root, dir), { withFileTypes: true }).forEach((entry) => {
    const at = `${dir}/${entry.name}`;
    if (entry.isDirectory()) { if (entry.name !== '__tests__') walk(at); } else if (/\.c?js$/.test(entry.name)) found.push(at);
  });
  RUNNING_DIRS.filter((dir) => fs.existsSync(path.join(root, dir))).forEach(walk);
  return found;
}

function msAt(re, text, { runs = 5, enough = 0 } = {}) {
  let best = Infinity;
  for (let i = 0; i < runs && best > enough; i += 1) {
    const start = performance.now();
    text.replace(re, '');
    best = Math.min(best, performance.now() - start);
  }
  return best;
}

const PIECES = ['a', 'A', '1', ' ', '.', '@', '-', '_', '/', '=', '!', '\n', '<', 'a@'];
const LINE_ENDS = ['\u2028a', '\u2029a'];
const fill = (unit, length) => unit.repeat(Math.ceil(length / unit.length)).slice(0, length);

/** The words and signs the pattern itself looks for: `<li`, `</li>`, `Android`, `column `. */
function ownPieces(source) {
  const plain = source.replace(/\\[bBdDsSwW]/g, ' ').replace(/\\([^a-zA-Z0-9])/g, '$1');
  return {
    words: [...new Set([...(plain.match(/[A-Za-z]{2,}/g) || []), ...(plain.match(/<\/?[a-z]+[0-9]?>?/gi) || [])])].slice(0, 14),
    signs: [...new Set(plain.match(/[^\w\s[\]]/g) || [])],
    // [ and ] only where the pattern looks for the sign itself, not where they hold a list.
    brackets: [...new Set((source.match(/\\[[\]]/g) || []).map((b) => b[1]))],
  };
}

const CLASS_SIGNS = 'a1 -/.@<_=:"A\n';
const ATOM = /^(?:\\u[\da-fA-F]{4}|\\x[\da-fA-F]{2}|\\.|\[(?:\\.|[^\]\\])*\]|[^\\[\]()|*+?{}])/;
const COUNT = /^(?:[*+?]|\{(\d+)(?:,\d*)?\})\??/;

/** What stands behind the other branches of a choice: from its `|` on, up to the `)` of its group. */
function afterChoice(source) {
  let depth = 0;
  for (let i = 0; i < source.length;) {
    if (source[i] === ')' && depth === 0) return source.slice(i);
    if (source[i] === '(') depth += 1;
    if (source[i] === ')') depth -= 1;
    i += /^(?:\\.|\[(?:\\.|[^\]\\])*\])/.exec(source.slice(i, i + 500))?.[0].length || 1;
  }
  return '';
}

/**
 * The shortest text a pattern asks for before its first `.*`, by the first branch of each choice:
 * `-[` for /^-\s*\[(.*?)\]/ and for /^(?:-|\*)\s*\[(.*?)\]/. With ^ in front, a text that starts otherwise fails at once and shows nothing.
 */
function openingOf(source) {
  let rest = source.replace(/^(?:\((?:\?:)?)*\^/, '');
  let text = '';
  for (;;) {
    if (rest[0] === '|') rest = afterChoice(rest);
    const [atom] = rest.match(ATOM) || [];
    // Into a group, unless it looks ahead or behind, and out of it again.
    if (!atom) {
      const group = rest.match(/^\((?:\?:|\?<\w+>|(?!\?))/) || rest.match(/^\)(?:[*+?]\??)?/);
      if (!group) return text;
      rest = rest.slice(group[0].length);
      continue;
    }
    rest = rest.slice(atom.length);
    const [count, exactly] = rest.match(COUNT) || [''];
    rest = rest.slice(count.length);
    if (atom === '.' && count) return text;
    if (/^\\[bB]$|^\$$/.test(atom) || /^[*?]/.test(count)) continue;
    const one = [...CLASS_SIGNS, atom.slice(-1)].find((c) => new RegExp(`^${atom}$`).test(c)) || '';
    text += one.repeat(exactly === undefined ? 1 : Math.min(Number(exactly), 20));
  }
}

function* recipes(source) {
  const { words, signs, brackets } = ownPieces(source);
  const units = [...new Set([...PIECES, ...signs, ...words, ...words.map((w) => `${w} `)])];
  const pairs = [...new Set([...PIECES, ...signs, ...words.slice(0, 4)])];
  const starts = ['', 'a@', 'a', ...words.slice(0, 6)];
  const ends = ['', '@', ' ', '\u0000', ...words];
  for (const start of starts) for (const a of units) for (const end of ends) yield [start, a, end];
  // Two pieces in turn, with fewer starts and ends: this is most of the texts.
  for (const start of ['', 'a@']) for (const a of pairs) for (const b of pairs) for (const end of ['', '@']) if (a !== b) yield [start, a + b, end];
  // The pattern's own opening, and an end behind a line separator, where `.` and `$` give up.
  const opening = openingOf(source);
  const near = [...new Set([...pairs, ...brackets])];
  const repeated = [...units, ...brackets, ...(opening.length > 1 ? [opening] : []), ...near.flatMap((a) => near.filter((b) => b !== a).map((b) => a + b))];
  for (const unit of repeated) for (const end of LINE_ENDS) yield [opening, unit, end];
  if (opening) for (const unit of repeated) for (const end of ['', '@', ' ', '\u0000']) yield [opening, unit, end];
}

/** Without *, + or {n,} the work at each place is fixed, so the time is in step with the length. */
const canGrow = (source) => /(^|[^\\])(\\\\)*[*+]|\{\d+,\}/.test(source.replace(/\[(?:\\.|[^\]\\])*\]/g, 'x'));

const SHORT = 24; // here a pattern that doubles its time with each letter shows
const SCREEN = 1000; // here the slowest texts of a pattern are chosen
const KEPT = 8; // of the slowest there, timed again
const STOP_MS = 1; // at 1,000 characters: in step with the length it is under 0.2

/**
 * { ms, make }: `ms` at 1,000 characters. The slowest text there is timed again at the length a
 * caller asks for; one that only a busy moment made slow falls out in the second timing.
 */
function worstText({ pattern, flags }) {
  const re = new RegExp(pattern, flags);
  if (!canGrow(pattern)) return { ms: 0, make: (n) => fill('a', n) };
  const textOf = ([start, unit, end], n) => start + fill(unit, Math.max(1, n - start.length - end.length)) + end;
  let slowest = [];
  for (const length of [SHORT, SCREEN]) {
    slowest = [];
    for (const recipe of recipes(pattern)) {
      const ms = msAt(re, textOf(recipe, length), { runs: 1 });
      if (slowest.length < KEPT || ms > slowest[KEPT - 1].ms) {
        const best = ms > 0.02 ? Math.min(ms, msAt(re, textOf(recipe, length), { runs: 3 })) : ms;
        slowest = [...slowest, { ms: best, recipe }].sort((a, b) => b.ms - a.ms).slice(0, KEPT);
        if (best > STOP_MS) { slowest = [slowest[0]]; break; }
      }
    }
    if (slowest[0].ms > STOP_MS) break;
  }
  const again = slowest.length === 1 ? slowest : slowest
    .map(({ recipe }) => ({ recipe, ms: msAt(re, textOf(recipe, 4 * SCREEN), { runs: 3 }) / 4 }))
    .sort((a, b) => b.ms - a.ms);
  return { ms: again[0].ms, make: (n) => textOf(again[0].recipe, n) };
}

module.exports = { runningFiles, worstText, openingOf, msAt, fill, RUNNING_DIRS, ROOT };
