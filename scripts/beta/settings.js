#!/usr/bin/env node
/**
 * Every setting of the beta, made and put straight into Parameter Store (story 10.2, criterion 9). Runs on
 * a Mac, with the sign-in of the person who works; never in a container.
 *
 *   node scripts/beta/settings.js list          names, where each comes from, and the public values for
 *                                               GitHub. Asks AWS nothing
 *   node scripts/beta/settings.js look          what `write` would do, by name
 *   node scripts/beta/settings.js write         does it, then checks. Safe to run again
 *   node scripts/beta/settings.js check         what is stored, with the release's own rules
 *   node scripts/beta/settings.js type <NAME>   one value that only the user has, typed without being shown
 *   node scripts/beta/settings.js bootstrap     the three values for making the database (infra/README.md)
 *     --site <koott-f>   its checkout, for its half of the rules; else the folder koott-f beside this one
 *
 * NO VALUE IS SHOWN: not on the screen, not in an error, not in an argument of a command (`ps` shows
 * those), not in a file. Whoever needs one reads it in the AWS console, Parameter Store.
 *
 * What is made by chance, and what the user typed, is never made again: a second run keeps it. What
 * follows from the set-up (addresses, buckets) and the fixed words are put right where they differ.
 *
 * /koott/staging/…  api, site, rest, release   as infra/README.md and deploy/release read them
 *                   fill                       only for the task that fills (scripts/beta/fill.js)
 *                   front                      the one password in front of the whole beta
 *                   bootstrap                  only while the database is made; delete it afterwards
 * What stands under api and site reaches every container of the app, so the last three never go there.
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const jwt = require('jsonwebtoken');
const env = require('../../config/env');
const release = require('../../deploy/release/settings');
const names = require('../../deploy/release/names').aws('staging');
const { validatePassword } = require('../../utils/passwordPolicy');

const ENVIRONMENT = 'staging';
const KEY = `alias/koott-${ENVIRONMENT}`;
const at = (key) => `/koott/${ENVIRONMENT}/${key}`;
const DATABASE = 'koott'; // bootstrap-database.js makes this one
const CHECKED = 'sslmode=verify-full&sslrootcert=/app/certs/rds-global-bundle.pem';
const STAND_IN = 'stand-in-';
/** Of names without a login: mail to .invalid can reach nobody. */
const NOBODY = 'nobody@koott.invalid';

const random = () => crypto.randomBytes(32).toString('base64url');
/** For a person to type: no letter that looks like another. */
function readable() {
  const letters = 'abcdefghjkmnpqrstuvwxyz23456789';
  return Array.from({ length: 4 }, () => Array.from({ length: 4 }, () => letters[crypto.randomInt(letters.length)]).join('')).join('-');
}
/** One that koott-b itself takes as a password. */
function loginPassword() {
  for (;;) { const p = `${readable()}-K7!`; if (validatePassword(p).valid) return p; }
}
const passwordIn = (url) => { try { return decodeURIComponent(new URL(url).password) || null; } catch (_) { return null; } };
const loginIn = (url) => { try { return new URL(url).username; } catch (_) { return null; } };
/** Is the key of the database API signed with PostgREST's secret, for the role that koott-b needs? */
function fits(key, secret) {
  try { return jwt.verify(key, secret, { algorithms: ['HS256'] }).role === 'service_role'; } catch (_) { return false; }
}

/** The beta's addresses. They are the final ones from the start, also while `namesOn` is still off. */
function addressesOf(infra) {
  const [site] = infra.siteNames; const [api] = infra.apiNames;
  if (!site || !api || !infra.mediaName) throw new Error('infra/settings/staging.json does not name the site, the API and the media yet');
  return { name: site, site: `https://${site}`, api: `https://${api}`, media: `https://${infra.mediaName}` };
}

/** The site's build settings: public, every browser can read them. The user puts them into GitHub's environment staging-prepare. */
const forGitHub = (a) => ({
  NEXT_PUBLIC_API_URL: `${a.api}/api`, NEXT_PUBLIC_SITE_URL: a.site, NEXT_PUBLIC_APP_URL: a.site,
  NEXT_PUBLIC_ALLOW_INDEXING: 'false', NEXT_PUBLIC_GOOGLE_SIGN_IN: 'direct', NEXT_PUBLIC_ERROR_TRACKING: 'on',
  NEXT_PUBLIC_ENABLE_DEV_PAGES: 'google-sign-in', // opens the test page of Google sign-in and no other; koott-f refuses any value for production
  // Its default puts made-up stories and videos on real therapists' pages.
  NEXT_PUBLIC_DEMO_MEDIA: 'false', NEXT_PUBLIC_FREE_ASSESSMENT_PSYCHOLOGIST_EMAIL: 'assessment@koott.invalid',
});

