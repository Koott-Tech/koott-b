/** Small helpers for all stacks (story 9.1). */
const { Aws, CfnParameter, Fn, Stack } = require('aws-cdk-lib');
const { GIVEN } = require('./parts');

/** Says whose part it is. The checks read it, and so does a person in the console. */
const part = (name) => [{ key: 'koott:part', value: name }];
const join = (...pieces) => Fn.join('', pieces);
const doc = (...Statement) => ({ Version: '2012-10-17', Statement });
const allow = (Action, Resource, Condition) => ({ Effect: 'Allow', Action, Resource, ...(Condition && { Condition }) });
const deny = (Action, Resource, Condition) => ({ Effect: 'Deny', Action, Resource, ...(Condition && { Condition }) });
/** Only this service of AWS may take the role on. `forUs`: and only on behalf of our own account, where AWS says that it names one. */
const forService = (Service, condition) => doc({ Effect: 'Allow', Action: 'sts:AssumeRole', Principal: { Service }, ...(condition && { Condition: condition }) });
const forUs = (more) => ({ StringEquals: { 'aws:SourceAccount': Aws.ACCOUNT_ID, ...more } });
/**
 * For everything in S3. The name of a bucket is one for the whole world: if ours were ever gone and
 * somebody else took the name, nothing of ours would be written there or believed from there.
 */
const OURS = { StringEquals: { 's3:ResourceAccount': Aws.ACCOUNT_ID } };

/** A value that a person gives at deploy time (GIVEN in parts.js). */
function given(stack, name) {
  const [allowedPattern, description, value] = GIVEN[name];
  return (stack.node.tryFindChild(name) || new CfnParameter(stack, name, { type: 'String', allowedPattern, description, default: value })).valueAsString;
}

/** The address of something in this account and region. The account is filled in by AWS, never by us. */
function arn(scope, service, resource, region = 'ap-south-1') {
  const { partition, account } = Stack.of(scope);
  return join('arn:', partition, `:${service}:${region}:`, account, `:${resource}`);
}
/** Stays when its stack goes, and when it is replaced. */
const keep = (resource) => { resource.cfnOptions.deletionPolicy = 'Retain'; resource.cfnOptions.updateReplacePolicy = 'Retain'; return resource; };

/** AWS lets everything out of a group that names no way out. This one leads nowhere: to a machine itself. */
const nowhere = [{ ipProtocol: 'icmp', fromPort: 252, toPort: 86, cidrIp: '255.255.255.255/32', description: 'Nothing goes out' }];

module.exports = { OURS, allow, arn, deny, doc, forService, forUs, given, join, keep, nowhere, part };
