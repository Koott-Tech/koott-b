/** Holds the finished templates against lists.js, expected.js and rights.js (story 9.1). ../checks/rules.js calls it. */
const { COPY, tasksOf } = require('../lib/parts');
const expected = require('./expected');
const { HOLDS, LISTENS, ONLY_WITH, WAYS } = require('./lists');
const { lets, rights } = require('./rights');

const list = (x) => (x === undefined || x === null ? [] : [].concat(x));
const cap = (w) => w[0].toUpperCase() + w.slice(1);
/** The same text for the same meaning: keys in order, one thing or a list of one. */
const same = (x) => JSON.stringify(x, (k, v) => (Array.isArray(v) ? (v.length === 1 ? v[0] : [...v].sort()) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).filter(([, y]) => y !== undefined).sort(([a], [b]) => (a < b ? -1 : 1))) : v));
/** As it stands, only the keys in order: a list in another order, or one thing instead of a list, is another value. */
const exact = (x) => JSON.stringify(x, (k, v) => (v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1))) : v));
/** Each action on each thing by itself, so that it does not matter how a policy groups them. */
const single = (statements) => new Set(statements.flatMap((s) => list(s.Action).flatMap((a) => list(s.Resource).map((r) => `${s.Effect === 'Deny' ? 'never ' : ''}${a} on ${r}${s.Condition ? ` if ${same(s.Condition)}` : ''}`))));

