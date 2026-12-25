#!/usr/bin/env node
/**
 * What a person starts before the first release, because a release needs a database that is made, migrated
 * and, on the beta, filled (story 10.2). Runs on a Mac, with the sign-in of the person who works.
 *
 *   node deploy/release/once.js images    --target staging --commit <commit>   builds and stores two images
 *   node deploy/release/once.js bootstrap --target staging --commit <commit>   makes the database (scripts/bootstrap-database.js)
 *   node deploy/release/once.js migrate   --target staging --commit <commit>   the first time only; later each release does it
 *   node deploy/release/once.js fill      --target staging --commit <commit>   made-up people and the public content (scripts/beta/fill.js)
 *     --allow-production   for bootstrap and migrate there. Only the user runs that
 *
 * The last three run inside the network, as one-off tasks: the database has no other way in. Each gets a
 * task definition in a family of its own. In the family of a release's one-off tasks the newest version
 * would count as the set-up's. The definition names the secrets and never holds one, and goes afterwards.
 *
 * The images are `first-<commit>` and `fill-<commit>`. Never the plain commit: a release refuses such an
 * image when no plan of ours made it.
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

const MINUTE = 60 * 1000;
const ROOT = path.join(__dirname, '..', '..');
/** `places`: whose settings it gets. `needs`: without these it is not started. `size`: in Fargate's units. */
const WORK = {
  bootstrap: { image: 'first', command: ['node', 'scripts/bootstrap-database.js'], places: ['bootstrap'], needs: ['ADMIN_DATABASE_URL', 'DB_OWNER_PASSWORD', 'DB_AUTHENTICATOR_PASSWORD'], limit: 10 * MINUTE },
  migrate: { image: 'first', command: ['node', 'scripts/migrate.js'], places: ['api'], needs: ['DATABASE_URL'], limit: 30 * MINUTE },
  fill: { image: 'fill', command: ['node', 'scripts/beta/fill.js'], places: ['api', 'fill'], needs: ['DATABASE_URL', 'DEMO_USERS_PASSWORD', 'LISTING_WEBHOOK_URL', 'LISTING_WEBHOOK_SECRET'], limit: 60 * MINUTE, size: { cpu: '512', memory: '1024' } },
};
const KEPT = ['taskRoleArn', 'networkMode', 'requiresCompatibilities', 'runtimePlatform', 'cpu', 'memory'];

class Refused extends Error {}
const refuse = (why) => { throw new Refused(why); };

