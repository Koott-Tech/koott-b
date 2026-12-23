/**
 * A database's structure as plain text, read from Postgres's own catalogue and never from a row
 * (story 2.4). The same words production's structure was read with, so the two can be compared
 * line by line.
 *
 *   readStructure(client)            a database's structure, public schema
 *   loadProduction(file?)            production's, from production.json beside this file
 *   trim(structure, defaults)        production.json's content, from the two files the user saved
 *   production.json is made by       node scripts/production-upgrade/structure.js <prod-structure.json> <prod-defaults.json>
 *
 * One shape for all three:
 *   { sort_order: { provider, locale, encoding },
 *     tables:      [{ name, rls, columns: ['id uuid not null', …] }],
 *     defaults:    [{ table, column, default }],
 *     constraints: ['clients: clients_pkey PRIMARY KEY (id)', …],
 *     indexes:     ['CREATE UNIQUE INDEX …', …],
 *     policies, triggers, functions: [text],
 *     definitions: { key: text } }   only from readStructure; production.json has none
 *
 * definitions say what each thing does, in Postgres's own words. They are for comparing two
 * databases made here (check.js), not for comparing with production.
 */
const fs = require('fs');
const path = require('path');

const PRODUCTION_FILE = path.join(__dirname, 'production.json');

const STRUCTURE_SQL = `
select jsonb_build_object(
  'sort_order', (select jsonb_build_object('provider', datlocprovider, 'locale', coalesce(datlocale, datcollate), 'encoding', pg_encoding_to_char(encoding))
                 from pg_database where datname = current_database()),
  'tables', (select coalesce(jsonb_agg(jsonb_build_object('name', c.relname, 'rls', c.relrowsecurity,
      'columns', (select coalesce(jsonb_agg(a.attname || ' ' || format_type(a.atttypid, a.atttypmod)
                    || case when a.attnotnull then ' not null' else '' end
                    || case when a.attidentity <> '' then ' identity' else '' end
                    || case when a.attgenerated <> '' then ' generated' else '' end order by a.attnum), '[]')
                  from pg_attribute a where a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped)) order by c.relname), '[]')
    from pg_class c where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p') and c.relname <> 'schema_migrations'),
  'defaults', (select coalesce(jsonb_agg(jsonb_build_object('table', c.relname, 'column', a.attname, 'default', pg_get_expr(d.adbin, d.adrelid)) order by c.relname, a.attnum), '[]')
    from pg_attrdef d join pg_class c on c.oid = d.adrelid join pg_attribute a on a.attrelid = d.adrelid and a.attnum = d.adnum
    where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p') and a.attgenerated = '' and c.relname <> 'schema_migrations'),
  'constraints', (select coalesce(jsonb_agg(c.relname || ': ' || conname || ' ' || pg_get_constraintdef(k.oid) order by c.relname, conname), '[]')
    from pg_constraint k join pg_class c on c.oid = k.conrelid
    where connamespace = 'public'::regnamespace and contype not in ('n', 't') and c.relname <> 'schema_migrations'),
  'indexes', (select coalesce(jsonb_agg(indexdef order by indexname), '[]') from pg_indexes where schemaname = 'public' and tablename <> 'schema_migrations'),
  'policies', (select coalesce(jsonb_agg(tablename || ': ' || policyname || ' ' || cmd || ' ' || roles::text || ' ' || coalesce(qual, '') order by tablename, policyname), '[]')
    from pg_policies where schemaname = 'public' and tablename <> 'schema_migrations'),
  'triggers', (select coalesce(jsonb_agg(c.relname || ': ' || tgname || case tgenabled when 'O' then '' else ' enabled=' || tgenabled::text end order by c.relname, tgname), '[]')
    from pg_trigger t join pg_class c on c.oid = t.tgrelid where not tgisinternal and c.relnamespace = 'public'::regnamespace),
  'functions', (select coalesce(jsonb_agg(p.oid::regprocedure::text order by p.oid::regprocedure::text), '[]')
    from pg_proc p where p.pronamespace = 'public'::regnamespace
      and not exists (select 1 from pg_depend d where d.objid = p.oid and d.classid = 'pg_proc'::regclass and d.deptype = 'e'))
) as structure`;

/** Who may do what, on one thing: every role that has a right, the owner as `owner`. */
const rights = (acl, kind, owner) => `(select coalesce(string_agg(who || '=' || what, ' ' order by who, what), 'nobody') from (
    select case when a.grantee = ${owner} then 'owner' when a.grantee = 0 then 'public' else pg_get_userbyid(a.grantee) end as who,
      a.privilege_type || case when a.is_grantable then '*' else '' end as what
    from aclexplode(coalesce(${acl}, acldefault('${kind}', ${owner}))) a) r)`;
