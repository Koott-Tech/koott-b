-- 0061 — a therapist's payout is settled whole and once (story 5.5, criterion 7).
--
--   settle_therapist_payout(p_psychologist_id, p_sessions, p_tds_percent, p_payout_date, p_notes, p_user_id)
--     Records one payout and marks every session in it as paid, in one transaction: all of it or
--     nothing. Mark as paid used to insert the payout first and then update the sessions'
--     commission rows in further requests; when one of those failed, a payout stayed recorded for
--     sessions still shown as unpaid, and two people pressing at the same moment on two servers
--     could each record one.
--
--     p_sessions: one element per session, with what koott-b worked out and what it read to do so:
--       { "id", "amount", "koott",                       the figures to save, in rupees
--         "scheduled_date", "price", "therapist_commission",
--         "ledger_id", "ledger_amount", "ledger_koott" }  null where there was none
--     The therapist's share is amount − koott. The payout's total, TDS and net are worked out
--     here from those rows.
--
--     It locks the sessions, always in order of id, so two payouts take turns and cannot wait for
--     each other. Then it reads again what decided the amounts. Nothing is written unless every
--     session is still payable (completed, or the client did not show up), still this therapist's,
--     on the same day, at the same price and with the same commission row, and not yet paid.
--     → jsonb { "ok": true, "payout": {the payouts row}, "sessions": n, "therapist_total": numeric }
--       or    { "ok": false, "reason": "already_paid" | "changed" | "nothing_to_pay" }
--     It also touches the sessions' updated_at. A move to another therapist that read the session
--     before this payout is saved only if updated_at is still what it read (utils/settledSession.js),
--     so it is refused after it. Where the table has its updated_at trigger (0001), that puts the
--     time this payout began there instead, which is as new to the move. Production's database
--     lists no such trigger, so the value is set here and nothing relies on one.
--     It waits at most 5 seconds for a lock, then fails with 55P03 (lock_not_available); nothing
--     is saved then.
--
-- Only POST /finance/payouts/mark-paid (services/payouts.js) calls it, and does not mark anything
-- without it: this file must be applied before that API is deployed.
--
-- Execute is revoked from public, anon and authenticated and granted to service_role only, as
-- 0046 does for every function. security invoker (the default). Applying it changes no table, column or
-- row, and it needs no unique index on commission_history.session_id (production has none).
-- Safe to re-run (create or replace). Plain Postgres 17 and Supabase.

create or replace function public.settle_therapist_payout(
  p_psychologist_id uuid,
  p_sessions        jsonb,
  p_tds_percent     numeric,
  p_payout_date     date,
  p_notes           text,
  p_user_id         uuid
) returns jsonb
language plpgsql
set search_path = public
set lock_timeout = '5s'
as $$
declare
  v_ids       uuid[];
  v_count     integer;
  v_found     integer;
  v_paid      integer;
  v_changed   integer;
  v_updated   integer;
  v_inserted  integer;
  v_therapist numeric;
  v_koott     numeric;
  v_tds       numeric;
  v_payout    public.payouts%rowtype;
