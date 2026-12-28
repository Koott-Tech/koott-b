/** The money figures of GitHub's run come from the report of all tests (scripts/money-coverage.js). */
const fs = require('fs');
const path = require('path');
const { figures, table, moneyFiles } = require('../scripts/money-coverage');

const ROOT = path.join(__dirname, '..');
/** A file with one statement in each line; `runs`: how often each ran. */
const covered = (file, runs) => ({
  path: file, fnMap: {}, f: {}, branchMap: {}, b: {},
  statementMap: Object.fromEntries(runs.map((_, i) => [i, { start: { line: i + 1, column: 0 }, end: { line: i + 1, column: 9 } }])), s: { ...runs },
});
const report = (files) => Object.fromEntries(Object.entries(files).map(([f, runs]) => [path.join('/x', f), covered(path.join('/x', f), runs)]));

it('the seven files of test:money, and each is there', () => {
  expect(moneyFiles()).toHaveLength(7);
  moneyFiles().forEach((f) => expect(fs.existsSync(path.join(ROOT, f))).toBe(true));
});

it('counts the lines of these files and of no other', () => {
  const found = figures(report({ 'a.js': [1, 0, 2, 0], 'b.js': [5, 5], 'other.js': [0, 0, 0] }), ['a.js', 'b.js'], '/x');
  expect(found).toMatchObject({ total: { total: 6, covered: 4, pct: 66.66 }, files: [['a.js', { pct: 50 }], ['b.js', { pct: 100 }]] });
  expect(table(found)).toContain('**Lines: 66.66% (4/6)**');
  expect(table(found)).toContain('| a.js | 50% |\n| b.js | 100% |');
});

it('a file that is not in the report is an error', () => {
  expect(() => figures(report({ 'a.js': [1] }), ['a.js', 'b.js'], '/x')).toThrow('Not in the report: b.js');
  expect(() => figures({}, [], '/x')).toThrow('no file is named');
});

it('GitHub takes them from the step with all tests, which comes first', () => {
  const yml = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'hari-dev-ci.yml'), 'utf8');
  expect(yml.indexOf('run: node scripts/money-coverage.js\n')).toBeGreaterThan(yml.indexOf('run: npm run test:untimed -- --ci\n'));
});
