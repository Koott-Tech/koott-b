/** The settings of the beta (story 10.2, criterion 9). AWS is a stand-in in memory; nothing here can reach the real one. */
const fs = require('fs');
const os = require('os');
const path = require('path');
const jwt = require('jsonwebtoken');
const { run, cli, plan, typed, testCode } = require('../scripts/beta/settings');
const env = require('../config/env');
const { normalizePhone } = require('../utils/testNumbers');
const { validatePassword } = require('../utils/passwordPolicy');

const infra = { region: 'ap-south-1', siteNames: ['beta.koott.in'], apiNames: ['api.beta.koott.in'], mediaName: 'media.beta.koott.in' };
const ADMIN = 'made:up/admin?pass#word@1';
const OUTPUTS = {
  'koott-staging-data': { DatabaseAddress: 'db.example.invalid', PrivateBucket: 'files-1', PublicBucket: 'media-1' },
  'koott-staging-services': { DatabaseApi: 'http://rest.koott-staging.internal:3000' },
  'koott-staging-front': { SiteAddress: 'site.example.invalid', ApiAddress: 'api.example.invalid' },
};
/** A folder with a small koott-f: its rules are its own tests' business. */
const site = fs.mkdtempSync(path.join(os.tmpdir(), 'koott-f-'));
fs.mkdirSync(path.join(site, 'deploy/release'), { recursive: true });
fs.writeFileSync(path.join(site, 'deploy/release/settings.mjs'), `
export const SETTINGS = [['SESSION_COOKIE_NAME', 'SESSION_COOKIE_NAME'], ['CONTACT_RELAY_SECRET', 'CONTACT_RELAY_SECRET'], ['SITE_CALL_SECRET', 'SITE_CALL_SECRET'], ['REVALIDATE_SECRET', 'FRONTEND_REVALIDATE_SECRET'], ['NEXT_PUBLIC_GOOGLE_SIGN_IN', 'GOOGLE_SIGN_IN']].map(([name, sameAs]) => ({ name, sameAs, when: name.startsWith('NEXT') ? 'build' : 'run' }));
export const problems = (e, when, values) => SETTINGS.filter((s) => s.when === when && !values[s.name]).map((s) => ({ name: s.name, problem: 'is missing' }));
`);
afterAll(() => fs.rmSync(site, { recursive: true, force: true }));

function account({ stacks = OUTPUTS } = {}) {
  const store = new Map([['/koott/staging/release/task-network', { Value: 'subnet-1 sg-1 ENABLED', Type: 'String' }]]);
  const calls = [];
  const refuse = (code) => { throw Object.assign(new Error(`AWS refused (${code})`), { code }); };
  const call = async (service, what, input) => {
    calls.push([what, input]);
    if (what === 'describe-stacks') return stacks[input.StackName] ? { Stacks: [{ Outputs: Object.entries(stacks[input.StackName]).map(([OutputKey, OutputValue]) => ({ OutputKey, OutputValue })) }] } : refuse('ValidationError');
    if (what === 'get-parameters-by-path') return { Parameters: [...store].filter(([Name]) => Name.startsWith(`${input.Path}/`)).map(([Name, p]) => ({ Name, ...p })) };
    if (what === 'put-parameter') { if (store.has(input.Name) && !input.Overwrite) refuse('ParameterAlreadyExists'); store.set(input.Name, { Value: input.Value, Type: input.Type, KeyId: input.KeyId }); return {}; }
    if (what === 'describe-db-instances') return { DBInstances: [{ Endpoint: { Address: 'other.example.invalid' } }, { Endpoint: { Address: 'db.example.invalid' }, MasterUserSecret: { SecretArn: 'arn:made-up' } }] };
    if (what === 'get-secret-value') return { SecretString: JSON.stringify({ username: 'koott_admin', password: ADMIN }) };
    throw new Error(`not expected: ${service} ${what}`);
  };
  const go = async (argv, more = {}) => { const said = []; const code = await run({ argv: ['--site'].includes(argv.at(-2)) || argv[0] === 'list' ? argv : [...argv, '--site', site], out: (l) => said.push(l), call, infra, ...more }); return { code, text: said.join('\n') }; };
  const value = (key) => store.get(`/koott/staging/${key}`)?.Value;
  return { store, calls, go, value, puts: () => calls.filter(([w]) => w === 'put-parameter').map(([, i]) => i) };
}
/** Every stored text that is a secret, or could be one. */
const secretsOf = (a) => [...a.store].filter(([, p]) => p.Type === 'SecureString').map(([, p]) => p.Value);

