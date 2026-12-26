#!/usr/bin/env node
/**
 * Is every difference between production's structure and the new one answered, and is each answer
 * what the upgraded database really does? (story 2.4, criteria 3 and 4)
 *
 *   DATABASE_URL=… node scripts/production-upgrade/check.js [--allow-production]
 *       an upgraded and migrated database, against production.json and answers.js
 *   FRESH_DATABASE_URL=… DATABASE_URL=… node scripts/production-upgrade/check.js
 *       also against a database made by the migrations alone. This is the full check: only it
 *       notices an answer that no longer matches a difference
 *   PRODUCTION_STRUCTURE=<file>  a newer file, made by structure.js, in place of production.json
 *
 * With FRESH_DATABASE_URL it also compares what each thing does, in Postgres's own words, with the
 * migrations' database (structure.js, definitions): who may read or change every table, column,
 * sequence and function; each policy whole; what a trigger fires on; what a function's body is;
 * rewrite rules; tables that are not logged; indexes that are not valid. A table only production
 * has must have the rights and the policy the new system's tables have. Without it none of this is
 * looked at, and the last line says so.
 *
 * Not looked at, with or without it: the order of the columns, a table's replica identity, a
 * column's own sort order, whether a link was checked against the rows already there, and names of
 * rules and indexes (facts.js).
 *
 * Not while the return feed exists (scripts/database-copy/back.js mark to end): its own triggers would be named.
 *
 * It reads structures only, never a row. Exit code: 0 all answered and true, 1 something is not.
 *
 * What fails, whatever answers.js says:
 *   the sort order is not production's
 *   a number column both sides have is not exactly production's type (an amount would be rounded)
 *
 * What needs no answer, so that a later migration needs none: what only the migrations have and no
 * copied row can meet. That is a table; a column that may be empty or has a default; a rule or link
 * on at least one such column; an index that is only for speed; a trigger, which does not run for a
 * copied row; a function; the service role's policies.
 */
const { runCommand, start } = require('./command');
const { loadProduction, readColumn, readStructure, withAssumedDefaults } = require('./structure');
const { factsOf, lineOf, tableOf, namesColumn, NONE } = require('./facts');
const { GROUPS, ONLY_WHEN_UPGRADED, NOT_COPIED, GATE } = require('./answers');
const { newColumnProblems } = require('./newColumns');

const ANSWERS = Object.freeze(['same meaning', 'accepted as it arrives', 'converted', 'kept but not used', 'not copied', 'rule left off until the switch']);
const EXTRA = /^(index|trigger|function|policy) /;
const SERVICE_ROLE = /^policy (\S+): service_role_all ALL \{service_role\} true$/;
const NOT_COMPARED = 'NOT CHECKED without FRESH_DATABASE_URL: rights, the whole of each policy, what triggers fire on, function bodies, rewrite rules, tables that are not logged, and answers that match no difference';
const facet = (key) => /^(type|required|default) (.+)$/.exec(key);

/** Every difference that needs an answer, as [key, line]; `auto` are the ones that need none. */
function differences(production, fresh) {
  const [p, m] = [factsOf(production), factsOf(fresh)];
  const found = [];
  const describe = (facts, key) => (key.startsWith('column ') && facts.has(key)
    ? [facts.get(key.replace('column', 'type')), facts.get(key.replace('column', 'required')) === 'yes' ? 'not null' : null,
      facts.get(key.replace('column', 'default')) === NONE ? null : `default ${facts.get(key.replace('column', 'default'))}`].filter(Boolean).join(' ')
    : facts.get(key));
  for (const key of new Set([...p.keys(), ...m.keys()])) {
    if (p.get(key) === m.get(key)) continue;
    const table = tableOf(key);
    const has = (facts) => facts.has(`table ${table}`);
    if (table && !key.startsWith('table ') && !(has(p) && has(m))) continue; // said once, by its table
    const f = facet(key);
    if (f && !(p.has(key) && m.has(key))) { // said once, by its column
      if (!m.has(key) || f[1] !== 'required' || m.get(key) === 'no' || m.get(`default ${f[2]}`) !== NONE) continue;
    } else if (!p.has(key)) {
      if (key.startsWith('table ') || key.startsWith('column ') || EXTRA.test(key)) continue;
      const added = [...m.keys()].filter((k) => k.startsWith(`column ${table}.`) && !p.has(k)).map((k) => k.slice(`column ${table}.`.length));
      if (added.some((c) => namesColumn(key, c))) continue;
    } else if (!m.has(key) && EXTRA.test(key)) continue;
    found.push([key, lineOf(key, describe(p, key), describe(m, key))]);
  }
  return found;
}

