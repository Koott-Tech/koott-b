-- Sessions to look at before the first payout (story 5.5).
--
-- Every session that is still to be paid is looked at, with a commission row or without. Too high:
-- the therapist's amount that is stored, or what the new Mark as paid would pay, is more than one
-- and a half times that therapist's usual rate for such a session.
--
-- It runs in a transaction that can only read, and leaves the connection as it was. Run the whole
-- file on the database that Mark as paid will work on. No names, emails or phone numbers come out.
--
--   session_date, session_id   the session, completed or a no-show, so Mark as paid would pay it
--   amount_stored              the therapist's amount: on the commission row, the session amount less
--                              Koott's share; without a row that says anything, the one on the session
--   usual_rate                 what the therapist's rate sheet gives for such a session today
--   new_api_pays               what the new Mark as paid would pay for it, to the paisa
--   note                       what this list cannot tell apart, for finance to decide:
--     typed by hand            finance entered this amount, so it may be meant
--     amount on the session    no commission row says anything; this amount stands on the session itself
--     no usual rate            the rate sheet gives nothing to compare with: every amount is listed
--     waits: no rate entered   neither the therapist's rate nor Koott's part is entered for it: Mark as paid
--                              leaves it out until one is, so new_api_pays is empty
--     waits: price of the package not known   only Koott's part is entered, and what was paid for the package is
--                              not known: the same
--     rate changed since       the rate sheet is newer than the session, so the old rate may be right
--
-- Not listed: a session up to one and a half times the rate, one that is already paid, and one that
-- was cancelled or refunded or is still to come. Another therapist's old row is not looked at: it
-- is never paid. To correct one: edit the amounts in Finance.
--
-- The rules are those of utils/sessionCommission.js and services/financeMoney.js. When they change,
-- this changes too: run.js (part tooHigh) compares new_api_pays with the API's own answer.
begin transaction read only;