it('one write stores everything the release asks for, and says no value', async () => {
  const a = account();
  const r = await a.go(['write']);
  expect(r).toEqual({ code: 0, text: expect.stringContaining('Checked: nothing is missing.') });
  expect(r.text).toMatch(/Still a stand-in, only the user has it: RAZORPAY_TEST_KEY_ID, RAZORPAY_TEST_KEY_SECRET, RAZORPAY_TEST_WEBHOOK_SECRET, GOOGLE_SIGN_IN_CLIENT_ID, GOOGLE_SIGN_IN_CLIENT_SECRET\./);
  const secrets = secretsOf(a);
  expect(secrets.length).toBeGreaterThan(20);
  expect(secrets.filter((s) => r.text.includes(s))).toEqual([]);
  // Every secret of koott-b is sealed with our own key, whichever name it has.
  a.puts().forEach((p) => { if (p.Type === 'SecureString') expect(p.KeyId).toBe('alias/koott-staging'); });
  const named = new Map(env.SETTINGS.map((s) => [s.name, Boolean(s.secret)]));
  const open = [...a.store].filter(([k, p]) => k.startsWith('/koott/staging/api/') && named.get(k.split('/').at(-1)) !== (p.Type === 'SecureString')).map(([k]) => k);
  expect(open).toEqual([]);
});

it('the pairs fit', async () => {
  const a = account();
  await a.go(['write']);
  const v = a.value;
  expect(jwt.verify(v('api/DATABASE_API_KEY'), v('rest/PGRST_JWT_SECRET')).role).toBe('service_role');
  expect([v('site/CONTACT_RELAY_SECRET'), v('site/SITE_CALL_SECRET'), v('site/REVALIDATE_SECRET')]).toEqual([v('api/CONTACT_RELAY_SECRET'), v('api/SITE_CALL_SECRET'), v('api/FRONTEND_REVALIDATE_SECRET')]);
  const [owner, rest] = [new URL(v('api/DATABASE_URL')), new URL(v('rest/PGRST_DB_URI'))];
  expect([owner.username, owner.host, owner.pathname, rest.username, rest.host]).toEqual(['koott_owner', 'db.example.invalid:5432', '/koott', 'authenticator', 'db.example.invalid:5432']);
  expect(owner.password).not.toBe(rest.password);
  expect(owner.password.length).toBeGreaterThan(16);
  expect(validatePassword(v('fill/DEMO_USERS_PASSWORD')).valid).toBe(true);
  expect(v('front/SITE_PASSWORD')).toMatch(/^([a-z2-9]{4}-){3}[a-z2-9]{4}$/);
  // No made value stands in two places that are not a pair.
  const all = ['JWT_SECRET', 'CONTACT_RELAY_SECRET', 'SITE_CALL_SECRET', 'FRONTEND_REVALIDATE_SECRET', 'LISTING_WEBHOOK_SECRET', 'REQUEST_SIGNING_SECRET'].map((n) => v(`api/${n}`)).concat(v('rest/PGRST_JWT_SECRET'));
  expect(new Set(all).size).toBe(all.length);
});

