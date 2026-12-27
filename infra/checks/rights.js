/**
 * Who may do what (story 9.1), written down once more beside ../lib, by hand and in full: a role that can
 * do one thing more than here is an error, and so is one that can do less, or a role that is not here.
 * And who is let in by the thing itself: a key, a bucket, a topic, a log, or the door of a role.
 *
 * <stack/Part> stands for the address of that part, <account> for our own account.
 */
const { NEVER, NO_REPORTS, REPORTS, mayOf, tasksOf } = require('../lib/parts');
const { branch } = require('../../deploy/release/names');

const cap = (w) => w[0].toUpperCase() + w.slice(1);
const allow = (Action, Resource, Condition) => ({ Effect: 'Allow', Action, Resource, Condition });
const deny = (Action, Resource, Condition) => ({ Effect: 'Deny', Action, Resource, Condition });
const arn = (service, resource) => `arn:<partition>:${service}:ap-south-1:<account>:${resource}`;
const equals = (more) => ({ StringEquals: more });
const OURS = equals({ 's3:ResourceAccount': '<account>' });
const TO_A_TASK = equals({ 'iam:PassedToService': 'ecs-tasks.amazonaws.com' });
const [PRIVATE, PUBLIC, RECORDS, KEY] = ['PrivateFiles', 'PublicMedia', 'ReleaseRecords', 'SecretsKey'].map((x) => `<data/${x}>`);
const PUSH = ['ecr:BatchCheckLayerAvailability', 'ecr:InitiateLayerUpload', 'ecr:UploadLayerPart', 'ecr:CompleteLayerUpload', 'ecr:PutImage', 'ecr:BatchGetImage'];

