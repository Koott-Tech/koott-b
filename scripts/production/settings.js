#!/usr/bin/env node
/**
 * Every setting of PRODUCTION, made or asked for, and put straight into Parameter Store (story 10.4,
 * requirements 4 and 5; infra/README.md, step 5). Only the user starts it, on a Mac, with the own sign-in.
 *
 *   node scripts/production/settings.js <command> --allow-production
 *
 *   list            names, where each comes from, and the public values for GitHub. Asks AWS nothing
 *   look            what `write` would do, by name
 *   write           makes our own secrets and stores what follows from the set-up. Safe to run again
 *   ask             asks for every value that is still missing, one by one. Only Enter skips one
 *   type <NAME>     asks for one value, also to replace it
 *   check           what is missing, in three groups. Exit code 0: nothing needed is missing
 *     --site <koott-f>   its checkout, for its half of the rules; else the folder koott-f beside this one
 * For the database, each just before the command of infra/README.md that needs it:
 *   bootstrap       the admin's address and the passwords of the two logins, for once.js bootstrap
 *   admin           the admin's address alone, once more
 *   fresh-database  task/FRESH_DATABASE_URL, for once.js migrate-fresh
 *   old-database    task/OLD_DATABASE_URL, the login of the LIVE database: typed, and nothing connects to it
 *   copy-login      task/COPY_LOGIN_URL, a login that copy.js start makes
 * It says what has to be deleted afterwards, and deletes nothing itself.
 *
 * NO VALUE IS SHOWN: not on the screen, not in an error, not in an argument of a command (`ps` shows
 * those), not in a file. Nothing is taken over from the beta: its values are read only to refuse them.
 *
 * What is made by chance, and what was typed, is never made again. What follows from the set-up and the
 * fixed words are put right where they differ. A switch that a person moves later (LIVE_JOBS on the night,
 * database-copy while the copy runs) gets its first word once, and `write` never moves it back.
 */
const path = require('path');
const jwt = require('jsonwebtoken');
const release = require('../../deploy/release/settings');
const names = require('../../deploy/release/names').aws('production');
const env = require('../../config/env');
const { CHECKED, random, passwordIn, loginIn, databaseIn, fits, wordOf, loginAt, sealAgain, cli, placeOf, changesOf, siteRules } = require('../settings/shared');
const { ASKED, wrongIn, readKeyFile, readOldAddress, projectOf } = require('./asked');

const ENVIRONMENT = 'production';
const { at, outputsOf, storedIn, put, adminOf } = placeOf(ENVIRONMENT);
const ROOT = path.join(__dirname, '../..');
const FRESH = 'koott_fresh'; // deploy/release/once.js
const COPY = 'koott_copy'; // scripts/database-copy/sides.js
const COMMANDS = ['list', 'look', 'write', 'ask', 'type', 'check', 'bootstrap', 'admin', 'fresh-database', 'old-database', 'copy-login'];
const TYPES = ['ask', 'type', 'old-database'];
/** Stored by a command of their own, when infra/README.md comes to them. */
const LATER = ['task/FRESH_DATABASE_URL', 'task/OLD_DATABASE_URL', 'task/COPY_LOGIN_URL'];

/** The two sites with their APIs, from infra/settings/production.json: the main one first. */
function addressesOf(infra) {
  const [main, portal] = infra.siteNames; const [mainApi, portalApi] = infra.apiNames;
  if (!main || !portal || !mainApi || !portalApi || !infra.mediaName) throw new Error('infra/settings/production.json does not name the two sites, their APIs and the media');
  const cookie = (name) => name.replace(/^www\./, '');
  return {
    site: `https://${main}`, api: `https://${mainApi}`, media: `https://${infra.mediaName}`,
    list: `main https://${main} https://${mainApi} ${cookie(main)}, portal https://${portal} https://${portalApi} ${cookie(portal)}`,
  };
}