it('the passwords of the fill, the front and the bootstrap never stand where a container of the app reads', async () => {
  const a = account();
  await a.go(['write']); await a.go(['bootstrap']);
  const hidden = ['fill/DEMO_USERS_PASSWORD', 'front/SITE_PASSWORD', 'bootstrap/ADMIN_DATABASE_URL'].map(a.value);
  expect(hidden.every(Boolean)).toBe(true);
  expect([...a.store].filter(([k, p]) => /\/(api|site|task|rest|release)\//.test(k) && hidden.includes(p.Value))).toEqual([]);
});

it('a second run writes nothing; what is made by chance or typed stays, what follows from the set-up is put right', async () => {
  const a = account();
  await a.go(['write']);
  const before = new Map(a.store); const n = a.puts().length;
  expect((await a.go(['write'])).text).toMatch(/Nothing to write/);
  expect(a.puts().length).toBe(n);
  const moved = account({ stacks: { ...OUTPUTS, 'koott-staging-data': { ...OUTPUTS['koott-staging-data'], DatabaseAddress: 'new.example.invalid' } } });
  before.forEach((v, k) => moved.store.set(k, v));
  expect((await moved.go(['look'])).text).toMatch(/2 of \d+ settings would be written/);
  expect(moved.puts()).toEqual([]);
  await moved.go(['write']);
  expect([...moved.store].filter(([k, v]) => before.get(k).Value !== v.Value).map(([k]) => k)).toEqual(['/koott/staging/api/DATABASE_URL', '/koott/staging/rest/PGRST_DB_URI']);
  expect(new URL(moved.value('api/DATABASE_URL')).password).toBe(new URL(a.value('api/DATABASE_URL')).password);
});

it('a second write keeps the name of the database that is stored; koott only when none is', async () => {
  const a = account();
  await a.go(['write']);
  const keys = ['api/DATABASE_URL', 'rest/PGRST_DB_URI'];
  keys.forEach((k) => { const p = a.store.get(`/koott/staging/${k}`); a.store.set(`/koott/staging/${k}`, { ...p, Value: p.Value.replace('/koott?', '/koott_next?') }); });
  expect((await a.go(['write'])).text).toMatch(/Nothing to write/);
  a.store.delete('/koott/staging/api/DATABASE_URL');
  await a.go(['write']);
  expect(keys.map((k) => new URL(a.value(k)).pathname)).toEqual(['/koott_next', '/koott_next']);
});

it.each([
  ['api/DATABASE_URL', 'postgresql://koott_owner:made/up@db.example.invalid:5432/koott'], ['rest/PGRST_DB_URI', 'postgresql://authenticator@db.example.invalid:5432/koott'],
])('an address in %s without a password that can be read stops write; nothing is stored', async (key, Value) => {
  const a = account();
  await a.go(['write']); const n = a.puts().length;
  a.store.set(`/koott/staging/${key}`, { Value, Type: 'SecureString' }); a.store.delete('/koott/staging/api/JWT_SECRET');
  const r = await a.go(['write']);
  expect(r).toEqual({ code: 1, text: expect.stringContaining(`/koott/staging/${key} is stored, but no password can be read from it`) });
  expect([a.puts().length, a.value(key), r.text.includes(Value)]).toEqual([n, Value, false]);
  expect((await a.go(['check'])).text).toContain('PROBLEM api/JWT_SECRET: is missing');
});

it.each([
  'An error occurred (ExpiredTokenException) when calling the DescribeStacks operation: made-up', 'An error occurred (UnrecognizedClientException) when calling the PutParameter operation: made-up',
  "Your session has expired. Please reauthenticate using 'aws login'.", 'Error when retrieving token from sso: Token has expired and refresh failed', 'Unable to locate credentials. made-up',
  'The SSO session associated with this profile has expired or is otherwise invalid.', 'Error loading SSO Token: made-up',
  'The config profile (made-up-profile) could not be found',
])('a sign-in that ran out is said in plain words: %s', async (words) => {
  const program = path.join(site, 'aws-ended');
  fs.writeFileSync(program, `#!${process.execPath}\nconsole.error(${JSON.stringify(words)}); process.exit(254);\n`, { mode: 0o755 });
  const was = process.env.AWS_PROFILE;
  try {
    for (const [profile, name] of [[undefined, 'default'], ['', 'default'], ['made-up-profile', 'made-up-profile']]) {
      if (profile === undefined) delete process.env.AWS_PROFILE; else process.env.AWS_PROFILE = profile;
      const r = await account().go(['write'], { call: cli('ap-south-1', program) }); // eslint-disable-line no-await-in-loop
      expect(r).toEqual({ code: 1, text: `Stopped: the sign-in to AWS has run out, or there is none yet, for the profile ${name}. Sign in again for that profile, or put AWS_PROFILE=<name> in front of the command, with the name of the profile that is signed in. Then give the same command again; what is stored stays.` });
    }
  } finally { if (was === undefined) delete process.env.AWS_PROFILE; else process.env.AWS_PROFILE = was; }
});

describe('the numbers for test bookings', () => {
  const NUMBERS = '/koott/staging/api/PHONE_OTP_TEST_NUMBERS'; const CODE = '/koott/staging/api/PHONE_OTP_TEST_CODE';
  it('twenty and a code are made once and kept; only testers shows them', async () => {
    const a = account();
    const texts = [(await a.go(['write'])).text];
    const [numbers, code] = [NUMBERS, CODE].map((k) => a.store.get(k));
    const list = numbers.Value.split(',');
    expect([new Set(list).size, code.Type]).toEqual([20, 'SecureString']);
    list.forEach((n) => { expect(n).toMatch(/^\+9130\d{8}$/); expect(normalizePhone(n.slice(3))).toBe(n); });
    expect(code.Value).toMatch(/^\d{6}$/);
    expect(a.store.has('/koott/staging/api/PHONE_OTP_ANY_NUMBER')).toBe(false);
    for (const c of ['write', 'look', 'check', 'list', 'bootstrap']) texts.push((await a.go([c])).text);
    expect([a.store.get(NUMBERS), a.store.get(CODE)]).toEqual([numbers, code]);
    const shown = (t) => [code.Value, ...list, ...list.map((n) => n.slice(3))].filter((v) => t.replace(/ /g, '').includes(v));
    expect(shown(texts.join('\n'))).toEqual([]);
    const n = a.puts().length;
    const r = await a.go(['testers']);
    expect([r.code, a.puts().length, r.text.includes(`The code for all of them: ${code.Value}`)]).toEqual([0, n, true]);
    list.forEach((v) => expect(r.text).toContain(`${v.slice(3, 8)} ${v.slice(8)}`));
  });
  it('--new-code makes another code and keeps the numbers', async () => {
    const a = account();
    expect(await a.go(['testers'])).toEqual({ code: 1, text: expect.stringMatching(/Run write first/) });
    await a.go(['write']);
    const [numbers, code] = [NUMBERS, CODE].map((k) => a.store.get(k).Value);
    const r = await a.go(['testers', '--new-code']);
    const now = a.store.get(CODE);
    expect([a.store.get(NUMBERS).Value, now.Type, now.Value === code, r.text.includes(now.Value)]).toEqual([numbers, 'SecureString', false, true]);
    expect(r.text).toMatch(/after the next release/);
    expect((await a.go(['write', '--new-code'])).code).toBe(1);
  });
  it('says that a release has to follow: write when it made them, testers as long as none did', async () => {
    const a = account(); const RUNNING = '/koott/staging/running/api';
    const dated = (k, LastModifiedDate) => a.store.set(k, { ...a.store.get(k), LastModifiedDate });
    expect((await a.go(['write'])).text).toContain('The numbers and the code for test bookings work after the next release. The command testers shows them.');
    expect((await a.go(['write'])).text).not.toContain('test bookings');
    const [NOT_YET, DEPENDS] = ['They do not work yet: the beta takes them with the next release.', 'They work once a release has followed.'];
    expect((await a.go(['testers'])).text).toContain(DEPENDS);
    a.store.set(RUNNING, { Value: 'none', Type: 'String' });
    expect((await a.go(['testers'])).text).toContain(NOT_YET);
    a.store.set(RUNNING, { Value: 'abc', Type: 'String', LastModifiedDate: '2026-12-27T10:00:00+05:30' });
    dated(NUMBERS, '2026-12-27T09:00:00+05:30'); dated(CODE, '2026-12-27T05:00:00+00:00'); // 10:30 in India
    expect((await a.go(['testers'])).text).toContain(NOT_YET);
    dated(CODE, '2026-12-27T09:30:00+05:30');
    const r = await a.go(['testers']);
    expect([NOT_YET, DEPENDS].filter((t) => r.text.includes(t))).toEqual([]);
  });
  it('never the code that stands in this repository', () => {
    const given = [123456, 123456, 7]; const spy = jest.spyOn(require('crypto'), 'randomInt').mockImplementation(() => given.shift());
    try { expect(testCode()).toBe('000007'); } finally { spy.mockRestore(); }
  });
  it.each([[NUMBERS, '+919812345678', /PHONE_OTP_TEST_NUMBERS: /], [CODE, '123456', /PHONE_OTP_TEST_CODE: /], ['/koott/staging/api/PHONE_OTP_ANY_NUMBER', 'on', /PHONE_OTP_ANY_NUMBER: /]])('check refuses a wrong %s', async (k, Value, why) => {
    const a = account(); await a.go(['write']); a.store.set(k, { Value, Type: k === CODE ? 'SecureString' : 'String' });
    const r = await a.go(['check']);
    expect([r.code, r.text]).toEqual([1, expect.stringMatching(why)]);
    if (Value !== 'on') expect(r.text).not.toContain(Value);
  });
});

it('each setting left out is named, and no value with it', async () => {
  const a = account();
  await a.go(['write']);
  const full = new Map(a.store);
  for (const { key } of plan({ infra })) {
    a.store.clear(); full.forEach((v, k) => a.store.set(k, v));
    a.store.delete(`/koott/staging/${key}`);
    const r = await a.go(['check']);
    expect([key, r.code]).toEqual([key, 1]);
    expect(r.text).toContain(`PROBLEM ${key}: `);
    expect(secretsOf(a).filter((s) => r.text.includes(s))).toEqual([]);
  }
});

it.each([
  ['api/SESSION_COOKIE_DOMAIN', 'koott.in'], ['api/SESSION_COOKIE_NAME', 'koott_session'], ['api/EMAILS_OFF', 'off'], ['api/RAZORPAY_USE_PRODUCTION', 'on'], ['api/META_CAPI_ENABLED', 'on'],
  ['api/DATABASE_API_KEY', 'another'], ['site/REVALIDATE_SECRET', 'another'], ['api/RAZORPAY_TEST_KEY_ID', 'rzp_live_made-up'], ['api/FRONTEND_URL', 'https://www.koott.in'],
])('check refuses a wrong %s', async (key, Value) => {
  const a = account();
  await a.go(['write']);
  a.store.set(`/koott/staging/${key}`, { ...a.store.get(`/koott/staging/${key}`), Value });
  const r = await a.go(['check']);
  expect(r.code).toBe(1);
  expect(r.text).toContain(`PROBLEM ${key}: `);
});
it('check refuses a secret that is stored open', async () => {
  const a = account();
  await a.go(['write']);
  a.store.get('/koott/staging/api/JWT_SECRET').Type = 'String';
  expect((await a.go(['check'])).text).toContain('PROBLEM api/JWT_SECRET: is a secret and not stored as SecureString');
});

it('nothing goes out: every sender is off', () => {
  const v = Object.fromEntries(plan({ infra }).filter((s) => s.from === 'fixed').map((s) => [s.key.split('/')[1], s.value()]));
  const senders = env.SETTINGS.filter((s) => s.name.startsWith('WHATSAPP_SEND_')).map((s) => v[s.name]);
  expect(senders).toEqual(Array(8).fill('off'));
  expect([v.EMAILS_OFF, v.SHEET_WRITING, v.META_CAPI_ENABLED, v.RAZORPAY_USE_PRODUCTION, v.ANALYTICS_ENV]).toEqual(['on', 'off', 'off', 'off', 'staging']);
  expect(v.FREE_ASSESSMENT_PSYCHOLOGIST_EMAIL).toMatch(/\.invalid$/);
});

it('another account, or a stack that is missing: nothing is read or written', async () => {
  const a = account({ stacks: {} });
  for (const argv of [['write'], ['type', 'RAZORPAY_TEST_KEY_ID'], ['bootstrap']]) {
    const r = await a.go(argv, { ask: async () => 'rzp_test_made-up' });
    expect(r).toEqual({ code: 1, text: expect.stringMatching(/There is no koott-staging-data here/) });
  }
  expect(a.calls.every(([w]) => w === 'describe-stacks')).toBe(true);
});

it('list asks AWS nothing, and without names in the set-up it stops', async () => {
  const a = account();
  const r = await a.go(['list']);
  expect([r.code, a.calls]).toEqual([0, []]);
  expect(r.text).toMatch(/\/koott\/staging\/front\/SITE_PASSWORD +made, secret/);
  expect(r.text).toContain('NEXT_PUBLIC_DEMO_MEDIA=false');
  expect(r.text).toMatch(/NEXT_PUBLIC_ENABLE_DEV_PAGES=google-sign-in$/m); // 'true' would open every test page
  expect(await a.go(['write'], { infra: { ...infra, siteNames: [] } })).toEqual({ code: 1, text: expect.stringMatching(/does not name the site/) });
  expect(a.puts()).toEqual([]);
});

it('type takes only what the user has, refuses a live key, and shows nothing', async () => {
  const a = account();
  await a.go(['write']);
  const n = a.puts().length;
  expect((await a.go(['type', 'JWT_SECRET'], { ask: async () => 'x' })).code).toBe(1);
  for (const [name, value] of [['RAZORPAY_TEST_KEY_ID', 'rzp_live_made-up'], ['RAZORPAY_TEST_KEY_SECRET', 'rzp_live_made-up'], ['RAZORPAY_TEST_KEY_SECRET', ''], ['RAZORPAY_TEST_KEY_SECRET', 'a b']]) expect((await a.go(['type', name], { ask: async () => value })).code).toBe(1);
  expect(a.puts().length).toBe(n);
  const r = await a.go(['type', 'RAZORPAY_TEST_KEY_SECRET'], { ask: async () => ' typed-made-up ' });
  expect([r.code, r.text.includes('typed-made-up'), a.value('api/RAZORPAY_TEST_KEY_SECRET')]).toEqual([0, false, 'typed-made-up']);
  await a.go(['write']);
  expect(a.value('api/RAZORPAY_TEST_KEY_SECRET')).toBe('typed-made-up');
});

it('what is typed is not shown, and needs a person', async () => {
  const { EventEmitter } = require('events');
  const input = Object.assign(new EventEmitter(), { isTTY: true, raw: [], setRawMode(v) { this.raw.push(v); }, setEncoding() {}, resume() {}, pause() {} });
  const shown = [];
  const answer = typed('Name: ', { input, output: { write: (t) => shown.push(t) } });
  input.emit('data', '\x1b[200~made-upx\x7f\x1b[201~'); input.emit('data', '\r');
  expect([await answer, shown.join(''), input.raw]).toEqual(['made-up', 'Name: \n', [true, false]]);
  await expect(typed('?', { input: { isTTY: false } })).rejects.toThrow(/asks a person/);
});

it('bootstrap gives the two logins the passwords of the settings, and the admin address in a form that Postgres reads', async () => {
  const a = account();
  expect((await a.go(['bootstrap'])).text).toMatch(/Run write first/);
  await a.go(['write']);
  const r = await a.go(['bootstrap']);
  expect(r.code).toBe(0);
  expect(r.text).not.toContain(ADMIN);
  const url = a.value('bootstrap/ADMIN_DATABASE_URL');
  expect(decodeURIComponent(new URL(url).password)).toBe(ADMIN);
  expect(url).toMatch(/\/postgres\?sslmode=verify-full&sslrootcert=\/app\/certs\/rds-global-bundle\.pem$/);
  expect(a.value('bootstrap/DB_OWNER_PASSWORD')).toBe(new URL(a.value('api/DATABASE_URL')).password);
  expect(a.value('bootstrap/DB_AUTHENTICATOR_PASSWORD')).toBe(new URL(a.value('rest/PGRST_DB_URI')).password);
});

it('the command gets a value by its standard input: it is no argument and in no error', async () => {
  const program = path.join(site, 'stand-in');
  fs.writeFileSync(program, `#!${process.execPath}\nconst fs = require('fs');\nconst after = (name) => process.argv[process.argv.indexOf(name) + 1];\nconst input = JSON.parse(after('--cli-input-json'));\nconst value = process.argv.includes('--value') ? fs.readFileSync(after('--value').slice(7), 'utf8') : null;\nif (input.wrong) { console.error('An error occurred (AccessDenied) when calling the X operation: ' + value); process.exit(254); }\nconsole.log(JSON.stringify({ argv: process.argv.slice(2), read: value, input }));\n`, { mode: 0o755 });
  const call = cli('ap-south-1', program);
  const { argv, read, input } = await call('ssm', 'put-parameter', { Name: '/x', Value: 'made-up-value' });
  expect([read, input, argv.join(' ').includes('made-up-value')]).toEqual(['made-up-value', { Name: '/x' }, false]);
  expect(await call('ssm', 'get-parameters-by-path', { Path: '/x' })).toMatchObject({ read: null, input: { Path: '/x' } });
  const err = await call('ssm', 'put-parameter', { wrong: true, Value: 'made-up-value' }).catch((e) => e);
  expect([err.code, err.message.includes('made-up')]).toEqual(['AccessDenied', false]);
  for (const Value of [undefined, 'made-up-value']) await expect(cli('ap-south-1', path.join(site, 'none'))('ssm', 'x', { Value })).rejects.toMatchObject({ code: 'NotInstalled' });
  // More than a pipe holds at once, and signs a shell would read.
  const odd = `$(id) "'\\ \n${'ß'.repeat(100000)}`;
  expect((await call('ssm', 'put-parameter', { Name: '/$HOME "x"', Value: odd }))).toMatchObject({ read: odd, input: { Name: '/$HOME "x"' } });
});
