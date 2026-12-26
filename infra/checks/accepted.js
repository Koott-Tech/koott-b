/**
 * Warnings of Amazon's list of good practice (cdk-nag, AWS Solutions) that are accepted, each with its
 * reason (story 9.1, criterion 1). The check fails on a warning that is not here, and on a line here
 * that no longer warns about anything.
 *
 * [rule, where: `stack/part`, why, the only environment that has it]. <e> stands for the environment.
 */
const { Validations } = require('aws-cdk-lib');

const arn = (service, resource) => `arn:<AWS::Partition>:${service}:ap-south-1:<AWS::AccountId>:${resource}`;
const on = (resource) => `AwsSolutions-IAM5[Resource::${resource}]`;
const FRONTS = ['front/SiteFront', 'front/ApiFront', 'front/MediaFront'];
const LEADS = [...FRONTS, 'front/LeadFront'];
const TASKS = ['Site', 'Api', 'Jobs', 'Rest', 'Task', 'Sender'];
/** A bucket, by the name under which the stack data hands it to the others. */
const bucket = (exported, path) => on(`koott-<e>-data:ExportsOutputFnGetAtt${exported}/${path}`);
const PRIVATE = 'PrivateFilesArn33484D15';
const PUBLIC = 'PublicMediaArn64DF1490';
const RECORDS = 'ReleaseRecordsArn01179C53';
const FILES = ['services/ApiRole', 'services/JobsRole', 'services/TaskRole'];
const BOTH = ['access/Prepare', 'access/Release'];
const ONE_APP = 'All settings of its own app and environment, and no others: a new setting must not need a change of the set-up';
const LIMIT = 'The limit above the two roles gives nothing by itself. It says what they can have at most: parts of this environment, by name';
const OWN_FILES = 'Its work: the files in this bucket. The one-off task has it only while `fileCopy` is on, and may not delete';

