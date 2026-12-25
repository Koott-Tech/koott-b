-- Button Clicks and Traffic by Location answered 503 on every database: mkt_event_counts knows no
-- dimension `target` or `city`. And Top Blog Posts counted one who read two posts as two visitors.
--
--   mkt_event_counts    as in 0012, word for word, and one more dimension: `target`, where a button leads
--       It is recorded as another site's name, or an address on koott.in without its query. Such an address
--       can point to one person: /profile/sessions/<id> does. So it is shown only when it cannot: words with
--       hyphens, with at most one short number in each part, and nothing under the pages of one client. All
--       else counts under no target (null): the clicks are there, the address is not.
--       `city` stays unknown on purpose: the visitor's city is not recorded. The report is by country.
--   mkt_path_visitors(from, to, environment, pages)
--       How many different visitors viewed at least one of these pages. One row.
--
-- The rules of 0011 to 0013 and 0083 hold: days in India, no bots, one environment at a time, totals only,
-- for the service role alone. No table changes. Safe to run twice. Plain Postgres and Supabase.

create or replace function mkt_event_counts(
  p_from     date,
  p_to       date,
  p_env      text,
  p_events   text[] default null,
  p_dims     text[] default '{}',
  p_channel  text   default null,
  p_device   text   default null,
  p_model    text   default 'last',
  p_limit    int    default 500
) returns table (dims jsonb, events bigint, visitors bigint, sessions bigint, value numeric)
language plpgsql stable security definer set search_path = public as $$
declare
  chcol text := case when p_model = 'first' then 'coalesce(e.first_channel, e.channel)' else 'e.channel' end;
  sel   text[] := '{}';
  d     text;
  expr  text;
begin
  foreach d in array coalesce(p_dims, '{}') loop
    expr := case d
      when 'event_name'    then 'e.event_name'
      when 'day'           then '((e.occurred_at at time zone ''Asia/Kolkata'')::date)::text'
      when 'hour'          then 'extract(hour from e.occurred_at at time zone ''Asia/Kolkata'')::int::text'
      when 'dow'           then 'extract(dow from e.occurred_at at time zone ''Asia/Kolkata'')::int::text'
      when 'channel'       then chcol
      when 'utm_source'    then 'e.utm_source'
      when 'utm_medium'    then 'e.utm_medium'
      when 'utm_campaign'  then 'e.utm_campaign'
      when 'page_path'     then 'e.page_path'
      when 'page_group'    then 'e.page_group'
      when 'page_topic'    then 'e.page_topic'
      when 'landing_group' then 'e.landing_group'
      when 'landing_topic' then 'e.landing_topic'
      when 'device_class'  then 'e.device_class'
      when 'region'        then 'e.region'
      when 'psychologist_id' then 'e.psychologist_id::text'
      when 'element'       then 'e.props->>''element'''
      when 'target'        then 'case when e.props->>''target'' ~ ''^([a-z0-9.-]+[.][a-z]{2,}|/|(/([a-z]+(-[a-z]+)*|([a-z]+-)*[0-9]{1,4}(-[a-z]+)*))+/?)$'' and e.props->>''target'' !~ ''^/(profile|members-area|api|payment|account)/'' then e.props->>''target'' end'
      when 'popup'         then 'e.props->>''popup'''
      when 'action'        then 'e.props->>''action'''
      when 'step'          then 'e.props->>''step'''
      when 'code'          then 'e.props->>''code'''
      when 'filter'        then 'e.props->>''filter'''
      when 'filter_value'  then 'e.props->>''value'''
      when 'depth'         then 'e.props->>''depth'''
      when 'item_kind'     then 'e.props->>''item_kind'''
      when 'kind'          then 'e.props->>''kind'''
      when 'method'        then 'e.props->>''method'''
      when 'returning'     then 'e.props->>''returning'''
      else null end;
    if expr is null then
      raise exception 'dimension not allowed: %', d;
    end if;
    sel := sel || format('%L, %s', d, expr);
  end loop;

  return query execute format(
    'select %s as dims,
            count(*)::bigint,
            count(distinct e.anonymous_id)::bigint,
            count(distinct e.session_id)::bigint,
            coalesce(sum(e.value), 0)::numeric
       from analytics_events e
      where e.environment = $1
        and e.occurred_at >= ($2::timestamp at time zone ''Asia/Kolkata'')
        and e.occurred_at <  (($3 + 1)::timestamp at time zone ''Asia/Kolkata'')
        and not e.is_bot
        and ($4::text[] is null or e.event_name = any($4))
        and ($5::text is null or %s = $5)
        and ($6::text is null or e.device_class = $6)
      group by 1
      order by 2 desc
      limit $7',
    case when coalesce(array_length(sel, 1), 0) = 0 then '''{}''::jsonb'
         else 'jsonb_build_object(' || array_to_string(sel, ', ') || ')' end,
    chcol)
  using p_env, p_from, p_to, p_events, p_channel, p_device, greatest(1, least(p_limit, 5000));
end $$;

create or replace function public.mkt_path_visitors(p_from date, p_to date, p_env text, p_paths text[])
returns table (visitors bigint)
language sql stable security definer set search_path = public as $$
  select count(distinct e.anonymous_id)::bigint
    from analytics_events e
   where e.environment = p_env
     and not e.is_bot
     and e.event_name = 'page_view'
     and e.page_path = any(p_paths)
     and e.occurred_at >= (p_from::timestamp at time zone 'Asia/Kolkata')
     and e.occurred_at <  ((p_to + 1)::timestamp at time zone 'Asia/Kolkata');
$$;

revoke all on function mkt_event_counts(date,date,text,text[],text[],text,text,text,int) from public, anon, authenticated;
revoke all on function public.mkt_path_visitors(date, date, text, text[])                from public, anon, authenticated;
grant execute on function mkt_event_counts(date,date,text,text[],text[],text,text,text,int) to service_role;
grant execute on function public.mkt_path_visitors(date, date, text, text[])                to service_role;

notify pgrst, 'reload schema';

-- Rollback (the older koott-b does not need it): run mkt_event_counts of 0012 again, and
--   drop function if exists public.mkt_path_visitors(date, date, text, text[]);
--   notify pgrst, 'reload schema';
