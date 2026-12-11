/**
 * The source check of __tests__/noExceptionTextInResponses.test.js (story 13.3, SB-23):
 * response calls whose arguments carry a caught error's text. `node -e "console.log(require('./__tests__/support/exceptionTextScan.cjs').findings())"`
 * lists them.
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');
const DIRS = ['controllers', 'routes', 'middleware', 'services', 'utils', 'analytics'];

function jsFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...jsFiles(p));
    else if (entry.name.endsWith('.js')) out.push(p);
  }
  return out;
}

/** The text between the '(' at `open` and its matching ')' (strings and comments skipped). */
function argsAt(src, open) {
  let depth = 0;
  let i = open;
  let quote = null;
  for (; i < src.length; i += 1) {
    const c = src[i];
    if (quote) {
      if (c === '\\') { i += 1; continue; }
      if (c === quote) quote = null;
      continue;
    }
    if (c === '/' && src[i + 1] === '/') { const nl = src.indexOf('\n', i); i = nl < 0 ? src.length : nl; continue; }
    if (c === '/' && src[i + 1] === '*') { const end = src.indexOf('*/', i + 2); i = end < 0 ? src.length : end + 1; continue; }
    if (c === '"' || c === "'" || c === '`') { quote = c; continue; }
    if (c === '(') depth += 1;
    if (c === ')') { depth -= 1; if (depth === 0) break; }
  }
  return src.slice(open + 1, i);
}

const RESPONSE_CALL = /(?:\.json|\.send|\berrorResponse|\bfail|\btoEnvelope)\s*\(/g;
const ERROR_NAME = '(?:e|err|error|ex|exc|exception|[A-Za-z_$][\\w$]*(?:Err|Error))';
const EXCEPTION_TEXT = new RegExp(`(?<![\\w$.])${ERROR_NAME}\\??\\.(?:message|details|hint|stack)\\b|\\bString\\(\\s*${ERROR_NAME}\\s*\\)`);

function findings() {
  const files = [path.join(ROOT, 'server.js'), ...DIRS.flatMap((d) => jsFiles(path.join(ROOT, d)))];
  const hits = [];
  for (const file of files) {
    const src = fs.readFileSync(file, 'utf8');
    let m;
    RESPONSE_CALL.lastIndex = 0;
    while ((m = RESPONSE_CALL.exec(src))) {
      const open = m.index + m[0].length - 1;
      const args = argsAt(src, open);
      const bad = args.match(EXCEPTION_TEXT);
      if (bad) {
        const line = src.slice(0, m.index).split('\n').length;
        hits.push(`${path.relative(ROOT, file)}:${line}  ${bad[0]}`);
      }
    }
  }
  return [...new Set(hits)];
}

module.exports = { findings, argsAt, RESPONSE_CALL, EXCEPTION_TEXT };
