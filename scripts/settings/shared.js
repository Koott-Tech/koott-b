/**
 * What the settings scripts of the beta and of production share (scripts/beta/settings.js,
 * scripts/production/settings.js): values made by chance, the `aws` command, the stacks' outputs,
 * Parameter Store. It runs on a Mac, never in a container.
 * Nothing here prints a value, puts one into an error or gives one to a command as an argument.
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const jwt = require('jsonwebtoken');

const DATABASE = 'koott'; // bootstrap-database.js makes this one
const CHECKED = 'sslmode=verify-full&sslrootcert=/app/certs/rds-global-bundle.pem';

const random = () => crypto.randomBytes(32).toString('base64url');
/** Is the key of the database API signed with PostgREST's secret, for the role that koott-b needs? */
function fits(key, secret) {
  try { return jwt.verify(key, secret, { algorithms: ['HS256'] }).role === 'service_role'; } catch (_) { return false; }
}
const passwordIn = (url) => { try { return decodeURIComponent(new URL(url).password) || null; } catch (_) { return null; } };
const loginIn = (url) => { try { return new URL(url).username; } catch (_) { return null; } };
/** The database an address names, or null. */
const databaseIn = (url) => { try { return /^\/([\w-]+)$/.exec(new URL(url).pathname)?.[1] || null; } catch (_) { return null; } };
/**
 * The word in an address that is stored, or a new one when none is stored. One that is stored and cannot be
 * read stops everything: the database knows its word, and with a new one the login would be locked out.
 */
function wordOf(address, name) {
  if (!address) return random();
  const word = passwordIn(address);
  if (!word) throw new Error(`${name} is stored, but no password can be read from it, so nothing was stored now. Look at it in the console, Parameter Store: it has to read postgresql://<login>:<password>@<server>:5432/<database>?..., and a special sign in the password is written with a percent sign (/ is %2F, @ is %40, # is %23)`);
  return word;
}
/**
 * The address of one of our two logins. Its password is made once. The name of the database stays the one
 * that is stored: during the copy the environment may stand on another one than `koott` (koott_next), and a
 * second run must not move it back. `other`: where the other login's address stands, if this one is not there.
 */
const loginAt = ({ at, have, key, other, who, host, way }) => `postgresql://${who}:${encodeURIComponent(wordOf(have(key), at(key)))}@${host}:5432/${databaseIn(have(key)) || databaseIn(have(other)) || DATABASE}?${way}`;

/** Our own words for a sign-in that ran out: aws says it with a code, or in a sentence without one. */
const ENDED = /\((ExpiredToken(Exception)?|UnrecognizedClientException|InvalidClientTokenId)\) when calling|(session|token) (associated with this profile )?has expired|reauthenticate|unable to locate credentials|error loading (sso token|login session token|authorization code)|error loading or redeeming/i;
/**
 * The `aws` command. A value to store goes in by its standard input, so it is no argument; the rest is names.
 * Only --value can take it from there: aws reads --cli-input-json more than once, and finds nothing the
 * second time (2.39.6). Its own words are not repeated.
 * Node's own "pipe" is a socket, and Linux does not open a socket by the name /dev/stdin. So bash puts a
 * real pipe there and then becomes the command itself: the time limit and the exit code stay the command's.
 */
const THROUGH_A_PIPE = 'command -v "$0" > /dev/null || exit 127; exec 3<&0; exec "$0" "$@" < <(exec cat <&3) 3<&-';
function cli(region, program = 'aws') {
  return (service, call, { Value, ...plain } = {}) => new Promise((resolve, reject) => {
    const value = Value === undefined ? [] : ['--value', 'file:///dev/stdin'];
    const args = [service, call, '--cli-input-json', JSON.stringify(plain), ...value, '--region', region, '--output', 'json', '--no-cli-pager'];
    const [run, given] = value.length ? ['bash', ['-c', THROUGH_A_PIPE, program, ...args]] : [program, args];
    const child = spawn(run, given, { stdio: ['pipe', 'pipe', 'pipe'], timeout: 60000, killSignal: 'SIGKILL', env: { ...process.env, AWS_RETRY_MODE: 'standard', AWS_MAX_ATTEMPTS: '5' } });
    let said = ''; let wrong = '';
    child.stdout.setEncoding('utf8').on('data', (d) => { said += d; });
    child.stderr.setEncoding('utf8').on('data', (d) => { wrong += d; });
    child.stdin.on('error', () => {}).end(Value ?? '');
    const refused = (code) => reject(Object.assign(new Error(`AWS refused ${service} ${call} (${code})`), { code }));
    const ended = () => reject(Object.assign(new Error('the sign-in to AWS has run out, or there is none yet. Sign in again and give the same command again; what is stored stays'), { code: 'SignInEnded' }));
    child.on('error', (err) => refused(err.code === 'ENOENT' ? 'NotInstalled' : 'Failed'));
    child.on('close', (code) => {
      if (code === 127 && value.length) { refused('NotInstalled'); return; } // bash found no such command
      if (code !== 0 && ENDED.test(wrong)) { ended(); return; }
      if (code !== 0) { refused(/\((\w+)\) when calling/.exec(wrong)?.[1] || 'Failed'); return; }
      try { resolve(said.trim() ? JSON.parse(said) : {}); } catch (_) { refused('NoJson'); }
    });
  });
}

