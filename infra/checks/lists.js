/**
 * What the set-up may hold (story 9.1). Everything that is not on these lists is an error, also what
 * nobody has thought of yet: a kind of part, one of its properties, a way out. The values inside are in expected.js. So whoever adds
 * a part to ../lib adds it here too, and says with it that it opens nothing.
 */
const { SETTINGS } = require('../../config/env');
const { PORTS, REST, SITE_SECRETS } = require('../lib/parts');

/** stack → kind of part → the properties it may have. Every AWS:: part may also be labelled (Tags). */
const HOLDS = {
  account: {
    'AWS::ECR::Repository': 'EncryptionConfiguration ImageScanningConfiguration ImageTagMutability RepositoryName',
    'AWS::IAM::OIDCProvider': 'ClientIdList Url',
    'AWS::Budgets::Budget': 'Budget NotificationsWithSubscribers ResourceTags',
  },
  budget: {
    'AWS::Budgets::Budget': 'Budget NotificationsWithSubscribers ResourceTags',
  },
  network: {
    'AWS::EC2::VPC': 'CidrBlock EnableDnsHostnames EnableDnsSupport',
    'AWS::EC2::InternetGateway': '',
    'AWS::EC2::VPCGatewayAttachment': 'InternetGatewayId VpcId',
    'AWS::EC2::Subnet': 'AvailabilityZone CidrBlock MapPublicIpOnLaunch VpcId',
    'AWS::EC2::RouteTable': 'VpcId',
    'AWS::EC2::SubnetRouteTableAssociation': 'RouteTableId SubnetId',
    'AWS::EC2::Route': 'DestinationCidrBlock DestinationIpv6CidrBlock EgressOnlyInternetGatewayId GatewayId NatGatewayId RouteTableId',
    'AWS::EC2::EIP': 'Domain',
    'AWS::EC2::NatGateway': 'AllocationId SubnetId',
    'AWS::EC2::SecurityGroup': 'GroupDescription SecurityGroupEgress SecurityGroupIngress VpcId',
    'AWS::EC2::SecurityGroupIngress': 'Description FromPort GroupId IpProtocol SourcePrefixListId SourceSecurityGroupId ToPort',
    'AWS::EC2::SecurityGroupEgress': 'CidrIpv6 Description DestinationSecurityGroupId FromPort GroupId IpProtocol ToPort',
    'AWS::EC2::VPCCidrBlock': 'AmazonProvidedIpv6CidrBlock VpcId',
    'AWS::EC2::EgressOnlyInternetGateway': 'VpcId',
    'AWS::EC2::SubnetCidrBlock': 'Ipv6CidrBlock SubnetId',
  },
  data: {
    'AWS::KMS::Key': 'Description EnableKeyRotation KeyPolicy PendingWindowInDays',
    'AWS::KMS::Alias': 'AliasName TargetKeyId',
    'AWS::RDS::DBSubnetGroup': 'DBSubnetGroupDescription SubnetIds',
    'AWS::RDS::DBParameterGroup': 'Description Family Parameters',
    'AWS::RDS::DBInstance': 'AllocatedStorage AllowMajorVersionUpgrade AutoMinorVersionUpgrade BackupRetentionPeriod CopyTagsToSnapshot DBInstanceClass DBParameterGroupName DBSubnetGroupName DeleteAutomatedBackups DeletionProtection EnablePerformanceInsights Engine EngineVersion ManageMasterUserPassword MasterUsername MaxAllocatedStorage MonitoringInterval MultiAZ NetworkType Port PreferredBackupWindow PreferredMaintenanceWindow PubliclyAccessible StorageEncrypted StorageType VPCSecurityGroups',
    'AWS::S3::Bucket': 'BucketEncryption BucketName LifecycleConfiguration OwnershipControls PublicAccessBlockConfiguration VersioningConfiguration',
    'AWS::S3::BucketPolicy': 'Bucket PolicyDocument',
  },
  services: {
    'AWS::ElasticLoadBalancingV2::LoadBalancer': 'IpAddressType LoadBalancerAttributes Name Scheme SecurityGroups Subnets Type',
    'AWS::ElasticLoadBalancingV2::TargetGroup': 'HealthCheckIntervalSeconds HealthCheckPath HealthCheckTimeoutSeconds HealthyThresholdCount Matcher Port Protocol TargetGroupAttributes TargetType UnhealthyThresholdCount VpcId',
    'AWS::ElasticLoadBalancingV2::Listener': 'Certificates DefaultActions LoadBalancerArn Port Protocol SslPolicy',
    'AWS::ECS::Cluster': 'ClusterName ClusterSettings',
    'AWS::ServiceDiscovery::PrivateDnsNamespace': 'Description Name Vpc',
    'AWS::ServiceDiscovery::Service': 'DnsConfig HealthCheckCustomConfig Name NamespaceId',
    'AWS::Logs::LogGroup': 'LogGroupName RetentionInDays',
    'AWS::IAM::Role': 'AssumeRolePolicyDocument Description Policies',
    'AWS::ECS::TaskDefinition': 'ContainerDefinitions Cpu ExecutionRoleArn Family Memory NetworkMode RequiresCompatibilities RuntimePlatform TaskRoleArn Volumes',
    'AWS::ECS::Service': 'AvailabilityZoneRebalancing Cluster DeploymentConfiguration DesiredCount EnableECSManagedTags EnableExecuteCommand HealthCheckGracePeriodSeconds LaunchType LoadBalancers NetworkConfiguration PlatformVersion PropagateTags SchedulingStrategy ServiceName ServiceRegistries TaskDefinition',
    'AWS::SSM::Parameter': 'Description Name Type Value',
  },
  limit: { 'AWS::WAFv2::WebACL': 'DefaultAction Name Rules Scope VisibilityConfig' },
  front: {
    'AWS::CloudFront::CachePolicy': 'CachePolicyConfig',
    'AWS::CloudFront::OriginRequestPolicy': 'OriginRequestPolicyConfig',
    'AWS::CloudFront::VpcOrigin': 'VpcOriginEndpointConfig',
    'AWS::CloudFront::Distribution': 'DistributionConfig',
    'AWS::CloudFront::OriginAccessControl': 'OriginAccessControlConfig',
    'AWS::CloudFront::Function': 'AutoPublish FunctionCode FunctionConfig Name',
    'AWS::S3::BucketPolicy': 'Bucket PolicyDocument',
  },
  'front-log': {
    'AWS::Logs::LogGroup': 'LogGroupName RetentionInDays',
    'AWS::Logs::ResourcePolicy': 'PolicyDocument PolicyName',
    'AWS::Logs::DeliveryDestination': 'DestinationResourceArn Name OutputFormat',
    'AWS::Logs::DeliverySource': 'LogType Name ResourceArn',
    'AWS::Logs::Delivery': 'DeliveryDestinationArn DeliverySourceName RecordFields',
  },
  watch: {
    'AWS::SNS::Topic': 'DisplayName TopicName',
    'AWS::SNS::Subscription': 'Endpoint Protocol TopicArn',
    'AWS::SNS::TopicPolicy': 'PolicyDocument Topics',
    'AWS::Logs::MetricFilter': 'FilterPattern LogGroupName MetricTransformations',
    'AWS::CloudWatch::Alarm': 'ActionsEnabled AlarmActions AlarmDescription AlarmName ComparisonOperator Dimensions EvaluationPeriods MetricName Metrics Namespace OKActions Period Statistic Threshold TreatMissingData',
    'AWS::Events::Rule': 'Description EventPattern State', // no Targets: it is only counted
    'AWS::IAM::Role': 'AssumeRolePolicyDocument Description Policies',
    'AWS::Scheduler::ScheduleGroup': 'Name',
    'AWS::Scheduler::Schedule': 'Description FlexibleTimeWindow GroupName Name ScheduleExpression State Target',
  },
  access: {
    'AWS::IAM::ManagedPolicy': 'Description ManagedPolicyName PolicyDocument', // no Roles, Users or Groups: attached to nobody
    'AWS::IAM::Role': 'AssumeRolePolicyDocument Description MaxSessionDuration PermissionsBoundary Policies RoleName',
  },
};

