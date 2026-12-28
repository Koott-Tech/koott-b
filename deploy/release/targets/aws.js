/**
 * Releases into ECS on AWS (story 9.2). Its names are proposals until story 9.1 is built (names.js).
 * It uses the `aws` command, with the sign-in GitHub gives for one run. No key is stored anywhere.
 *
 * The tests answer in the place of AWS, with the times and ways of ECS that were measured on the beta
 * (__tests__/support/awsWorld.cjs). README.md lists what is not proven yet.
 *
 * - It runs on GitHub only, where a person is asked. On a laptop it stops before the first call.
 * - Before the approval it has another role: that one sees which secrets are stored but not what is in
 *   them, and cannot start or change anything. What nobody approved cannot carry a secret away.
 * - It creates no cluster, service, role or store. What is missing is named.
 * - One task of each kind: `running` asks for each task it has seen until AWS says STOPPED. Wanting
 *   none is not enough, because AWS no longer counts a task that is still finishing its work.
 */
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const names = require('../names');
const images = require('./images');
const { storedAt } = require('../settings');
const { isFront, callFront } = require('../../../utils/siteFront');
const { ENDED, signInEnded, whyFailed } = require('../../../scripts/settings/signIn');

const SECOND = 1000;
/** A one-off task: until its command begins, and from its end until AWS says STOPPED. */
const [TO_BEGIN, TO_CLEAR] = [240 * SECOND, 180 * SECOND];
/**
 * How long the older version of a service may stay listed at AWS before a start is given up. Measured: 23 to 53 s. As long
 * may AWS take to call the new version's deployment COMPLETED; after that one is wanted all the same.
 */
const ALONE = 180 * SECOND;
const LABEL = 'koott.release';
/**
 * Two more labels on each version a release makes of a task definition. The set-up (story 9.1) adds its
 * versions to the same family, so "the newest one" alone does not say which one is the set-up's.
 */
const MADE_FROM = 'koott.made-from'; // the set-up's version that its content comes from
const SET_UP = 'koott.set-up'; // the set-up's newest version at that moment, also when it was made from an older one
const HIDDEN = 'hidden, version ';
/** What a new version of a task definition is made of. The rest AWS adds by itself. */
const DEFINITION = ['family', 'taskRoleArn', 'executionRoleArn', 'networkMode', 'containerDefinitions', 'volumes', 'placementConstraints', 'requiresCompatibilities', 'cpu', 'memory', 'runtimePlatform', 'ephemeralStorage'];
const sleepFor = (ms) => new Promise((r) => { setTimeout(r, ms); });

/**
 * One call of the `aws` command. Its error has AWS's own word for it in `code`. `input` null: everything stands in
 * `more`. A call that writes a file (get-object) needs that: the command does not take its names from the JSON.
 */
function cli(region) {
  return (service, call, input = {}, more = []) => new Promise((resolve, reject) => {
    execFile('aws', [service, call, ...more, ...(input ? ['--cli-input-json', JSON.stringify(input)] : []), '--region', region, '--output', 'json', '--no-cli-pager'], {
      maxBuffer: 1e8, timeout: 60 * SECOND, killSignal: 'SIGKILL', env: { ...process.env, AWS_RETRY_MODE: 'standard', AWS_MAX_ATTEMPTS: '5' },
    }, (err, stdout, stderr) => {
      if (!err) { resolve(stdout.trim() ? JSON.parse(stdout) : {}); return; }
      if (ENDED.test(stderr)) { reject(signInEnded()); return; }
      const code = /\((\w+)\) when calling/.exec(stderr)?.[1] || (err.code === 'ENOENT' ? 'NotInstalled' : 'Failed');
      reject(Object.assign(new Error(`AWS refused ${service} ${call} (${code === 'Failed' ? whyFailed(err.code, stderr) : code})`), { code }));
    });
  });
}
/** A question that got no answer at all, as when the network fails, is asked again. AWS's own no, and every
 * change, stands. A record that is written over is no change in that sense: twice the same does no harm. */
const patient = (call, sleep) => async (service, name, input, ...more) => {
  const again = /^(describe|list|get|filter)-/.test(name) || (name === 'put-object' && !input.IfNoneMatch);
  for (let i = 1; ; i += 1) {
    try { return await call(service, name, input, ...more); } catch (err) {
      if (i === 3 || err.code !== 'Failed' || !again) throw err;
      await sleep(3 * SECOND);
    }
  }
};
const none = (...codes) => (err) => { if (codes.includes(err.code)) return null; throw err; };

