#!/usr/bin/env node
/**
 * Every setting of both apps, in one list, and what is missing before a release (parallel AWS
 * story 9.2). koott-b's come from config/env.js, the site's from koott-f's deploy/release/settings.mjs.
 * Names and reasons only: no function here returns or prints a value that somebody stored.
 *
 *   npm run settings                         koott-b's settings, to read
 *   npm run settings -- --site <koott-f>     with the site's, from that checkout
 *   npm run settings -- --json               the same as JSON
 *
 *   problems(environment, values)            what stops a release: [{ name, problem }]
 *   pairProblems(environment, values, site)  settings that must be the same in both apps, and are not
 *   notices(environment, values)             what the page for the approval must say: [{ name, notice }]
 *   differences(before, after)               what is new, gone or changed, by name; with the two words where people notice it
 */
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const env = require('../../config/env');

const ROOT = path.resolve(__dirname, '../..');
const ENVIRONMENTS = env.ENVIRONMENTS;
const BY_NAME = new Map(env.SETTINGS.map((s) => [s.name, s]));
const text = (v) => (v === undefined || v === null ? '' : String(v).trim());
const known = (environment) => {
  if (!ENVIRONMENTS.includes(environment)) throw new Error(`The environment is one of: ${ENVIRONMENTS.join(', ')}.`);
};

/** What koott-b makes of a stored text: on, true and 1 are one value. Nothing stored: the default. */
const meaning = (def, raw) => { const v = env.read(def.name, { [def.name]: raw }); return v === undefined || v === null ? '' : v; };
const same = (def, a, b) => JSON.stringify(meaning(def, a)) === JSON.stringify(meaning(def, b));

/** Where a setting is kept on AWS. The API and the jobs are one image and read the same place. */
const storedAt = (environment, app, name) => `/koott/${environment}/${app}/${name}`;

/** An address on this machine, in one that is meant for a server. */
function namesThisMachine(def, raw) {
  if (!['url', 'list', 'postgres'].includes(def.type) && def.name !== 'SITE_ADDRESSES') return false;
  return text(raw).split(/[\s,]+/).some((part) => {
    try { return env.LOCAL_HOSTS.includes(new URL(part).hostname) || new URL(part).hostname.endsWith('.localhost'); } catch (_) { return false; }
  });
}

/**
 * A certificate named by its place in the image (/app/certs/…) is looked for in this checkout, which the
 * image is made from: the release runs outside the image, and would refuse every checked address of AWS's database.
 */