const ACCEPTED = [
  ['CloudFormation-Validate::W2509', ['front'], 'SitePasswordHash is a fingerprint and no password: it lets nobody in, and stands in the program at CloudFront for whoever may read that. Hidden here it would only be harder to compare', 'staging'],
  ['CloudFormation-Validate::W3010', [...['Tasks', 'Inside', 'Data'].flatMap((k) => [`network/${k}1Subnet`, `network/${k}2Subnet`]), 'network/Exit1Subnet'], 'The zones are named on purpose. Left to AWS, what is deployed could differ from what was checked'],
  ['AwsSolutions-VPC7', ['network/Vpc'], 'A log of every connection costs money each month, and nobody would read it. The apps log who asks for what'],
  ['AwsSolutions-RDS3', ['data/Database'], 'No standby in the second zone: the user starts small. It is the setting `standby`'],
  ['AwsSolutions-RDS11', ['data/Database'], 'The usual port 5432. Another number hides nothing in a network that lets only three parts reach it'],
  ['AwsSolutions-S1', ['data/PrivateFiles', 'data/PublicMedia', 'data/ReleaseRecords'], 'No log of each file that is read: it would be one more place with names of clients\' files'],
  ['AwsSolutions-S10', ['data/PublicMedia'], 'It does refuse connections without encryption. Its policy stands in the stack front, beside the CloudFront it names; checks/rules.js reads it there'],
  ['AwsSolutions-ELB2', ['services/Balancer'], 'Its log always holds whole addresses, and Google\'s one-time code stands in one (story 4.1)'],
  ['AwsSolutions-ECS4', ['services/Cluster'], 'Container Insights costs money for each figure. The figures that the alarms need are free'],
  ['AwsSolutions-ECS2', TASKS.map((t) => `services/${t}Definition`), 'The values that stand in the template are addresses and switches. Every secret is read from Parameter Store'],
  ['AwsSolutions-CFR1', LEADS, 'Clients live in many countries. No country is shut out'],
  ['AwsSolutions-CFR2', LEADS, 'The flood limit costs money each month, so it is a setting (`floodLimit`) and off. The front of public media and the one that only redirects never have one'],
  ['AwsSolutions-CFR3', LEADS, 'The old kind of log keeps whole addresses, with Google\'s one-time code (story 4.1). The site and the API have the new kind, which names what it keeps (frontLog.js)'],
  ['AwsSolutions-CFR4', FRONTS, 'Only while no web address is on: CloudFront\'s own address does not let us choose. With addresses it is TLS 1.2 or newer'],

  // Rights with a star in them.
  [on('*'), TASKS.filter((t) => t !== 'Rest').map((t) => `services/${t}Start`).concat('services/OnceStart'), 'ecr:GetAuthorizationToken only. AWS knows no narrower form of it'],
  [on(arn('ssm', 'parameter/koott/<e>/site/*')), ['services/SiteStart', ...BOTH], ONE_APP],
  [on(arn('ssm', 'parameter/koott/<e>/api/*')), ['services/ApiStart', 'services/JobsStart', 'services/TaskStart', 'services/OnceStart', ...BOTH], ONE_APP],
  [on(arn('ssm', 'parameter/koott/<e>/bootstrap/*')), ['services/OnceStart'], 'The secrets of making the database. They stand there only while it is made'],
  [on(arn('ssm', 'parameter/koott/<e>/fill/*')), ['services/OnceStart'], 'What only the fill of the beta needs', 'staging'],
  [on(arn('ssm', 'parameter/koott/<e>/task/*')), ['services/TaskStart', ...BOTH], 'What only one-off tasks need. The API, the jobs and the site do not have it'],
  [on(arn('ssm', 'parameter/koott/<e>/rest/*')), ['services/RestStart'], ONE_APP],
  [bucket(PRIVATE, '*'), FILES, OWN_FILES],
  [bucket(PUBLIC, '*'), FILES, OWN_FILES],
  [on('*'), BOTH, 'Calls for which AWS knows no narrower form (ecs:DescribeTaskDefinition, ecr:GetAuthorizationToken), or which a condition narrows to our cluster or our figures; and what is forbidden, which is forbidden everywhere'],
  [on(arn('ssm', 'parameter/koott/<e>/release/*')), BOTH, 'The addresses that a release asks after it'],
  [on(arn('ssm', 'parameter/koott/<e>/running/*')), BOTH, 'Which version of each app runs'],
  [bucket(RECORDS, '*'), BOTH, 'The records of the releases, and nothing else'],
  [bucket(RECORDS, 'images/*'), ['access/Prepare'], 'The only place it may write to: which images it made'],
  [on('arn:<AWS::Partition>:s3:::koott-staging-releases/*'), BOTH, 'Production\'s plan reads whether a pair passed on staging'],
  ...['api', 'jobs', 'site', 'task'].map((t) => [on(arn('ecs', `task-definition/koott-<e>-${t}:*`)), ['access/Release'], 'Every version of this one definition: each release makes a new one']),
  [on(arn('ecs', 'task/koott-<e>/*')), ['access/Release'], 'A one-off task gets its number when it starts'],
  [on('*'), ['access/ReleaseLimit'], LIMIT],
  ...[arn('ecs', 'service/koott-<e>/*'), arn('ecs', 'task/koott-<e>/*'), arn('ecs', 'task-definition/koott-<e>-*'), arn('ssm', 'parameter/koott/<e>/*'), arn('logs', 'log-group:/koott/<e>/*'), 'arn:<AWS::Partition>:s3:::koott-staging-releases/*'].map((what) => [on(what), ['access/ReleaseLimit'], LIMIT]),
  [bucket(RECORDS, '*'), ['access/ReleaseLimit'], LIMIT],
  [bucket(PRIVATE, 'file-copy-reports/*'), ['access/ReadReports'], 'The reports of the file copy, and no other file. For a person; attached to nobody by the set-up'],
  [bucket(PRIVATE, 'file-copy-reports/*/accepted.json'), ['access/AcceptDifferences'], 'One paper in each report: which differences may stay. For a person; attached to nobody by the set-up'],
  [on(arn('ecs', 'task-definition/koott-<e>-task:*')), ['watch/CopyLookRole'], 'Every version of the one-off task and no other definition: the look at the database copy takes the newest'],
];

/** Each accepted warning, for one environment. */
const listOf = (environment) => ACCEPTED.filter(([, , , only]) => !only || only === environment).flatMap(([rule, where, reason]) => where.map((at) => ({ id: rule.replaceAll('<e>', environment), path: `koott-${environment}-${at}`, reason })));

/** Tells the build which warnings are accepted. A part that these settings do not build is left out. */
function acknowledge(app) {
  const environment = app.node.children.map((s) => /^koott-(\w+)-network$/.exec(s.node.id)?.[1]).find(Boolean);
  for (const { id, path, reason } of listOf(environment)) {
    const part = path.split('/').reduce((at, name) => at?.node.tryFindChild(name), app);
    if (part) Validations.of(part).acknowledge({ id, reason });
  }
}

module.exports = { ACCEPTED, acknowledge, listOf };
