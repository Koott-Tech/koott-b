/**
 * The two roles of a release, and nothing else that GitHub may be (story 9.1, criterion 8; 9.2).
 *
 *   prepare   before a person has approved: looks, stores images, and writes down which ones it made
 *   release   after the approval: changes the three services, runs one-off tasks, keeps the records
 *
 * What each asks of AWS is in deploy/release/targets/aws.js. Neither can change the set-up: that is a
 * person's own sign-in. Above both stands a limit that no later addition can pass (NEVER in parts.js).
 */
const { Aws } = require('aws-cdk-lib');
const { CfnManagedPolicy, CfnRole } = require('aws-cdk-lib/aws-iam');
const { ACCEPTED_PAPER, NEVER, REPORTS } = require('./parts');
const { OURS, allow, arn, deny, doc, given, join } = require('./base');
const { branch } = require('../../deploy/release/names');

const REPOSITORY = 'Koott-Tech/koott-b';
/** GitHub's number of Koott-Tech, public: `gh api repos/Koott-Tech/koott-b --jq .owner.id`. It stands in `sub`. */
const OWNER_ID = '219286692';
const PUSH = ['ecr:BatchCheckLayerAvailability', 'ecr:InitiateLayerUpload', 'ecr:UploadLayerPart', 'ecr:CompleteLayerUpload', 'ecr:PutImage', 'ecr:BatchGetImage'];
const CLAIM = 'token.actions.githubusercontent.com';

/** GitHub's form with numbers, `repo:owner@number/repository@number:environment:name`. The older one without them is not let in. */
const subOf = (stack, environment) => {
  const [owner, repository] = REPOSITORY.split('/');
  return join(`repo:${owner}@${OWNER_ID}/${repository}@`, given(stack, 'RepositoryId'), `:environment:${environment}`);
};

