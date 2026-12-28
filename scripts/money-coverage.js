#!/usr/bin/env node
/**
 * How much of the money code (payment, booking, refund) the tests run: the files of `npm run test:money`,
 * taken from the report that `npm run test:untimed` has just written. So GitHub runs each test once.
 * The table goes to the log and, on GitHub, to the summary of the run. A file or a report that is not
 * there is an error, never a table with less in it.
 *
 *   node scripts/money-coverage.js [report]     default: coverage/coverage-final.json
 */
const fs = require('fs');
const path = require('path');
const { createCoverageMap, createCoverageSummary } = require('istanbul-lib-coverage'); // comes with jest

const ROOT = path.join(__dirname, '..');
const REPORT = path.join(ROOT, 'coverage', 'coverage-final.json');
/** The same list as the command by hand. */
const moneyFiles = () => [...require('../package.json').scripts['test:money'].matchAll(/--collectCoverageFrom=(\S+)/g)].map((m) => m[1]);

/** { total, files: [[file, lines]] } of a report; lines: { total, covered, pct }. */
function figures(report, files = moneyFiles(), root = ROOT) {
  const map = createCoverageMap(report);
  const missing = files.filter((f) => !map.data[path.join(root, f)]);
  if (!files.length || missing.length) throw new Error(`Not in the report: ${missing.join(', ') || 'no file is named in test:money'}`);
  const total = createCoverageSummary();
  const rows = files.map((f) => { const s = map.fileCoverageFor(path.join(root, f)).toSummary(); total.merge(s); return [f, s.lines]; });
  return { total: total.lines, files: rows };
}

const table = ({ total, files }) => [
  '', '### Money coverage (payment, booking, refund)', '',
  `**Lines: ${total.pct}% (${total.covered}/${total.total})** (start in 13.1: 32.95%; good band 60%)`, '',
  '| File | Lines |', '|---|---|', ...files.map(([f, l]) => `| ${f} | ${l.pct}% |`), '',
].join('\n');

module.exports = { figures, table, moneyFiles };
if (require.main === module) {
  const text = table(figures(JSON.parse(fs.readFileSync(process.argv[2] || REPORT, 'utf8'))));
  console.log(text);
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${text}\n`);
}