/**
 * [{ key: 'api/JWT_SECRET', from, secret, value }]. `value(have)` gives what has to stand there; `have(key)`
 * is what stands there now, or what this same run has just made. In this order: a later one can need an
 * earlier one. from: 'made' | 'the user' (a stand-in until then) | 'the set-up' | 'fixed'
 */
function plan({ infra, outputs = {} }) {
  const a = addressesOf(infra);
  const list = [];
  const add = (key, from, secret, value) => list.push({ key, from, secret, value });
  const made = (key, make = random) => add(key, 'made', true, (have) => have(key) || make());
  const same = (key, as) => add(key, 'made', true, (have) => have(as));
  const fixed = (place, values) => Object.entries(values).forEach(([name, v]) => add(`${place}/${name}`, 'fixed', false, () => v));
  const setUp = (key, value) => add(key, 'the set-up', false, () => value);
  // A stand-in for a secret is made by chance: a known one would let anybody send us a "payment".
  const user = (name, secret, start = '') => add(`api/${name}`, 'the user', secret, (have) => have(`api/${name}`) || `${start}${STAND_IN}${random()}`);
  const login = (key, who, way) => add(key, 'made', true, (have) => `postgresql://${who}:${encodeURIComponent(passwordIn(have(key)) || random())}@${outputs.DatabaseAddress}:5432/${DATABASE}?${way}`);

  fixed('api', {
    NODE_ENV: 'production', KOOTT_ENV: ENVIRONMENT, TRUST_PROXY_HOPS: '2', REGION: infra.region, ERROR_TRACKING: 'on',
    FRONTEND_URL: a.site, ALLOWED_ORIGINS: a.site, SESSION_COOKIE_DOMAIN: a.name, SESSION_COOKIE_NAME: 'koott_beta_session', FRONTEND_REVALIDATE_URL: `${a.site}/api/revalidate`,
    STORAGE_MODE: 's3', S3_REGION: infra.region, MEDIA_URL: a.media,
    GOOGLE_SIGN_IN: 'direct', GOOGLE_SIGN_IN_RETURN_URLS: `${a.site}/auth/callback`, GOOGLE_REDIRECT_URI: `${a.site}/auth/google-calendar/callback`, GOOGLE_OAUTH_REDIRECT_URI: `${a.api}/api/oauth2/callback`,
    RAZORPAY_USE_PRODUCTION: 'off', LIVE_JOBS: 'on',
    // Nothing goes out. The sender of each WhatsApp message is Interakt where nothing is said.
    EMAILS_OFF: 'on', EMAIL_USER: NOBODY, SHEET_WRITING: 'off', META_CAPI_ENABLED: 'off',
    ...Object.fromEntries(env.SETTINGS.filter((s) => s.name.startsWith('WHATSAPP_SEND_')).map((s) => [s.name, 'off'])),
    ANALYTICS_ENV: ENVIRONMENT, // else its events count as production's
    FREE_ASSESSMENT_PSYCHOLOGIST_EMAIL: 'assessment@koott.invalid', // else a real one
    // Demanded, and used by nothing: there is no Supabase here.
    SUPABASE_URL: 'https://supabase.invalid',
    // Part of every name inside production's network (infra/lib/parts.js): the beta refuses such an address.
    PRODUCTION_SUPABASE_REFS: 'koott-production',
  });
  setUp('api/DATABASE_API_URL', outputs.DatabaseApi);
  setUp('api/S3_PRIVATE_BUCKET', outputs.PrivateBucket);
  setUp('api/S3_PUBLIC_BUCKET', outputs.PublicBucket);
  login('api/DATABASE_URL', 'koott_owner', CHECKED);
  login('rest/PGRST_DB_URI', 'authenticator', 'sslmode=require'); // its image has no list of signers: infra/README.md
  made('rest/PGRST_JWT_SECRET');
  add('api/DATABASE_API_KEY', 'made', true, (have) => {
    const [key, secret] = [have('api/DATABASE_API_KEY'), have('rest/PGRST_JWT_SECRET')];
    return fits(key, secret) ? key : jwt.sign({ role: 'service_role', iss: `koott-${ENVIRONMENT}` }, secret, { algorithm: 'HS256', expiresIn: '10y' });
  });
  ['JWT_SECRET', 'CONTACT_RELAY_SECRET', 'SITE_CALL_SECRET', 'FRONTEND_REVALIDATE_SECRET', 'LISTING_WEBHOOK_SECRET', 'REQUEST_SIGNING_SECRET', 'SUPABASE_ANON_KEY', 'SUPABASE_SERVICE_ROLE_KEY'].forEach((name) => made(`api/${name}`));
  made('api/EMAIL_PASSWORD', () => `${STAND_IN}${random()}`);
  made('api/KNOWN_PASSWORD_RULES', () => JSON.stringify([`made-up-${random()}`]));
  user('RAZORPAY_TEST_KEY_ID', false, 'rzp_test_');
  user('RAZORPAY_TEST_KEY_SECRET', true);
  user('RAZORPAY_TEST_WEBHOOK_SECRET', true);
  user('GOOGLE_SIGN_IN_CLIENT_ID', false);
  user('GOOGLE_SIGN_IN_CLIENT_SECRET', true);
  // The calendar's client is not wanted on the beta, so nobody is asked for it.
  made('api/GOOGLE_CLIENT_SECRET', () => `${STAND_IN}${random()}`);
  fixed('api', { GOOGLE_CLIENT_ID: `${STAND_IN}no-calendar` });

  fixed('site', { SESSION_COOKIE_NAME: 'koott_beta_session' });
  same('site/CONTACT_RELAY_SECRET', 'api/CONTACT_RELAY_SECRET');
  same('site/SITE_CALL_SECRET', 'api/SITE_CALL_SECRET');
  same('site/REVALIDATE_SECRET', 'api/FRONTEND_REVALIDATE_SECRET');

  fixed('release', { 'site-address': a.site, 'api-address': a.api, 'database-copy': 'off' });
  setUp('release/site-front', outputs.SiteAddress);
  setUp('release/api-front', outputs.ApiAddress);

  made('fill/DEMO_USERS_PASSWORD', loginPassword);
  fixed('fill', { LISTING_WEBHOOK_URL: `${a.api}/api/internal/listing-changed` });
  made('front/SITE_PASSWORD', readable);
  return list;
}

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
    child.on('error', (err) => refused(err.code === 'ENOENT' ? 'NotInstalled' : 'Failed'));
    child.on('close', (code) => {
      if (code === 127 && value.length) { refused('NotInstalled'); return; } // bash found no such command
      if (code !== 0) { refused(/\((\w+)\) when calling/.exec(wrong)?.[1] || 'Failed'); return; }
      try { resolve(said.trim() ? JSON.parse(said) : {}); } catch (_) { refused('NoJson'); }
    });
  });
}

