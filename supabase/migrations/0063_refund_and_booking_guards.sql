-- 0063 — refunds never pass what was paid, a cancelled package session is refunded or booked
-- again but not both, and one time of a therapist goes to one client (story 5.8, parallel AWS).
--
-- The API and the worker are two programs, so a lock in one program's memory cannot keep these
-- rules. Each function below takes a lock in the database, reads again what is there, and only
-- then writes, all in one transaction.
--
--   claim_refund            locks the session and the payment; adds up every other refund of it
--                           (sent, on its way, by hand, and the ones made in Razorpay's dashboard,
--                           which the API passes in), each Razorpay refund counted once by its own
--                           id; claims the request only when the total stays within the amount paid.
--   settle_refund           writes down what became of a refund Razorpay has: from its answer, its
--                           notice or its list, whichever comes first. Told twice, it changes
--                           nothing more. One that no longer fits its request (recorded by hand,
--                           refused, or the session booked again) gets a row of its own.
--                           By hand, a client's cancel request and its session are written in
--                           this one step. Without a person behind it (p_decided_by empty) it
--                           refuses a request that only staff may decide.
--   open_payment_refund     one request for a payment that could not become a booking, marked
--                           slot_taken. That mark, and nothing else, lets a job or a notice send
--                           it. Closed by staff, it stays closed: no second one, and no booking.
--                           A payment that had a session once gets none.
--   cancel_package_session  locks the purchase; cancels the session, notes the rule in force
--                           (PACKAGE_SESSION_REFUND) and opens its refund request in one step.
--                           A session whose place was booked again meanwhile gets no request.
--   change_session          every change of a session's status or therapist, and every delete of
--                           one. Refused when its money went back or is on its way, or when a
--                           session put back, or put into another purchase, finds no place left
--                           there; an open refund request is withdrawn only together with the change.
--   claim_therapist_time    locks the therapist; refuses when a session, assessment or live hold
--                           is there that the API had not seen (it reads again and decides again:
--                           lengths stay in one table, utils/sessionMeetDuration.js); then writes
--                           the hold, the session, the assessment or the move (change_session).
--                           With a purchase it also locks that and refuses when no session of it
--                           is left, or when its payment went back.
--   package_places_used     sessions of a purchase that use a place: booked, done, or cancelled
--                           with a refund open or sent.
--
-- Locks are always taken in this order: therapist, purchase, session, payment, refund request.
--
-- New columns, all empty on existing and on copied rows:
--   refund_requests.package_rule   the rule a package session was cancelled under; the client sees
--                                  a `staff` request only once staff have started the refund
--   refund_requests.refund_key     the key this refund is sent to Razorpay with: the same try again
--                                  carries the same key, so Razorpay makes it once
--   refund_requests.slot_taken     true: a payment whose time was taken while the client paid. Only
--                                  open_payment_refund writes it; older rows never have it
--   sessions.package_cancel_rule   the same, on the session (also `give_back`, which has no request)
--   sessions.duration_minutes      the length staff typed for a manual booking; empty: by package
--   slot_locks.session_minutes     how long the session being paid for is
--
-- Additions only: no row changes, no trigger, no check. sessions_no_double_booking stays. Plain
-- Postgres and Supabase. Safe to re-run. Execute is for service_role only, as 0046 and 0052.

alter table public.refund_requests add column if not exists package_rule text;
alter table public.refund_requests add column if not exists refund_key text;
alter table public.refund_requests add column if not exists slot_taken boolean;
alter table public.sessions add column if not exists package_cancel_rule text;
alter table public.sessions add column if not exists duration_minutes integer;
alter table public.slot_locks add column if not exists session_minutes integer;

create index if not exists refund_requests_payment_id_idx on public.refund_requests (payment_id);
create index if not exists refund_requests_session_id_idx on public.refund_requests (session_id);

create or replace function public.package_places_used(p_group uuid, p_except uuid default null)
returns integer
language sql
stable
set search_path = public
as $$
  select count(*)::integer
    from public.sessions s
   where s.package_group_id = p_group
     and (p_except is null or s.id <> p_except)
     and (
       s.status is null
       or s.status not in ('cancelled', 'canceled', 'no_show', 'noshow')
       or exists (select 1 from public.refund_requests r where r.session_id = s.id and r.status <> 'rejected')
       or (s.package_cancel_rule in ('staff', 'share')
           and not exists (select 1 from public.refund_requests r where r.session_id = s.id))
     );
$$;

