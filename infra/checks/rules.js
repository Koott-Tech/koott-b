/**
 * What the finished templates must hold (story 9.1). Each rule returns what is wrong, in words. The
 * tests open every door on purpose and see its rule notice (__tests__/infraRules.test.js).
 *
 * Two kinds. onlyThese.js holds the templates against lists of what is allowed, so that a door nobody
 * has thought of is one too. Below stands what must be there, and in which form.
 *
 * A rule reads what CloudFormation will be given, never the code that wrote it. What a template leaves
 * out counts as wrong wherever AWS's own default is the open one.
 */
const { readAll } = require('./read');
const { BUDGET, TOLD, DOORS, ERRORS, KEPT, NEVER_LIMITED, tasksOf, watchOf } = require('../lib/parts');
const { DATABASE, SECRET } = require('./lists');
const { KEEP_GB } = require('../settings');
const { onlyThese } = require('./onlyThese');

/** Amazon's ready-made rule "keep nothing". */
const KEEP_NOTHING = '4135ea2d-6df8-44a3-9df3-4b5a84be39ad';

const list = (x) => (x === undefined || x === null ? [] : [].concat(x));
const text = (x) => (typeof x === 'string' ? x : JSON.stringify(x));
/** A name that CDK may write as text or join out of parts: everything that is fixed in it. */
const flat = (x) => (typeof x === 'string' ? x : x && x['Fn::Join'] ? x['Fn::Join'][1].map(flat).join(x['Fn::Join'][0]) : x && x['Fn::Sub'] ? String([].concat(x['Fn::Sub'])[0]) : x && typeof x === 'object' ? '${…}' : String(x));
const statements = (doc) => list(doc?.Statement);
const tagged = (r) => list(r?.props.Tags).find((t) => t.Key === 'koott:part')?.Value;

