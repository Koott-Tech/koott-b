/**
 * The alarms and the budget (story 9.1, criterion 9). What silence means stands in WATCH (parts.js).
 *
 * Some count lines of koott-b's log. Those of the move are there only while their setting is on
 * (watchOf in parts.js): copyWatch.js looks at the database copy, and the jobs count the files to repair.
 */
const { Aws } = require('aws-cdk-lib');
const { CfnAlarm } = require('aws-cdk-lib/aws-cloudwatch');
const { CfnRule } = require('aws-cdk-lib/aws-events');
const { CfnMetricFilter } = require('aws-cdk-lib/aws-logs');
const { CfnSubscription, CfnTopic, CfnTopicPolicy } = require('aws-cdk-lib/aws-sns');
const { watchOf, TOLD } = require('./parts');
const copyWatch = require('./copyWatch');
const { KEEP_GB } = require('../settings');
const { arn, doc, given, part } = require('./base');

const cap = (w) => w[0].toUpperCase() + w.slice(1);
const pascal = (name) => name.split('-').map(cap).join('');
const MINUTE = 60;
const GB = 1024 ** 3;
/** Memory of each size of database, in GB. */
const DATABASE_MEMORY = { 't4g.micro': 1, 't4g.small': 2, 't4g.medium': 4, 't4g.large': 8 };
/** How many connections RDS allows for a size: its own formula, memory in bytes by this number. */
const connectionsOf = (size) => Math.floor((DATABASE_MEMORY[size] * GB) / 9531392);

