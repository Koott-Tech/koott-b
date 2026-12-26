#!/usr/bin/env node
/**
 * What a person starts before the first release, because a release needs a database that is made, migrated
 * and, on the beta, filled (story 10.2). Runs on a Mac, with the sign-in of the person who works.
 *
 *   node deploy/release/once.js images    --target staging --commit <commit>   builds and stores two images
 *   node deploy/release/once.js bootstrap --target staging --commit <commit>   makes the database (scripts/bootstrap-database.js)
 *   node deploy/release/once.js migrate   --target staging --commit <commit>   the first time only; later each release does it
 *   node deploy/release/once.js fill      --target staging --commit <commit>   made-up people and the public content (scripts/beta/fill.js)
 *     --allow-production   for everything but images there. Only the user runs that
 *
 * The database production is copied into begins as production's own structure. In this order; the words
 * --target, --commit and --allow-production as above:
 *
 *   bootstrap         the logins and the empty database
 *   bootstrap-fresh   a second one, koott_fresh, which the check measures against. It never holds a row. Lost later, it
 *                     is made again the same way, also after a release and while the copy runs: koott is not touched.
 *                     Then migrate-fresh
 *   rebuild, upgrade  production's structure, and what the migrations need changed in it (scripts/production-upgrade)
 *   rights            what the copy needs, by the server's admin (scripts/database-copy/rights.js). Nothing after it
 *                     needs the admin: the last line says what is still stored of the admin's and has to be deleted
 *   migrate           in production only on that structure: before rebuild and upgrade it refuses
 *   migrate-fresh     the same files alone, in koott_fresh. Later releases do it by themselves (scripts/migrate.js),
 *                     or say that koott_fresh is behind. Then this command runs after a release too
 *   check             is every difference answered (scripts/production-upgrade/check.js), with koott_fresh beside it
 *   copy <command>    one command of scripts/database-copy/copy.js, as its own top says:
 *                     copy status, copy start, copy compare, copy repair <table> <id> … Not those of switch night
 *                     Only BEFORE the first release. After it: node deploy/release/task.js copy <command>
 *
 *   back-rights       the login koott_back, by which the way back is read (scripts/database-copy/backRights.js), by the
 *                     server's admin. Days before switch night: its address task/BACK_LOGIN_URL and the admin's are stored
 *                     first, and the admin's goes when it has ended with 0. Again the same way after a new password
 *   back-rights-away  takes that login away, after `back.js end`. The admin's address is stored once more for it
 *
 *   make-next         after a return to the old system: makes the database of another try, koott_next, whole and in one go
 *                     (scripts/database-copy/nextDatabase.js). koott is only read, and stays. It refuses by itself
 *                     when koott_next is the one in use, and while anything of the earlier try still stands. The admin's
 *                     address is stored for it once more. What comes before and after it: infra/README.md, "Another try
 *                     after a return"
 *
 *   emails            sends one of each kind of email, with made-up people, to the mailbox koott-b sends from, and says how
 *                     many went (scripts/make-emails.js). Not on the beta, which sends no email. It gets the settings of
 *                     email and no other, so no database. Before the first release and after one
 *
 * After a release only bootstrap-fresh, migrate-fresh, back-rights, back-rights-away, make-next and emails start, with --commit the one whose changes went into koott last.
 *
 * All but images run inside the network, as one-off tasks: the database has no other way in. Each gets a
 * task definition in a family of its own. In the family of a release's one-off tasks the newest version
 * would count as the set-up's. The definition names the secrets and never holds one, and goes afterwards.
 *
 * The images are `first-<commit>` and `fill-<commit>`. Never the plain commit: a release refuses such an
 * image when no plan of ours made it.
 *
 * Where the secrets stand, under /koott/<environment>/: `bootstrap` is read by the role OnceStart alone, and is
 * empty but for the hour in which the database is made, and the minutes of a later command of the admin's. `api` is koott-b's own. `task` holds the logins of the copy and
 * of koott_fresh: only what starts one-off tasks reads it, the API and the jobs never. Of `task` OnceStart reads
 * BACK_LOGIN_URL and nothing else, because backRights.js needs it beside the admin's address.
 *
 * Exit code: the one of the task; 1 also when nothing was started. Stopped here with Ctrl-C, the task goes
 * on: the next call says so. A release waits for it.
 */
const { execFileSync } = require('child_process');
const path = require('path');
const names = require('./names');
const { records } = require('./record');
const { storedAt } = require('./settings');
const aws = require('./targets/aws');
const images = require('./targets/images');
const { AGAIN } = require('../../scripts/settings/signIn');