/** The site's build settings that we know (koott-f, deploy/release/settings.mjs). Public: every browser can read them. */
const forGitHub = (a) => ({
  NEXT_PUBLIC_API_URL: `${a.api}/api`, NEXT_PUBLIC_SITE_URL: a.site, NEXT_PUBLIC_APP_URL: a.site, SITE_ADDRESSES: a.list,
  NEXT_PUBLIC_ALLOW_INDEXING: 'true', NEXT_PUBLIC_GOOGLE_SIGN_IN: 'supabase', NEXT_PUBLIC_ERROR_TRACKING: 'on', NEXT_PUBLIC_DEMO_MEDIA: 'false',
  // Off until the ads accounts are decided (the guide, 1.15 and 1.42).
  NEXT_PUBLIC_GOOGLE_ADS_ENABLED: 'false', NEXT_PUBLIC_GA_ENABLED: 'false', NEXT_PUBLIC_META_PIXEL_ENABLED: 'false',
});
/** Those that the user adds there. This command cannot see GitHub. */
const YOURS_ON_GITHUB = {
  NEXT_PUBLIC_SUPABASE_URL: 'needed: the same as SUPABASE_URL here',
  NEXT_PUBLIC_SUPABASE_ANON_KEY: 'needed: the same as SUPABASE_ANON_KEY here, the public key and never the secret one',
  NEXT_PUBLIC_OPERATIONS_WHATSAPP: 'if wanted: the operations team\'s number, digits only. Without it: the support number',
};

/**
 * [{ key, from, why, secret, value }], as in scripts/beta/settings.js: `value(have)` is what has to stand there.
 * from: 'made' | 'the set-up' | 'fixed' | 'first word' (a switch: written once, then a person's)
 */
function plan({ infra, outputs = {} }) {
  const a = addressesOf(infra);
  const list = [];
  const add = (key, from, why, secret, value) => list.push({ key, from, why, secret, value });
  const made = (key) => add(key, 'made', '', true, (have) => have(key) || random());
  const same = (key, as) => add(key, 'made', `the same as ${as}`, true, (have) => have(as));
  const fixed = (place, why, values) => Object.entries(values).forEach(([name, v]) => add(`${place}/${name}`, 'fixed', why, false, () => v));
  const first = (key, why, word) => add(key, 'first word', why, false, (have) => have(key) || word);
  const setUp = (key, value) => add(key, 'the set-up', 'an output of its stack', false, () => value);
  const login = (key, other, who, way) => add(key, 'made', '', true, (have) => loginAt({ at, have, key, other, who, host: outputs.DatabaseAddress, way }));

  fixed('api', 'config/env.js: the one value it may have', { NODE_ENV: 'production', KOOTT_ENV: ENVIRONMENT, TRUST_PROXY_HOPS: '2', RAZORPAY_USE_PRODUCTION: 'on' });
  fixed('api', 'infra/settings/production.json', { REGION: infra.region, S3_REGION: infra.region, MEDIA_URL: a.media });
  // With SITE_ADDRESSES koott-b does not use ALLOWED_ORIGINS and SESSION_COOKIE_DOMAIN (config/env.js), so they are not stored.
  fixed('api', 'infra/settings/production.json, in the form of utils/sites.js', { SITE_ADDRESSES: a.list, FRONTEND_URL: a.site });
  fixed('api', 'infra/README.md, "Telling the API and the site to read again"', { FRONTEND_REVALIDATE_URL: `${a.site}/api/revalidate` });
  fixed('api', 'the guide, 1.14 and 1.16', { GOOGLE_REDIRECT_URI: `${a.site}/auth/google-calendar/callback`, GOOGLE_OAUTH_REDIRECT_URI: `${a.api}/api/oauth2/callback` });
  fixed('api', 'the guide, 1.13', { ERROR_TRACKING: 'on' });
  // Neither the old system's name nor the beta's: with a cookie of the same name an old sign-in would block a person.
  fixed('api', 'the guide, 1.13: a name of its own', { SESSION_COOKIE_NAME: 'koott_live_session' });
  first('api/LIVE_JOBS', 'story 10.4, requirement 5: off until the night', 'off');
  first('api/SHEET_WRITING', 'story 10.4, requirement 5: off until the night', 'off');
  first('api/META_CAPI_ENABLED', 'the guide, 1.15', 'off');
  first('api/STORAGE_MODE', 'the guide, 1.15: both until the old files are not needed', 'both');
  first('api/GOOGLE_SIGN_IN', 'the guide, 1.15: not direct', 'supabase');
  first('api/EMAILS_OFF', 'once.js emails has to be able to send (infra/README.md, "One of each email")', 'off');
  setUp('api/DATABASE_API_URL', outputs.DatabaseApi);
  setUp('api/S3_PRIVATE_BUCKET', outputs.PrivateBucket);
  setUp('api/S3_PUBLIC_BUCKET', outputs.PublicBucket);
  login('api/DATABASE_URL', 'rest/PGRST_DB_URI', 'koott_owner', CHECKED);
  login('rest/PGRST_DB_URI', 'api/DATABASE_URL', 'authenticator', 'sslmode=require'); // its image has no list of signers: infra/README.md
  made('rest/PGRST_JWT_SECRET');
  add('api/DATABASE_API_KEY', 'made', 'signed with rest/PGRST_JWT_SECRET', true, (have) => {
    const [key, secret] = [have('api/DATABASE_API_KEY'), have('rest/PGRST_JWT_SECRET')];
    return fits(key, secret) ? key : jwt.sign({ role: 'service_role', iss: `koott-${ENVIRONMENT}` }, secret, { algorithm: 'HS256', expiresIn: '10y' });
  });
  ['JWT_SECRET', 'CONTACT_RELAY_SECRET', 'SITE_CALL_SECRET', 'FRONTEND_REVALIDATE_SECRET', 'LISTING_WEBHOOK_SECRET', 'REQUEST_SIGNING_SECRET'].forEach((name) => made(`api/${name}`));

  fixed('site', 'the same as api/SESSION_COOKIE_NAME', { SESSION_COOKIE_NAME: 'koott_live_session' });
  same('site/CONTACT_RELAY_SECRET', 'api/CONTACT_RELAY_SECRET');
  same('site/SITE_CALL_SECRET', 'api/SITE_CALL_SECRET');
  same('site/REVALIDATE_SECRET', 'api/FRONTEND_REVALIDATE_SECRET');

  fixed('release', 'infra/README.md, step 5', { 'site-address': a.site, 'api-address': a.api });
  first('release/database-copy', 'infra/README.md, step 5: on only while the copy runs', 'off');
  setUp('release/site-front', outputs.SiteAddress);
  setUp('release/api-front', outputs.ApiAddress);
  return list;
}

