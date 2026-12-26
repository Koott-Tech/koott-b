/**
 * Every connection koott-b makes checks who answers (story 5.9, criterion 6). A place that switches the
 * check off, or that opens a mail connection of its own, fails here with its file and line; an
 * exception needs an entry with a reason in this list.
 */
const fs = require('fs');
const path = require('path');
const { runningFiles, ROOT } = require('./support/slowPatterns.cjs');

const DEMO = 'a script run by hand, for the demo\'s Supabase database only: Amazon\'s certificate file does not cover it';
const ALLOWED = {
  'utils/mailServer.js tls: { rejectUnauthorized: !env.SMTP_ALLOW_UNVERIFIED },': 'off only while SMTP_ALLOW_UNVERIFIED is set; every start warns',
  'utils/mailServer.js const sender = nodemailer.createTransport({': 'the one place that opens a mail connection',
  'scripts/live-therapists/load.js ssl: { rejectUnauthorized: false }, connectionTimeoutMillis: 10000,': DEMO,
  'scripts/wix-backup/load.js ssl: { rejectUnauthorized: false }, connectionTimeoutMillis: 10000,': DEMO,
  "scripts/copy-trial/address.js const UNCHECKED = 'NODE_TLS_REJECT_UNAUTHORIZED';": 'only its name, to refuse a window in which it is 0',
};
const UNCHECKED = [
  /\brejectUnauthorized\b(?!['"]?\s*:\s*true\b)/,
  /NODE_TLS_REJECT_UNAUTHORIZED/,
  /\bcheckServerIdentity\b/,
  /\b(?:strictSSL|requireTLS)['"]?\s*[:=]\s*false\b/,
  /\b(?:ignoreTLS|opportunisticTLS|insecure|allowInsecure)['"]?\s*[:=]\s*true\b/,
  /sslmode=(?:no-verify|disable|allow|prefer)\b/,
  /--(?:insecure|no-check-certificate)\b/,
  /\bcreateTransport\s*\(/,
];
const isComment = (line) => /^\s*(?:\/\/|\*|\/\*)/.test(line);
const unchecked = (file, src) => src.split('\n').flatMap((line, i) => (
  !isComment(line) && UNCHECKED.some((p) => p.test(line)) ? [{ at: `${file}:${i + 1}`, key: `${file} ${line.trim()}` }] : []));

const scripts = fs.readdirSync(path.join(ROOT, 'scripts'), { recursive: true }).map((f) => `scripts/${f}`).filter((f) => /\.[cm]?js$|\.sh$/.test(f));
const deploy = fs.readdirSync(path.join(ROOT, 'deploy'), { recursive: true }).map((f) => `deploy/${f}`).filter((f) => /\.[cm]?js$|\.sh$|\.ya?ml$|Dockerfile/.test(f));
const FILES = [...new Set([...runningFiles(), ...scripts, ...deploy])].filter((f) => fs.statSync(path.join(ROOT, f)).isFile());

it('no connection goes without the check, except those in the list, each with its reason', () => {
  expect(FILES.length).toBeGreaterThan(200);
  const found = FILES.flatMap((file) => unchecked(file, fs.readFileSync(path.join(ROOT, file), 'utf8')));
  expect(found.filter((p) => !ALLOWED[p.key]).map((p) => p.at)).toEqual([]);
  expect(Object.keys(ALLOWED).filter((key) => !found.some((p) => p.key === key))).toEqual([]);
});

it.each([
  'const c = new Client({ ssl: { rejectUnauthorized: false } });',
  'const agent = new https.Agent({ rejectUnauthorized });',
  "process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';",
  'tls.connect({ checkServerIdentity: () => undefined });',
  'nodemailer.createTransport({ host });',
  "const url = 'postgres://localhost/x?sslmode=no-verify';",
  '  requireTLS: false,',
])('is found, with its file and line: %s', (line) => {
  expect(unchecked('utils/new.js', `// a file\n${line}\n`).map((p) => p.at)).toEqual(['utils/new.js:2']);
});

it('a connection that checks is not found', () => {
  expect(unchecked('utils/new.js', 'const c = new Client({ ssl: { rejectUnauthorized: true, ca } });')).toEqual([]);
});