const MINUTE = 60 * 1000;
const ROOT = path.join(__dirname, '..', '..');
const FRESH = 'koott_fresh';
const DATABASE = { DATABASE_URL: 'api/DATABASE_URL' };
const ADMIN = { ADMIN_DATABASE_URL: 'bootstrap/ADMIN_DATABASE_URL' };
/** What the emails and their way out are made of, and no secret but the password of the mailbox. */
const MAIL = ['EMAIL_USER', 'EMAIL_PASSWORD', 'EMAIL_FROM', 'EMAIL_FROM_NAME', 'EMAIL_REPLY_TO', 'EMAIL_UNSUBSCRIBE_URL', 'EMAILS_OFF', 'SMTP_HOST', 'SMTP_PORT', 'SMTP_SECURE', 'SMTP_ALLOW_UNVERIFIED',
  'CLIENT_EMAIL_HEADER_URL', 'THERAPIST_EMAIL_HEADER_URL', 'FRONTEND_URL', 'SITE_URL', 'PUBLIC_APP_URL', 'CLIENT_SITE_URL'];
/**
 * `places`: whose settings it gets, all of them, or with `names` those of these names that are stored. `needs`: without these it is not started. `only`: in place of both,
 * the few secrets it gets, by the name it reads and where that stands. `settings`: plain words, never a secret.
 * `starts`: 'task' when AWS starts it with the role of every other one-off task, which reads `api` and `task`;
 * else OnceStart, which reads `api`, `bootstrap` and task/BACK_LOGIN_URL. `plain`: of `needs`, what is no secret. `afterRelease`: also then. `beforeCopy`: never once the copy runs. `size`: in Fargate's units.
 */
const WORK = {
  bootstrap: { image: 'first', command: ['node', 'scripts/bootstrap-database.js'], places: ['bootstrap'], needs: ['ADMIN_DATABASE_URL', 'DB_OWNER_PASSWORD', 'DB_AUTHENTICATOR_PASSWORD'], beforeCopy: true, limit: 10 * MINUTE },
  // The logins are there by then, and keep their passwords when none is given. It names koott_fresh alone, so neither
  // a release nor the copy is in its way: just then a lost koott_fresh stops the releases, until it is made again.
  'bootstrap-fresh': { image: 'first', command: ['node', 'scripts/bootstrap-database.js'], only: ADMIN, settings: { DB_NAME: FRESH }, afterRelease: true, limit: 10 * MINUTE },
  rebuild: { image: 'first', command: ['node', 'scripts/production-upgrade/rebuild.js'], only: DATABASE, beforeCopy: true, limit: 10 * MINUTE },
  upgrade: { image: 'first', command: ['node', 'scripts/production-upgrade/upgrade.js'], only: DATABASE, beforeCopy: true, limit: 10 * MINUTE },
  rights: { image: 'first', command: ['node', 'scripts/database-copy/rights.js', '--database=koott'], only: ADMIN, limit: 10 * MINUTE },
  // For the way back, so long after the first release. The address stored for the admin names `postgres`: they say which database.
  'back-rights': { image: 'first', command: ['node', 'scripts/database-copy/backRights.js', '--database=koott'], only: { ...ADMIN, BACK_LOGIN_URL: 'task/BACK_LOGIN_URL' }, afterRelease: true, limit: 10 * MINUTE },
  'back-rights-away': { image: 'first', command: ['node', 'scripts/database-copy/backRights.js', '--database=koott', '--away'], only: ADMIN, afterRelease: true, limit: 10 * MINUTE },
  // It gets the address of the database in use and no other: that of koott_next is made from it, so none can be wrong.
  'make-next': { image: 'first', command: ['node', 'scripts/database-copy/nextDatabase.js'], only: { ...ADMIN, ...DATABASE }, afterRelease: true, beforeCopy: true, limit: 40 * MINUTE },
  // Production's rows are copied in, so there the files never run on an empty database: nothing could undo that.
  migrate: { image: 'first', command: ['node', 'scripts/migrate.js'], inProduction: ['--after-upgrade'], places: ['api'], needs: ['DATABASE_URL'], beforeCopy: true, limit: 30 * MINUTE },
  'migrate-fresh': { image: 'first', command: ['node', 'scripts/migrate.js', '--only', FRESH], only: { DATABASE_URL: 'task/FRESH_DATABASE_URL' }, starts: 'task', afterRelease: true, limit: 30 * MINUTE },
  check: { image: 'first', command: ['node', 'scripts/production-upgrade/check.js'], only: { ...DATABASE, FRESH_DATABASE_URL: 'task/FRESH_DATABASE_URL' }, starts: 'task', limit: 10 * MINUTE },
  emails: { image: 'first', command: ['node', 'scripts/make-emails.js', 'send', '--to-ourselves'], places: ['api'], names: MAIL, needs: ['EMAIL_USER', 'EMAIL_PASSWORD', 'FRONTEND_URL'], plain: ['EMAIL_USER', 'FRONTEND_URL'], afterRelease: true, limit: 20 * MINUTE },
  fill: { image: 'fill', command: ['node', 'scripts/beta/fill.js'], places: ['api', 'fill'], needs: ['DATABASE_URL', 'DEMO_USERS_PASSWORD', 'LISTING_WEBHOOK_URL', 'LISTING_WEBHOOK_SECRET'], plain: ['LISTING_WEBHOOK_URL'], limit: 60 * MINUTE, size: { cpu: '512', memory: '1024' } },
};
/** Of copy.js. Not open, razorpay-holds and the way back: they belong to a night long after the first release. */
const OF_COPY = ['status', 'start', 'compare', 'repair', 'stop', 'resume', 'skip', 'take-out', 'add-column', 'fill-in', 'close', 'again', 'remove'];
/** Before a release: until the last of these has ended well, the admin's address may still be needed. `emails` and the login of the way back can come at any time between them. */
const WITH_ADMIN = ['bootstrap', 'bootstrap-fresh', 'rebuild', 'upgrade', 'emails', 'back-rights', 'back-rights-away', 'make-next', 'rights'];
/** After a release each of these is alone in needing it: stored for that one command, and gone after it. */
const ADMIN_ONCE_MORE = ['bootstrap-fresh', 'back-rights', 'back-rights-away', 'make-next'];
/**
 * Whether this release's changes went into koott. It says so itself (steps.js, `changesWentIn`). Records from before
 * that word: the step ended, or it warned that koott_fresh stayed behind. Another warning says nothing of the database.
 */
