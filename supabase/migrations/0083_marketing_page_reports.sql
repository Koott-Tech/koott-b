-- The two functions that three marketing reports ask for and no migration made: Traffic over Time,
-- Page Visits and Top Blog Posts answered 503 on every database.
--
--   mkt_period_stats(from, to, environment, 'day' | 'week' | 'month')
--       One row per day, week or month that had any activity, the newest first (the page draws its chart
--       from that order). period is the first day of it: a week begins on Monday, and only days inside
--       the range are counted, also when its first or last week or month is cut off by the range.
--         sessions, visitors   different ids with any activity, as mkt_event_counts counts them
--         page_views, avg_duration_seconds, bounce_rate
--                              what mkt_session_stats answers for that period alone
--       A visit over midnight belongs to both days, with the part that lies in each. So page views add
--       up to the total of the range; sessions and visitors do not, and are not meant to.
--   mkt_path_stats(from, to, environment, beginning of the path, '' for all)
--       One row per page that was viewed. sessions and visitors are those who viewed it; clicks and
--       avg_seconds are counted as in mkt_path_engagement. It can answer more than 1,000 rows: read it
--       in pages by page_path, as marketingController.js does.
--
-- The rules of 0011 to 0013 hold: days in India (Asia/Kolkata), no bots, one environment at a time,
-- totals only, for the service role alone. Staff are never recorded (analytics.service.js). Both read
-- analytics_events only, through its index on the time.
-- Safe to run twice. Plain Postgres and Supabase.

-- As in 0013: one from an earlier attempt, with other names or another answer, would stay beside these.
do $$
declare f regprocedure;
begin
  for f in select p.oid::regprocedure from pg_proc p
            where p.pronamespace = 'public'::regnamespace and p.proname in ('mkt_period_stats', 'mkt_path_stats') loop
    execute format('drop function %s', f);
  end loop;
end;
$$;

create function public.mkt_period_stats(p_from date, p_to date, p_env text, p_grain text default 'day')
returns table (period text, page_views bigint, sessions bigint, visitors bigint, bounce_rate numeric, avg_duration_seconds numeric)
language sql stable security definer set search_path = public as $$
  with ev as (
    select date_trunc(case when p_grain in ('week', 'month') then p_grain else 'day' end, e.occurred_at at time zone 'Asia/Kolkata')::date as starts,
           e.session_id, e.anonymous_id, e.event_name, e.occurred_at
      from analytics_events e
     where e.environment = p_env
       and not e.is_bot
       and e.occurred_at >= (p_from::timestamp at time zone 'Asia/Kolkata')
       and e.occurred_at <  ((p_to + 1)::timestamp at time zone 'Asia/Kolkata')
  ), s as (
    select ev.starts, ev.session_id,
           count(*) filter (where ev.event_name = 'page_view') as pv,
           extract(epoch from max(ev.occurred_at) - min(ev.occurred_at)) as dur
      from ev
     where ev.session_id is not null
     group by ev.starts, ev.session_id
  ), visits as (
    select s.starts, count(*) as n, sum(s.pv) as pv,
           round(avg(s.dur) filter (where s.pv > 0), 1) as dur,
           round(avg((s.pv <= 1)::int) filter (where s.pv > 0), 4) as bounce
      from s
     group by s.starts
  ), people as (
    select ev.starts, count(distinct ev.anonymous_id) as n from ev group by ev.starts
  )
  select p.starts::text, coalesce(v.pv, 0)::bigint, coalesce(v.n, 0)::bigint, p.n::bigint, coalesce(v.bounce, 0), coalesce(v.dur, 0)
    from people p
    left join visits v on v.starts = p.starts
   order by p.starts desc;
$$;

create function public.mkt_path_stats(p_from date, p_to date, p_env text, p_prefix text default '')
returns table (page_path text, views bigint, sessions bigint, visitors bigint, clicks bigint, avg_seconds numeric)
language sql stable security definer set search_path = public as $$
  select e.page_path,
         count(*) filter (where e.event_name = 'page_view')::bigint as views,
         count(distinct e.session_id) filter (where e.event_name = 'page_view')::bigint,
         count(distinct e.anonymous_id) filter (where e.event_name = 'page_view')::bigint,
         count(*) filter (where e.event_name = 'ui_click')::bigint,
         coalesce(avg((e.props ->> 'seconds')::numeric) filter (where e.event_name = 'page_engaged' and (e.props ->> 'seconds') ~ '^[0-9]+$'), 0)::numeric
    from analytics_events e
   where e.environment = p_env
     and not e.is_bot
     and e.event_name in ('page_view', 'ui_click', 'page_engaged')
     and starts_with(e.page_path, p_prefix)
     and e.occurred_at >= (p_from::timestamp at time zone 'Asia/Kolkata')
     and e.occurred_at <  ((p_to + 1)::timestamp at time zone 'Asia/Kolkata')
   group by e.page_path
  having count(*) filter (where e.event_name = 'page_view') > 0
   order by views desc, e.page_path;
$$;

revoke all on function public.mkt_period_stats(date, date, text, text) from public, anon, authenticated;
revoke all on function public.mkt_path_stats(date, date, text, text)   from public, anon, authenticated;
grant execute on function public.mkt_period_stats(date, date, text, text) to service_role;
grant execute on function public.mkt_path_stats(date, date, text, text)   to service_role;

notify pgrst, 'reload schema';

-- Rollback (the three reports answer 503 again; no data is touched):
--   drop function if exists public.mkt_period_stats(date, date, text, text), public.mkt_path_stats(date, date, text, text);
--   notify pgrst, 'reload schema';
