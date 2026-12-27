/**
 * AWS as its guide describes it, for story 9.2: services, tasks that pass through every state while they
 * stop, settings with versions, image stores and a bucket. No answer here was recorded from a real
 * account. An unknown call is an error. `w.broken` collects each moment with two tasks of one kind.
 */
const names = require('../../deploy/release/names');
const awsTarget = require('../../deploy/release/targets/aws');

const ACCOUNT = '000000000000';
const refuse = (code) => { throw Object.assign(new Error(`refused (${code})`), { code }); };

function createAws(environment = 'staging', { stopMs = 40000, startMs = 20000, behave = {} } = {}) {
  const n = names.aws(environment);
  const w = {
    n, time: Date.parse('2026-12-24T12:00:00Z'), log: [], broken: [], tasks: [], definitions: new Map(), services: {}, params: new Map(), images: new Map(), files: new Map(), behave, oneOff: () => ({ code: 0, out: 'ok' }), 
    commits: {}, calls: [], approvedBy: 'asha',
  };
  const arn = (kind, id) => `arn:aws:ecs:ap-south-1:${ACCOUNT}:${kind}/${id}`;
  const iso = (ms) => new Date(ms).toISOString();
  w.param = (app, name, Value, Type = 'String', at = w.time - 86400000) => {
    const Name = `/koott/${environment}/${app}/${name}`;
    const all = w.params.get(Name) || [];
    all.push({ Name, Type, Value, Version: all.length + 1, LastModifiedDate: iso(at) });
    w.params.set(Name, all);
  };
  w.define = (family, container, image, more = {}) => {
    const revision = [...w.definitions.values()].filter((d) => d.family === family).length + 1;
    const d = {
      taskDefinitionArn: arn('task-definition', `${family}:${revision}`), family, revision, status: 'ACTIVE', compatibilities: ['FARGATE'], networkMode: 'awsvpc', cpu: '512', memory: '1024',
      executionRoleArn: `arn:aws:iam::${ACCOUNT}:role/x`, requiresCompatibilities: ['FARGATE'], runtimePlatform: { cpuArchitecture: 'ARM64' },
      containerDefinitions: [{ name: container, image, essential: true, environment: [{ name: 'PORT', value: '1' }], logConfiguration: { logDriver: 'awslogs', options: { 'awslogs-group': `/koott/${environment}/${container}`, 'awslogs-stream-prefix': 'koott' } }, ...more }],
    };
    w.definitions.set(d.taskDefinitionArn, d);
    return d.taskDefinitionArn;
  };
  const definitionOf = (name) => w.definitions.get(name) || [...w.definitions.values()].find((d) => `${d.family}:${d.revision}` === name) || [...w.definitions.values()].filter((d) => d.family === name).at(-1) || refuse('ClientException');
  const digestOf = (t) => definitionOf(t.taskDefinitionArn).containerDefinitions[0].image.split('@')[1];
  /** RUNNING, then DEACTIVATING, STOPPING, DEPROVISIONING, STOPPED, as the guide's page on a task's life says. */
  const stateOf = (t) => {
    if (t.stopAt !== null) {
      const part = (w.time - t.stopAt) / (t.oneOff ? 1000 : stopMs);
      return part >= 1 ? 'STOPPED' : part >= 0.8 ? 'DEPROVISIONING' : part >= 0.3 ? 'STOPPING' : 'DEACTIVATING';
    }
    return w.time < t.from + startMs ? 'PENDING' : 'RUNNING';
  };
  w.present = (app) => w.tasks.filter((t) => t.service === n.services[app] && stateOf(t) !== 'STOPPED');
  const does = (t) => w.behave[digestOf(t)] || {};
  w.serving = (app) => w.present(app).filter((t) => t.stopAt === null && w.time >= t.from + startMs + 5000 && !does(t).unhealthy);
  const begin = (service, taskDefinitionArn, more = {}) => { const t = { taskArn: arn('task', `${n.cluster}/${String(w.tasks.length + 1).padStart(32, '0')}`), service, taskDefinitionArn, from: w.time, stopAt: null, ...more }; w.tasks.push(t); return t; };
  w.begin = begin;
  /** What ECS does by itself: it brings the number of tasks to the wanted one, counting only running and pending ones. */
  w.scheduler = () => Object.values(w.services).forEach((s) => {
    const app = Object.keys(n.services).find((k) => n.services[k] === s.serviceName);
    const mine = w.tasks.filter((t) => t.service === s.serviceName && t.stopAt === null);
    mine.filter((t, i) => i >= s.desiredCount || t.taskDefinitionArn !== s.taskDefinition).forEach((t) => { t.stopAt = w.time; });
    if (mine.filter((t) => t.stopAt === null).length < s.desiredCount) {
      if (w.present(app).length) w.broken.push(`two of ${app} at ${iso(w.time)}`);
      begin(s.serviceName, s.taskDefinition);
    }
  });
  const shown = (t) => ({
    taskArn: t.taskArn, group: t.group || `family:${definitionOf(t.taskDefinitionArn).family}`, taskDefinitionArn: t.taskDefinitionArn, createdAt: iso(t.from), ...(t.oneOff?.neverBegan ? {} : { startedAt: iso(t.from + startMs) }), ...(t.oneOff?.stoppedReason && stateOf(t) === 'STOPPED' ? { stoppedReason: t.oneOff.stoppedReason } : {}), lastStatus: stateOf(t), desiredStatus: t.stopAt === null ? 'RUNNING' : 'STOPPED',
    healthStatus: t.service && w.serving(Object.keys(n.services).find((k) => n.services[k] === t.service)).includes(t) ? 'HEALTHY' : 'UNKNOWN',
    containers: [{ name: definitionOf(t.taskDefinitionArn).containerDefinitions[0].name, ...(t.oneOff && stateOf(t) === 'STOPPED' ? { exitCode: t.oneOff.code } : {}) }],
  });

  const answersTo = (role) => ({
    'sts get-caller-identity': () => ({ Account: ACCOUNT, Arn: role() ? `arn:aws:sts::${ACCOUNT}:assumed-role/${role()}/run` : refuse('ExpiredToken') }),
    'ecs describe-clusters': ({ clusters }) => ({ clusters: clusters.includes(n.cluster) && !w.noCluster ? [{ clusterName: n.cluster, status: 'ACTIVE' }] : [], failures: [] }),
    'ecs describe-services': ({ services }) => ({ services: services.map((s) => w.services[s]).filter(Boolean), failures: [] }),
    'ecs describe-task-definition': ({ taskDefinition }) => ({ taskDefinition: structuredClone(definitionOf(taskDefinition)) }),
    'ecs register-task-definition': (d) => {
      const extra = Object.keys(d).filter((k) => ['taskDefinitionArn', 'revision', 'status', 'compatibilities'].includes(k));
      if (extra.length) refuse('InvalidParameterException');
      const twice = d.containerDefinitions[0].environment.some((e) => d.containerDefinitions[0].secrets.some((s) => s.name === e.name));
      if (twice) refuse('ClientException');
      const made = w.define(d.family, d.containerDefinitions[0].name, '', {});
      Object.assign(w.definitions.get(made), d);
      return { taskDefinition: w.definitions.get(made) };
    },
    'ecs deregister-task-definition': ({ taskDefinition }) => { w.log.push(`definition gone ${taskDefinition.split('/').at(-1)}`); return {}; },
    'cloudformation describe-stacks': ({ StackName }) => ({ Stacks: [{ StackName, Outputs: w.outputs || [] }] }),
    'ecs list-tasks': ({ serviceName, family, startedBy, desiredStatus }) => ({
      taskArns: w.tasks.filter((t) => (serviceName ? t.service === serviceName : startedBy ? t.startedBy === startedBy : definitionOf(t.taskDefinitionArn).family === family) && (t.stopAt === null || (t.oneOff && w.time < t.stopAt) ? 'RUNNING' : 'STOPPED') === desiredStatus && !(t.hidden && desiredStatus === 'STOPPED')).map((t) => t.taskArn),
    }),
    // By its whole name or, with the cluster given, by its number alone.
    'ecs describe-tasks': ({ tasks }) => ({ tasks: w.tasks.filter((t) => tasks.some((a) => t.taskArn === a || t.taskArn.endsWith(`/${a}`))).map(shown), failures: tasks.filter((a) => !w.tasks.some((t) => t.taskArn === a || t.taskArn.endsWith(`/${a}`))).map((a) => ({ arn: a, reason: 'MISSING' })) }),
    'ecs update-service': ({ service, taskDefinition, desiredCount }) => {
      const s = w.services[service];
      if (taskDefinition) { s.taskDefinition = taskDefinition; w.toldBefore = w.toldBefore !== false && w.params.get(`/koott/${environment}/running/${service.split('-').at(-1)}`)?.at(-1).Value === taskDefinition; }
      if (desiredCount !== undefined) s.desiredCount = desiredCount;
      w.log.push(`${service.split('-').at(-1)} wants ${s.desiredCount}`);
      w.scheduler();
      return { service: s };
    },
    'ecs run-task': ({ taskDefinition, overrides, networkConfiguration, startedBy }) => {
      if (!networkConfiguration) refuse('InvalidParameterException');
      w.taskNetwork = networkConfiguration.awsvpcConfiguration;
      const args = overrides ? overrides.containerOverrides[0].command : definitionOf(taskDefinition).containerDefinitions[0].command;
      w.log.push(`task ${args.slice(1).join(' ')}`);
      const oneOff = w.oneOff(args, definitionOf(taskDefinition));
      const t = begin(null, taskDefinition, { oneOff, startedBy, from: w.time - startMs, stopAt: oneOff.never ? null : w.time + 5000 });
      return { tasks: [shown(t)], failures: [] };
    },
    'ecs stop-task': ({ task }) => { const t = w.tasks.find((x) => x.taskArn === task); t.stopAt = w.time; w.log.push('task stopped'); return { task: shown(t) }; },
    'ssm get-parameters-by-path': ({ Path, WithDecryption }) => (WithDecryption && role() !== n.deployRole ? refuse('AccessDeniedException') : { Parameters: [...w.params.values()].map((v) => v.at(-1)).filter((p) => p.Name.startsWith(`${Path}/`)).map((p) => (p.Type === 'SecureString' && !(WithDecryption && role() === n.deployRole) ? { ...p, Value: 'AQICAH-sealed' } : p)) }),
    'ssm put-parameter': ({ Name, Value, Type, Overwrite }) => {
      if (role() !== n.deployRole || !Name.startsWith(`/koott/${environment}/running/`)) refuse('AccessDeniedException');
      const [, , , app, name] = Name.split('/');
      if (w.params.has(Name) && !Overwrite) refuse('ParameterAlreadyExists');
      w.param(app, name, Value, Type, w.time);
      return { Version: w.params.get(Name).length };
    },
    'ssm get-parameter-history': ({ Name }) => ({ Parameters: w.params.get(Name).map((p) => (p.Type === 'SecureString' ? { ...p, Value: 'AQICAH-sealed' } : p)) }),
    'ecr describe-repositories': ({ repositoryNames }) => ({ repositories: repositoryNames.map((r) => ({ repositoryName: r, repositoryUri: `${ACCOUNT}.dkr.ecr.ap-south-1.amazonaws.com/${r}` })) }),
    'ecr describe-images': ({ repositoryName, imageIds }) => { const d = w.images.get(`${repositoryName}:${imageIds[0].imageTag}`); return d ? { imageDetails: [{ imageDigest: d, imageManifestMediaType: w.listed ? 'application/vnd.oci.image.index.v1+json' : 'application/vnd.oci.image.manifest.v1+json' }] } : refuse('ImageNotFoundException'); },
    'logs filter-log-events': ({ logStreamNames }) => { const t = w.tasks.find((x) => logStreamNames[0].endsWith(x.taskArn.split('/').at(-1))); return { events: t.oneOff ? t.oneOff.out.split('\n').map((message) => ({ message })) : [{ message: w.logged || '' }] }; },
    'cloudwatch put-metric-data': (input) => { if (role() !== n.deployRole || w.noAlarm) refuse('AccessDeniedException'); w.figures = [...(w.figures || []), input]; return {}; },
    's3api head-bucket': () => ({}),
    's3api list-objects-v2': ({ Bucket, Prefix }) => ({ Contents: [...w.files.keys()].filter((k) => k.startsWith(`${Bucket}/${Prefix}`)).map((k) => ({ Key: k.slice(Bucket.length + 1) })) }),
    's3api get-object': (input, [file, ...given]) => { if (input) refuse('Failed'); const [, bucket, , key] = given; const v = w.files.get(`${bucket}/${key}`); if (!v) refuse('NoSuchKey'); require('fs').writeFileSync(file, v); return {}; },
    's3api put-object': ({ Bucket, Key, IfNoneMatch }, [, file]) => { const k = `${Bucket}/${Key}`; if (IfNoneMatch && w.files.has(k)) refuse('PreconditionFailed'); w.files.set(k, require('fs').readFileSync(file, 'utf8')); return {}; },
  });
  /** Each caller has its own sign-in; w.role replaces it (null: none). */
  w.callAs = (own) => async (service, op, input = {}, more = []) => {
    const f = answersTo(() => (w.role === undefined ? own : w.role))[`${service} ${op}`];
    if (!f) throw new Error(`No such call in this made-up AWS: ${service} ${op}`);
    if (w.dead) throw new Error('killed');
    w.calls.push(`${service} ${op}`);
    w.scheduler();
    // A real one takes time, so that nothing here is ever at one instant.
    w.time += 200;
    const said = f(input, more);
    // The program ends after this call had its effect: it hears nothing, and says nothing any more.
    if (w.dieAfter && w.log.at(-1) === w.dieAfter) { w.dead = true; throw new Error('killed'); }
    return said;
  };

  // Something runs, and what the release needs is there.
  const start = { api: `sha256:api-old-${environment}`, site: `sha256:site-old-${environment}` };
  w.old = start;
  for (const app of ['api', 'jobs', 'site']) {
    const td = w.define(n.services[app], app, `${ACCOUNT}.dkr.ecr.ap-south-1.amazonaws.com/x@${app === 'site' ? start.site : start.api}`, { dockerLabels: { 'koott.release': '20261201-000000-old' }, secrets: [{ name: 'GOOGLE_SIGN_IN', valueFrom: 'x' }, { name: 'JWT_SECRET', valueFrom: 'x' }] });
    w.services[n.services[app]] = { serviceName: n.services[app], status: 'ACTIVE', desiredCount: 1, taskDefinition: td, availabilityZoneRebalancing: 'DISABLED', deploymentConfiguration: { minimumHealthyPercent: 0, maximumPercent: 100, deploymentCircuitBreaker: { enable: true, rollback: false } }, networkConfiguration: { awsvpcConfiguration: { subnets: [`subnet-${app}`] } } };
    begin(n.services[app], td, { from: w.time - 3600000 });
  }
  w.define(n.task, 'task', 'x@sha256:none');
  Object.entries({ 'site-address': 'https://staging.example', 'api-address': 'https://api.staging.example', 'site-front': 'site.cloudfront.net', 'api-front': 'api.cloudfront.net', 'database-copy': 'off', 'task-network': 'subnet-1a sg-2b ENABLED' }).forEach(([k, v]) => w.param('release', k, v));

  w.front = async ({ front, where }) => {
    const app = front.startsWith('api') ? 'api' : 'site';
    const [t] = w.serving(app);
    if (!t) return { status: 0, text: '' };
    if (where === '/health') return { status: 200, text: JSON.stringify({ commit: w.commits[digestOf(t)]?.slice(0, 7) }) };
    if (where === '/api/public/psychologists') return { status: 200, text: JSON.stringify({ data: { psychologists: [{ slug: 'asha' }] } }) };
    if (where.startsWith('/api/blogs')) return { status: 200, text: JSON.stringify({ data: { blogs: [{ slug: 'sleep' }] } }) };
    if (where.startsWith('/auth/callback') && does(t).keepsCode) w.logged = where;
    return { status: 200, text: '<a href="/service-page/asha"> /post/sleep' };
  };
  w.github = { guard: async () => [], approver: async () => w.approvedBy, checks: async () => ({ ok: true, said: 'checks green on GitHub (run 1)' }) };
  w.sleep = async (ms) => { w.time += ms; w.scheduler(); };
  w.target = (approvedBy = '', more = {}) => awsTarget(environment, { approvedBy, call: w.callAs(approvedBy ? n.deployRole : n.prepareRole), github: w.github, sleep: w.sleep, now: () => w.time, front: w.front, ...more });
  return w;
}

module.exports = { createAws, ACCOUNT };