const holder = (owner) => `case when ${owner} = (select datdba from pg_database where datname = current_database()) then 'the database''s owner' else pg_get_userbyid(${owner}) end`;
const OURS = "n.nspname = 'public' and c.relname <> 'schema_migrations'";
const NOT_AN_EXTENSIONS = "not exists (select 1 from pg_depend d where d.objid = p.oid and d.classid = 'pg_proc'::regclass and d.deptype = 'e')";

const DEFINITIONS_SQL = `
select 'rights table ' || c.relname as key, ${holder('c.relowner')} || ': ' || ${rights('c.relacl', 'r', 'c.relowner')} as value
  from pg_class c join pg_namespace n on n.oid = c.relnamespace where ${OURS} and c.relkind in ('r', 'p', 'v', 'm', 'f')
union all select 'rights sequence ' || c.relname, ${holder('c.relowner')} || ': ' || ${rights('c.relacl', 's', 'c.relowner')}
  from pg_class c join pg_namespace n on n.oid = c.relnamespace where ${OURS} and c.relkind = 'S'
union all select 'rights column ' || c.relname || '.' || a.attname, ${rights('a.attacl', 'c', 'c.relowner')}
  from pg_attribute a join pg_class c on c.oid = a.attrelid join pg_namespace n on n.oid = c.relnamespace where ${OURS} and a.attnum > 0 and not a.attisdropped and a.attacl is not null
union all select 'rights function ' || p.oid::regprocedure, ${holder('p.proowner')} || ': ' || ${rights('p.proacl', 'f', 'p.proowner')}
  from pg_proc p where p.pronamespace = 'public'::regnamespace and ${NOT_AN_EXTENSIONS}
union all select 'rights schema ' || n.nspname, ${rights('n.nspacl', 'n', 'n.nspowner')} from pg_namespace n where n.nspname in ('public', 'extensions')
union all select 'rights new ' || defaclobjtype::text || ' of ' || case when d.defaclrole = (select datdba from pg_database where datname = current_database()) then 'the database''s owner' else pg_get_userbyid(d.defaclrole) end
    || ' in ' || coalesce(n.nspname, 'any schema'), ${rights('d.defaclacl', 'r', 'd.defaclrole')}
  from pg_default_acl d left join pg_namespace n on n.oid = d.defaclnamespace where coalesce(n.nspname, 'public') = 'public'
union all select 'kept table ' || c.relname, concat_ws(', ', case c.relkind when 'r' then 'table' else 'kind ' || c.relkind::text end,
    case c.relpersistence when 'p' then 'logged' else 'not logged (' || c.relpersistence::text || ')' end,
    'row security ' || case when c.relrowsecurity then 'on' else 'off' end || case when c.relforcerowsecurity then ', for the owner too' else '' end, array_to_string(c.reloptions, ' '))
  from pg_class c join pg_namespace n on n.oid = c.relnamespace where ${OURS} and c.relkind in ('r', 'p', 'v', 'm', 'f')
union all select 'policy ' || tablename || ': ' || policyname, concat_ws(' ', permissive, cmd, roles::text, 'using', coalesce(qual, '-'), 'check', coalesce(with_check, '-'))
  from pg_policies where schemaname = 'public' and tablename <> 'schema_migrations'
union all select 'trigger ' || c.relname || ': ' || t.tgname, pg_get_triggerdef(t.oid) || case t.tgenabled when 'O' then '' else ' enabled=' || t.tgenabled::text end
  from pg_trigger t join pg_class c on c.oid = t.tgrelid join pg_namespace n on n.oid = c.relnamespace where ${OURS} and not t.tgisinternal
union all select 'function ' || p.oid::regprocedure, case when p.prokind = 'a' then 'aggregate' else md5(pg_get_functiondef(p.oid)) end
  from pg_proc p where p.pronamespace = 'public'::regnamespace and ${NOT_AN_EXTENSIONS}
union all select 'rewrite rule ' || c.relname || ': ' || r.rulename, pg_get_ruledef(r.oid) || ' ' || r.ev_enabled::text
  from pg_rewrite r join pg_class c on c.oid = r.ev_class join pg_namespace n on n.oid = c.relnamespace where ${OURS}
union all select 'broken index ' || c.relname, 'not valid'
  from pg_index i join pg_class c on c.oid = i.indexrelid join pg_namespace n on n.oid = c.relnamespace where ${OURS} and not (i.indisvalid and i.indisready)
order by 1`;

/** Names are written without their schema only when it is on the search path, as in production. */
async function readStructure(client) {
  const { rows: [{ path: before }] } = await client.query("select current_setting('search_path') as path");
  await client.query("select set_config('search_path', 'public, extensions', false)");
  try {
    const { structure } = (await client.query(STRUCTURE_SQL)).rows[0];
    const { rows } = await client.query(DEFINITIONS_SQL);
    return { ...structure, definitions: Object.fromEntries(rows.map((r) => [r.key, r.value])) };
  } finally {
    await client.query("select set_config('search_path', $1, false)", [before]);
  }
}