/** JSON files in a bucket, for record.js. create() is one step for everybody: S3 refuses the second. */
function bucketStore(call, bucket) {
  const key = (name) => ({ Bucket: bucket, Key: `${name}.json` });
  const withFile = async (fn) => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'koott-record-'));
    try { return await fn(path.join(folder, 'record.json')); } finally { fs.rmSync(folder, { recursive: true, force: true }); }
  };
  const write = (name, value, more = {}) => withFile((file) => {
    fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
    return call('s3api', 'put-object', { ...key(name), ContentType: 'application/json', ...more }, ['--body', file]);
  });
  return {
    get: (name) => withFile(async (file) => ((await call('s3api', 'get-object', null, [file, '--bucket', bucket, '--key', key(name).Key]).catch(none('NoSuchKey'))) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null)),
    async put(name, value) { await write(name, value); },
    create: (name, value) => write(name, value, { IfNoneMatch: '*' }).then(() => true, (err) => { if (['PreconditionFailed', 'ConditionalRequestConflict'].includes(err.code)) return false; throw err; }),
    async list(folder) {
      const { Contents } = await call('s3api', 'list-objects-v2', { Bucket: bucket, Prefix: `${folder}/` });
      return (Contents || []).map((o) => o.Key).filter((k) => k.endsWith('.json')).map((k) => k.slice(folder.length + 1, -5)).sort();
    },
  };
}

/** Asks CloudFront's own name for a page of another name, as it will be once the address has moved. */
function askFront({ front, address, where, password, port, ca }) {
  const headers = password ? { authorization: `Basic ${Buffer.from(`release:${password}`).toString('base64')}` } : {};
  return callFront({ front, address: `${new URL(address).origin}${where}`, headers, timeoutMs: 15 * SECOND, port, ca }).catch(() => ({ status: 0, text: '' }));
}

async function imageIdOf(call, ref) {
  const [repositoryName, imageTag] = ref.split(':');
  const found = await call('ecr', 'describe-images', { repositoryName, imageIds: [{ imageTag }] }).catch(none('ImageNotFoundException'));
  const image = found?.imageDetails?.[0];
  if (!image) return null;
  // ECS names the fingerprint of what it runs. Of a list of images that would be another one than ECR names.
  if (/index|manifest\.list/.test(image.imageManifestMediaType || '')) throw new Error(`The image ${ref} is a list of images, not one image.`);
  return image.imageDigest;
}

/** In the image store, with a sign-in that lives only as long as the push. */
async function pushTo(call, ref) {
  const { repositories } = await call('ecr', 'describe-repositories', { repositoryNames: [ref.split(':')[0]] });
  const uri = repositories[0].repositoryUri;
  const { authorizationData } = await call('ecr', 'get-authorization-token');
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'koott-docker-'));
  const docker = (...args) => new Promise((resolve, reject) => {
    execFile('docker', args, { maxBuffer: 1e8, timeout: 10 * 60 * SECOND, env: { ...process.env, DOCKER_CONFIG: folder } }, (err) => (err ? reject(new Error(`docker ${args[0]} failed`)) : resolve()));
  });
  const there = `${uri}:${ref.split(':')[1]}`;
  try {
    fs.writeFileSync(path.join(folder, 'config.json'), JSON.stringify({ auths: { [uri.split('/')[0]]: { auth: authorizationData[0].authorizationToken } } }), { mode: 0o600 });
    await docker('tag', ref, there);
    await docker('push', '--quiet', there);
  } finally { fs.rmSync(folder, { recursive: true, force: true }); }
}