const valueOf = (stored, key) => stored.get(key)?.value;
const isThere = (stored, a) => Boolean(valueOf(stored, `api/${a.name}`)?.trim());
const missingOf = (stored) => ASKED.filter((a) => !a.extra && !isThere(stored, a));

/** Is this text a value of the beta? Compared here in memory; neither is shown. */
async function betaValues(aws, out) {
  let stored;
  try { stored = await placeOf('staging').storedIn(aws); } catch (err) {
    if (err.code === 'SignInEnded') throw err;
    out(`The beta's settings could not be read (${err.code || 'Failed'}), so nothing was compared with them.`);
    return () => false;
  }
  if (!stored.size) out('There are no settings of the beta in this account, so nothing was compared with them.');
  const all = new Set([...stored.values()].flatMap(({ value }) => [value, passwordIn(value)]).filter(Boolean));
  return (value) => all.has(value) || all.has(passwordIn(value));
}

/** { needed: [], later: [], right: [], notes: [] }: names and reasons, never a value. */
async function examine({ stored, list, infra, siteFolder, isBeta }) {
  const of = (place) => Object.fromEntries([...stored].filter(([k]) => k.startsWith(`${place}/`)).map(([k, v]) => [k.slice(place.length + 1), v.value]));
  const [api, site, rest, forRelease, task] = ['api', 'site', 'rest', 'release', 'task'].map(of);
  const needed = new Map(); const later = new Map(); const notes = [];
  const say = (key, problem, to = needed) => { if (!needed.has(key) && !later.has(key)) to.set(key, problem); };
  const others = (name) => api[name];

  // What was typed: its form first, because its sentence is the plainer one.
  ASKED.filter((a) => isThere(stored, a)).forEach((a) => {
    const wrong = wrongIn(a, api[a.name], others);
    if (wrong) say(`api/${a.name}`, `is not in the right form. ${wrong}`);
  });
  missingOf(stored).forEach((a) => say(`api/${a.name}`, 'is missing', a.later ? later : needed));
  list.forEach(({ key }) => { if (!valueOf(stored, key)) say(key, 'is missing: `write` makes it'); });
  names.values.filter((name) => !forRelease[name]).forEach((name) => say(`release/${name}`, name === 'task-network' ? 'is missing: the stack services writes it' : 'is missing'));
  const tell = (place, all) => all.forEach(({ name, problem }) => say(`${place}/${name}`, problem));
  tell('api', release.problems(ENVIRONMENT, api));
  const rules = await siteRules(siteFolder);
  if (rules) {
    const build = forGitHub(addressesOf(infra));
    tell('site', rules.problems(ENVIRONMENT, 'run', site));
    tell('GitHub', rules.problems(ENVIRONMENT, 'build', build).filter(({ name }) => !(name in YOURS_ON_GITHUB)));
    tell('site', release.pairProblems(api, rules.SETTINGS, { ...build, ...site }));
  } else say('site', `its rules were not looked at: there is no koott-f in ${siteFolder} (--site)`);

  if (api.DATABASE_URL && loginIn(api.DATABASE_URL) !== 'koott_owner') say('api/DATABASE_URL', 'is not the login koott_owner');
  if (rest.PGRST_DB_URI && loginIn(rest.PGRST_DB_URI) !== 'authenticator') say('rest/PGRST_DB_URI', 'is not the login authenticator');
  [['api/DATABASE_URL', api.DATABASE_URL], ['rest/PGRST_DB_URI', rest.PGRST_DB_URI]].forEach(([k, v]) => { if (v && !passwordIn(v)) say(k, 'has no password that can be read'); });
  if (databaseIn(api.DATABASE_URL) !== databaseIn(rest.PGRST_DB_URI)) say('rest/PGRST_DB_URI', 'names another database than api/DATABASE_URL');
  if (!fits(api.DATABASE_API_KEY, rest.PGRST_JWT_SECRET)) say('api/DATABASE_API_KEY', 'is not signed with rest/PGRST_JWT_SECRET for service_role');
  if (task.FRESH_DATABASE_URL && task.FRESH_DATABASE_URL !== freshOf(api.DATABASE_URL)) say('task/FRESH_DATABASE_URL', `is not api/DATABASE_URL with the name ${FRESH}`);
  const live = projectOf.url(api.SUPABASE_URL);
  ['OLD_DATABASE_URL', 'COPY_LOGIN_URL'].forEach((n) => { if (task[n] && live && projectOf.database(task[n]) !== live) say(`task/${n}`, 'is another Supabase project than api/SUPABASE_URL'); });

  const secret = new Set([...list, ...ASKED.map((a) => ({ key: `api/${a.name}`, secret: a.secret }))].filter((s) => s.secret).map((s) => s.key));
  env.SETTINGS.filter((s) => s.secret).forEach((s) => secret.add(`api/${s.name}`));
  stored.forEach(({ value, sealed }, key) => {
    const hidden = secret.has(key) || /^(task|bootstrap)\//.test(key);
    if (hidden && !sealed) say(key, `is a secret and stands there as plain text. ${sealAgain(ENVIRONMENT, key)}.`);
    if ((hidden || ASKED.some((a) => key === `api/${a.name}`)) && isBeta(value)) say(key, 'is the beta\'s. Production needs one of its own');
  });

  const moved = list.filter((s) => s.from === 'first word' && stored.has(s.key) && valueOf(stored, s.key) !== s.value(() => undefined)).map((s) => s.key);
  if (moved.length) notes.push(`Not on its first word any more: ${moved.join(', ')}. Right only if you moved it.`);
  const left = [...stored.keys()].filter((k) => k.startsWith('bootstrap/'));
  if (left.length) notes.push(`Still stored: ${left.join(', ')}. Before the first release nothing may stand under ${at('bootstrap/')}.`);
  const notYet = LATER.filter((k) => !stored.has(k));
  if (notYet.length) notes.push(`Not there yet, and stored by a command of its own when infra/README.md comes to it: ${notYet.join(', ')}.`);
  notes.push(`This command cannot see GitHub. There, in production-prepare: ${Object.keys(YOURS_ON_GITHUB).slice(0, 2).join(', ')} and the values that \`list\` shows.`);
  const all = [...list.map((s) => s.key), ...ASKED.filter((a) => !a.extra || isThere(stored, a)).map((a) => `api/${a.name}`), 'release/task-network'];
  return { needed: [...needed], later: [...later], right: all.filter((k) => !needed.has(k) && !later.has(k)), notes };
}