module.exports = function access(stack, { s, names, services, data }) {
  const e = s.environment;
  const records = data.buckets.records;
  const inCluster = { ArnEquals: { 'ecs:cluster': arn(stack, 'ecs', `cluster/${names.cluster}`) } };
  const service = (app) => arn(stack, 'ecs', `service/${names.cluster}/${names.services[app]}`);
  const images = Object.values(names.images).map((name) => arn(stack, 'ecr', `repository/${name}`));
  const stored = ['api', 'site', 'task', 'release', names.running].flatMap((app) => [arn(stack, 'ssm', `parameter/koott/${e}/${app}`), arn(stack, 'ssm', `parameter/koott/${e}/${app}/*`)]);
  /** Production's plan asks whether a pair passed on staging. */
  const before = e === 'production' ? [join('arn:', stack.partition, ':s3:::koott-staging-releases')] : [];

  const look = [
    allow(['ecs:DescribeClusters'], arn(stack, 'ecs', `cluster/${names.cluster}`)),
    allow('ecs:DescribeServices', ['api', 'jobs', 'site'].map(service)),
    allow(['ecs:ListTasks', 'ecs:DescribeTasks'], '*', inCluster),
    allow('ecs:DescribeTaskDefinition', '*'), // AWS knows no narrower form. It holds names of secrets, never one
    allow(['ecr:DescribeRepositories', 'ecr:DescribeImages'], images),
    allow(['ssm:GetParametersByPath', 'ssm:GetParameterHistory'], stored),
    allow('s3:ListBucket', [records.attrArn, ...before], OURS),
    allow('s3:GetObject', [join(records.attrArn, '/*'), ...before.map((b) => join(b, '/*'))], OURS),
  ];
  const families = ['api', 'jobs', 'site', 'task'];
  const familyOf = (app) => arn(stack, 'ecs', `task-definition/${names.services[app] || names.task}:*`);

  const tasksRoles = families.flatMap((app) => [services.apps[app].start.attrArn, services.apps[app].role.attrArn]);
  const toATask = { StringEquals: { 'iam:PassedToService': 'ecs-tasks.amazonaws.com' } };
  const ownFigures = { StringEquals: { 'cloudwatch:namespace': `Koott/${e}` } };

  // The most the two can have, by name: only what they really use, and only on this environment's parts.
  const limit = new CfnManagedPolicy(stack, 'ReleaseLimit', {
    managedPolicyName: `${names.prefix}-release-limit`, description: 'The most a release can ever do. It gives nothing by itself',
    policyDocument: doc(
      allow(['ecs:DescribeTaskDefinition', 'ecr:GetAuthorizationToken'], '*'),
      allow(['ecs:ListTasks', 'ecs:DescribeTasks'], '*', inCluster),
      allow(['ecs:DescribeClusters', 'ecs:DescribeServices', 'ecs:UpdateService', 'ecs:RegisterTaskDefinition', 'ecs:RunTask', 'ecs:StopTask'], [`cluster/${names.cluster}`, `service/${names.cluster}/*`, `task/${names.cluster}/*`, `task-definition/${names.prefix}-*`].map((r) => arn(stack, 'ecs', r))),
      allow(['ecr:DescribeRepositories', 'ecr:DescribeImages', ...PUSH], images),
      allow(['ssm:GetParametersByPath', 'ssm:GetParameterHistory', 'ssm:PutParameter'], arn(stack, 'ssm', `parameter/koott/${e}/*`)),
      allow(['s3:ListBucket', 's3:GetObject', 's3:PutObject'], [records.attrArn, join(records.attrArn, '/*')], OURS),
      ...(before.length ? [allow(['s3:ListBucket', 's3:GetObject'], before.flatMap((b) => [b, join(b, '/*')]), OURS)] : []),
      allow('logs:FilterLogEvents', arn(stack, 'logs', `log-group:/koott/${e}/*`)),
      allow('kms:Decrypt', data.key),
      allow('iam:PassRole', tasksRoles, toATask),
      allow('cloudwatch:PutMetricData', '*', ownFigures),
      deny(NEVER, '*'),
    ),
  });
  const role = (id, roleName, known, description, statements) => new CfnRole(stack, id, {
    roleName, description, maxSessionDuration: 3600, permissionsBoundary: limit.ref,
    // Each compared as a whole, never with a pattern. `sub` alone does not keep a pull request out: a run
    // of one that names the environment gets the same `sub`. What does is `ref` (a pull request has
    // refs/pull/…), the workflow as it stands on the branch, and the branch rule of the environment.
    assumeRolePolicyDocument: doc({ Effect: 'Allow', Action: 'sts:AssumeRoleWithWebIdentity', Principal: { Federated: join('arn:', stack.partition, ':iam::', Aws.ACCOUNT_ID, `:oidc-provider/${CLAIM}`) }, Condition: { StringEquals: {
      [`${CLAIM}:aud`]: 'sts.amazonaws.com',
      [`${CLAIM}:sub`]: subOf(stack, known),
      [`${CLAIM}:ref`]: `refs/heads/${branch}`,
      [`${CLAIM}:repository_id`]: given(stack, 'RepositoryId'),
      [`${CLAIM}:job_workflow_ref`]: `${REPOSITORY}/.github/workflows/release.yml@refs/heads/${branch}`,
    } } }),
    policies: [{ policyName: 'may', policyDocument: doc(...look, ...statements) }],
  });

  role('Prepare', names.prepareRole, `${e}-prepare`, `Before the approval of a release to ${e}`, [
    allow('ecr:GetAuthorizationToken', '*'), // AWS knows no narrower form
    allow(PUSH, images),
    // Only a record that is not there yet (S3 refuses the write without If-None-Match): what a person
    // approves is what was written down, and nobody can change it after that.
    allow('s3:PutObject', join(records.attrArn, '/images/*'), { ...OURS, Null: { 's3:if-none-match': 'false' } }),
    // Also when somebody stored a secret with Amazon's own key, which opens for everybody in the account.
    deny('kms:*', '*'),
  ]);

  role('Release', names.deployRole, e, `After the approval of a release to ${e}`, [
    // It asks the new site for its pages, and the password stands in front of them.
    ...(s.sitePassword ? [allow('ssm:GetParametersByPath', arn(stack, 'ssm', `parameter/koott/${e}/front`))] : []),
    allow('kms:Decrypt', data.key, { StringLike: { 'kms:EncryptionContext:PARAMETER_ARN': ['api', 'site', 'task', ...(s.sitePassword ? ['front'] : [])].map((app) => data.secretsOf(stack, app)) } }),
    allow('ssm:PutParameter', ['api', 'jobs', 'site'].map((app) => arn(stack, 'ssm', `parameter/koott/${e}/${names.running}/${app}`))),
    allow('ecs:UpdateService', ['api', 'jobs', 'site'].map(service), inCluster),
    allow('ecs:RegisterTaskDefinition', families.map(familyOf)),
    allow('ecs:RunTask', familyOf('task'), inCluster),
    allow('ecs:StopTask', arn(stack, 'ecs', `task/${names.cluster}/*`), inCluster),
    // The number of a task does not say whose it is, its label does. The way back goes on through every release.
    deny('ecs:StopTask', '*', { StringEquals: { 'aws:ResourceTag/koott:part': 'sender' } }),
    deny(['ecs:RunTask', 'ecs:UpdateService'], '*', { Bool: { 'ecs:enable-execute-command': 'true' } }), // nobody steps into a container
    // The tasks' own roles, and only for a task. Not PostgREST's: a release never touches it.
    allow('iam:PassRole', tasksRoles, toATask),
    allow('logs:FilterLogEvents', families.map((app) => services.apps[app].log.attrArn)),
    allow('s3:PutObject', join(records.attrArn, '/*'), OURS),
    allow('cloudwatch:PutMetricData', '*', ownFigures), // "this release went back"
  ]);

  // The reports of the file copy hold names of clients' files. A person reads them with their own sign-in,
  // and only somebody this is attached to (README.md). Attached to nobody here.
  new CfnManagedPolicy(stack, 'ReadReports', {
    managedPolicyName: `${names.prefix}-read-reports`, description: 'Reads the reports of the file copy, and nothing else. For a person',
    policyDocument: doc(
      allow('s3:GetObject', join(data.buckets.private.attrArn, `/${REPORTS}*`), OURS),
      allow('s3:ListBucket', data.buckets.private.attrArn, { ...OURS, StringLike: { 's3:prefix': `${REPORTS}*` } }),
    ),
  });
  // On its own, so that whoever reads the reports does not also decide which differences may stay.
  new CfnManagedPolicy(stack, 'AcceptDifferences', {
    managedPolicyName: `${names.prefix}-accept-differences`, description: 'Writes accepted.json of the file copy, and nothing else. For a person',
    policyDocument: doc(allow('s3:PutObject', join(data.buckets.private.attrArn, `/${ACCEPTED_PAPER}`), OURS)),
  });
};
