/**
 * What runs, and the load balancer in front of it (story 9.1, criteria 3, 4, 7 and 8).
 *
 * The site, the API and the jobs belong to the release (9.2): which version runs and whether one runs is
 * read from what the last release wrote down, so a change of the set-up never starts another one. A new
 * image, or a new setting of a container, arrives with the next release.
 *
 * Not so the sender of the way back (parts.js, SENDER): a person says which image it runs, and no release touches it.
 */
const { Aws, CfnCondition, CfnOutput, CfnParameter, Fn } = require('aws-cdk-lib');
const ecs = require('aws-cdk-lib/aws-ecs');
const elb = require('aws-cdk-lib/aws-elasticloadbalancingv2');
const { CfnRole } = require('aws-cdk-lib/aws-iam');
const { CfnLogGroup } = require('aws-cdk-lib/aws-logs');
const { CfnPrivateDnsNamespace, CfnService: CfnName } = require('aws-cdk-lib/aws-servicediscovery');
const { CfnParameter: CfnStored } = require('aws-cdk-lib/aws-ssm');
const { NO_REPORTS, PORTS, REPORTS, REST, SITE_SECRETS, mayOf, tasksOf } = require('./parts');
const { OURS, allow, arn, deny, doc, forService, forUs, given, join, part } = require('./base');
const { SETTINGS } = require('../../config/env');

const cap = (w) => w[0].toUpperCase() + w.slice(1);
/** The API, the jobs and the one-off tasks are one image and read one place (deploy/release/settings.js). */
const readsFrom = { site: 'site', rest: 'rest' };
/** The API and the site are asked by the load balancer. How long it lets the last answers finish. */
const LAST_ANSWERS = 30;
const publicAddress = (s) => (s.wayOut === 'public address' ? 'ENABLED' : 'DISABLED');

function balancer(stack, { s, names, network }) {
  const made = new elb.CfnLoadBalancer(stack, 'Balancer', {
    name: names.prefix, type: 'application', scheme: 'internal', ipAddressType: 'ipv4', subnets: network.inside, securityGroups: network.balancer,
    loadBalancerAttributes: Object.entries({
      'idle_timeout.timeout_seconds': '120', // a large file waits up to 60 s for its turn in koott-b
      'routing.http.drop_invalid_header_fields.enabled': 'true',
      'routing.http.xff_header_processing.mode': 'append', // koott-b counts two hops: CloudFront and this one
      'deletion_protection.enabled': 'true',
      // No log: it would keep whole addresses, and Google's one-time code stands in one (4.1).
      'access_logs.s3.enabled': 'false',
    }).map(([key, value]) => ({ key, value })),
  });
  const kind = s.namesOn ? 'encrypted' : 'plain';
  const doors = {};
  for (const app of ['site', 'api']) {
    const group = new elb.CfnTargetGroup(stack, `${cap(app)}Targets`, {
      vpcId: network.vpc, targetType: 'ip', protocol: 'HTTP', port: PORTS[app],
      healthCheckPath: '/health', healthCheckIntervalSeconds: 10, healthCheckTimeoutSeconds: 5, healthyThresholdCount: 2, unhealthyThresholdCount: 3, matcher: { httpCode: '200' },
      targetGroupAttributes: [{ key: 'deregistration_delay.timeout_seconds', value: String(LAST_ANSWERS) }],
    });
    const listener = new elb.CfnListener(stack, `${cap(app)}Door`, {
      loadBalancerArn: made.ref, port: PORTS.front[kind][app], protocol: s.namesOn ? 'HTTPS' : 'HTTP',
      ...(s.namesOn && { certificates: [{ certificateArn: given(stack, 'BalancerCertificate') }], sslPolicy: 'ELBSecurityPolicy-TLS13-1-2-2021-06' }),
      defaultActions: [{ type: 'forward', targetGroupArn: group.ref }],
    });
    doors[app] = { group, listener };
  }
  return { made, doors };
}

/** The names of the secrets without which the app does not go out. The release adds every stored setting. */
function secretsOf(app, environment, own) {
  if (own) return Object.keys(own);
  if (app === 'site') return SITE_SECRETS;
  if (app === 'rest') return REST.secrets;
  return SETTINGS.filter((x) => x.secret && x.needed.includes(environment)).map((x) => x.name);
}