const tookChanges = (r) => Boolean(r.changesWentIn) || (r.steps || []).some((s) => s.step === 'The database changes' && s.seconds !== undefined) || (r.warnings || []).some((l) => l.startsWith('KOOTT_FRESH IS BEHIND.'));
const KEPT = ['taskRoleArn', 'networkMode', 'requiresCompatibilities', 'runtimePlatform', 'cpu', 'memory'];

class Refused extends Error {}
const refuse = (why) => { throw new Refused(why); };

/** One command of copy.js, held against what copy.js itself takes. Its words stand in the task definition, for all to read. */
function copyWork([name, ...words]) {
  const { COMMANDS } = require('../../scripts/database-copy/copy');
  if (!OF_COPY.includes(name)) refuse(`After copy say one of: ${OF_COPY.join(', ')}.`);
  const { needs, flags, words: most = 0 } = COMMANDS[name];
  const wrong = words.find((w) => !/^[\w.*=-]{1,100}$/.test(w) || w === '--old-system-leads-again' || (w.startsWith('--') && !flags?.test(w)));
  if (wrong !== undefined) refuse(`copy ${name} does not take one of these words.`);
  if (words.filter((w) => !w.startsWith('--')).length > most) refuse(`copy ${name} takes ${most || 'no'} name(s).`);
  const begins = ['start', 'again'].includes(name); // both run check.js first
  return {
    image: 'first', command: ['node', 'scripts/database-copy/copy.js', name, ...words], starts: 'task', begins, limit: 60 * MINUTE,
    only: Object.fromEntries([...needs, ...(begins ? ['FRESH_DATABASE_URL'] : [])].map((n) => [n, n === 'DATABASE_URL' ? DATABASE[n] : `task/${n}`])),
  };
}

