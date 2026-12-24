#!/usr/bin/env node
/**
 * How many packages did staff sell without a plan that still have sessions left (story 5.3)? Staff
 * could not book their next session on this system before 0079, and can on the live site.
 *
 * And how many of them may be one package in several pieces: sessions of the same client, therapist
 * and size that stand in no group. Each piece would count as a package of its own, so more sessions
 * could be booked than were bought. Give those one group by hand first.
 *
 *   DATABASE_URL=… node scripts/count-packages-without-plan.js     read only: ids and counts, no names
 *   --allow-production   needed for production
 *
 * Exit 0; 1 when it could not be counted.
 */
const { runCommand, start } = require('./production-upgrade/command');

/** to_jsonb: a database without one of these columns can be counted too. */
const packages = (hasRequests) => `with own as (
    select id, client_id, psychologist_id, j ->> 'package_group_id' as grp, (j ->> 'session_count')::int as size,
           (coalesce(status, '') not in ('cancelled', 'canceled', 'no_show', 'noshow')
            ${hasRequests ? `or exists (select 1 from public.refund_requests r where r.session_id = x.id and r.status <> 'rejected')
            or (j ->> 'package_cancel_rule' in ('staff', 'share') and not exists (select 1 from public.refund_requests r where r.session_id = x.id))` : ''}) as uses_place
      from (select s.id, s.client_id, s.psychologist_id, s.status, to_jsonb(s) as j from public.sessions s
             where s.package_id is null and s.client_id is not null and s.session_type is distinct from 'free_assessment') x
  ), bought as (
    select coalesce(grp, id::text) as id, max(size) as total, (count(*) filter (where uses_place))::int as used, bool_and(grp is null) as alone,
           min(client_id::text) || '|' || coalesce(min(psychologist_id::text), '') || '|' || max(size) as whose
      from own group by 1 having max(size) > 1
  )
  select b.id, b.total, b.used, b.alone and count(*) filter (where b.alone) over (partition by b.whose) > 1 as pieces
    from bought b
   where b.used < b.total
     and not exists (select 1 from public.client_packages c where c.id::text = b.id and to_jsonb(c) ->> 'plan_id' is not null)
   order by b.id`;

const run = (options) => runCommand({ ...options, name: 'count-packages-without-plan' }, async (client) => {
  const { out } = options;
  await client.query('begin transaction read only');
  const { rows: [{ yes }] } = await client.query("select to_regclass('public.refund_requests') is not null as yes");
  const { rows } = await client.query(packages(yes));
  rows.forEach((p) => out(`${p.id}: ${p.used} of ${p.total} used${p.pieces ? ', stands alone beside another one' : ''}`));
  out(`${rows.length} packages without a plan have sessions left, ${rows.reduce((n, p) => n + p.total - p.used, 0)} sessions in all.`);
  out(`${rows.filter((p) => p.pieces).length} of them stand in no group beside another of the same client, therapist and size: these may be pieces of one package.`);
  await client.query('rollback');
  return 0;
});

module.exports = { run };

if (require.main === module) start(run);