/** The two roles of a task: the one ECS starts it with, and the one its own code has. */
function roles(stack, app, { s, names, data }, log) {
  // What only a one-off task needs, such as the login of the old database, has a place of its own: the API
  // and the jobs, which answer the internet or run for days, never get it.
  // The sender gets its own secrets one by one, and no place as a whole.
  const { secrets } = tasksOf(s)[app];
  const settings = secrets ? Object.entries(secrets).map(([name, place]) => arn(stack, 'ssm', `parameter/koott/${s.environment}/${place}/${name}`))
    : [readsFrom[app] || 'api', ...(app === 'task' ? ['task'] : [])].map((place) => data.secretsOf(stack, place));
  const images = arn(stack, 'ecr', `repository/${app === 'site' ? names.images.site : names.images.api}`);
  const start = new CfnRole(stack, `${cap(app)}Start`, {
    description: `ECS starts ${app} of ${s.environment} with it: image, settings, log`,
    // Without the account: AWS describes that condition for a task's own role only, and with one it does not fill in nothing would start.
    assumeRolePolicyDocument: forService('ecs-tasks.amazonaws.com'),
    policies: [{ policyName: 'start', policyDocument: doc(
      allow('ssm:GetParameters', settings),
      // Parameter Store says which setting it opens, so the key opens those of this app and no others.
      allow('kms:Decrypt', data.key, { StringLike: { 'kms:EncryptionContext:PARAMETER_ARN': settings } }),
      allow(['logs:CreateLogStream', 'logs:PutLogEvents'], log.attrArn),
      ...(app === 'rest' ? [] : [ // PostgREST's image is a public one
        allow('ecr:GetAuthorizationToken', '*'), // AWS knows no narrower form
        allow(['ecr:BatchCheckLayerAvailability', 'ecr:BatchGetImage', 'ecr:GetDownloadUrlForLayer'], images),
      ]),
    ) }],
  });
  const may = mayOf(app, s);
  const files = [data.buckets.private, data.buckets.public];
  const own = [
    ...(may.files ? [allow(may.files.objects, files.map((b) => join(b.attrArn, '/*')), OURS), allow(may.files.bucket, files.map((b) => b.attrArn), OURS)] : []),
    ...(may.whatsapp ? [allow('social-messaging:SendWhatsAppMessage', arn(stack, 'social-messaging', join('phone-number-id/', given(stack, 'WhatsAppNumber'))))] : []),
    ...(NO_REPORTS.includes(app) ? [deny('s3:*', join(data.buckets.private.attrArn, `/${REPORTS}*`))] : []),
  ];
  const role = new CfnRole(stack, `${cap(app)}Role`, {
    description: `What ${app} of ${s.environment} itself may do on AWS`, assumeRolePolicyDocument: forService('ecs-tasks.amazonaws.com', forUs()),
    ...(own.length && { policies: [{ policyName: 'own', policyDocument: doc(...own) }] }),
  });
  return { start, role };
}

/**
 * AWS starts with it what a person starts from a Mac before the first release: making the database, the first
 * migration and, on the beta, the fill (deploy/release/once.js). Their secrets stand in places of their
 * own, which no app and no release can read. Those of `bootstrap` are there for one hour in all. What needs a
 * login under `task` (the copy, and the check beside it) starts with TaskStart, which reads that place already.
 * One of them by its own name: backRights.js makes the login of the way back as the admin, so it needs that address
 * beside the admin's, and no other start may read both. Never `task` as a whole: the old database's owner stands there.
 */
function onceRole(stack, { s, names, data }, log) {
  const settings = ['api', 'bootstrap', ...(s.environment === 'staging' ? ['fill'] : [])].map((place) => data.secretsOf(stack, place));
  settings.push(arn(stack, 'ssm', `parameter/koott/${s.environment}/task/BACK_LOGIN_URL`));
  return new CfnRole(stack, 'OnceStart', {
    description: `ECS starts with it what a person starts once in ${s.environment}: image, settings, log`,
    assumeRolePolicyDocument: forService('ecs-tasks.amazonaws.com'),
    policies: [{ policyName: 'start', policyDocument: doc(
      allow('ssm:GetParameters', settings),
      allow('kms:Decrypt', data.key, { StringLike: { 'kms:EncryptionContext:PARAMETER_ARN': settings } }),
      allow(['logs:CreateLogStream', 'logs:PutLogEvents'], log.attrArn),
      allow('ecr:GetAuthorizationToken', '*'), // AWS knows no narrower form
      allow(['ecr:BatchCheckLayerAvailability', 'ecr:BatchGetImage', 'ecr:GetDownloadUrlForLayer'], arn(stack, 'ecr', `repository/${names.images.api}`)),
    ) }],
  });
}

