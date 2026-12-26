/** The settings of production (story 10.4, requirement 4). AWS is a stand-in in memory; nothing here can reach the real one. */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const jwt = require('jsonwebtoken');
const { run, plan, keyboard, forGitHub, addressesOf, YOURS_ON_GITHUB } = require('../scripts/production/settings');
const { ASKED } = require('../scripts/production/asked');
const beta = require('../scripts/beta/settings');
const { cli } = require('../scripts/settings/shared');
const env = require('../config/env');
const release = require('../deploy/release/settings');
const sides = require('../scripts/database-copy/sides');

const infra = require('../infra/settings/production.json');
const REF = env.KNOWN_PRODUCTION_SUPABASE_REFS[0];
const OTHER_REF = env.KNOWN_PRODUCTION_SUPABASE_REFS[1];
const ADMIN = 'made:up/admin?pass#word@1';
const OLD_WORD = 'made up/live?pass#word@2';
const OUTPUTS = {
  'koott-production-data': { DatabaseAddress: 'db.example.invalid', PrivateBucket: 'files-1', PublicBucket: 'media-1' },
  'koott-production-services': { DatabaseApi: 'http://rest.koott-production.internal:3000' },
  'koott-production-front': { SiteAddress: 'site.example.invalid', ApiAddress: 'api.example.invalid' },
};
const key = (role, ref = REF) => jwt.sign({ role, ref }, 'made-up');
const old = (more = '', host = 'made-up-0.pooler.supabase.com:5432', user = `postgres.${REF}`) => `postgresql://${user}:[YOUR-PASSWORD]@${host}/postgres${more}`;

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'koott-settings-'));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));
fs.mkdirSync(path.join(dir, 'deploy/release'), { recursive: true });
/** A small koott-f: its rules are its own tests' business. */
fs.writeFileSync(path.join(dir, 'deploy/release/settings.mjs'), `
export const SETTINGS = [['SESSION_COOKIE_NAME', 'SESSION_COOKIE_NAME'], ['CONTACT_RELAY_SECRET', 'CONTACT_RELAY_SECRET'], ['SITE_CALL_SECRET', 'SITE_CALL_SECRET'], ['REVALIDATE_SECRET', 'FRONTEND_REVALIDATE_SECRET'], ['NEXT_PUBLIC_GOOGLE_SIGN_IN', 'GOOGLE_SIGN_IN'], ['SITE_ADDRESSES', 'SITE_ADDRESSES'], ['NEXT_PUBLIC_SUPABASE_URL']].map(([name, sameAs]) => ({ name, sameAs, when: name.startsWith('NEXT') || name === 'SITE_ADDRESSES' ? 'build' : 'run' }));
export const problems = (e, when, values) => SETTINGS.filter((s) => s.when === when && !values[s.name]).map((s) => ({ name: s.name, problem: 'is missing' }));
`);
const file = (name, text) => { const f = path.join(dir, name); fs.writeFileSync(f, typeof text === 'string' ? text : JSON.stringify(text, null, 2)); return f; };
const ACCOUNT = { type: 'service_account', client_email: 'made-up@made-up.example.com', private_key: '-----BEGIN PRIVATE KEY-----\nmade-up-key\n-----END PRIVATE KEY-----\n' };
const keyFile = file('key file.json', ACCOUNT);

/** What a person types for each. The key file as the Terminal writes a dragged one. */
const GOOD = {
  RAZORPAY_PROD_KEY_ID: 'rzp_live_madeup1', RAZORPAY_PROD_KEY_SECRET: 'typed-secret-1', RAZORPAY_PROD_WEBHOOK_SECRET: 'typed-secret-2-of-32-characters-',
  SUPABASE_URL: `https://${REF}.supabase.co/`, SUPABASE_ANON_KEY: key('anon'), SUPABASE_SERVICE_ROLE_KEY: key('service_role'),
  GOOGLE_CLIENT_ID: '123-madeup.apps.googleusercontent.com', GOOGLE_CLIENT_SECRET: 'typed-secret-3', EMAIL_USER: 'mail@example.com', EMAIL_PASSWORD: 'abcd efgh ijkl mnop',
  INTERAKT_API_KEY: 'typed-secret-4', COMPANY_ADMIN_EMAIL: 'one@example.com, two@example.com', ASSESSMENT_REPORT_EMAIL: 'three@example.com', DAILY_REPORT_RECIPIENTS: 'four@example.com', DAILY_REPORT_ALERT_RECIPIENTS: 'five@example.com',
  OPERATIONS_WHATSAPP_NUMBER: '+91 98765 43210', SHARE_TASKS_SINCE: '2027-03-04', KNOWN_PASSWORD_RULES: ['made-up-word-1', 'made-up-word-2', ''],
  GOOGLE_SERVICE_ACCOUNT_JSON: `${keyFile.replace(/ /g, '\\ ')} `, PAYMENT_ALERT_EMAIL: 'six@example.com', OVERBOOKING_ALERT_EMAIL: 'seven@example.com', CRAWLER_ALERT_RECIPIENTS: 'eight@example.com',
};
const everything = Object.values(GOOD).flat();

