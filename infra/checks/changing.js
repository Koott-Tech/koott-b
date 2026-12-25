/**
 * While a setting changes (story 9.1). CloudFormation makes the new parts of a stack first and takes the
 * old ones away at the end. So for a while a group holds the doors of both. Amazon's list of CloudFront
 * counts as 55 rules and a group holds 60: a group that has it twice stops the change half way.
 */
const { readAll } = require('./read');

const doorsWithTheList = (templates) => {
  const world = readAll(templates);
  return world.of('AWS::EC2::SecurityGroupIngress').filter((r) => r.props.SourcePrefixListId).map((r) => ({ id: r.at, group: world.target(r.props.GroupId, r)?.at, says: JSON.stringify(r.props) }));
};

/** The same for both directions: what is in one position and not, or not the same, in the other. */
function whileChanging(before, after) {
  const [a, b] = [before, after].map(doorsWithTheList);
  // A door that stays as it is counts once. One whose port changes is replaced: the new one comes first.
  const both = [...a, ...b.filter((y) => !a.some((x) => x.id === y.id && x.says === y.says))];
  return [...new Set(both.map((x) => x.group))].filter((g) => both.filter((x) => x.group === g).length > 1).map((g) => `while the names are switched, ${g} holds the list of CloudFront twice`);
}

/**
 * The web addresses are switched on when the database is already filled. So nothing that holds data, a key
 * or a right may be another afterwards: only the doors, the load balancer's two listeners and CloudFront.
 */
const MAY_CHANGE = /^koott-\w+-(network\/CloudfrontTo(Site|Api)Balancer(Encrypted)?|services\/(Site|Api)Door|front\/(Site|Api|Media|Lead)Front|front\/(Site|Api)Way(Encrypted)?|front\/Lead)$/;
const partsIn = (templates) => new Map(Object.entries(templates).flatMap(([s, t]) => Object.entries(t.Resources).map(([id, r]) => [`${s}/${id}`, JSON.stringify(r)])));

/** Every part that differs: { at, how: 'new' | 'gone' | 'changed' }. What `cdk diff` would show, without an account. */
function differs(before, after) {
  const [a, b] = [before, after].map(partsIn);
  return [
    ...[...b].filter(([at, r]) => a.get(at) !== r).map(([at]) => ({ at, how: a.has(at) ? 'changed' : 'new' })),
    ...[...a.keys()].filter((at) => !b.has(at)).map((at) => ({ at, how: 'gone' })),
  ];
}
const namesOnlyTouch = (before, after) => differs(before, after).filter((d) => !MAY_CHANGE.test(d.at)).map((d) => `switching the names makes ${d.at} ${d.how}, which is more than the doors and CloudFront`);

module.exports = { differs, namesOnlyTouch, whileChanging };