/** What stands in the parts and around them. */
function insideThem({ world, templates, settings, wrong }) {
  const { resources, of, say } = world;
  const waits = expected.WAITS(settings);
  const differ = (rule, r, has, must, what) => { for (const k of new Set([...Object.keys(has), ...Object.keys(must)])) if (exact(has[k]) !== exact(must[k])) wrong(rule, r, `${what}${k} is not the expected one: ${exact(has[k])}`); };
  if (exact(Object.keys(templates).sort()) !== exact(expected.STACKS(settings).sort())) wrong('kinds', 'the stacks', `are ${Object.keys(templates).join(', ')}`);
  const [asks, tells] = [expected.PARAMETERS(settings), expected.OUTPUTS(settings)];
  for (const [stack, t] of Object.entries(templates)) {
    const part = world.partOf(stack);
    Object.keys(t).filter((k) => !expected.TEMPLATE.includes(k)).forEach((k) => wrong('kinds', stack, `${k} has no place in a template`));
    differ('kinds', stack, t.Conditions || {}, expected.CONDITIONS(settings)[part] || {}, 'the condition ');
    if (Object.keys(t.Rules || {}).some((k) => k !== 'CheckBootstrapVersion')) wrong('kinds', stack, 'has a rule that is not CDK\'s own');
    for (const [id, p] of Object.entries(t.Parameters || {})) {
      const { Type, AllowedPattern, Default, Description, ...more } = p; // eslint-disable-line no-unused-vars
      if (!asks[id] || exact([Type, AllowedPattern, Default].map((x) => x ?? null)) !== exact([0, 1, 2].map((i) => asks[id][i] ?? null)) || Object.keys(more).length) wrong('kinds', `${stack}/${id}`, 'asks for something that is not on the list, or has another value of its own');
    }
    for (const [id, o] of Object.entries(t.Outputs || {})) {
      // What a stack hands to another is always a part of it, or its address: never a text.
      if (o.Export) { if (!/^\{"(Ref|Fn::GetAtt)":/.test(JSON.stringify(o.Value)) || JSON.stringify(o.Value).includes('Secret.')) wrong('kinds', `${stack}/${id}`, 'hands on something that is no part'); } else if (exact(o.Value) !== exact(tells[part]?.[id])) wrong('kinds', `${stack}/${id}`, 'tells something that is not on the list');
    }
  }
  for (const r of resources) {
    Object.keys(r.whole).filter((k) => !expected.PART.includes(k)).forEach((k) => wrong('kinds', r, `${k} has no place on a part`));
    if (same(list(r.whole.DependsOn)) !== same(waits[`${r.part}/${r.id}`] || [])) wrong('kinds', r, `waits for ${list(r.whole.DependsOn).join(', ') || 'nothing'}`);
    const [must, has] = [expected.tags(settings, r.part, r.id, r.type), Array.isArray(r.props.Tags) ? r.props.Tags : []];
    if ((has.length || Object.keys(must).length > 1) && same(has.map((t) => `${t.Key}=${JSON.stringify(t.Value)}`)) !== same(Object.entries(must).map(([k, v]) => `${k}=${JSON.stringify(v)}`))) wrong('kinds', r, 'has other labels than it should');
  }
  const containers = expected.containers(settings);
  for (const r of of('AWS::ECS::TaskDefinition')) {
    const app = r.id.replace(/Definition$/, '').toLowerCase();
    const { Secrets, ...has } = list(r.props.ContainerDefinitions)[0] || {}; // eslint-disable-line no-unused-vars
    differ('tasks', r, say(has, r), containers[app] || {}, 'its container: ');
    if (r.props.NetworkMode !== 'awsvpc' || r.props.Family !== `koott-${settings.environment}-${app}`) wrong('tasks', r, 'is another family, or shares a network');
  }
  const fronts = expected.fronts(settings);
  for (const r of of('AWS::CloudFront::Distribution')) differ('front', r, say(r.props.DistributionConfig, r), fronts[r.id] || {}, '');
  Object.keys(fronts).filter((id) => !of('AWS::CloudFront::Distribution').some((r) => r.id === id)).forEach((id) => wrong('front', id, 'is missing'));
  const values = expected.values(settings);
  for (const r of resources) {
    const must = values[`${r.part}/${r.id}`];
    if (must) { const { Tags, ...has } = r.props; differ('values', r, say(has, r), must, ''); } // eslint-disable-line no-unused-vars
    else if (['AWS::Logs::DeliverySource', 'AWS::Logs::Delivery', 'AWS::Logs::DeliveryDestination', 'AWS::CloudFront::VpcOrigin', 'AWS::CloudFront::CachePolicy', 'AWS::CloudFront::OriginRequestPolicy', 'AWS::CloudFront::OriginAccessControl', 'AWS::SNS::Subscription'].includes(r.type)) wrong('values', r, 'nobody has written down what it should hold');
  }
  Object.keys(values).filter((k) => !resources.some((r) => `${r.part}/${r.id}` === k)).forEach((k) => wrong('values', k, 'is missing'));
  for (const r of of('AWS::CloudWatch::Alarm')) for (const k of ['AlarmActions', 'OKActions']) if (exact(say(r.props[k], r)) !== '["<watch/Alarms>"]') wrong('alarms', r, `${k}: must tell our own topic and nobody else`);
}

function onlyThese({ world, templates, settings, names, wrong }) {
  const { resources, of, say, target } = world;
  const at = (r) => `${r.part}/${r.id}`;

  // ── Kinds of parts, what they are told, and what a stack tells ───────────────
  for (const r of resources) {
    const may = HOLDS[r.part]?.[r.type];
    if (may === undefined || !(ONLY_WITH[r.type]?.(settings) ?? true)) { wrong('kinds', r, `${r.type} is not on the list for the stack ${r.part}`); continue; }
    Object.keys(r.props).filter((p) => p !== 'Tags' && !may.split(' ').includes(p)).forEach((p) => wrong('kinds', r, `${p} of ${r.type} is not on the list`));
  }
  insideThem({ world, templates, settings, wrong });
  if (JSON.stringify(templates).includes('{{resolve:')) wrong('secrets', 'the templates', 'read a secret: it would stand in the open for whoever may look at the stack');

  // ── Rights ───────────────────────────────────────────────────────────────────
  const known = rights(settings, names);
  const read = (r, s) => ({ Effect: s.Effect, Action: s.Action, Resource: list(s.Resource).map((v) => say(v, r)), Condition: s.Condition && say(s.Condition, r) });
  const seen = new Map();
  for (const r of [...of('AWS::IAM::Role'), ...of('AWS::IAM::ManagedPolicy')]) {
    seen.set(at(r), r);
    if (!known[at(r)]) { wrong('roles', r, 'is not a role or a policy of the list'); continue; }
    const said = [...list(r.props.Policies).map((p) => p.PolicyDocument), r.props.PolicyDocument].flatMap((d) => list(d?.Statement));
    if (said.some((s) => s.NotAction || s.NotResource)) wrong('roles', r, 'says what it may not do instead of what it may');
    const [has, may] = [single(said.map((s) => read(r, s))), single(known[at(r)])];
    [...has].filter((x) => !may.has(x)).forEach((x) => wrong('roles', r, `not on its list: ${x}`));
    [...may].filter((x) => !has.has(x)).forEach((x) => wrong('roles', r, `on its list and missing: ${x}`));
  }
  Object.keys(known).filter((k) => !seen.has(k)).forEach((k) => wrong('roles', k, 'is missing'));
  for (const id of ['Prepare', 'Release']) {
    const r = seen.get(`access/${id}`);
    if (r && target(r.props.PermissionsBoundary, r)?.id !== 'ReleaseLimit') wrong('roles', r, 'has no limit above it');
    // What the limit does not hold a role cannot do, whatever stands in the role itself.
    const inside = (x, y) => new RegExp(`^${y.split('*').map((p) => p.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`).test(x) || (y.startsWith('arn:<partition>:logs') && /^<services\/\w+Log>$/.test(x));
    const limit = known['access/ReleaseLimit'].filter((s) => s.Effect === 'Allow');
    for (const s of known[`access/${id}`].filter((x) => x.Effect === 'Allow')) for (const a of list(s.Action)) for (const x of list(s.Resource)) if (!limit.some((l) => list(l.Action).includes(a) && list(l.Resource).some((y) => inside(x, y)))) wrong('roles', `access/${id}`, `the limit above it does not hold ${a} on ${x}`);
  }

  // ── Who is let in by the thing itself ────────────────────────────────────────
  const listed = lets(settings, names);
  const found = (x, r, out = []) => { // anywhere in a part, also in a policy that is written as text
    let v = x;
    if (typeof v === 'string' || v?.['Fn::Join']) { const flat = say(v, r); if (typeof flat !== 'string' || !/"(Not)?Principal"/.test(flat)) return out; try { v = JSON.parse(flat); } catch (_) { v = { Principal: 'a text that cannot be read' }; } }
    if (Array.isArray(v)) v.forEach((y) => found(y, r, out));
    else if (v && typeof v === 'object') { if (v.Principal || v.NotPrincipal) out.push(v); else Object.values(v).forEach((y) => found(y, r, out)); }
    return out;
  };
  const doors = new Set();
  for (const r of resources) {
    const said = found(r.props, r).filter((s) => s.Effect !== 'Deny').map((s) => same(say(s, r)));
    if (said.length) doors.add(at(r));
    const may = list(listed[at(r)]).map(same);
    said.filter((x) => !may.includes(x)).forEach((x) => wrong('who', r, `lets in somebody who is not on its list: ${x}`));
    may.filter((x) => !said.includes(x)).forEach((x) => wrong('who', r, `no longer lets in: ${x}`));
  }
  Object.keys(listed).filter((k) => !doors.has(k)).forEach((k) => wrong('who', k, 'lets nobody in any more'));
  for (const r of of('AWS::IAM::OIDCProvider')) if (r.props.Url !== 'https://token.actions.githubusercontent.com' || same(r.props.ClientIdList) !== '"sts.amazonaws.com"') wrong('who', r, 'takes another sign-in than GitHub\'s for AWS');
  for (const r of of('AWS::SNS::Subscription')) if (r.props.Protocol !== 'email' || !['<given AlarmEmail>', '<given SecondAlarmEmail>'].includes(say(r.props.Endpoint, r))) wrong('who', r, 'tells the alarms to somebody else');
  for (const r of of('AWS::Logs::DeliveryDestination')) if (say(r.props.DestinationResourceArn, r) !== 'arn:<partition>:logs:us-east-1:<account>:log-group:<front-log/Log>') wrong('who', r, 'sends the log of the front somewhere else');

  // ── Subnets and their ways out ───────────────────────────────────────────────
  const kindOf = (r) => /-(tasks|inside|data|exit)-\d$/.exec(list(r?.props.Tags).find((t) => t.Key === 'Name')?.Value)?.[1];
  const ways = WAYS(settings);
  const tables = new Map();
  for (const r of of('AWS::EC2::Subnet')) {
    const kind = kindOf(r);
    if (!kind || r.props.MapPublicIpOnLaunch !== false) wrong('network', r, 'is of no known kind, or gives out public addresses by itself');
    const own = of('AWS::EC2::SubnetRouteTableAssociation').filter((a) => target(a.props.SubnetId, a) === r).map((a) => target(a.props.RouteTableId, a));
    // Without one it gets the network's first table, which nobody here describes.
    if (own.length !== 1 || !own[0] || tables.has(own[0])) { wrong('network', r, 'must have a table of ways of its own'); continue; }
    tables.set(own[0], r);
    const has = of('AWS::EC2::Route').filter((x) => target(x.props.RouteTableId, x) === own[0]).map((x) => `${x.props.DestinationCidrBlock || x.props.DestinationIpv6CidrBlock} ${target(x.props.GatewayId || x.props.NatGatewayId || x.props.EgressOnlyInternetGatewayId, x)?.type}`);
    if (same(has) !== same(ways[kind] || [])) wrong('network', r, `${kind}: its ways out are ${has.join(', ') || 'none'}, and must be ${list(ways[kind]).join(', ') || 'none'}`);
  }
  of('AWS::EC2::Route').filter((x) => !tables.has(target(x.props.RouteTableId, x))).forEach((x) => wrong('network', x, 'belongs to no known subnet'));
  const stand = (r, subnets, kind) => { const k = list(subnets).map((v) => kindOf(target(v, r))); if (!k.length || k.some((x) => x !== kind)) wrong('network', r, `must stand in the subnets for ${kind} only`); };
  of('AWS::RDS::DBSubnetGroup').forEach((r) => stand(r, r.props.SubnetIds, 'data'));
  of('AWS::ElasticLoadBalancingV2::LoadBalancer').forEach((r) => stand(r, r.props.Subnets, 'inside'));
  of('AWS::ECS::Service').forEach((r) => stand(r, r.props.NetworkConfiguration?.AwsvpcConfiguration?.Subnets, 'tasks'));

  // ── The load balancer leads to the site and the API, and nowhere else ────────
  const listens = LISTENS(settings);
  const leads = of('AWS::ElasticLoadBalancingV2::Listener').map((r) => `${r.props.Port} ${list(r.props.DefaultActions).map((a) => (a.Type === 'forward' ? target(a.TargetGroupArn, r)?.id : a.Type)).join()}`);
  if (same(leads) !== same(Object.entries(listens).map(([app, port]) => `${port} ${cap(app)}Targets`))) wrong('balancer', 'its doors', `are ${leads.join(', ')}`);
  for (const r of of('AWS::ElasticLoadBalancingV2::TargetGroup')) if (!Object.keys(listens).some((app) => r.id === `${cap(app)}Targets`)) wrong('balancer', r, 'leads to something else than the site and the API');
  for (const r of of('AWS::ECS::Service')) {
    const behind = list(r.props.LoadBalancers).map((b) => target(b.TargetGroupArn, r)?.id);
    const app = Object.keys(tasksOf(settings)).find((x) => r.id === `${cap(x)}Service`);
    if (same(behind) !== same(listens[app] ? [`${cap(app)}Targets`] : [])) wrong('balancer', r, `stands behind ${behind.join(', ') || 'none'}: only the site and the API may, each behind its own door`);
  }

  // ── What the set-up writes down for a release, and the look at the database copy ─
  const address = settings.wayOut === 'public address' ? 'ENABLED' : 'DISABLED';
  const notes = of('AWS::SSM::Parameter');
  const [subnet, group] = ['<network/Tasks1Subnet>', '<network/TaskGroup>'];
  if (notes.length !== 1 || notes[0].props.Type !== 'String' || notes[0].props.Name !== `/koott/${settings.environment}/release/task-network` || say(notes[0].props.Value, notes[0]) !== `${subnet} ${group} ${address}`) wrong('release', notes[0] || 'services', 'must write down one thing, task-network: subnet, group and public address of a one-off task');
  if (settings.databaseCopy) {
    const looks = of('AWS::Scheduler::Schedule');
    const env = settings.environment;
    if (looks.length !== 2) wrong('copy', 'watch', `starts ${looks.length} things about the database copy, and must start two`);
    for (const [id, command, when, own, rule, code] of [
      ['CopyLook', COPY.command(env), `rate(${COPY.minutes} minutes)`, names.copyLook, 'CopySaidActNow', COPY.actNow], ['CopyEachNight', COPY.compare(env), 'cron(0 22 * * ? *)', names.copyCompare, 'CopySaidSame', COPY.same],
    ]) {
      const look = looks.find((x) => x.id === id);
      const t = look && say(look.props.Target, look);
      const p = t?.EcsParameters;
      const c = (ok, why) => { if (!ok) wrong('copy', look || 'watch', why); };
      c(look?.props.State === 'ENABLED' && look.props.ScheduleExpression === when, `must run copy.js ${command[2]} at ${when}`);
      c(t?.Input === JSON.stringify({ containerOverrides: [{ name: names.containers.task, command }] }), `must run copy.js ${command[2]} and nothing else`);
      c(p?.TaskDefinitionArn === `arn:<partition>:ecs:ap-south-1:<account>:task-definition/${names.task}` && p?.TaskCount === 1, 'must start one, of the newest version of the one-off task');
      c(same(p?.NetworkConfiguration?.AwsvpcConfiguration) === same({ AssignPublicIp: address, SecurityGroups: [group], Subnets: [subnet] }), 'must run in the network of the one-off task');
      c(t?.RoleArn === '<watch/CopyLookRole>' && !p?.EnableExecuteCommand, 'must start with its own small role');
      const told = of('AWS::Events::Rule').find((r) => r.id === rule);
      c(p?.Group === own && same(told?.props.EventPattern?.detail) === same({ group: [own], lastStatus: ['STOPPED'], containers: { exitCode: [code] } }), `nobody notices the exit code ${code}`);
    }
    const c = (ok, why) => { if (!ok) wrong('copy', 'watch', why); };
    c(of('AWS::Logs::MetricFilter').some((f) => f.props.LogGroupName === `/koott/${settings.environment}/task` && JSON.stringify(f.props.MetricTransformations).includes('CopyBehindSeconds')), 'nobody counts how far the copy is behind');
  }
}

module.exports = { onlyThese };
