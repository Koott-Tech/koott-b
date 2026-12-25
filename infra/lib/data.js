/**
 * What must never be lost: the database, the files, the records of the releases and the key of the
 * secrets (story 9.1, criteria 3 and 6). Everything here stays when the stack goes.
 */
const { CfnOutput, Stack } = require('aws-cdk-lib');
const { CfnDBInstance, CfnDBParameterGroup, CfnDBSubnetGroup } = require('aws-cdk-lib/aws-rds');
const { CfnBucket, CfnBucketPolicy } = require('aws-cdk-lib/aws-s3');
const { CfnAlias, CfnKey } = require('aws-cdk-lib/aws-kms');
const { WAY_BACK } = require('../settings');
const { PORTS } = require('./parts');
const { arn, doc, join, keep } = require('./base');

/**
 * What a client answers must not reach the database's log (5.1): RDS keeps that log outside our tables.
 * Postgres would write the refused row itself ("Failing row contains …"), and the statement beside it.
 */
const QUIET = {
  log_error_verbosity: 'terse', // an error without its DETAIL: there the refused row stands
  log_min_error_statement: 'panic', // no statement beside an error
  log_statement: 'none', log_min_duration_statement: '-1', // nor any other, however slow
  log_parameter_max_length: '0', log_parameter_max_length_on_error: '0', // nor its values
};

/** Refuses whoever comes without encryption. */
const onlyEncrypted = (bucket) => ({ Effect: 'Deny', Principal: { AWS: '*' }, Action: 's3:*', Resource: [bucket.attrArn, join(bucket.attrArn, '/*')], Condition: { Bool: { 'aws:SecureTransport': 'false' } } });

function files(stack, { s, names }) {
  const { account } = Stack.of(stack);
  // A bucket's name is one for the whole world, so the account's number stands in it. Not in the one for
  // the records: the release knows that by its name alone, and never asks for the number (9.2).
  const bucket = (id, name) => keep(new CfnBucket(stack, id, {
    bucketName: name,
    publicAccessBlockConfiguration: { blockPublicAcls: true, blockPublicPolicy: true, ignorePublicAcls: true, restrictPublicBuckets: true },
    ownershipControls: { rules: [{ objectOwnership: 'BucketOwnerEnforced' }] },
    bucketEncryption: { serverSideEncryptionConfiguration: [{ serverSideEncryptionByDefault: { sseAlgorithm: 'AES256' } }] },
    versioningConfiguration: { status: 'Enabled' },
    lifecycleConfiguration: { rules: [
      { id: 'earlier-versions', status: 'Enabled', noncurrentVersionExpiration: { noncurrentDays: s.versionDays }, expiredObjectDeleteMarker: true },
      { id: 'uploads-that-broke-off', status: 'Enabled', abortIncompleteMultipartUpload: { daysAfterInitiation: 7 } },
    ] },
  }));
  const made = {
    private: bucket('PrivateFiles', join(`${names.buckets.private}-`, account)),
    public: bucket('PublicMedia', join(`${names.buckets.public}-`, account)),
    records: bucket('ReleaseRecords', names.buckets.records),
  };
  for (const [id, kind] of [['PrivateFilesPolicy', 'private'], ['ReleaseRecordsPolicy', 'records']]) keep(new CfnBucketPolicy(stack, id, { bucket: made[kind].ref, policyDocument: doc(onlyEncrypted(made[kind])) }));
  // The public one gets its policy in the stack of the front: it names that CloudFront, and a bucket has only one policy.
  return made;
}

module.exports = function data(stack, x) {
  const { s, names, network } = x;
  if (WAY_BACK !== null) throw new Error('A way back into the database is not built: it is the user\'s decision (w6-2.3-way-back-connection).');

  // With Amazon's own key, whoever may read a stored setting can also open it. The role that works before
  // the approval would then read every secret.
  const key = keep(new CfnKey(stack, 'SecretsKey', {
    description: `The secrets of ${s.environment} in Parameter Store`, enableKeyRotation: true, pendingWindowInDays: 30,
    // The usual rule: who may use it is said by the roles. Without it nobody could change the key again.
    keyPolicy: doc({ Sid: 'TheRolesSayWho', Effect: 'Allow', Principal: { AWS: join('arn:', Stack.of(stack).partition, ':iam::', Stack.of(stack).account, ':root') }, Action: 'kms:*', Resource: '*' }),
  }));
  new CfnAlias(stack, 'SecretsKeyName', { aliasName: `alias/${names.prefix}`, targetKeyId: key.ref });

  const subnets = new CfnDBSubnetGroup(stack, 'DatabaseSubnets', { dbSubnetGroupDescription: `The database of ${s.environment}`, subnetIds: network.data });
  const parameters = new CfnDBParameterGroup(stack, 'DatabaseSettings', {
    family: 'postgres17', description: `The database of ${s.environment}`,
    parameters: {
      'rds.logical_replication': '1', // needs a restart, so it is on from the start
      'rds.force_ssl': '1',
      max_slot_wal_keep_size: String(s.stoppedCopyGb * 1024), // MB
      ...QUIET,
    },
  });
  const database = new CfnDBInstance(stack, 'Database', {
    engine: 'postgres', engineVersion: '17', // the newest 17 at that moment; smaller steps come by themselves
    allowMajorVersionUpgrade: false, autoMinorVersionUpgrade: true,
    dbInstanceClass: `db.${s.database}`, storageType: 'gp3', allocatedStorage: String(s.databaseGb), maxAllocatedStorage: s.databaseUpToGb,
    storageEncrypted: true, publiclyAccessible: false, multiAz: s.standby, port: String(PORTS.database),
    // AWS makes the admin's password, keeps it in Secrets Manager and changes it each week. No task uses
    // it: a person does, once, for scripts/bootstrap-database.js.
    masterUsername: 'koott_admin', manageMasterUserPassword: true,
    // No first database: that script makes it, because its sort order cannot be changed later.
    vpcSecurityGroups: [network.groups.database], dbSubnetGroupName: subnets.ref, dbParameterGroupName: parameters.ref,
    // AWS changes a running database to this, and refuses it for a new one (README.md, "The copy's way out").
    networkType: s.databaseCopyWayOut ? 'DUAL' : 'IPV4',
    backupRetentionPeriod: s.backupDays, deleteAutomatedBackups: false, deletionProtection: true, copyTagsToSnapshot: true,
    // In UTC: 1:30 to 2:30 each night, and Monday 3:00 to 4:00, in India.
    preferredBackupWindow: '20:00-21:00', preferredMaintenanceWindow: 'sun:21:30-sun:22:30',
    enablePerformanceInsights: false, monitoringInterval: 0,
  });
  database.cfnOptions.deletionPolicy = 'Snapshot';
  database.cfnOptions.updateReplacePolicy = 'Snapshot';

  const buckets = files(stack, x);
  new CfnOutput(stack, 'DatabaseAddress', { value: database.attrEndpointAddress, description: 'For DATABASE_URL and PGRST_DB_URI' });
  new CfnOutput(stack, 'PrivateBucket', { value: buckets.private.ref, description: 'For S3_PRIVATE_BUCKET' });
  new CfnOutput(stack, 'PublicBucket', { value: buckets.public.ref, description: 'For S3_PUBLIC_BUCKET' });
  return { key: key.attrArn, database: database.ref, buckets, secretsOf: (scope, app) => arn(scope, 'ssm', `parameter/koott/${s.environment}/${app}/*`), onlyEncrypted };
};