const STACKS = { data: ['DatabaseAddress', 'PrivateBucket', 'PublicBucket'], services: ['DatabaseApi'], front: ['SiteAddress', 'ApiAddress'] };
async function outputsOf(call) {
  const out = {};
  for (const [stack, wanted] of Object.entries(STACKS)) {
    const name = `koott-${ENVIRONMENT}-${stack}`;
    const found = await call('cloudformation', 'describe-stacks', { StackName: name }).catch((err) => { throw err.code === 'ValidationError' ? new Error(`There is no ${name} here: another account is signed in, or it has not been deployed yet`) : err; });
    for (const { OutputKey, OutputValue } of found.Stacks[0].Outputs || []) out[OutputKey] = OutputValue;
    const gone = wanted.filter((w) => !out[w]);
    if (gone.length) throw new Error(`${name} does not say its ${gone.join(', ')}`);
  }
  return out;
}

/** Everything under /koott/staging: key → { value, sealed }. */
async function storedIn(call) {
  const { Parameters } = await call('ssm', 'get-parameters-by-path', { Path: at('').slice(0, -1), Recursive: true, WithDecryption: true });
  return new Map((Parameters || []).map((p) => [p.Name.slice(at('').length), { value: p.Value, sealed: p.Type === 'SecureString' }]));
}
/** `isNew`: AWS refuses it when somebody else has stored one meanwhile. */
const put = (call, { key, secret, value }, isNew) => call('ssm', 'put-parameter', { Name: at(key), Value: value, Overwrite: !isNew, ...(secret ? { Type: 'SecureString', KeyId: KEY } : { Type: 'String' }) })
  .catch((err) => { throw new Error(`${at(key)} was not stored: ${err.message}`); });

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