function wordsOf(argv) {
  const [what, ...rest] = argv;
  const v = { what };
  const more = [];
  while (rest.length) {
    const flag = rest.shift();
    if (flag === '--allow-production') v.allowed = true;
    else if (['--target', '--commit'].includes(flag) && rest.length) v[flag.slice(2)] = rest.shift();
    else if (what === 'copy') more.push(flag);
    else refuse(`Unknown argument: ${flag}.`);
  }
  if (!['images', 'copy'].includes(what) && !Object.hasOwn(WORK, what || '')) refuse(`Say images, ${Object.keys(WORK).join(', ')} or copy <command> (see the top of this file).`);
  if (!['staging', 'production'].includes(v.target)) refuse('--target is staging or production.');
  if (!/^[0-9a-f]{40}$/.test(v.commit || '')) refuse('--commit is the whole commit of koott-b, 40 characters.');
  if (v.target === 'production' && what === 'fill') refuse('Production is never filled.');
  if (v.target === 'staging' && what === 'emails') refuse('The test system sends no email (EMAILS_OFF). To look at them all, on a Mac: node scripts/make-emails.js > emails.html.');
  if (v.target === 'production' && what !== 'images' && !v.allowed) refuse('In production only the user starts this, with --allow-production.');
  if (what === 'copy') v.work = copyWork(more);
  return v;
}

const inspect = (ref) => JSON.parse(execFileSync('docker', ['image', 'inspect', ref], { encoding: 'utf8', maxBuffer: 1e8 }))[0];
async function store({ target, commit, call, repo, say, build = { ...images, inspect, push: aws.pushTo } }) {
  const { images: { api } } = names.aws(target);
  // Production gets no image that makes people up.
  for (const kind of target === 'staging' ? ['first', 'fill'] : ['first']) {
    const ref = `${api}:${kind}-${commit}`;
    if (await aws.imageIdOf(call, ref)) { say(`${ref} is stored already.`); continue; }
    const first = `${api}:first-${commit}`;
    // Also for the second one: this Mac may not have the first any more.
    build.buildApi({ repo, commit, ref: first });
    if (kind === 'fill') build.buildFill({ repo, commit, from: first, ref });
    build.mustBe(build.inspect(ref), { ref, commit });
    await build.push(call, ref);
    say(`${ref} is stored.`);
  }
  return 0;
}

