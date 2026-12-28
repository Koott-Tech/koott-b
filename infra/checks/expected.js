/**
 * What must stand inside the parts (story 9.1). lists.js says which parts and which names there may be;
 * this says with which values. Written by hand and on purpose not taken from ../lib: a list made from the
 * code that builds the templates would only compare the code with itself. So a number, a command or an
 * address that changes in ../lib is changed here too, by somebody who looked at it.
 *
 * <stack/Part> stands for that part, <given Name> for what a person gives, <account> for our own account.
 */
const e = (s) => s.environment;
const prefix = (s) => `koott-${e(s)}`;

/** The stacks, by their whole names. */
const STACKS = (s) => ['koott-account', ...['budget', 'network', 'data', 'services', ...(s.floodLimit ? ['limit'] : []), 'front', 'front-log', 'watch', 'access'].map((x) => `${prefix(s)}-${x}`)];

/** What a template may consist of, and a part in it. No Transform, Mappings or Metadata; no Condition on a part: one that is never true would take the part away. */
const TEMPLATE = ['Description', 'Resources', 'Parameters', 'Outputs', 'Conditions', 'Rules'];
const PART = ['Type', 'Properties', 'DeletionPolicy', 'UpdateReplacePolicy', 'DependsOn'];
/** Which parts wait for others. */
const WAITS = (s) => ({
  'front-log/SiteDelivery': ['MayWrite', 'SiteSource'], 'front-log/ApiDelivery': ['ApiSource', 'MayWrite'],
  ...(s.wayOut === 'public address' && { 'network/Tasks1Out': ['InternetAttached'], 'network/Tasks2Out': ['InternetAttached'] }), 'network/Exit1Out': ['InternetAttached'], 'network/ExitAddress': ['InternetAttached'],
  'network/Data1Six': ['Six'], 'network/Data2Six': ['Six'], 'services/SiteService': ['SiteDoor'], 'services/ApiService': ['ApiDoor'],
});
const CONDITIONS = (s) => ({
  services: {
    DatabaseIsReady: { 'Fn::Equals': [{ Ref: 'DatabaseReady' }, 'yes'] }, SiteNotReleasedYet: { 'Fn::Equals': [{ Ref: 'SiteRunning' }, 'none'] },
    ApiNotReleasedYet: { 'Fn::Equals': [{ Ref: 'ApiRunning' }, 'none'] }, JobsNotReleasedYet: { 'Fn::Equals': [{ Ref: 'JobsRunning' }, 'none'] },
    ...(s.returnFeed && { SenderImageIsGiven: { 'Fn::Not': [{ 'Fn::Equals': [{ Ref: 'SenderImage' }, 'none'] }] } }),
  },
});

/** What a stack asks for: [type, form, the value when nobody gives one]. Only four of a person's have such a value. */
const stored = 'AWS::SSM::Parameter::Value<String>';
const PARAMETERS = (s) => ({
  CloudFrontList: ['String', '^pl-[0-9a-f]+$'], RepositoryId: ['String', '^[0-9]+$'], AlarmEmail: ['String', '^[^@ ]+@[^@ ]+$'], SecondAlarmEmail: ['String', '^[^@ ]+@[^@ ]+$'], BudgetDollars: ['String', '^[0-9]+$'], AccountDollars: ['String', '^[0-9]+$'],
  FrontCertificate: ['String', '^arn:aws:acm:us-east-1:.*$'], BalancerCertificate: ['String', '^arn:aws:acm:ap-south-1:.*$'], FrontLimit: ['String', '^arn:aws:wafv2:us-east-1:.*$'],
  SiteFrontId: ['String', '^[A-Z0-9]+$'], ApiFrontId: ['String', '^[A-Z0-9]+$'],
  WhatsAppNumber: ['String', '^(none|[0-9a-zA-Z]{8,64})$', 'none'], DatabaseReady: ['String', '^(yes|no)$', 'no'], SitePasswordHash: ['String', '^(none|[0-9a-f]{64})$', 'none'],
  ...(s.returnFeed && { SenderImage: ['String', '^(none|sha256:[0-9a-f]{64})$', 'none'] }),
  SiteRunning: [stored, undefined, `/koott/${e(s)}/running/site`], ApiRunning: [stored, undefined, `/koott/${e(s)}/running/api`], JobsRunning: [stored, undefined, `/koott/${e(s)}/running/jobs`],
  BootstrapVersion: [stored, undefined, '/cdk-bootstrap/hnb659fds/version'], // CDK's own
});

