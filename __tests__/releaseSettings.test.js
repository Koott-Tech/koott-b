/** The settings list of a release (parallel AWS story 9.2): complete, and it never shows a value. */
const env = require('../config/env');
const { problems, pairProblems, notices, differences, readBy, ownList, toText } = require('../deploy/release/settings');

const KEY = 'k'.repeat(40);
/** A made-up staging that may go out. */
const STAGING = {
  NODE_ENV: 'production', KOOTT_ENV: 'staging', TRUST_PROXY_HOPS: '2', ERROR_TRACKING: 'on', LIVE_JOBS: 'on', EMAILS_OFF: 'on',
  DATABASE_API_URL: 'https://rest.staging.example', DATABASE_API_KEY: KEY, DATABASE_URL: 'postgres://koott:pw@db.staging.example:5432/koott',
  STORAGE_URL: 'https://files.staging.example', STORAGE_KEY: KEY, AUTH_URL: 'https://auth.staging.example', AUTH_KEY: KEY, STORAGE_MODE: 'supabase',
  JWT_SECRET: KEY, CONTACT_RELAY_SECRET: KEY, KNOWN_PASSWORD_RULES: '["example"]', FRONTEND_REVALIDATE_SECRET: KEY,
  FRONTEND_URL: 'https://staging.example', ALLOWED_ORIGINS: 'https://staging.example', FRONTEND_REVALIDATE_URL: 'https://staging.example/api/revalidate',
  SESSION_COOKIE_DOMAIN: 'staging.example', SESSION_COOKIE_NAME: 'koott_staging', GOOGLE_SIGN_IN: 'supabase',
  GOOGLE_REDIRECT_URI: 'https://api.staging.example/a', GOOGLE_OAUTH_REDIRECT_URI: 'https://api.staging.example/b', GOOGLE_CLIENT_ID: 'id', GOOGLE_CLIENT_SECRET: KEY,
  RAZORPAY_USE_PRODUCTION: 'off', RAZORPAY_TEST_KEY_ID: 'id', RAZORPAY_TEST_KEY_SECRET: KEY, RAZORPAY_TEST_WEBHOOK_SECRET: KEY,
  EMAIL_USER: 'someone@example.com', EMAIL_PASSWORD: KEY,
  PRODUCTION_SUPABASE_REFS: 'db.production.example',
};
const PRODUCTION = {
  ...STAGING, KOOTT_ENV: 'production', EMAILS_OFF: 'off', PRODUCTION_SUPABASE_REFS: '', RAZORPAY_USE_PRODUCTION: 'on', RAZORPAY_PROD_KEY_ID: 'id', RAZORPAY_PROD_KEY_SECRET: KEY, RAZORPAY_PROD_WEBHOOK_SECRET: KEY,
  SITE_ADDRESSES: 'main https://www.site.example https://api.site.example site.example, portal https://portal.example https://api.portal.example portal.example',
  SITE_CALL_SECRET: KEY, FRONTEND_URL: 'https://www.site.example', FRONTEND_REVALIDATE_URL: 'https://www.site.example/api/revalidate', SESSION_COOKIE_DOMAIN: '',
  INTERAKT_API_KEY: KEY, COMPANY_ADMIN_EMAIL: 'a@example.com', OPERATIONS_WHATSAPP_NUMBER: '910000000000', DAILY_REPORT_RECIPIENTS: 'a@example.com',
  DAILY_REPORT_ALERT_RECIPIENTS: 'a@example.com', ASSESSMENT_REPORT_EMAIL: 'a@example.com', SHARE_TASKS_SINCE: '2027-01-31',
};
const names = (found) => found.map((p) => p.name);

test('every setting says who supplies it and which environments need it', () => {
  const wrong = env.SETTINGS.filter((s) => !env.WHO.includes(s.who) || !Array.isArray(s.needed) || s.needed.some((e) => !env.ENVIRONMENTS.includes(e)));
  expect(names(wrong)).toEqual([]);
  // One that must not be set cannot be needed, and the values that rule another out are real ones.
  env.SETTINGS.forEach((s) => {
    s.needed.forEach((e) => expect(`${s.name} ${s.must?.[e] === ''}`).toBe(`${s.name} false`));
    if (s.unless) expect(names(env.SETTINGS)).toContain(s.unless);
  });
});

test('a complete staging and a complete production may go out', () => {
  expect(problems('staging', STAGING)).toEqual([]);
  expect(problems('production', PRODUCTION)).toEqual([]);
});

test('every needed setting is named when it is missing', () => {
  for (const [environment, values] of [['staging', STAGING], ['production', PRODUCTION]]) {
    env.SETTINGS.filter((s) => s.needed.includes(environment) && !(s.unless && values[s.unless])).forEach((s) => {
      expect(names(problems(environment, { ...values, [s.name]: '' }))).toContain(s.name);
    });
  }
});