/** Whether a person has said which image the sender runs. Before that none is started. */
const senderGiven = (stack) => stack.node.tryFindChild('SenderImageIsGiven') || new CfnCondition(stack, 'SenderImageIsGiven', { expression: Fn.conditionNot(Fn.conditionEquals(given(stack, 'SenderImage'), 'none')) });

/** `shared`: a log that is there already. The sender writes into the one-off tasks' log, where its alarm reads. */
function definition(stack, app, x, shared) {
  const { s, names } = x;
  const t = tasksOf(s)[app];
  const family = names.services[app] || (app === 'task' ? names.task : `${names.prefix}-${app}`);
  const log = shared || new CfnLogGroup(stack, `${cap(app)}Log`, { logGroupName: `/koott/${s.environment}/${app}`, retentionInDays: s.logDays });
  const { start, role } = roles(stack, app, x, log);
  const environment = {
    // What the set-up itself knows. Everything else is stored in Parameter Store, and a stored one wins.
    // HOSTNAME: AWS sets it to the task's own name, over the image's 0.0.0.0, and Next listens only on what it names. Then
    // the container's own health check, at 127.0.0.1, is refused and the site never becomes healthy (seen on 28 December).
    site: { API_INTERNAL_URL: `http://api.${names.inside}:${PORTS.api}/api`, HOSTNAME: '0.0.0.0' },
    rest: REST.settings,
    sender: { KOOTT_ENV: s.environment },
  }[app] || { KOOTT_ENV: s.environment, TRUST_PROXY_HOPS: '2' };
  // No release yet: this name stands in the store for no image, and nothing is started from it.
  const store = join(Aws.ACCOUNT_ID, '.dkr.ecr.', s.region, '.', Aws.URL_SUFFIX, `/${app === 'site' ? names.images.site : names.images.api}`);
  const image = app === 'rest' ? REST.image
    : app === 'sender' ? join(store, Fn.conditionIf(senderGiven(stack).logicalId, join('@', given(stack, 'SenderImage')), ':not-released-yet').toString())
      : join(store, ':not-released-yet');
  const writes = app === 'site'; // resized pictures; losing them only means resizing again
  const made = new ecs.CfnTaskDefinition(stack, `${cap(app)}Definition`, {
    family, requiresCompatibilities: ['FARGATE'], networkMode: 'awsvpc', cpu: String((t.size || s[app]).cpu), memory: String((t.size || s[app]).memory),
    runtimePlatform: { cpuArchitecture: 'ARM64', operatingSystemFamily: 'LINUX' },
    executionRoleArn: start.attrArn, taskRoleArn: role.attrArn, tags: part(app),
    ...(writes && { volumes: [{ name: 'pictures' }] }),
    containerDefinitions: [{
      name: names.containers[app] || app, image, essential: true, user: '1000:1000', readonlyRootFilesystem: true,
      ...(t.command && { command: t.command }),
      ...(PORTS[app] && { portMappings: [{ containerPort: PORTS[app], protocol: 'tcp' }] }),
      ...(writes && { mountPoints: [{ sourceVolume: 'pictures', containerPath: '/app/.next/cache', readOnly: false }] }),
      // Node as the first process loses a stop signal that comes early; this one passes it on.
      linuxParameters: { initProcessEnabled: true }, stopTimeout: t.stop,
      ...(t.health && { healthCheck: { command: t.health, interval: 10, timeout: 5, retries: 3, startPeriod: 60 } }),
      environment: Object.entries(environment).map(([name, value]) => ({ name, value })),
      secrets: secretsOf(app, s.environment, t.secrets).map((name) => ({ name, valueFrom: arn(stack, 'ssm', `parameter/koott/${s.environment}/${t.secrets?.[name] || readsFrom[app] || 'api'}/${name}`) })),
      logConfiguration: { logDriver: 'awslogs', options: { 'awslogs-group': log.ref, 'awslogs-region': s.region, 'awslogs-stream-prefix': app } },
    }],
  });
  return { made, start, role, log };
}