/** What a stack tells a person, as it stands in the template. */
const of = (part, what) => ({ 'Fn::GetAtt': [part, what] });
const OUTPUTS = (s) => ({
  network: { OneOffGroup: of('TaskGroup', 'GroupId'), OneOffSubnet: { Ref: 'Tasks1Subnet' } },
  data: { DatabaseAddress: of('Database', 'Endpoint.Address'), PrivateBucket: { Ref: 'PrivateFiles' }, PublicBucket: { Ref: 'PublicMedia' } },
  services: { DatabaseApi: `http://rest.${prefix(s)}.internal:3000`, ApiInside: `http://api.${prefix(s)}.internal:5001/api`, OnceRole: of('OnceStart', 'Arn') },
  limit: { LimitArn: of('Limit', 'Arn') },
  front: Object.fromEntries(['Site', 'Api', 'Media'].flatMap((x) => [[`${x}Address`, of(`${x}Front`, 'DomainName')], [`${x}Id`, { Ref: `${x}Front` }]])),
});

/** The labels of a part: the environment always, whose part it is, and a name for the console. The rules believe koott:part, so it must be the right one. */
function tags(s, stack, id, type) {
  const part = /^(Site|Api|Jobs|Rest|Task|Sender|Database)(Group|Definition|Service)$/.exec(id)?.[1].toLowerCase()
    || (/^Balancer(Site|Api)(Encrypted)?Group$/.test(id) ? 'balancer' : /^(Site|Api|Media|Lead)Front$/.exec(id)?.[1].toLowerCase()) || (type === 'AWS::CloudWatch::Alarm' ? 'alarm' : '');
  const [, kind, n] = /^(Tasks|Inside|Data|Exit)([12])(Subnet|Routes)$/.exec(id) || [];
  const name = id === 'Vpc' ? prefix(s) : kind ? `${prefix(s)}-${kind.toLowerCase()}-${n}` : type === 'AWS::EC2::SecurityGroup' ? `${prefix(s)}-${id.replace(/Group$/, '').toLowerCase()}` : '';
  return { 'koott:environment': stack === 'account' ? 'shared' : e(s), ...(part && { 'koott:part': part }), ...(name && { Name: name }) };
}

/** Everything about each container but its secrets, whose names are in lists.js. */
function containers(s) {
  const store = (name) => `<account>.dkr.ecr.ap-south-1.<suffix>/${name}:not-released-yet`;
  const plain = (list) => list.map(([Name, Value]) => ({ Name, Value }));
  const looks = (...Command) => ({ HealthCheck: { Command: ['CMD', ...Command], Interval: 10, Retries: 3, StartPeriod: 60, Timeout: 5 } });
  const container = (Name, Log, Image, Environment, StopTimeout, more) => ({
    Name, Image, Environment: plain(Environment), StopTimeout, Essential: true, User: '1000:1000', ReadonlyRootFilesystem: true, LinuxParameters: { InitProcessEnabled: true },
    LogConfiguration: { LogDriver: 'awslogs', Options: { 'awslogs-group': `<services/${Log}Log>`, 'awslogs-region': 'ap-south-1', 'awslogs-stream-prefix': Name } }, ...more,
  });
  const listens = (ContainerPort) => ({ PortMappings: [{ ContainerPort, Protocol: 'tcp' }] });
  const koottB = [['KOOTT_ENV', e(s)], ['TRUST_PROXY_HOPS', '2']]; // two: CloudFront and the load balancer
  return {
    site: container('site', 'Site', store('koott-f'), [['API_INTERNAL_URL', `http://api.${prefix(s)}.internal:5001/api`], ['HOSTNAME', '0.0.0.0']], 30, {
      ...looks('node', '-e', 'fetch(`http://127.0.0.1:3000/health`).then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))'), ...listens(3000),
      MountPoints: [{ ContainerPath: '/app/.next/cache', ReadOnly: false, SourceVolume: 'pictures' }],
    }),
    api: container('api', 'Api', store('koott-b'), koottB, 35, { Command: ['node', 'server.js'], ...looks('node', 'scripts/healthcheck.js', 'api'), ...listens(5001) }),
    jobs: container('jobs', 'Jobs', store('koott-b'), koottB, 60, { Command: ['node', 'worker.js'], ...looks('node', 'scripts/healthcheck.js', 'worker') }),
    rest: container('rest', 'Rest', 'postgrest/postgrest:v16.5@sha256:1347d7552b88f17832912c06afbf7c43209af6eeeb60834b04aae12c9bd9d5cc', [
      ['PGRST_DB_SCHEMAS', 'public'], ['PGRST_DB_EXTRA_SEARCH_PATH', 'public,extensions'], ['PGRST_DB_MAX_ROWS', '1000'], ['PGRST_DB_ANON_ROLE', 'anon'], ['PGRST_DB_POOL', '10'],
      ['PGRST_DB_POOL_MAX_LIFETIME', '600'], ['PGRST_DB_POOL_MAX_IDLETIME', '30'], ['PGRST_DB_PREPARED_STATEMENTS', 'false'], ['PGRST_ADMIN_SERVER_HOST', 'localhost'], ['PGRST_ADMIN_SERVER_PORT', '3001'],
    ], 30, { ...looks('/bin/postgrest', '--ready'), ...listens(3000) }),
    task: container('task', 'Task', store('koott-b'), koottB, 30),
    // Its image is the one a person gave, and it writes where the alarm way-back-silent reads.
    ...(s.returnFeed && { sender: container('sender', 'Task', '<account>.dkr.ecr.ap-south-1.<suffix>/koott-b{"Fn::If":["SenderImageIsGiven","@<given SenderImage>",":not-released-yet"]}', [['KOOTT_ENV', e(s)]], 30, {
      Command: ['node', 'scripts/database-copy/sender.js', ...(e(s) === 'production' ? ['--allow-production'] : [])],
    }) }),
  };
}