/** stack/Part → its rights: every role, and every policy that stands alone. */
function rights(s, names) {
  const e = s.environment;
  const store = (app) => arn('ecr', `repository/${names.images[app === 'site' ? 'site' : 'api']}`);
  const settings = (app) => arn('ssm', `parameter/koott/${e}/${app}/*`);
  const opens = (apps) => ({ StringLike: { 'kms:EncryptionContext:PARAMETER_ARN': apps.map(settings) } });
  const inCluster = { ArnEquals: { 'ecs:cluster': arn('ecs', `cluster/${names.cluster}`) } };
  const service = (app) => arn('ecs', `service/${names.cluster}/${names.services[app]}`);
  const family = (app) => arn('ecs', `task-definition/${names.prefix}-${app}:*`);
  const out = {};

  const one = (place, name) => arn('ssm', `parameter/koott/${e}/${place}/${name}`);
  for (const app of Object.keys(tasksOf(s))) {
    const reads = app === 'sender' ? [one('api', 'DATABASE_URL'), one('task', 'SENDER_LOGIN_URL'), one('task', 'BACK_LOGIN_URL')]
      : ({ site: ['site'], rest: ['rest'], task: ['api', 'task'] }[app] || ['api']).map(settings); // /task/: for one-off tasks alone
    // AWS starts the container with this one: its settings, its log, its image.
    out[`services/${cap(app)}Start`] = [
      allow('ssm:GetParameters', reads), allow('kms:Decrypt', KEY, { StringLike: { 'kms:EncryptionContext:PARAMETER_ARN': reads } }),
      allow(['logs:CreateLogStream', 'logs:PutLogEvents'], `<services/${app === 'sender' ? 'Task' : cap(app)}Log>`),
      ...(app === 'rest' ? [] : [allow('ecr:GetAuthorizationToken', '*'), allow(['ecr:BatchCheckLayerAvailability', 'ecr:BatchGetImage', 'ecr:GetDownloadUrlForLayer'], store(app))]),
    ];
    // Our own code has this one.
    const may = mayOf(app, s);
    out[`services/${cap(app)}Role`] = [
      ...(may.files ? [allow(may.files.objects, [`${PRIVATE}/*`, `${PUBLIC}/*`], OURS), allow(may.files.bucket, [PRIVATE, PUBLIC], OURS)] : []),
      ...(may.whatsapp ? [allow('social-messaging:SendWhatsAppMessage', arn('social-messaging', 'phone-number-id/<given WhatsAppNumber>'))] : []),
      ...(NO_REPORTS.includes(app) ? [deny('s3:*', `${PRIVATE}/${REPORTS}*`)] : []),
    ];
  }

  // What a person starts from a Mac. The secrets of making the database, and of filling the beta, are for this one alone.
  // Of `task` one address by its name: the admin makes the login of the way back with it (backRights.js).
  const once = [...['api', 'bootstrap', ...(e === 'staging' ? ['fill'] : [])].map(settings), one('task', 'BACK_LOGIN_URL')];
  out['services/OnceStart'] = [
    allow('ssm:GetParameters', once), allow('kms:Decrypt', KEY, { StringLike: { 'kms:EncryptionContext:PARAMETER_ARN': once } }),
    allow(['logs:CreateLogStream', 'logs:PutLogEvents'], '<services/TaskLog>'), allow('ecr:GetAuthorizationToken', '*'),
    allow(['ecr:BatchCheckLayerAvailability', 'ecr:BatchGetImage', 'ecr:GetDownloadUrlForLayer'], store('api')),
  ];

  const before = e === 'production' ? ['arn:<partition>:s3:::koott-staging-releases'] : []; // did this pair pass on staging?
  const stored = ['api', 'site', 'task', 'release', 'running'].map((x) => arn('ssm', `parameter/koott/${e}/${x}`));
  const look = [
    allow('ecs:DescribeClusters', arn('ecs', `cluster/${names.cluster}`)), allow('ecs:DescribeServices', ['api', 'jobs', 'site'].map(service)),
    allow(['ecs:ListTasks', 'ecs:DescribeTasks'], '*', inCluster), allow('ecs:DescribeTaskDefinition', '*'),
    allow(['ecr:DescribeRepositories', 'ecr:DescribeImages'], [store('api'), store('site')]),
    allow(['ssm:GetParametersByPath', 'ssm:GetParameterHistory'], stored.flatMap((x) => [x, `${x}/*`])),
    allow('s3:ListBucket', [RECORDS, ...before], OURS), allow('s3:GetObject', [RECORDS, ...before].map((b) => `${b}/*`), OURS),
  ];
  const families = ['api', 'jobs', 'site', 'task'];
  const theirRoles = families.flatMap((app) => [`<services/${cap(app)}Start>`, `<services/${cap(app)}Role>`]);
  const figures = equals({ 'cloudwatch:namespace': `Koott/${e}` });

  // Before the approval: looks, stores images, and writes down which, each only once.
  out['access/Prepare'] = [
    ...look, allow('ecr:GetAuthorizationToken', '*'), allow(PUSH, [store('api'), store('site')]),
    allow('s3:PutObject', `${RECORDS}/images/*`, { ...OURS, Null: { 's3:if-none-match': 'false' } }), deny('kms:*', '*'),
  ];
  // After it.
  out['access/Release'] = [
    ...look, allow('kms:Decrypt', KEY, opens(['api', 'site', 'task', ...(s.sitePassword ? ['front'] : [])])),
    ...(s.sitePassword ? [allow('ssm:GetParametersByPath', arn('ssm', `parameter/koott/${e}/front`))] : []), // the password in front of the site
    allow('ssm:PutParameter', ['api', 'jobs', 'site'].map((app) => arn('ssm', `parameter/koott/${e}/running/${app}`))),
    allow('ecs:UpdateService', ['api', 'jobs', 'site'].map(service), inCluster), allow('ecs:RegisterTaskDefinition', families.map(family)),
    allow('ecs:RunTask', family('task'), inCluster), allow('ecs:StopTask', arn('ecs', `task/${names.cluster}/*`), inCluster),
    deny('ecs:StopTask', '*', equals({ 'aws:ResourceTag/koott:part': 'sender' })),
    deny(['ecs:RunTask', 'ecs:UpdateService'], '*', { Bool: { 'ecs:enable-execute-command': 'true' } }),
    allow('iam:PassRole', theirRoles, TO_A_TASK), allow('logs:FilterLogEvents', families.map((app) => `<services/${cap(app)}Log>`)),
    allow('s3:PutObject', `${RECORDS}/*`, OURS), allow('cloudwatch:PutMetricData', '*', figures),
  ];
  // The most both can have, whatever is added to them later.
  out['access/ReleaseLimit'] = [
    allow(['ecs:DescribeTaskDefinition', 'ecr:GetAuthorizationToken'], '*'), allow(['ecs:ListTasks', 'ecs:DescribeTasks'], '*', inCluster),
    allow(['ecs:DescribeClusters', 'ecs:DescribeServices', 'ecs:UpdateService', 'ecs:RegisterTaskDefinition', 'ecs:RunTask', 'ecs:StopTask'], [`cluster/${names.cluster}`, `service/${names.cluster}/*`, `task/${names.cluster}/*`, `task-definition/${names.prefix}-*`].map((x) => arn('ecs', x))),
    allow(['ecr:DescribeRepositories', 'ecr:DescribeImages', ...PUSH], [store('api'), store('site')]),
    allow(['ssm:GetParametersByPath', 'ssm:GetParameterHistory', 'ssm:PutParameter'], arn('ssm', `parameter/koott/${e}/*`)),
    allow(['s3:ListBucket', 's3:GetObject', 's3:PutObject'], [RECORDS, `${RECORDS}/*`], OURS), allow(['s3:ListBucket', 's3:GetObject'], before.flatMap((b) => [b, `${b}/*`]), OURS),
    allow('logs:FilterLogEvents', arn('logs', `log-group:/koott/${e}/*`)), allow('kms:Decrypt', KEY), allow('iam:PassRole', theirRoles, TO_A_TASK),
    allow('cloudwatch:PutMetricData', '*', figures), deny(NEVER, '*'),
  ];
  // For a person who reads the reports of the file copy.
  out['access/ReadReports'] = [allow('s3:GetObject', `${PRIVATE}/${REPORTS}*`, OURS), allow('s3:ListBucket', PRIVATE, { ...OURS, StringLike: { 's3:prefix': `${REPORTS}*` } })];
  // For a person who accepts a difference: this one paper, and not to read it.
  out['access/AcceptDifferences'] = [allow('s3:PutObject', `${PRIVATE}/file-copy-reports/*/accepted.json`, OURS)];
  if (s.databaseCopy) out['watch/CopyLookRole'] = [
    allow('ecs:RunTask', [arn('ecs', `task-definition/${names.task}`), family('task')], inCluster), allow('iam:PassRole', ['<services/TaskStart>', '<services/TaskRole>'], TO_A_TASK),
  ];
  return out;
}

