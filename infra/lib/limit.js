/**
 * The flood limit, only when the setting `floodLimit` is on (story 9.1). One address that asks more often
 * than that in five minutes gets "429" for a while; everybody else goes on. It costs money each month.
 */
const { CfnOutput } = require('aws-cdk-lib');
const { CfnWebACL } = require('aws-cdk-lib/aws-wafv2');
const { NEVER_LIMITED } = require('./parts');

module.exports = function limit(stack, { s, names }) {
  // No samples: they show whole addresses, and Google's one-time code stands in one (4.1).
  const seen = (metricName) => ({ cloudWatchMetricsEnabled: true, sampledRequestsEnabled: false, metricName });
  const starts = (searchString) => ({ byteMatchStatement: { searchString, fieldToMatch: { uriPath: {} }, positionalConstraint: 'EXACTLY', textTransformations: [{ priority: 0, type: 'NONE' }] } });
  const [first, ...more] = NEVER_LIMITED.map(starts);
  const acl = new CfnWebACL(stack, 'Limit', {
    name: `${names.prefix}-limit`, scope: 'CLOUDFRONT', defaultAction: { allow: {} }, visibilityConfig: seen(`${names.prefix}-limit`),
    rules: [{
      name: 'one-address', priority: 0, action: { block: { customResponse: { responseCode: 429 } } }, visibilityConfig: seen(`${names.prefix}-limit-one-address`),
      statement: { rateBasedStatement: {
        aggregateKeyType: 'IP', limit: s.floodLimit, evaluationWindowSec: 300,
        // Payment notices are neither counted nor refused.
        scopeDownStatement: { notStatement: { statement: more.length ? { orStatement: { statements: [first, ...more] } } : first } },
      } },
    }],
  });
  new CfnOutput(stack, 'LimitArn', { value: acl.attrArn, description: 'For FrontLimit' });
};