/** Kinds that only a setting brings. With it off, one of them is an error. */
const ONLY_WITH = {
  'AWS::EC2::NatGateway': (s) => s.wayOut === 'NAT gateway', 'AWS::EC2::EIP': (s) => s.wayOut === 'NAT gateway',
  'AWS::EC2::EgressOnlyInternetGateway': (s) => s.databaseCopyWayOut, 'AWS::EC2::VPCCidrBlock': (s) => s.databaseCopyWayOut, 'AWS::EC2::SubnetCidrBlock': (s) => s.databaseCopyWayOut,
  'AWS::WAFv2::WebACL': (s) => s.floodLimit > 0,
  'AWS::Scheduler::Schedule': (s) => s.databaseCopy, 'AWS::Scheduler::ScheduleGroup': (s) => s.databaseCopy,
};

/** The one way out of each kind of subnet, `where to, through what`. None: no way at all. */
const WAYS = (s) => {
  const internet = '0.0.0.0/0 AWS::EC2::InternetGateway';
  return {
    tasks: [s.wayOut === 'NAT gateway' ? '0.0.0.0/0 AWS::EC2::NatGateway' : internet], inside: [],
    data: s.databaseCopyWayOut ? ['::/0 AWS::EC2::EgressOnlyInternetGateway'] : [], exit: [internet],
  };
};

/** Every setting of the database server. One more could write what a client answers into its log. */
const DATABASE = (s) => ({
  'rds.logical_replication': '1', 'rds.force_ssl': '1', max_slot_wal_keep_size: String(s.stoppedCopyGb * 1024),
  log_error_verbosity: 'terse', log_min_error_statement: 'panic', log_statement: 'none', log_min_duration_statement: '-1',
  log_parameter_max_length: '0', log_parameter_max_length_on_error: '0',
});

/** Names of the secrets: koott-b's own list, the site's and PostgREST's. */
const ofKoottB = SETTINGS.filter((x) => x.secret).map((x) => x.name);
const SECRET = { site: SITE_SECRETS, rest: REST.secrets, api: ofKoottB, jobs: ofKoottB, task: ofKoottB, sender: ['BACK_LOGIN_URL', 'DATABASE_URL', 'SENDER_LOGIN_URL'] };
/** The doors of the load balancer: to whom, and at which port. */
const LISTENS = (s) => PORTS.front[s.namesOn ? 'encrypted' : 'plain'];

module.exports = { DATABASE, HOLDS, LISTENS, ONLY_WITH, SECRET, WAYS };