function wordsOf(argv) {
  const [what, ...rest] = argv;
  const v = { what };
  while (rest.length) {
    const flag = rest.shift();
    if (flag === '--allow-production') v.allowed = true;
    else if (['--target', '--commit'].includes(flag) && rest.length) v[flag.slice(2)] = rest.shift();
    else refuse(`Unknown argument: ${flag}.`);
  }
  if (what !== 'images' && !Object.hasOwn(WORK, what || '')) refuse(`Say images, ${Object.keys(WORK).join(', ')} (see the top of this file).`);
  if (!['staging', 'production'].includes(v.target)) refuse('--target is staging or production.');
  if (!/^[0-9a-f]{40}$/.test(v.commit || '')) refuse('--commit is the whole commit of koott-b, 40 characters.');
  if (v.target === 'production' && what === 'fill') refuse('Production is never filled.');
  if (v.target === 'production' && what !== 'images' && !v.allowed) refuse('In production only the user starts this, with --allow-production.');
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

async function start({ what, target, commit, call, say, sleep, now }) {
  const n = names.aws(target);
  const work = WORK[what];
  const stored = async (place) => (await call('ssm', 'get-parameters-by-path', { Path: storedAt(target, place, '').slice(0, -1), WithDecryption: false })).Parameters || [];
  const nameOf = (p) => p.Name.split('/').at(-1);
  const value = (list, name) => list.find((p) => nameOf(p) === name)?.Value;

  const stack = `koott-${target}-services`;
  const { Stacks: [{ Outputs }] } = await call('cloudformation', 'describe-stacks', { StackName: stack });
  const executionRoleArn = Outputs?.find((o) => o.OutputKey === 'OnceRole')?.OutputValue || refuse(`${stack} has no OnceRole. Deploy the set-up of this commit first.`);
  const [, subnet, group, assignPublicIp] = /^(subnet-\w+) (sg-\w+) (ENABLED|DISABLED)$/.exec(value(await stored('release'), 'task-network') || '') || refuse(`${storedAt(target, 'release', 'task-network')} is not what the set-up writes there.`);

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
  if (what !== 'fill' && value(await stored(n.running), 'api') !== 'none') refuse('There was a release already. From then on a release migrates, and the database is there.');
  if (what === 'fill') {
    const { services } = await call('ecs', 'describe-services', { cluster: n.cluster, services: [`koott-${target}-rest`] });
    if (!services?.[0]?.runningCount) refuse('The database API does not run. Deploy services with DatabaseReady=yes, or wake the beta.');
  }

  const secrets = new Map();
  for (const place of work.places) for (const p of await stored(place)) secrets.set(nameOf(p), p.Name);
  const gone = work.needs.filter((name) => !secrets.has(name));
  if (gone.length) refuse(`Not stored under ${work.places.map((p) => storedAt(target, p, '')).join(' or ')}: ${gone.join(', ')}. scripts/beta/settings.js makes them.`);

  const ref = `${n.images.api}:${work.image}-${commit}`;
  const digest = await aws.imageIdOf(call, ref) || refuse(`The image ${ref} is not stored. First: once.js images.`);
  const { repositories } = await call('ecr', 'describe-repositories', { repositoryNames: [n.images.api] });

  // The set-up's own definition of a one-off task, with another image, role and list of secrets.
  const { taskDefinition: base } = await call('ecs', 'describe-task-definition', { taskDefinition: n.task });
  const c = base.containerDefinitions.find((x) => x.name === n.containers.task) || refuse(`The task definition ${n.task} has no container ${n.containers.task}.`);
  const { taskDefinition: { taskDefinitionArn } } = await call('ecs', 'register-task-definition', {
    ...Object.fromEntries(KEPT.filter((k) => base[k] !== undefined).map((k) => [k, base[k]])), ...work.size, family: n.once, executionRoleArn,
    containerDefinitions: [{
      ...c, image: `${repositories[0].repositoryUri}@${digest}`, command: [...work.command, ...(target === 'production' ? ['--allow-production'] : [])],
      dockerLabels: undefined, environment: (c.environment || []).filter((e) => !secrets.has(e.name)),
      secrets: [...secrets].map(([name, valueFrom]) => ({ name, valueFrom })),
    }],
  });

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
    say(`${what} ended with exit code ${code}.${what === 'fill' && code === 2 ? ' That is expected before the first release: nobody was there to be told, and the release tells the site.' : ''}`);
    return code;
  } finally {
    // It says only names, but nothing of it is needed again. A task that runs is not touched by this.
    await call('ecs', 'deregister-task-definition', { taskDefinition: taskDefinitionArn }).catch((err) => say(`The task definition ${n.once} is still there: ${err.message}.`));
  }
}

/** → the exit code. Everything it touches can be given by the tests. */
async function run({ argv, say, call, repo = ROOT, build, sleep = (ms) => new Promise((r) => { setTimeout(r, ms); }), now = Date.now }) {
  try {
    const v = wordsOf(argv);
    const ask = call || aws.cli(names.aws(v.target).region);
    return await (v.what === 'images' ? store : start)({ ...v, call: ask, repo, build, say, sleep, now });
  } catch (err) {
    say(err instanceof Refused ? `Refused: ${err.message} Nothing was started.` : `Stopped: ${err.message}`);
    return 1;
  }
}

module.exports = { run, WORK };

if (require.main === module) run({ argv: process.argv.slice(2), say: (l) => console.log(l) }).then((code) => { process.exitCode = code; });
