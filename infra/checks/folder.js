/** What stands in the folder itself: nothing private, and nothing that has drifted from its source (story 9.1). */
const fs = require('fs');
const path = require('path');
const { GIVEN, REST } = require('../lib/parts');
const { table } = require('../cost/table');

const infra = path.join(__dirname, '..');
const root = path.join(infra, '..');
const read = (...at) => fs.readFileSync(path.join(...at), 'utf8');
const PRIVATE = [
  [/(?<![\w-])\d{12}(?![\w-])/, 'an account number'], [/(AKIA|ASIA)[0-9A-Z]{16}/, 'an access key'], [/-----BEGIN/, 'a private key'], [/\bpl-[0-9a-f]{8,}/, 'an id out of an account'],
  [/\b[\w.+-]+@[\w-]+\.[a-z]{2,}\b/i, 'an email address'], [/\d+-\w{32}\.apps\.googleusercontent/, 'a client id'], [/\w{20}\.supabase\.co/, 'the address of a database'], [/rzp_(live|test)_\w+/, 'a key of Razorpay'],
];
/** They hold these patterns themselves. */
const PATTERNS = ['folder.js', 'rules.js'];

function folder() {
  const wrong = [];
  const files = fs.readdirSync(infra, { recursive: true, withFileTypes: true }).filter((f) => f.isFile() && !/[\\/](node_modules|cdk\.out)([\\/]|$)/.test(f.parentPath) && f.name !== 'package-lock.json' && !PATTERNS.includes(f.name));
  for (const f of files) PRIVATE.filter(([re]) => re.test(read(f.parentPath, f.name))).forEach(([, what]) => wrong.push(`${f.name} holds ${what}`));
  if (fs.existsSync(path.join(infra, 'cdk.context.json'))) wrong.push('cdk.context.json is there: something was looked up in an account');
  if (read(infra, 'cost/README.md') !== `${table()}\n`) wrong.push('cost/README.md is old: npm run --silent cost > cost/README.md');
  const guide = read(infra, 'README.md');
  Object.keys(GIVEN).filter((g) => !guide.includes(`\`${g}\``)).forEach((g) => wrong.push(`README.md does not say what ${g} is`));

  // PostgREST on AWS is the one that is tried on the Mac.
  const compose = read(root, 'deploy/local-aws/compose.yaml');
  if (!compose.includes(`image: ${REST.image}`)) wrong.push('PostgREST has another image than deploy/local-aws/compose.yaml');
  const there = Object.fromEntries([...compose.matchAll(/^\s+(PGRST_\w+):\s*["']?([^"'#\n]*?)["']?\s*(?:#.*)?$/gm)].map(([, k, v]) => [k, v]));
  for (const k of new Set([...Object.keys(there), ...Object.keys(REST.settings)])) if (!REST.secrets.includes(k) && String(there[k]) !== REST.settings[k]) wrong.push(`${k} of PostgREST is ${REST.settings[k]}, and ${there[k]} on the Mac`);

  // koott-b's image takes in only what .dockerignore names.
  const ignore = read(root, '.dockerignore').split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
  if (ignore[0] !== '*' || ignore.some((l) => /^!(\*\*|\/?infra)/.test(l))) wrong.push('koott-b\'s image would hold infra');
  return wrong;
}

module.exports = { folder };