async function start({ what, work = WORK[what], target, commit, call, say, sleep, now }) {
  const n = names.aws(target);
  const stored = async (place) => (await call('ssm', 'get-parameters-by-path', { Path: storedAt(target, place, '').slice(0, -1), WithDecryption: false })).Parameters || [];
  const nameOf = (p) => p.Name.split('/').at(-1);
  const value = (list, name) => list.find((p) => nameOf(p) === name)?.Value;

  const stack = `koott-${target}-services`;
  const { Stacks: [{ Outputs }] } = await call('cloudformation', 'describe-stacks', { StackName: stack });
  const onceRole = Outputs?.find((o) => o.OutputKey === 'OnceRole')?.OutputValue || refuse(`${stack} has no OnceRole. Deploy the set-up of this commit first.`);
  const release = await stored('release');
  const [, subnet, group, assignPublicIp] = /^(subnet-\w+) (sg-\w+) (ENABLED|DISABLED)$/.exec(value(release, 'task-network') || '') || refuse(`${storedAt(target, 'release', 'task-network')} is not what the set-up writes there.`);

  // One at a time, and never beside a release: both change the database.
  const open = await records(aws.bucketStore(call, n.records)).unfinished();
  if (open) refuse(`The release ${open.id} has not ended.`);
  for (const family of [n.once, n.task]) {
    const { taskArns } = await call('ecs', 'list-tasks', { cluster: n.cluster, family, desiredStatus: 'RUNNING' });
    if (!taskArns.length) continue;
    const { tasks } = await call('ecs', 'describe-tasks', { cluster: n.cluster, tasks: taskArns });
    if (tasks.some((t) => t.group !== n.copyLook && t.lastStatus !== 'STOPPED')) refuse(`A task of ${family} still runs. Its log is in CloudWatch, /koott/${target}/task.`);
  }
  // After a first release the versions belong together, and only a release changes the database.
  const released = value(await stored(n.running), 'api') !== 'none';
  if (what === 'copy' && released) refuse(`There was a release already. From then on: node deploy/release/task.js copy <command> --target ${target}${target === 'production' ? ' --allow-production' : ''}. It takes the last release by itself.`);
  if (what !== 'fill' && released && !work.afterRelease) refuse('There was a release already. From then on a release migrates, and the database is there.');
  const copyIsOn = value(release, 'database-copy') === 'on';
  const said = storedAt(target, 'release', 'database-copy');
  if (work.beforeCopy && copyIsOn) refuse(`${said} says that the database copy runs. ${what} is for the time before it.`);
  if (work.begins && !copyIsOn) refuse(`${said} is not "on". Store that first: with it a release knows of the copy, and nothing here makes the database again.`);
  if (what === 'fill') {
    const { services } = await call('ecs', 'describe-services', { cluster: n.cluster, services: [`koott-${target}-rest`] });
    if (!services?.[0]?.runningCount) refuse('The database API does not run. Deploy services with DatabaseReady=yes, or wake the beta.');
  }

  const secrets = new Map();
  const sealed = (p) => (p.Type === 'SecureString' ? p : refuse(`${p.Name} is stored as plain text. Make a new password, and store it as SecureString.`));
  for (const place of work.places || []) {
    for (const p of await stored(place)) {
      if (work.names && !work.names.includes(nameOf(p))) continue;
      if ((work.needs || []).includes(nameOf(p)) && !work.plain?.includes(nameOf(p))) sealed(p);
      secrets.set(nameOf(p), p.Name);
    }
  }
  for (const [name, at] of Object.entries(work.only || {})) {
    const [place, key] = at.split('/');
    const p = (await stored(place)).find((x) => nameOf(x) === key) || refuse(`${storedAt(target, place, key)} is not stored. When, and by whom: infra/README.md, step 7.`);
    secrets.set(name, sealed(p).Name);
  }
  const gone = (work.needs || []).filter((name) => !secrets.has(name));
  if (gone.length) refuse(`Not stored under ${work.places.map((p) => storedAt(target, p, '')).join(' or ')}: ${gone.join(', ')}.${target === 'staging' ? ' scripts/beta/settings.js makes them.' : ' When, and by whom: infra/README.md.'}`);

  // After a release: the files that went into koott last, by the records, also when that release went back since.
  const last = released && work.afterRelease ? (await records(aws.bucketStore(call, n.records)).history()).find(tookChanges) || refuse('No release here has a record that its database changes went in, so nobody can say which files koott has.') : null;
  if (last && last.images.api.commit !== commit) refuse(`koott has the changes of the release ${last.id}. Say --commit ${last.images.api.commit}.`);
  const ref = last ? last.images.api.ref : `${n.images.api}:${work.image}-${commit}`;
  const digest = await aws.imageIdOf(call, ref) || refuse(`The image ${ref} is not stored.${last ? '' : ' First: once.js images.'}`);
  if (last && digest !== last.images.api.id) refuse(`The image ${ref} is not the one that was released.`);
  const { repositories } = await call('ecr', 'describe-repositories', { repositoryNames: [n.images.api] });

  // The set-up's own definition of a one-off task, with another image, role and list of secrets.
  const { taskDefinition: base } = await call('ecs', 'describe-task-definition', { taskDefinition: n.task });
  const c = base.containerDefinitions.find((x) => x.name === n.containers.task) || refuse(`The task definition ${n.task} has no container ${n.containers.task}.`);
  const own = new Set([...secrets.keys(), ...Object.keys(work.settings || {})]);
  const executionRoleArn = work.starts === 'task' ? base.executionRoleArn : onceRole;
  const { taskDefinition: { taskDefinitionArn } } = await call('ecs', 'register-task-definition', {
    ...Object.fromEntries(KEPT.filter((k) => base[k] !== undefined).map((k) => [k, base[k]])), ...work.size, family: n.once, executionRoleArn,
    containerDefinitions: [{
      ...c, image: `${repositories[0].repositoryUri}@${digest}`, command: [...work.command, ...(target === 'production' ? [...(work.inProduction || []), '--allow-production'] : [])],
      dockerLabels: undefined, environment: [...(c.environment || []).filter((e) => !own.has(e.name)), ...Object.entries(work.settings || {}).map(([name, v]) => ({ name, value: v }))],
      secrets: [...secrets].map(([name, valueFrom]) => ({ name, valueFrom })),
    }],
  });

  /** The admin's address opens the whole server, so nobody may forget it there. By name only. */
  async function sayWhatIsLeft() {
    const place = storedAt(target, 'bootstrap', '');
    let left;
    try { left = (await stored('bootstrap')).map(nameOf).sort(); } catch (err) { say(`NOT KNOWN whether something is still stored under ${place} (${err.message}). Look there: after ${released ? what : 'rights'} it has to be empty.`); return; }
    // After a release rights has long ended: then the address is there for this one command.
    const lastWithAdmin = released ? what : 'rights';
    const mayWait = released ? ADMIN_ONCE_MORE : WITH_ADMIN;
    const later = ended !== 0 && what === 'bootstrap' ? left : mayWait.includes(what) && !(what === lastWithAdmin && ended === 0) ? left.filter((name) => name === 'ADMIN_DATABASE_URL') : [];
    const over = left.filter((name) => !later.includes(name));
    if (later.length) say(`Still stored under ${place}: ${later.join(', ')}. ${ended !== 0 && (released || what === 'bootstrap') ? `It is needed until ${what} has ended with 0.` : 'It is needed until rights has ended with 0; where no copy is wanted, as on the beta, not any more. Then delete it, and have Secrets Manager change the admin\'s password at once.'}`);
    if (over.length) say(`DELETE NOW, nothing needs it any more: ${over.map((name) => place + name).join(', ')}.${over.includes('ADMIN_DATABASE_URL') ? ` Then have Secrets Manager change the admin's password at once.${what === 'back-rights' ? ' back-rights-away needs it once more, with the new password, after back.js end.' : ''}` : ''}`);
  }

  let ended = null;
  try {
    const { tasks, failures } = await call('ecs', 'run-task', {
      cluster: n.cluster, taskDefinition: taskDefinitionArn, count: 1, launchType: 'FARGATE',
      networkConfiguration: { awsvpcConfiguration: { subnets: [subnet], securityGroups: [group], assignPublicIp } },
    });
    if (!tasks?.length) refuse(`AWS did not start it (${failures?.[0]?.reason || 'no reason given'}).`);
    const { taskArn } = tasks[0];
    say(`Started: ${what}. Its log: CloudWatch, /koott/${target}/task.`);
    const end = now() + work.limit;
    let task;
    for (;;) {
      [task] = (await call('ecs', 'describe-tasks', { cluster: n.cluster, tasks: [taskArn] })).tasks;
      if (task?.lastStatus === 'STOPPED') break;
      if (now() >= end) { say(`It runs longer than ${work.limit / MINUTE} minutes. It was NOT stopped: look at its log, and call again when it has ended.`); return 1; }
      await sleep(5000);
    }
    // The log arrives a little after the end.
    const options = c.logConfiguration.options;
    let lines = [];
    for (let i = 0; i < 10; i += 1) {
      const { events } = await call('logs', 'filter-log-events', { logGroupName: options['awslogs-group'], logStreamNames: [`${options['awslogs-stream-prefix']}/${c.name}/${taskArn.split('/').at(-1)}`] }).catch((err) => { if (err.code === 'ResourceNotFoundException') return {}; throw err; });
      const seen = (events || []).map((e) => e.message);
      if (seen.length && seen.length === lines.length) break;
      lines = seen;
      await sleep(2000);
    }
    lines.forEach((l) => say(`  ${l}`));
    const code = task.containers?.find((x) => x.name === c.name)?.exitCode;
    if (code === undefined || code === null) { say(`It never ran: ${task.stoppedReason || 'AWS gives no reason'}`); return 1; }
    ended = code;
    if (what === 'copy') say(`A command above that begins with node scripts/database-copy/copy.js is given here as: node deploy/release/once.js copy <its words> --target ${target} --commit ${commit}${target === 'production' ? ' --allow-production' : ''}`);
    say(`${what} ended with exit code ${code}.${what === 'fill' && code === 2 ? ' That is expected before the first release: nobody was there to be told, and the release tells the site.' : ''}`);
    return code;
  } finally {
    // It says only names, but nothing of it is needed again. A task that runs is not touched by this.
    await call('ecs', 'deregister-task-definition', { taskDefinition: taskDefinitionArn }).catch((err) => say(`The task definition ${n.once} is still there: ${err.message}.`));
    await sayWhatIsLeft();
  }
}

/** → the exit code. Everything it touches can be given by the tests. */
async function run({ argv, say, call, repo = ROOT, build, sleep = (ms) => new Promise((r) => { setTimeout(r, ms); }), now = Date.now }) {
  try {
    const v = wordsOf(argv);
    const ask = call || aws.cli(names.aws(v.target).region);
    return await (v.what === 'images' ? store : start)({ ...v, call: ask, repo, build, say, sleep, now });
  } catch (err) {
    say(err instanceof Refused ? `Refused: ${err.message} Nothing was started.` : `Stopped: ${err.message}${err.code === 'SignInEnded' ? `. ${AGAIN}.` : ''}`);
    return 1;
  }
}

module.exports = { run, WORK };

if (require.main === module) run({ argv: process.argv.slice(2), say: (l) => console.log(l) }).then((code) => { process.exitCode = code; });