/**
 * What each thing does here and in the migrations' database: every line that is not the same.
 * A table only production has must be as the new system's tables are: what most of them have.
 */
function definitionProblems(upgraded, fresh, onlyWhenUpgraded) {
  const [here, there] = [upgraded.definitions, fresh.definitions];
  if (!here || !there) return ['the definitions were not read'];
  const wanted = new Map(Object.entries(there));
  const usual = (pattern) => {
    const counts = new Map();
    Object.entries(there).filter(([k]) => pattern.test(k)).forEach(([, v]) => counts.set(v, (counts.get(v) || 0) + 1));
    return [...counts].sort((a, b) => b[1] - a[1])[0]?.[0];
  };
  const known = new Set(fresh.tables.map((t) => t.name));
  const usualFor = { 'rights table': usual(/^rights table /), 'kept table': usual(/^kept table /) };
  const policy = usual(/^policy \S+: service_role_all$/);
  for (const { name } of upgraded.tables.filter((t) => !known.has(t.name))) {
    Object.entries(usualFor).forEach(([k, v]) => wanted.set(`${k} ${name}`, v));
    if (policy) wanted.set(`policy ${name}: service_role_all`, policy);
  }
  for (const { definitions } of Object.values(onlyWhenUpgraded)) Object.entries(definitions || {}).forEach(([k, v]) => wanted.set(k, v));
  return [...new Set([...wanted.keys(), ...Object.keys(here)])].filter((k) => wanted.get(k) !== here[k])
    .map((k) => `not as the migrations make it: ${k} should be ${wanted.get(k) ?? NONE}, and is ${here[k] ?? NONE}`);
}

/**
 * While the database copy runs, 0077's trigger is on in every copied table instead of off. All on
 * is as right as all off, so it is read as off; on in some and off in others stays a problem.
 */
function gateAsLeft(structure) {
  const at = (t) => new RegExp(`^\\S+: ${GATE}( enabled=D)?$`).exec(t);
  const gates = structure.triggers.filter(at);
  if (!gates.length || gates.some((t) => at(t)[1])) return structure;
  return {
    ...structure,
    triggers: structure.triggers.map((t) => (at(t) ? `${t} enabled=D` : t)),
    definitions: structure.definitions && Object.fromEntries(Object.entries(structure.definitions).map(([k, v]) => [k, new RegExp(`^trigger \\S+: ${GATE}$`).test(k) ? `${v} enabled=D` : v])),
  };
}

/**
 * Everything wrong, in words; [] when nothing is.
 * @param {object} production  production's structure, no hidden defaults
 * @param {object} upgraded    production's structure after upgrade.js and the migrations
 * @param {object} [fresh]     a database made by the migrations alone
 */
