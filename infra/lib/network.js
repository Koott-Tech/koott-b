/**
 * The network: two zones, and three kinds of subnets (story 9.1, criterion 3).
 *
 *   tasks    the site, the API, the jobs, PostgREST, one-off tasks. Their way out is the setting `wayOut`
 *   inside   the load balancer. No way out and none in: CloudFront reaches it through AWS itself
 *   data     the database. No way out, but for the copy when `databaseCopyWayOut` is on (IPv6, outwards only)
 *
 * Who may speak to whom is DOORS in parts.js. No door names an address range.
 */
const { CfnOutput, Fn } = require('aws-cdk-lib');
const ec2 = require('aws-cdk-lib/aws-ec2');
const { DOORS, PORTS } = require('./parts');
const { given, nowhere, part } = require('./base');

const cap = (w) => w[0].toUpperCase() + w.slice(1);
const ANYWHERE = '0.0.0.0/0';
const PARTS = ['site', 'api', 'jobs', 'rest', 'task', 'database'];
const says = {
  site: 'The site', api: 'The API', jobs: 'The jobs process', rest: 'The database API', task: 'One-off tasks', database: 'The database',
};

module.exports = function network(stack, { s, names }) {
  const vpc = new ec2.CfnVPC(stack, 'Vpc', { cidrBlock: s.network, enableDnsHostnames: true, enableDnsSupport: true, tags: [{ key: 'Name', value: names.prefix }] });
  // CloudFront needs one attached before it can reach anything in the network, whatever the tasks use.
  const internet = new ec2.CfnInternetGateway(stack, 'Internet', {});
  const attached = new ec2.CfnVPCGatewayAttachment(stack, 'InternetAttached', { vpcId: vpc.ref, internetGatewayId: internet.ref });

  const range = (n) => s.network.replace('.0.0/16', `.${n}.0/24`);
  const subnets = (kind, first, zones = s.zones) => zones.map((availabilityZone, i) => {
    const id = `${cap(kind)}${i + 1}`;
    // Never an address by itself: a task asks for its own (AssignPublicIp), and nothing else gets one.
    const subnet = new ec2.CfnSubnet(stack, `${id}Subnet`, { vpcId: vpc.ref, availabilityZone, cidrBlock: range(first + i), mapPublicIpOnLaunch: false, tags: [{ key: 'Name', value: `${names.prefix}-${kind}-${i + 1}` }] });
    const table = new ec2.CfnRouteTable(stack, `${id}Routes`, { vpcId: vpc.ref, tags: [{ key: 'Name', value: `${names.prefix}-${kind}-${i + 1}` }] });
    new ec2.CfnSubnetRouteTableAssociation(stack, `${id}RoutesOfSubnet`, { subnetId: subnet.ref, routeTableId: table.ref });
    return { id, subnet, table };
  });
  const toInternet = ({ id, table }) => new ec2.CfnRoute(stack, `${id}Out`, { routeTableId: table.ref, destinationCidrBlock: ANYWHERE, gatewayId: internet.ref }).addResourceDependency(attached);

  const tasks = subnets('tasks', 10);
  const inside = subnets('inside', 20);
  const data = subnets('data', 30);

  if (s.wayOut === 'NAT gateway') {
    // One, not one in each zone: a zone that fails costs the way out until somebody moves it. Two cost twice.
    const [exit] = subnets('exit', 40, s.zones.slice(0, 1));
    toInternet(exit);
    const address = new ec2.CfnEIP(stack, 'ExitAddress', { domain: 'vpc' });
    address.addResourceDependency(attached);
    const nat = new ec2.CfnNatGateway(stack, 'Exit', { subnetId: exit.subnet.ref, allocationId: address.attrAllocationId });
    tasks.forEach(({ id, table }) => new ec2.CfnRoute(stack, `${id}Out`, { routeTableId: table.ref, destinationCidrBlock: ANYWHERE, natGatewayId: nat.ref }));
  } else tasks.forEach(toInternet);

  // ── Who may speak to whom ──────────────────────────────────────────────────
  const group = (id, name, description, egress) => new ec2.CfnSecurityGroup(stack, `${id}Group`, { vpcId: vpc.ref, groupDescription: description, securityGroupEgress: egress, tags: [...part(name), { key: 'Name', value: `${names.prefix}-${id.toLowerCase()}` }] });
  const out = [{ ipProtocol: '-1', cidrIp: ANYWHERE, description: 'Images, settings, logs, Google, Razorpay, Interakt, email' }];
  const groups = Object.fromEntries(PARTS.map((name) => [name, group(cap(name), name, `${says[name]} of ${s.environment}`, name === 'database' ? nowhere : out)]));
  // Four for the load balancer, one for each door it can ever have: Amazon's list of CloudFront counts as
  // 55 rules, and a group holds 60. When `namesOn` changes, CloudFormation makes the new door first and
  // takes the old one away at the end, so for a while both are there. In one group AWS would refuse the
  // second. All four always hang on the load balancer (five are allowed); only two have a door.
  const balancer = { site: group('BalancerSite', 'balancer', `The load balancer of ${s.environment}, its door for the site`, nowhere), api: group('BalancerApi', 'balancer', `The load balancer of ${s.environment}, its door for the API`, nowhere) };
  const encrypted = { site: group('BalancerSiteEncrypted', 'balancer', `The load balancer of ${s.environment}, its encrypted door for the site`, nowhere), api: group('BalancerApiEncrypted', 'balancer', `The load balancer of ${s.environment}, its encrypted door for the API`, nowhere) };

  const front = PORTS.front[s.namesOn ? 'encrypted' : 'plain'];
  const door = (id, to, port, from) => new ec2.CfnSecurityGroupIngress(stack, id, { groupId: to.attrGroupId, ipProtocol: 'tcp', fromPort: port, toPort: port, ...from });
  for (const [from, to, port] of DOORS) {
    if (from === 'cloudfront') {
      for (const app of ['site', 'api']) door(`CloudfrontTo${cap(app)}Balancer${s.namesOn ? 'Encrypted' : ''}`, (s.namesOn ? encrypted : balancer)[app], front[app], { sourcePrefixListId: given(stack, 'CloudFrontList'), description: `CloudFront, for ${says[app].toLowerCase().replace('api', 'API')}` });
      continue;
    }
    const source = from === 'balancer' ? balancer[to] : groups[from];
    door(`${cap(from)}To${cap(to)}`, groups[to], port, { sourceSecurityGroupId: source.attrGroupId, description: `${from} to ${to}` });
    // The way back of the same door: the load balancer goes to the site and the API, and nowhere else.
    if (from === 'balancer') new ec2.CfnSecurityGroupEgress(stack, `BalancerOutTo${cap(to)}`, { groupId: source.attrGroupId, ipProtocol: 'tcp', fromPort: port, toPort: port, destinationSecurityGroupId: groups[to].attrGroupId, description: `to ${to}` });
  }

  // ── The database copy's way out to Supabase ────────────────────────────────
  if (s.databaseCopyWayOut) {
    // Outwards only, by the kind of gateway itself: nobody outside can begin a connection through it.
    const six = new ec2.CfnVPCCidrBlock(stack, 'Six', { vpcId: vpc.ref, amazonProvidedIpv6CidrBlock: true });
    const onlyOut = new ec2.CfnEgressOnlyInternetGateway(stack, 'OnlyOut', { vpcId: vpc.ref });
    const ranges = Fn.cidr(Fn.select(0, vpc.attrIpv6CidrBlocks), 2, '64');
    data.forEach(({ id, subnet, table }, i) => {
      new ec2.CfnSubnetCidrBlock(stack, `${id}Six`, { subnetId: subnet.ref, ipv6CidrBlock: Fn.select(i, ranges) }).addResourceDependency(six);
      new ec2.CfnRoute(stack, `${id}Out`, { routeTableId: table.ref, destinationIpv6CidrBlock: '::/0', egressOnlyInternetGatewayId: onlyOut.ref });
    });
    new ec2.CfnSecurityGroupEgress(stack, 'DatabaseToSupabase', { groupId: groups.database.attrGroupId, ipProtocol: 'tcp', fromPort: PORTS.database, toPort: PORTS.database, cidrIpv6: '::/0', description: 'The copy asks Supabase' });
  }

  // For a one-off task that a person starts by hand (README.md). A release reads services.js's own note.
  new CfnOutput(stack, 'OneOffGroup', { value: groups.task.attrGroupId, description: 'The group of a one-off task' });
  new CfnOutput(stack, 'OneOffSubnet', { value: tasks[0].subnet.ref, description: 'The subnet of a one-off task' });

  const refs = (list) => list.map((x) => x.subnet.ref);
  return { vpc: vpc.ref, groups: Object.fromEntries(Object.entries(groups).map(([k, g]) => [k, g.attrGroupId])), balancer: [...Object.values(balancer), ...Object.values(encrypted)].map((g) => g.attrGroupId), tasks: refs(tasks), inside: refs(inside), data: refs(data) };
};
