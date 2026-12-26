/**
 * What staging and production may differ in, and nothing else (parallel AWS story 9.1, criterion 2).
 * The parts themselves are the same and stand in ../lib. A missing, unknown or impossible value stops
 * the build and is named. No account number, secret, private address or email belongs in here: the
 * repository is public. Those are given at deploy time (README.md).
 */
const fs = require('fs');
const path = require('path');

const ENVIRONMENTS = ['staging', 'production'];
const whole = (min, max) => (v) => (Number.isInteger(v) && v >= min && v <= max ? null : `must be a whole number from ${min} to ${max}`);
const oneOf = (...list) => (v) => (list.includes(v) ? null : `must be one of: ${list.join(', ')}`);
const yesNo = oneOf(true, false);
const host = /^(?=.{4,253}$)([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/;
const hosts = (v) => (Array.isArray(v) && v.every((x) => host.test(x)) && new Set(v).size === v.length ? null : 'must be a list of web addresses without https://');
/** What Fargate sells: memory by processor share, in MB. */
const FARGATE = { 256: [512, 1024, 2048], 512: [1024, 2048, 3072, 4096], 1024: [2048, 3072, 4096, 5120, 6144, 7168, 8192] };
const size = (least) => (v) => {
  if (!v || Object.keys(v).sort().join() !== 'cpu,memory') return 'must be { cpu, memory }';
  if (!FARGATE[v.cpu]?.includes(v.memory)) return `Fargate has no size of ${v.cpu} and ${v.memory} MB`;
  return v.memory < least ? `needs ${least} MB or more` : null;
};

/** name → [check, what it is for]. Every one is needed in every environment. */
const SETTINGS = {
  region: [oneOf('ap-south-1'), 'Mumbai'],
  zones: [(v) => (Array.isArray(v) && v.length === 2 && v[0] !== v[1] && v.every((z) => /^ap-south-1[a-c]$/.test(z)) ? null : 'must name two different zones of the region'), 'Named here, so that the build never has to ask AWS for them'],
  network: [(v) => (/^10\.\d{1,3}\.0\.0\/16$/.test(v) ? null : 'must be 10.x.0.0/16'), 'The range of the private network'],

  siteNames: [hosts, 'The addresses the site answers under'],
  apiNames: [hosts, 'The address of the API for each of them, in the same order'],
  leadNames: [(v) => (v && typeof v === 'object' && Object.entries(v).every((e) => e.every((x) => host.test(x))) ? null : 'must be { from: to }'), 'Addresses that lead to another by one permanent redirect'],
  mediaName: [(v) => (v === '' || host.test(v) ? null : 'must be a web address without https://, or empty'), 'The address of public pictures and voice intros'],
  namesOn: [yesNo, 'false: everything answers on CloudFront\'s own addresses, before any web address moves. true needs the certificates'],

  site: [size(1024), 'Next keeps pages in memory; 1 GB is the least (1.3)'],
  api: [size(1024), 'Measured: 744 MB at the highest, and 512 MB ends it (5.9)'],
  jobs: [size(512), 'The jobs process'],
  rest: [size(512), 'The database API (PostgREST)'],
  task: [size(512), 'One-off tasks: database changes and what a release asks'],

  database: [(v) => (/^t4g\.(micro|small|medium|large)$/.test(v) ? null : 'must be a size such as t4g.small'), 'The size of the database server'],
  databaseGb: [whole(20, 200), 'Its storage at the start'],
  databaseUpToGb: [whole(21, 1000), 'It grows by itself up to this'],
  stoppedCopyGb: [whole(1, 50), 'The most a database copy or a way back that stands still may fill. Fuller, that one is lost, and the database goes on (KEEP_GB)'],
  standby: [yesNo, 'A second database server in the other zone. Costs as much again; off until the user decides (10.5)'],
  backupDays: [whole(1, 35), 'Daily backups are kept this long'],
  versionDays: [whole(30, 30), 'A replaced or deleted file can be brought back this long'],
  logDays: [oneOf(7, 14, 30, 60, 90), 'Logs are kept this long'],

  wayOut: [oneOf('public address', 'NAT gateway'), 'How the tasks reach the internet. A public address lets nothing in; the NAT gateway costs more and is one layer more'],
  databaseCopyWayOut: [yesNo, 'The database\'s own way out to Supabase, over IPv6, for the copy only (2.1). Opens nothing inwards'],
  fileCopy: [yesNo, 'The one-off task may read and write the files (never delete): for scripts/file-copy in the weeks of the move, and for the load of the old site\'s content, which looks whether each picture is there'],
  filesInBoth: [yesNo, 'On while koott-b runs with STORAGE_MODE=both: the alarm for files that wait for repair. Not the same weeks as fileCopy, so its own switch'],
  databaseCopy: [yesNo, 'On while the database copy runs (2.1): it is looked at every 5 minutes, with two alarms'],
  returnFeed: [yesNo, 'On from just before back.js start to back.js end (2.3): the sender of the way back to the old system, one and never two, and the alarms when it stands still'],
  floodLimit: [(v) => (v === 0 || (Number.isInteger(v) && v >= 100) ? null : 'must be 0 (off), or 100 and more'), 'Requests one address may make in five minutes in front of the site and the API. Costs money each month'],
  canSleep: [yesNo, 'May be switched off when nobody uses it. Never production'],
  sitePassword: [yesNo, 'One shared password in front of the site (lib/password.js). The API and the media stay open. Never production'],
};

/**
 * `aDay`: what an Amazon database that nobody uses writes for a copy that stands still. Every 5 minutes a file of
 * 64 MB is closed, however little is in it: 18 GB. `days`: so long a way back may stand still and be put right.
 * `own`: Koott's own changes in that time; its whole database is 0.1 GB. `beside`: free of all this, for the data, what
 * is written between two clean-ups, and the alarm at 3 GB. The live database goes before any way back.
 */
const KEEP_GB = { aDay: 18, days: 2, own: 4, beside: 15 };

/**
 * Where a way back from Supabase into the new database would be described. It is empty on purpose:
 * opening the database to the outside is the user's decision (w6-2.3-way-back-connection).
 */
const WAY_BACK = null;

function check(environment, values) {
  const problems = [];
  if (!ENVIRONMENTS.includes(environment)) return [`The environment is one of: ${ENVIRONMENTS.join(', ')}.`];
  for (const [name, [wrong]] of Object.entries(SETTINGS)) {
    if (values[name] === undefined) { problems.push(`${name} is missing`); continue; }
    const why = wrong(values[name]);
    if (why) problems.push(`${name} ${why}`);
  }
  Object.keys(values).filter((n) => !SETTINGS[n]).forEach((n) => problems.push(`${n} is not a setting`));
  if (problems.length) return problems;
  const v = values;
  if (v.siteNames.length !== v.apiNames.length) problems.push('apiNames needs one address for each of siteNames');
  Object.values(v.leadNames).filter((to) => !v.siteNames.includes(to)).forEach((to) => problems.push(`leadNames leads to ${to}, which is not in siteNames`));
  const all = [...v.siteNames, ...v.apiNames, ...Object.keys(v.leadNames), v.mediaName].filter(Boolean);
  if (new Set(all).size !== all.length) problems.push('an address stands in two places');
  if (v.namesOn && (!v.siteNames.length || !v.mediaName)) problems.push('namesOn needs siteNames, apiNames and mediaName');
  if (v.databaseUpToGb <= v.databaseGb) problems.push('databaseUpToGb must be more than databaseGb');
  if (v.stoppedCopyGb + KEEP_GB.beside > v.databaseGb) problems.push(`stoppedCopyGb must leave ${KEEP_GB.beside} GB of databaseGb free: a stopped copy would fill the whole storage`);
  const least = KEEP_GB.aDay * KEEP_GB.days + KEEP_GB.own;
  if (v.returnFeed && v.stoppedCopyGb < least) problems.push(`returnFeed needs stoppedCopyGb of ${least} or more: with less, a sender that stands still for ${KEEP_GB.days} days has lost the way back`);
  // A copy that sleeps makes the old, live database keep its changes until its storage is full.
  if (v.canSleep && v.databaseCopy) problems.push('canSleep must be false while databaseCopy is on: the old database would keep every change for a copy that sleeps');
  if (environment === 'production' && v.canSleep) problems.push('canSleep must be false in production');
  if (environment === 'production' && v.sitePassword) problems.push('sitePassword must be false in production');
  if (environment === 'production' && v.backupDays < 14) problems.push('backupDays must be 14 or more in production');
  return problems;
}

/** The settings of an environment, checked. Throws with everything that is wrong at once. */
function settingsOf(environment, folder = __dirname) {
  const file = path.join(folder, `${environment}.json`);
  if (!ENVIRONMENTS.includes(environment) || !fs.existsSync(file)) throw new Error(`There are no settings for "${environment}". It is one of: ${ENVIRONMENTS.join(', ')}.`);
  const values = JSON.parse(fs.readFileSync(file, 'utf8'));
  const problems = check(environment, values);
  if (problems.length) throw new Error(`The settings of ${environment} are not right:\n${problems.map((p) => `- ${p}`).join('\n')}`);
  return Object.freeze({ environment, ...values });
}

module.exports = { KEEP_GB, ENVIRONMENTS, SETTINGS, WAY_BACK, check, settingsOf };
