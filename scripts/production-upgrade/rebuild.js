#!/usr/bin/env node
/**
 * Production's structure, empty, in a database that has nothing yet (story 2.4, criterion 1).
 *
 *   DATABASE_URL=… node scripts/production-upgrade/rebuild.js [--allow-production]
 *
 * The first of three steps that prepare the database production's rows are copied into:
 *   scripts/bootstrap-database.js        roles, the database and its sort order (once per server)
 *   scripts/production-upgrade/rebuild.js
 *   scripts/production-upgrade/upgrade.js
 *   scripts/migrate.js
 *
 * Everything comes from production.json: tables, columns in production's order, types, required
 * settings, production's own defaults, keys, checks, links, indexes, and row security on with no
 * policies. It then reads the database back and keeps it only when it is the same, apart from
 * SUPABASE_ONLY (structure.js). A default production did not show is taken as none, and named.
 *
 * It refuses a database that has any table, one that says it is another than KOOTT_ENV, and one that sorts differently from production: the
 * sort order is set when a database is made and cannot be changed (DB_ICU_LOCALE in
 * scripts/bootstrap-database.js).
 */
const { runCommand, anotherDatabase, whole, start } = require('./command');
const { loadProduction, readStructure, readColumn, unlike, withAssumedDefaults, SUPABASE_ONLY } = require('./structure');

const q = (name) => `"${name.replace(/"/g, '""')}"`;

/** 'clients: clients_pkey PRIMARY KEY (id)' → { table, name, definition }. */
function readRule(text) {
  const [, table, name, definition] = /^(\S+): (\S+) (.+)$/.exec(text);
  return { table, name, definition };
}

/** The statements that make the structure, links last. */
function statements(production) {
  const defaults = new Map(production.defaults.map((d) => [`${d.table}.${d.column}`, d.default]));
  const rules = production.constraints.map(readRule);
  const backed = new Set(rules.filter((r) => /^(PRIMARY KEY|UNIQUE)/.test(r.definition)).map((r) => r.name));
  const add = (r) => `alter table public.${q(r.table)} add constraint ${q(r.name)} ${r.definition}`;
  const isLink = (r) => r.definition.startsWith('FOREIGN KEY');
  return [
    'create extension if not exists pg_trgm with schema extensions',
    ...production.tables.map((t) => `create table public.${q(t.name)} (${t.columns.map((text) => {
      const c = readColumn(text);
      const value = defaults.get(`${t.name}.${c.name}`);
      return `${q(c.name)} ${c.type}${value === undefined ? '' : ` default ${value}`}${c.required ? ' not null' : ''}`;
    }).join(', ')})`),
    ...rules.filter((r) => !isLink(r)).map(add),
    ...rules.filter(isLink).map(add),
    ...production.indexes.filter((i) => !backed.has(/ INDEX (\S+) ON /.exec(i)[1])),
    ...production.tables.filter((t) => t.rls).map((t) => `alter table public.${q(t.name)} enable row level security`),
  ];
}

const sorts = (s) => `${s.provider === 'i' ? 'ICU ' : ''}${s.locale}, ${s.encoding}`;

async function run(options) {
  const { out } = options;
  const { production, assumed } = withAssumedDefaults(options.production || loadProduction());
  return runCommand({ ...options, name: 'rebuild' }, (client) => whole(client, async () => {
    const other = await anotherDatabase(client, options.env);
    if (other) { out(`Refusing: ${other}. Nothing was changed.`); return 1; }
    const before = await readStructure(client);
    if (before.tables.length) {
      out(`Refusing: this database already has ${before.tables.length} table(s), such as ${before.tables[0].name}. Nothing was changed.`);
      return 1;
    }
    if (sorts(before.sort_order) !== sorts(production.sort_order)) {
      out(`Refusing: this database sorts by ${sorts(before.sort_order)}, production by ${sorts(production.sort_order)}. Make it again with scripts/bootstrap-database.js. Nothing was changed.`);
      return 1;
    }
    for (const sql of statements(production)) await client.query(sql);
    const wrong = unlike(production, await readStructure(client));
    if (wrong.length) throw new Error(`the rebuilt structure is not production's, so nothing was kept:\n  ${wrong.join('\n  ')}`);
    out(`Rebuilt ${production.tables.length} tables, empty, the same as production's.`);
    SUPABASE_ONLY.forEach((s) => out(`  left out, ${s.part}: ${s.what} (${s.why})`));
    assumed.forEach((c) => out(`  assumed: ${c} has no default here; production has one that was not shown. Read it at the switch.`));
    return 0;
  }));
}

module.exports = { run, statements, readRule };

if (require.main === module) start(run);
