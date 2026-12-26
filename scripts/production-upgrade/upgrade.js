#!/usr/bin/env node
/**
 * Makes production's empty structure into the one supabase/migrations/ expects (story 2.4,
 * criterion 2). Run scripts/migrate.js after it.
 *
 *   DATABASE_URL=… node scripts/production-upgrade/upgrade.js [--allow-production]
 *
 * It runs upgrade.sql, all of it or nothing, and only on a database that is exactly production's
 * structure (production.json) and holds no row; otherwise it says what differs or which tables
 * have rows, and changes nothing. The same when the database says it is another than KOOTT_ENV. A second run says that it was done and changes nothing.
 *
 * It leaves one mark, the table production_upgrade.state with the names of production's tables, outside the public schema so the API
 * never offers it. scripts/migrate.js starts on a database with tables only when the mark is
 * there, and 0067 does its work only then.
 */
const fs = require('fs');
const path = require('path');
const { runCommand, anotherDatabase, whole, start, isUpgraded, MARKER } = require('./command');
const { loadProduction, readStructure, unlike, withAssumedDefaults } = require('./structure');

const UPGRADE_FILE = path.join(__dirname, 'upgrade.sql');
const [MARKER_SCHEMA] = MARKER.split('.');
const markSql = (tables) => `
create schema ${MARKER_SCHEMA};
create table ${MARKER} (only_row boolean primary key default true check (only_row), upgraded_at timestamptz not null default now(), tables text[] not null);
insert into ${MARKER} (tables) values ('{${tables.map((t) => t.name).join(',')}}');
comment on table ${MARKER} is 'This database started as production''s structure (scripts/production-upgrade, story 2.4).';`;

async function tablesWithRows(client, tables) {
  if (!tables.length) return [];
  const { rows: [found] } = await client.query(`select ${tables.map((t, i) => `exists (select 1 from public."${t.name}") as t${i}`).join(', ')}`);
  return tables.filter((t, i) => found[`t${i}`]).map((t) => t.name);
}

async function run(options) {
  const { out } = options;
  const { production } = withAssumedDefaults(options.production || loadProduction());
  const sql = options.sql || fs.readFileSync(UPGRADE_FILE, 'utf8');
  return runCommand({ ...options, name: 'upgrade' }, (client) => whole(client, async () => {
    const other = await anotherDatabase(client, options.env);
    if (other) { out(`Refusing: ${other}. Nothing was changed.`); return 1; }
    if (await isUpgraded(client)) {
      out('Already upgraded. Nothing was changed.');
      return 0;
    }
    const found = await readStructure(client);
    const wrong = unlike(production, found);
    if (wrong.length) {
      out(`Refusing: this database is not production's structure (${wrong.length} difference(s)). Nothing was changed.`);
      wrong.slice(0, 50).forEach((line) => out(`  ${line}`));
      return 1;
    }
    // Nobody may add a row between this look and the end of the upgrade.
    await client.query(`lock table ${found.tables.map((t) => `public."${t.name}"`).join(', ')} in access exclusive mode`);
    const filled = await tablesWithRows(client, found.tables);
    if (filled.length) {
      out(`Refusing: ${filled.length} table(s) already hold rows: ${filled.join(', ')}. Nothing was changed.`);
      return 1;
    }
    await client.query(sql);
    await client.query(markSql(production.tables));
    out("Upgraded production's empty structure. Next: node scripts/migrate.js");
    return 0;
  }));
}

module.exports = { run, UPGRADE_FILE };

if (require.main === module) start(run);
