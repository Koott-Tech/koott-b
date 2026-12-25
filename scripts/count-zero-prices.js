#!/usr/bin/env node
/**
 * Which sessions are at ₹0 although the client paid for them (story 5.8, criterion 15)? The staff form
 * sets the price to 0 when a session is cancelled, and on the live site it stayed so when the session
 * was put back. koott-b corrects none of these by itself: finance looks at the list.
 *
 *   DATABASE_URL=… node scripts/count-zero-prices.js     read only: ids, months and amounts, no names
 *   --allow-production   needed for production
 *
 * Every session without a price is in one group:
 *   to look at         it is booked, held or a no-show, and a payment or the change log has an amount.
 *                      Listed, with the likely price: the one in the change log, else the payment's
 *   later in a package it is not the package's first session: ₹0 is right
 *   money went back    its payment or a part of it was refunded, or is on its way, as far as the database knows
 *   still cancelled    ₹0 is right as long as it is
 *   free               neither a payment nor the change log has an amount
 *
 * A refund that was made by hand or in Razorpay's dashboard may not be known here, so look at the
 * payment before a price is typed. A package's payment is for all of its sessions.
 *
 * To compare: the list is counted a second time from the payments and the change log, and the sum of
 * the groups with a plain count of the table. That one can be made in the database's own window too:
 *   select count(*) from sessions where coalesce(price, 0) = 0
 *
 * Runs on production's tables and on koott-b's. Exit 0; 1 when it could not be counted or the two differ.
 */
const { runCommand, start } = require('./production-upgrade/command');

const OFF = "('cancelled', 'canceled', 'refund_request', 'refunded', 'deleted')";
const NOT_FEE = "coalesce(p.notes, '') not like 'No-show reschedule fee%'";
const PAID = "p.status in ('success', 'completed', 'captured', 'paid') and p.amount > 0";
const rupees = (path) => `case when l.details #>> '${path}' ~ '^[0-9]+([.][0-9]+)?$' then (l.details #>> '${path}')::numeric end`;

/** The newest change of each session's price, when it made it ₹0. The old system's entries look the same. */
const LOGGED = `select session_id, was from (
    select distinct on (l.resource_id) l.resource_id as session_id, ${rupees('{changes,price,from}')} as was, ${rupees('{changes,price,to}')} as is_now
      from public.audit_logs l
     where l.resource = 'session' and l.action in ('SESSION_UPDATED', 'ADMIN_SESSION_UPDATED') and l.details -> 'changes' ? 'price'
     order by l.resource_id, l.timestamp desc) x where was > 0 and is_now = 0`;

/** to_jsonb: a database without one of these columns can be counted too. */
const SESSIONS = `select s.id, s.status, s.price, s.scheduled_date, s.session_type, j ->> 'payment_id' as payment_id, j ->> 'package_group_id' as grp,
    coalesce(j ->> 'package_session_number', '1') not in ('0', '1') as numbered
  from (select x.*, to_jsonb(x) as j from public.sessions x) s`;
const LATER = `(s.numbered or (s.grp is not null and exists (
    select 1 from all_sessions o where o.grp = s.grp and o.id <> s.id and o.price > 0)))`;

const groups = (hasRequests) => `with all_sessions as materialized (${SESSIONS}), logged as materialized (${LOGGED}),
  paid as materialized (
    select s.id, max(p.amount) filter (where ${PAID}) as amount, bool_or(p.status = 'refunded') as back, array_agg(p.id) as payments
      from all_sessions s join public.payments p on (p.session_id = s.id or p.id::text = s.payment_id) and ${NOT_FEE}
     where coalesce(s.price, 0) = 0 group by s.id)
  select s.id, coalesce(s.status, 'no status') as status, to_char(s.scheduled_date, 'YYYY-MM') as month, paid.amount as payment, logged.was as logged,
         case when ${LATER} then 'later'
              when s.status = 'refunded' or paid.back ${hasRequests ? "or exists (select 1 from public.refund_requests r where (r.session_id = s.id or r.payment_id = any (paid.payments)) and r.status in ('processing', 'refunded'))" : ''} then 'back'
              when s.status in ${OFF} then 'off'
              when paid.amount > 0 or logged.was > 0 then 'look' else 'free' end as grp
    from all_sessions s left join paid on paid.id = s.id left join logged on logged.session_id = s.id::text
   where coalesce(s.price, 0) = 0 order by s.scheduled_date, s.id`;

/** The list once more, from the other side: what was paid, and what the change log took away. */
const recount = (hasRequests) => `with all_sessions as materialized (${SESSIONS}), sources as (
    select p.session_id::text as id from public.payments p where ${PAID} and ${NOT_FEE} and p.session_id is not null
    union select s.id::text from all_sessions s join public.payments p on p.id::text = s.payment_id where ${PAID} and ${NOT_FEE}
    union select session_id from (${LOGGED}) l)
  select count(*)::int as n from sources join all_sessions s on s.id::text = sources.id
   where coalesce(s.price, 0) = 0 and (s.status is null or s.status not in ${OFF}) and not ${LATER}
     and not exists (select 1 from public.payments p where (p.session_id = s.id or p.id::text = s.payment_id) and p.status = 'refunded' and ${NOT_FEE})
     ${hasRequests ? `and not exists (select 1 from public.refund_requests r where r.status in ('processing', 'refunded')
       and (r.session_id = s.id or r.payment_id::text = s.payment_id or r.payment_id in (select p.id from public.payments p where p.session_id = s.id and ${NOT_FEE})))` : ''}`;

const inr = (v) => `₹${Number(v)}`;

const run = (options) => runCommand({ ...options, name: 'count-zero-prices' }, async (client) => {
  const { out } = options;
  await client.query('begin transaction isolation level repeatable read read only');
  const { rows: [{ yes }] } = await client.query("select to_regclass('public.refund_requests') is not null as yes");
  const { rows } = await client.query(groups(yes));
  const { rows: [{ n: again }] } = await client.query(recount(yes));
  const { rows: [{ n: all }] } = await client.query('select count(*)::int as n from public.sessions where coalesce(price, 0) = 0');
  await client.query('rollback');

  const of = (name) => rows.filter((r) => r.grp === name);
  const look = of('look');
  look.forEach((r) => out(`${r.id}: ${r.status}, ${r.month || 'no date'}, likely ${inr(r.logged ?? r.payment)} (${
    [r.logged && 'change log', r.payment && `payment${r.logged && Number(r.logged) !== Number(r.payment) ? ` of ${inr(r.payment)}` : ''}`].filter(Boolean).join(', ')})`));
  out(`${look.length} sessions to look at: booked, held or a no-show at ₹0, although an amount is known.`);
  out(`Counted from the payments and the change log: ${again}.`);
  out(`${rows.length} sessions are at ₹0 in all: ${look.length} to look at, ${of('later').length} later in a package, ${of('back').length} whose money went back, ${of('off').length} still cancelled, ${of('free').length} free. A plain count: ${all}.`);
  if (again === look.length && all === rows.length) return 0;
  out('The counts differ, so do not use this list.');
  return 1;
});

module.exports = { run };

if (require.main === module) start(run);