const fromImage = (values) => (values.DATABASE_URL ? { ...values, DATABASE_URL: String(values.DATABASE_URL).replace(/([?&]sslrootcert=)\/app\//g, `$1${encodeURI(ROOT)}/`) } : values);

function problems(environment, values) {
  known(environment);
  const found = new Map();
  const say = (name, problem) => { if (!found.has(name)) found.set(name, { name, problem }); };
  env.SETTINGS.forEach((def) => {
    const raw = text(values[def.name]);
    const must = def.must?.[environment];
    if (must === '') {
      if (raw) say(def.name, `must not be set in ${environment}`);
    } else if (!raw) {
      if (def.needed.includes(environment) && !(def.unless && text(values[def.unless]))) say(def.name, 'is missing');
    } else if (must !== undefined && !same(def, raw, must)) {
      say(def.name, `must be ${must} in ${environment}`);
    } else if (def.least && raw.length < def.least) {
      say(def.name, `needs ${def.least} characters or more`);
    } else if (namesThisMachine(def, raw)) {
      say(def.name, 'points at this machine, not at a server');
    }
  });
  // koott-b's own checks: it would not start with these. They also know what is needed only with something else.
  // In its own log it may repeat an address of SITE_ADDRESSES; here nothing stored is repeated.
  const parts = text(values.SITE_ADDRESSES).split(/[\s,]+/).filter((p) => p && !['main', 'portal'].includes(p));
  env.check(fromImage(values)).forEach(({ name, problem }) => say(name, parts.some((p) => problem.includes(p))
    ? 'does not fit SITE_ADDRESSES, or is written in a wrong way (config/env.js)' : problem));
  return [...found.values()];
}

/** The site's list says which of its settings koott-b has too (`sameAs`). Two values would lock people out. */
function pairProblems(values, siteSettings, siteValues) {
  return siteSettings.filter((s) => s.sameAs).flatMap((s) => {
    const def = BY_NAME.get(s.sameAs);
    if (!def) return [{ name: s.name, problem: `should be the same as ${s.sameAs}, which koott-b does not have` }];
    const [here, there] = [text(values[s.sameAs]), text(siteValues[s.name])];
    return same(def, here, there) ? [] : [{ name: s.name, problem: `is not the same as koott-b's ${s.sameAs}` }];
  });
}

function notices(environment, values) {
  known(environment);
  return env.SETTINGS.filter((s) => s.tell).flatMap((def) => Object.entries(def.tell)
    .filter(([value]) => same(def, values[def.name], value))
    .map(([, notice]) => ({ name: def.name, notice })));
}

/**
 * Names only, except for the settings marked `show`: people notice those, so both words are said.
 * A word is one that config/env.js knows; anything else that was stored there is not repeated.
 */
function differences(before, after) {
  const word = (def, raw) => {
    if (!raw) return def.default === undefined ? 'not set' : `not set (${def.default === false ? 'off' : def.default === true ? 'on' : def.default})`;
    if (env.check({ [def.name]: raw }).some((p) => p.name === def.name)) return 'an unknown word'; // read as the default
    return (def.values || ['on', 'off']).find((w) => same(def, raw, w));
  };
  return [...new Set([...Object.keys(before), ...Object.keys(after)])].sort().flatMap((name) => {
    const [a, b] = [text(before[name]), text(after[name])];
    if (a === b) return [];
    const def = BY_NAME.get(name);
    return [{ name, change: !a ? 'new' : !b ? 'gone' : 'changed', ...(def?.show ? { from: word(def, a), to: word(def, b) } : {}) }];
  });
}

// ── Who reads it ─────────────────────────────────────────────────────────────────
/** The files a program loads, from its own `require('./…')` calls. */
function filesOf(start) {
  const seen = new Set();
  const visit = (file) => {
    if (seen.has(file) || !file.endsWith('.js')) return;
    seen.add(file);
    for (const [, name] of fs.readFileSync(file, 'utf8').matchAll(/\brequire\(\s*['"](\.{1,2}\/[^'"]+)['"]\s*\)/g)) {
      const at = path.resolve(path.dirname(file), name);
      const found = [at, `${at}.js`, path.join(at, 'index.js')].find((f) => fs.existsSync(f) && fs.statSync(f).isFile());
      if (found) visit(found);
    }
  };
  visit(path.join(ROOT, start));
  return [...seen].filter((f) => f !== path.join(ROOT, 'config/env.js'));
}

/**
 * name → ['api', 'jobs'], worked out from the code. Used in neither as `env.NAME` or 'NAME' (config/env.js
 * reads some for everybody): both.
 */
function readBy() {
  const code = (start) => filesOf(start).map((f) => fs.readFileSync(f, 'utf8')).join('\n');
  const programs = { api: code('server.js'), jobs: code('worker.js') };
  // env[`INTERAKT_TPL_${type}`]: every name that starts so.
  const starts = (source) => [...source.matchAll(/env\[`([A-Z0-9_]+)\$\{/g)].map((m) => m[1]);
  return new Map(env.SETTINGS.map(({ name }) => {
    const by = Object.keys(programs).filter((p) => new RegExp(`\\benv\\.${name}\\b|['"]${name}['"]`).test(programs[p]) || starts(programs[p]).some((s) => name.startsWith(s)));
    return [name, by.length ? by : Object.keys(programs)];
  }));
}

// ── The list ─────────────────────────────────────────────────────────────────────
function ownList() {
  const by = readBy();
  return env.SETTINGS.map((s) => ({
    name: s.name, app: 'api', readBy: by.get(s.name), secret: Boolean(s.secret), doc: s.doc,
    default: s.default, needed: [...s.needed], unless: s.unless, must: s.must, who: s.who,
    stored: storedAt('<environment>', 'api', s.name),
  }));
}

/** The site's list, asked from the checkout itself, so that it fits the commit that goes out. */
function siteList(checkout) {
  const r = spawnSync(process.execPath, [path.join(checkout, 'deploy/release/settings.mjs'), '--json'], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`The site's settings list could not be read in ${checkout}.`);
  return JSON.parse(r.stdout).map((s) => ({
    ...s, app: 'site', readBy: [s.when === 'build' ? 'site, when it is built' : 'site'],
    stored: s.when === 'build' ? 'a variable of the environment on GitHub' : storedAt('<environment>', 'site', s.name),
  }));
}

function toText(list) {
  return list.map((s) => [
    `${s.name}  (${s.readBy.join(' and ')}${s.secret ? ', secret' : ''})`,
    `  ${s.doc}`,
    `  needed: ${s.needed.join(', ') || 'no'}${s.unless ? `, but not with ${s.unless}` : ''}${s.without ? `, but not with ${s.without.name}=${s.without.value}` : ''}   from: ${s.who}${s.default === undefined || s.default === null ? '' : `   not set: ${typeof s.default === 'boolean' ? (s.default ? 'on' : 'off') : s.default}`}`,
    ...Object.entries(s.must || {}).map(([environment, v]) => `  ${environment}: ${v || 'not set'}`),
    ...(s.sameAs ? [`  the same value as koott-b's ${s.sameAs}`] : []),
    `  stored: ${s.stored}`,
  ].join('\n')).join('\n\n');
}

module.exports = { problems, pairProblems, notices, differences, readBy, ownList, siteList, storedAt, toText };

if (require.main === module) {
  const args = process.argv.slice(2);
  const at = args.indexOf('--site');
  const list = ownList().concat(at < 0 ? [] : siteList(path.resolve(args[at + 1] || '')));
  process.stdout.write(`${args.includes('--json') ? JSON.stringify(list) : toText(list)}\n`);
}
