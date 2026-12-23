/**
 * Story 5.9, criterion 8: when the mail server cannot be verified, the staff task names which email did
 * not go and for which record. So every place that sends says it (`about: { kind, id }`), and every
 * email goes through deliver() (utils/mailServer.js). A place that does not fails here by file and line.
 */
const fs = require('fs');
const path = require('path');
const { runningFiles, ROOT } = require('./support/slowPatterns.cjs');

/** The text of a call from its first bracket to its last, texts and templates with brackets included. */
const callAt = (src, open) => {
  let depth = 0;
  for (let i = open; i < src.length; i += 1) {
    const q = src[i];
    if (q === "'" || q === '"' || q === '`') { do { i += src[i] === '\\' ? 2 : 1; } while (i < src.length && src[i] !== q); } else if (q === '(') depth += 1;
    else if (q === ')' && (depth -= 1) === 0) return src.slice(open, i + 1);
  }
  return src.slice(open);
};
const wrong = (file, src) => [...src.matchAll(/\.(sendEmail|sendCustomEmail|post|sendMail)\(|\bawait deliver\(/g)].flatMap((m) => {
  if (m[1] === 'post' && file !== 'utils/emailService.js') return []; // a route
  if (file === 'utils/mailServer.js') return [];
  const call = callAt(src, m.index + m[0].length - 1);
  return m[1] !== 'sendMail' && /\babout\b|\bkind:/.test(call) ? [] : [`${file}:${src.slice(0, m.index).split('\n').length}`];
});

it('every email says what it is and for which record, and goes through deliver()', () => {
  const sources = runningFiles().map((file) => [file, fs.readFileSync(path.join(ROOT, file), 'utf8')]);
  const calls = sources.flatMap(([, src]) => src.match(/\.(?:sendEmail|sendCustomEmail)\(/g) || []);
  expect(calls.length).toBeGreaterThan(10);
  expect(sources.flatMap(([file, src]) => wrong(file, src))).toEqual([]);
});

it('the payout receipt names its receipt', () => {
  const src = fs.readFileSync(path.join(ROOT, 'controllers/financeController.js'), 'utf8');
  const call = callAt(src, src.indexOf('(', src.indexOf('.sendCustomEmail(')));
  expect(call).toMatch(/about: \{ kind: `\$\{receiptLabel\} email`, id: safeReceiptNo \}/);
});

it.each([
  "await emailService.sendEmail({ to, subject: 'x (1)', html });",
  'await emailService.sendCustomEmail({\n  to,\n  attachments: [f(1)],\n});',
  'transporter.sendMail({ to, about: 1 });',
])('is found: %s', (code) => {
  expect(wrong('controllers/new.js', `// a file\n${code}`)).toEqual(['controllers/new.js:2']);
});
