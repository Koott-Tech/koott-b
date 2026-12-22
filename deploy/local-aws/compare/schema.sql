-- The structure of schema public as one JSON document. Catalogue tables only: reads no rows.
set default_transaction_read_only = on;
select json_build_object(
 'server', current_setting('server_version'),
 'tables', (select json_object_agg(c.relname, json_build_object(
    'kind', c.relkind,
    'columns', (select json_agg(json_build_object('name', a.attname, 'type', format_type(a.atttypid, a.atttypmod), 'notNull', a.attnotnull,
        'default', pg_get_expr(d.adbin, d.adrelid), 'generated', nullif(a.attgenerated::text, ''), 'identity', nullif(a.attidentity::text, ''),
        'collation', (select collname from pg_collation where oid = a.attcollation and collname <> 'default')) order by a.attnum)
      from pg_attribute a left join pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum where a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped),
    'constraints', (select json_agg(json_build_object('name', k.conname, 'type', k.contype, 'def', pg_get_constraintdef(k.oid)) order by k.conname) from pg_constraint k where k.conrelid = c.oid and k.contype <> 'n'),
    'unique', (select json_agg(pg_get_indexdef(i.indexrelid) order by i.indexrelid::regclass::text) from pg_index i where i.indrelid = c.oid and i.indisunique),
    'triggers', (select json_agg(pg_get_triggerdef(t.oid) order by t.tgname) from pg_trigger t where t.tgrelid = c.oid and not t.tgisinternal),
    'rls', c.relrowsecurity) order by c.relname)
   from pg_class c where c.relnamespace = 'public'::regnamespace and c.relkind in ('r','v','m','p')),
 'enums', (select json_object_agg(t.typname, (select json_agg(e.enumlabel order by e.enumsortorder) from pg_enum e where e.enumtypid = t.oid)) from pg_type t where t.typnamespace = 'public'::regnamespace and t.typtype = 'e'),
 'functions', (select json_agg(json_build_object('name', p.proname, 'args', pg_get_function_arguments(p.oid), 'returns', pg_get_function_result(p.oid), 'definer', p.prosecdef, 'config', p.proconfig, 'volatile', p.provolatile) order by p.proname)
   from pg_proc p where p.pronamespace = 'public'::regnamespace and not exists (select 1 from pg_depend x where x.objid = p.oid and x.deptype = 'e'))
);
