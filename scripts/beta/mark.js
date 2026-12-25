#!/usr/bin/env node
/**
 * Says once what a database is that was made before migration 0089 or not by us (utils/databaseMark.js).
 *
 *   node scripts/beta/mark.js            what the database at DATABASE_URL says it is; writes nothing
 *   node scripts/beta/mark.js local      it is your own, on this machine
 *   node scripts/beta/mark.js demo       it is the old demo; KOOTT_ENV has to say demo too
 *
 * Staging and production get their word from bootstrap-database.js when they are made. A word that is
 * there is never changed. It cannot see that 127.0.0.1 is a tunnel to somewhere else.
 */
const path = require('path');
const { markSql, throughPg } = require('../../utils/databaseMark');
const settings = require('../../config/env');
const { productionRefusal } = require('../footer/footerData');

async function run({ argv, env, out, Client = require('pg').Client }) {
  const [want, ...more] = argv;
  if (more.length || (want && !['local', 'demo'].includes(want))) { out('Say local or demo, or nothing to look.'); return 1; }
  if (!env.DATABASE_URL) { out('DATABASE_URL is not set.'); return 1; }
  if (want) {
    const refusal = productionRefusal([], env);
    if (refusal) { out(`Refusing: ${refusal} Nothing done.`); return 1; }
    if (want === 'local' && !settings.isLocalStack(env.DATABASE_URL, env)) { out('Refusing: DATABASE_URL is not on this machine. Nothing done.'); return 1; }
    if (want === 'demo' && settings.koottEnv(env) !== 'demo') { out('Refusing: KOOTT_ENV is not demo. Nothing done.'); return 1; }
  }
  const client = new Client({ connectionString: env.DATABASE_URL, application_name: 'koott-mark' });
  try {
    await client.connect();
    const is = await throughPg(client).mark();
    if (is || !want) { out(is ? `This database says that it is ${is}.${want && want !== is ? ' That is not changed.' : ''}` : 'This database does not say what it is.'); return want && is !== want ? 1 : 0; }
    const { rows: [{ name }] } = await client.query('select current_database() as name');
    await client.query(markSql(name, want));
    out(`This database now says that it is ${want}.`);
    return 0;
  } catch (err) {
    out(`Stopped (${err.code || 'no code'}).`);
    return 1;
  } finally {
    await client.end().catch(() => {});
  }
}

module.exports = { run };

if (require.main === module) {
  require('dotenv').config({ path: path.join(__dirname, '..', '..', '.env'), quiet: true });
  run({ argv: process.argv.slice(2), env: process.env, out: (l) => console.log(l) }).then((code) => process.exit(code));
}