function freshOf(url) {
  try { const u = new URL(url); u.pathname = `/${FRESH}`; return u.toString(); } catch (_) { return null; }
}

/**
 * The keyboard for as long as something is asked. Nothing that is typed or pasted shows, also between two
 * questions, and what comes there is thrown away. ask(question) → the text; with a line break in it when
 * several lines were pasted at once, so that none of them becomes the answer to the next question.
 */
function keyboard({ input = process.stdin, output = process.stdout, quiet = 150 } = {}) {
  if (!input.isTTY) throw new Error('This asks a person at a keyboard, and there is none');
  const brokenOff = () => Object.assign(new Error('Broken off'), { code: 'BrokenOff' });
  let on = null; let broken = false;
  const data = (chunk) => { if (on) on(chunk); else if (chunk.includes('\x03')) broken = true; };
  input.setRawMode(true); input.setEncoding('utf8'); input.resume(); input.on('data', data);
  const ask = (question) => new Promise((resolve, reject) => {
    if (broken) { reject(brokenOff()); return; }
    let text = ''; let more = ''; let timer = null;
    const end = (fn) => { on = null; clearTimeout(timer); output.write('\n'); fn(); };
    output.write(question);
    on = (chunk) => {
      for (const c of chunk.replace(/\x1b\[[0-9;]*[A-Za-z~]/g, '')) { // arrows, and the marks around a pasted text
        if (c === '\x03') { end(() => reject(brokenOff())); return; }
        if (timer) more += c;
        else if (c === '\r' || c === '\n') timer = setTimeout(() => {}, 0);
        else if (c === '\x7f' || c === '\b') text = text.slice(0, -1);
        else if (c === '\x15') text = ''; // Control-U
        else if (c >= ' ' || c === '\t') text += c;
      }
      if (timer) { clearTimeout(timer); timer = setTimeout(() => end(() => resolve(more.trim() ? `${text}\n${more}` : text)), quiet); }
    };
  });
  return { ask, close: () => { input.off('data', data); input.setRawMode(false); input.pause(); } };
}

const isJson = (text) => { try { return typeof JSON.parse(text) === 'object'; } catch (_) { return false; } };
const SEVERAL = 'That was more than one line.';
/** One value from the person: { value }, or null when only Enter came. Asks again until the form is right. */
async function askFor(a, { keys, out, stored, isBeta, replacing }) {
  const others = (name) => valueOf(stored, `api/${name}`);
  let entries = [];
  for (;;) {
    const text = (await keys.ask(entries.length ? 'The next one, not shown (only Enter: that was the last): ' : `${a.name}, not shown (only Enter: skip): `)).trim();
    if (!text && !entries.length) return null;
    let value; let wrong = /[\r\n]/.test(text) ? SEVERAL : null;
    if (!wrong && a.file) ({ value, wrong = null } = readKeyFile(text));
    else if (!wrong && a.many && !entries.length && isJson(text)) value = text; // somebody who knows the form gives the whole list
    else if (!wrong && a.many) value = JSON.stringify(text ? [...entries, text] : entries);
    else if (!wrong) value = a.clean(text);
    // What replaces a value may differ from the others: else two wrong ones could never be put right. `check` compares.
    wrong ||= wrongIn(a, value, replacing ? undefined : others);
    // Secrets alone: the same mail address may stand in several places.
    if (!wrong && a.secret && ASKED.some((o) => o.secret && o.name !== a.name && others(o.name) === value)) wrong = 'That is the same as another secret that is stored already.';
    if (!wrong && isBeta(value)) wrong = 'That is the beta\'s. Production needs one of its own.';
    if (wrong) { out(`Refused: ${wrong} Nothing was stored. Please once more.`); continue; }
    if (a.many && text && value !== text) { entries = [...entries, text]; continue; }
    return { value };
  }
}
const YES = 'Type yes to replace it, not shown (only Enter: keep it): ';
const saysYes = async (keys) => (await keys.ask(YES)).trim().toLowerCase() === 'yes';

function readWords(argv) {
  const words = { command: argv[0], name: null, allowed: false, site: path.join(ROOT, '../koott-f') };
  const rest = argv.slice(1);
  while (rest.length) {
    const w = rest.shift();
    if (w === '--allow-production') words.allowed = true;
    else if (w === '--site' && rest.length) words.site = rest.shift();
    else if (words.command === 'type' && !words.name && !w.startsWith('-')) words.name = w;
    else return null;
  }
  return COMMANDS.includes(words.command) && (words.command !== 'type' || words.name) ? words : null;
}

/** → the exit code. `call` (aws), `open` (the keyboard) and `infra` are given by the tests. */
async function run({ argv, out, call = null, open = keyboard, infra = require('../../infra/settings/production.json') }) {
  const words = readWords(argv);
  if (!words) { out(`Say node scripts/production/settings.js <command> --allow-production. The commands: ${COMMANDS.join(', ').replace('type', 'type <NAME>')}.`); return 1; }
  if (!words.allowed) { out('This is about the live system. Only the user starts it, with --allow-production at the end. Nothing was done.'); return 1; }
  const { command } = words;
  let keys = null;
  try {
    if (command === 'list') {
      plan({ infra }).forEach((s) => out(`${at(s.key).padEnd(50)} ${s.from}${s.secret ? ', secret' : ''}${s.why ? ` (${s.why})` : ''}`));
      ASKED.forEach((a) => out(`${at(`api/${a.name}`).padEnd(50)} asked for${a.secret ? ', secret' : ''}${a.later ? ', missed later' : a.extra ? ', only if wanted' : ''}`));
      out(`${at('release/task-network').padEnd(50)} the stack services writes it`);
      LATER.forEach((k) => out(`${at(k).padEnd(50)} a command of its own, secret`));
      out('\nGitHub, koott-b, Settings, Environments, production-prepare, "Environment variables". They are public:');
      Object.entries(forGitHub(addressesOf(infra))).forEach(([k, v]) => out(`  ${k}=${v}`));
      out('And these you add there yourself:');
      Object.entries(YOURS_ON_GITHUB).forEach(([k, v]) => out(`  ${k}   ${v}`));
      return 0;
    }
    const one = command === 'type' ? ASKED.find((a) => a.name === words.name) : null;
    if (command === 'type' && !one) { out(`Only these are typed: ${ASKED.map((a) => a.name).join(', ')}.`); return 1; }

    if (TYPES.includes(command)) keys = open(); // before AWS is asked: what is pasted too early must not show either
    const aws = call || cli(names.region);
    const outputs = await outputsOf(aws); // first: another account has no such stack
    const stored = await storedIn(aws);
    const list = plan({ infra, outputs });
    const store = async (key, secret, value, isNew = false) => { await put(aws, { key, secret, value }, isNew); stored.set(key, { value, sealed: secret }); };

    if (command === 'look' || command === 'write') {
      const changes = changesOf(list, stored);
      for (const c of changes) {
        if (command === 'write') await put(aws, c, c.isNew);
        out(`${command === 'write' ? '' : 'would be '}${c.isNew ? 'new' : 'changed'}: ${at(c.key)}`);
      }
      out(changes.length ? `${changes.length} of ${list.length} settings ${command === 'write' ? 'written' : 'would be written'}.` : `All ${list.length} settings that we make stand as they should. Nothing to write.`);
      const left = missingOf(stored).length;
      out(left ? `${left} values are still to be typed: the command ask.` : 'Nothing is left to be typed: the command check.');
      return 0;
    }

    if (command === 'ask' || command === 'type') {
      const isBeta = await betaValues(aws, out);
      const wanted = one ? [one] : missingOf(stored);
      if (!one) out(wanted.length ? `${wanted.length} values are missing. Nothing shows while you type or paste. Only Enter skips one. Control-C stops; what is stored stays.` : 'Nothing is left to be typed.');
      for (const [i, a] of wanted.entries()) {
        out(`\n${one ? '' : `${i + 1} of ${wanted.length}: `}${a.name}`);
        out(`  What: ${a.what}`);
        out(`  Where: ${a.where}`);
        const there = isThere(stored, a);
        if (there) {
          out('One is stored already.');
          if (!await saysYes(keys)) { out(`${a.name} was kept as it is.`); continue; }
        }
        const answer = await askFor(a, { keys, out, stored, isBeta, replacing: there });
        if (!answer) { out(`${a.name} was skipped. Nothing was stored${there ? ', the old one stays' : ''}.`); continue; }
        await store(`api/${a.name}`, a.secret, answer.value, !there);
        out(`STORED: ${a.name}`);
      }
      const still = missingOf(stored);
      const [need, miss] = [still.filter((a) => !a.later), still.filter((a) => a.later)].map((all) => all.map((a) => a.name));
      out('');
      if (one) out('The running system reads it after the next release.');
      if (need.length) out(`Still missing and needed, ${need.length}: ${need.join(', ')}.`);
      if (miss.length) out(`Still missing, noticed only later, ${miss.length}: ${miss.join(', ')}.`);
      if (!one) out(`Only if it stands at Render, each with type <NAME>: ${ASKED.filter((a) => a.extra).map((a) => a.name).join(', ')}.`);
      out(still.length ? 'Give the command ask again to go on: it asks only for these.' : 'Nothing is missing any more. Now the command check.');
      return 0;
    }

    if (command === 'check') {
      const isBeta = await betaValues(aws, out);
      const { needed, later, right, notes } = await examine({ stored, list, infra, siteFolder: path.resolve(words.site), isBeta });
      out(`MISSING OR WRONG, AND NEEDED: ${needed.length || 'none'}`);
      needed.forEach(([k, p]) => out(`  ${k}: ${p}`));
      out(`MISSING, NOTICED ONLY LATER: ${later.length || 'none'}`);
      later.forEach(([k]) => out(`  ${k}`));
      out(`ALL RIGHT: ${right.length}`);
      right.forEach((k) => out(`  ${k}`));
      notes.forEach((n) => out(n));
      out(needed.length ? `NOT READY: ${needed.length} needed setting(s) missing or wrong.` : 'READY: nothing needed is missing.');
      return needed.length ? 1 : 0;
    }

    // ── For the database, in the order of infra/README.md ──
    const [owner, authenticator] = ['api/DATABASE_URL', 'rest/PGRST_DB_URI'].map((k) => passwordIn(valueOf(stored, k)));
    if (!owner || !authenticator) { out('Run write first: the addresses of the new database are made there. Nothing was stored.'); return 1; }

    if (command === 'bootstrap' || command === 'admin') {
      const admin = await adminOf(aws, outputs);
      if (admin.problem) { out(admin.problem); return 1; }
      const values = { ADMIN_DATABASE_URL: admin.url, ...(command === 'bootstrap' ? { DB_OWNER_PASSWORD: owner, DB_AUTHENTICATOR_PASSWORD: authenticator } : {}) };
      for (const [k, value] of Object.entries(values)) { await store(`bootstrap/${k}`, true, value); out(`STORED: ${at(`bootstrap/${k}`)}`); }
      if (command === 'bootstrap') {
        out('DELETE AFTERWARDS, in the console, Parameter Store:');
        out('  as soon as once.js bootstrap has ended with 0: DB_OWNER_PASSWORD and DB_AUTHENTICATOR_PASSWORD');
        out('  as soon as once.js rights has ended with 0: ADMIN_DATABASE_URL. Then have Secrets Manager change the admin\'s password at once.');
      } else out('DELETE ADMIN_DATABASE_URL AFTERWARDS, in the console, Parameter Store, as soon as the command that needs it has ended with 0. Then have Secrets Manager change the admin\'s password at once.');
      return 0;
    }

    /** What koott-b itself says of these addresses. It opens the list of signers, which stands in this folder here. */
    const refusedBy = (needs, given) => {
      const here = (v) => v.replace(/([?&]sslrootcert=)\/app\//, (_, start) => `${start}${encodeURI(ROOT)}/`);
      const source = Object.fromEntries(Object.entries({ NODE_ENV: 'production', KOOTT_ENV: ENVIRONMENT, DATABASE_URL: valueOf(stored, 'api/DATABASE_URL'), ...given }).map(([k, v]) => [k, here(v)]));
      return require('../database-copy/sides').problems({ env: source, allowProduction: true, needs });
    };
    const after = 'A one-off task knows it only after the next release.';

    if (command === 'fresh-database') {
      await store('task/FRESH_DATABASE_URL', true, freshOf(valueOf(stored, 'api/DATABASE_URL')));
      out(`STORED: ${at('task/FRESH_DATABASE_URL')}`);
      out('It stays until the copy has been removed for good, after the switch. Then delete it, with OLD_DATABASE_URL and COPY_LOGIN_URL.');
      return 0;
    }

    if (command === 'old-database') {
      out('The login of the LIVE database. It is stored and nothing connects to it now.');
      out('  Where: Supabase, the live project, "Connect", "Session pooler" (port 5432). Copy the address as it is shown there, with [YOUR-PASSWORD] in it. The password is asked for after it.');
      if (stored.has('task/OLD_DATABASE_URL')) { out('One is stored already.'); if (!await saysYes(keys)) { out('OLD_DATABASE_URL was kept as it is.'); return 0; } }
      const isBeta = await betaValues(aws, out);
      for (;;) {
        const text = (await keys.ask('OLD_DATABASE_URL, not shown (only Enter: stop): ')).trim();
        if (!text) { out('Nothing was stored.'); return 0; }
        let r = /[\r\n]/.test(text) ? { wrong: SEVERAL } : readOldAddress(text);
        if (r.password) {
          const word = await keys.ask('The password of the live database, not shown: ');
          r = /[\r\n]/.test(word) ? { wrong: SEVERAL } : word ? readOldAddress(text, word) : { wrong: 'Without its password the address cannot be used.' };
        }
        if (r.value) {
          const live = projectOf.url(valueOf(stored, 'api/SUPABASE_URL'));
          const says = refusedBy(['OLD_DATABASE_URL', 'DATABASE_URL'], { OLD_DATABASE_URL: r.value });
          if (live && live !== projectOf.database(r.value)) r = { wrong: 'That is another Supabase project than the one of SUPABASE_URL.' };
          else if (isBeta(r.value)) r = { wrong: 'That is the beta\'s. Production needs one of its own.' };
          else if (says.length) r = { wrong: `koott-b would refuse it: ${says.join(' ')}` };
        }
        if (r.wrong) { out(`Refused: ${r.wrong} Nothing was stored. Please once more.`); continue; }
        await store('task/OLD_DATABASE_URL', true, r.value);
        out(`STORED: ${at('task/OLD_DATABASE_URL')}`);
        out(`Now the command copy-login, so that one release brings both. ${after}`);
        out('It opens the live database with all its rights. Delete it when nobody wants the copy or the way back any more: infra/README.md, "No further try".');
        return 0;
      }
    }

    // copy-login: the direct address, because Postgres does not copy through a pooler.
    const project = projectOf.database(valueOf(stored, 'task/OLD_DATABASE_URL'));
    if (!project) { out('First the command old-database: this address is made from it. Nothing was stored.'); return 1; }
    const old = valueOf(stored, 'task/COPY_LOGIN_URL');
    const url = `postgresql://${COPY}:${encodeURIComponent(wordOf(old, at('task/COPY_LOGIN_URL')))}@db.${project}.supabase.co:5432/postgres?sslmode=require`;
    const says = refusedBy(['COPY_LOGIN_URL'], { COPY_LOGIN_URL: url });
    if (says.length) { out(`koott-b would refuse it: ${says.join(' ')} Nothing was stored.`); return 1; }
    if (old === url) out('COPY_LOGIN_URL stands as it should. Nothing to store.');
    else { await store('task/COPY_LOGIN_URL', true, url); out(`STORED: ${at('task/COPY_LOGIN_URL')}`); }
    out(`copy.js start makes this login in the live database. ${after} Delete it with OLD_DATABASE_URL.`);
    return 0;
  } catch (err) {
    out(err.code === 'BrokenOff' ? 'Stopped. What was stored before stays; give the same command again to go on.' : `Stopped: ${err.message}.`);
    return 1;
  } finally {
    if (keys) keys.close();
  }
}

module.exports = { run, plan, keyboard, forGitHub, addressesOf, YOURS_ON_GITHUB };

if (require.main === module) run({ argv: process.argv.slice(2), out: (l) => console.log(l) }).then((code) => process.exit(code));