module.exports = function aws(environment, { approvedBy, apiRepo, siteRepo, call: given, github = require('../github'), sleep = sleepFor, now = Date.now, front = askFront } = {}) {
  const n = names.aws(environment);
  const call = patient(given || cli(n.region), sleep);
  const approved = Boolean(approvedBy);
  const nameOf = { api: n.services.api, jobs: n.services.jobs, site: n.services.site };
  const settingsApp = (app) => (app === 'site' ? 'site' : 'api');
  const imageName = (app) => (app === 'site' ? n.images.site : n.images.api);
  const last = (arn) => String(arn).split('/').at(-1);
  const imageId = (ref) => imageIdOf(call, ref);
  const push = (ref) => pushTo(call, ref);

  // ── What is stored ───────────────────────────────────────────────────────────
  async function stored(app) {
    const at = storedAt(environment, app, '');
    const { Parameters } = await call('ssm', 'get-parameters-by-path', { Path: at.slice(0, -1), WithDecryption: approved });
    return (Parameters || []).map((p) => ({ ...p, name: p.Name.slice(at.length) }));
  }
  const readable = (p) => (p.Type === 'SecureString' && !approved ? `${HIDDEN}${p.Version}` : p.Value);
  /** The network of a one-off task: its own group, which alone may reach the reports of the file copy. */
  const taskNetwork = (v) => {
    const [, subnet, group, assignPublicIp] = /^(subnet-\w+) (sg-\w+) (ENABLED|DISABLED)$/.exec(v['task-network'] || '') || [];
    return subnet ? { awsvpcConfiguration: { subnets: [subnet], securityGroups: [group], assignPublicIp } } : null;
  };
  let kept;
  const values = async () => { kept ||= Object.fromEntries((await stored('release')).map((p) => [p.name, p.Value])); return kept; };

  let gate;
  /** The shared password in front of the beta's site. Read after the approval only: before it, AWS gives none in clear. */
  const passwordOf = async (app) => {
    if (app !== 'site' || environment !== 'staging' || !approved) return undefined;
    gate ||= (await stored('front')).find((p) => p.name === 'SITE_PASSWORD')?.Value;
    return gate;
  };

  // ── What runs ────────────────────────────────────────────────────────────────
  const definitions = new Map();
  /** One version by its ARN or as family:number, or the newest one by the family's name. That one can change, so it is not kept. */
  async function definition(arn) {
    if (!/:\d+$/.test(arn)) return (await call('ecs', 'describe-task-definition', { taskDefinition: arn })).taskDefinition;
    if (!definitions.has(arn)) definitions.set(arn, (await call('ecs', 'describe-task-definition', { taskDefinition: arn })).taskDefinition);
    return definitions.get(arn);
  }
  const containerOf = (d, app) => {
    const c = d.containerDefinitions.find((x) => x.name === n.containers[app]);
    if (!c) throw new Error(`The task definition ${d.family} has no container named ${n.containers[app]}`);
    return c;
  };
  /** Without the account's number, so that a record may hold it. */
  const shortOf = (d) => `${d.family}:${d.revision}`;
  const labelOf = (d, app, label) => containerOf(d, app).dockerLabels?.[label] || shortOf(d);
  async function service(app) {
    const { services } = await call('ecs', 'describe-services', { cluster: n.cluster, services: [nameOf[app]] });
    const s = (services || []).find((x) => x.serviceName === nameOf[app] && x.status === 'ACTIVE');
    if (!s) throw new Error(`AWS has no service ${nameOf[app]}`);
    return s;
  }
  /** Tasks of a kind that were there once and have not been seen to end. */
  const open = { api: new Set(), jobs: new Set(), site: new Set() };
  async function tasksOf(app) {
    const lists = await Promise.all(['RUNNING', 'STOPPED'].map((desiredStatus) => call('ecs', 'list-tasks', { cluster: n.cluster, serviceName: nameOf[app], desiredStatus })));
    const must = new Set([...open[app], ...lists[0].taskArns]);
    const arns = [...new Set([...must, ...lists[1].taskArns])];
    const found = [];
    for (let i = 0; i < arns.length; i += 100) {
      const { tasks, failures } = await call('ecs', 'describe-tasks', { cluster: n.cluster, tasks: arns.slice(i, i + 100) });
      const lost = (failures || []).find((f) => must.has(f.arn));
      if (lost) throw new Error(`AWS did not say whether a task of ${app} has ended`);
      found.push(...tasks);
    }
    found.forEach((t) => (t.lastStatus === 'STOPPED' || t.lastStatus === 'DELETED' ? open[app].delete(t.taskArn) : open[app].add(t.taskArn)));
    return { seen: found, left: found.filter((t) => open[app].has(t.taskArn)) };
  }
  /** The tasks of the version that the service is to have, and that nobody told to stop. Others can be there: see start(). */
  async function current(app) {
    const { taskDefinition } = await service(app);
    return (await tasksOf(app)).left.filter((t) => t.taskDefinitionArn === taskDefinition && t.desiredStatus === 'RUNNING');
  }

  /** Whether AWS has ever created a task of the version that the service is to have. Its counts too: a task that was only just made, or failed at once, can be missing in the list. */
  const wasMade = (s, own) => own.length > 0 || (s.deployments || []).some((d) => d.taskDefinition === s.taskDefinition && (d.runningCount || d.pendingCount || d.failedTasks));
  /** It ended by itself, or AWS ended it because it was ill. */
  const byItself = (t) => t.stopCode === 'EssentialContainerExited' || /health checks/.test(t.stoppedReason || '');

  async function running(app) {
    const s = await service(app);
    const { seen, left } = await tasksOf(app);
    const wants = s.desiredCount > 0;
    // Its own count too: a task that has only just been made can be missing in the list.
    if (!wants && !left.length && !s.runningCount && !s.pendingCount) return null;
    // While one is wanted, the service's own version is what counts. A task of another one is on its way out, and AWS ends it.
    const own = seen.filter((t) => t.taskDefinitionArn === s.taskDefinition);
    // Asked again (again()), the same version has two deployments for a while. AWS replaces a task of the older one, and that is no fault of the task.
    const newest = (s.deployments || []).find((x) => x.status === 'PRIMARY')?.id;
    const replaced = (t) => Boolean(newest && /^ecs-svc\//.test(t.startedBy || '') && t.startedBy !== newest);
    const fell = wants && !own.some((t) => t.desiredStatus === 'RUNNING' && t.healthStatus === 'HEALTHY') && own.find((t) => t.desiredStatus === 'STOPPED' && (byItself(t) || !replaced(t)));
    const d = await definition(wants || !left.length ? s.taskDefinition : left[0].taskDefinitionArn);
    const c = containerOf(d, app);
    return {
      definition: shortOf(d),
      id: c.image.split('@')[1] || c.image, release: c.dockerLabels?.[LABEL] || null,
      alive: wants && !fell, said: wants ? fell?.stoppedReason || '' : 'told to stop',
      falls: own.filter(byItself).length,
      made: wasMade(s, own),
      none: wants && !own.some((t) => t.desiredStatus === 'RUNNING'),
      others: left.some((t) => t.taskDefinitionArn !== s.taskDefinition || replaced(t)),
    };
  }

  const wanted = (app, more) => call('ecs', 'update-service', { cluster: n.cluster, service: nameOf[app], ...more });

  /**
   * A new version of a task definition: another image, and every setting that is stored now. `from` is the
   * version it is made of: the set-up's one that was on the page, or on the way back the one that ran.
   */
  async function register(family, app, image, label, from) {
    const setUp = labelOf(await definition(family), app, SET_UP);
    const base = await definition(from || setUp);
    const { repositories } = await call('ecr', 'describe-repositories', { repositoryNames: [imageName(app)] });
    // What stands under /koott/<environment>/task/ is for one-off tasks alone, such as the login of the old
    // database for the copy: the API and the jobs never get it.
    const all = new Map([...await stored(settingsApp(app)), ...(app === 'task' ? await stored('task') : [])].map((p) => [p.name, p]));
    const secrets = [...all.values()].map((p) => ({ name: p.name, valueFrom: p.Name }));
    const own = new Set(secrets.map((x) => x.name));
    const mine = containerOf(base, app);
    // Where koott-b tells the site to draw its pages again (utils/revalidate.js), also before the web addresses move.
    const v = await values();
    const given = app === 'site' ? [] : [{ name: 'SITE_FRONT', value: v['site-front'] }, { name: 'API_FRONT', value: v['api-front'] }];
    given.forEach((e) => own.add(e.name));
    const changed = { ...mine, image: `${repositories[0].repositoryUri}@${image.id}`, secrets, environment: [...(mine.environment || []).filter((e) => !own.has(e.name)), ...given], dockerLabels: { ...mine.dockerLabels, [LABEL]: label, [MADE_FROM]: labelOf(base, app, MADE_FROM), [SET_UP]: setUp } };
    const next = Object.fromEntries(DEFINITION.filter((k) => base[k] !== undefined).map((k) => [k, base[k]]));
    const { taskDefinition } = await call('ecs', 'register-task-definition', { ...next, containerDefinitions: base.containerDefinitions.map((c) => (c === mine ? changed : c)) });
    return taskDefinition.taskDefinitionArn;
  }

  async function logOf(app, task) {
    const { options } = containerOf(await definition(task.taskDefinitionArn), app).logConfiguration || {};
    if (!options?.['awslogs-group']) throw new Error(`The log of ${app} is not in CloudWatch`);
    const { events } = await call('logs', 'filter-log-events', { logGroupName: options['awslogs-group'], logStreamNames: [`${options['awslogs-stream-prefix']}/${n.containers[app]}/${last(task.taskArn)}`], startTime: new Date(task.createdAt).getTime() - 60 * SECOND }).catch(none('ResourceNotFoundException')) || {};
    return (events || []).map((e) => e.message).join('\n');
  }

  /** Whoever calls, and whether that is the role meant for this part of a release. */
  async function whoAmI() {
    const who = await call('sts', 'get-caller-identity').catch(() => null);
    if (!who) return ['There is no sign-in to AWS.'];
    const role = approved ? n.deployRole : n.prepareRole;
    return /:assumed-role\/([^/]+)\//.exec(who.Arn)?.[1] === role ? [] : [`This is signed in to AWS as somebody else than ${role}.`];
  }

  async function allThere() {
    const out = [];
    const look = async (what, fn) => { try { const said = await fn(); if (said) out.push(said); } catch (err) { out.push(`${what} cannot be read: ${err.message}.`); } };
    const { clusters } = await call('ecs', 'describe-clusters', { clusters: [n.cluster] });
    if (!clusters?.some((c) => c.status === 'ACTIVE')) return [`AWS has no cluster ${n.cluster}. The set-up comes first (story 9.1); a release never makes it.`];
    for (const app of ['api', 'jobs', 'site']) {
      await look(`The service ${nameOf[app]}`, async () => {
        const s = await service(app);
        const d = s.deploymentConfiguration || {};
        if (d.minimumHealthyPercent !== 0 || d.maximumPercent !== 100 || s.availabilityZoneRebalancing === 'ENABLED' || s.desiredCount > 1) return `The service ${nameOf[app]} is set up so that two could run at once. It must be 0 and 100 percent, one task, without zone rebalancing.`;
        if (d.deploymentCircuitBreaker?.rollback) return `The service ${nameOf[app]} goes back by itself, alone. The release does that for all three together, so its own must be off.`;
        containerOf(await definition(s.taskDefinition), app);
        containerOf(await definition(labelOf(await definition(nameOf[app]), app, SET_UP)), app); // the set-up's newest, which the next version is made from
        return null;
      });
    }
    await look(`The one-off task ${n.task}`, async () => { containerOf(await definition(labelOf(await definition(n.task), 'task', SET_UP)), 'task'); });
    await look('The image stores', async () => { await call('ecr', 'describe-repositories', { repositoryNames: Object.values(n.images) }); });
    await look('The place for the records', async () => { await call('s3api', 'head-bucket', { Bucket: n.records }); });
    await look('The values of the release', async () => {
      const v = await values();
      const gone = n.values.filter((k) => !v[k]);
      if (gone.length) return `Not stored: ${gone.map((k) => storedAt(environment, 'release', k)).join(', ')}.`;
      if (!['on', 'off'].includes(v['database-copy'])) return `${storedAt(environment, 'release', 'database-copy')} must be on or off.`;
      const wrong = ['site-front', 'api-front'].filter((k) => !isFront(v[k]));
      if (wrong.length) return `${wrong.map((k) => storedAt(environment, 'release', k)).join(' and ')} must be CloudFront's own name, without https://: the outputs SiteAddress and ApiAddress of the stack front.`;
      return taskNetwork(v) ? null : `${storedAt(environment, 'release', 'task-network')} is not what the set-up writes there.`;
    });
    return out;
  }

  /** PostgREST's own check of its health asks the database too (infra/lib/parts.js, REST). So this says that both are there. */
  async function databaseApi() {
    try {
      const { taskArns } = await call('ecs', 'list-tasks', { cluster: n.cluster, serviceName: n.rest, desiredStatus: 'RUNNING' });
      const { tasks } = taskArns.length ? await call('ecs', 'describe-tasks', { cluster: n.cluster, tasks: taskArns }) : { tasks: [] };
      if (tasks.some((t) => t.lastStatus === 'RUNNING' && t.healthStatus === 'HEALTHY')) return null;
      return `The database API (${n.rest}) ${tasks.length ? 'runs, but is not healthy. It says that also when it does not reach the database: look whether that is available' : `does not run. Start the database, then this one service alone${environment === 'staging' ? ' ("Sleeping (the beta only, by hand)" in infra/README.md, but leave api, site and jobs)' : ''}: started by hand, the API would open bookings`}. Without it no release can end good.`;
    } catch (err) { return `The database API cannot be read: ${err.message}.`; }
  }

  /**
   * The site's build settings, all public: variables of the `prepare` environment on GitHub, handed on one
   * by one by release.yml. Only the plan has them.
   */
  function buildSettings() {
    return approved ? null : Object.fromEntries(Object.entries(process.env).filter(([k]) => names.siteBuild.includes(k)));
  }

  const target = {
    environment,
    branch: `origin/${names.branch}`,
    indexed: environment === 'production',
    overlaps: false,
    databaseFromRecords: true,
    hides: (value) => String(value).startsWith(HIDDEN),
    store: bucketStore(call, n.records),
    stagingStore: environment === 'production' ? bucketStore(call, names.aws('staging').records) : undefined,
    /** Measured on the beta: the API needed 80 s to end (44 until it was told, 11 until AWS saw it end, 23 to clear), the next one came 7 s later and needed 45 to 60. A line of a log needs some seconds to be found. */
    limits: { stop: 240 * SECOND, healthy: 300 * SECOND, backHealthy: 300 * SECOND, forward: 30 * 60 * SECOND, whole: 46 * 60 * SECOND, logs: 15 * SECOND, poll: 3 * SECOND },
    imageId, running, buildSettings, databaseApi,

    async ready() {
      if (process.env.GITHUB_ACTIONS !== 'true') return [`A release to ${environment} runs on GitHub only, where a person is asked before it goes out. There is no sign-in to AWS for it here.`];
      const out = await github.guard(environment);
      if (approved) {
        const who = await github.approver(environment);
        if (!who || who !== approvedBy) out.push(`GitHub does not say that ${approvedBy} approved this run for ${environment}.`);
      }
      out.push(...await whoAmI());
      return out.length ? out : allThere();
    },
    checks: (app, commit) => github.checks(names.repositories[app], commit),
    async settings(app) { return Object.fromEntries((await stored(settingsApp(app))).map((p) => [p.name, readable(p)])); },
    /** AWS counts from 1 again when one is removed and stored anew, so the time belongs to it. */
    async settingVersions() {
      const of = async (where, app) => (await stored(where)).map((p) => ({ app, name: p.name, version: `${p.Version}, ${p.LastModifiedDate}`, sealed: p.Type === 'SecureString' }));
      return [...await of('api', 'koott-b'), ...await of('site', 'the site'), ...await of('task', 'one-off tasks'), ...await of('release', 'the release')];
    },

    async setUp() {
      const out = {};
      for (const app of ['api', 'jobs', 'site', 'task']) {
        const newest = await definition(app === 'task' ? n.task : nameOf[app]);
        const runs = app === 'task' ? newest : await definition((await service(app)).taskDefinition);
        out[app] = { next: labelOf(newest, app, SET_UP), now: labelOf(runs, app, MADE_FROM) };
      }
      return out;
    },

    /** As they were when the task that runs now was started: it read them then, and only then. */
    async runningSettings(app) {
      const [task] = await current(app);
      if (!task) return null;
      const from = new Date(task.startedAt || task.createdAt);
      const had = (containerOf(await definition(task.taskDefinitionArn), app).secrets || []).map((x) => x.name);
      const is = new Map((await stored(settingsApp(app))).map((p) => [p.name, p]));
      const out = {};
      for (const name of had) {
        const p = is.get(name);
        if (!p) out[name] = 'no longer stored';
        else if (new Date(p.LastModifiedDate) <= from) out[name] = readable(p);
        else {
          const { Parameters } = await call('ssm', 'get-parameter-history', { Name: p.Name, WithDecryption: approved });
          const then = (Parameters || []).filter((x) => new Date(x.LastModifiedDate) <= from).sort((a, b) => b.Version - a.Version)[0];
          out[name] = then ? readable(then) : 'not known any more';
        }
      }
      return out;
    },
    async copyRuns() { return (await values())['database-copy'] !== 'off'; },

    async build(app, commit, siteBuild) {
      // The site's image holds its build settings, so one that was built with others is another image.
      const values = app === 'site' ? siteBuild : {};
      const ref = `${imageName(app)}:${app === 'site' ? `${environment}-${commit}-${crypto.createHash('sha256').update(JSON.stringify(values)).digest('hex').slice(0, 8)}` : commit}`;
      const made = !(await imageId(ref));
      if (made) {
        if (app === 'api') images.buildApi({ repo: apiRepo, commit, ref });
        else images.buildSite({ repo: siteRepo, commit, ref, environment, values });
        const built = await new Promise((resolve, reject) => { execFile('docker', ['image', 'inspect', ref], { maxBuffer: 1e8 }, (err, out) => (err ? reject(new Error(`The image ${ref} was not built.`)) : resolve(JSON.parse(out)[0]))); });
        images.mustBe(built, { ref, commit });
        await push(ref);
      }
      const id = await imageId(ref);
      if (!id) throw new Error(`The image ${ref} did not arrive in the image store.`);
      return { ref, id, made };
    },

    async start(app, image, release, from) {
      if (await running(app)) throw new Error(`${app} was not started: one is still there`);
      const taskDefinition = await register(nameOf[app], app, image, release, from);
      // Before the service gets it: the set-up reads this, and so never puts an old version back.
      await call('ssm', 'put-parameter', { Name: storedAt(environment, n.running, app), Value: taskDefinition, Type: 'String', Overwrite: true });
      // First the version, with none wanted. AWS lists the older version's deployment for 23 to 53 s more, and whoever wants
      // one in that time gets a task of the OLDER version first, also when both are said in one call (measured on the beta,
      // 28 December). So one is wanted only once the new version's deployment is alone. And once AWS calls it COMPLETED: during a
      // deployment it may leave the wanted number aside for a time (its page on UpdateService, minimumHealthyPercent below 100).
      await wanted(app, { taskDefinition, desiredCount: 0 });
      const end = now() + ALONE;
      for (;;) {
        const { deployments = [], taskDefinition: is } = await service(app);
        if (is !== taskDefinition) throw new Error(`${app} was not started: somebody gave ${nameOf[app]} another version meanwhile`);
        const alone = deployments.length === 1 && deployments[0].taskDefinition === taskDefinition;
        if (alone && (deployments[0].rolloutState === 'COMPLETED' || now() >= end)) break;
        if (now() >= end) throw new Error(`${app} was not started: after ${ALONE / SECOND} s AWS still lists the older version of ${nameOf[app]}, and would start that one`);
        await sleep(3 * SECOND);
      }
      await wanted(app, { desiredCount: 1 });
    },
    /** Only while nothing at all is there and one is wanted: else false, and nothing was asked. */
    async again(app) {
      const s = await service(app);
      const { seen, left } = await tasksOf(app);
      if (s.desiredCount !== 1 || left.length || s.runningCount || s.pendingCount || wasMade(s, seen.filter((t) => t.taskDefinitionArn === s.taskDefinition))) return false;
      await wanted(app, { desiredCount: 1, forceNewDeployment: true });
      return true;
    },
    /** The look first, so that a task on its way out is remembered. It is told to stop also when that look fails. */
    async stop(app) { try { await tasksOf(app); } finally { await wanted(app, { desiredCount: 0 }); } },

    async healthy(app) {
      try { return (await current(app)).some((t) => t.lastStatus === 'RUNNING' && t.healthStatus === 'HEALTHY'); } catch (_) { return false; }
    },
    async ask(app, where) {
      try { const v = await values(); return await front({ front: v[`${app}-front`], address: v[`${app}-address`], where, password: await passwordOf(app) }); } catch (_) { return { status: 0, text: '' }; }
    },

    async task(image, args, { ms = 120 * SECOND, from } = {}) {
      const end = now() + ms + TO_CLEAR;
      const look = async (arns) => (await call('ecs', 'describe-tasks', { cluster: n.cluster, tasks: arns })).tasks;
      const allEnded = async (arns) => { for (;;) { const tasks = await look(arns); if (tasks.length === arns.length && tasks.every((t) => t.lastStatus === 'STOPPED')) return tasks; if (now() >= end) return null; await sleep(3 * SECOND); } };
      /** `ms` is the time of the command alone: AWS needs about 17 s before it begins and 23 s after it (measured on the beta). */
      const itsEnd = async (arn) => {
        const asked = now(); let [began, over] = [null, null];
        for (;;) {
          const [t] = await look([arn]);
          if (t?.lastStatus === 'STOPPED') return { ended: t, began };
          if (t?.startedAt || t?.lastStatus === 'RUNNING') began ??= now();
          if (t?.executionStoppedAt || t?.desiredStatus === 'STOPPED') over ??= now();
          if (now() >= (over !== null ? over + TO_CLEAR : began !== null ? began + ms : asked + TO_BEGIN)) return { ended: null, began };
          await sleep(3 * SECOND);
        }
      };
      // One that a stopped release left behind may still be changing the database: it ends first.
      // The same for one that a person started (once.js): it may be filling the database.
      const taskArns = (await Promise.all([n.task, n.once].map((family) => call('ecs', 'list-tasks', { cluster: n.cluster, family, desiredStatus: 'RUNNING' })))).flatMap((x) => x.taskArns);
      const theirs = taskArns.length ? (await look(taskArns)).filter((t) => t.group !== n.copyLook).map((t) => t.taskArn) : [];
      if (theirs.length && !(await allEnded(theirs))) return { code: null, out: '', why: 'an earlier one-off task still runs' };

      const taskDefinition = await register(n.task, 'task', image, 'one-off', from);
      const networkConfiguration = taskNetwork(await values());
      if (!networkConfiguration) return { code: null, out: '', why: 'the set-up has not written the network of a one-off task' };
      const { tasks, failures } = await call('ecs', 'run-task', {
        cluster: n.cluster, taskDefinition, count: 1, launchType: 'FARGATE', networkConfiguration, clientToken: crypto.randomUUID(),
        overrides: { containerOverrides: [{ name: n.containers.task, command: args }] },
      });
      if (!tasks?.length) return { code: null, out: '', why: `AWS did not start it (${failures?.[0]?.reason || 'no reason given'})` };
      const { ended, began } = await itsEnd(tasks[0].taskArn);
      if (!ended) {
        // Until it is gone: nothing else may change the database beside it.
        await call('ecs', 'stop-task', { cluster: n.cluster, task: tasks[0].taskArn, reason: 'over its time' });
        for (let i = 0; i < 30 && (await look([tasks[0].taskArn]))[0]?.lastStatus !== 'STOPPED'; i += 1) await sleep(3 * SECOND);
        return { code: null, out: '', why: began ? `it took longer than ${ms / SECOND} s` : `it did not begin within ${TO_BEGIN / SECOND} s` };
      }
      // The log arrives a little after the end: taken when it is there and no longer grows.
      let out = '';
      for (let i = 0; i < 10; i += 1) { const seen = await logOf('task', ended); if (seen && seen === out) break; out = seen; await sleep(2 * SECOND); }
      return { code: ended.containers.find((c) => c.name === n.containers.task)?.exitCode ?? null, out: out || ended.stoppedReason || '', where: `CloudWatch, the log of ${n.task}, task ${last(ended.taskArn)}` };
    },
    /** The alarm "a release went back" counts this. The release has ended: that nobody could be told changes nothing about it. */
    async wentWrong() {
      await call('cloudwatch', 'put-metric-data', { Namespace: `Koott/${environment}`, MetricData: [{ MetricName: 'ReleaseWentBack', Value: 1, Unit: 'Count' }] });
    },
    async logs(app) {
      const [task] = await current(app);
      return task ? logOf(app, task) : '';
    },
  };
  return target;
};
module.exports.askFront = askFront;
module.exports.bucketStore = bucketStore;
module.exports.cli = cli;
module.exports.imageIdOf = imageIdOf;
module.exports.pushTo = pushTo;