/** CloudFront, whole: where each front leads, what it keeps and which program runs in it. */
function fronts(s) {
  const KEEP_NOTHING = '4135ea2d-6df8-44a3-9df3-4b5a84be39ad';
  const every = ['GET', 'HEAD', 'OPTIONS', 'PUT', 'PATCH', 'POST', 'DELETE'];
  const way = s.namesOn ? 'WayEncrypted' : 'Way';
  const front = (Comment, Aliases, more) => ({
    Enabled: true, Comment: `Koott ${e(s)}: ${Comment}`, HttpVersion: 'http2and3', IPV6Enabled: true, PriceClass: 'PriceClass_200', ...(s.namesOn && { Aliases }),
    ViewerCertificate: s.namesOn ? { AcmCertificateArn: '<given FrontCertificate>', MinimumProtocolVersion: 'TLSv1.2_2021', SslSupportMethod: 'sni-only' } : { CloudFrontDefaultCertificate: true },
    CustomErrorResponses: [404, 414, 500, 501, 502, 503, 504].map((ErrorCode) => ({ ErrorCode, ErrorCachingMinTTL: 0 })), ...more,
  });
  const inside = (App) => ({ Origins: [{ Id: 'inside', ConnectionAttempts: 1, DomainName: '<services/Balancer>', VpcOriginConfig: { VpcOriginId: `<front/${App}${way}>`, OriginReadTimeout: 120, OriginKeepaliveTimeout: 60 } }], ...(s.floodLimit && { WebACLId: '<given FrontLimit>' }) });
  const rule = (TargetOriginId, CachePolicyId, more) => ({ TargetOriginId, CachePolicyId, Compress: true, ViewerProtocolPolicy: 'redirect-to-https', AllowedMethods: ['GET', 'HEAD'], ...more });
  return {
    SiteFront: front('the site', s.siteNames, { ...inside('Site'),
      DefaultCacheBehavior: rule('inside', KEEP_NOTHING, { AllowedMethods: every, OriginRequestPolicyId: '<front/WithPlace>', ...(s.sitePassword && { FunctionAssociations: [{ EventType: 'viewer-request', FunctionARN: '<front/SitePassword>' }] }) }),
      CacheBehaviors: [rule('inside', '<front/BuiltFiles>', { PathPattern: '/_next/static/*' }), rule('inside', '<front/Pictures>', { PathPattern: '/_next/image*', Compress: false })] }),
    ApiFront: front('the API', s.apiNames, { ...inside('Api'), DefaultCacheBehavior: rule('inside', KEEP_NOTHING, { AllowedMethods: every, ViewerProtocolPolicy: 'https-only', OriginRequestPolicyId: '216adef6-5c7f-47e4-b989-5492eafa07d3' }) }),
    MediaFront: front('public pictures and voice intros', [s.mediaName], {
      Origins: [{ Id: 'media', DomainName: '<data/PublicMedia>', OriginAccessControlId: '<front/MediaSign>', S3OriginConfig: { OriginAccessIdentity: '' } }],
      DefaultCacheBehavior: rule('media', '658327ea-f89d-4fab-a63d-7e88639e58f6', { ResponseHeadersPolicyId: '67f7725c-6f97-4210-82d7-5512b31e9d03' }) }),
    ...(s.namesOn && Object.keys(s.leadNames).length && { LeadFront: front('addresses that lead to another', Object.keys(s.leadNames), {
      Origins: [{ Id: 'nobody', DomainName: 'nobody.invalid', CustomOriginConfig: { OriginProtocolPolicy: 'https-only', OriginSSLProtocols: ['TLSv1.2'] } }],
      DefaultCacheBehavior: rule('nobody', KEEP_NOTHING, { ViewerProtocolPolicy: 'allow-all', FunctionAssociations: [{ EventType: 'viewer-request', FunctionARN: '<front/Lead>' }] }) }) }),
  };
}