/** The lines of what is wrong: names and reasons. */
async function problemsOf({ stored, list, infra, siteFolder }) {
  const of = (place) => Object.fromEntries([...stored].filter(([k]) => k.startsWith(`${place}/`)).map(([k, v]) => [k.slice(place.length + 1), v.value]));
  const [api, site, rest, forRelease] = ['api', 'site', 'rest', 'release'].map(of);
  const out = [];
  const say = (place, all) => all.forEach(({ name, problem }) => out.push(`${place}/${name}: ${problem}`));
  say('api', release.problems(ENVIRONMENT, api));
  const rules = await siteRules(siteFolder);
  if (rules) {
    const build = forGitHub(addressesOf(infra));
    say('site', rules.problems(ENVIRONMENT, 'run', site));
    say('GitHub', rules.problems(ENVIRONMENT, 'build', build));
    say('site', release.pairProblems(api, rules.SETTINGS, { ...build, ...site }));
  } else out.push(`site: its rules were not looked at, there is no koott-f in ${siteFolder} (--site)`);
  if (loginIn(api.DATABASE_URL) !== 'koott_owner') say('api', [{ name: 'DATABASE_URL', problem: 'is not the login koott_owner' }]);
  if (loginIn(rest.PGRST_DB_URI) !== 'authenticator') say('rest', [{ name: 'PGRST_DB_URI', problem: 'is not the login authenticator' }]);
  if (!fits(api.DATABASE_API_KEY, rest.PGRST_JWT_SECRET)) say('api', [{ name: 'DATABASE_API_KEY', problem: 'is not signed with rest/PGRST_JWT_SECRET for service_role' }]);
  names.values.filter((name) => !forRelease[name]).forEach((name) => say('release', [{ name, problem: name === 'task-network' ? 'is missing: the stack services writes it' : 'is missing' }]));
  list.forEach(({ key, secret }) => {
    const is = stored.get(key);
    if (!is) out.push(`${key}: is missing`);
    else if (secret && !is.sealed) out.push(`${key}: is a secret and not stored as SecureString`);
  });
  // No live key anywhere in the account (criterion 7).
  stored.forEach(({ value }, key) => { if (/rzp_live_/.test(value)) out.push(`${key}: is a live key of Razorpay`); });
  return [...new Set(out)];
}

