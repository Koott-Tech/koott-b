/**
 * Builds one environment in every position of its settings and looks at the real templates (story 9.1).
 * Started by check.js, never alone: that one takes this Mac's sign-ins and network away first.
 *
 *   node checks/templates.js staging <an empty folder>
 */
const fs = require('fs');
const path = require('path');
const { Validations } = require('aws-cdk-lib');
const { AwsSolutionsChecks } = require('cdk-nag');
const { check, settingsOf } = require('../settings');
const { build } = require('../lib/build');
const { GIVEN, namesOf } = require('../lib/parts');
const { ACCEPTED, acknowledge, listOf } = require('./accepted');
const { front } = require('./front');
const openings = require('./openings');
const { look } = require('./rules');
const { whileChanging } = require('./changing');

const [, , environment, folder] = process.argv;
const base = settingsOf(environment);
const names = namesOf(environment);
const wrong = [];
let count = 0;
const nextFolder = () => { const at = path.join(folder, String(count += 1)); fs.mkdirSync(at); return at; };
const templatesOf = (made) => Object.fromEntries(made.stacks.map((s) => [s.stackName, s.template]));

/** Made-up addresses where an environment has none yet, so that both positions of `namesOn` can be built. */
const addresses = base.siteNames.length ? {} : { siteNames: ['www.one.example', 'two.example'], apiNames: ['api.one.example', 'api.two.example'], leadNames: { 'one.example': 'www.one.example', 'www.two.example': 'two.example' }, mediaName: 'media.one.example' };
const flips = {
  namesOn: { namesOn: !base.namesOn, ...addresses },
  standby: { standby: !base.standby },
  wayOut: { wayOut: base.wayOut === 'public address' ? 'NAT gateway' : 'public address' },
  databaseCopyWayOut: { databaseCopyWayOut: !base.databaseCopyWayOut },
  fileCopy: { fileCopy: !base.fileCopy },
  filesInBoth: { filesInBoth: !base.filesInBoth },
  databaseCopy: { databaseCopy: !base.databaseCopy },
  floodLimit: { floodLimit: base.floodLimit ? 0 : 1000 },
  // Production may never sleep: the settings refuse it.
  ...(environment === 'staging' && { canSleep: { canSleep: !base.canSleep } }),
};
const forgotten = Object.entries(base).filter(([k, v]) => typeof v === 'boolean' && !flips[k] && k !== 'canSleep').map(([k]) => k);
if (forgotten.length) wrong.push(`the check does not try both positions of ${forgotten.join(', ')}`);
const variants = { 'as set': {}, ...flips, 'all the other way round': Object.assign({}, ...Object.values(flips)) };

// ── Every position: builds, holds the rules, warns about nothing new ───────────
const used = new Set();
const accepted = new Set(listOf(environment).map((a) => `${a.id} ${a.path}`));
const real = {};
for (const [what, more] of Object.entries(variants)) {
  const settings = { ...base, ...more };
  const { environment: _, ...values } = settings;
  check(environment, values).forEach((w) => wrong.push(`${what}: ${w}`));
  const outdir = nextFolder();
  const app = build(settings, { outdir });
  real[what] = { settings, templates: templatesOf(app.synth()) };
  // After the build: only then a warning calls a bucket by the name that a real build gives it.
  const found = new AwsSolutionsChecks().validateScope(app).violations.flatMap((v) => v.violatingResources.map((r) => `${v.ruleName} ${r.constructPath}`));
  // CloudFormation's own rules, which CDK runs at each build.
  for (const p of JSON.parse(fs.readFileSync(path.join(outdir, 'validation-report.json'), 'utf8')).pluginReports) for (const v of p.violations) for (const c of v.violatingConstructs) found.push(`${p.pluginName.replaceAll(' ', '-')}::${v.ruleName} ${c.constructPath}`);
  for (const f of found) if (accepted.has(f)) used.add(f); else wrong.push(`${what}: a new warning, ${f}`);
  look(real[what].templates, settings, names).forEach((p) => wrong.push(`${what}: ${p.rule}: ${p.at} ${p.why}`));
  front(real[what].templates, settings).forEach((w) => wrong.push(`${what}: ${w}`));
}
const handed = (t) => JSON.stringify(Object.values(t).flatMap((x) => Object.values(x.Outputs || {}).map((o) => o.Export?.Name).filter(Boolean)).sort());
Object.keys(flips).filter((f) => handed(real[f].templates) !== handed(real['as set'].templates)).forEach((f) => wrong.push(`${f} changes what one stack uses of another, so it could not be switched back`));
// Switched on or off, the new doors come before the old ones go.
wrong.push(...whileChanging(real['as set'].templates, real.namesOn.templates));
// Only production reads staging's records.
const elsewhere = (f) => environment === 'staging' && f.includes('s3:::koott-staging-releases');
[...accepted].filter((f) => !used.has(f) && !elsewhere(f)).forEach((f) => wrong.push(`accepted, but nothing warns about it any more: ${f}`));

// ── Every opening, done on purpose on the real templates ───────────────────────
const tried = new Set();
for (const { settings, templates } of [real['as set'], ...Object.keys(flips).map((f) => real[f])]) {
  for (const { what, rule, sees, open, when } of openings) {
    if (tried.has(what) || !when(settings)) continue;
    tried.add(what);
    const t = structuredClone(templates);
    open(t, settings);
    if (!look(t, settings, names).some((p) => p.rule === rule && sees.test(`${p.at} ${p.why}`))) wrong.push(`not noticed: ${what}`);
  }
}
openings.filter((o) => !tried.has(o.what)).forEach((o) => wrong.push(`never tried: ${o.what}`));

// ── The same templates each time, and with an account number ───────────────────
const same = (what, again) => { if (JSON.stringify(again) !== JSON.stringify(real['as set'].templates)) wrong.push(`${what} gives other templates`); };
same('building twice', templatesOf(build(base, { outdir: nextFolder() }).synth()));

// ── Accepted warnings are told to CDK, and a new one stops a build ─────────────
const passes = (change) => {
  const app = build(base, { outdir: nextFolder() });
  Validations.of(app).addPlugins(new AwsSolutionsChecks());
  acknowledge(app);
  change(app);
  const kept = [console.error, console.log, process.exitCode];
  console.error = () => {}; console.log = () => {}; process.exitCode = 0; // CDK prints the whole report; yes or no is enough here
  try { app.synth(); return process.exitCode === 0; } catch (_) { return false; } finally { [console.error, console.log, process.exitCode] = kept; }
};
if (!passes(() => {})) wrong.push('the build stops although every warning is accepted');
if (passes((app) => { app.node.findChild(`${names.prefix}-data`).node.findChild('Database').storageEncrypted = false; })) wrong.push('a new warning does not stop the build');

// ── What a person gives, and the parts, to be compared with the other environment ─
const asked = new Set(Object.values(real).flatMap(({ templates }) => Object.values(templates).flatMap((t) => Object.keys(t.Parameters || {}))));
Object.keys(GIVEN).filter((g) => !asked.has(g)).forEach((g) => wrong.push(`GIVEN names ${g}, but no stack asks for it`));
const parts = Object.entries(real['as set'].templates).flatMap(([s, t]) => Object.entries(t.Resources).map(([id, r]) => `${s.replace(names.prefix, 'koott-<e>')}/${id} ${r.Type}`));
console.log(JSON.stringify({ wrong, parts, account: real['as set'].templates['koott-account'], tried: tried.size, positions: Object.keys(variants).length, warnings: ACCEPTED.length }));