function check({ production, upgraded: asRead, fresh, groups = GROUPS, onlyWhenUpgraded = ONLY_WHEN_UPGRADED }) {
  const upgraded = gateAsLeft(asRead);
  const problems = [];
  const other = fresh || upgraded;
  const [p, u, m] = [production, upgraded, other].map(factsOf);
  const answers = new Map();
  for (const group of groups) {
    if (!ANSWERS.includes(group.answer)) problems.push(`answers.js: "${group.answer}" is not one of the answers`);
    if (!group.why) problems.push(`answers.js: an answer without a reason (${group.differences[0]})`);
    group.differences.forEach((line) => {
      if (answers.has(line)) problems.push(`answered twice: ${line}`);
      if (group.answer === 'not copied' && !line.startsWith('table ')) problems.push(`"not copied" is for a whole table only: ${line}`);
      answers.set(line, group);
    });
  }

  if (u.get('sort order') !== p.get('sort order')) problems.push(`sort order: production has ${p.get('sort order')}, this database ${u.get('sort order')}`);
  if (m.get('sort order') !== p.get('sort order') && fresh) problems.push(`sort order: production has ${p.get('sort order')}, the migrations' database ${m.get('sort order')}`);
  for (const [key, type] of p) {
    if (!key.startsWith('type ') || !/^numeric/.test(type)) continue;
    for (const [who, facts] of [['this database', u], ["the migrations' database", m]]) {
      if (facts.has(key) && facts.get(key) !== type && !(facts === m && !fresh)) problems.push(`amount: ${key.slice(5)} is ${type} in production and ${facts.get(key)} in ${who}`);
    }
  }

  const answered = new Map();
  for (const [key, line] of differences(production, other)) {
    if (answers.has(line)) answered.set(key, answers.get(line));
    else problems.push(`no answer: ${line}`);
  }
  if (fresh) {
    const real = new Set(differences(production, fresh).map(([, line]) => line));
    [...answers.keys()].filter((line) => !real.has(line)).forEach((line) => problems.push(`an answer matches no difference: ${line}`));
  }

  // Is the upgraded database what the answers say?
  const rulesOff = [];
  for (const key of new Set([...p.keys(), ...u.keys(), ...(fresh ? m.keys() : []), ...Object.keys(onlyWhenUpgraded)])) {
    const [inP, inU, inM] = [p, u, m].map((f) => f.get(key));
    const group = answered.get(key);
    if (group && group.answer.startsWith('rule left off')) {
      if (inU === undefined) rulesOff.push(key);
      else if (inU !== inM) problems.push(`not as answered: ${lineOf(key, inM, inU)}`);
      continue;
    }
    if (key in onlyWhenUpgraded) {
      if (inU !== onlyWhenUpgraded[key].here) problems.push(`not as answered: ${key} should be ${onlyWhenUpgraded[key].here ?? NONE} here, and is ${inU ?? NONE}`);
      continue;
    }
    // migrate.js gives every table the service role's policy, those only production has too.
    // definitionProblems looks for it there.
    const everyTable = SERVICE_ROLE.exec(key);
    if (everyTable && !m.has(`table ${everyTable[1]}`)) continue;
    const from = group ? group.here : (inM === undefined ? 'production' : 'new');
    const wanted = { production: inP, new: inM }[from] ?? (['production', 'new'].includes(from) ? undefined : from);
    if (inU !== wanted) problems.push(`not as answered: ${key} should be ${wanted ?? NONE} here, and is ${inU ?? NONE}`);
  }
  if (fresh) problems.push(...definitionProblems(upgraded, fresh, onlyWhenUpgraded));
  return { problems, rulesOff, answered: answers.size };
}

/** The tables the copy sends, for stories 2.1 and 2.2: all of production's but NOT_COPIED. */
const copiedTables = (production = loadProduction()) => production.tables.map((t) => t.name).filter((t) => !(t in NOT_COPIED));

/** What only the new structure has on the copied tables, against newColumns.js. */
function newColumns(production, structure) {
  const theirs = new Map(production.tables.map((t) => [t.name, t.columns.map((c) => readColumn(c).name)]));
  const copied = new Set(copiedTables(production));
  return newColumnProblems(
    structure.tables.filter((t) => copied.has(t.name)).flatMap((t) => t.columns.map((c) => readColumn(c).name).filter((c) => !theirs.get(t.name).includes(c)).map((c) => `${t.name}.${c}`)),
    Object.fromEntries(structure.defaults.map((d) => [`${d.table}.${d.column}`, d.default])),
  );
}

async function run(options) {
  const { env, out } = options;
  const structureFrom = (url, what) => {
    let structure;
    return runCommand({ ...options, env: { ...env, DATABASE_URL: url }, name: 'structure-check' }, async (client) => {
      structure = await readStructure(client);
      out(`  read ${structure.tables.length} tables (${what})`);
      return 0;
    }).then((code) => (code ? null : structure));
  };
  const { production, assumed } = withAssumedDefaults(options.production || loadProduction(env.PRODUCTION_STRUCTURE || undefined));
  const upgraded = await structureFrom(env.DATABASE_URL, 'upgraded');
  if (!upgraded) return 1;
  const fresh = env.FRESH_DATABASE_URL ? await structureFrom(env.FRESH_DATABASE_URL, 'made by the migrations alone') : undefined;
  if (fresh === null) return 1;
  const { problems, rulesOff, answered } = check({ production, upgraded, fresh });
  problems.push(...newColumns(production, upgraded));
  problems.forEach((line) => out(line));
  assumed.forEach((c) => out(`assumed: production's default of ${c} was not shown and is taken as none`));
  out(`${problems.length ? `${problems.length} problem(s).` : `All ${answered} differences are answered; ${rulesOff.length} rule(s) off.`}${fresh ? '' : ` ${NOT_COMPARED}.`}`);
  return problems.length ? 1 : 0;
}

module.exports = { check, newColumns, differences, copiedTables, run, ANSWERS };

if (require.main === module) start(run);