/** 'id uuid not null' → { name, type, required }. */
function readColumn(text) {
  const m = /^(\S+) (.+?)( not null)?( identity)?( generated)?$/.exec(text);
  return { name: m[1], type: m[2], required: Boolean(m[3]) };
}

/**
 * What production has only because Supabase made it, and the rebuilt database leaves out or keeps
 * elsewhere. Nothing else may differ.
 */
const SUPABASE_ONLY = Object.freeze([
  { part: 'extensions', what: 'supabase_vault, pg_stat_statements', why: 'no table uses either; the second is a server setting on RDS' },
  { part: 'functions', what: 'rls_auto_enable()', why: "Supabase's own helper, which turns row security on for a new table; the migrations do that themselves" },
  { part: 'functions', what: "pg_trgm's functions in public", why: 'the extension is in the schema `extensions` here, so the API does not offer them; the three search indexes on clients and the one on users use it the same' },
  { part: 'publications', what: 'supabase_realtime', why: "Supabase's realtime service; koott-b does not use it" },
  { part: 'other', what: 'file buckets, sizes, row estimates, replication settings', why: 'not part of the structure' },
]);
const LEFT_OUT_DEFAULT = 'left out';
const PG_TRGM = /^(set_limit|show_limit|show_trgm|(strict_)?(word_)?similarity\w*|g(in|trgm)_\w+|gtrgm_\w+)\(/;

/** What stays of the two files the user saved: names and rules only, in this file's shape. */
function trim(structure, defaults) {
  const order = defaults.sort_order;
  return {
    taken_at: { structure: structure.taken_at, defaults: defaults.taken_at },
    sort_order: { provider: order.provider, locale: order.locale, encoding: order.encoding },
    tables: structure.tables.map(({ name, rls, columns }) => ({ name, rls, columns })),
    defaults: defaults.defaults.map(({ table, column, default: value }) => ({ table, column, default: value })),
    constraints: structure.constraints,
    indexes: structure.indexes,
    policies: structure.policies || [],
    triggers: structure.triggers || [],
    functions: (structure.functions || []).map((f) => f.replace(/ [0-9a-f]{32}$/, '')).filter((f) => !PG_TRGM.test(f) && f !== 'rls_auto_enable()'),
  };
}

/** Every line two structures do not share, in words; [] when they are the same. */
function unlike(expected, found) {
  const lines = (s) => [
    `sort order ${s.sort_order.provider} ${s.sort_order.locale} ${s.sort_order.encoding}`,
    ...s.tables.flatMap((t) => [`table ${t.name}, row security ${t.rls ? 'on' : 'off'}`, ...t.columns.map((c, i) => `column ${t.name}.${c}, place ${i + 1}`)]),
    ...s.defaults.map((d) => `default ${d.table}.${d.column} ${d.default}`),
    ...s.constraints.map((c) => `rule ${c}`), ...s.indexes.map((i) => `index ${i}`),
    ...s.policies.map((p) => `policy ${p}`), ...s.triggers.map((t) => `trigger ${t}`), ...s.functions.map((f) => `function ${f}`),
  ];
  const [a, b] = [new Set(lines(expected)), new Set(lines(found))];
  return [...[...a].filter((l) => !b.has(l)).map((l) => `missing: ${l}`), ...[...b].filter((l) => !a.has(l)).map((l) => `not in production: ${l}`)];
}

/** Production's structure with the defaults that were not shown taken as none, and which those are. */
function withAssumedDefaults(production) {
  const hidden = production.defaults.filter((d) => d.default === LEFT_OUT_DEFAULT);
  return {
    production: { ...production, defaults: production.defaults.filter((d) => d.default !== LEFT_OUT_DEFAULT) },
    assumed: hidden.map((d) => `${d.table}.${d.column}`),
  };
}

const loadProduction = (file = PRODUCTION_FILE) => JSON.parse(fs.readFileSync(file, 'utf8'));

module.exports = { readStructure, readColumn, loadProduction, trim, unlike, withAssumedDefaults, SUPABASE_ONLY, PRODUCTION_FILE };

if (require.main === module) {
  const [structure, defaults] = process.argv.slice(2);
  if (!defaults) {
    console.error('Usage: node scripts/production-upgrade/structure.js <prod-structure.json> <prod-defaults.json>');
    process.exit(1);
  }
  const read = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
  fs.writeFileSync(PRODUCTION_FILE, `${JSON.stringify(trim(read(structure), read(defaults)), null, 1)}\n`);
  console.log(`Wrote ${path.relative(process.cwd(), PRODUCTION_FILE)}`);
}
