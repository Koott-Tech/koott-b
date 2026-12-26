/**
 * What a one-off task of the new production has in its environment on switch night: every setting stored under
 * `api` and `task`, put together by the release's own code (deploy/release/targets/aws.js) in the made-up AWS.
 *
 * The names under `task` come from the places that ask for them. One that nobody named here gets the OLD
 * database's address: the hardest case for a command that refuses the old system.
 */
const settings = require('../../config/env');
const { createAws } = require('./awsWorld.cjs');

const [REF] = settings.KNOWN_PRODUCTION_SUPABASE_REFS;
const KEY = 'k'.repeat(40);
const oldKey = (role) => `${Buffer.from('{"alg":"HS256"}').toString('base64url')}.${Buffer.from(JSON.stringify({ ref: REF, role })).toString('base64url')}.c2ln`;
const NEW = { database: 'db.new.example', api: 'rest.new.example' };
const TLS = `sslmode=verify-full&sslrootcert=${encodeURIComponent(require('path').join(__dirname, '..', '..', 'certs', 'supabase-root-2021.crt'))}`;
const OLD = {
  database: `postgresql://postgres.${REF}:pw@aws-0-ap-south-1.pooler.supabase.com:5432/postgres?${TLS}`,
  copy: `postgresql://koott_copy:${KEY}@db.${REF}.supabase.co:5432/postgres?sslmode=require`,
  project: `https://${REF}.supabase.co`,
};

/** Koott-b's own, as production may go out (deploy/release/settings.js says so in the test). */
const API = {
  NODE_ENV: 'production', KOOTT_ENV: 'production', TRUST_PROXY_HOPS: '2', ERROR_TRACKING: 'on', LIVE_JOBS: 'on', EMAILS_OFF: 'off',
  DATABASE_API_URL: `https://${NEW.api}`, DATABASE_API_KEY: KEY, DATABASE_URL: `postgresql://koott_owner:pw@${NEW.database}:5432/koott?sslmode=require`,
  STORAGE_MODE: 'both', S3_REGION: 'ap-south-1', S3_PRIVATE_BUCKET: 'made-up-private', S3_PUBLIC_BUCKET: 'made-up-public', MEDIA_URL: 'https://media.site.example',
  JWT_SECRET: KEY, CONTACT_RELAY_SECRET: KEY, KNOWN_PASSWORD_RULES: '["example"]', FRONTEND_REVALIDATE_SECRET: KEY,
  FRONTEND_URL: 'https://www.site.example', ALLOWED_ORIGINS: 'https://www.site.example', FRONTEND_REVALIDATE_URL: 'https://www.site.example/api/revalidate',
  SESSION_COOKIE_NAME: 'koott_made_up', GOOGLE_SIGN_IN: 'supabase', GOOGLE_REDIRECT_URI: 'https://api.site.example/a', GOOGLE_OAUTH_REDIRECT_URI: 'https://api.site.example/b',
  GOOGLE_CLIENT_ID: 'id', GOOGLE_CLIENT_SECRET: KEY, RAZORPAY_USE_PRODUCTION: 'on', RAZORPAY_PROD_KEY_ID: 'id', RAZORPAY_PROD_KEY_SECRET: KEY, RAZORPAY_PROD_WEBHOOK_SECRET: KEY,
  SITE_ADDRESSES: 'main https://www.site.example https://api.site.example site.example, portal https://portal.example https://api.portal.example portal.example', SITE_CALL_SECRET: KEY,
  EMAIL_USER: 'someone@example.com', EMAIL_PASSWORD: KEY, INTERAKT_API_KEY: KEY, COMPANY_ADMIN_EMAIL: 'a@example.com', OPERATIONS_WHATSAPP_NUMBER: '910000000000',
  DAILY_REPORT_RECIPIENTS: 'a@example.com', DAILY_REPORT_ALERT_RECIPIENTS: 'a@example.com', ASSESSMENT_REPORT_EMAIL: 'a@example.com', SHARE_TASKS_SINCE: '2027-01-31',
};
/** The old file store (STORAGE_MODE=both) and sign-in: the two ways in which they can be stored. */
const FILES = {
  'as the whole old project': { SUPABASE_URL: OLD.project, SUPABASE_ANON_KEY: oldKey('anon'), SUPABASE_SERVICE_ROLE_KEY: oldKey('service_role') },
  'each with its own address': { STORAGE_URL: OLD.project, STORAGE_KEY: oldKey('service_role'), AUTH_URL: OLD.project, AUTH_KEY: oldKey('anon') },
};

/** Every name under `task` that a command or the set-up asks for. */
function taskNames() {
  const { WORK } = require('../../deploy/release/once');
  const needs = (commands) => Object.values(commands).flatMap((c) => c.needs);
  const places = [...Object.values(WORK).flatMap((w) => Object.values(w.only || {})), ...Object.entries(require('../../infra/lib/parts').SENDER.secrets).map(([name, place]) => `${place}/${name}`)];
  return [...new Set([
    ...places.filter((p) => p.startsWith('task/')).map((p) => p.slice(5)),
    ...needs(require('../../scripts/database-copy/copy').COMMANDS), ...needs(require('../../scripts/database-copy/back').COMMANDS),
  ])].filter((name) => name !== 'DATABASE_URL').sort();
}
const TASK = {
  OLD_DATABASE_URL: OLD.database, COPY_LOGIN_URL: OLD.copy, SENDER_LOGIN_URL: OLD.database.replace('postgres.', 'koott_sender.').replace(':pw@', `:${KEY}@`),
  BACK_LOGIN_URL: `postgresql://koott_back:${KEY}@${NEW.database}:5432/koott?sslmode=require`, FRESH_DATABASE_URL: `postgresql://koott_owner:pw@${NEW.database}:5432/koott_fresh?sslmode=require`,
};

/** { env, api, tasks }: what the container gets; `files`: a word of FILES. */
async function oneOffTask(files, more = {}) {
  const w = createAws('production');
  const api = { ...API, ...FILES[files], ...more };
  const tasks = Object.fromEntries(taskNames().map((name) => [name, TASK[name] || OLD.database]));
  Object.entries(api).forEach(([k, v]) => w.param('api', k, v, 'SecureString'));
  Object.entries(tasks).forEach(([k, v]) => w.param('task', k, v, 'SecureString'));
  const from = process.env.GITHUB_ACTIONS;
  process.env.GITHUB_ACTIONS = 'true';
  try { await w.target('asha').task({ id: 'sha256:x' }, ['node', 'x']); } finally { if (from === undefined) delete process.env.GITHUB_ACTIONS; else process.env.GITHUB_ACTIONS = from; }
  const { secrets } = [...w.definitions.values()].filter((d) => d.family === w.n.task).at(-1).containerDefinitions[0];
  return { api, tasks, env: Object.fromEntries(secrets.map((s) => [s.name, w.params.get(s.valueFrom).at(-1).Value])) };
}

module.exports = { oneOffTask, FILES, NEW, OLD, REF, KEY, oldKey };