function account({ stacks = OUTPUTS } = {}) {
  const store = new Map([['/koott/production/release/task-network', { Value: 'subnet-1 sg-1 ENABLED', Type: 'String' }]]);
  const calls = []; const printed = []; const secrets = new Set([ADMIN, OLD_WORD, encodeURIComponent(OLD_WORD), encodeURIComponent(ADMIN)]);
  let failAt = Infinity;
  const refuse = (code) => { throw Object.assign(new Error(`AWS refused (${code})`), { code }); };
  const call = async (service, what, input) => {
    calls.push([what, input]);
    if (what === 'describe-stacks') return stacks[input.StackName] ? { Stacks: [{ Outputs: Object.entries(stacks[input.StackName]).map(([OutputKey, OutputValue]) => ({ OutputKey, OutputValue })) }] } : refuse('ValidationError');
    if (what === 'get-parameters-by-path') return { Parameters: [...store].filter(([Name]) => Name.startsWith(`${input.Path}/`)).map(([Name, p]) => ({ Name, ...p })) };
    if (what === 'put-parameter') {
      if (calls.filter(([w]) => w === 'put-parameter').length > failAt) refuse('Throttled');
      if (store.has(input.Name) && !input.Overwrite) refuse('ParameterAlreadyExists');
      if (input.Type === 'SecureString') secrets.add(input.Value);
      store.set(input.Name, { Value: input.Value, Type: input.Type, KeyId: input.KeyId }); return {};
    }
    if (what === 'describe-db-instances') return { DBInstances: [{ Endpoint: { Address: 'db.example.invalid' }, MasterUserSecret: { SecretArn: 'arn:made-up' } }] };
    if (what === 'get-secret-value') return { SecretString: JSON.stringify({ username: 'koott_admin', password: ADMIN }) };
    throw new Error(`not expected: ${service} ${what}`);
  };
  /** `answers`: a list in order, or an object by the name in the question. */
  const go = async (argv, answers = [], more = {}) => {
    const said = []; const asked = []; let closed = 0;
    const left = Array.isArray(answers) ? [...answers] : null; const by = new Map(Object.entries(left ? {} : answers).map(([k, v]) => [k, [v].flat()])); let last;
    const ask = async (q) => { asked.push(q); if (left) return left.shift() ?? ''; last = by.has(q.split(',')[0]) ? q.split(',')[0] : last; return by.get(q.startsWith('The next') ? last : q.split(',')[0])?.shift() ?? ''; };
    const code = await run({ argv: [...argv, '--allow-production', '--site', dir], out: (l) => said.push(l), call, open: () => ({ ask, close: () => { closed += 1; } }), infra, ...more });
    printed.push(...said, ...asked);
    return { code, text: said.join('\n'), asked, closed };
  };
  const value = (k) => store.get(`/koott/production/${k}`)?.Value;
  const set = (k, Value, Type = 'SecureString') => store.set(`/koott/production/${k}`, { Value, Type });
  return { store, calls, call, go, value, set, printed, secrets, puts: () => calls.filter(([w]) => w === 'put-parameter').map(([, i]) => i), failAfter: (n) => { failAt = n; } };
}
async function full() { const a = account(); await a.go(['write']); await a.go(['ask'], GOOD); return a; }