-- Money of this session that went back or is on its way: 'sent'; a request nobody decided yet:
-- 'open'; otherwise null. p_payments: also look at the payment itself (a refund of all of it made
-- in Razorpay's dashboard has no request). The fee for a no-show is not the session's payment.
create or replace function public.session_refund_state(p_session uuid, p_payments boolean)
returns text
language sql
stable
set search_path = public
as $$
  select case
    when exists (select 1 from public.refund_requests r where r.session_id = p_session and r.status in ('processing', 'refunded')) then 'sent'
    when p_payments and exists (
      select 1 from public.sessions s
        left join public.client_packages c on c.id = s.package_group_id
        left join public.sessions f on f.id = c.first_session_id
        join public.payments p on p.id in (s.payment_id, c.payment_id, f.payment_id) or p.session_id = s.id
       where s.id = p_session and p.status = 'refunded'
         and coalesce(p.notes, '') not like 'No-show reschedule fee%') then 'sent'
    when exists (select 1 from public.refund_requests r where r.session_id = p_session and r.status in ('pending', 'failed')) then 'open'
  end;
$$;

-- Did the payment that bought this package go back, all of it? Its parts can be sent one by one,
-- and Razorpay's dashboard can send it whole.
create or replace function public.purchase_refunded(p_group uuid)
returns boolean
language sql
stable
set search_path = public
as $$
  select exists (
    select 1 from public.payments p
     where p.status = 'refunded'
       and p.id = coalesce(
         (select c.payment_id from public.client_packages c where c.id = p_group),
         (select f.payment_id from public.client_packages c join public.sessions f on f.id = c.first_session_id where c.id = p_group),
         (select q.id from public.client_packages c join public.payments q on q.session_id = c.first_session_id
           where c.id = p_group and coalesce(q.notes, '') not like 'No-show reschedule fee%' order by q.created_at limit 1),
         (select s.payment_id from public.sessions s where s.package_group_id = p_group and s.payment_id is not null order by s.created_at limit 1))
  );
$$;

create or replace function public.claim_refund(
  p_request_id uuid,
  p_amount     numeric,
  p_by_hand    boolean,
  p_outside    jsonb,
  p_decided_by uuid,
  p_note       text
) returns jsonb
language plpgsql
set search_path = public
as $$
declare
  v_key   record;
  v_row   public.refund_requests;
  v_paid  numeric;
  v_out   numeric;
  v_extra numeric;
  v_now   text;
begin
  select id, session_id, payment_id, razorpay_payment_id into v_key from public.refund_requests where id = p_request_id;
  if not found then
    return jsonb_build_object('ok', false, 'reason', 'not_found');
  end if;

  -- The session first: it is not put back to booked while its refund is claimed.
  select status into v_now from public.sessions where id = v_key.session_id for update;
  -- One refund of a payment at a time, in whichever program it runs.
  if v_key.payment_id is not null then
    select amount into v_paid from public.payments where id = v_key.payment_id for no key update;
  else
    perform pg_advisory_xact_lock(hashtextextended('refund:' || coalesce(v_key.razorpay_payment_id, v_key.id::text), 0));
  end if;

  select * into v_row from public.refund_requests where id = p_request_id for update;
  if v_row.status not in ('pending', 'failed') then
    return jsonb_build_object('ok', false, 'reason', 'status', 'status', v_row.status);
  end if;
  -- Nobody pressed anything: never for a package session that staff decide about, and never for a
  -- request whose session is gone, unless it is a payment whose time was taken.
  if p_decided_by is null and v_row.slot_taken is not true and (v_row.package_rule = 'staff' or v_row.session_id is null) then
    return jsonb_build_object('ok', false, 'reason', 'needs_staff');
  end if;
  -- Booked again, or it took place: no money for it. (By hand, a client's cancel request
  -- cancels its session in this same step.)
  if v_now is not null and v_now not in ('cancelled', 'canceled', 'refunded', 'refund_request', 'no_show', 'noshow', 'on_hold')
     and not (p_by_hand and v_row.source = 'client_request') then
    return jsonb_build_object('ok', false, 'reason', 'session_live', 'status', v_now);
  end if;
  v_paid := coalesce(nullif(v_paid, 0), v_row.amount_paid);

  select coalesce(sum(coalesce(o.amount_refunded, o.amount_suggested)), 0) into v_out
    from public.refund_requests o
   where o.id <> v_row.id
     and o.status in ('processing', 'refunded')
     and (o.payment_id = v_row.payment_id or o.razorpay_payment_id = v_row.razorpay_payment_id);

  -- What Razorpay lists and no row above stands for. A refund stands for one row only: by its own
  -- id, or, while Razorpay's answer is still awaited, by the request it was sent for. One recorded
  -- by hand never stands for a refund of Razorpay's: both went back.
  select coalesce(sum(x.amount), 0) into v_extra
    from jsonb_to_recordset(coalesce(p_outside, '[]'::jsonb)) as x(id text, amount numeric, request_id text)
   where not exists (
       select 1 from public.refund_requests o
        where o.id <> v_row.id
          and o.status in ('processing', 'refunded')
          and (o.payment_id = v_row.payment_id or o.razorpay_payment_id = v_row.razorpay_payment_id)
          and (o.razorpay_refund_id = x.id
               or (o.status = 'processing' and o.razorpay_refund_id is null and o.id::text = x.request_id))
     );

  if p_amount is null or p_amount <= 0 or p_amount > v_paid - v_out - v_extra then
    return jsonb_build_object('ok', false, 'reason', 'too_much', 'left', greatest(v_paid - v_out - v_extra, 0));
  end if;

  update public.refund_requests
     set status = case when p_by_hand then 'refunded' else 'processing' end,
         amount_refunded = p_amount,
         refunded_at = case when p_by_hand then now() else null end,
         decided_by = p_decided_by,
         decided_at = now(),
         decision_note = p_note,
         failure_reason = null,
         razorpay_refund_id = null,
         razorpay_status = case when p_by_hand then null else 'sending' end,
         -- After a try that Razorpay never answered ('not_sent': staff looked and it was not there)
         -- the key stays, so a refund that was taken after all is not made again. After a clear
         -- refusal it is a new refund.
         refund_key = case when p_by_hand or (v_row.razorpay_status = 'not_sent' and v_row.refund_key is not null) then v_row.refund_key
                           else v_row.id::text || '-' || to_char(clock_timestamp(), 'YYYYMMDDHH24MISSUS') end,
         updated_at = now()
   where id = v_row.id
   returning * into v_row;
  if p_by_hand then
    update public.sessions set status = 'refunded', updated_at = now()
     where id = v_row.session_id
       and (status in ('cancelled', 'canceled', 'refund_request', 'no_show', 'noshow')
            or (v_row.source = 'client_request' and status in ('booked', 'rescheduled', 'confirmed', 'scheduled', 'upcoming')));
  end if;
  return jsonb_build_object('ok', true, 'request', to_jsonb(v_row));
end;
$$;

-- p_key: the key this refund was sent with (null: sent before this migration). A request tried
-- again has a new key, so late news of its earlier try is not taken for the one that is out now.
create or replace function public.settle_refund(
  p_request_id uuid,
  p_refund_id  text,
  p_amount     numeric,
  p_status     text,
  p_key        text default null
) returns jsonb
language plpgsql
set search_path = public
as $$
declare
  v_key     record;
  v_row     public.refund_requests;
  v_status  text;
  v_live    boolean;
  v_done    text := case when p_status = 'processed' then 'refunded' else 'processing' end;
  v_what    text;
  v_this    boolean;
begin
  select id, session_id, payment_id into v_key from public.refund_requests
   where razorpay_refund_id = p_refund_id or id = p_request_id
   order by (razorpay_refund_id is not distinct from p_refund_id) desc limit 1;
  if not found then
    return jsonb_build_object('ok', false, 'reason', 'not_found');
  end if;
  select status into v_status from public.sessions where id = v_key.session_id for update;
  perform 1 from public.payments where id = v_key.payment_id for no key update;
  perform 1 from public.refund_requests where id = v_key.id for update;

  select * into v_row from public.refund_requests where razorpay_refund_id = p_refund_id for update;
  if found then
    if p_status = 'failed' then
      if v_row.razorpay_status = 'failed' then
        return jsonb_build_object('ok', true, 'what', 'known', 'first', false, 'request', to_jsonb(v_row));
      end if;
      -- An extra refund that did not go through needs nobody; the request's own one does.
      update public.refund_requests
         set status = case when requested_by_type = 'razorpay' then 'rejected' else 'failed' end,
             razorpay_status = 'failed', amount_refunded = null, refunded_at = null,
             failure_reason = 'Razorpay could not complete the refund (refund.failed). Try again, or refund by hand.', updated_at = now()
       where id = v_row.id returning * into v_row;
      v_what := 'failed';
    elsif v_row.razorpay_status = 'failed' then
      -- Told late about a refund that has failed since.
      return jsonb_build_object('ok', true, 'what', 'known', 'first', false, 'request', to_jsonb(v_row));
    else
      if v_done = 'refunded' then
        update public.refund_requests
           set status = 'refunded', razorpay_status = 'processed', amount_refunded = coalesce(p_amount, amount_refunded),
               refunded_at = coalesce(refunded_at, now()), failure_reason = null, updated_at = now()
         where id = v_row.id returning * into v_row;
      end if;
      v_what := 'known';
    end if;
  else
    select * into v_row from public.refund_requests where id = p_request_id for update;
    v_this := p_key is null or v_row.refund_key is null or p_key = v_row.refund_key;
    if p_status = 'failed' then
      -- A failure of another try than the one that is out now changes nothing. An older refund has no
      -- key, and is not the answer to a try that has one.
      if v_row.status <> 'processing' or v_row.razorpay_refund_id is not null or p_key is distinct from v_row.refund_key then
        return jsonb_build_object('ok', true, 'what', 'known', 'first', false, 'request', to_jsonb(v_row));
      end if;
      update public.refund_requests
         set status = 'failed', razorpay_refund_id = p_refund_id, razorpay_status = 'failed', amount_refunded = null, refunded_at = null,
             failure_reason = 'Razorpay could not complete the refund (refund.failed). Try again, or refund by hand.', updated_at = now()
       where id = v_row.id returning * into v_row;
      v_what := 'failed';
    else
      v_live := v_status is not null and v_status not in ('cancelled', 'canceled', 'refunded', 'refund_request', 'no_show', 'noshow', 'on_hold');
      if (v_row.status = 'processing' and v_row.razorpay_refund_id is null and v_this)
         or (v_row.status in ('pending', 'failed') and (v_row.razorpay_refund_id is null or v_row.razorpay_status = 'failed') and not v_live) then
        update public.refund_requests
           set status = v_done, razorpay_refund_id = p_refund_id, razorpay_status = p_status,
               amount_refunded = coalesce(p_amount, amount_refunded, amount_suggested),
               refunded_at = case when v_done = 'refunded' then now() end, failure_reason = null, updated_at = now()
         where id = v_row.id returning * into v_row;
        v_what := 'request';
      else
        -- The money went back, but not for this request as it stands now.
        insert into public.refund_requests (
          payment_id, client_id, psychologist_id, razorpay_payment_id, currency, amount_paid, amount_suggested, amount_refunded,
          source, reason, requested_by_type, status, razorpay_refund_id, razorpay_status, refunded_at)
        values (
          v_row.payment_id, v_row.client_id, v_row.psychologist_id, v_row.razorpay_payment_id, v_row.currency, v_row.amount_paid,
          p_amount, p_amount, 'system',
          'Razorpay sent this refund too, while its request ' || v_row.id || ' was already '
            || case when v_row.status = 'refunded' then 'refunded' when v_row.status = 'rejected' then 'closed without a refund' else 'open again' end
            || coalesce(' (session ' || v_row.session_id || ')', '') || '. Please check it with the client.',
          'razorpay', v_done, p_refund_id, p_status, case when v_done = 'refunded' then now() end)
        returning * into v_row;
        v_what := 'extra';
      end if;
    end if;
  end if;

  if v_what = 'failed' then
    -- No money went back: the payment is paid again, and the session cancelled, not "refunded".
    update public.payments set status = 'success', updated_at = now() where id = v_row.payment_id and status = 'refunded';
    if v_row.session_id is not null then
      update public.sessions set status = 'canceled', updated_at = now() where id = v_row.session_id and status = 'refunded';
    end if;
  else
    if v_row.session_id is not null then
      update public.sessions set status = 'refunded', updated_at = now()
       where id = v_row.session_id and status in ('cancelled', 'canceled', 'refund_request', 'no_show', 'noshow');
    end if;
    -- "refunded" from when all of the payment is on its way back.
    update public.payments p set status = 'refunded', updated_at = now()
     where p.id = v_row.payment_id and p.status <> 'refunded' and p.amount > 0
       and p.amount <= (select coalesce(sum(o.amount_refunded), 0) from public.refund_requests o
                         where o.payment_id = p.id and (o.status = 'refunded' or (o.status = 'processing' and o.razorpay_refund_id is not null)));
  end if;
  return jsonb_build_object('ok', true, 'what', v_what, 'first', v_what in ('request', 'extra'), 'request', to_jsonb(v_row));
end;
$$;

create or replace function public.open_payment_refund(p_payment_id uuid, p_request jsonb)
returns jsonb
language plpgsql
set search_path = public
as $$
declare
  v_row     public.refund_requests;
  v_booked  uuid;
  v_order   text;
begin
  select razorpay_order_id into v_order from public.payments where id = p_payment_id for no key update;
  if not found then
    return jsonb_build_object('ok', false, 'reason', 'not_found');
  end if;
  select * into v_row from public.refund_requests where payment_id = p_payment_id and slot_taken order by created_at limit 1;
  if found then
    if v_row.status = 'rejected' then
      return jsonb_build_object('ok', false, 'reason', 'closed', 'request', to_jsonb(v_row));
    end if;
    return jsonb_build_object('ok', true, 'created', false, 'request', to_jsonb(v_row));
  end if;
  -- It became a booking after all, a moment ago: nothing to give back.
  select id into v_booked from public.sessions
   where payment_id = p_payment_id and (status is null or status not in ('cancelled', 'canceled', 'refunded')) limit 1;
  if found then
    return jsonb_build_object('ok', false, 'reason', 'booked', 'session_id', v_booked);
  end if;
  -- It had its session, which was cancelled or deleted since: that money is for staff to decide.
  if exists (select 1 from public.sessions where payment_id = p_payment_id)
     or exists (select 1 from public.client_packages where payment_id = p_payment_id)
     or exists (select 1 from public.slot_locks where order_id = v_order and status = 'SESSION_CREATED')
     or exists (select 1 from public.refund_requests where payment_id = p_payment_id and requested_by_type is distinct from 'razorpay') then
    return jsonb_build_object('ok', false, 'reason', 'was_booked');
  end if;
  insert into public.refund_requests (
    payment_id, client_id, psychologist_id, razorpay_payment_id, currency, amount_paid, amount_suggested, source, reason, requested_by_type, slot_taken)
  select p_payment_id, x.client_id, x.psychologist_id, x.razorpay_payment_id, coalesce(x.currency, 'INR'),
         x.amount_paid, x.amount_suggested, 'system', x.reason, 'system', true
    from jsonb_populate_record(null::public.refund_requests, p_request) as x
  returning * into v_row;
  return jsonb_build_object('ok', true, 'created', true, 'request', to_jsonb(v_row));
end;
$$;

create or replace function public.cancel_package_session(
  p_session_id uuid,
  p_group      uuid,
  p_total      integer,
  p_status     text,
  p_rule       text,
  p_live       text[],
  p_request    jsonb
) returns jsonb
language plpgsql
set search_path = public
as $$
declare
  v_session record;
  v_open    public.refund_requests;
  v_others  integer;
  v_rule    text := p_rule;
  v_made    boolean := false;
  v_share   numeric := coalesce((p_request ->> 'amount_suggested')::numeric, 0);
  v_left    numeric;
  v_asked   integer;
begin
  perform pg_advisory_xact_lock(hashtextextended('package:' || coalesce(p_group, p_session_id)::text, 0));

  select id, status into v_session from public.sessions where id = p_session_id for update;
  if not found then
    return jsonb_build_object('ok', false, 'reason', 'not_found');
  end if;
  -- With p_live, only a session still booked is cancelled (a client pressing twice cancels once).
  if p_live is not null and not (v_session.status = any (p_live)) then
    return jsonb_build_object('ok', false, 'reason', 'not_live', 'status', v_session.status);
  end if;

  select * into v_open from public.refund_requests
   where session_id = p_session_id and status <> 'rejected'
   order by created_at desc limit 1;
  if found and v_open.status = 'refunded' then
    return jsonb_build_object('ok', false, 'reason', 'refunded', 'status', v_session.status);
  end if;

  -- Its place was booked again since it was cancelled: no money for it as well.
  if v_open.id is null and p_group is not null and p_total is not null then
    v_others := public.package_places_used(p_group, p_session_id);
    if v_others >= p_total then
      v_rule := 'give_back';
    end if;
  end if;

  update public.sessions
     set status = p_status, package_cancel_rule = v_rule,
         updated_at = case when status is distinct from p_status then now() else updated_at end
   where id = p_session_id;

  if v_open.id is null and v_rule <> 'give_back' and p_request is not null then
    -- The shares add up to what was paid, also when a place was used twice: a paisa too many or
    -- too few is put right here, under the lock.
    if v_share > 0 and p_total > 1 then
      select (p_request ->> 'amount_paid')::numeric - coalesce(sum(coalesce(r.amount_refunded, r.amount_suggested)), 0), count(*)
        into v_left, v_asked
        from public.refund_requests r
       where r.payment_id = (p_request ->> 'payment_id')::uuid and r.session_id is not null
         and r.session_id <> p_session_id and r.status <> 'rejected';
      if abs(v_left - v_share) <= p_total * 0.01 and (v_asked = p_total - 1 or v_share > v_left) then
        v_share := v_left;
      end if;
    end if;
    insert into public.refund_requests (
      session_id, payment_id, client_id, psychologist_id, razorpay_payment_id, currency,
      amount_paid, amount_suggested, source, reason, requested_by_type, requested_by_id, package_rule)
    select p_session_id, x.payment_id, x.client_id, x.psychologist_id, x.razorpay_payment_id, coalesce(x.currency, 'INR'),
           coalesce(x.amount_paid, 0), v_share, coalesce(x.source, 'staff'), x.reason,
           x.requested_by_type, x.requested_by_id, v_rule
      from jsonb_populate_record(null::public.refund_requests, p_request) as x
    returning * into v_open;
    v_made := true;
  end if;

  return jsonb_build_object('ok', true, 'rule', v_rule, 'created', v_made,
    'request', case when v_open.id is null then null else to_jsonb(v_open) end);
end;
$$;

-- p_was: what the API read, each compared when it is there: status, psychologist_id, scheduled_date,
-- scheduled_time, updated_at; status_in: a list of statuses it may have.
create or replace function public.change_session(
  p_id     uuid,
  p_patch  jsonb,
  p_was    jsonb,
  p_delete boolean default false
) returns jsonb
language plpgsql
set search_path = public
as $$
declare
  c_free    constant text[] := array['cancelled', 'canceled', 'no_show', 'noshow'];
  c_ended   constant text[] := array['cancelled', 'canceled', 'refunded', 'refund_request'];
  v_groups  uuid[];
  v_group   uuid;
  v_s       public.sessions;
  v_to      text;
  v_state   text;
  v_total   integer;
  v_patch   jsonb := p_patch;
  v_cols    text;
  v_out     jsonb;
  v_undone  integer := 0;
  v_other   boolean;
begin
  select array_agg(g order by g) into v_groups from (
    select package_group_id as g from public.sessions where id = p_id
    union select nullif(p_patch ->> 'package_group_id', '')::uuid) x where g is not null;
  if v_groups is not null then
    foreach v_group in array v_groups loop
      perform pg_advisory_xact_lock(hashtextextended('package:' || v_group::text, 0));
    end loop;
  end if;

  select * into v_s from public.sessions where id = p_id for update;
  if not found then
    return jsonb_build_object('ok', false, 'reason', 'not_found');
  end if;
  if (p_was ? 'status' and v_s.status is distinct from p_was ->> 'status')
     or (p_was ? 'status_in' and not coalesce(p_was -> 'status_in' ? v_s.status, false))
     or (p_was ? 'psychologist_id' and v_s.psychologist_id is distinct from (p_was ->> 'psychologist_id')::uuid)
     or (p_was ? 'scheduled_date' and v_s.scheduled_date is distinct from (p_was ->> 'scheduled_date')::date)
     or (p_was ? 'scheduled_time' and left(v_s.scheduled_time::text, 5) is distinct from left(p_was ->> 'scheduled_time', 5))
     or (p_was ? 'updated_at' and v_s.updated_at is distinct from (p_was ->> 'updated_at')::timestamptz) then
    return jsonb_build_object('ok', false, 'reason', 'session_changed', 'status', v_s.status);
  end if;

  if p_delete then
    v_state := public.session_refund_state(p_id, true);
    if v_state is not null then
      return jsonb_build_object('ok', false, 'reason', case v_state when 'sent' then 'refunded' else 'refund_open' end);
    end if;
    -- A purchase keeps pointing at a session of its own (its foreign key would stop the delete).
    update public.client_packages c
       set first_session_id = (select o.id from public.sessions o where o.package_group_id = c.id and o.id <> p_id order by o.created_at, o.id limit 1)
     where c.first_session_id = p_id;
    delete from public.sessions where id = p_id;
    return jsonb_build_object('ok', true, 'row', to_jsonb(v_s));
  end if;

  v_to := case when p_patch ? 'status' then p_patch ->> 'status' else v_s.status end;
  -- Its money went back, or is on its way: it stays cancelled, with the therapist it had. The
  -- payment is asked too for a session that had already ended; one of a package that is still
  -- booked may take place, whatever became of the rest of the payment.
  if (v_to is distinct from v_s.status and not coalesce(v_to = any (c_ended), false))
     or (p_patch ? 'psychologist_id' and (p_patch ->> 'psychologist_id')::uuid is distinct from v_s.psychologist_id) then
    if public.session_refund_state(p_id, v_s.status = any (c_ended || c_free)) = 'sent' then
      return jsonb_build_object('ok', false, 'reason', 'refunded');
    end if;
  end if;

  -- Back to a status that uses one of the package's places, or into another purchase: only while
  -- there is one.
  v_group := case when p_patch ? 'package_group_id' then nullif(p_patch ->> 'package_group_id', '')::uuid else v_s.package_group_id end;
  v_other := v_group is distinct from v_s.package_group_id
    or (p_patch ? 'package_id' and nullif(p_patch ->> 'package_id', '')::uuid is distinct from v_s.package_id);
  if (v_other or v_s.status = any (c_free))
     and (not coalesce(v_to = any (c_free || c_ended), false)
          or (v_other and exists (select 1 from public.refund_requests r where r.session_id = p_id and r.status <> 'rejected'))) then
    if v_group is not null then
      select coalesce(c.total_sessions, c.session_count) into v_total from public.client_packages c where c.id = v_group;
      v_total := coalesce(v_total, v_s.session_count);
      if v_total is not null and public.package_places_used(v_group, p_id) >= v_total then
        return jsonb_build_object('ok', false, 'reason', 'no_place');
      end if;
      if v_group is distinct from v_s.package_group_id and public.purchase_refunded(v_group) then
        return jsonb_build_object('ok', false, 'reason', 'purchase_refunded');
      end if;
    end if;
  end if;

  if v_s.status = any (c_ended) and not coalesce(v_to = any (c_ended), false) then
    v_patch := v_patch || jsonb_build_object('package_cancel_rule', null);
  end if;
  select string_agg(quote_ident(k), ', ' order by k) into v_cols from jsonb_object_keys(v_patch) as k;
  if v_cols is not null then
    execute format('update public.sessions as t set (%s) = row (%s) from jsonb_populate_record(null::public.sessions, $1) as v where t.id = $2 returning to_jsonb(t)',
                   v_cols, (select string_agg('v.' || quote_ident(k), ', ' order by k) from jsonb_object_keys(v_patch) as k))
      into v_out using v_patch, p_id;
  else
    v_out := to_jsonb(v_s);
  end if;

  -- No longer cancelled: it is not refunded as well.
  if v_s.status = any (c_ended || c_free) and v_to is distinct from v_s.status and not coalesce(v_to = any (c_ended), false) then
    update public.refund_requests
       set status = 'rejected', decided_at = now(), updated_at = now(),
           decision_note = case when v_to = any (c_free) then 'Withdrawn: the session is a no-show now' else 'Withdrawn: the session is booked again' end
     where session_id = p_id and status in ('pending', 'failed');
    get diagnostics v_undone = row_count;
  end if;
  return jsonb_build_object('ok', true, 'row', v_out, 'withdrawn', v_undone);
end;
$$;

create or replace function public.claim_therapist_time(
  p_therapist        uuid,
  p_from             date,
  p_to               date,
  p_session_statuses text[],
  p_lock_statuses    text[],
  p_now              timestamptz,
  p_seen             text[],
  p_write            jsonb
) returns jsonb
language plpgsql
set search_path = public
as $$
declare
  v_table text := p_write ->> 'table';
  v_row   jsonb := p_write -> 'row';
  v_id    uuid := nullif(p_write ->> 'id', '')::uuid;
  v_group uuid := nullif(p_write ->> 'group', '')::uuid;
  v_new   integer;
  v_cols  text;
  v_out   jsonb;
begin
  if v_table is null or v_table not in ('sessions', 'slot_locks', 'assessment_sessions') then
    raise exception 'claim_therapist_time writes sessions, assessment_sessions and slot_locks only';
  end if;

  perform pg_advisory_xact_lock(hashtextextended('therapist:' || p_therapist::text, 0));

  select count(*) into v_new from (
    select 's|' || s.id || '|' || to_char(s.scheduled_date, 'YYYY-MM-DD') || '|' || left(s.scheduled_time::text, 5)
           || '|' || coalesce(s.package_id::text, '') || '|' || coalesce(s.session_type::text, '') || '|' || coalesce(s.duration_minutes::text, '') as key -- all that says how long it is
      from public.sessions s
     where s.psychologist_id = p_therapist and s.scheduled_date between p_from and p_to
       and s.scheduled_time is not null and s.status = any (p_session_statuses)
    union all
    select 'a|' || a.id || '|' || to_char(a.scheduled_date, 'YYYY-MM-DD') || '|' || left(a.scheduled_time::text, 5)
      from public.assessment_sessions a
     where a.psychologist_id = p_therapist and a.scheduled_date between p_from and p_to
       and a.scheduled_time is not null and a.status in ('booked', 'reserved', 'rescheduled', 'reschedule_requested')
    union all
    select 'l|' || l.id || '|' || to_char(l.scheduled_date, 'YYYY-MM-DD') || '|' || left(l.scheduled_time::text, 5)
      from public.slot_locks l
     where l.psychologist_id = p_therapist and l.scheduled_date between p_from and p_to
       and l.status = any (p_lock_statuses) and l.slot_expires_at > p_now
  ) busy
  where not (busy.key = any (coalesce(p_seen, '{}'::text[])));
  if v_new > 0 then
    return jsonb_build_object('ok', false, 'reason', 'changed');
  end if;

  if v_group is not null then
    perform pg_advisory_xact_lock(hashtextextended('package:' || v_group::text, 0));
    if public.package_places_used(v_group, v_id) >= (p_write ->> 'total')::integer then
      return jsonb_build_object('ok', false, 'reason', 'no_place');
    end if;
    if public.purchase_refunded(v_group) then
      return jsonb_build_object('ok', false, 'reason', 'purchase_refunded');
    end if;
  end if;

  if v_table = 'sessions' and v_id is not null then
    return public.change_session(v_id, v_row, p_write -> 'was');
  end if;

  select string_agg(quote_ident(k), ', ' order by k) into v_cols from jsonb_object_keys(v_row) as k;
  if v_id is null then
    -- A payment whose money is going back, because its time was taken, never becomes a booking,
    -- also when staff closed that request.
    if v_table = 'sessions' and v_row ->> 'payment_id' is not null then
      perform 1 from public.payments where id = (v_row ->> 'payment_id')::uuid for no key update;
      if exists (select 1 from public.refund_requests r
                  where r.payment_id = (v_row ->> 'payment_id')::uuid and r.slot_taken) then
        return jsonb_build_object('ok', false, 'reason', 'payment_refunding');
      end if;
      -- One payment, one session, also when that was cancelled since. Only a package that staff book
      -- up front has the same payment, and the same group, on every row.
      if exists (select 1 from public.sessions s
                  where s.payment_id = (v_row ->> 'payment_id')::uuid
                    and (s.package_group_id is null or s.package_group_id is distinct from nullif(v_row ->> 'package_group_id', '')::uuid)) then
        return jsonb_build_object('ok', false, 'reason', 'payment_used');
      end if;
    end if;
    execute format('insert into public.%I as t (%s) select %s from jsonb_populate_record(null::public.%I, $1) returning to_jsonb(t)',
                   v_table, v_cols, v_cols, v_table)
      into v_out using v_row;
  else
    -- An assessment, only as the API read it.
    execute format('update public.assessment_sessions as t set (%s) = (select %s from jsonb_populate_record(null::public.assessment_sessions, $1)) '
                   'where t.id = $2 and t.status is not distinct from $3 and t.psychologist_id is not distinct from $4 '
                   'and t.scheduled_date is not distinct from $5 and left(t.scheduled_time::text, 5) is not distinct from left($6, 5) returning to_jsonb(t)',
                   v_cols, v_cols)
      into v_out using v_row, v_id, p_write -> 'was' ->> 'status', (p_write -> 'was' ->> 'psychologist_id')::uuid,
        (p_write -> 'was' ->> 'scheduled_date')::date, p_write -> 'was' ->> 'scheduled_time';
    if v_out is null then
      return jsonb_build_object('ok', false, 'reason', 'session_changed');
    end if;
  end if;
  return jsonb_build_object('ok', true, 'row', v_out);
end;
$$;

revoke execute on function public.package_places_used(uuid, uuid) from public, anon, authenticated;
grant execute on function public.package_places_used(uuid, uuid) to service_role;
revoke execute on function public.purchase_refunded(uuid) from public, anon, authenticated;
grant execute on function public.purchase_refunded(uuid) to service_role;
revoke execute on function public.claim_refund(uuid, numeric, boolean, jsonb, uuid, text) from public, anon, authenticated;
grant execute on function public.claim_refund(uuid, numeric, boolean, jsonb, uuid, text) to service_role;
revoke execute on function public.cancel_package_session(uuid, uuid, integer, text, text, text[], jsonb) from public, anon, authenticated;
grant execute on function public.cancel_package_session(uuid, uuid, integer, text, text, text[], jsonb) to service_role;
revoke execute on function public.session_refund_state(uuid, boolean) from public, anon, authenticated;
grant execute on function public.session_refund_state(uuid, boolean) to service_role;
revoke execute on function public.settle_refund(uuid, text, numeric, text, text) from public, anon, authenticated;
grant execute on function public.settle_refund(uuid, text, numeric, text, text) to service_role;
revoke execute on function public.open_payment_refund(uuid, jsonb) from public, anon, authenticated;
grant execute on function public.open_payment_refund(uuid, jsonb) to service_role;
revoke execute on function public.change_session(uuid, jsonb, jsonb, boolean) from public, anon, authenticated;
grant execute on function public.change_session(uuid, jsonb, jsonb, boolean) to service_role;
revoke execute on function public.claim_therapist_time(uuid, date, date, text[], text[], timestamptz, text[], jsonb) from public, anon, authenticated;
grant execute on function public.claim_therapist_time(uuid, date, date, text[], text[], timestamptz, text[], jsonb) to service_role;

comment on column public.refund_requests.package_rule is
  'PACKAGE_SESSION_REFUND when a package session was cancelled (staff or share); empty for a single session.';
comment on column public.refund_requests.refund_key is
  'The X-Refund-Idempotency key this refund is sent to Razorpay with.';
comment on column public.refund_requests.slot_taken is
  'True: the time was taken while the client paid. Only such a request is ever sent by a job or a notice.';
comment on column public.sessions.package_cancel_rule is
  'PACKAGE_SESSION_REFUND when this package session was cancelled: staff, share or give_back.';
comment on column public.sessions.duration_minutes is
  'Minutes staff typed for a manual booking. Empty: the length of its package (utils/sessionMeetDuration.js).';
comment on column public.slot_locks.session_minutes is
  'Minutes of the session being paid for. Empty: by the package of its payment.';

notify pgrst, 'reload schema';

-- Rollback (koott-b before this story does not call or read any of it):
--   drop function if exists public.claim_therapist_time(uuid, date, date, text[], text[], timestamptz, text[], jsonb);
--   drop function if exists public.change_session(uuid, jsonb, jsonb, boolean);
--   drop function if exists public.open_payment_refund(uuid, jsonb);
--   drop function if exists public.settle_refund(uuid, text, numeric, text, text);
--   drop function if exists public.session_refund_state(uuid, boolean);
--   drop function if exists public.cancel_package_session(uuid, uuid, integer, text, text, text[], jsonb);
--   drop function if exists public.claim_refund(uuid, numeric, boolean, jsonb, uuid, text);
--   drop function if exists public.purchase_refunded(uuid);
--   drop function if exists public.package_places_used(uuid, uuid);
--   alter table public.slot_locks drop column if exists session_minutes;
--   alter table public.sessions drop column if exists duration_minutes, drop column if exists package_cancel_rule;
--   alter table public.refund_requests drop column if exists package_rule, drop column if exists refund_key, drop column if exists slot_taken;
