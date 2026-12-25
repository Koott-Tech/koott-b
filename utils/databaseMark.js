/**
 * What a database says it is (parallel AWS story 10.2, criterion 6). KOOTT_ENV says what somebody
 * typed; this says what the database itself was made as, so that made-up rows never go into
 * production because of a wrong setting.
 *
 *   markSql(name, environment)     the statement that writes the word (bootstrap-database.js, beta/mark.js)
 *   throughApi(supabaseAdmin)      asks over the database API, the way the seed scripts write
 *   throughPg(client)              asks over a Postgres connection
 *     each: { mark(), people({ unknownToo }) }
 *   whyNot(ask, { KOOTT_ENV })     why this database may not be filled or emptied, or null
 *
 * The rules:
 *   - it says production: never
 *   - it says something else than KOOTT_ENV: no
 *   - it says nothing (older than the word, or not made by us) and holds people who are not made up:
 *     it counts as production
 *   - staging: not either when somebody in it has a real address, whatever it says
 * Made up is an address that ends in .invalid, which can never receive mail. No answer holds one.
 */
const ENVIRONMENTS = Object.freeze(['local', 'demo', 'staging', 'production']);
const PREFIX = 'koott environment: ';
/** Where people are, each with its address in the column email. */
const PEOPLE = Object.freeze(['users', 'clients', 'psychologists']);

function markSql(name, environment) {
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(name) || !ENVIRONMENTS.includes(environment)) throw new Error('a database is marked as local, demo, staging or production');
  return `comment on database ${name} is '${PREFIX}${environment}'`;
}
const markIn = (comment) => ENVIRONMENTS.find((e) => comment === `${PREFIX}${e}`) || null;

/** An error of the database, by its code only: a message can hold a value. */
const unread = (what, error) => new Error(`${what} could not be read (${error.code || 'no answer'})`);

function throughApi(sb) {
  return {
    async mark() {
      const { data, error } = await sb.rpc('database_environment');
      if (!error) return ENVIRONMENTS.includes(data) ? data : null;
      if (['PGRST202', '42883'].includes(error.code)) return null; // before migration 0089
      throw unread('what the database is', error);
    },
    async people({ unknownToo }) {
      let n = 0;
      for (const table of PEOPLE) {
        const all = sb.from(table).select('id', { count: 'exact', head: false }).limit(1);
        const { count, error } = await (unknownToo ? all.or('email.is.null,email.not.ilike.*.invalid') : all.not('email', 'ilike', '%.invalid'));
        if (error && !['PGRST205', '42P01'].includes(error.code)) throw unread(`the table ${table}`, error); // no such table: nobody in it
        n += error ? 0 : count || 0;
      }
      return n;
    },
  };
}

function throughPg(client) {
  return {
    async mark() {
      const { rows } = await client.query("select shobj_description(oid, 'pg_database') as said from pg_database where datname = current_database()");
      return markIn(rows[0]?.said);
    },
    async people({ unknownToo }) {
      let n = 0;
      for (const table of PEOPLE) {
        const { rows: [{ there }] } = await client.query('select to_regclass($1) is not null as there', [`public.${table}`]);
        if (there) n += Number((await client.query(`select count(*) as n from public.${table} where ${unknownToo ? 'email is null or ' : ''}email not ilike '%.invalid'`)).rows[0].n);
      }
      return n;
    },
  };
}

async function whyNot(ask, source) {
  const named = String(source.KOOTT_ENV || '').trim().toLowerCase();
  const mark = await ask.mark();
  if (mark === 'production') return 'This database says that it is production.';
  if (mark && named && mark !== named) return `This database says that it is ${mark}, and KOOTT_ENV is ${named}.`;
  if (!mark) {
    if (!await ask.people({ unknownToo: true })) return null;
    return 'This database does not say what it is and holds people who are not made up, so it counts as production. If it is your own on this machine, say so once: node scripts/beta/mark.js local.';
  }
  if (mark === 'staging' && await ask.people({ unknownToo: false })) return 'Somebody in this database has an address that does not end in .invalid. Staging holds made-up people only.';
  return null;
}

module.exports = { ENVIRONMENTS, PEOPLE, markSql, markIn, throughApi, throughPg, whyNot };
