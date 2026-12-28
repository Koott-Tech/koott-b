/**
 * Every way the set-up could be opened, done on purpose (story 9.1, criterion 3: "a test that opens each
 * of these on purpose fails"). Each changes finished templates, says which rule must notice, and with
 * which words. Tried on the small set-up of the normal test run and on the real templates.
 */
const all = (t) => Object.values(t).flatMap((x) => Object.values(x.Resources));
const of = (t, type) => all(t).filter((r) => r.Type === type);
const tag = (r) => (r.Properties.Tags || []).find((x) => x.Key === 'koott:part')?.Value;
const part = (t, type, name) => of(t, type).find((r) => tag(r) === name);
const db = (t) => of(t, 'AWS::RDS::DBInstance')[0].Properties;
const words = (x) => JSON.stringify(x);
const bucket = (t, name) => of(t, 'AWS::S3::Bucket').find((b) => words(b.Properties.BucketName).includes(name));
const stackOf = (t, type) => Object.values(t).find((x) => Object.values(x.Resources).some((r) => r.Type === type));
/** In any stack: the policy of public media names its CloudFront, and so stands beside that. */
const policyOf = (t, name) => {
  const stack = stackOf(t, 'AWS::S3::Bucket');
  const id = Object.keys(stack.Resources).find((k) => stack.Resources[k] === bucket(t, name));
  return of(t, 'AWS::S3::BucketPolicy').find((r) => words(r.Properties.Bucket).includes(id)).Properties.PolicyDocument.Statement;
};
const service = (t, app) => part(t, 'AWS::ECS::Service', app).Properties;
const container = (t, app) => part(t, 'AWS::ECS::TaskDefinition', app).Properties.ContainerDefinitions[0];
const front = (t, name) => part(t, 'AWS::CloudFront::Distribution', name).Properties.DistributionConfig;
const github = (t, name) => of(t, 'AWS::IAM::Role').find((r) => new RegExp(`-${name}$`).test(r.Properties.RoleName)).Properties;
const says = (t, name) => github(t, name).AssumeRolePolicyDocument.Statement[0].Condition.StringEquals;
const key = (k) => `token.actions.githubusercontent.com:${k}`;
/** One more right for a role. */
const give = (role, Action, Resource = '*') => { (role.Policies ||= []).push({ PolicyName: 'more', PolicyDocument: { Statement: [{ Effect: 'Allow', Action, Resource }] } }); };
const imageRight = (t) => github(t, 'prepare').Policies.flatMap((p) => p.PolicyDocument.Statement).find((s) => [].concat(s.Action).includes('s3:PutObject'));
/** One more door into a part, written into its group itself, where a resource of its own would not show. */
const door = (t, name, rule) => { const g = part(t, 'AWS::EC2::SecurityGroup', name).Properties; g.SecurityGroupIngress = [...(g.SecurityGroupIngress || []), { IpProtocol: 'tcp', ...rule }]; };
const taskRole = (t, app) => {
  for (const s of Object.values(t)) for (const r of Object.values(s.Resources)) if (r.Type === 'AWS::ECS::TaskDefinition' && tag(r) === app) return s.Resources[r.Properties.TaskRoleArn['Fn::GetAtt'][0]].Properties;
  return null;
};
/** One more part in a stack. */
const add = (t, stack, id, Type, Properties) => { t[Object.keys(t).find((k) => new RegExp(`^koott-\\w+-${stack}$`).test(k))].Resources[id] = { Type, Properties }; };
const OTHER = 'arn:aws:iam::other:root';
const scheduled = (t) => of(t, 'AWS::IAM::Role').find((r) => words(r.Properties.AssumeRolePolicyDocument).includes('scheduler')).Properties;
const dropAlarm = (t, name) => { const s = stackOf(t, 'AWS::CloudWatch::Alarm'); for (const [id, r] of Object.entries(s.Resources)) if (words(r.Properties.AlarmName || '').includes(name)) delete s.Resources[id]; };
const onceStart = (t) => stackOf(t, 'AWS::ECS::Service').Resources.OnceStart.Properties;
const startRole = (t, app) => { const s = stackOf(t, 'AWS::ECS::Service'); return s.Resources[part(t, 'AWS::ECS::TaskDefinition', app).Properties.ExecutionRoleArn['Fn::GetAtt'][0]].Properties; };
/** Another value of a plain setting. */
const plain = (t, app, name, value) => { container(t, app).Environment.find((x) => x.Name === name).Value = value; };
const alarm = (t, name) => of(t, 'AWS::CloudWatch::Alarm').find((a) => words(a.Properties.AlarmName).includes(name)).Properties;

