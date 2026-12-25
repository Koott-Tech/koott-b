/**
 * The log of CloudFront for the site and the API (story 9.1, criterion 9). AWS takes the order for it in
 * us-east-1 only, so it has a stack of its own there, and a person copies the two ids over.
 *
 * It names what it keeps, one by one: never the query, the page before or the cookies. Google's one-time
 * code stands in the query (4.1).
 */
const { Aws } = require('aws-cdk-lib');
const { CfnDelivery, CfnDeliveryDestination, CfnDeliverySource, CfnLogGroup, CfnResourcePolicy } = require('aws-cdk-lib/aws-logs');
const { arn, doc, given, join } = require('./base');

const KEEPS = ['date', 'time', 'c-ip', 'c-country', 'cs-method', 'x-host-header', 'cs-uri-stem', 'sc-status', 'sc-bytes', 'time-taken', 'x-edge-result-type', 'x-edge-detailed-result-type', 'x-edge-request-id'];

module.exports = function frontLog(stack, { s, names }) {
  // Letters, lines and digits only: AWS takes no other name for this kind of log.
  const log = new CfnLogGroup(stack, 'Log', { logGroupName: `${names.prefix}-front`, retentionInDays: s.logDays });
  const mayWrite = new CfnResourcePolicy(stack, 'MayWrite', { policyName: `${names.prefix}-front-log`, policyDocument: stack.toJsonString(doc({
    Effect: 'Allow', Principal: { Service: 'delivery.logs.amazonaws.com' }, Action: ['logs:CreateLogStream', 'logs:PutLogEvents'], Resource: log.attrArn,
    Condition: { StringEquals: { 'aws:SourceAccount': Aws.ACCOUNT_ID }, ArnLike: { 'aws:SourceArn': arn(stack, 'logs', '*', 'us-east-1') } },
  })) });
  const where = new CfnDeliveryDestination(stack, 'Where', { name: `${names.prefix}-front`, destinationResourceArn: arn(stack, 'logs', join('log-group:', log.ref), 'us-east-1'), outputFormat: 'json' });
  for (const [id, app] of [['Site', 'site'], ['Api', 'api']]) {
    const source = new CfnDeliverySource(stack, `${id}Source`, { name: `${names.prefix}-front-${app}`, logType: 'ACCESS_LOGS', resourceArn: join('arn:', stack.partition, ':cloudfront::', Aws.ACCOUNT_ID, ':distribution/', given(stack, `${id}FrontId`)) });
    const delivery = new CfnDelivery(stack, `${id}Delivery`, { deliverySourceName: source.name, deliveryDestinationArn: where.attrArn, recordFields: KEEPS });
    delivery.addResourceDependency(source);
    delivery.addResourceDependency(mayWrite);
  }
};