module.exports = function services(stack, x) {
  const { s, names, network } = x;
  const front = balancer(stack, x);
  const cluster = new ecs.CfnCluster(stack, 'Cluster', { clusterName: names.cluster, clusterSettings: [{ name: 'containerInsights', value: 'disabled' }] });
  const inside = new CfnPrivateDnsNamespace(stack, 'InsideNames', { name: names.inside, vpc: network.vpc, description: `Names inside the network of ${s.environment}` });
  const apps = {};
  for (const app of Object.keys(tasksOf(s))) apps[app] = definition(stack, app, x, app === 'sender' && apps.task.log);

  const once = onceRole(stack, x, apps.task.log);

  const ready = new CfnCondition(stack, 'DatabaseIsReady', { expression: Fn.conditionEquals(given(stack, 'DatabaseReady'), 'yes') });
  for (const [app, t] of Object.entries(tasksOf(s)).filter(([, one]) => one.service)) {
    let version = apps[app].made.ref;
    let count = Fn.conditionIf(ready.logicalId, 1, 0);
    if (app === 'sender') count = Fn.conditionIf(senderGiven(stack).logicalId, 1, 0);
    else if (app !== 'rest') {
      // A person stores `none` there once (README.md); each release writes its own version over it.
      const running = new CfnParameter(stack, `${cap(app)}Running`, { type: 'AWS::SSM::Parameter::Value<String>', default: `/koott/${s.environment}/${names.running}/${app}`, description: `Where the last release wrote down its version of ${app}. Not to be changed` });
      const first = new CfnCondition(stack, `${cap(app)}NotReleasedYet`, { expression: Fn.conditionEquals(running.valueAsString, 'none') });
      version = Fn.conditionIf(first.logicalId, version, running.valueAsString).toString();
      count = Fn.conditionIf(first.logicalId, 0, Aws.NO_VALUE); // no value: as the release set it
    }
    const door = front.doors[app];
    const named = ['api', 'rest'].includes(app) && new CfnName(stack, `${cap(app)}Name`, {
      name: app, namespaceId: inside.ref, dnsConfig: { dnsRecords: [{ type: 'A', ttl: 10 }], routingPolicy: 'MULTIVALUE' }, healthCheckCustomConfig: { failureThreshold: 1 },
    });
    const made = new ecs.CfnService(stack, `${cap(app)}Service`, {
      cluster: cluster.ref, serviceName: names.services[app] || `${names.prefix}-${app}`, tags: part(app), propagateTags: 'SERVICE', enableEcsManagedTags: true,
      launchType: 'FARGATE', platformVersion: 'LATEST', schedulingStrategy: 'REPLICA', enableExecuteCommand: false,
      taskDefinition: version, desiredCount: count,
      // Never two: the old one stops first, and AWS never starts a second one to even out the zones.
      availabilityZoneRebalancing: 'DISABLED',
      deploymentConfiguration: {
        minimumHealthyPercent: 0, maximumPercent: 100 * t.most,
        // Only the database API goes back by itself. The release takes the other three back together (9.2).
        deploymentCircuitBreaker: { enable: true, rollback: app === 'rest', resetOnHealthyTask: true, thresholdConfiguration: { type: 'COUNT', value: 3 } },
      },
      // The sender has the doors of a one-off task: out, and to the database. Nobody comes in to either.
      networkConfiguration: { awsvpcConfiguration: { subnets: network.tasks, securityGroups: [network.groups[app === 'sender' ? 'task' : app]], assignPublicIp: publicAddress(s) } },
      ...(door && { loadBalancers: [{ containerName: names.containers[app], containerPort: PORTS[app], targetGroupArn: door.group.ref }], healthCheckGracePeriodSeconds: 90 }),
      ...(named && { serviceRegistries: [{ registryArn: named.attrArn }] }),
    });
    if (door) made.addResourceDependency(door.listener);
  }

  // Where a release starts its one-off tasks (deploy/release/names.js, `task-network`). One subnet: such a
  // task has no need of a second zone.
  new CfnStored(stack, 'TaskNetwork', {
    name: `/koott/${s.environment}/release/task-network`, type: 'String', description: 'Written by the set-up: subnet, group and public address of a one-off task',
    value: join(network.tasks[0], ' ', network.groups.task, ' ', publicAddress(s)),
  });

  new CfnOutput(stack, 'DatabaseApi', { value: `http://rest.${names.inside}:${PORTS.rest}`, description: 'For DATABASE_API_URL' });
  new CfnOutput(stack, 'ApiInside', { value: `http://api.${names.inside}:${PORTS.api}/api`, description: 'API_INTERNAL_URL of the site; it has it already' });
  new CfnOutput(stack, 'OnceRole', { value: once.attrArn, description: 'For deploy/release/once.js, which reads it itself' });
  return { balancer: front.made, targets: { site: front.doors.site.group, api: front.doors.api.group }, apps, cluster: names.cluster };
};
