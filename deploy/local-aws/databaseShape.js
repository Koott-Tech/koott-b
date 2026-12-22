/**
 * What a koott-b database looks like, as plain lines that can be compared between two servers
 * (prove.js; story 1.2, requirement 1): structure, owners, grants, policies, triggers, the API
 * roles and the settings that change an answer. Catalog reads only; no row is read.
 *
 * The owner is written as `owner`: it is `postgres` on Supabase and `koott_owner` elsewhere.
 */
const ACL = (column, kind, owner) => `
  (select coalesce(string_agg(case when a.grantee = 0 then 'public' else pg_get_userbyid(a.grantee) end || '=' || a.privilege_type
     || case when a.is_grantable then '*' else '' end, ' ' order by 1, a.privilege_type), '')
   from aclexplode(coalesce(${column}, acldefault('${kind}', ${owner}))) a
   where a.grantee = 0 or pg_get_userbyid(a.grantee) in ('anon', 'authenticated', 'service_role', 'authenticator'))`;

const QUERIES = {
  tables: `select c.relname || ' owner=' || pg_get_userbyid(c.relowner) || ' rls=' || c.relrowsecurity || ' forced=' || c.relforcerowsecurity || ' ' || ${ACL('c.relacl', 'r', 'c.relowner')} as line
    from pg_class c where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p', 'v', 'm')`,
  columns: `select c.relname || '.' || a.attname || ' ' || format_type(a.atttypid, a.atttypmod) || case when a.attnotnull then ' not null' else '' end
      || ' ' || a.attidentity::text || ' ' || coalesce(pg_get_expr(d.adbin, d.adrelid), '') as line
    from pg_attribute a join pg_class c on c.oid = a.attrelid left join pg_attrdef d on d.adrelid = c.oid and d.adnum = a.attnum
    where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p', 'v', 'm') and a.attnum > 0 and not a.attisdropped`,
  constraints: "select conrelid::regclass || ' ' || conname || ' ' || pg_get_constraintdef(oid) as line from pg_constraint where connamespace = 'public'::regnamespace and contype <> 'n'",
  indexes: "select indexdef as line from pg_indexes where schemaname = 'public'",
  sequences: `select c.relname || ' ' || ${ACL('c.relacl', 's', 'c.relowner')} as line from pg_class c where c.relnamespace = 'public'::regnamespace and c.relkind = 'S'`,
  functions: `select p.oid::regprocedure || ' owner=' || pg_get_userbyid(p.proowner) || ' definer=' || p.prosecdef || ' ' || coalesce(array_to_string(p.proconfig, ','), '')
      || ' ' || md5(p.prosrc) || ' ' || ${ACL('p.proacl', 'f', 'p.proowner')} as line from pg_proc p where p.pronamespace = 'public'::regnamespace`,
  triggers: "select tgrelid::regclass || ' ' || pg_get_triggerdef(t.oid) || ' ' || tgenabled::text as line from pg_trigger t join pg_class c on c.oid = tgrelid where not tgisinternal and c.relnamespace = 'public'::regnamespace",
  policies: "select tablename || ' ' || policyname || ' ' || cmd || ' ' || roles::text || ' ' || coalesce(qual, '') || ' ' || coalesce(with_check, '') as line from pg_policies where schemaname = 'public'",
  defaultGrants: `select coalesce(n.nspname, 'everywhere') || ' ' || defaclobjtype::text || ' ' ||
      (select string_agg(case when a.grantee = 0 then 'public' else pg_get_userbyid(a.grantee) end || '=' || a.privilege_type, ' ' order by pg_get_userbyid(a.grantee), a.privilege_type)
       from aclexplode(defaclacl) a where a.grantee <> defaclrole) as line
    from pg_default_acl left join pg_namespace n on n.oid = defaclnamespace
    where defaclrole = (select datdba from pg_database where datname = current_database()) and coalesce(n.nspname, 'public') = 'public'`,
  schemas: `select n.nspname || ' ' || ${ACL('n.nspacl', 'n', 'n.nspowner')} as line from pg_namespace n where n.nspname in ('public', 'extensions')`,
  roles: `select r.rolname || ' super=' || rolsuper || ' bypassrls=' || rolbypassrls || ' login=' || rolcanlogin || ' inherit=' || rolinherit || ' createrole=' || rolcreaterole
      || ' createdb=' || rolcreatedb || ' replication=' || rolreplication || ' ' || coalesce(array_to_string(rolconfig, '; '), '')
      || ' may become ' || coalesce((select string_agg(g.rolname, ',' order by g.rolname) from pg_auth_members m join pg_roles g on g.oid = m.roleid where m.member = r.oid), 'none') as line
    from pg_roles r where r.rolname in ('anon', 'authenticated', 'service_role', 'authenticator')`,
  extensions: "select extname || ' in ' || extnamespace::regnamespace as line from pg_extension",
  settings: `select name || '=' || replace(setting, '.utf8', '.UTF-8') as line from pg_settings where name in ('TimeZone', 'DateStyle', 'IntervalStyle', 'extra_float_digits', 'bytea_output',
      'default_text_search_config', 'standard_conforming_strings', 'server_encoding', 'lc_monetary', 'lc_numeric', 'default_transaction_isolation', 'max_connections')
    union all select 'sort order ' || datlocprovider::text || ' ' || coalesce(datlocale, datcollate) from pg_database where datname = current_database()`,
};

/** { part: [lines] }, sorted, with the owner's name replaced. */
async function shapeOf(client) {
  const { rows: [{ owner }] } = await client.query('select pg_get_userbyid(datdba) as owner from pg_database where datname = current_database()');
  const shape = {};
  for (const [part, sql] of Object.entries(QUERIES)) {
    const { rows } = await client.query(sql);
    shape[part] = rows.map((r) => String(r.line).replace(new RegExp(`\\b${owner}\\b(?==)|(?<=owner=)${owner}\\b`, 'g'), 'owner').trim()).sort();
  }
  return shape;
}

/** Lines only one side has: [{ part, only: 'a' | 'b', line }]. */
function differences(a, b) {
  return Object.keys(a).flatMap((part) => [
    ...a[part].filter((l) => !b[part].includes(l)).map((line) => ({ part, only: 'a', line })),
    ...b[part].filter((l) => !a[part].includes(l)).map((line) => ({ part, only: 'b', line })),
  ]);
}

module.exports = { shapeOf, differences };
