/**
 * The look at the database copy (story 2.1), only while the setting `databaseCopy` is on.
 *
 * Every 5 minutes AWS starts one more one-off task with the command `copy.js status`. It names no version,
 * so it is the newest one: the image that was released last. `status` only reads, so it does no harm beside
 * a release, which does not wait for this group (deploy/release/targets/aws.js), nor beside a second
 * look when one takes longer than 5 minutes.
 *
 * What comes back, in two ways:
 *   the line `copy.behind` with the seconds   alarm copy-behind. A look that did not start, or could not
 *                                             ask, writes none, and that silence rings too
 *   the exit code 4                           alarm copy-act-now. AWS tells it of every task that ends;
 *                                             the group says which ones were a look
 */
const { CfnRule } = require('aws-cdk-lib/aws-events');
const { CfnRole } = require('aws-cdk-lib/aws-iam');
const { CfnSchedule, CfnScheduleGroup } = require('aws-cdk-lib/aws-scheduler');
const { COPY } = require('./parts');
const { allow, arn, doc, forService, forUs } = require('./base');

module.exports = function copyWatch(stack, { s, names, network, services }) {
  const name = names.copyLook; // a release does not wait for this group (9.2)
  const task = services.apps.task;
  const cluster = arn(stack, 'ecs', `cluster/${names.cluster}`);
  const newest = arn(stack, 'ecs', `task-definition/${names.task}`);
  const role = new CfnRole(stack, 'CopyLookRole', {
    description: `Starts the look at the database copy of ${s.environment}, and nothing else`,
    assumeRolePolicyDocument: forService('scheduler.amazonaws.com', forUs({ 'aws:SourceArn': arn(stack, 'scheduler', `schedule-group/${name}`) })),
    policies: [{ policyName: 'start', policyDocument: doc(
      allow('ecs:RunTask', [newest, arn(stack, 'ecs', `task-definition/${names.task}:*`)], { ArnEquals: { 'ecs:cluster': cluster } }),
      allow('iam:PassRole', [task.start.attrArn, task.role.attrArn], { StringEquals: { 'iam:PassedToService': 'ecs-tasks.amazonaws.com' } }),
    ) }],
  });
  const group = new CfnScheduleGroup(stack, 'CopyLooks', { name });
  new CfnSchedule(stack, 'CopyLook', {
    name, groupName: group.ref, description: 'How is the database copy?', state: 'ENABLED',
    scheduleExpression: `rate(${COPY.minutes} minutes)`, flexibleTimeWindow: { mode: 'OFF' },
    target: {
      arn: cluster, roleArn: role.attrArn,
      input: JSON.stringify({ containerOverrides: [{ name: names.containers.task, command: COPY.command(s.environment) }] }),
      // One that did not start is not tried again: the next one comes in 5 minutes.
      retryPolicy: { maximumRetryAttempts: 0, maximumEventAgeInSeconds: 60 },
      ecsParameters: {
        taskDefinitionArn: newest, taskCount: 1, launchType: 'FARGATE', group: name, enableExecuteCommand: false,
        networkConfiguration: { awsvpcConfiguration: { subnets: [network.tasks[0]], securityGroups: [network.groups.task], assignPublicIp: s.wayOut === 'public address' ? 'ENABLED' : 'DISABLED' } },
      },
    },
  });
  return new CfnRule(stack, 'CopySaidActNow', {
    description: 'copy.js status said: act now', state: 'ENABLED',
    eventPattern: { source: ['aws.ecs'], 'detail-type': ['ECS Task State Change'], detail: { group: [name], lastStatus: ['STOPPED'], containers: { exitCode: [COPY.actNow] } } },
  });
};
