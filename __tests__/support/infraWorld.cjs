/**
 * A small set of templates that holds everything infra/checks/rules.js asks for, written by hand. It is
 * not the set-up: it lets the rules be tried in the normal test run, without infra's own packages. The
 * same list of openings is tried on the real templates by infra's own check.
 *
 * Rights, containers and fronts stand here as the lists have them (<data/SecretsKey> for the address of that
 * part): whether the real templates come out as those lists say is what infra's own check finds.
 */
const { BUDGET, COPY, DOORS, NEVER_LIMITED, namesOf, tasksOf, watchOf } = require('../../infra/lib/parts');
const expected = require('../../infra/checks/expected');
const { DATABASE, LISTENS } = require('../../infra/checks/lists');
const { lets, rights } = require('../../infra/checks/rights');

const ref = (id) => ({ Ref: id });
const arn = (id) => ({ 'Fn::GetAtt': [id, 'Arn'] });
const join = (...parts) => ({ 'Fn::Join': ['', parts] });
const doc = (...Statement) => ({ Version: '2012-10-17', Statement });
const tag = (part) => [{ Key: 'koott:part', Value: part }];
const cap = (s) => s[0].toUpperCase() + s.slice(1);

function world(settings) {
  const names = namesOf(settings.environment);
  const e = settings.environment;
  const N = {}; const D = {}; const V = {}; const F = {}; const L = {}; const A = {}; const C = {}; const X = {};
  const [may, letIn] = [rights(settings, names), lets(settings, names)];
  const own = (at) => [{ PolicyName: 'may', PolicyDocument: doc(...may[at]) }];
  const imports = (stack, out, name, value) => { stack.out ||= {}; stack.out[name] = { Value: value, Export: { Name: `${e}:${name}` } }; return { 'Fn::ImportValue': `${e}:${name}` }; };
  const add = (stack, id, Type, Properties, more) => { stack[id] = { Type, Properties, ...more }; return id; };

  // <stack/Part> of the lists as a template has it: the part itself, or what another stack hands over.
  const real = (value, stack) => JSON.parse(JSON.stringify(value), (_, v) => {
    const [, from, id] = (typeof v === 'string' && /^<([a-z-]+)\/(\w+)>$/.exec(v)) || [];
    if (!id) return v;
    const others = { data: D, services: V, front: F, 'front-log': L, watch: A };
    return others[from] === stack ? ref(id) : imports(others[from], 'out', id, ref(id));
  });

  // Network
  const doors = ['Site', 'Api'].map((x) => `balancer${x}${settings.namesOn ? 'Encrypted' : ''}`); // the balancer has a group for each of its doors
  for (const part of [...doors, 'site', 'api', 'jobs', 'rest', 'task', 'database']) add(N, `${cap(part)}Group`, 'AWS::EC2::SecurityGroup', { GroupDescription: part, Tags: tag(part) });
  let i = 0;
  for (const [from, to, port] of DOORS) {
    for (const p of [].concat(port[settings.namesOn ? 'encrypted' : 'plain'] ?? port)) {
      add(N, `door${i += 1}`, 'AWS::EC2::SecurityGroupIngress', { GroupId: { 'Fn::GetAtt': [`${from === 'cloudfront' ? cap(doors[(i + 1) % 2]) : cap(to)}Group`, 'GroupId'] }, IpProtocol: 'tcp', FromPort: p, ToPort: p, ...(from === 'cloudfront' ? { SourcePrefixListId: ref('CloudFrontList') } : { SourceSecurityGroupId: { 'Fn::GetAtt': [`${cap(from === 'balancer' ? doors[to === 'site' ? 0 : 1] : from)}Group`, 'GroupId'] } }) });
    }
  }
  add(N, 'internet', 'AWS::EC2::InternetGateway', {});
  if (settings.databaseCopyWayOut) add(N, 'onlyOut', 'AWS::EC2::EgressOnlyInternetGateway', {});
  if (settings.wayOut === 'NAT gateway') add(N, 'nat', 'AWS::EC2::NatGateway', {});
  const ways = { Tasks: settings.wayOut === 'NAT gateway' ? { DestinationCidrBlock: '0.0.0.0/0', NatGatewayId: ref('nat') } : { DestinationCidrBlock: '0.0.0.0/0', GatewayId: ref('internet') }, Data: settings.databaseCopyWayOut && { DestinationIpv6CidrBlock: '::/0', EgressOnlyInternetGatewayId: ref('onlyOut') } };
  for (const kind of ['Tasks', 'Inside', 'Data']) for (const n of [1, 2]) {
    add(N, `${kind}${n}Subnet`, 'AWS::EC2::Subnet', { MapPublicIpOnLaunch: false, Tags: [{ Key: 'Name', Value: `${names.prefix}-${kind.toLowerCase()}-${n}` }] });
    add(N, `${kind}${n}Routes`, 'AWS::EC2::RouteTable', {});
    add(N, `${kind}${n}RoutesOfSubnet`, 'AWS::EC2::SubnetRouteTableAssociation', { SubnetId: ref(`${kind}${n}Subnet`), RouteTableId: ref(`${kind}${n}Routes`) });
    if (ways[kind]) add(N, `${kind}${n}Out`, 'AWS::EC2::Route', { RouteTableId: ref(`${kind}${n}Routes`), ...ways[kind] }, kind === 'Tasks' && settings.wayOut === 'public address' && { DependsOn: ['InternetAttached'] });
  }
  const group = (part) => imports(N, 'out', `${cap(part)}Group`, { 'Fn::GetAtt': [`${cap(part)}Group`, 'GroupId'] });
  const subnets = (kind) => [1, 2].map((n) => imports(N, 'out', `${kind}${n}Subnet`, ref(`${kind}${n}Subnet`)));

  // Data
  add(D, 'SecretsKey', 'AWS::KMS::Key', { EnableKeyRotation: true, KeyPolicy: doc(...letIn['data/SecretsKey']) }, { DeletionPolicy: 'Retain', UpdateReplacePolicy: 'Retain' });
  add(D, 'databaseSubnets', 'AWS::RDS::DBSubnetGroup', { SubnetIds: subnets('Data') });
  add(D, 'databaseSettings', 'AWS::RDS::DBParameterGroup', { Family: 'postgres17', Parameters: DATABASE(settings) });
  add(D, 'database', 'AWS::RDS::DBInstance', {
    PubliclyAccessible: false, StorageEncrypted: true, DeletionProtection: true, MultiAZ: settings.standby, BackupRetentionPeriod: settings.backupDays, DeleteAutomatedBackups: false,
    AllowMajorVersionUpgrade: false, Engine: 'postgres', EngineVersion: '17', AllocatedStorage: String(settings.databaseGb), MaxAllocatedStorage: settings.databaseUpToGb, ManageMasterUserPassword: true,
    VPCSecurityGroups: [group('database')], DBParameterGroupName: ref('databaseSettings'), DBSubnetGroupName: ref('databaseSubnets'),
  }, { DeletionPolicy: 'Snapshot', UpdateReplacePolicy: 'Snapshot' });
  const ids = { private: 'PrivateFiles', public: 'PublicMedia', records: 'ReleaseRecords' };
  for (const [kind, name] of Object.entries(names.buckets)) {
    add(D, ids[kind], 'AWS::S3::Bucket', {
      BucketName: join(`${name}-`, ref('AWS::AccountId')), VersioningConfiguration: { Status: 'Enabled' },
      PublicAccessBlockConfiguration: { BlockPublicAcls: true, BlockPublicPolicy: true, IgnorePublicAcls: true, RestrictPublicBuckets: true },
      BucketEncryption: { ServerSideEncryptionConfiguration: [{ ServerSideEncryptionByDefault: { SSEAlgorithm: 'AES256' } }] },
      LifecycleConfiguration: { Rules: [{ Status: 'Enabled', NoncurrentVersionExpiration: { NoncurrentDays: settings.versionDays } }] },
    }, { DeletionPolicy: 'Retain', UpdateReplacePolicy: 'Retain' });
    const deny = { Effect: 'Deny', Principal: { AWS: '*' }, Action: 's3:*', Resource: [arn(ids[kind]), join(arn(ids[kind]), '/*')], Condition: { Bool: { 'aws:SecureTransport': 'false' } } };
    if (kind !== 'public') add(D, `${ids[kind]}Policy`, 'AWS::S3::BucketPolicy', { Bucket: ref(ids[kind]), PolicyDocument: doc(deny) });
    else {
      // Beside its CloudFront, whose number it names.
      const bucket = imports(D, 'out', 'PublicMedia', arn(ids[kind]));
      add(F, 'PublicMediaPolicy', 'AWS::S3::BucketPolicy', { Bucket: imports(D, 'out', 'PublicMediaName', ref(ids[kind])), PolicyDocument: doc({ ...deny, Resource: [bucket, join(bucket, '/*')] }, ...letIn['front/PublicMediaPolicy']) });
    }
  }

  // Services
  add(V, 'Balancer', 'AWS::ElasticLoadBalancingV2::LoadBalancer', {
    Scheme: 'internal', SecurityGroups: doors.map(group), Subnets: subnets('Inside'),
    LoadBalancerAttributes: [['idle_timeout.timeout_seconds', '120'], ['routing.http.drop_invalid_header_fields.enabled', 'true']].map(([Key, Value]) => ({ Key, Value })),
  });
  for (const [app, Port] of Object.entries(LISTENS(settings))) {
    add(V, `${cap(app)}Targets`, 'AWS::ElasticLoadBalancingV2::TargetGroup', {});
    add(V, `${cap(app)}Door`, 'AWS::ElasticLoadBalancingV2::Listener', { Port, Protocol: settings.namesOn ? 'HTTPS' : 'HTTP', DefaultActions: [{ Type: 'forward', TargetGroupArn: ref(`${cap(app)}Targets`) }] });
  }
  const secret = (app) => { const Name = { site: 'SITE_CALL_SECRET', rest: 'PGRST_JWT_SECRET', api: 'JWT_SECRET' }[app]; return { Name, ValueFrom: join('arn:', ref('AWS::Partition'), ':ssm:ap-south-1:', ref('AWS::AccountId'), `:parameter/koott/${e}/${app}/${Name}`) }; };
  const containers = expected.containers(settings);
  for (const [app, t] of Object.entries(tasksOf(settings))) {
    const [settingsApp, Id] = [{ site: 'site', rest: 'rest' }[app] || 'api', cap(app)];
    const isSender = app === 'sender';
    if (!isSender) add(V, `${Id}Log`, 'AWS::Logs::LogGroup', { RetentionInDays: settings.logDays });
    for (const kind of ['Start', 'Role']) add(V, `${Id}${kind}`, 'AWS::IAM::Role', { AssumeRolePolicyDocument: doc(...letIn[`services/${Id}${kind}`]), Policies: own(`services/${Id}${kind}`) });
    add(V, `${Id}Definition`, 'AWS::ECS::TaskDefinition', {
      Family: `${names.prefix}-${app}`, NetworkMode: 'awsvpc', Cpu: String(isSender ? 256 : settings[app].cpu), Memory: String(isSender ? 512 : settings[app].memory), RuntimePlatform: { CpuArchitecture: 'ARM64' }, Tags: tag(app), ...(app === 'site' && { Volumes: [{ Name: 'pictures' }] }), ExecutionRoleArn: arn(`${Id}Start`), TaskRoleArn: arn(`${Id}Role`),
      ContainerDefinitions: [{ ...real(containers[app], V), Secrets: isSender ? [['task', 'BACK_LOGIN_URL'], ['api', 'DATABASE_URL'], ['task', 'SENDER_LOGIN_URL']].map(([place, Name]) => ({ Name, ValueFrom: join('arn:', ref('AWS::Partition'), ':ssm:ap-south-1:', ref('AWS::AccountId'), `:parameter/koott/${e}/${place}/${Name}`) })) : [secret(settingsApp)] }],
    });
    if (!t.service) continue;
    const first = (before, after) => ({ 'Fn::If': ['NotReleasedYet', before, after] });
    add(V, `${Id}Service`, 'AWS::ECS::Service', {
      Tags: tag(app), AvailabilityZoneRebalancing: 'DISABLED',
      DesiredCount: isSender ? { 'Fn::If': ['SenderImageIsGiven', 1, 0] } : app === 'rest' ? { 'Fn::If': ['DatabaseIsReady', 1, 0] } : first(0, ref('AWS::NoValue')), TaskDefinition: isSender || app === 'rest' ? ref(`${Id}Definition`) : first(ref(`${Id}Definition`), ref(`${Id}Running`)),
      DeploymentConfiguration: { MinimumHealthyPercent: 0, MaximumPercent: 100, DeploymentCircuitBreaker: { Enable: true, Rollback: app === 'rest' } },
      NetworkConfiguration: { AwsvpcConfiguration: { AssignPublicIp: settings.wayOut === 'public address' ? 'ENABLED' : 'DISABLED', SecurityGroups: [group(isSender ? 'task' : app)], Subnets: subnets('Tasks') } },
      ...(['site', 'api'].includes(app) && { LoadBalancers: [{ TargetGroupArn: ref(`${Id}Targets`) }] }),
    }, ['site', 'api'].includes(app) && { DependsOn: [`${Id}Door`] });
  }

  add(V, 'OnceStart', 'AWS::IAM::Role', { AssumeRolePolicyDocument: doc(...letIn['services/OnceStart']), Policies: own('services/OnceStart') });

  const [address, oneOff] = [settings.wayOut === 'public address' ? 'ENABLED' : 'DISABLED', [subnets('Tasks')[0], imports(N, 'out', 'TaskGroup', { 'Fn::GetAtt': ['TaskGroup', 'GroupId'] })]];
  add(V, 'TaskNetwork', 'AWS::SSM::Parameter', { Type: 'String', Name: `/koott/${e}/release/task-network`, Value: join(oneOff[0], ' ', oneOff[1], ` ${address}`) });

  // Front
  for (const [id, DistributionConfig] of Object.entries(expected.fronts(settings))) add(F, id, 'AWS::CloudFront::Distribution', { Tags: tag(id.replace('Front', '').toLowerCase()), DistributionConfig: real(DistributionConfig, F) });
  for (const [at, properties] of Object.entries(expected.values(settings))) {
    const [stack, id] = at.split('/');
    const into = { front: F, 'front-log': L, watch: A }[stack];
    const kind = { Way: 'CloudFront::VpcOrigin', Source: 'Logs::DeliverySource', Delivery: 'Logs::Delivery', WithPlace: 'CloudFront::OriginRequestPolicy', MediaSign: 'CloudFront::OriginAccessControl', Where: 'Logs::DeliveryDestination', Email: 'SNS::Subscription' }[/Way|Source|Delivery|WithPlace|MediaSign|Where|Email/.exec(id)?.[0]] || 'CloudFront::CachePolicy';
    add(into, id, `AWS::${kind}`, real(properties, into), expected.WAITS(settings)[at] && { DependsOn: expected.WAITS(settings)[at] });
  }
  if (settings.namesOn && Object.keys(settings.leadNames).length) add(F, 'Lead', 'AWS::CloudFront::Function', { Name: 'lead' });
  if (settings.sitePassword) add(F, 'SitePassword', 'AWS::CloudFront::Function', { Name: 'password' });
  add(L, 'Log', 'AWS::Logs::LogGroup', {});
  add(L, 'MayWrite', 'AWS::Logs::ResourcePolicy', { PolicyDocument: JSON.stringify(doc(...letIn['front-log/MayWrite'])) });

  const seen = { SampledRequestsEnabled: false };
  if (settings.floodLimit) add(C, 'limit', 'AWS::WAFv2::WebACL', { Scope: 'CLOUDFRONT', DefaultAction: { Allow: {} }, VisibilityConfig: seen, Rules: [{ VisibilityConfig: seen, Statement: { RateBasedStatement: {
    AggregateKeyType: 'IP', Limit: settings.floodLimit, ScopeDownStatement: { NotStatement: { Statement: { OrStatement: { Statements: NEVER_LIMITED.map((SearchString) => ({ ByteMatchStatement: { SearchString } })) } } } },
  } } }] });

  // Watch
  add(A, 'Alarms', 'AWS::SNS::Topic', {});
  add(A, 'WhoMayTell', 'AWS::SNS::TopicPolicy', { PolicyDocument: doc(...letIn['watch/WhoMayTell']) });
  for (const [name, silence] of Object.entries(watchOf(settings))) add(A, `alarm${cap(name).replace(/-/g, '')}`, 'AWS::CloudWatch::Alarm', { AlarmName: `${names.prefix}-${name}`, AlarmActions: [ref('Alarms')], OKActions: [ref('Alarms')], TreatMissingData: silence === 'bad' ? 'breaching' : 'notBreaching', ...(name === 'way-back-stands' && { MetricName: 'OldestReplicationSlotLag', ComparisonOperator: 'GreaterThanOrEqualToThreshold', Threshold: settings.stoppedCopyGb * 512 * 1024 ** 2 }), ...(name === 'database-storage' && { Threshold: (settings.returnFeed ? 15 : 3) * 1024 ** 3 }) });
  if (settings.returnFeed) add(A, 'WayBackAliveLines', 'AWS::Logs::MetricFilter', { LogGroupName: `/koott/${e}/task`, FilterPattern: 'way-back.alive', MetricTransformations: [{ MetricName: 'WayBackAlive' }] });
  const [K, M] = [{}, {}];
  for (const [into, id, filter] of [[M, 'budget', { CostFilters: { TagKeyValue: [`user:koott:environment$${e}`] } }], [K, 'accountBudget', {}]]) add(into, id, 'AWS::Budgets::Budget', { Budget: { ...filter, CostTypes: { IncludeCredit: false } }, NotificationsWithSubscribers: BUDGET.map(([NotificationType, Threshold]) => ({ Notification: { NotificationType, Threshold, ComparisonOperator: 'GREATER_THAN' }, Subscribers: ['AlarmEmail', 'SecondAlarmEmail'].map((who) => ({ SubscriptionType: 'EMAIL', Address: { Ref: who } })) })) });

  if (settings.databaseCopy) {
    const here = (x) => join('arn:', ref('AWS::Partition'), ':ecs:ap-south-1:', ref('AWS::AccountId'), `:${x}`);
    add(A, 'CopyLookRole', 'AWS::IAM::Role', { AssumeRolePolicyDocument: doc(...letIn['watch/CopyLookRole']), Policies: own('watch/CopyLookRole') });
    for (const [id, name, ScheduleExpression, command, rule, code] of [['CopyLook', names.copyLook, `rate(${COPY.minutes} minutes)`, COPY.command(e), 'CopySaidActNow', COPY.actNow], ['CopyEachNight', names.copyCompare, COPY.compareAt, COPY.compare(e), 'CopySaidSame', COPY.same]]) {
      add(A, id, 'AWS::Scheduler::Schedule', { State: 'ENABLED', ScheduleExpression, Target: {
        RoleArn: arn('CopyLookRole'), Input: JSON.stringify({ containerOverrides: [{ name: names.containers.task, command }] }),
        EcsParameters: { TaskDefinitionArn: here(`task-definition/${names.task}`), TaskCount: 1, Group: name, NetworkConfiguration: { AwsvpcConfiguration: { Subnets: [oneOff[0]], SecurityGroups: [oneOff[1]], AssignPublicIp: address } } },
      } });
      add(A, rule, 'AWS::Events::Rule', { EventPattern: { detail: { group: [name], lastStatus: ['STOPPED'], containers: { exitCode: [code] } } } });
    }
    add(A, 'CopyBehindLines', 'AWS::Logs::MetricFilter', { LogGroupName: `/koott/${e}/task`, FilterPattern: 'copy.behind', MetricTransformations: [{ MetricName: 'CopyBehindSeconds' }] });
  }

  // Access
  add(X, 'ReleaseLimit', 'AWS::IAM::ManagedPolicy', { ManagedPolicyName: `${names.prefix}-release-limit`, PolicyDocument: doc(...may['access/ReleaseLimit']) });
  add(X, 'ReadReports', 'AWS::IAM::ManagedPolicy', { ManagedPolicyName: `${names.prefix}-read-reports`, PolicyDocument: doc(...may['access/ReadReports']) });
  add(X, 'AcceptDifferences', 'AWS::IAM::ManagedPolicy', { ManagedPolicyName: `${names.prefix}-accept-differences`, PolicyDocument: doc(...may['access/AcceptDifferences']) });
  for (const [id, RoleName] of [['Prepare', names.prepareRole], ['Release', names.deployRole]]) add(X, id, 'AWS::IAM::Role', { RoleName, PermissionsBoundary: ref('ReleaseLimit'), AssumeRolePolicyDocument: doc(...letIn[`access/${id}`]), Policies: own(`access/${id}`) });

  // Once for both environments
  add(K, 'GitHub', 'AWS::IAM::OIDCProvider', { Url: 'https://token.actions.githubusercontent.com', ClientIdList: ['sts.amazonaws.com'] });
  for (const [app, RepositoryName] of Object.entries(names.images)) add(K, `${app}Store`, 'AWS::ECR::Repository', { RepositoryName, ImageTagMutability: 'IMMUTABLE' }, { DeletionPolicy: 'Retain' });

  // Each opening changes what it gets, and the lists above are used more than once.
  const parameters = Object.fromEntries(Object.entries(expected.PARAMETERS(settings)).map(([id, [Type, AllowedPattern, Default]]) => [id, { Type, ...(AllowedPattern && { AllowedPattern }), ...(Default && { Default }) }]));
  const tells = expected.OUTPUTS(settings);
  const templates = structuredClone(Object.fromEntries(Object.entries({ account: K, budget: M, network: N, data: D, services: V, ...(settings.floodLimit && { limit: C }), front: F, 'front-log': L, watch: A, access: X }).map(([k, { out, ...Resources }]) => {
    for (const [id, r] of Object.entries(Resources)) {
      const labels = Object.entries(expected.tags(settings, k, id, r.Type));
      if (labels.length > 1 || r.Properties.Tags) r.Properties.Tags = labels.map(([Key, Value]) => ({ Key, Value }));
    }
    const Outputs = { ...out, ...Object.fromEntries(Object.entries(tells[k] || {}).map(([id, Value]) => [id, { Value }])) };
    return [k === 'account' ? 'koott-account' : `${names.prefix}-${k}`, { Parameters: parameters, Conditions: expected.CONDITIONS(settings)[k] || {}, Resources, Outputs }];
  })));
  return templates;
}

module.exports = { world, names: namesOf };