/** stack/Part → whom it lets in. A part that lets somebody in and is not here is an error. */
function lets(s, names) {
  const e = s.environment;
  const role = (Principal, Action, Condition) => [{ Effect: 'Allow', Action, Principal, Condition }];
  const ourAccount = { 'aws:SourceAccount': '<account>' };
  const github = (environment) => {
    const claims = {
      aud: 'sts.amazonaws.com', sub: `repo:Koott-Tech@219286692/koott-b@<given RepositoryId>:environment:${environment}`, ref: `refs/heads/${branch}`,
      repository_id: '<given RepositoryId>', job_workflow_ref: `Koott-Tech/koott-b/.github/workflows/release.yml@refs/heads/${branch}`,
    };
    return role({ Federated: 'arn:<partition>:iam::<account>:oidc-provider/token.actions.githubusercontent.com' }, 'sts:AssumeRoleWithWebIdentity', equals(Object.fromEntries(Object.entries(claims).map(([k, v]) => [`token.actions.githubusercontent.com:${k}`, v]))));
  };
  return {
    // The roles say who may use the key: the usual rule of AWS, for our own account.
    'data/SecretsKey': [{ Effect: 'Allow', Sid: 'TheRolesSayWho', Action: 'kms:*', Resource: '*', Principal: { AWS: 'arn:<partition>:iam::<account>:root' } }],
    'front/PublicMediaPolicy': [{ Effect: 'Allow', Action: 's3:GetObject', Resource: `${PUBLIC}/*`, Principal: { Service: 'cloudfront.amazonaws.com' }, Condition: equals({ 'AWS:SourceArn': 'arn:<partition>:cloudfront::<account>:distribution/<front/MediaFront>' }) }],
    'watch/WhoMayTell': [{ Effect: 'Allow', Sid: 'TheAlarms', Action: 'sns:Publish', Resource: '<watch/Alarms>', Principal: { Service: 'cloudwatch.amazonaws.com' }, Condition: equals(ourAccount) }],
    'front-log/MayWrite': [{ Effect: 'Allow', Action: ['logs:CreateLogStream', 'logs:PutLogEvents'], Resource: '<front-log/Log>', Principal: { Service: 'delivery.logs.amazonaws.com' }, Condition: { ...equals(ourAccount), ArnLike: { 'aws:SourceArn': 'arn:<partition>:logs:us-east-1:<account>:*' } } }],
    ...Object.fromEntries(Object.keys(tasksOf(s)).flatMap((app) => [['Start'], ['Role', equals(ourAccount)]].map(([kind, only]) => [`services/${cap(app)}${kind}`, role({ Service: 'ecs-tasks.amazonaws.com' }, 'sts:AssumeRole', only)]))),
    'services/OnceStart': role({ Service: 'ecs-tasks.amazonaws.com' }, 'sts:AssumeRole'),
    'access/Prepare': github(`${e}-prepare`), 'access/Release': github(e),
    ...(s.databaseCopy && { 'watch/CopyLookRole': role({ Service: 'scheduler.amazonaws.com' }, 'sts:AssumeRole', equals({ ...ourAccount, 'aws:SourceArn': arn('scheduler', `schedule-group/${names.copyLook}`) })) }),
  };
}

module.exports = { lets, rights };
