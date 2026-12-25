/**
 * Shared by the story 13.4a settings tests (config/env.js).
 *
 *   runtimeFiles()  every .js file koott-b runs: all of it but scripts/, deploy/, infra/,
 *                   __tests__/, node_modules/, coverage/, supabase/ and data/ (relative paths)
 *   REQUIRED_OK     a full, valid, fake set of the required settings
 *   withEnv(vars, fn)  runs fn with process.env replaced by exactly `vars`, then restores it
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');
const SKIP = ['node_modules', 'coverage', 'scripts', 'deploy', 'infra', '__tests__', 'supabase', 'data'];

function runtimeFiles(dir = ROOT, out = []) {
  fs.readdirSync(dir, { withFileTypes: true }).forEach((e) => {
    if (e.name.startsWith('.')) return;
    const full = path.join(dir, e.name);
    const rel = path.relative(ROOT, full);
    if (e.isDirectory()) {
      if (!SKIP.includes(rel)) runtimeFiles(full, out);
    } else if (/\.(c|m)?js$/.test(e.name)) {
      out.push(rel);
    }
  });
  return out;
}

const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const REQUIRED_OK = Object.freeze({
  KNOWN_PASSWORD_RULES: '["example:{email}"]', // required on staging and production (story 5.10)
  NODE_ENV: 'test',
  SUPABASE_URL: 'http://127.0.0.1:54321',
  SUPABASE_ANON_KEY: 'anon-fake-value-1',
  SUPABASE_SERVICE_ROLE_KEY: 'service-fake-value-2',
  JWT_SECRET: 'jwt-fake-value-3',
  FRONTEND_URL: 'http://localhost:3000',
  ALLOWED_ORIGINS: 'http://localhost:3000',
});

/** What koott-b wants in staging besides (stagingProblems in config/env.js). */
const STAGING_OK = Object.freeze({ EMAILS_OFF: 'on', SESSION_COOKIE_NAME: 'koott_made_up_session' });

function withEnv(vars, fn) {
  const saved = { ...process.env };
  try {
    Object.keys(process.env).forEach((k) => { delete process.env[k]; });
    Object.assign(process.env, vars);
    return fn();
  } finally {
    Object.keys(process.env).forEach((k) => { delete process.env[k]; });
    Object.assign(process.env, saved);
  }
}

module.exports = { ROOT, runtimeFiles, read, REQUIRED_OK, STAGING_OK, withEnv };
