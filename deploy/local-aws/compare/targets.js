/**
 * The two databases being compared, and the only place that connects to them: through koott-b's
 * own config/supabase.js, loaded once for each, so the client, its fetch and its timeout are the
 * ones koott-b runs with.
 *
 * A is the Supabase copy (deploy/local-aws/.env.supabase), B the plain stack (deploy/local-aws/.env):
 * DATABASE_API_URL and DATABASE_API_KEY of each. A_URL with A_KEY, or B_URL with B_KEY, name another.
 * Only this machine is accepted, and never the ports of koott-b's own local Supabase.
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(process.env.KOOTT_B || path.join(__dirname, '..', '..', '..'));
const SETTINGS = { A: '.env.supabase', B: '.env' };
const LOCAL = new Set(['127.0.0.1', 'localhost', '[::1]']);
const NOWHERE = 'http://127.0.0.1:9'; // files and sign-in: nothing here uses them
const roots = new Map(); // address -> requests sent

/** The ports of koott-b's own local Supabase, which holds working data: never a target. */
function workingPorts() {
  const out = new Set(['54321', '54322']);
  try { for (const m of fs.readFileSync(path.join(ROOT, 'supabase', 'config.toml'), 'utf8').matchAll(/^\s*port\s*=\s*(\d+)/gm)) out.add(m[1]); } catch (_) { /* the usual ports stand */ }
  return out;
}

/** A settings file made by stack.js or supabaseCopy.js. Never print what is in it. */
function settings(name) {
  const file = path.join(ROOT, 'deploy', 'local-aws', SETTINGS[name]);
  try { return Object.fromEntries([...fs.readFileSync(file, 'utf8').matchAll(/^([A-Z_]+)=(.*)$/gm)].map((m) => [m[1], m[2]])); } catch (_) { throw new Error(`${name}: ${file} is not there. Start that database first (see compare.js)`); }
}

function local(name, raw, protocols) {
  let u; try { u = new URL(raw); } catch (_) { throw new Error(`${name}: not an address`); }
  if (!protocols.includes(u.protocol) || u.search || u.hash) throw new Error(`${name}: give a plain address`);
  if (!LOCAL.has(u.hostname)) throw new Error(`${name}: ${u.hostname} is not this machine. Only databases on this machine are compared`);
  if (workingPorts().has(u.port || '80')) throw new Error(`${name}: port ${u.port} is koott-b's own local Supabase, which holds working data`);
  return u;
}

function target(name) {
  const given = process.env[`${name}_URL`];
  const s = given ? { DATABASE_API_URL: given, DATABASE_API_KEY: process.env[`${name}_KEY`] } : settings(name);
  const u = local(name, s.DATABASE_API_URL, ['http:', 'https:']);
  if (u.username || u.password) throw new Error(`${name}: give a plain address`);
  if (!s.DATABASE_API_KEY) throw new Error(`${name}: no key`);
  return { name, url: `${u.origin}${u.pathname.replace(/\/+$/, '')}`, key: s.DATABASE_API_KEY };
}

/** Counts each target's requests, and stops any that goes anywhere else. */
function watch() {
  if (watch.on) return; watch.on = true; const real = globalThis.fetch;
  globalThis.fetch = (input, init = {}) => {
    const url = String(input?.url || input); const root = [...roots.keys()].find((r) => url === r || url.startsWith(`${r}/`) || url.startsWith(`${r}?`));
    if (!root) throw new Error('Only the two databases may be called');
    roots.set(root, roots.get(root) + 1); return real(input, { ...init, redirect: 'error' });
  };
}

/** koott-b's supabaseAdmin for one target. */
function client(t) {
  roots.set(t.url, 0); watch();
  const file = path.join(ROOT, 'config', 'supabase.js'); const saved = { ...process.env };
  for (const k of ['NEXT_PUBLIC_SUPABASE_URL', 'NEXT_PUBLIC_SUPABASE_ANON_KEY', 'STORAGE_URL', 'STORAGE_KEY', 'AUTH_URL', 'AUTH_KEY']) delete process.env[k];
  Object.assign(process.env, { SUPABASE_URL: NOWHERE, SUPABASE_ANON_KEY: 'none', SUPABASE_SERVICE_ROLE_KEY: 'none', DATABASE_API_URL: t.url, DATABASE_API_KEY: t.key });
  try { delete require.cache[require.resolve(file)]; return require(file).supabaseAdmin; } finally {
    delete require.cache[require.resolve(file)];
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
  }
}
const requests = () => [...roots.values()].reduce((a, b) => a + b, 0);

/** A database connection for SQL (sql.js), as the database's owner; or as PostgREST's own role, where its password is known. */
async function sql(name, asRest) {
  const s = settings(name); const at = new URL(s.DATABASE_URL);
  if (asRest && s.DB_AUTHENTICATOR_PASSWORD) { at.username = 'authenticator'; at.password = s.DB_AUTHENTICATOR_PASSWORD; }
  const DATABASE_URL = at.href; local(name, DATABASE_URL, ['postgres:', 'postgresql:']);
  const { Client } = require(require.resolve('pg', { paths: [ROOT] }));
  const c = new Client({ connectionString: DATABASE_URL }); c.on('error', () => {}); await c.connect(); return c;
}

/**
 * Ends PostgREST's connections, which it opens again by itself. Each keeps every statement it has
 * prepared, about 30 MB after one run: with new ones, each run starts from the same place.
 */
async function fresh(t) {
  if (process.env[`${t.name}_URL`]) return; // no SQL address given for it
  const c = await sql(t.name, true);
  try { await c.query("select pg_terminate_backend(pid) from pg_stat_activity where usename = 'authenticator' and pid <> pg_backend_pid()"); } finally { await c.end(); }
  for (let i = 0, good = 0; good < 20; i += 1) { // every one of the ten has to be new
    const r = await fetch(`${t.url}/cms?limit=0`, { headers: { apikey: t.key, Authorization: `Bearer ${t.key}` } }).catch(() => null);
    good = r?.ok ? good + 1 : 0; if (i > 200) throw new Error(`${t.name}: PostgREST did not come back`);
    if (!r?.ok) await new Promise((done) => { setTimeout(done, 100); });
  }
}

/** The API's own description of itself: tables, columns, types, defaults and functions. */
async function description(t) {
  const r = await fetch(`${t.url}/`, { headers: { apikey: t.key, Authorization: `Bearer ${t.key}`, Accept: 'application/openapi+json' }, signal: AbortSignal.timeout(30000) });
  if (!r.ok) throw new Error(`${t.name}: ${t.url}/ answers ${r.status}`);
  return r.json();
}

module.exports = { ROOT, target, client, requests, fresh, sql, description };