begin
  select array_agg(distinct (e ->> 'id')::uuid), count(*)
    into v_ids, v_count
    from jsonb_array_elements(coalesce(p_sessions, '[]'::jsonb)) as e;

  if v_count = 0 then
    return jsonb_build_object('ok', false, 'reason', 'nothing_to_pay');
  end if;
  if cardinality(v_ids) <> v_count then
    raise exception 'settle_therapist_payout: a session is listed twice';
  end if;

  -- Take turns. Every later statement sees what the payout before this one committed.
  perform 1 from public.sessions s where s.id = any (v_ids) order by s.id for update;
  get diagnostics v_found = row_count;
  perform 1 from public.commission_history h where h.session_id = any (v_ids) order by h.id for update;

  select count(distinct h.session_id) into v_paid
    from public.commission_history h
   where h.session_id = any (v_ids) and lower(h.payment_status) = 'paid';
  if v_paid = v_count then
    return jsonb_build_object('ok', false, 'reason', 'already_paid');
  end if;

  select count(*) into v_changed
    from jsonb_to_recordset(p_sessions) as x(
           id uuid, amount numeric, koott numeric, scheduled_date date, price numeric,
           therapist_commission numeric, ledger_id uuid, ledger_amount numeric, ledger_koott numeric)
    join public.sessions s on s.id = x.id
    left join public.commission_history h on h.id = x.ledger_id and h.session_id = x.id
   where s.psychologist_id is distinct from p_psychologist_id
      or lower(s.status) not in ('completed', 'no_show', 'noshow')
      or s.status is null
      or s.session_type = 'free_assessment'
      or s.scheduled_date is distinct from x.scheduled_date
      or (s.price is null) <> (x.price is null)
      or abs(s.price - x.price) >= 0.005
      or (s.therapist_commission is null) <> (x.therapist_commission is null)
      or abs(s.therapist_commission - x.therapist_commission) >= 0.005
      or (x.ledger_id is not null and h.id is null)
      or (h.session_amount is null) <> (x.ledger_amount is null)
      or abs(h.session_amount - x.ledger_amount) >= 0.005
      or (h.commission_amount is null) <> (x.ledger_koott is null)
      or abs(h.commission_amount - x.ledger_koott) >= 0.005
      or (x.ledger_id is null and exists (select 1 from public.commission_history n where n.session_id = x.id));
  if v_found <> v_count or v_paid > 0 or v_changed > 0 then
    return jsonb_build_object('ok', false, 'reason', 'changed');
  end if;

  select sum(round(x.amount, 2) - round(x.koott, 2)), sum(round(x.koott, 2))
    into v_therapist, v_koott
    from jsonb_to_recordset(p_sessions) as x(amount numeric, koott numeric);
  if v_therapist is null or v_koott is null then
    raise exception 'settle_therapist_payout: an amount is missing';
  end if;
  v_tds := round(v_therapist * p_tds_percent / 100, 2);

  insert into public.payouts (
    id, psychologist_id, payout_date, total_commission, tds_amount, tds_percentage, net_payout,
    payment_method, status, processed_by, processed_at, notes, created_by, created_at, updated_at)
  values (
    gen_random_uuid(), p_psychologist_id, p_payout_date, v_koott, v_tds, p_tds_percent, v_therapist - v_tds,
    'other', 'paid', p_user_id, now(), p_notes, p_user_id, now(), now())
  returning * into v_payout;

  update public.commission_history h
     set session_amount = round(x.amount, 2),
         commission_amount = round(x.koott, 2),
         psychologist_id = p_psychologist_id,
         payment_status = 'paid',
         updated_at = now()
    from jsonb_to_recordset(p_sessions) as x(id uuid, amount numeric, koott numeric, ledger_id uuid)
   where h.id = x.ledger_id and h.session_id = x.id;
  get diagnostics v_updated = row_count;

  insert into public.commission_history (
    id, session_id, psychologist_id, payment_id, session_amount, commission_amount, payment_status, created_at, updated_at)
  select gen_random_uuid(), x.id, p_psychologist_id, s.payment_id, round(x.amount, 2), round(x.koott, 2), 'paid', now(), now()
    from jsonb_to_recordset(p_sessions) as x(id uuid, amount numeric, koott numeric, ledger_id uuid)
    join public.sessions s on s.id = x.id
   where x.ledger_id is null;
  get diagnostics v_inserted = row_count;

  if v_updated + v_inserted <> v_count then
    raise exception 'settle_therapist_payout: % of % sessions were marked', v_updated + v_inserted, v_count;
  end if;

  update public.sessions set updated_at = clock_timestamp() where id = any (v_ids);

  return jsonb_build_object('ok', true, 'payout', to_jsonb(v_payout), 'sessions', v_count, 'therapist_total', v_therapist);
end;
$$;

revoke execute on function public.settle_therapist_payout(uuid, jsonb, numeric, date, text, uuid) from public, anon, authenticated;
grant execute on function public.settle_therapist_payout(uuid, jsonb, numeric, date, text, uuid) to service_role;

comment on function public.settle_therapist_payout(uuid, jsonb, numeric, date, text, uuid) is
  'Story 5.5: records one therapist payout and marks its sessions paid, all or nothing and once. Service role only.';