with plan as (
  select id, session_count, package_type ~* 'couple|cpl' as is_couple from public.packages
), written as (
  -- Of the old Wix booking only what kind it was. A database without that column has none.
  select s.id, s.client_id, s.psychologist_id, s.package_id, s.package_group_id, s.scheduled_date, s.created_at,
    lower(coalesce(s.status, '')) as status, lower(coalesce(s.session_type, '')) as kind, coalesce(s.price, 0) as price,
    s.session_count, s.package_session_number, s.therapist_commission, to_jsonb(s) ->> 'booked_by' as booked_by,
    concat_ws(' ', to_jsonb(s) -> 'wix_payload' ->> 'bookingType', to_jsonb(s) -> 'wix_payload' ->> 'booking_type', to_jsonb(s) -> 'wix_payload' ->> 'session_type') ~* 'couple|cpl' as wix_couple
  from public.sessions s
), opening as (
  -- When the new system took over (0081): a session booked before that never pays the couple follow-up rate.
  select case when to_regclass('public.old_system_handover') is not null then
    (xpath('//at/text()', query_to_xml('select opened_at as at from public.old_system_handover', false, false, '')))[1]::text::timestamptz end as at
), loose as (
  -- A next session of a package whose number and count were never written, and how many there are.
  select w.id, greatest(g.most, case when g.most <= 1 then p.session_count end) as total, g.has_first,
    row_number() over (partition by w.package_group_id order by w.created_at, w.id) as place
  from written w
  join (select package_group_id, max(coalesce(nullif(session_count, 0), 1)) as most,
      coalesce(bool_or(package_session_number = 1 and status not in ('cancelled', 'canceled', 'refunded', 'deleted')), false) as has_first
    from written where package_group_id is not null group by 1) g using (package_group_id)
  left join plan p on p.id = w.package_id
  where coalesce(w.package_session_number, 0) <= 0 and coalesce(nullif(w.session_count, 0), 1) = 1
    and w.status not in ('cancelled', 'canceled', 'refunded', 'deleted')
    and not coalesce(w.created_at < (select at from opening), false)
), typed as (
  select w.id, w.client_id, w.psychologist_id, w.package_id, w.package_group_id, w.scheduled_date, w.created_at, w.status, w.kind, w.price, w.therapist_commission, w.booked_by, w.wix_couple,
    case when l.total > 1 then l.total else w.session_count end as session_count,
    case when l.total > 1 then case when l.has_first then 1 else 0 end + l.place else w.package_session_number end as package_session_number
  from written w left join loose l on l.id = w.id
    -- One that is paid stays as it was paid.
    and not exists (select 1 from public.commission_history h where h.session_id = w.id and lower(coalesce(h.payment_status, '')) = 'paid')
), session as (
  select t.*, p.is_package,
    case when t.package_group_id is not null then 'g:' || t.package_group_id
         when t.package_id is not null and t.client_id is not null then 'p:' || t.client_id || '|' || t.package_id end as purchase
  from typed t
  cross join lateral (select coalesce(t.session_count, 1) > 1 or t.kind like '%package%' or (t.package_id is not null and t.kind = '') as is_package) p
), first_ever as (
  -- A client's earliest session that was not cancelled; clients from the old contact lists have none.
  select distinct on (s.client_id) s.id, case when s.is_package then s.purchase end as purchase
  from session s left join public.clients c on c.id = s.client_id
  where s.client_id is not null and s.kind <> 'free_assessment'
    and s.status in ('booked', 'pending', 'completed', 'rescheduled', 'reschedule_requested', 'no_show', 'noshow', 'refunded')
    and (c.created_at is null or c.created_at >= '2025-06-01T00:00:00Z')
  order by s.client_id, s.created_at, s.id
), wix_purchase as (
  select distinct purchase from session where wix_couple and is_package and purchase is not null
), sheets as (
  -- Every rate sheet. nth 1 is the one that counts today.
  select d.id as sheet_id, d.created_at as sheet_made, d.updated_at as sheet_changed, d.psychologist_id, d.effective_from::date as since,
    row_number() over (partition by d.psychologist_id order by (d.is_active is not false) desc, d.effective_from desc nulls last, d.created_at desc nulls last, d.id) as nth,
    d.doctor_commission_first_session as first_rate, d.doctor_commission_followup as followup_rate, d.doctor_commission_individual as couple_rate,
    d.doctor_commission_first_session_package as first_package, d.doctor_commission_followup_package as followup_package,
    d.commission_amount_individual as koott_individual, d.commission_amount_package as koott_package, therapist.amounts as therapist, koott.amounts as koott
  from public.doctor_commissions d
  cross join lateral (select coalesce(jsonb_object_agg(key, substring(value from '^\s*(-?[0-9]+\.?[0-9]*)')::numeric), '{}') as amounts
    from jsonb_each_text(case when jsonb_typeof(d.doctor_commission_packages) = 'object' then d.doctor_commission_packages else '{}' end)) therapist
  cross join lateral (select coalesce(jsonb_object_agg(key, substring(value from '^\s*(-?[0-9]+\.?[0-9]*)')::numeric), '{}') as amounts
    from jsonb_each_text(case when jsonb_typeof(d.commission_amounts) = 'object' then d.commission_amounts else '{}' end)) koott
  where d.psychologist_id is not null
), ledger as (
  -- The row that counts: the paid one, else the one of the therapist the session is under now.
  select distinct on (h.session_id) h.session_id, h.session_amount, coalesce(h.commission_amount, 0) as koott, h.created_at as row_made, coalesce(h.notes, '') as notes,
    lower(coalesce(h.payment_status, '')) = 'paid' as is_paid, h.psychologist_id is null or h.psychologist_id = s.psychologist_id as is_theirs
  from public.commission_history h join session s on s.id = h.session_id
  order by h.session_id, (lower(coalesce(h.payment_status, '')) = 'paid') desc, (h.psychologist_id is null or h.psychologist_id = s.psychologist_id) desc, h.id
), place as (
  -- What was paid for each place of a package, in paise, also when the session it stands on was given back.
  select package_group_id, coalesce(nullif(package_session_number, 0)::text, id::text) as place,
    coalesce(sum(round(price * 100)) filter (where status not in ('cancelled', 'canceled', 'refunded', 'deleted')), 0) as live,
    coalesce(max(round(price * 100)) filter (where status in ('cancelled', 'canceled', 'refunded', 'deleted')), 0) as back
  from session where package_group_id is not null group by 1, 2
), bought as (
  -- Without any price (staff set it to 0, or an old session without its purchase): what the payment says, less a tax added
  -- to it. One of 0, or one that went back, says that there is nothing to divide.
  select w.purchase_id, coalesce(sum(round((p.amount - case when to_jsonb(p) ->> 'tax_mode' = 'added' then coalesce((to_jsonb(p) ->> 'tax_amount')::numeric, 0) else 0 end) * 100)) filter (where p.status <> 'refunded'), 0) as paise
  from (select distinct coalesce(g.package_group_id, g.id) as purchase_id, to_jsonb(g) ->> 'payment_id' as payment_id from public.sessions g) w
  join public.payments p on p.id::text = w.payment_id
  where p.status in ('success', 'completed', 'captured', 'paid', 'refunded') and coalesce(p.notes, '') not like 'No-show reschedule fee%'
  group by 1
), worth as (
  select l.package_group_id, coalesce(nullif(sum(case when l.live <> 0 then l.live else l.back end), 0), max(b.paise), 0) as paise
  from place l left join bought b on b.purchase_id = l.package_group_id group by 1
), couple_rate as (
  -- When Finance turned the couple's rate for sessions booked on the site on or off (utils/coupleRate.js).
  select (c ->> 'at')::timestamptz as at, (c ->> 'on')::boolean as is_on
  from jsonb_array_elements(case when to_regclass('public.app_settings') is not null then
    (xpath('//v/text()', query_to_xml('select value -> ''changes'' as v from public.app_settings where key = ''couple_rate''', false, false, '')))[1]::text::jsonb end) c
), due as (
  -- Each session by today's sheet, and by every one that was there when its commission row was written. Also those that
  -- are not due (is_due) but have a row in a package: the others of it share what they leave.
  select v.by_today, h.row_made, s.id, s.psychologist_id as owner, s.package_group_id, s.scheduled_date, s.price, s.is_package, s.therapist_commission,
    s.psychologist_id is not null and s.status in ('completed', 'no_show', 'noshow') and s.kind <> 'free_assessment' as is_due, coalesce(s.created_at < (select at from opening), false) as is_old, h.session_id is null as no_row, coalesce(h.koott, 0) as koott_stored,
    coalesce(h.notes, '') like '%MANUAL_COMMISSION_EDIT%' as by_hand, d.*,
    case when h.session_amount = 0 and h.notes not like '%MANUAL_COMMISSION_EDIT%' then null else h.session_amount end as amount,
    (s.kind ~ 'couple|cpl' or s.wix_couple or (s.is_package and w.purchase is not null)
      or (coalesce(p.is_couple, false) and (s.is_package or not coalesce(s.created_at < (select at from opening), false))))
      -- Booked on the site while its rate was off: one person's.
      and not (not s.is_package and s.package_group_id is null and coalesce(p.session_count, 1) <= 1 and not coalesce(s.created_at < (select at from opening), false)
        and case when s.booked_by is null then not (s.kind ~ 'couple|cpl' or s.wix_couple) else s.booked_by = 'website' end
        and not coalesce((select r.is_on from couple_rate r where r.at <= s.created_at order by r.at desc limit 1), true)) as is_couple,
    greatest(1, coalesce(nullif(s.session_count, 0), case when s.is_package then p.session_count end, 1)) as n,
    coalesce(nullif(s.package_session_number, 0), 1) <= 1 as is_number_one,
    case when h.notes ~ '\|SEQ:first' then true when h.notes ~ '\|SEQ:followup' then false
         when s.is_package and s.purchase is not null then exists (select 1 from first_ever f where f.purchase = s.purchase)
         else exists (select 1 from first_ever f where f.id = s.id) end as is_first
  from session s
  left join ledger h on h.session_id = s.id and (h.is_theirs or h.is_paid)
  left join plan p on p.id = s.package_id
  left join wix_purchase w on w.purchase = s.purchase
  cross join (values (true), (false)) v(by_today)
  left join lateral (select * from sheets x where x.psychologist_id = s.psychologist_id
      and case when v.by_today then x.nth = 1 else x.sheet_made is null or x.sheet_made <= h.row_made end) d on true
  where h.is_paid is not true and ((s.package_group_id is not null and h.session_id is not null)
    or (s.psychologist_id is not null and s.status in ('completed', 'no_show', 'noshow') and s.kind <> 'free_assessment'))
), totals as (
  select due.*, couple_followup is not null as pays_followup,
    coalesce(couple_followup,
      (therapist ->> 'couple_session')::numeric, (therapist ->> 'cpl_session')::numeric, couple_rate) as per_couple,
    coalesce((therapist ->> (own || '_first_session'))::numeric, (therapist ->> (plain || '_first_session'))::numeric, first_package) as first_total,
    coalesce((therapist ->> (own || '_followup'))::numeric, (therapist ->> (plain || '_followup'))::numeric, followup_package) as followup_total,
    coalesce((koott ->> own)::numeric, (koott ->> plain)::numeric, (koott ->> 'package')::numeric, koott_package) as koott_total,
    coalesce((koott ->> 'individual')::numeric, koott_individual) as koott_single
  from due cross join lateral (select 'package_' || n as plain, case when is_couple then 'couple_' else '' end || 'package_' || n as own) names
  cross join lateral (select case when not is_first and not is_old and not is_package and (therapist ->> 'couple_followup')::numeric >= 0 then (therapist ->> 'couple_followup')::numeric end as couple_followup) f
), priced as (
  select totals.*, single, set_total, split,
    -- Neither the therapist's rate nor Koott's part is entered for what this session needs.
    case
      when psychologist_id is null then is_package or price > 0
      when is_package and n > 1 and followup_total > 0 and first_total > 0 and split >= 0 then false
      when is_package then not coalesce(set_total > 0, false) and not (is_couple and coalesce(per_couple > 0, false)) and koott_total is null
      when is_couple and (per_couple > 0 or pays_followup) then false
      else price > 0 and not coalesce(single > 0, false) and koott_single is null
    end as no_rate,
    psychologist_id is not null and is_package and not coalesce(n > 1 and followup_total > 0 and first_total > 0 and split >= 0, false)
      and not coalesce(set_total > 0, false) and not (is_couple and coalesce(per_couple > 0, false)) and koott_total is not null as by_koott,
    -- One of the two gets everything, or the therapist an even part of the package's price.
    koott_stored <= coalesce(amount, price) and (gets = 0 or koott_stored = 0 or (is_package and round(gets) = round(price / n))) as gives_all
  from totals cross join lateral (select
    case when is_first and is_number_one then first_total - followup_total / n * (n - 1) else followup_total / n end as split,
    case when is_first then coalesce(first_total, followup_total) else coalesce(followup_total, first_total) end as set_total,
    case when is_first then coalesce(nullif(first_rate, 0), followup_rate) else coalesce(nullif(followup_rate, 0), first_rate) end as single) x
  cross join lateral (select greatest(0, round(coalesce(amount, price) - case when coalesce(amount, price) > 0 and not is_package then greatest(0, koott_stored) else koott_stored end, 2)) as gets) y
), made as (
  -- Nobody decided this row: koott-b wrote it with everything for one of the two, and certainly nothing was entered then.
  -- In doubt no: one from the old system, or any sheet of that time with a rate, or one that was changed in place since.
  select id, bool_and(gives_all and not by_hand and not coalesce(therapist_commission > 0, false) and row_made is not null and not coalesce(row_made < (select at from opening), false)
    and (sheet_id is null or (sheet_made is not null and no_rate and coalesce(sheet_changed <= row_made, false)))) as is_nobodys
  from priced where not by_today group by id
), member as (
  -- The sessions of a package. nth: the place of one that was not given back. gave: what a settled one gave its
  -- therapist, or one whose amount was typed or is stored on its row, also 0, in paise. Given back, only one that was paid counts.
  select s.id, s.package_group_id, s.is_live, case when s.is_live then row_number() over (partition by s.package_group_id, s.is_live order by coalesce(s.package_session_number, 0), s.id) - 1 end as nth,
    case when l.is_paid or (s.is_live and (l.by_hand or s.therapist_commission > 0 or (l.says and not coalesce(m.is_nobodys, false)))) then
      case when l.says then greatest(0, round((coalesce(l.amount, s.price) - case when s.is_package or l.is_paid or l.by_hand or coalesce(l.amount, s.price) <= 0 then l.koott else greatest(0, l.koott) end) * 100))
           when s.therapist_commission > 0 then round(s.therapist_commission) * 100 end end as gave,
    -- Settled without an amount: an even part of its own price, less Koott's part (below).
    case when (l.is_paid or (s.is_live and l.by_hand)) and not l.says and not coalesce(s.therapist_commission > 0, false) then s.price end as own_price
  from (select t.*, t.status not in ('cancelled', 'canceled', 'refunded', 'deleted') as is_live from session t) s
  left join lateral (select x.*, not (x.amount is null and s.is_package and s.price > 0) and (x.is_paid or x.by_hand or not (x.amount is null and x.koott = 0 and s.price <= 0)) as says
    from (select h.is_paid, h.notes like '%MANUAL_COMMISSION_EDIT%' as by_hand, h.koott,
        case when h.session_amount = 0 and not h.is_paid and h.notes not like '%MANUAL_COMMISSION_EDIT%' then null else h.session_amount end as amount
      from ledger h where h.session_id = s.id and (h.is_theirs or h.is_paid)) x) l on true
  left join made m on m.id = s.id
  where s.package_group_id is not null
), rated as (
  select priced.*, coalesce(is_nobodys, false) as is_nobodys,
    case
      when psychologist_id is null then 0
      when is_package and n > 1 and followup_total > 0 and first_total > 0 and split >= 0 then round(split)
      when is_package and coalesce(set_total, 0) > 0 then round(set_total / n)
      when is_package and is_couple and per_couple > 0 then round(per_couple)
      when is_package and by_hand then round(greatest(0, case when price > 0 then price - coalesce(koott_total, 0) else 0 end) / n)
      -- Only Koott's part of the whole package: an even part of the price less that part, or of what the others left
      -- of it when the own parts do not fit any more. The paise that are left over go to the first ones.
      when is_package and asked <= rest then (even + case when nth_of_all < spare then 1 else 0 end) / 100
      when is_package then (floor(rest / open_parts) + case when open_nth < mod(rest, open_parts) then 1 else 0 end) / 100
      when is_couple and (per_couple > 0 or pays_followup) then per_couple
      when single > 0 then single
      else greatest(0, price - coalesce(koott_single, 0))
    end as rate,
    is_unknown
  from priced left join made using (id)
  -- The therapists' money of the whole package (pool), and what the others that are done left of it.
  cross join lateral (select w.paise as paid, greatest(0, w.paise - round(coalesce(koott_total, 0) * 100)) as pool,
      w.paise <= 0 and not exists (select 1 from bought b where b.purchase_id = coalesce(priced.package_group_id, priced.id) and b.paise = 0) as is_unknown
    from (select coalesce((select x.paise from worth x where x.package_group_id = priced.package_group_id), round(priced.price * 100)) as paise) w) money
  cross join lateral (select greatest(priced.n, count(m.nth)) as parts, count(m.nth) as booked, coalesce(max(m.nth) filter (where m.id = priced.id), 0) as nth_of_all,
      count(*) filter (where m.is_done) as done, greatest(0, pool - coalesce(sum(m.took) filter (where m.is_done), 0)) as rest,
      count(m.nth) filter (where not m.is_done) as open, count(m.nth) filter (where not m.is_done and m.nth < (select o.nth from member o where o.id = priced.id)) as open_nth
    from (select x.*, x.id <> priced.id and (x.gave is not null or x.own_price is not null) as is_done,
        coalesce(x.gave, round(greatest(0, x.own_price - coalesce(koott_total, 0)) / priced.n) * 100) as took
      from member x where x.package_group_id = priced.package_group_id) m) y
  cross join lateral (select greatest(1, open, parts - done) as open_parts, floor(pool / parts) as even, mod(pool, parts) as spare) z
  -- The own parts of all the open ones together, also of those that are not booked yet.
  cross join lateral (select open_parts * even + greatest(0, least(spare, booked + open_parts - open) - booked)
      + (select count(*) from member m where m.package_group_id = priced.package_group_id and m.nth < spare and (m.id = priced.id or (m.gave is null and m.own_price is null))) as asked) v
  where by_today and is_due
), paid as (
  select rated.*, is_waiting as waits, says_nothing and therapist_commission > 0 as on_session,
    greatest(case when no_row then 0 else round(coalesce(amount, case when is_package then 0 else price end) - koott_stored, 2) end,
      case when says_nothing and therapist_commission > 0 then round(therapist_commission, 2) end, 0) as amount_stored,
    case
      when is_waiting then null
      -- No row, or it says nothing: the amount on the session counts, else the rate, and for a
      -- single session that was sold below the rate its price.
      when says_nothing or is_nobodys then
        case when therapist_commission > 0 then round(therapist_commission)
             when is_package or (is_couple and per_couple > 0 and price <= 0) then rate
             else least(rate, greatest(0, price)) end
      when coalesce(amount, price) > 0 and not is_package and not by_hand then greatest(0, round(coalesce(amount, price) - greatest(0, koott_stored), 2))
      else greatest(0, round(coalesce(amount, price) - koott_stored, 2))
    end as new_api_pays
  from rated cross join lateral (select no_row or (amount is null and is_package and price > 0)
    or (not by_hand and coalesce(amount, 0) <= 0 and koott_stored = 0 and price <= 0) as says_nothing) x
  -- The other reason: only Koott's part is entered, and nobody knows what was paid for the package.
  cross join lateral (select not by_hand and not coalesce(therapist_commission > 0, false) and (no_rate or (by_koott and is_unknown)) and (says_nothing or is_nobodys) as is_waiting) w
)
select scheduled_date as session_date, id as session_id, amount_stored, rate as usual_rate, new_api_pays,
  concat_ws(', ', case when by_hand then 'typed by hand' end, case when on_session then 'amount on the session' end,
  case when waits then case when no_rate then 'waits: no rate entered' else 'waits: price of the package not known' end when rate <= 0 then 'no usual rate' end, case when since > scheduled_date then 'rate changed since' end) as note
from paid
where greatest(amount_stored, new_api_pays) > 1.5 * rate
order by scheduled_date, id;
commit;