it('write, ask and check: everything stands, sealed with production\'s key, and no value was shown', async () => {
  const a = account();
  const w = await a.go(['write']);
  expect([w.code, w.asked]).toEqual([0, []]);
  expect(w.text).toContain('22 values are still to be typed: the command ask.');
  const r = await a.go(['ask'], GOOD);
  expect([r.code, r.closed]).toEqual([0, 1]);
  expect(r.text).toContain('Nothing is missing any more.');
  Object.keys(GOOD).forEach((n) => expect(r.text).toContain(`STORED: ${n}`));
  const c = await a.go(['check']);
  expect(c.text).toMatch(/NEEDED: none\nMISSING, NOTICED ONLY LATER: none\nALL RIGHT: \d+/);
  expect([c.code, c.text.split('\n').at(-1)]).toEqual([0, 'READY: nothing needed is missing.']);
  for (const command of ['bootstrap', 'admin', 'fresh-database']) expect((await a.go([command])).code).toBe(0);
  expect((await a.go(['old-database'], [old(), OLD_WORD])).code).toBe(0);
  expect((await a.go(['copy-login'])).code).toBe(0);

  const all = a.printed.join('\n');
  expect([...a.secrets, ...everything].filter((s) => s && all.includes(s.trim()))).toEqual([]);
  expect(all).not.toContain(dir); // nor where the key file lies
  const isSecret = new Map(env.SETTINGS.map((s) => [s.name, Boolean(s.secret)]));
  a.puts().forEach((p) => {
    expect(p.Name).toMatch(/^\/koott\/production\//);
    if (p.Type === 'SecureString') expect(p.KeyId).toBe('alias/koott-production');
    if (p.Name.includes('/api/')) expect([p.Name, p.Type === 'SecureString']).toEqual([p.Name, isSecret.get(p.Name.split('/').at(-1))]);
    if (/\/(task|bootstrap|rest)\//.test(p.Name)) expect(p.Type).toBe('SecureString');
  });
  // What was tidied up, and the file in one line.
  expect([a.value('api/EMAIL_PASSWORD'), a.value('api/SUPABASE_URL'), a.value('api/COMPANY_ADMIN_EMAIL'), a.value('api/OPERATIONS_WHATSAPP_NUMBER'), a.value('api/KNOWN_PASSWORD_RULES')])
    .toEqual(['abcdefghijklmnop', `https://${REF}.supabase.co`, 'one@example.com,two@example.com', '+919876543210', '["made-up-word-1","made-up-word-2"]']);
  expect(a.value('api/GOOGLE_SERVICE_ACCOUNT_JSON')).toBe(JSON.stringify(ACCOUNT));
});

it('nothing secret is an argument of the aws command', async () => {
  const log = path.join(dir, 'arguments'); const program = path.join(dir, 'aws');
  fs.writeFileSync(program, `#!${process.execPath}\nconst fs = require('fs');\nconst a = process.argv.slice(2);\nfs.appendFileSync(${JSON.stringify(log)}, a.join(' ') + '\\n');\nconst value = a.includes('--value') ? fs.readFileSync('/dev/stdin', 'utf8') : '';\nif (value.includes('fail-me')) { console.error('An error occurred (AccessDenied) when calling: ' + value); process.exit(254); }\nconst name = JSON.parse(a[a.indexOf('--cli-input-json') + 1]).StackName;\nconst outputs = ${JSON.stringify(OUTPUTS)}[name];\nconsole.log(JSON.stringify(outputs ? { Stacks: [{ Outputs: Object.entries(outputs).map(([OutputKey, OutputValue]) => ({ OutputKey, OutputValue })) }] } : { Parameters: [] }));\n`, { mode: 0o755 });
  const a = account();
  const call = cli('ap-south-1', program);
  expect((await a.go(['type', 'RAZORPAY_PROD_KEY_SECRET'], ['typed-secret-1'], { call })).code).toBe(0);
  const r = await a.go(['type', 'RAZORPAY_PROD_KEY_SECRET'], ['fail-me-secret'], { call });
  expect(r).toMatchObject({ code: 1, closed: 1, text: expect.stringContaining('Stopped: /koott/production/api/RAZORPAY_PROD_KEY_SECRET was not stored: AWS refused ssm put-parameter (AccessDenied).') });
  const args = fs.readFileSync(log, 'utf8');
  expect(args).toContain('/koott/production/api/RAZORPAY_PROD_KEY_SECRET');
  expect([args, r.text].filter((t) => /typed-secret-1|fail-me/.test(t))).toEqual([]);
}, 30000);

it('the pairs fit, and no made value stands in two places that are not a pair', async () => {
  const a = await full(); const v = a.value;
  await a.go(['bootstrap']); await a.go(['fresh-database']);
  expect(jwt.verify(v('api/DATABASE_API_KEY'), v('rest/PGRST_JWT_SECRET')).role).toBe('service_role');
  expect([v('site/CONTACT_RELAY_SECRET'), v('site/SITE_CALL_SECRET'), v('site/REVALIDATE_SECRET'), v('site/SESSION_COOKIE_NAME')]).toEqual([v('api/CONTACT_RELAY_SECRET'), v('api/SITE_CALL_SECRET'), v('api/FRONTEND_REVALIDATE_SECRET'), v('api/SESSION_COOKIE_NAME')]);
  const [owner, rest, fresh, admin] = ['api/DATABASE_URL', 'rest/PGRST_DB_URI', 'task/FRESH_DATABASE_URL', 'bootstrap/ADMIN_DATABASE_URL'].map((k) => new URL(v(k)));
  expect([owner.username, owner.host, owner.pathname, rest.username, rest.pathname]).toEqual(['koott_owner', 'db.example.invalid:5432', '/koott', 'authenticator', '/koott']);
  expect([v('bootstrap/DB_OWNER_PASSWORD'), v('bootstrap/DB_AUTHENTICATOR_PASSWORD'), decodeURIComponent(admin.password)]).toEqual([owner.password, rest.password, ADMIN]);
  expect(v('task/FRESH_DATABASE_URL')).toBe(v('api/DATABASE_URL').replace('/koott?', '/koott_fresh?'));
  expect(fresh.pathname).toBe('/koott_fresh');
  const all = ['JWT_SECRET', 'CONTACT_RELAY_SECRET', 'SITE_CALL_SECRET', 'FRONTEND_REVALIDATE_SECRET', 'LISTING_WEBHOOK_SECRET', 'REQUEST_SIGNING_SECRET'].map((n) => v(`api/${n}`)).concat(v('rest/PGRST_JWT_SECRET'), owner.password, rest.password);
  expect(new Set(all).size).toBe(all.length);
});

it('a second run changes nothing', async () => {
  const a = await full();
  const n = a.puts().length;
  expect((await a.go(['write'])).text).toMatch(/Nothing to write/);
  const r = await a.go(['ask'], GOOD);
  expect([r.text, r.asked, a.puts().length]).toEqual([expect.stringMatching(/^Nothing is left to be typed/m), [], n]);
  const w = account(); await w.go(['look']);
  expect(w.puts()).toEqual([]);
});

it('write that stops halfway goes on, and what it made stays', async () => {
  const a = account(); a.failAfter(30);
  expect(await a.go(['write'])).toMatchObject({ code: 1, text: expect.stringMatching(/Stopped: \/koott\/production\/.* was not stored/) });
  const before = new Map(a.store);
  a.failAfter(Infinity);
  expect((await a.go(['write'])).code).toBe(0);
  before.forEach((p, k) => expect([k, a.store.get(k)]).toEqual([k, p]));
});

it('ask that is stopped halfway goes on with what is missing', async () => {
  const a = account(); await a.go(['write']);
  let n = 0;
  const keys = { ask: async () => { n += 1; if (n === 3) throw Object.assign(new Error('x'), { code: 'BrokenOff' }); return ['rzp_live_madeup1', 'typed-secret-1'][n - 1]; }, close() {} };
  expect(await a.go(['ask'], [], { open: () => keys })).toMatchObject({ code: 1, text: expect.stringMatching(/Stopped\. What was stored before stays/) });
  const r = await a.go(['ask'], { ...GOOD, SHARE_TASKS_SINCE: '' });
  expect(r.text).toContain('20 values are missing');
  expect(r.asked.some((q) => q.startsWith('RAZORPAY_PROD_KEY_ID'))).toBe(false);
  expect(r.text).toContain('SHARE_TASKS_SINCE was skipped.');
  expect(r.text).toContain('Still missing and needed, 1: SHARE_TASKS_SINCE.');
});

it('type replaces only after a yes', async () => {
  const a = await full();
  expect((await a.go(['type', 'SHARE_TASKS_SINCE'], ['', '2027-02-02'])).text).toContain('SHARE_TASKS_SINCE was kept as it is.');
  expect(a.value('api/SHARE_TASKS_SINCE')).toBe('2027-03-04');
  const r = await a.go(['type', 'SHARE_TASKS_SINCE'], ['yes', '2027-02-02']);
  expect([r.code, r.text.includes('One is stored already.'), a.value('api/SHARE_TASKS_SINCE')]).toEqual([0, true, '2027-02-02']);
  // Both from the wrong one of the two projects: each can be put right, and check compares meanwhile.
  await a.go(['type', 'SUPABASE_URL'], ['yes', `https://${OTHER_REF}.supabase.co`]);
  expect((await a.go(['check'])).text).toMatch(/api\/SUPABASE_\w+: is not in the right form\. That belongs to another Supabase project/);
  expect((await a.go(['type', 'JWT_SECRET'], ['x'])).text).toMatch(/^Only these are typed/);
});

const LONG = 'x'.repeat(5000);
it.each([
  ['RAZORPAY_PROD_KEY_ID', 'rzp_test_madeup', /test key/], ['RAZORPAY_PROD_KEY_ID', 'something', /not a live key id/], ['RAZORPAY_PROD_KEY_SECRET', 'rzp_live_madeup1', /not the secret/],
  ['RAZORPAY_PROD_KEY_SECRET', 'a b', /space/], ['RAZORPAY_PROD_KEY_SECRET', 'one\ntwo', /more than one line/], ['RAZORPAY_PROD_KEY_SECRET', 'stand-in-abc', /made-up values of the beta/], ['RAZORPAY_PROD_KEY_SECRET', LONG, /too long/],
  ['RAZORPAY_PROD_WEBHOOK_SECRET', 'rzp_live_madeup1', /not the secret of a webhook/],
  ['RAZORPAY_PROD_WEBHOOK_SECRET', 'thirty-one-characters-are-short', /shorter than 32/], ['RAZORPAY_PROD_WEBHOOK_SECRET', 'long enough with spaces in it, yet refused', /space/],
  ['EMAIL_FROM', 'nobody', /not one mail address/], ['SMTP_PORT', '99999', /number of a port/], ['SMTP_SECURE', 'perhaps', /on or off/], ['INTERAKT_TPL_RESCHEDULED', 'Hello There', /space/], ['INTERAKT_TPL_RESCHEDULED', 'Hello!', /name of a template/],
  ['SUPABASE_URL', 'https://abcdefghijklmnopqrst.supabase.co', /not a live/], ['SUPABASE_URL', `https://${REF}.supabase.co/rest/v1`, /not the address/],
  ['SUPABASE_ANON_KEY', key('service_role'), /another key/], ['SUPABASE_SERVICE_ROLE_KEY', key('anon'), /another key/], ['SUPABASE_SERVICE_ROLE_KEY', key('service_role', 'other'), /not from a live/], ['SUPABASE_SERVICE_ROLE_KEY', 'hello-there', /begins with eyJ/],
  ['GOOGLE_CLIENT_ID', 'someone', /not the id/], ['GOOGLE_CLIENT_SECRET', '1-a.apps.googleusercontent.com', /not the secret/],
  ['EMAIL_USER', 'nobody', /not one mail address/], ['EMAIL_USER', 'a@example.com,b@example.com', /not one mail address/], ['COMPANY_ADMIN_EMAIL', 'a@example.com,nobody', /One of these/],
  ['OPERATIONS_WHATSAPP_NUMBER', '9876543210', /country code/], ['OPERATIONS_WHATSAPP_NUMBER', '+91123', /not a phone number/], ['SHARE_TASKS_SINCE', '31.01.2027', /not a day/], ['SHARE_TASKS_SINCE', '2027-02-30', /not a day/],
  ['KNOWN_PASSWORD_RULES', 'bad{word', /write it twice/], ['SMTP_HOST', 'https://mail', /name of a mail server/],
  ['GOOGLE_SERVICE_ACCOUNT_JSON', '/made/up/none.json', /no such file/], ['GOOGLE_SERVICE_ACCOUNT_JSON', '{"type":"x"}', /text of the file/],
  ['GOOGLE_SERVICE_ACCOUNT_JSON', file('plain.txt', 'hello'), /not JSON/], ['GOOGLE_SERVICE_ACCOUNT_JSON', file('client.json', { web: { client_id: 'x' } }), /file of a Google client/], ['GOOGLE_SERVICE_ACCOUNT_JSON', file('other.json', { a: 1 }), /not the key file/],
])('%s refuses a wrong form, says why and asks again', async (name, wrong, why) => {
  const a = account();
  const r = await a.go(['type', name], [wrong, '']);
  expect(r.text).toMatch(/Refused: .* Nothing was stored\. Please once more\./);
  expect(r.text).toMatch(why);
  expect([r.asked.length, a.puts(), r.text.includes(wrong)]).toEqual([2, [], false]);
});

it('a secret typed twice, and a whole list of rules as JSON', async () => {
  const a = account();
  await a.go(['type', 'RAZORPAY_PROD_KEY_SECRET'], ['typed-secret-1']);
  expect((await a.go(['type', 'INTERAKT_API_KEY'], ['typed-secret-1'])).text).toMatch(/the same as another secret/);
  await a.go(['type', 'KNOWN_PASSWORD_RULES'], ['{"staff":["made-up-word"]}']);
  expect(a.value('api/KNOWN_PASSWORD_RULES')).toBe('{"staff":["made-up-word"]}');
});

it('what is asked for is just what the release still misses after write', async () => {
  const a = account(); await a.go(['write']);
  const api = Object.fromEntries([...a.store].filter(([k]) => k.includes('/api/')).map(([k, p]) => [k.split('/').at(-1), p.Value]));
  const missing = release.problems('production', api).map((p) => p.name).sort();
  expect(ASKED.filter((x) => !x.later && !x.extra).map((x) => x.name).sort()).toEqual(missing);
});

it('check names each needed value that is missing, alone, and a later one does not stop it', async () => {
  const a = await full(); const all = new Map(a.store);
  const keysOf = [...plan({ infra }).map((s) => s.key), ...Object.keys(GOOD).map((n) => `api/${n}`), 'release/task-network'];
  for (const k of keysOf) {
    a.store.clear(); all.forEach((p, name) => a.store.set(name, p)); a.store.delete(`/koott/production/${k}`);
    const r = await a.go(['check']);
    const later = ASKED.find((x) => `api/${x.name}` === k)?.later;
    expect([k, r.code]).toEqual([k, later ? 0 : 1]);
    expect(r.text.split(later ? 'ONLY LATER' : 'AND NEEDED')[1].split('\n').slice(1).some((l) => l.startsWith(`  ${k}`))).toBe(true);
    expect(r.text).toMatch(later ? /READY: nothing needed is missing\.$/ : /NOT READY: \d+ needed setting\(s\) missing or wrong\.$/);
  }
  expect(a.printed.some((l) => [...a.secrets].some((s) => l.includes(s)))).toBe(false);
});

it.each([
  ['api/RAZORPAY_PROD_KEY_ID', 'rzp_test_madeup', 'String'], ['api/KOOTT_ENV', 'demo', 'String'], ['api/DATABASE_API_KEY', 'another'], ['site/REVALIDATE_SECRET', 'another'], ['api/JWT_SECRET', 'x'.repeat(40), 'String'],
  ['rest/PGRST_DB_URI', 'postgresql://authenticator:x@db.example.invalid:5432/other?sslmode=require'], ['task/FRESH_DATABASE_URL', 'postgresql://koott_owner:x@db.example.invalid:5432/koott'],
])('check refuses a wrong %s', async (k, value, type = 'SecureString') => {
  const a = await full(); a.set(k, value, type);
  const r = await a.go(['check']);
  expect([r.code, r.text.includes(`  ${k}: `), r.text.includes(value)]).toEqual([1, true, false]);
});

it('another account, no yes in the command, or another environment: nothing is stored', async () => {
  const a = account({ stacks: { 'koott-staging-data': {} } });
  for (const argv of [['write'], ['ask'], ['type', 'EMAIL_USER'], ['check'], ['bootstrap'], ['admin'], ['fresh-database'], ['old-database'], ['copy-login']]) {
    expect(await a.go(argv, ['mail@example.com'])).toMatchObject({ code: 1, text: expect.stringMatching(/There is no koott-production-data here/) });
  }
  expect(a.calls.every(([w]) => w === 'describe-stacks')).toBe(true);
  const b = account(); const said = [];
  for (const argv of [['write'], ['list'], ['write', '--target', 'staging', '--allow-production'], ['remove', '--allow-production'], []]) expect(await run({ argv, out: (l) => said.push(l), call: async () => { throw new Error('asked AWS'); }, infra })).toBe(1);
  expect([b.calls, said.join().includes('asked AWS')]).toEqual([[], false]);
});

it('a value of the beta is refused when typed and named by check, and neither is shown', async () => {
  const a = await full();
  const theirs = { 'api/JWT_SECRET': 'beta-made-up-secret-of-32-characters', 'api/EMAIL_USER': 'beta@example.com', 'api/DATABASE_URL': 'postgresql://koott_owner:beta-word@b.invalid/koott' };
  Object.entries(theirs).forEach(([k, Value]) => a.store.set(`/koott/staging/${k}`, { Value, Type: 'SecureString' }));
  for (const [name, text] of [['INTERAKT_API_KEY', theirs['api/JWT_SECRET']], ['EMAIL_USER', 'beta@example.com'], ['RAZORPAY_PROD_KEY_SECRET', 'beta-word']]) {
    const r = await a.go(['type', name], ['yes', text, '']);
    expect([r.text.includes('That is the beta\'s.'), r.text.includes(text)]).toEqual([true, false]);
  }
  a.set('api/JWT_SECRET', theirs['api/JWT_SECRET']);
  a.set('api/DATABASE_URL', a.value('api/DATABASE_URL').replace(/:[^:@]+@/, ':beta-word@'));
  const r = await a.go(['check']);
  expect([r.code, r.text]).toEqual([1, expect.stringMatching(/api\/DATABASE_URL: is the beta's[^]*api\/JWT_SECRET: is the beta's/)]);
  expect(Object.values(theirs).filter((v) => r.text.includes(v))).toEqual([]);
  expect(a.puts().some((p) => p.Name.startsWith('/koott/staging/'))).toBe(false);
});

describe('what a person moved stays', () => {
  it('the name of the database, in production', async () => {
    const a = await full();
    for (const k of ['api/DATABASE_URL', 'rest/PGRST_DB_URI']) a.set(k, a.value(k).replace('/koott?', '/koott_next?'));
    expect((await a.go(['write'])).text).toMatch(/Nothing to write/);
    a.store.delete('/koott/production/rest/PGRST_DB_URI');
    await a.go(['write']);
    expect(['api/DATABASE_URL', 'rest/PGRST_DB_URI'].map((k) => new URL(a.value(k)).pathname)).toEqual(['/koott_next', '/koott_next']);
  });
  it('the switches: the first word is written once, and check says which were moved', async () => {
    const a = await full();
    a.set('api/LIVE_JOBS', 'on', 'String'); a.set('release/database-copy', 'on', 'String');
    expect((await a.go(['write'])).text).toMatch(/Nothing to write/);
    expect(await a.go(['check'])).toMatchObject({ code: 0, text: expect.stringContaining('Not on its first word any more: api/LIVE_JOBS, release/database-copy.') });
  });
});

it('list asks AWS nothing, and names what the user adds at GitHub', async () => {
  const a = account(); const r = await a.go(['list']);
  expect([r.code, a.calls]).toEqual([0, []]);
  const build = forGitHub(addressesOf(infra));
  Object.entries(build).forEach(([k, v]) => expect(r.text).toContain(`  ${k}=${v}`));
  Object.keys(YOURS_ON_GITHUB).forEach((k) => expect(r.text).toContain(`  ${k}   `));
  expect([build.NEXT_PUBLIC_ALLOW_INDEXING, build.NEXT_PUBLIC_DEMO_MEDIA, build.NEXT_PUBLIC_ENABLE_DEV_PAGES]).toEqual(['true', 'false', undefined]);
  expect(plan({ infra }).filter((s) => s.from === 'fixed' || s.from === 'first word').every((s) => s.why)).toBe(true);
});

describe('the login of the live database', () => {
  it('is stored with the end koott-b wants, and copy-login makes the direct address from it', async () => {
    const a = await full();
    expect((await a.go(['copy-login'])).text).toMatch(/First the command old-database/);
    const r = await a.go(['old-database'], [old(), OLD_WORD]);
    expect(r.text).toContain('STORED: /koott/production/task/OLD_DATABASE_URL');
    const u = new URL(a.value('task/OLD_DATABASE_URL'));
    expect([decodeURIComponent(u.password), u.search]).toEqual([OLD_WORD, '?sslmode=verify-full&sslrootcert=/app/certs/supabase-root-2021.crt']);
    await a.go(['copy-login']); const first = a.value('task/COPY_LOGIN_URL');
    expect((await a.go(['copy-login'])).text).toMatch(/Nothing to store/);
    expect([a.value('task/COPY_LOGIN_URL'), new URL(first).host]).toEqual([first, `db.${REF}.supabase.co:5432`]);
    expect(sides.problems({ env: { NODE_ENV: 'production', KOOTT_ENV: 'production', COPY_LOGIN_URL: first }, allowProduction: true, needs: ['COPY_LOGIN_URL'] })).toEqual([]);
    expect((await a.go(['old-database'], ['', old(), OLD_WORD])).text).toContain('was kept as it is');
  });
  it.each([
    ['another project', old('', undefined, 'postgres.abcdefghijklmnopqrst'), /not a live/], ['the direct address', `postgresql://postgres:x@db.${REF}.supabase.co:5432/postgres`, /Session pooler/],
    ['the other pooler', old('', 'made-up-0.pooler.supabase.com:6543'), /Transaction pooler/], ['a host of somebody else', old('', 'pooler.example.com:5432'), /Session pooler/], ['another host behind it', old('?host=evil.example.com'), /question mark/],
    ['a weaker end', old('?sslmode=require'), /question mark/], ['another login', old('', undefined, `reader.${REF}`), /login postgres/], ['no address', 'hello', /begins with postgresql/],
    ['a password with special signs in it', `postgresql://postgres.${REF}:a/b#c@made-up-0.pooler.supabase.com:5432/postgres`, /not an address/],
    ['the other live project than SUPABASE_URL', old('', undefined, `postgres.${OTHER_REF}`), /another Supabase project/],
  ])('refuses %s', async (_, text, why) => {
    const a = await full(); const n = a.puts().length;
    const r = await a.go(['old-database'], text.includes('[YOUR') ? [text, OLD_WORD, ''] : [text, '']);
    expect([r.text, a.puts().length]).toEqual([expect.stringMatching(why), n]);
    expect(r.text).toMatch(/Refused: /);
    expect([text, OLD_WORD].filter((t) => r.text.includes(t))).toEqual([]);
  });
});

it('a password of the live database in square brackets, or with a space at an end, is refused with the reason', async () => {
  const a = await full(); const n = a.puts().length;
  const whole = old().replace('[YOUR-PASSWORD]', '[made-up-word]');
  for (const [answers, why] of [[[old(), '[made-up-word]'], /square brackets/], [[whole], /square brackets/], [[old(), ' made-up-word'], /space at its start or end/], [[old(), 'made-up-word '], /space at its start or end/]]) {
    const r = await a.go(['old-database'], [...answers, '']);
    expect([r.text, a.puts().length, r.text.includes('made-up-word')]).toEqual([expect.stringMatching(why), n, false]);
  }
});

describe('an address that is stored but not readable makes no new password', () => {
  it.each([
    ['api/DATABASE_URL', 'postgresql://koott_owner:made/up@db.example.invalid:5432/koott'], ['rest/PGRST_DB_URI', 'postgresql://authenticator@db.example.invalid:5432/koott'],
  ])('%s', async (k, value) => {
    const a = await full(); a.set(k, value); a.store.delete('/koott/production/api/JWT_SECRET');
    const n = a.puts().length;
    const r = await a.go(['write']);
    expect(r).toMatchObject({ code: 1, text: expect.stringContaining(`/koott/production/${k} is stored, but no password can be read from it`) });
    expect([a.puts().length, a.value(k), r.text.includes(value)]).toEqual([n, value, false]);
    const c = await a.go(['check']);
    expect([c.code, c.text.includes(`  ${k}: `)]).toEqual([1, true]);
  });
  it('the login of the copy', async () => {
    const a = await full(); await a.go(['old-database'], [old(), OLD_WORD]);
    a.set('task/COPY_LOGIN_URL', 'made-up');
    expect(await a.go(['copy-login'])).toMatchObject({ code: 1, text: expect.stringContaining('task/COPY_LOGIN_URL is stored, but no password') });
    expect(a.value('task/COPY_LOGIN_URL')).toBe('made-up');
  });
});

it('a sign-in that ran out is said, before anything is typed', async () => {
  const a = await full();
  const ended = Object.assign(new Error('the sign-in to AWS has run out'), { code: 'SignInEnded' });
  const call = async (service, what, input) => { if (input.Path === '/koott/staging') throw ended; return a.call(service, what, input); };
  const r = await a.go(['type', 'EMAIL_USER'], ['mail@example.com'], { call });
  expect([r.code, r.asked, r.text]).toEqual([1, [], 'Stopped: the sign-in to AWS has run out.']);
});

describe('a secret that is stored as plain text', () => {
  it.each([['api/RAZORPAY_PROD_KEY_SECRET', /Delete it first in the console/], ['api/JWT_SECRET', /Delete it first in the console/], ['api/DATABASE_URL', /with the same value/]])('check says what to do with %s', async (k, what) => {
    const a = await full(); a.set(k, a.value(k), 'String');
    const r = await a.go(['check']);
    const line = r.text.split('\n').find((l) => l.startsWith(`  ${k}: `));
    expect([r.code, line]).toEqual([1, expect.stringMatching(what)]);
  });
  it.each(['HierarchyTypeMismatch', 'HierarchyTypeMismatchException'])('AWS does not change its kind (%s): the name, and what to do', async (code) => {
    const a = await full(); a.set('api/JWT_SECRET', a.value('api/JWT_SECRET'), 'String');
    const call = async (service, what, input) => { if (what === 'put-parameter') throw Object.assign(new Error(`AWS refused (${code})`), { code }); return a.call(service, what, input); };
    expect(await a.go(['write'], [], { call })).toMatchObject({ code: 1, text: expect.stringMatching(/\/koott\/production\/api\/JWT_SECRET was not stored: .*Delete it first in the console/) });
  });
  it('and where AWS does change it, write puts it right', async () => {
    const a = await full(); const was = a.value('api/JWT_SECRET'); a.set('api/JWT_SECRET', was, 'String');
    expect((await a.go(['write'])).code).toBe(0);
    expect(a.store.get('/koott/production/api/JWT_SECRET')).toMatchObject({ Value: was, Type: 'SecureString' });
  });
});

it('what may stand at Render beside the 22 is named, and asked only by type', async () => {
  const a = account(); await a.go(['write']);
  const names = ['EMAIL_REPLY_TO', 'EMAIL_FROM', 'SMTP_HOST', 'SMTP_PORT', 'SMTP_SECURE', 'INTERAKT_TPL_BOOKING_CONFIRMATION', 'INTERAKT_TPL_SESSION_NOTIFICATION', 'INTERAKT_TPL_RESCHEDULED', 'INTERAKT_TPL_SESSION_FOLLOW_UP', 'INTERAKT_TPL_SESSION_REMINDER'];
  const r = await a.go(['ask'], GOOD);
  expect(r.text).toContain(`Only if it stands at Render, each with type <NAME>: ${names.join(', ')}.`);
  expect(r.asked.some((q) => names.some((n) => q.startsWith(`${n},`)))).toBe(false);
  for (const [name, text, kept] of [['EMAIL_FROM', 'from@example.com', 'from@example.com'], ['SMTP_PORT', '465', '465'], ['SMTP_SECURE', 'true', 'on'], ['INTERAKT_TPL_RESCHEDULED', 'made_up_v2', 'made_up_v2']]) {
    await a.go(['type', name], [text]); expect(a.value(`api/${name}`)).toBe(kept);
  }
  expect((await a.go(['check'])).code).toBe(0);
});

it('bootstrap and admin say what has to be deleted, and delete nothing', async () => {
  const a = account();
  expect((await a.go(['bootstrap'])).text).toMatch(/Run write first/);
  await a.go(['write']);
  expect((await a.go(['bootstrap'])).text).toMatch(/DELETE AFTERWARDS[^]*once\.js bootstrap[^]*DB_OWNER_PASSWORD[^]*once\.js rights[^]*ADMIN_DATABASE_URL/);
  expect((await a.go(['check'])).text).toMatch(/Still stored: bootstrap\/ADMIN_DATABASE_URL/);
  expect((await a.go(['admin'])).text).toMatch(/DELETE ADMIN_DATABASE_URL AFTERWARDS/);
  expect(a.calls.some(([w]) => /delete/.test(w))).toBe(false);
});

it('the keyboard shows nothing, throws away what comes between two questions, and takes one line for one answer', async () => {
  const input = Object.assign(new EventEmitter(), { isTTY: true, raw: [], setRawMode(v) { this.raw.push(v); }, setEncoding() {}, resume() {}, pause() {} });
  const shown = [];
  const keys = keyboard({ input, output: { write: (t) => shown.push(t) }, quiet: 20 });
  input.emit('data', 'too-early\r');
  const one = keys.ask('One: '); input.emit('data', '\x1b[200~made-upx\x7f\x1b[201~'); input.emit('data', '\r');
  expect(await one).toBe('made-up');
  const two = keys.ask('Two: '); input.emit('data', 'first\nsecond'); input.emit('data', '\nthird\n');
  expect(await two).toMatch(/^first\nsecond/);
  const three = keys.ask('Three: '); input.emit('data', 'abc\x03');
  await expect(three).rejects.toMatchObject({ code: 'BrokenOff' });
  input.emit('data', '\x03');
  await expect(keys.ask('Four: ')).rejects.toMatchObject({ code: 'BrokenOff' });
  keys.close();
  expect([shown.join(''), input.raw]).toEqual(['One: \nTwo: \nThree: \n', [true, false]]);
  expect(() => keyboard({ input: { isTTY: false } })).toThrow(/asks a person/);
});

it('the beta and production share the plan\'s rule for a name, and not one name of a place', () => {
  const theirs = beta.plan({ infra: require('../infra/settings/staging.json') });
  const cookie = (list) => list.find((s) => s.key === 'api/SESSION_COOKIE_NAME').value();
  expect(cookie(theirs)).not.toBe(cookie(plan({ infra })));
  expect(cookie(plan({ infra }))).not.toBe('koott_session');
});

test('an address whose password only the database knows is copied before it is deleted', () => {
  const { sealAgain } = require('../scripts/settings/shared');
  for (const key of ['api/DATABASE_URL', 'rest/PGRST_DB_URI', 'task/COPY_LOGIN_URL', 'task/BACK_LOGIN_URL', 'task/SENDER_LOGIN_URL']) expect(sealAgain('production', key)).toMatch(/copy its value, delete it/);
  expect(sealAgain('production', 'api/EMAIL_PASSWORD')).toMatch(/^Delete it first/);
});