/** Other parts whose values say where something goes. stack/Part → property → value. */
function values(s) {
  const key = (headers, query, forms) => ({ DefaultTTL: 0, MinTTL: 0, MaxTTL: 31536000, ParametersInCacheKeyAndForwardedToOrigin: { CookiesConfig: { CookieBehavior: 'none' }, EnableAcceptEncodingBrotli: forms, EnableAcceptEncodingGzip: forms, HeadersConfig: { HeaderBehavior: 'whitelist', Headers: headers }, QueryStringsConfig: { QueryStringBehavior: query } } });
  const enc = s.namesOn ? 'Encrypted' : '';
  const way = (app, HTTPPort, HTTPSPort) => ({ VpcOriginEndpointConfig: { Name: `${prefix(s)}-${app}${s.namesOn ? '-encrypted' : ''}`, Arn: '<services/Balancer>', HTTPPort, HTTPSPort, OriginProtocolPolicy: s.namesOn ? 'https-only' : 'http-only', OriginSSLProtocols: ['TLSv1.2'] } });
  const log = (App) => ({
    [`front-log/${App}Source`]: { LogType: 'ACCESS_LOGS', Name: `${prefix(s)}-front-${App.toLowerCase()}`, ResourceArn: `arn:<partition>:cloudfront::<account>:distribution/<given ${App}FrontId>` },
    [`front-log/${App}Delivery`]: { DeliverySourceName: `${prefix(s)}-front-${App.toLowerCase()}`, DeliveryDestinationArn: '<front-log/Where>',
      RecordFields: ['date', 'time', 'c-ip', 'c-country', 'cs-method', 'x-host-header', 'cs-uri-stem', 'sc-status', 'sc-bytes', 'time-taken', 'x-edge-result-type', 'x-edge-detailed-result-type', 'x-edge-request-id'] },
  });
  return {
    'front/BuiltFiles': { CachePolicyConfig: { Name: `${prefix(s)}-built-files`, ...key(['Host'], 'none', true) } },
    'front/Pictures': { CachePolicyConfig: { Name: `${prefix(s)}-pictures`, ...key(['Accept', 'Host'], 'all', false) } },
    // Where a visitor is, as CloudFront found it, beside everything he sent.
    'front/WithPlace': { OriginRequestPolicyConfig: { Name: `${prefix(s)}-with-place`, Comment: 'Everything the visitor sent, with the country that CloudFront found', CookiesConfig: { CookieBehavior: 'all' }, HeadersConfig: { HeaderBehavior: 'allViewerAndWhitelistCloudFront', Headers: ['CloudFront-Viewer-Country'] }, QueryStringsConfig: { QueryStringBehavior: 'all' } } },
    'front/MediaSign': { OriginAccessControlConfig: { Name: `${prefix(s)}-media`, OriginAccessControlOriginType: 's3', SigningBehavior: 'always', SigningProtocol: 'sigv4' } },
    'front-log/Where': { Name: `${prefix(s)}-front`, OutputFormat: 'json', DestinationResourceArn: 'arn:<partition>:logs:us-east-1:<account>:log-group:<front-log/Log>' },
    'watch/AlarmsByEmail': { Protocol: 'email', Endpoint: '<given AlarmEmail>', TopicArn: '<watch/Alarms>' },
    'watch/AlarmsByEmail2': { Protocol: 'email', Endpoint: '<given SecondAlarmEmail>', TopicArn: '<watch/Alarms>' },
    [`front/SiteWay${enc}`]: way('site', 80, 443), [`front/ApiWay${enc}`]: way('api', 8080, 8443),
    ...log('Site'), ...log('Api'),
  };
}

module.exports = { CONDITIONS, OUTPUTS, PARAMETERS, PART, STACKS, TEMPLATE, WAITS, containers, fronts, tags, values };