const STACKS = { data: ['DatabaseAddress', 'PrivateBucket', 'PublicBucket'], services: ['DatabaseApi'], front: ['SiteAddress', 'ApiAddress'] };
/**
 * What a person does with a secret that stands there as plain text. AWS's own pages do not agree whether
 * storing it again changes its kind (API reference, PutParameter: no; the console's guide: with --overwrite),
 * so the way that always works. An address keeps its password: the database knows it.
 */
const sealAgain = (environment, key) => (/^(api\/DATABASE_URL|rest\/PGRST_DB_URI|task\/(COPY|BACK|SENDER)_LOGIN_URL)$/.test(key)
  ? `In the console, Parameter Store: copy its value, delete it, wait half a minute, and create it again with the same value as SecureString with the key alias/koott-${environment}`
  : 'Delete it first in the console, Parameter Store, wait half a minute, and store it again with the same command as the first time');
/** What belongs to one environment: its names, its stacks and its place in Parameter Store. */
function placeOf(environment) {
  const KEY = `alias/koott-${environment}`;
  const at = (key) => `/koott/${environment}/${key}`;
  async function outputsOf(call) {
    const out = {};
    for (const [stack, wanted] of Object.entries(STACKS)) {
      const name = `koott-${environment}-${stack}`;
      const found = await call('cloudformation', 'describe-stacks', { StackName: name }).catch((err) => { throw err.code === 'ValidationError' ? new Error(`There is no ${name} here: another account is signed in, or it has not been deployed yet`) : err; });
      for (const { OutputKey, OutputValue } of found.Stacks[0].Outputs || []) out[OutputKey] = OutputValue;
      const gone = wanted.filter((w) => !out[w]);
      if (gone.length) throw new Error(`${name} does not say its ${gone.join(', ')}`);
    }
    return out;
  }

  /** Everything under /koott/<environment>: key → { value, sealed }. */
  async function storedIn(call) {
    const { Parameters } = await call('ssm', 'get-parameters-by-path', { Path: at('').slice(0, -1), Recursive: true, WithDecryption: true });
    return new Map((Parameters || []).map((p) => [p.Name.slice(at('').length), { value: p.Value, sealed: p.Type === 'SecureString' }]));
  }
  /** `isNew`: AWS refuses it when somebody else has stored one meanwhile. */
  const put = (call, { key, secret, value }, isNew) => call('ssm', 'put-parameter', { Name: at(key), Value: value, Overwrite: !isNew, ...(secret ? { Type: 'SecureString', KeyId: KEY } : { Type: 'String' }) })
    .catch((err) => { throw new Error(`${at(key)} was not stored: ${/^HierarchyTypeMismatch/.test(err.code) ? `it is stored as ${secret ? 'plain text' : 'SecureString'}, and AWS does not change that. ${sealAgain(environment, key)}` : err.message}`); });
  /**
   * The login of the database's admin. AWS makes its password and keeps it in Secrets Manager.
   * → { url }, or { problem } in words
   */
  async function adminOf(call, outputs) {
    const { DBInstances } = await call('rds', 'describe-db-instances', {});
    const arn = (DBInstances || []).find((d) => d.Endpoint?.Address === outputs.DatabaseAddress)?.MasterUserSecret?.SecretArn;
    if (!arn) return { problem: 'AWS does not say where the password of the database\'s admin is. Nothing was stored.' };
    const { SecretString } = await call('secretsmanager', 'get-secret-value', { SecretId: arn });
    let admin = {};
    try { admin = JSON.parse(SecretString); } catch (_) { /* its message would repeat the text */ }
    if (!admin.username || !admin.password) return { problem: 'The admin\'s login is not in the form that AWS describes. Nothing was stored.' };
    return { url: `postgresql://${encodeURIComponent(admin.username)}:${encodeURIComponent(admin.password)}@${outputs.DatabaseAddress}:5432/postgres?${CHECKED}` };
  }
  return { at, outputsOf, storedIn, put, adminOf };
}

/** What has to be written: [{ key, secret, value, isNew }]. */
function changesOf(list, stored) {
  const now = new Map([...stored].map(([k, v]) => [k, v.value]));
  return list.flatMap(({ key, secret, value: of }) => {
    const value = of((k) => now.get(k));
    const old = stored.get(key);
    now.set(key, value);
    return old && old.value === value && old.sealed === secret ? [] : [{ key, secret, value, isNew: !old }];
  });
}

/** koott-f's list and its rules, from its checkout. */
async function siteRules(folder) {
  const file = path.join(folder, 'deploy/release/settings.mjs');
  if (!fs.existsSync(file)) return null;
  return import(require('url').pathToFileURL(file).href);
}

module.exports = { CHECKED, random, passwordIn, loginIn, databaseIn, fits, wordOf, loginAt, sealAgain, cli, placeOf, changesOf, siteRules };
