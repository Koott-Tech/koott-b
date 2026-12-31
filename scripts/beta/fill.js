#!/usr/bin/env node
/**
 * Fills the beta in one go: made-up staff, clients and logins, and the public content of koott.in (story
 * 10.2, criterion 6). One command, because the order matters; safe to run again.
 *
 *   KOOTT_ENV=staging node scripts/beta/fill.js          all of it
 *   node scripts/beta/fill.js --list                     the steps
 *
 * Before it: the database is made (bootstrap-database.js, which says what it is), migrated
 * (migrate.js), its API runs, and the files are in the store (wix-backup/import-files.js upload).
 * It needs, beside the settings of koott-b:
 *   DEMO_USERS_PASSWORD        for every made-up login. Never printed
 *   LISTING_WEBHOOK_URL        https://<address of the API>/api/internal/listing-changed
 *   LISTING_WEBHOOK_SECRET     the one the API has
 *
 * It stops at the first step that fails, and says which. What was done stays; the next run does it again
 * and goes on. Bookings made on the beta keep their therapist and their package.
 *
 * Exit code 0: filled, and nobody real is in it. 1: a step failed, or somebody real is. 2: filled, but
 * the API or the site could not be told, as before the first release; then new-load.js tell, later.
 *
 * The therapists are real people, and since 31 December 2026 their profiles here are filled with demo content
 * too (the user's decision, which turned the earlier one round): registration numbers, answers, stories and
 * reviews (demo_reviews, each marked demo) that nobody said. That is for this machine and the beta alone,
 * which is behind a password and kept out of search engines. Production refuses this command, each script of
 * it by itself, and gets no image that has them. After the content, so that what koott.in says comes first.
 *
 * Not used, on purpose: seedDemoTherapists.js invents people.
 */
const path = require('path');
const { spawn } = require('child_process');
const settings = require('../../config/env');
const { productionRefusal } = require('../footer/footerData');
const { throughPg, whyNot } = require('../../utils/databaseMark');

const ROOT = path.join(__dirname, '..', '..');
/** Fully booked, so that this can be seen: listed, none of the demo's first places, and without a login. */
const FULLY_BOOKED = 'athulya-o';
const NEEDED = Object.freeze(['DATABASE_URL', 'DEMO_USERS_PASSWORD', 'LISTING_WEBHOOK_URL', 'LISTING_WEBHOOK_SECRET']);

/** Every step, in order. `then`: what its output and exit code are taken for. */
const stepsFor = (target) => [
  { what: 'made-up staff and clients', run: ['scripts/seedDemoUsers.js'] },
  { what: 'the therapists of koott.in', run: ['scripts/importKoottTherapists.js'] }, // before the content, which looks for them
  { what: 'two therapists with a login', run: ['scripts/beta/therapistLogins.js'] },
  { what: 'where the API is told of a change', run: ['scripts/setListingWebhook.js'] },
  { what: 'the content, as a trial', run: ['scripts/wix-backup/new-load.js', 'report', '--target', target], keeps: /write --code (\w+)/ },
  { what: 'the content', run: ['scripts/wix-backup/new-load.js', 'write', '--target', target, '--code'], needs: true, later: 2 },
  { what: 'the voice intros that were recorded', run: ['scripts/seedLiveVoiceIntros.js'] },
  { what: 'what the therapists still lack', run: ['scripts/seedDemoGaps.js'] },
  { what: 'their concerns, education and media, and who comes first', run: ['scripts/seedDemoTherapistData.js'] },
  { what: 'the rest of their profiles', run: ['scripts/seedDemoProfileExtras.js'] },
  { what: 'free times for 45 days', run: ['scripts/seedDemoAvailability.js', '--domain', '@therapists.koott.invalid', '--add', '--full', FULLY_BOOKED] },
  { what: 'the API and the site are told', run: ['scripts/wix-backup/new-load.js', 'tell', '--target', target], later: 2 },
  { what: 'nobody real is in it', run: ['scripts/beta/checkMadeUp.js'] },
];

/** A script as a process of its own: each ends its process itself. Its lines are shown as they come. */
function start(args, { env, out }) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let text = '';
    for (const from of [child.stdout, child.stderr]) {
      let rest = '';
      from.setEncoding('utf8');
      from.on('data', (d) => { text += d; const lines = (rest + d).split('\n'); rest = lines.pop(); lines.forEach((l) => out(`    ${l}`)); });
      from.on('end', () => { if (rest) out(`    ${rest}`); });
    }
    child.on('error', (err) => resolve({ code: 1, text: err.code || '' }));
    child.on('close', (code) => resolve({ code: code ?? 1, text }));
  });
}

/** → the exit code. `step` and `Client` are given by the tests. */
async function run({ argv, env, out, step = start, Client = require('pg').Client }) {
  if (argv.length === 1 && argv[0] === '--list') { stepsFor('staging').forEach((s, i) => out(`${i + 1}. ${s.what}: ${s.run[0]}`)); return 0; }
  if (argv.length) { out(`unknown argument ${argv[0]}`); return 1; }
  const target = settings.koottEnv(env);
  const refusal = productionRefusal([], env) || (['local', 'staging'].includes(target) ? null : 'KOOTT_ENV has to say local or staging.');
  if (refusal) { out(`Refusing: ${refusal} Nothing done.`); return 1; }
  const missing = NEEDED.filter((name) => !String(env[name] || '').trim());
  if (missing.length) { out(`Not set: ${missing.join(', ')}. Nothing done.`); return 1; }

  const client = new Client({ connectionString: env.DATABASE_URL, application_name: 'koott-beta-fill' });
  try {
    await client.connect();
    const not = await throughPg(client).mark() ? await whyNot(throughPg(client), env) : 'This database does not say what it is. bootstrap-database.js writes it when it makes the database.';
    if (not) { out(`Refusing: ${not} Nothing done.`); return 1; }
  } catch (err) {
    out(`The database could not be asked what it is (${err.code || err.name}). Nothing done.`);
    return 1;
  } finally { await client.end().catch(() => {}); }

  const steps = stepsFor(target);
  let kept; let later = false;
  for (const [i, s] of steps.entries()) {
    out(`${i + 1} of ${steps.length}: ${s.what}`);
    const { code, text } = await step(s.needs ? [...s.run, kept] : s.run, { env, out });
    if (code === s.later) later = true;
    else if (code) { out(`STOPPED at step ${i + 1}, ${s.what} (${s.run[0]}, exit code ${code}). Put it right and run the fill again.`); return 1; }
    if (s.keeps) { [, kept] = s.keeps.exec(text) || []; if (!kept) { out(`STOPPED at step ${i + 1}: the trial gave no code.`); return 1; } }
  }
  out(later ? 'Filled. The API or the site was not told; once both run: node scripts/wix-backup/new-load.js tell --target ' + target : 'Filled.');
  return later ? 2 : 0;
}

module.exports = { run, stepsFor, NEEDED, FULLY_BOOKED };

if (require.main === module) {
  require('dotenv').config({ path: path.join(ROOT, '.env'), quiet: true });
  run({ argv: process.argv.slice(2), env: process.env, out: (l) => console.log(l) }).then((code) => process.exit(code));
}