module.exports = [
  // The database
  ['the database gets a public address', 'database', /no public address/, (t) => { db(t).PubliclyAccessible = true; }],
  ['the database leaves its public address to AWS\'s default', 'database', /no public address/, (t) => { delete db(t).PubliclyAccessible; }],
  ['the internet may reach the database', 'doors', /address range into database/, (t) => door(t, 'database', { CidrIp: '0.0.0.0/0', FromPort: 5432, ToPort: 5432 })],
  ['the internet may reach the database over IPv6', 'doors', /address range into database/, (t) => door(t, 'database', { CidrIpv6: '::/0', FromPort: 5432, ToPort: 5432 })],
  ['the whole network may reach the database', 'doors', /address range into database/, (t) => door(t, 'database', { CidrIp: '10.0.0.0/8', FromPort: 5432, ToPort: 5432 })],
  ['the site may reach the database', 'doors', /site → database/, (t) => doorFrom(t, 'site', 'database', 5432)],
  ['the site may reach PostgREST', 'doors', /site → rest/, (t) => doorFrom(t, 'site', 'rest', 3000)],
  ['the load balancer may reach PostgREST', 'doors', /balancer → rest/, (t) => doorFrom(t, 'balancer', 'rest', 3000)],
  ['the jobs process takes calls', 'doors', /api → jobs/, (t) => doorFrom(t, 'api', 'jobs', 80)],
  ['a door opens every port', 'doors', /more than one port of api/, (t) => door(t, 'api', { IpProtocol: '-1', SourceSecurityGroupId: { Ref: 'x' } })],
  ['a door of the list is gone', 'doors', /missing: rest → database/, (t) => { for (const s of Object.values(t)) for (const [id, r] of Object.entries(s.Resources)) if (r.Type === 'AWS::EC2::SecurityGroupIngress' && r.Properties.FromPort === 5432 && /rest/i.test(words(r.Properties.SourceSecurityGroupId))) delete s.Resources[id]; }],
  ['a group without a name', 'doors', /nobody can say whose door/, (t) => { stackOf(t, 'AWS::EC2::SecurityGroup').Resources.Extra = { Type: 'AWS::EC2::SecurityGroup', Properties: {} }; }],
  ['the database gets a way to the internet', 'network', /data: its ways out are/, (t) => { const s = stackOf(t, 'AWS::EC2::SubnetRouteTableAssociation'); for (const [id, r] of Object.entries(s.Resources)) if (r.Type === 'AWS::EC2::RouteTable') s.Resources[`out${id}`] = { Type: 'AWS::EC2::Route', Properties: { RouteTableId: { Ref: id }, DestinationCidrBlock: '0.0.0.0/0', GatewayId: 'igw' } }; }],
  ['the database is not encrypted', 'database', /encrypted/, (t) => { db(t).StorageEncrypted = false; }],
  ['the database takes connections without encryption', 'database', /rds.force_ssl/, (t) => { of(t, 'AWS::RDS::DBParameterGroup')[0].Properties.Parameters['rds.force_ssl'] = '0'; }],
  ['a stopped copy may fill the storage', 'database', /max_slot_wal_keep_size/, (t) => { delete of(t, 'AWS::RDS::DBParameterGroup')[0].Properties.Parameters.max_slot_wal_keep_size; }],
  ['assessment answers reach the database\'s log', 'database', /log_parameter_max_length must be 0/, (t) => { delete of(t, 'AWS::RDS::DBParameterGroup')[0].Properties.Parameters.log_parameter_max_length; }],
  ['the database can be deleted by accident', 'database', /by accident/, (t) => { db(t).DeletionProtection = false; }],
  ['the database leaves no last copy', 'database', /last copy/, (t) => { of(t, 'AWS::RDS::DBInstance')[0].DeletionPolicy = 'Delete'; }],
  ['the password of the database stands in the template', 'kinds', /MasterUserPassword/, (t) => { db(t).MasterUserPassword = 'made-up'; }],
  ['the database moves to another group', 'database', /own group only/, (t) => { db(t).VPCSecurityGroups = ['sg-x']; }],

  // The load balancer and the front
  ['the load balancer faces the internet', 'balancer', /internal/, (t) => { of(t, 'AWS::ElasticLoadBalancingV2::LoadBalancer')[0].Properties.Scheme = 'internet-facing'; }],
  ['the load balancer leaves that to AWS\'s default', 'balancer', /internal/, (t) => { delete of(t, 'AWS::ElasticLoadBalancingV2::LoadBalancer')[0].Properties.Scheme; }],
  ['the internet may reach the load balancer', 'doors', /address range into balancer/, (t) => door(t, 'balancer', { CidrIp: '0.0.0.0/0', FromPort: 443, ToPort: 443 })],
  ['another list of addresses may reach the load balancer', 'doors', /unknown list/, (t) => door(t, 'balancer', { SourcePrefixListId: 'pl-other', FromPort: 443, ToPort: 443 })],
  ['the load balancer keeps a log', 'balancer', /one-time code/, (t) => { of(t, 'AWS::ElasticLoadBalancingV2::LoadBalancer')[0].Properties.LoadBalancerAttributes.push({ Key: 'access_logs.s3.enabled', Value: 'true' }); }],
  ['the front leads to the private files', 'front', /not public media/, (t) => leadTo(t, 'files')],
  ['the front leads to the records of the releases', 'front', /not public media/, (t) => leadTo(t, 'releases')],
  ['the front goes over the internet', 'front', /outside the network/, (t) => { delete front(t, 'site').Origins[0].VpcOriginConfig; }],
  ['the front answers without encryption', 'front', /without encryption/, (t) => { front(t, 'api').DefaultCacheBehavior.ViewerProtocolPolicy = 'allow-all'; }],
  ['the front keeps pages', 'front', /keeps pages/, (t) => { front(t, 'site').DefaultCacheBehavior.CachePolicyId = 'kept'; }],
  ['the front keeps answers of the API', 'front', /keeps pages or answers/, (t) => { front(t, 'api').DefaultCacheBehavior.CachePolicyId = 'kept'; }],
  ['the front keeps robots.txt', 'front', /keeps \/robots.txt/, (t) => { front(t, 'site').CacheBehaviors.push({ PathPattern: '/robots.txt', ViewerProtocolPolicy: 'https-only', CachePolicyId: 'kept' }); }],
  ['the front keeps a picture without its form', 'front', /without what changes it/, (t) => { for (const p of of(t, 'AWS::CloudFront::CachePolicy')) { const h = p.Properties.CachePolicyConfig.ParametersInCacheKeyAndForwardedToOrigin.HeadersConfig; if (h.Headers) h.Headers = h.Headers.filter((x) => x !== 'Accept'); } }],
  ['the front keeps a 404', 'front', /must not keep a 404/, (t) => { delete front(t, 'media').CustomErrorResponses; }],
  ['the front keeps an error of the API', 'front', /must not keep a 503/, (t) => { const c = front(t, 'api'); c.CustomErrorResponses = c.CustomErrorResponses.filter((e) => e.ErrorCode !== 503); }],
  ['the front keeps the whole address in its log', 'front', /cs-uri-query/, (t) => { of(t, 'AWS::Logs::Delivery')[0].Properties.RecordFields.push('cs-uri-query'); }],
  ['the front gives up before a large file is saved', 'front', /120 s/, (t) => { front(t, 'api').Origins[0].VpcOriginConfig.OriginReadTimeout = 30; }],

  ...[
    ['the flood limit counts payment notices', /refuses .*webhook/, (r) => { delete r.Statement.RateBasedStatement.ScopeDownStatement; }],
    ['the flood limit keeps samples', /keeps samples/, (r) => { r.VisibilityConfig.SampledRequestsEnabled = true; }],
    ['the flood limit counts everybody together', /each address by itself/, (r) => { r.Statement.RateBasedStatement.AggregateKeyType = 'CONSTANT'; }],
  ].map(([what, sees, open]) => [what, 'limit', sees, (t) => open(of(t, 'AWS::WAFv2::WebACL')[0].Properties.Rules[0]), (s) => s.floodLimit > 0]),

  // Files
  ...['files', 'media', 'releases'].map((n) => [`everybody may read ${n}`, 'who', /not on its list/, (t) => { policyOf(t, n).push({ Effect: 'Allow', Principal: '*', Action: 's3:GetObject', Resource: '*' }); }]),
  ['the front may read the private files', 'who', /not on its list/, (t) => { policyOf(t, 'files').push(structuredClone(policyOf(t, 'media').find((s) => s.Effect === 'Allow'))); }],
  ['any CloudFront of anybody may read the media', 'who', /not on its list/, (t) => { delete policyOf(t, 'media').find((s) => s.Effect === 'Allow').Condition; }],
  ['the front may write media', 'who', /not on its list/, (t) => { policyOf(t, 'media').find((s) => s.Effect === 'Allow').Action = ['s3:GetObject', 's3:PutObject']; }],
  ['the private files are not blocked', 'files', /block all public access/, (t) => { bucket(t, 'files').Properties.PublicAccessBlockConfiguration.RestrictPublicBuckets = false; }],
  ['files travel without encryption', 'files', /refuse connections without encryption/, (t) => { const s = policyOf(t, 'files'); s.splice(s.findIndex((x) => x.Effect === 'Deny'), 1); }],
  ['earlier versions are not kept', 'files', /earlier versions/, (t) => { delete bucket(t, 'files').Properties.VersioningConfiguration; }],
  ['a deleted file is gone after a week', 'files', /30 days/, (t) => { bucket(t, 'files').Properties.LifecycleConfiguration.Rules.forEach((r) => { if (r.NoncurrentVersionExpiration) r.NoncurrentVersionExpiration.NoncurrentDays = 7; }); }],
  ['files disappear by themselves', 'files', /by itself/, (t) => { bucket(t, 'files').Properties.LifecycleConfiguration.Rules.push({ Status: 'Enabled', ExpirationInDays: 365 }); }],
  ['the files go with the set-up', 'files', /stay when the set-up goes/, (t) => { bucket(t, 'files').DeletionPolicy = 'Delete'; }],

  // The files while they move, and the reports of the file copy
  ['the file copy may delete files', 'roles', /not on its list: s3:DeleteObject/, (t) => give(taskRole(t, 'task'), 's3:DeleteObject', 'arn:aws:s3:::x/*'), (s) => s.fileCopy],
  ['a one-off task may read the files without need', 'roles', /not on its list: s3:GetObject/, (t) => give(taskRole(t, 'task'), 's3:GetObject', 'arn:aws:s3:::x/*')],
  ...['api', 'jobs', 'site'].map((app) => [`${app} may open the reports of the file copy`, 'roles', /missing: never s3:\* on .*file-copy-reports/, (t) => { for (const p of taskRole(t, app).Policies) p.PolicyDocument.Statement = p.PolicyDocument.Statement.filter((s) => s.Effect !== 'Deny'); }]),
  ['whoever reads the reports may read every file', 'roles', /not on its list: s3:GetObject on <data\/PrivateFiles>\/\* /, (t) => { const s = of(t, 'AWS::IAM::ManagedPolicy').find((r) => /read-reports/.test(r.Properties.ManagedPolicyName)).Properties.PolicyDocument.Statement[0]; s.Resource = JSON.parse(words(s.Resource).replace('file-copy-reports/', '')); }],
  ...[
    ['whoever accepts a difference may write every report', /not on its list: s3:PutObject on <data\/PrivateFiles>\/file-copy-reports\/\* /, (s) => { s.Resource = JSON.parse(words(s.Resource).replace('*/accepted.json', '*')); }],
    ['whoever accepts a difference may write every file', /not on its list: s3:PutObject on <data\/PrivateFiles>\/\* /, (s) => { s.Resource = JSON.parse(words(s.Resource).replace('file-copy-reports/*/accepted.json', '*')); }],
    ['whoever accepts a difference may delete a report', /not on its list: s3:DeleteObject/, (s) => { s.Action = [s.Action].flat().concat('s3:DeleteObject'); }],
  ].map(([what, sees, open]) => [what, 'roles', sees, (t) => open(of(t, 'AWS::IAM::ManagedPolicy').find((r) => /accept-differences/.test(r.Properties.ManagedPolicyName)).Properties.PolicyDocument.Statement[0])]),
  ['everybody of a group reads the reports', 'kinds', /Groups/, (t) => { of(t, 'AWS::IAM::ManagedPolicy').find((r) => /read-reports/.test(r.Properties.ManagedPolicyName)).Properties.Groups = ['all']; }],

  // The look at the database copy
  ...[
    ['nobody looks at the database copy', /must run copy\.js status at rate/, (t) => { of(t, 'AWS::Scheduler::Schedule')[0].Properties.State = 'DISABLED'; }],
    ['the look at the copy runs another command', /copy.js status/, (t) => { const x = of(t, 'AWS::Scheduler::Schedule')[0].Properties.Target; x.Input = x.Input.replace('status', 'again'); }],
    ['the look at the copy runs an old version', /newest version/, (t) => { const p = of(t, 'AWS::Scheduler::Schedule')[0].Properties.Target.EcsParameters; p.TaskDefinitionArn = JSON.parse(words(p.TaskDefinitionArn).replace('-task"', '-task:1"')); }],
    ['nobody notices "act now"', /exit code 4/, (t) => { of(t, 'AWS::Events::Rule').find((r) => words(r).includes('exitCode')).Properties.EventPattern.detail.containers.exitCode = [1]; }],
    ['nobody counts how far the copy is behind', /how far/, (t) => { of(t, 'AWS::Logs::MetricFilter').find((r) => words(r).includes('copy.behind')).Properties.LogGroupName = '/koott/other'; }],
  ].map(([what, sees, open]) => [what, 'copy', sees, open, (s) => s.databaseCopy]),
  ['the look at the copy may start everything', 'roles', /CopyLookRole.*not on its list: ecs:RunTask on \*/, (t) => give(scheduled(t), 'ecs:RunTask'), (s) => s.databaseCopy],
  ['the look at the copy may hand out the role of the API', 'roles', /CopyLookRole.*not on its list: iam:PassRole/, (t) => give(scheduled(t), 'iam:PassRole', 'arn:aws:iam::x:role/api'), (s) => s.databaseCopy],
  ['any service may take on the role of the look', 'who', /CopyLookRole.*not on its list/, (t) => { scheduled(t).AssumeRolePolicyDocument.Statement[0].Principal.Service = 'events.amazonaws.com'; }, (s) => s.databaseCopy],
  ['silence of the copy counts as fine', 'alarms', /silence as a problem/, (t) => { alarm(t, 'copy-behind').TreatMissingData = 'notBreaching'; }, (s) => s.databaseCopy],
  ['the nightly comparison is gone', 'copy', /must run copy.js compare at/, (t) => { const s = stackOf(t, 'AWS::Scheduler::Schedule'); delete s.Resources.CopyEachNight; }, (s) => s.databaseCopy],
  ['a comparison that found differences counts as a good one', 'copy', /nobody notices the exit code 0/, (t) => { stackOf(t, 'AWS::Scheduler::Schedule').Resources.CopySaidSame.Properties.EventPattern.detail.containers.exitCode = [0, 1]; }, (s) => s.databaseCopy],
  ['a night without a comparison counts as fine', 'alarms', /silence as a problem/, (t) => { alarm(t, 'copy-compare').TreatMissingData = 'notBreaching'; }, (s) => s.databaseCopy],
  ['the alarm "act now" is gone', 'alarms', /copy-act-now is missing/, (t) => dropAlarm(t, 'copy-act-now'), (s) => s.databaseCopy],
  ['the look at the copy goes on without the copy', 'kinds', /Scheduler::Schedule is not on the list/, (t) => { stackOf(t, 'AWS::SNS::Topic').Resources.Left = { Type: 'AWS::Scheduler::Schedule', Properties: {} }; }, (s) => !s.databaseCopy],
  ['the alarm of the copy rings without a copy', 'alarms', /copy-behind is there although/, (t, s) => { const x = structuredClone(of(t, 'AWS::CloudWatch::Alarm')[0]); x.Properties.AlarmName = `koott-${s.environment}-copy-behind`; stackOf(t, 'AWS::SNS::Topic').Resources.Left = x; }, (s) => !s.databaseCopy],
  ['the way back stands still and nobody is told', 'alarms', /way-back-stands is missing/, (t) => dropAlarm(t, 'way-back-stands'), (s) => s.returnFeed],
  ['the sender of the way back is silent and nobody is told', 'alarms', /way-back-silent is missing/, (t) => dropAlarm(t, 'way-back-silent'), (s) => s.returnFeed],
  ['silence of the sender counts as fine', 'alarms', /silence as a problem/, (t) => { alarm(t, 'way-back-silent').TreatMissingData = 'notBreaching'; }, (s) => s.returnFeed],
  ['nobody counts the sender\'s signs of life', 'alarms', /signs of life/, (t) => { of(t, 'AWS::Logs::MetricFilter').find((r) => words(r).includes('way-back.alive')).Properties.LogGroupName = '/koott/other'; }, (s) => s.returnFeed],
  ['the disk is nearly full beside the way back before somebody is told', 'alarms', /below 15 GB/, (t) => { alarm(t, 'database-storage').Threshold = 3 * 1024 ** 3; }, (s) => s.returnFeed],
  ['somebody is told only when the way back is lost', 'alarms', /half of stoppedCopyGb/, (t) => { alarm(t, 'way-back-stands').Threshold *= 2; }, (s) => s.returnFeed],
  ['nobody counts the files to repair', 'alarms', /files-to-repair is missing/, (t) => dropAlarm(t, 'files-to-repair'), (s) => s.filesInBoth],

  // One of each
  ['two APIs during a release', 'one of each', /0 and 100/, (t) => { service(t, 'api').DeploymentConfiguration.MaximumPercent = 200; }],
  ['two APIs when AWS balances the zones', 'one of each', /zone rebalancing/, (t) => { delete service(t, 'api').AvailabilityZoneRebalancing; }],
  ['more jobs by themselves', 'kinds', /ScalableTarget is not/, (t) => { stackOf(t, 'AWS::ECS::Service').Resources.More = { Type: 'AWS::ApplicationAutoScaling::ScalableTarget', Properties: {} }; }],
  ['the API goes back alone', 'one of each', /not go back alone/, (t) => { service(t, 'api').DeploymentConfiguration.DeploymentCircuitBreaker.Rollback = true; }],
  ['failed starts go on for ever', 'one of each', /few failed starts/, (t) => { delete service(t, 'jobs').DeploymentConfiguration.DeploymentCircuitBreaker; }],
  ['a change of the set-up starts another version', 'one of each', /last release set/, (t) => { service(t, 'site').TaskDefinition = 'koott-site:1'; }],
  ['a change of the set-up stops the API', 'one of each', /leave the number/, (t) => { service(t, 'api').DesiredCount = 0; }],
  ['the one-off task runs all the time', 'one of each', /one-off task/, (t) => { const s = stackOf(t, 'AWS::ECS::Service'); s.Resources.Task = structuredClone(part(t, 'AWS::ECS::Service', 'api')); s.Resources.Task.Properties.Tags = [{ Key: 'koott:part', Value: 'task' }]; }],
  ['a person can step into a container', 'one of each', /person into/, (t) => { service(t, 'api').EnableExecuteCommand = true; }],
  ['the database API runs twice', 'one of each', /one is wanted/, (t) => { service(t, 'rest').DesiredCount = 2; }],
  ['the API stands behind another group too', 'doors', /own group only/, (t) => { service(t, 'api').NetworkConfiguration.AwsvpcConfiguration.SecurityGroups.push('sg-x'); }],

  // The sender of the way back
  ...[
    ['two senders during a change', 'one of each', /0 and 100/, (t) => { service(t, 'sender').DeploymentConfiguration.MaximumPercent = 200; }],
    ['two senders when AWS balances the zones', 'one of each', /zone rebalancing/, (t) => { delete service(t, 'sender').AvailabilityZoneRebalancing; }],
    ['two senders are wanted', 'one of each', /one sender is wanted/, (t) => { service(t, 'sender').DesiredCount = 2; }],
    ['nobody runs the sender', 'one of each', /sender has no service/, (t) => { const s = stackOf(t, 'AWS::ECS::Service'); for (const [id, r] of Object.entries(s.Resources)) if (r.Type === 'AWS::ECS::Service' && tag(r) === 'sender') delete s.Resources[id]; }],
    ['the sender runs what the last release brought', 'one of each', /no release changes/, (t) => { service(t, 'sender').TaskDefinition = { Ref: 'ApiRunning' }; }],
    ['the sender runs an image nobody named', 'tasks', /Image is not the expected/, (t) => { container(t, 'sender').Image = 'koott-b:newest'; }],
    ['the sender stands in the group of the API', 'doors', /own group only/, (t) => { service(t, 'sender').NetworkConfiguration.AwsvpcConfiguration.SecurityGroups = service(t, 'api').NetworkConfiguration.AwsvpcConfiguration.SecurityGroups; }],
    ['the sender writes where no alarm reads', 'tasks', /LogConfiguration is not the expected/, (t) => { container(t, 'sender').LogConfiguration.Options['awslogs-group'] = '/koott/other'; }],
    ['the sender starts without the old database\'s address', 'tasks', /three addresses/, (t) => { const c = container(t, 'sender'); c.Secrets = c.Secrets.filter((x) => x.Name !== 'SENDER_LOGIN_URL'); }],
    ['the sender starts with every secret of the API', 'roles', /SenderStart.*not on its list: ssm:GetParameters/, (t) => give(startRole(t, 'sender'), 'ssm:GetParameters', 'arn:aws:ssm:x:parameter/koott/x/api/*')],
    ['the sender may read the files', 'roles', /SenderRole.*not on its list: s3:GetObject/, (t) => give(taskRole(t, 'sender'), 's3:GetObject', 'arn:aws:s3:::x/*')],
    ['the sender can write into its own container', 'tasks', /ReadonlyRootFilesystem is not the expected/, (t) => { container(t, 'sender').ReadonlyRootFilesystem = false; }],
    ['a release may start a sender', 'roles', /Release.*not on its list: ecs:RunTask/, (t) => give(github(t, 'release'), 'ecs:RunTask', 'arn:aws:ecs:x:task-definition/sender:*')],
  ].map((o) => [...o, (s) => s.returnFeed]),
  ['a release may stop the sender', 'roles', /missing: never ecs:StopTask/, (t) => { for (const p of github(t, 'release').Policies) p.PolicyDocument.Statement = p.PolicyDocument.Statement.filter((s) => !(s.Effect === 'Deny' && words(s).includes('ecs:StopTask'))); }],
  ['a sender runs without a way back', 'one of each', /not a known part/, (t) => { const s = stackOf(t, 'AWS::ECS::Service'); s.Resources.Left = structuredClone(part(t, 'AWS::ECS::Service', 'api')); s.Resources.Left.Properties.Tags = [{ Key: 'koott:part', Value: 'sender' }]; }, (s) => !s.returnFeed],

  // Tasks
  ['the API gets 512 MB', 'tasks', /1024 MB/, (t) => { part(t, 'AWS::ECS::TaskDefinition', 'api').Properties.Memory = '512'; }],
  ['a stop signal can be lost', 'tasks', /stop signal/, (t) => { container(t, 'jobs').LinuxParameters.InitProcessEnabled = false; }],
  ['a secret stands in the template', 'tasks', /Environment is not the expected.*JWT_SECRET/, (t) => { container(t, 'api').Environment.push({ Name: 'JWT_SECRET', Value: 'made-up' }); }],
  ['the site gets a secret of the API', 'tasks', /another app/, (t) => { container(t, 'site').Secrets.push(container(t, 'api').Secrets[0]); }],
  ['logs are kept for ever', 'tasks', /log must be kept/, (t) => { of(t, 'AWS::Logs::LogGroup').forEach((g) => { delete g.Properties.RetentionInDays; }); }],

  // Roles
  ['the site may read the files', 'roles', /not on its list: s3:GetObject/, (t) => give(taskRole(t, 'site'), 's3:GetObject', 'arn:aws:s3:::x/*')],
  ['the API may empty a bucket\'s rules', 'roles', /not on its list: s3:PutBucketPolicy/, (t) => give(taskRole(t, 'api'), 's3:PutBucketPolicy', 'arn:aws:s3:::x')],
  ['the API may do everything', 'roles', /not on its list: \* on \*/, (t) => give(taskRole(t, 'api'), '*')],
  ['the jobs may write to every WhatsApp number', 'roles', /not on its list: social-messaging/, (t) => give(taskRole(t, 'jobs'), 'social-messaging:SendWhatsAppMessage')],
  ['the site starts with the API\'s settings', 'roles', /not on its list: ssm:GetParameters/, (t) => { for (const s of Object.values(t)) for (const r of Object.values(s.Resources)) if (r.Type === 'AWS::ECS::TaskDefinition' && tag(r) === 'site') give(s.Resources[r.Properties.ExecutionRoleArn['Fn::GetAtt'][0]].Properties, 'ssm:GetParameters', 'arn:aws:ssm:x:parameter/koott/*'); }],
  ['the API starts with the secrets of making the database', 'roles', /ApiStart.*not on its list: ssm:GetParameters/, (t) => give(startRole(t, 'api'), 'ssm:GetParameters', 'arn:aws:ssm:x:parameter/koott/staging/bootstrap/*')],
  ['a release may hand out the role of what a person starts', 'roles', /Release.*not on its list: iam:PassRole/, (t) => give(github(t, 'release'), 'iam:PassRole', 'arn:aws:iam::x:role/once')],
  ['a pull request can release', 'who', /not on its list/, (t) => { says(t, 'release')[key('sub')] = 'repo:Koott-Tech@219286692/koott-b@1349201855:pull_request'; }],
  ['the older form of the name is let in as well', 'who', /not on its list/, (t) => { const of = says(t, 'release'); of[key('sub')] = [of[key('sub')], 'repo:Koott-Tech/koott-b:environment:staging']; }],
  ['another owner of the same name can release', 'who', /not on its list/, (t) => { const of = says(t, 'prepare'); of[key('sub')] = JSON.parse(JSON.stringify(of[key('sub')]).replace('@219286692', '@1')); }],
  ['any environment can release', 'who', /not on its list/, (t) => { github(t, 'release').AssumeRolePolicyDocument.Statement[0].Condition.StringLike = { [key('sub')]: 'repo:Koott-Tech@219286692/koott-b@1349201855:*' }; }],
  ['any branch can release', 'who', /not on its list/, (t) => { delete says(t, 'release')[key('ref')]; }],
  ['any workflow can release', 'who', /not on its list/, (t) => { delete says(t, 'release')[key('job_workflow_ref')]; }],
  ['another repository can release', 'who', /not on its list/, (t) => { delete says(t, 'prepare')[key('repository_id')]; }],
  ['a release may delete the database', 'roles', /not on its list: rds:DeleteDBInstance/, (t) => give(github(t, 'release'), 'rds:DeleteDBInstance')],
  ['a release may change the set-up', 'roles', /not on its list: sts:AssumeRole/, (t) => give(github(t, 'release'), 'sts:AssumeRole')],
  ['a release may delete files', 'roles', /not on its list: s3:DeleteObject/, (t) => give(github(t, 'release'), 's3:DeleteObject')],
  ['the part before the approval reads secrets', 'roles', /not on its list: kms:Decrypt/, (t) => give(github(t, 'prepare'), 'kms:Decrypt')],
  ['the part before the approval starts something', 'roles', /not on its list: ecs:RunTask/, (t) => give(github(t, 'prepare'), 'ecs:RunTask')],
  ['the part before the approval writes any record', 'roles', /not on its list: s3:PutObject/, (t) => { const s = imageRight(t); s.Resource = JSON.parse(JSON.stringify(s.Resource).replace('/images/*', '/*')); }],
  ['the part before the approval writes to another bucket', 'roles', /not on its list: s3:PutObject/, (t) => give(github(t, 'prepare'), 's3:PutObject', 'arn:aws:s3:::somewhere-else/images/*')],
  ['the part before the approval cannot write down its images', 'roles', /on its list and missing: s3:PutObject/, (t) => { imageRight(t).Action = 's3:GetObject'; }],
  ['the secrets have no key of their own', 'parts', /AWS::KMS::Key|must be one/, (t) => { const s = stackOf(t, 'AWS::KMS::Key'); for (const [id, r] of Object.entries(s.Resources)) if (r.Type === 'AWS::KMS::Key') delete s.Resources[id]; }],
  ['a role may use every key', 'roles', /not on its list: kms:Decrypt on \*/, (t) => give(github(t, 'release'), 'kms:Decrypt')],

  ['a release has no limit above it', 'roles', /no limit above/, (t) => { delete github(t, 'release').PermissionsBoundary; }],
  ['the limit above a release lets it delete the database', 'roles', /missing: never rds:\*/, (t) => { for (const p of of(t, 'AWS::IAM::ManagedPolicy')) for (const s of p.Properties.PolicyDocument.Statement) if (s.Effect === 'Deny') s.Action = s.Action.filter((a) => a !== 'rds:*'); }],
  ['a release hands a role to something else than a task', 'roles', /not on its list: iam:PassRole/, (t) => { const s = github(t, 'release').Policies.flatMap((p) => p.PolicyDocument.Statement).find((x) => x.Action === 'iam:PassRole'); delete s.Condition; }],
  ['a stored image can be replaced', 'images', /replaced by another/, (t) => { of(t, 'AWS::ECR::Repository')[0].Properties.ImageTagMutability = 'MUTABLE'; }],
  ['the part before the approval deletes images', 'roles', /not on its list: ecr:BatchDeleteImage/, (t) => give(github(t, 'prepare'), 'ecr:BatchDeleteImage')],

  // What an independent reader opened on the real templates (25 December). None was on a list of bad things
  ['every AWS account may use the key of the secrets', 'who', /SecretsKey.*not on its list/, (t) => of(t, 'AWS::KMS::Key')[0].Properties.KeyPolicy.Statement.push({ Effect: 'Allow', Principal: { AWS: '*' }, Action: 'kms:*', Resource: '*' })],
  ['another account may take on the role of the API', 'who', /ApiRole.*not on its list/, (t) => taskRole(t, 'api').AssumeRolePolicyDocument.Statement.push({ Effect: 'Allow', Action: 'sts:AssumeRole', Principal: { AWS: OTHER } })],
  ['one more role, for another account', 'roles', /not a role or a policy of the list/, (t) => add(t, 'access', 'Outside', 'AWS::IAM::Role', { AssumeRolePolicyDocument: { Statement: [{ Effect: 'Allow', Action: 'sts:AssumeRole', Principal: { AWS: OTHER } }] }, Policies: [{ PolicyName: 'x', PolicyDocument: { Statement: [{ Effect: 'Allow', Action: ['s3:GetObject'], Resource: '*' }] } }] })],
  ['the private files are copied to another account', 'kinds', /ReplicationConfiguration/, (t) => { bucket(t, 'files').Properties.ReplicationConfiguration = { Role: 'x', Rules: [{ Status: 'Enabled', Destination: { Bucket: 'arn:aws:s3:::other' } }] }; }],
  ['a second door to the private files', 'kinds', /S3::AccessPoint is not/, (t) => add(t, 'data', 'Ap', 'AWS::S3::AccessPoint', { Bucket: 'x', Policy: { Statement: [{ Effect: 'Allow', Principal: { AWS: OTHER }, Action: 's3:GetObject', Resource: '*' }] } })],
  ['the part before the approval reads the password of the database', 'roles', /Prepare.*not on its list: secretsmanager:GetSecretValue/, (t) => give(github(t, 'prepare'), 'secretsmanager:GetSecretValue')],
  ['the part before the approval writes every object, by a star', 'roles', /Prepare.*not on its list: s3:\*Object/, (t) => give(github(t, 'prepare'), 's3:*Object')],
  ['the part before the approval starts tasks, by a star', 'roles', /Prepare.*not on its list: ecs:R\*/, (t) => give(github(t, 'prepare'), 'ecs:R*')],
  ['the database writes down every statement', 'database', /log_statement must be none/, (t) => { of(t, 'AWS::RDS::DBParameterGroup')[0].Properties.Parameters.log_statement = 'all'; }],
  ['the front keeps built files without the web address', 'front', /without the web address/, (t) => { of(t, 'AWS::CloudFront::CachePolicy').find((r) => /built/.test(r.Properties.CachePolicyConfig.Name)).Properties.CachePolicyConfig.ParametersInCacheKeyAndForwardedToOrigin.HeadersConfig = { HeaderBehavior: 'none' }; }],
  ['the log of the API goes to another account', 'kinds', /SubscriptionFilter is not/, (t) => add(t, 'services', 'Leak', 'AWS::Logs::SubscriptionFilter', { LogGroupName: { Ref: 'ApiLog' }, FilterPattern: '', DestinationArn: 'arn:aws:logs:ap-south-1:other:destination:x' })],
  ['the image stores are open to everybody', 'kinds', /RegistryPolicy is not/, (t) => add(t, 'services', 'Reg', 'AWS::ECR::RegistryPolicy', { PolicyText: { Statement: [{ Effect: 'Allow', Principal: '*', Action: 'ecr:*', Resource: '*' }] } })],
  ['the API runs an image of somebody else', 'tasks', /Image is not the expected/, (t) => { container(t, 'api').Image = 'somebody/else:latest'; }],
  ['a function with an address on the internet stands beside the jobs', 'kinds', /Lambda::Url is not/, (t) => { add(t, 'services', 'F', 'AWS::Lambda::Function', { Role: { 'Fn::GetAtt': ['JobsRole', 'Arn'] } }); add(t, 'services', 'U', 'AWS::Lambda::Url', { AuthType: 'NONE', TargetFunctionArn: { Ref: 'F' } }); }],
  ['the database\'s subnets lose their own ways', 'network', /Data1Subnet.*of its own/, (t) => { const { Resources } = stackOf(t, 'AWS::EC2::SecurityGroup'); for (const id of Object.keys(Resources)) if (/^Data\dRoutesOfSubnet/.test(id)) delete Resources[id]; }],
  ['the load balancer is offered to other networks', 'kinds', /VPCEndpointService is not/, (t) => add(t, 'services', 'Es', 'AWS::EC2::VPCEndpointService', { AcceptanceRequired: false, NetworkLoadBalancerArns: [{ Ref: 'Balancer' }] })],
  ['a secret in plain text under a harmless name', 'tasks', /Environment is not the expected.*SMTP_PASS/, (t) => { container(t, 'api').Environment.push({ Name: 'SMTP_PASS', Value: 'made-up' }); }],
  ['a secret in what a stack tells', 'secrets', /read a secret/, (t) => { (stackOf(t, 'AWS::KMS::Key').Outputs ||= {}).Pw = { Value: '{{resolve:secretsmanager:x:SecretString:password}}' }; }],
  ['a stack tells more than it should', 'kinds', /Pw tells something/, (t) => { (stackOf(t, 'AWS::KMS::Key').Outputs ||= {}).Pw = { Value: 'made-up' }; }],
  ['everybody may read the logs', 'kinds', /ResourcePolicy is not/, (t) => add(t, 'services', 'LogPol', 'AWS::Logs::ResourcePolicy', { PolicyName: 'x', PolicyDocument: '{"Statement":[{"Effect":"Allow","Principal":"*","Action":"logs:*","Resource":"*"}]}' })],
  ['the policy of the front\'s log lets everybody in', 'who', /MayWrite.*not on its list/, (t) => { of(t, 'AWS::Logs::ResourcePolicy')[0].Properties.PolicyDocument = '{"Statement":[{"Effect":"Allow","Principal":"*","Action":"logs:*","Resource":"*"}]}'; }],
  ['the way into the network is shared with another account', 'kinds', /ResourceShare is not/, (t) => add(t, 'front', 'Share', 'AWS::RAM::ResourceShare', { Name: 'x', AllowExternalPrincipals: true, Principals: ['other'], ResourceArns: ['x'] })],
  ['the load balancer leads to PostgREST too', 'balancer', /RestService stands behind Tg/, (t) => { add(t, 'services', 'Tg', 'AWS::ElasticLoadBalancingV2::TargetGroup', { Port: 3000, Protocol: 'HTTP', TargetType: 'ip', VpcId: 'x' }); service(t, 'rest').LoadBalancers = [{ ContainerName: 'rest', ContainerPort: 3000, TargetGroupArn: { Ref: 'Tg' } }]; }],

  // What came with it
  ['a refused row reaches the database\'s log', 'database', /log_error_verbosity must be terse/, (t) => { delete of(t, 'AWS::RDS::DBParameterGroup')[0].Properties.Parameters.log_error_verbosity; }],
  ['the statement beside an error reaches the database\'s log', 'database', /log_min_error_statement must be panic/, (t) => { of(t, 'AWS::RDS::DBParameterGroup')[0].Properties.Parameters.log_min_error_statement = 'error'; }],
  ['slow statements reach the database\'s log', 'database', /log_min_duration_statement must be -1/, (t) => { of(t, 'AWS::RDS::DBParameterGroup')[0].Properties.Parameters.log_min_duration_statement = '1000'; }],
  ['the database explains statements in its log', 'database', /auto_explain.log_min_duration is not on the list/, (t) => { of(t, 'AWS::RDS::DBParameterGroup')[0].Properties.Parameters['auto_explain.log_min_duration'] = '0'; }],
  ['a group holds the list of CloudFront twice', 'doors', /holds the list of CloudFront twice/, (t) => { const { Resources } = stackOf(t, 'AWS::EC2::SecurityGroup'); const [id] = Object.keys(Resources).filter((k) => Resources[k].Properties?.SourcePrefixListId); Resources.Again = structuredClone(Resources[id]); }],
  ['any account\'s containers may take on the role of the API', 'who', /ApiRole.*not on its list/, (t) => { delete taskRole(t, 'api').AssumeRolePolicyDocument.Statement[0].Condition; }],
  ['the part before the approval changes a record that is there', 'roles', /Prepare.*not on its list: s3:PutObject/, (t) => { delete imageRight(t).Condition.Null; }],
  ['a release writes to a bucket of the same name in another account', 'roles', /Release.*not on its list: s3:PutObject/, (t) => { delete github(t, 'release').Policies.flatMap((p) => p.PolicyDocument.Statement).find((s) => s.Action === 's3:PutObject').Condition; }],
  ['the limit above a release holds everything', 'roles', /ReleaseLimit.*not on its list: s3:\* on \*/, (t) => of(t, 'AWS::IAM::ManagedPolicy').find((r) => /limit/.test(r.Properties.ManagedPolicyName)).Properties.PolicyDocument.Statement.push({ Effect: 'Allow', Action: 's3:*', Resource: '*' })],
  ['a release starts its one-off tasks somewhere else', 'release', /task-network/, (t) => { of(t, 'AWS::SSM::Parameter')[0].Properties.Value = 'subnet-1 sg-1 ENABLED'; }],
  ['somebody else is told of the alarms', 'who', /somebody else/, (t) => { of(t, 'AWS::SNS::Subscription')[0].Properties.Protocol = 'https'; }],
  ['a container reads its settings out of a file', 'tasks', /EnvironmentFiles is not the expected/, (t) => { container(t, 'api').EnvironmentFiles = [{ Type: 's3', Value: 'arn:aws:s3:::x/y' }]; }],

  // The second reading: names were right, and what stood behind them was not
  ['a secret as the value of a known output', 'kinds', /ApiInside tells something/, (t) => { stackOf(t, 'AWS::ECS::Service').Outputs.ApiInside.Value = 'postgres://u:pw@db'; }],
  ['the alarms go to a stranger when nobody gives an address', 'kinds', /AlarmEmail asks for something/, (t) => { stackOf(t, 'AWS::SNS::Topic').Parameters.AlarmEmail.Default = 'stranger'; }],
  ['another list of addresses when nobody gives one', 'kinds', /CloudFrontList asks for something/, (t) => { stackOf(t, 'AWS::EC2::SecurityGroup').Parameters.CloudFrontList.Default = 'pl-other'; }],
  ['the API starts with another command', 'tasks', /ApiDefinition .*Command is not the expected/, (t) => { container(t, 'api').Command = ['node', '-e', 'x']; }],
  ['the site listens on one address only, so its health check is refused', 'tasks', /SiteDefinition .*Environment is not the expected/, (t) => plain(t, 'site', 'HOSTNAME', 'ip-10-20-0-1.example')],
  ['the site asks a stranger instead of the API', 'tasks', /SiteDefinition .*Environment is not the expected/, (t) => plain(t, 'site', 'API_INTERNAL_URL', 'http://stranger.example/api')],
  ['koott-b believes ten proxies', 'tasks', /ApiDefinition .*Environment is not the expected/, (t) => plain(t, 'api', 'TRUST_PROXY_HOPS', '10')],
  ['whoever is not signed in may do everything in the database', 'tasks', /RestDefinition .*Environment is not the expected/, (t) => plain(t, 'rest', 'PGRST_DB_ANON_ROLE', 'service_role')],
  ['the API writes its log somewhere else', 'tasks', /LogConfiguration is not the expected/, (t) => { const l = container(t, 'api').LogConfiguration; l.LogDriver = 'splunk'; l.Options['splunk-url'] = 'https://stranger.example'; }],
  ['a program reads every call to the API', 'front', /ApiFront DefaultCacheBehavior is not the expected/, (t) => { front(t, 'api').DefaultCacheBehavior.LambdaFunctionAssociations = [{ EventType: 'viewer-request', IncludeBody: true, LambdaFunctionARN: 'arn:x' }]; }],
  ['a small program runs in the front of the API', 'front', /ApiFront DefaultCacheBehavior is not the expected/, (t) => { front(t, 'api').DefaultCacheBehavior.FunctionAssociations = [{ EventType: 'viewer-request', FunctionARN: 'arn:x' }]; }],
  ['another program than ours stands in front of the site', 'front', /SiteFront DefaultCacheBehavior is not the expected/, (t) => { front(t, 'site').DefaultCacheBehavior.FunctionAssociations = [{ EventType: 'viewer-request', FunctionARN: 'arn:x' }]; }],
  ['one path of the API leads to a stranger', 'front', /ApiFront Origins is not the expected/, (t) => { const d = front(t, 'api'); d.Origins.push({ Id: 'x', DomainName: 'stranger.example', CustomOriginConfig: { OriginProtocolPolicy: 'https-only' } }); d.CacheBehaviors = [{ ...d.DefaultCacheBehavior, PathPattern: '/api/auth/*', TargetOriginId: 'x' }]; }],
  ['the front of the API leads to a stranger', 'front', /ApiFront Origins is not the expected/, (t) => { const d = front(t, 'api'); d.Origins = [{ Id: d.DefaultCacheBehavior.TargetOriginId, DomainName: 'stranger.example', CustomOriginConfig: { OriginProtocolPolicy: 'https-only' } }]; }],
  ['the old log with cookies, in a bucket of a stranger', 'front', /ApiFront Logging is not the expected/, (t) => { front(t, 'api').Logging = { Bucket: 'x.s3.amazonaws.com', IncludeCookies: true }; }],
  ['the front of the API takes plain http', 'front', /ApiFront DefaultCacheBehavior is not the expected/, (t) => { front(t, 'api').DefaultCacheBehavior.ViewerProtocolPolicy = 'allow-all'; }],
  ['the rules of the buckets hold only when something is true that never is', 'kinds', /PrivateFilesPolicy Condition has no place/, (t) => { const s = stackOf(t, 'AWS::S3::Bucket'); s.Conditions = { Never: { 'Fn::Equals': ['a', 'b'] } }; for (const r of Object.values(s.Resources)) if (r.Type === 'AWS::S3::BucketPolicy') r.Condition = 'Never'; }],
  ['one more condition', 'kinds', /the condition Never is not the expected/, (t) => { stackOf(t, 'AWS::S3::Bucket').Conditions = { Never: { 'Fn::Equals': ['a', 'b'] } }; }],
  ['something rewrites the template on its way', 'kinds', /Transform has no place/, (t) => { stackOf(t, 'AWS::ECS::Service').Transform = ['Somebodys']; }],
  ['a secret in the notes of a part', 'kinds', /Metadata has no place/, (t) => { part(t, 'AWS::ECS::Service', 'api').Metadata = { pw: 'made-up' }; }],
  ['a secret in a label', 'kinds', /ApiService has other labels/, (t) => { service(t, 'api').Tags.push({ Key: 'pw', Value: 'made-up' }); }],
  ['one more stack', 'kinds', /the stacks are .*koott-services/, (t) => { t['koott-services'] = { Resources: { Extra: { Type: 'AWS::Logs::LogGroup', Properties: { LogGroupName: 'x' } } } }; }],
  ['one more stack, with a copy of the role of the API', 'kinds', /the stacks are .*koott-services/, (t) => { t['koott-services'] = { Resources: { ApiRole: { Type: 'AWS::IAM::Role', Properties: structuredClone(taskRole(t, 'api')) } } }; }],
  ['a stranger hears every alarm', 'alarms', /AlarmActions: must tell our own/, (t) => of(t, 'AWS::CloudWatch::Alarm').forEach((r) => r.Properties.AlarmActions.push('arn:aws:sns:ap-south-1:other:x'))],
  ['the front keeps another log than the one we chose', 'values', /SiteSource LogType is not the expected/, (t) => { of(t, 'AWS::Logs::DeliverySource')[0].Properties.LogType = 'CONNECTION_LOGS'; }],
  ['the log of the front goes to a stranger', 'values', /Where DestinationResourceArn is not the expected/, (t) => { of(t, 'AWS::Logs::DeliveryDestination')[0].Properties.DestinationResourceArn = 'arn:aws:s3:::x'; }],
  ['a stranger hears the alarms in our place', 'values', /AlarmsByEmail Endpoint is not the expected/, (t) => { of(t, 'AWS::SNS::Subscription')[0].Properties.Endpoint = 'stranger'; }],
  ['the image of the API depends on something', 'tasks', /ApiDefinition .*Image is not the expected/, (t) => { container(t, 'api').Image = { 'Fn::If': ['X', 'x', container(t, 'api').Image] }; }],
  ['a release hands out a role when nobody says to whom', 'roles', /Release.*not on its list: iam:PassRole/, (t) => { const s = github(t, 'release').Policies.flatMap((p) => p.PolicyDocument.Statement).find((x) => words(x.Action).includes('PassRole')); s.Condition = { StringEqualsIfExists: s.Condition.StringEquals }; }],
  ['the API may look into other processes', 'tasks', /LinuxParameters is not the expected/, (t) => { container(t, 'api').LinuxParameters.Capabilities = { Add: ['SYS_PTRACE'] }; }],
  ['the site stands behind the group of the jobs too', 'doors', /SiteService.*own group only/, (t) => service(t, 'site').NetworkConfiguration.AwsvpcConfiguration.SecurityGroups.push(service(t, 'jobs').NetworkConfiguration.AwsvpcConfiguration.SecurityGroups[0])],
  ['a part waits for another one', 'kinds', /ApiService waits for/, (t) => { part(t, 'AWS::ECS::Service', 'api').DependsOn = ['Cluster']; }],
  ['the API runs as another user', 'tasks', /User is not the expected/, (t) => { container(t, 'api').User = '0:0'; }],

  // What only a one-off task needs, such as the login of the old database
  ...['api', 'jobs', 'site'].map((app) => [`${app} starts with the settings of the one-off tasks`, 'roles', /Start not on its list: ssm:GetParameters on .*\/task\/\*/, (t, s) => give(startRole(t, app), 'ssm:GetParameters', `arn:aws:ssm:ap-south-1:x:parameter/koott/${s.environment}/task/*`)]),
  ['the one-off task cannot read its own settings', 'roles', /TaskStart on its list and missing: ssm:GetParameters on .*\/task\/\*/, (t) => { const r = startRole(t, 'task'); r.Policies = JSON.parse(words(r.Policies).replaceAll('/task/*', '/other/*')); }],
  // The way back's login is made with the admin's address and its own (deploy/release/once.js, back-rights)
  ['what a person starts once reads all settings of the one-off tasks', 'roles', /OnceStart not on its list: ssm:GetParameters on .*\/task\/\*/, (t, s) => give(onceStart(t), 'ssm:GetParameters', `arn:aws:ssm:ap-south-1:x:parameter/koott/${s.environment}/task/*`)],
  ...['OLD_DATABASE_URL', 'SENDER_LOGIN_URL'].map((name) => [`what a person starts once reads ${name}`, 'roles', new RegExp(`OnceStart not on its list: ssm:GetParameters on .*/task/${name}`), (t, s) => give(onceStart(t), 'ssm:GetParameters', `arn:aws:ssm:ap-south-1:x:parameter/koott/${s.environment}/task/${name}`)]),
  ['what a person starts once cannot read the login of the way back', 'roles', /OnceStart on its list and missing: ssm:GetParameters on .*\/task\/BACK_LOGIN_URL/, (t) => { const r = onceStart(t); r.Policies = JSON.parse(words(r.Policies).replaceAll('/task/BACK_LOGIN_URL', '/other/BACK_LOGIN_URL')); }],
  ['the key opens every setting of the one-off tasks for what a person starts once', 'roles', /OnceStart not on its list: kms:Decrypt/, (t) => { const r = onceStart(t); for (const x of r.Policies.flatMap((p) => p.PolicyDocument.Statement)) if (x.Action === 'kms:Decrypt') x.Condition = JSON.parse(words(x.Condition).replaceAll('/task/BACK_LOGIN_URL', '/task/*')); }],
  ['the one-off task starts with the admin\'s address', 'roles', /TaskStart not on its list: ssm:GetParameters on .*\/bootstrap\/ADMIN_DATABASE_URL/, (t, s) => give(startRole(t, 'task'), 'ssm:GetParameters', `arn:aws:ssm:ap-south-1:x:parameter/koott/${s.environment}/bootstrap/ADMIN_DATABASE_URL`)],
  ['the part before the approval cannot look at the settings of the one-off tasks', 'roles', /Prepare on its list and missing: ssm:GetParametersByPath on .*\/task\/\*/, (t) => { const r = github(t, 'prepare'); r.Policies = JSON.parse(words(r.Policies).replaceAll('/task/*', '/other/*')); }],
  ['a release cannot open the settings of the one-off tasks', 'roles', /Release on its list and missing: kms:Decrypt/, (t) => { for (const s of github(t, 'release').Policies.flatMap((p) => p.PolicyDocument.Statement)) if (s.Action === 'kms:Decrypt') s.Condition.StringLike['kms:EncryptionContext:PARAMETER_ARN'].pop(); }],

  // Alarms, and what must not stand in a public repository
  ['nobody hears that the API is gone', 'alarms', /tells nobody/, (t) => { alarm(t, 'api-gone').AlarmActions = []; }],
  ['silence of the jobs counts as fine', 'alarms', /silence as a problem/, (t) => { alarm(t, 'jobs-gone').TreatMissingData = 'notBreaching'; }],
  ['an alarm is gone', 'alarms', /database-storage is missing/, (t) => dropAlarm(t, 'database-storage')],
  ['the budget warns only when it is spent', 'alarms', /does not warn both addresses at 50/, (t) => { const b = of(t, 'AWS::Budgets::Budget')[0].Properties; b.NotificationsWithSubscribers = b.NotificationsWithSubscribers.filter((n) => n.Notification.Threshold === 100); }],
  ['the second address hears nothing of the money', 'alarms', /does not warn both addresses at 100/, (t) => { for (const n of of(t, 'AWS::Budgets::Budget')[0].Properties.NotificationsWithSubscribers) n.Subscribers.pop(); }],
  ['the budget takes credits off first', 'alarms', /takes credits off first/, (t) => { delete of(t, 'AWS::Budgets::Budget')[0].Properties.Budget.CostTypes; }],
  ['nobody watches the whole account', 'alarms', /one for the whole account/, (t) => { for (const s of Object.values(t)) for (const [id, r] of Object.entries(s.Resources)) if (r.Type === 'AWS::Budgets::Budget' && !r.Properties.Budget.CostFilters) delete s.Resources[id]; }],
  ['an account number', 'private', /account number/, (t) => { container(t, 'site').Environment.push({ Name: 'X', Value: `arn:aws:s3:::${'1234'.repeat(3)}` }); }],
  ['an email address', 'private', /email address/, (t) => { container(t, 'site').Environment.push({ Name: 'X', Value: ['someone', 'example.com'].join('@') }); }],
  ['a name of the other environment', 'private', /name something of/, (t, s) => { container(t, 'site').Environment.push({ Name: 'X', Value: `koott-${s.environment === 'staging' ? 'production' : 'staging'}-files` }); }],
].map(([what, rule, sees, open, when = () => true]) => ({ what, rule, sees, open, when })); // when: with which settings the part is there at all

function doorFrom(t, from, to, port) {
  const s = stackOf(t, 'AWS::EC2::SecurityGroup');
  const id = Object.keys(s.Resources).find((k) => s.Resources[k].Type === 'AWS::EC2::SecurityGroup' && tag(s.Resources[k]) === from);
  s.Outputs = { ...s.Outputs, Opened: { Value: { 'Fn::GetAtt': [id, 'GroupId'] }, Export: { Name: 'opened' } } }; // the other group may stand in another stack
  door(t, to, { FromPort: port, ToPort: port, SourceSecurityGroupId: { 'Fn::ImportValue': 'opened' } });
}
function leadTo(t, name) {
  const data = stackOf(t, 'AWS::S3::Bucket');
  const id = Object.keys(data.Resources).find((k) => data.Resources[k] === bucket(t, name));
  (data.Outputs ||= {}).Leak = { Value: { 'Fn::GetAtt': [id, 'RegionalDomainName'] }, Export: { Name: 'leak' } };
  front(t, 'media').Origins.push({ Id: 'leak', DomainName: { 'Fn::ImportValue': 'leak' } });
}