/** One line from the keyboard, without showing it. */
function typed(question, { input = process.stdin, output = process.stdout } = {}) {
  if (!input.isTTY) return Promise.reject(new Error('This asks a person at a keyboard, and there is none'));
  return new Promise((resolve, reject) => {
    let text = '';
    output.write(question);
    input.setRawMode(true); input.setEncoding('utf8'); input.resume();
    const end = (fn) => { input.setRawMode(false); input.pause(); input.off('data', on); output.write('\n'); fn(); };
    const on = (chunk) => {
      for (const c of chunk.replace(/\x1b\[20[01]~/g, '')) { // the marks around a pasted text
        if (c === '\r' || c === '\n') { end(() => resolve(text)); return; }
        if (c === '\x03') { end(() => reject(new Error('Broken off. Nothing was stored'))); return; }
        text = c === '\x7f' || c === '\b' ? text.slice(0, -1) : text + c;
      }
    };
    input.on('data', on);
  });
}

/** → the exit code: 0 done, 1 not done or something is wrong. `call` and `ask` are given by the tests. */
async function run({ argv, out, call = null, ask = typed, infra = require('../../infra/settings/staging.json') }) {
  const [what, ...rest] = argv;
  const name = what === 'type' ? rest.shift() : null;
  const known = ['list', 'look', 'write', 'check', 'type', 'bootstrap'].includes(what);
  if (!known || !(rest.length === 0 || (rest.length === 2 && rest[0] === '--site'))) { out('Say list, look, write, check, type <NAME> or bootstrap (see the top of this file).'); return 1; }
  const siteFolder = path.resolve(rest[1] || path.join(__dirname, '../../../koott-f'));
  try {
    if (what === 'list') {
      plan({ infra }).forEach((s) => out(`${at(s.key).padEnd(58)} ${s.from}${s.secret ? ', secret' : ''}`));
      out('\nVariables of the environment staging-prepare on GitHub. They are public:');
      Object.entries(forGitHub(addressesOf(infra))).forEach(([k, v]) => out(`  ${k}=${v}`));
      return 0;
    }

    const aws = call || cli(names.region);
    const outputs = await outputsOf(aws); // first: another account has no such stack
    if (name !== null) {
      const own = plan({ infra }).find((s) => s.from === 'the user' && s.key === `api/${name}`);
      if (!own) { out(`Only these are typed: ${plan({ infra }).filter((s) => s.from === 'the user').map((s) => s.key.slice(4)).join(', ')}.`); return 1; }
      const value = (await ask(`${name}, not shown: `)).trim();
      if (!value || /\s/.test(value)) { out('That is empty or has a space in it. Nothing was stored.'); return 1; }
      if (/rzp_live_/.test(value) || (name === 'RAZORPAY_TEST_KEY_ID' && !value.startsWith('rzp_test_'))) { out('That is not a test key of Razorpay. Nothing was stored.'); return 1; }
      await put(aws, { ...own, value }, false);
      out(`${at(own.key)} is stored. The running API reads it after the next release.`);
      return 0;
    }

    let stored = await storedIn(aws);
    const list = plan({ infra, outputs });

    if (what === 'bootstrap') {
      const [owner, authenticator] = ['api/DATABASE_URL', 'rest/PGRST_DB_URI'].map((k) => passwordIn(stored.get(k)?.value));
      if (!owner || !authenticator) { out('Run write first: the two logins get the passwords that stand in the settings.'); return 1; }
      const { DBInstances } = await aws('rds', 'describe-db-instances', {});
      const arn = (DBInstances || []).find((d) => d.Endpoint?.Address === outputs.DatabaseAddress)?.MasterUserSecret?.SecretArn;
      if (!arn) { out('AWS does not say where the password of the database\'s admin is. Nothing was stored.'); return 1; }
      const { SecretString } = await aws('secretsmanager', 'get-secret-value', { SecretId: arn });
      let admin = {};
      try { admin = JSON.parse(SecretString); } catch (_) { /* its message would repeat the text */ }
      if (!admin.username || !admin.password) { out('The admin\'s login is not in the form that AWS describes. Nothing was stored.'); return 1; }
      const values = {
        ADMIN_DATABASE_URL: `postgresql://${encodeURIComponent(admin.username)}:${encodeURIComponent(admin.password)}@${outputs.DatabaseAddress}:5432/postgres?${CHECKED}`,
        DB_OWNER_PASSWORD: owner, DB_AUTHENTICATOR_PASSWORD: authenticator,
      };
      for (const [k, value] of Object.entries(values)) { await put(aws, { key: `bootstrap/${k}`, secret: true, value }, false); out(`stored: ${at(`bootstrap/${k}`)}`); }
      out('Once the database is made: delete these three, and have Secrets Manager change the admin\'s password.');
      return 0;
    }

    const changes = changesOf(list, stored);
    if (what !== 'check') {
      for (const c of changes) {
        if (what === 'write') await put(aws, c, c.isNew);
        out(`${what === 'write' ? '' : 'would be '}${c.isNew ? 'new' : 'changed'}: ${at(c.key)}`);
      }
      out(changes.length ? `${changes.length} of ${list.length} settings ${what === 'write' ? 'written' : 'would be written'}.` : `All ${list.length} settings stand as they should. Nothing to write.`);
      if (what === 'look') return 0;
      stored = await storedIn(aws);
    }
    const problems = await problemsOf({ stored, list, infra, siteFolder });
    problems.forEach((p) => out(`PROBLEM ${p}`));
    const waiting = list.filter((s) => s.from === 'the user' && String(stored.get(s.key)?.value).includes(STAND_IN)).map((s) => s.key.slice(4));
    if (waiting.length) out(`Still a stand-in, only the user has it: ${waiting.join(', ')}. The beta runs without.`);
    out(problems.length ? `${problems.length} problem(s).` : 'Checked: nothing is missing.');
    return problems.length ? 1 : 0;
  } catch (err) {
    out(`Stopped: ${err.message}.`);
    return 1;
  }
}

module.exports = { run, plan, changesOf, cli, typed, forGitHub, addressesOf };

if (require.main === module) run({ argv: process.argv.slice(2), out: (l) => console.log(l) }).then((code) => process.exit(code));