function look(templates, settings, names) {
  const world = readAll(templates);
  const { of, say, target, targets } = world;
  const out = [];
  const wrong = (rule, at, why) => out.push({ rule, at: typeof at === 'string' ? at : at?.at, why });
  const must = (rule, r, ok, why) => { if (!ok) wrong(rule, r, why); };
  const one = (type) => { const all = of(type); if (all.length !== 1) wrong('parts', type, `there must be one, there are ${all.length}`); return all[0]; };
  onlyThese({ world, templates, settings, names, wrong });

  // ── Doors ────────────────────────────────────────────────────────────────────
  const front = settings.namesOn ? 'encrypted' : 'plain';
  const wanted = new Set(DOORS.flatMap(([from, to, port]) => list(port[front] ?? port).map((p) => `${from} → ${to} ${p}`)));
  const seen = new Set();
  const lists = new Map(); // how often a group holds Amazon's list of CloudFront
  const groups = of('AWS::EC2::SecurityGroup');
  groups.filter((g) => !tagged(g)).forEach((g) => wrong('doors', g, 'has no koott:part, so nobody can say whose door it is'));
  const into = [
    ...groups.flatMap((g) => list(g.props.SecurityGroupIngress).map((p) => ({ p, from: g, to: g }))),
    ...of('AWS::EC2::SecurityGroupIngress').map((r) => ({ p: r.props, from: r, to: target(r.props.GroupId, r) })),
  ];
  for (const { p, from, to } of into) {
    const name = tagged(to) || 'an unknown group';
    if (p.CidrIp || p.CidrIpv6) { wrong('doors', from, `lets an address range into ${name}: ${text(p.CidrIp || p.CidrIpv6)}`); continue; }
    if (p.IpProtocol !== 'tcp' || p.FromPort === undefined || p.FromPort !== p.ToPort) { wrong('doors', from, `opens more than one port of ${name}`); continue; }
    const who = p.SourcePrefixListId ? (p.SourcePrefixListId.Ref === 'CloudFrontList' ? 'cloudfront' : 'an unknown list of addresses') : tagged(target(p.SourceSecurityGroupId, from)) || 'an unknown group';
    if (p.SourcePrefixListId) lists.set(to, (lists.get(to) || 0) + 1);
    const door = `${who} → ${name} ${p.FromPort}`;
    if (!wanted.has(door)) wrong('doors', from, `a door that is not on the list: ${door}`);
    seen.add(door);
  }
  [...lists].filter(([, n]) => n > 1).forEach(([g]) => wrong('doors', g, 'holds the list of CloudFront twice: 110 rules, and AWS allows 60'));
  [...wanted].filter((d) => !seen.has(d)).forEach((d) => wrong('doors', 'the network', `a door of the list is missing: ${d}`));

  // ── Database ─────────────────────────────────────────────────────────────────
  const db = one('AWS::RDS::DBInstance');
  if (db) {
    const p = db.props;
    const d = (ok, why) => must('database', db, ok, why);
    d(p.PubliclyAccessible === false, 'must say that it has no public address');
    d(p.StorageEncrypted === true, 'must be encrypted');
    d(p.DeletionProtection === true, 'can be deleted by accident');
    d(['Snapshot', 'Retain'].includes(db.whole.DeletionPolicy) && ['Snapshot', 'Retain'].includes(db.whole.UpdateReplacePolicy), 'must leave a last copy when it is removed or replaced');
    d(Boolean(p.MultiAZ) === settings.standby, `the standby must be ${settings.standby ? 'on' : 'off'}`);
    d(p.BackupRetentionPeriod === settings.backupDays, `backups must be kept ${settings.backupDays} days`);
    d(p.DeleteAutomatedBackups === false, 'its backups must stay when it is removed');
    d(p.AllowMajorVersionUpgrade === false, 'must say that it takes no major version by itself');
    d(p.Engine === 'postgres' && /^17(\.|$)/.test(p.EngineVersion), 'must be PostgreSQL 17');
    d(Number(p.MaxAllocatedStorage) === settings.databaseUpToGb, `must stop growing at ${settings.databaseUpToGb} GB`);
    d(p.ManageMasterUserPassword === true, 'AWS must make its password and keep it');
    const own = list(p.VPCSecurityGroups).map((g) => tagged(target(g, db)));
    d(own.length === 1 && own[0] === 'database', 'must stand behind its own group only');
    const group = target(p.DBParameterGroupName, db);
    const set = group?.props.Parameters || {};
    const want = DATABASE(settings);
    for (const k of new Set([...Object.keys(want), ...Object.keys(set)])) must('database', group || db, String(set[k]) === want[k], want[k] === undefined ? `${k} is not on the list of its settings` : `${k} must be ${want[k]}`);
  }

  // ── Load balancer ────────────────────────────────────────────────────────────
  const balancer = one('AWS::ElasticLoadBalancingV2::LoadBalancer');
  if (balancer) {
    const at = Object.fromEntries(list(balancer.props.LoadBalancerAttributes).map((a) => [a.Key, String(a.Value)]));
    const b = (ok, why) => must('balancer', balancer, ok, why);
    b(balancer.props.Scheme === 'internal', 'must say that it is internal');
    b(Number(at['idle_timeout.timeout_seconds']) >= 120, 'must wait 120 s: a large file waits up to 60 s for its turn');
    b(at['access_logs.s3.enabled'] !== 'true', 'its log would keep Google\'s one-time code, which stands in the address');
    b(at['routing.http.drop_invalid_header_fields.enabled'] === 'true', 'must drop headers that are not valid');
    b((at['routing.http.xff_header_processing.mode'] || 'append') === 'append', 'must add the address it sees, so that the apps can count the hops');
    const own = list(balancer.props.SecurityGroups).map((g) => tagged(target(g, balancer)));
    b(own.length > 0 && own.length <= 5 && own.every((g) => g === 'balancer'), 'must stand behind its own groups only, and AWS allows five');
    of('AWS::ElasticLoadBalancingV2::Listener').forEach((l) => must('balancer', l, !settings.namesOn || l.props.Protocol === 'HTTPS', 'must take encrypted connections only'));
  }

  // ── Files ────────────────────────────────────────────────────────────────────
  const buckets = of('AWS::S3::Bucket');
  const bucketOf = (name) => buckets.find((b) => flat(b.props.BucketName) === name || flat(b.props.BucketName).startsWith(`${name}-`));
  const [, pub] = ['private', 'public'].map((k) => bucketOf(names.buckets[k]) || (wrong('files', names.buckets[k], 'is missing'), undefined));
  if (!bucketOf(names.buckets.records)) wrong('files', names.buckets.records, 'is missing');
  if (buckets.length !== 3) wrong('files', 'the buckets', `there are ${buckets.length}, and three have a purpose`);
  for (const b of buckets) {
    const f = (ok, why) => must('files', b, ok, why);
    const p = b.props;
    const block = p.PublicAccessBlockConfiguration || {};
    f(['BlockPublicAcls', 'BlockPublicPolicy', 'IgnorePublicAcls', 'RestrictPublicBuckets'].every((k) => block[k] === true), 'must block all public access');
    f(p.BucketEncryption, 'must name its encryption');
    f(p.VersioningConfiguration?.Status === 'Enabled', 'must keep earlier versions');
    const rules = list(p.LifecycleConfiguration?.Rules).filter((r) => r.Status === 'Enabled');
    f(rules.some((r) => !r.Prefix && !r.TagFilters && r.NoncurrentVersionExpiration?.NoncurrentDays === settings.versionDays), `must keep a replaced or deleted file ${settings.versionDays} days`);
    f(!rules.some((r) => r.ExpirationInDays || r.ExpirationDate), 'must never delete a file by itself');
    f(b.whole.DeletionPolicy === 'Retain' && b.whole.UpdateReplacePolicy === 'Retain', 'must stay when the set-up goes');
    const policy = of('AWS::S3::BucketPolicy').filter((x) => target(x.props.Bucket, x) === b);
    const said = policy.flatMap((x) => statements(x.props.PolicyDocument).map((s) => ({ s, x })));
    const whole = ({ s, x }) => { const r = list(s.Resource); return r.some((v) => flat(v).endsWith('/*')) && r.some((v) => !flat(v).endsWith('/*')) && targets(s.Resource, x).every((t) => t === b); };
    f(said.some((e) => e.s.Effect === 'Deny' && e.s.Condition?.Bool?.['aws:SecureTransport'] === 'false' && list(e.s.Action).includes('s3:*') && whole(e) && (e.s.Principal === '*' || e.s.Principal?.AWS === '*')), 'must refuse connections without encryption');
  }

  // ── Front ────────────────────────────────────────────────────────────────────
  const logs = new Set(of('AWS::Logs::Delivery').flatMap((x) => list(x.props.RecordFields)));
  ['cs-uri-query', 'cs(Referer)', 'cs(Cookie)'].filter((f) => logs.has(f)).forEach((f) => wrong('front', 'the log of the front', `keeps ${f}, where Google's one-time code can stand`));
  of('AWS::Logs::Delivery').filter((x) => !list(x.props.RecordFields).length).forEach((x) => wrong('front', x, 'must name what it keeps: left out, it keeps the whole address'));
  const fronts = of('AWS::CloudFront::Distribution').map(tagged);
  if (new Set(fronts).size !== fronts.length || fronts.some((f) => !['site', 'api', 'media', 'lead'].includes(f))) wrong('front', 'the fronts', `are ${fronts.join(', ')}`);
  for (const dist of of('AWS::CloudFront::Distribution')) {
    const c = dist.props.DistributionConfig;
    const leads = tagged(dist) === 'lead'; // answers every request with one redirect itself
    must('front', dist, !c.Logging?.Bucket, 'the old kind of log keeps the whole address');
    for (const o of list(c.Origins)) {
      const to = targets(o.DomainName, dist);
      const store = to.find((t) => t.type === 'AWS::S3::Bucket');
      if (store) must('front', dist, store === pub, `leads to ${flat(store.props.BucketName)}, which is not public media`);
      else if (!leads) must('front', dist, o.VpcOriginConfig, 'reaches the apps from outside the network');
    }
    for (const b of [c.DefaultCacheBehavior, ...list(c.CacheBehaviors)]) {
      if (!leads) must('front', dist, ['redirect-to-https', 'https-only'].includes(b.ViewerProtocolPolicy), `answers without encryption at ${b.PathPattern || 'every other address'}`);
    }
    if (!leads) {
      const part = tagged(dist);
      const errors = Object.fromEntries(list(c.CustomErrorResponses).map((e) => [e.ErrorCode, e.ErrorCachingMinTTL]));
      // Left out, CloudFront keeps each of them 10 seconds: a picture stays missing after the store is back.
      ERRORS.filter((e) => errors[e] !== 0).forEach((e) => wrong('front', dist, `must not keep a ${e}`));
      if (part !== 'media') {
        must('front', dist, c.DefaultCacheBehavior.CachePolicyId === KEEP_NOTHING, 'keeps pages or answers, which differ between the two web addresses');
        for (const b of list(c.CacheBehaviors).filter((x) => x.CachePolicyId !== KEEP_NOTHING)) {
          if (!KEPT[part]?.includes(b.PathPattern)) { wrong('front', dist, `keeps ${b.PathPattern}`); continue; }
          const key = target(b.CachePolicyId, dist)?.props.CachePolicyConfig?.ParametersInCacheKeyAndForwardedToOrigin;
          must('front', dist, list(key?.HeadersConfig?.Headers).includes('Host'), `keeps ${b.PathPattern} without the web address: one gets what the other asked for`);
          if (!b.PathPattern.includes('image')) continue;
          must('front', dist, key?.QueryStringsConfig?.QueryStringBehavior === 'all' && ['Accept', 'Host'].every((h) => list(key?.HeadersConfig?.Headers).includes(h)), 'keeps a picture without what changes it: its size, the forms the browser takes, the web address');
        }
      }
      if (part === 'api') for (const o of list(c.Origins)) must('front', dist, o.VpcOriginConfig?.OriginReadTimeout >= 120, 'must wait 120 s: a large file waits up to 60 s for its turn');
      must('front', dist, Boolean(c.WebACLId) === (settings.floodLimit > 0) || part === 'media', settings.floodLimit ? 'has no limit against floods' : 'has a flood limit that the settings say is off');
    }
    if (settings.namesOn) must('front', dist, /^TLSv1\.[23]/.test(c.ViewerCertificate?.MinimumProtocolVersion || ''), 'takes old encryption');
  }

  const limits = of('AWS::WAFv2::WebACL');
  if (limits.length !== (settings.floodLimit ? 1 : 0)) wrong('limit', 'the flood limit', `there are ${limits.length}`);
  for (const acl of limits) {
    const p = acl.props;
    const l = (ok, why) => must('limit', acl, ok, why);
    const counts = list(p.Rules).map((x) => x.Statement?.RateBasedStatement);
    l(p.Scope === 'CLOUDFRONT' && p.DefaultAction?.Allow, 'must let everybody through who is under the limit');
    l(counts.length === 1 && counts[0]?.Limit === settings.floodLimit && counts[0]?.AggregateKeyType === 'IP', 'must count each address by itself, up to the limit of the settings');
    const spared = text(counts[0]?.ScopeDownStatement?.NotStatement || '');
    NEVER_LIMITED.forEach((path) => l(spared.includes(`"SearchString":"${path}"`), `refuses ${path} in a flood`));
    l([p, ...list(p.Rules)].every((x) => x.VisibilityConfig?.SampledRequestsEnabled === false), 'keeps samples: whole addresses, with Google\'s one-time code');
  }

  // ── What runs ────────────────────────────────────────────────────────────────
  const services = new Map(of('AWS::ECS::Service').map((s) => [tagged(s), s]));
  if (services.size !== of('AWS::ECS::Service').length) wrong('one of each', 'the services', 'one of them is there twice');
  const known = tasksOf(settings);
  for (const [app, t] of Object.entries(known)) {
    const s = services.get(app);
    if (!t.service) { must('one of each', s, !s, 'is a one-off task and must not run all the time'); continue; }
    if (!s) { wrong('one of each', app, 'has no service'); continue; }
    const p = s.props;
    const d = p.DeploymentConfiguration || {};
    const r = (ok, why) => must('one of each', s, ok, why);
    r(d.MinimumHealthyPercent === 0 && d.MaximumPercent === 100, 'must stop the old one first: 0 and 100 percent');
    r(p.AvailabilityZoneRebalancing === 'DISABLED', 'must say that zone rebalancing is off: AWS\'s own default is on');
    r(d.DeploymentCircuitBreaker?.Enable === true, 'must stop after a few failed starts');
    // The release takes all three back together. The database API is not part of a release: it goes back alone.
    r(d.DeploymentCircuitBreaker?.Rollback === (app === 'rest'), app === 'rest' ? 'must go back by itself' : 'must not go back alone: the release takes all three back together');
    const count = p.DesiredCount;
    // Before the new database has its logins the database API cannot start; then a person says so (README.md).
    if (app === 'sender') {
      r(text(count) === '{"Fn::If":["SenderImageIsGiven",1,0]}', 'one sender is wanted, as soon as a person has said which image, and never two');
      // Its own version, not the one a release wrote down: a release must not change what sends.
      r(target(p.TaskDefinition, s)?.id === 'SenderDefinition', 'must run its own version, which no release changes');
    }
    const ok = app === 'sender' || (app === 'rest' ? text(count) === '{"Fn::If":["DatabaseIsReady",1,0]}' : text(count || '').includes('AWS::NoValue') && list(count?.['Fn::If'])[1] === 0);
    r(ok, app === 'rest' ? 'one is wanted, as soon as the database is ready' : 'must leave the number as the release set it, and be 0 before the first release');
    if (!['rest', 'sender'].includes(app)) r(text(p.TaskDefinition).includes('Fn::If'), 'must keep the version that the last release set');
    r(!p.EnableExecuteCommand, 'lets a person into the running container');
    const net = p.NetworkConfiguration?.AwsvpcConfiguration || {};
    must('doors', s, net.AssignPublicIp === (settings.wayOut === 'public address' ? 'ENABLED' : 'DISABLED'), 'its way out is not the one of the settings');
    const own = list(net.SecurityGroups).map((g) => tagged(target(g, s)));
    must('doors', s, own.length === 1 && own[0] === (app === 'sender' ? 'task' : app), 'must stand behind its own group only');
  }
  [...services.keys()].filter((k) => !known[k]).forEach((k) => wrong('one of each', services.get(k), 'is not a known part'));

  const store = `/koott/${settings.environment}/`;
  const settingsApp = { site: 'site', api: 'api', jobs: 'api', task: 'api', rest: 'rest' };
  const definitions = new Map(of('AWS::ECS::TaskDefinition').map((x) => [tagged(x), x]));
  if (definitions.size !== of('AWS::ECS::TaskDefinition').length || [...definitions.keys()].some((k) => !known[k])) wrong('tasks', 'the definitions', 'one of them is there twice, or is not a known part');
  for (const app of Object.keys(known)) {
    const t = definitions.get(app);
    if (!t) { wrong('tasks', app, 'has no task definition'); continue; }
    const p = t.props;
    const w = (ok, why) => must('tasks', t, ok, why);
    const want = app === 'sender' ? { cpu: 256, memory: 512 } : settings[app];
    w(Number(p.Cpu) === want.cpu && Number(p.Memory) === want.memory, `must be ${want.cpu} and ${want.memory} MB`);
    w(p.RuntimePlatform?.CpuArchitecture === 'ARM64', 'must run on ARM, as the images are built');
    w(list(p.ContainerDefinitions).length === 1, 'must be one container');
    const c = list(p.ContainerDefinitions)[0] || {};
    w(c.Name === (names.containers[app] || app), 'its container has another name than the release uses');
    w(c.LinuxParameters?.InitProcessEnabled === true, 'must have a first process that passes a stop signal on');
    w(!c.Privileged && !(c.User && /^(0|root)(:|$)/.test(c.User)), 'must not run as root');
    w(!known[app].health || text(c.HealthCheck?.Command) === text(known[app].health), 'its health check is not the one of the image');
    w(!known[app].stop || c.StopTimeout === known[app].stop, `must get ${known[app].stop} s to finish`);
    const group = targets(c.LogConfiguration, t).find((x) => x.type === 'AWS::Logs::LogGroup');
    w(group && group.props.RetentionInDays === settings.logDays, `its log must be kept ${settings.logDays} days`);
    for (const x of list(c.Secrets)) {
      w(SECRET[app].includes(x.Name), `${x.Name} is not a secret of ${app}`);
      w(say(x.ValueFrom, t) === `arn:<partition>:ssm:ap-south-1:<account>:parameter${store}${app === 'sender' ? (x.Name === 'DATABASE_URL' ? 'api' : 'task') : settingsApp[app]}/${x.Name}`, `${x.Name} is read from another app or environment`);
    }
    if (app === 'sender') w(list(c.Secrets).map((x) => x.Name).sort().join() === SECRET.sender.join(), 'must have its three addresses, or it does not start');
    // Room for resized pictures, gone with the container. Nothing that is kept, and nothing of another part.
    w(text(p.Volumes) === (app === 'site' ? '[{"Name":"pictures"}]' : undefined), 'has a folder that is not on the list');
    const own = `${app[0].toUpperCase()}${app.slice(1)}`;
    w(say(p.ExecutionRoleArn, t) === `<services/${own}Start>` && say(p.TaskRoleArn, t) === `<services/${own}Role>`, 'has the role of another part');
  }

  // ── Image stores ─────────────────────────────────────────────────────────────
  for (const name of Object.values(names.images)) {
    const store = of('AWS::ECR::Repository').find((x) => flat(x.props.RepositoryName) === name);
    if (!store) { wrong('images', name, 'has no store'); continue; }
    must('images', store, store.props.ImageTagMutability === 'IMMUTABLE', 'lets a stored image be replaced by another one of the same name');
    must('images', store, store.whole.DeletionPolicy === 'Retain', 'must stay when the set-up goes');
  }

  // ── The key of the secrets ───────────────────────────────────────────────────
  // Amazon's own key opens every stored secret to whoever may read the setting. The role that works
  // before the approval would then read them all. So: a key of our own.
  const key = one('AWS::KMS::Key');
  if (key) {
    must('secrets', key, key.props.EnableKeyRotation === true, 'must change by itself each year');
    must('secrets', key, key.whole.DeletionPolicy === 'Retain', 'must stay when the set-up goes: without it no secret can be read');
  }

  // ── Alarms and budget ────────────────────────────────────────────────────────
  const alarms = new Map(of('AWS::CloudWatch::Alarm').map((a) => [flat(a.props.AlarmName).replace(`${names.prefix}-`, ''), a]));
  const watched = watchOf(settings);
  if (settings.returnFeed && alarms.has('way-back-stands')) {
    const p = alarms.get('way-back-stands').props;
    must('alarms', alarms.get('way-back-stands'), p.MetricName === 'OldestReplicationSlotLag' && p.Threshold * 2 === settings.stoppedCopyGb * 1024 ** 3 && p.ComparisonOperator === 'GreaterThanOrEqualToThreshold', 'must ring when half of stoppedCopyGb is kept for the way back');
  }
  if (settings.returnFeed) {
    must('alarms', 'way-back-silent', of('AWS::Logs::MetricFilter').some((f) => f.props.LogGroupName === `/koott/${settings.environment}/task` && String(f.props.FilterPattern).includes('way-back.alive') && JSON.stringify(f.props.MetricTransformations).includes('WayBackAlive')), 'nobody counts the sender\'s signs of life');
    if (alarms.has('database-storage')) must('alarms', alarms.get('database-storage'), alarms.get('database-storage').props.Threshold === KEEP_GB.beside * 1024 ** 3, `must ring below ${KEEP_GB.beside} GB while a way back is kept`);
  }
  [...alarms.keys()].filter((n) => !watched[n]).forEach((n) => wrong('alarms', n, 'is there although nothing makes its figures'));
  for (const [name, silence] of Object.entries(watched)) {
    const a = alarms.get(name);
    if (!a) { wrong('alarms', name, 'is missing'); continue; }
    must('alarms', a, list(a.props.AlarmActions).some((t) => target(t, a)?.type === 'AWS::SNS::Topic') && a.props.ActionsEnabled !== false, 'tells nobody');
    must('alarms', a, a.props.TreatMissingData === (silence === 'bad' ? 'breaching' : 'notBreaching'), silence === 'bad' ? 'must count silence as a problem' : 'must not ring because nothing happens');
  }
  // One for this environment, which counts by its label, and one for the whole account.
  const budgets = of('AWS::Budgets::Budget');
  const label = (b) => list(b.props.Budget?.CostFilters?.TagKeyValue).join();
  for (const [what, counts] of [['this environment', `user:koott:environment$${settings.environment}`], ['the whole account', '']]) if (budgets.filter((b) => label(b) === counts).length !== 1) wrong('alarms', 'the budgets', `there must be one for ${what}`);
  for (const budget of budgets) {
    must('alarms', budget, budget.props.Budget?.CostTypes?.IncludeCredit === false, 'takes credits off first, so it is silent as long as they pay');
    const has = new Set(list(budget.props.NotificationsWithSubscribers).filter((n) => TOLD.every((who) => list(n.Subscribers).some((x) => x.SubscriptionType === 'EMAIL' && x.Address?.Ref === who))).map((n) => `${n.Notification.NotificationType} ${n.Notification.Threshold}`));
    BUDGET.filter(([type, at]) => !has.has(`${type} ${at}`)).forEach(([type, at]) => wrong('alarms', budget, `does not warn both addresses at ${at} % ${type === 'ACTUAL' ? 'spent' : 'expected'}`));
  }

  // ── Nothing private in the templates ─────────────────────────────────────────
  const words = JSON.stringify(templates);
  [[/(?<![\w-])\d{12}(?![\w-])/, 'an account number'], [/AKIA[0-9A-Z]{16}/, 'an access key'], [/[\w.+-]+@[\w-]+\.[a-z]{2,}/i, 'an email address'], [/-----BEGIN/, 'a private key'], [/pl-[0-9a-f]{8,}(?=")/, null]].forEach(([re, what]) => { const m = what && re.exec(words); if (m) wrong('private', 'the templates', `hold ${what}`); });
  const other = settings.environment === 'staging' ? 'production' : 'staging';
  if (new RegExp(`koott[-/]${other}`).test(words) && !(other === 'staging' && onlyRecords(words))) wrong('private', 'the templates', `name something of ${other}`);
  return out;
}

/** Production's plan reads staging's records: the one name of the other environment that is meant. */
const onlyRecords = (words) => !/koott[-/]staging(?!-releases)/.test(words);

module.exports = { look, flat };