test.each([
  ['JWT_SECRET', 'x'], ['CONTACT_RELAY_SECRET', ''], ['RAZORPAY_USE_PRODUCTION', 'off'], ['TRUST_PROXY_HOPS', '1'],
  ['FRONTEND_URL', 'http://localhost:3000'], ['DATABASE_URL', 'postgres://koott:pw@127.0.0.1:5432/koott'], ['GOOGLE_OAUTH_REDIRECT_URI', 'http://localhost:5001/x'],
  ['PHONE_OTP_ANY_NUMBER', 'on'], ['PHONE_OTP_TEST_NUMBERS', '+913000000001'], ['PHONE_OTP_TEST_CODE', '482913'], ['PHONE_OTP_DEV_ECHO', 'on'], ['DEBUG_AUTH', 'on'], ['S3_ENDPOINT', 'http://127.0.0.1:9000'], ['KOOTT_ENV', 'staging'], ['STORAGE_MODE', 's3'],
  ['PRODUCTION_SUPABASE_REFS', 'db.production.example'],
])('production does not go out with a wrong %s', (name, value) => {
  const found = names(problems('production', { ...PRODUCTION, [name]: value }));
  expect(found).toContain(name === 'STORAGE_MODE' ? 'S3_PRIVATE_BUCKET' : name);
});

test('the beta does not go out with a code for every number', () => {
  expect(names(problems('staging', { ...PRODUCTION, KOOTT_ENV: 'staging', PRODUCTION_SUPABASE_REFS: 'koott-production', PHONE_OTP_ANY_NUMBER: 'on' }))).toContain('PHONE_OTP_ANY_NUMBER');
});

test('a flag may be written in any of its ways', () => {
  expect(problems('production', { ...PRODUCTION, RAZORPAY_USE_PRODUCTION: 'true' })).toEqual([]);
});

test('no stored value is in anything that is said', () => {
  const marked = Object.fromEntries(env.SETTINGS.filter((s) => s.secret || s.type === 'string').map((s) => [s.name, `zz-mark-${s.name.toLowerCase()}`]));
  for (const environment of env.ENVIRONMENTS) {
    const values = { ...PRODUCTION, ...marked };
    const said = JSON.stringify([problems(environment, values), notices(environment, values), differences(STAGING, values), pairProblems(values, [{ name: 'A', sameAs: 'SITE_CALL_SECRET' }], { A: 'zz-mark-other' })]);
    expect(said).not.toContain('zz-mark');
  }
});

test('the approval page is told when nothing is sent or done', () => {
  expect(notices('production', PRODUCTION)).toEqual([]);
  expect(names(notices('production', { ...PRODUCTION, LIVE_JOBS: '', EMAILS_OFF: 'on' }))).toEqual(['EMAILS_OFF', 'LIVE_JOBS']);
});

test('a value both apps share must be the same, with the default counted', () => {
  const site = [{ name: 'SITE_CALL_SECRET', sameAs: 'SITE_CALL_SECRET' }, { name: 'NEXT_PUBLIC_GOOGLE_SIGN_IN', sameAs: 'GOOGLE_SIGN_IN' }];
  expect(pairProblems(PRODUCTION, site, { SITE_CALL_SECRET: KEY })).toEqual([]);
  expect(names(pairProblems(PRODUCTION, site, { SITE_CALL_SECRET: `${KEY}x`, NEXT_PUBLIC_GOOGLE_SIGN_IN: 'direct' }))).toEqual(['SITE_CALL_SECRET', 'NEXT_PUBLIC_GOOGLE_SIGN_IN']);
});

test('what differs is named: new, gone or changed', () => {
  expect(differences({ A: '1', B: '2', C: '3' }, { B: '2', C: '4', D: '5' })).toEqual([{ name: 'A', change: 'gone' }, { name: 'C', change: 'changed' }, { name: 'D', change: 'new' }]);
});

test('a change that people notice stands there with its old and new word', () => {
  expect(differences({ GOOGLE_SIGN_IN: 'supabase', SHEET_WRITING: '1' }, { GOOGLE_SIGN_IN: 'direct', SHEET_WRITING: '', STORAGE_MODE: 'both' })).toEqual([
    { name: 'GOOGLE_SIGN_IN', change: 'changed', from: 'supabase', to: 'direct' },
    { name: 'SHEET_WRITING', change: 'gone', from: 'on', to: 'not set (off)' },
    { name: 'STORAGE_MODE', change: 'new', from: 'not set (supabase)', to: 'both' },
  ]);
  // A key pasted into the wrong field is not repeated, and only settings with fixed words are shown.
  expect(differences({}, { GOOGLE_SIGN_IN: 'zz-mark' })[0].to).toBe('an unknown word');
  env.SETTINGS.filter((s) => s.show).forEach((s) => expect([s.name, Boolean(s.secret), ['enum', 'flag'].includes(s.type)]).toEqual([s.name, false, true]));
});

test('which program reads a setting comes from the code', () => {
  const by = readBy();
  expect(by.get('PORT')).toEqual(['api']);
  expect(by.get('LIVE_JOBS')).toContain('jobs');
  expect(by.get('INTERAKT_TPL_OTP')).toContain('api'); // read by a name put together
  expect(toText(ownList())).toContain('JWT_SECRET  (');
});