module.exports = function watch(stack, x) {
  const { s, names, services, data } = x;
  const topic = new CfnTopic(stack, 'Alarms', { topicName: `${names.prefix}-alarms`, displayName: `Koott ${s.environment}` });
  TOLD.forEach((who, i) => new CfnSubscription(stack, `AlarmsByEmail${i ? i + 1 : ''}`, { topicArn: topic.ref, protocol: 'email', endpoint: given(stack, who) }));
  new CfnTopicPolicy(stack, 'WhoMayTell', { topics: [topic.ref], policyDocument: doc(
    { Sid: 'TheAlarms', Effect: 'Allow', Principal: { Service: 'cloudwatch.amazonaws.com' }, Action: 'sns:Publish', Resource: topic.ref, Condition: { StringEquals: { 'aws:SourceAccount': Aws.ACCOUNT_ID } } },
    { Sid: 'OnlyEncrypted', Effect: 'Deny', Principal: '*', Action: 'sns:Publish', Resource: topic.ref, Condition: { Bool: { 'aws:SecureTransport': 'false' } } },
  ) });

  const own = `Koott/${s.environment}`;
  const inCluster = (app) => [{ name: 'ClusterName', value: names.cluster }, { name: 'ServiceName', value: names.services[app] || `${names.prefix}-${app}` }];
  const behindBalancer = (app) => [{ name: 'TargetGroup', value: services.targets[app].attrTargetGroupFullName }, { name: 'LoadBalancer', value: services.balancer.attrLoadBalancerFullName }];
  const ofDatabase = [{ name: 'DBInstanceIdentifier', value: data.database }];
  const over = (more) => ({ comparisonOperator: 'GreaterThanOrEqualToThreshold', ...more });
  const under = (more) => ({ comparisonOperator: 'LessThanThreshold', ...more });

  /**
   * Lines of a log, as a figure. `value`: a number out of the line, else each line counts as one. The log
   * by its name and not as a part of the other stack: else a setting would change what the stacks share.
   */
  const count = (id, app, metricName, filterPattern, value = '1') => new CfnMetricFilter(stack, id, { logGroupName: services.apps[app].log.logGroupName, filterPattern, metricTransformations: [{ metricNamespace: own, metricName, metricValue: value }] });
  count('JobsStuckLines', 'jobs', 'JobsStuck', '{ $.event = "job.skipped" && $.reason = "running" }');
  for (const app of ['api', 'jobs']) count(`WhatsappFailedLines${cap(app)}`, app, 'WhatsAppFailed', '{ $.event = "whatsapp.refused" || $.event = "whatsapp.not-known" || $.event = "whatsapp.record-failed" }');
  if (s.filesInBoth) count('FilesToRepairLines', 'jobs', 'FilesToRepair', '{ $.event = "files.waiting" && $.count = * }', '$.count');
  if (s.databaseCopy) count('CopyBehindLines', 'task', 'CopyBehindSeconds', '{ $.event = "copy.behind" && $.seconds = * }', '$.seconds');
  if (s.returnFeed) count('WayBackAliveLines', 'task', 'WayBackAlive', '{ $.event = "way-back.alive" }');
  const copy = s.databaseCopy && copyWatch(stack, x);
  // While a way back is kept, its full limit still leaves this much. Less, and something else fills the disk.
  const freeGb = s.returnFeed ? KEEP_GB.beside : 3;

  // AWS says when it gave up starting a service. A release that went back for another reason has to say so
  // itself, as a figure (README.md); the alarm counts both.
  const gaveUp = new CfnRule(stack, 'GaveUpStarting', {
    description: `AWS gave up starting a service of ${s.environment}`, state: 'ENABLED',
    eventPattern: { source: ['aws.ecs'], 'detail-type': ['ECS Deployment State Change'], resources: [{ prefix: arn(stack, 'ecs', `service/${names.cluster}/`) }], detail: { eventName: ['SERVICE_DEPLOYMENT_FAILED'] } },
  });
  const one = (id, namespace, metricName, dimensions) => ({ id, returnData: false, metricStat: { metric: { namespace, metricName, dimensions }, period: 5 * MINUTE, stat: 'Sum' } });

  /** What each alarm looks at. `for`: so many figures in a row, one each `period` seconds. */
  const looks = {
    ...Object.fromEntries(['site', 'api'].map((app) => [`${app}-gone`, under({ namespace: 'AWS/ApplicationELB', metricName: 'HealthyHostCount', dimensions: behindBalancer(app), statistic: 'Minimum', threshold: 1, period: MINUTE, for: 5, says: `No healthy ${app} for 5 minutes` })])),
    // AWS counts one sample a minute for each running task, so no sample means no task.
    ...Object.fromEntries(['jobs', 'rest'].map((app) => [`${app}-gone`, under({ namespace: 'AWS/ECS', metricName: 'CPUUtilization', dimensions: inCluster(app), statistic: 'SampleCount', threshold: 1, period: MINUTE, for: 5, says: `No running ${app} for 5 minutes` })])),
    ...Object.fromEntries(['site', 'api'].map((app) => [`${app}-errors`, over({ namespace: 'AWS/ApplicationELB', metricName: 'HTTPCode_Target_5XX_Count', dimensions: behindBalancer(app), statistic: 'Sum', threshold: 10, period: 5 * MINUTE, for: 1, says: `10 failed answers of ${app} in 5 minutes` })])),
    'api-memory': over({ namespace: 'AWS/ECS', metricName: 'MemoryUtilization', dimensions: inCluster('api'), statistic: 'Maximum', threshold: 85, period: MINUTE, for: 5, says: 'The API uses 85 % of its memory; full, it ends (5.9)' }),
    'jobs-stuck': over({ namespace: own, metricName: 'JobsStuck', statistic: 'Sum', threshold: 10, period: 15 * MINUTE, for: 1, says: 'A job of the worker does not end: "still running here" 10 times in 15 minutes' }),
    'database-storage': under({ namespace: 'AWS/RDS', metricName: 'FreeStorageSpace', dimensions: ofDatabase, statistic: 'Minimum', threshold: freeGb * GB, period: 5 * MINUTE, for: 3, says: `Less than ${freeGb} GB free in the database` }),
    'database-processor': over({ namespace: 'AWS/RDS', metricName: 'CPUUtilization', dimensions: ofDatabase, statistic: 'Average', threshold: 80, period: 5 * MINUTE, for: 3, says: 'The database works at 80 % for 15 minutes' }),
    'database-connections': over({ namespace: 'AWS/RDS', metricName: 'DatabaseConnections', dimensions: ofDatabase, statistic: 'Maximum', threshold: Math.floor(connectionsOf(s.database) * 0.7), period: 5 * MINUTE, for: 2, says: '70 % of the connections that the database allows' }),
    'copy-behind': over({ namespace: own, metricName: 'CopyBehindSeconds', statistic: 'Maximum', threshold: 300, period: 5 * MINUTE, for: 3, says: 'The database copy is 5 minutes behind, or says nothing: scripts/database-copy/ANSWERS.md' }),
    ...(copy && {
      'copy-act-now': over({ namespace: 'AWS/Events', metricName: 'MatchedEvents', dimensions: [{ name: 'RuleName', value: copy.actNow.ref }], statistic: 'Sum', threshold: 1, period: 15 * MINUTE, for: 1, says: 'ACT NOW: the live database keeps too much for the copy, or for too long. scripts/database-copy/ANSWERS.md, 16' }),
      // An hour each, because AWS lets only such an alarm look back over more than a day.
      'copy-compare': under({ namespace: 'AWS/Events', metricName: 'MatchedEvents', dimensions: [{ name: 'RuleName', value: copy.same.ref }], statistic: 'Sum', threshold: 1, period: 60 * MINUTE, for: 26, says: 'For 26 hours no comparison said that both databases are the same: it said something else, or it did not run. scripts/database-copy/ANSWERS.md, 13' }),
    }),
    // The changes the database keeps for the old side's sender. Half of the limit: then a day or more is left.
    'way-back-stands': over({ namespace: 'AWS/RDS', metricName: 'OldestReplicationSlotLag', dimensions: ofDatabase, statistic: 'Maximum', threshold: (s.stoppedCopyGb * GB) / 2, period: 5 * MINUTE, for: 3, says: 'The way back to the old system stands still, and half of what is kept for it is full. Full, it is lost. scripts/database-copy/ANSWERS.md, 21' }),
    // Once a minute from sender.js, only when it got on or has nothing to do.
    'way-back-silent': under({ namespace: own, metricName: 'WayBackAlive', statistic: 'Sum', threshold: 1, period: 5 * MINUTE, for: 3, says: 'For 15 minutes the sender of the way back did not say that it gets on: it does not run, or it cannot send. scripts/database-copy/ANSWERS.md, 21' }),
    'files-to-repair': over({ namespace: own, metricName: 'FilesToRepair', statistic: 'Minimum', threshold: 1, period: 15 * MINUTE, for: 2, says: 'Files wait for repair for half an hour, or nobody counts them' }),
    'whatsapp-failed': over({ namespace: own, metricName: 'WhatsAppFailed', statistic: 'Sum', threshold: 3, period: 60 * MINUTE, for: 1, says: '3 WhatsApp messages failed in an hour' }),
    'release-went-back': over({ threshold: 1, for: 1, says: 'A release went back, or AWS gave up starting a service', metrics: [
      one('gaveup', 'AWS/Events', 'MatchedEvents', [{ name: 'RuleName', value: gaveUp.ref }]), one('wentback', own, 'ReleaseWentBack', []),
      { id: 'both', expression: 'FILL(gaveup, 0) + FILL(wentback, 0)', returnData: true },
    ] }),
  };
  for (const [name, silence] of Object.entries(watchOf(s))) {
    const { for: evaluationPeriods, says, ...look } = looks[name];
    new CfnAlarm(stack, pascal(name), {
      alarmName: `${names.prefix}-${name}`, alarmDescription: says, ...look, evaluationPeriods, treatMissingData: silence === 'bad' ? 'breaching' : 'notBreaching',
      actionsEnabled: true, alarmActions: [topic.ref], okActions: [topic.ref], tags: part('alarm'),
    });
  }
};
module.exports.connectionsOf = connectionsOf;
