-- A therapist's rate sheet is saved whole or not at all (follow-up of story 5.3).
--
-- Finance's page set the old sheet to inactive in one request and saved the new one in the next. When
-- the second failed, the therapist had no active sheet. It always failed on a database made by these
-- migrations: koott-b writes doctor_commissions.created_by, which only production has. And a second
-- save on the same day changed the sheet it had just set to inactive, and left it so.
--
--   created_by   added where it is missing, as production has it. Production's stays as it is
--   save_therapist_rates(therapist, first day, today in India, the rates that were typed, who)
--       The sheet that begins on that day is changed (a rate that was not sent keeps its value), else
--       a new one is made; it is active, and every other sheet of the therapist is not. Two people at
--       once take turns, so one sheet is active at the end. → the sheet
--
-- And what koott-b writes on a normal day into columns the database did not have, so it was lost:
--   assessment_sessions   how a therapist completes one: the day, report, summary and notes (it answered 500)
--   assessment_sessions.google_calendar_event_id   a uuid until now. Google's ids are none, so the meeting's
--                         link was not kept with the session either: they are saved together
--
-- effective_from is a date on production's structure and a timestamp here: both hold the day at 00:00.
-- The change of type writes assessment_sessions again, with the table locked meanwhile: well under a
-- second for some thousand rows, and only the first time. koott-b of before this file works on with it.
-- Safe to run twice. Plain Postgres and Supabase.

alter table public.doctor_commissions add column if not exists created_by uuid;

alter table public.assessment_sessions
  add column if not exists completion_date timestamptz,
  add column if not exists report          text,
  add column if not exists session_summary text,
  add column if not exists session_notes   text;
alter table public.assessment_sessions alter column google_calendar_event_id type text using google_calendar_event_id::text;

-- Deleting a client (0080) knows these columns too. Both functions are 0080's, whole, and more:
--   client_kept_columns   an assessment session keeps the day it was completed. Its texts are emptied
--   client_erased_guard   and its calendar entry and the files its report names are removed as well
create or replace function public.client_kept_columns() returns jsonb
language sql immutable
as $$ select jsonb_build_object(
  'clients', 'id created_at updated_at erased_at | first_name last_name reminder_whatsapp reminder_email',
  'payments', 'id client_id psychologist_id package_id session_id assessment_session_id amount currency status payment_status payment_method provider provider_payment_id order_id razorpay_order_id razorpay_payment_id receipt session_type session_count package_type package_group_id remaining_sessions scheduled_date scheduled_time admin_created record_only payment_screenshot_uploaded payment_received_date created_by paid_at completed_at failed_at created_at updated_at coupon_id coupon_code discount_amount original_amount payment_channel gateway_fee tax_amount tax_rate tax_mode plan_id provider_order_id | razorpay_params razorpay_response notes reference_number transaction_id',
  'sessions', 'id client_id psychologist_id original_psychologist_id package_id payment_id package_group_id package_session_number session_count session_type status source price amount therapist_commission scheduled_date scheduled_time original_scheduled_date original_scheduled_time booking_created_at completion_date is_first_session reschedule_count notified_at reminder_sent notification_alert_sent email_sent_at whatsapp_sent_at payment_verified payment_verified_at locally_modified created_at updated_at coupon_code discount_amount no_show_by package_cancel_rule duration_minutes booked_by sheet_synced_at wix_booking_id wix_order_number whatsapp_retry_count | wix_payload',
  'client_packages', 'id client_id psychologist_id package_id first_session_id package_type session_count remaining_sessions price status purchased_at created_at updated_at amount_paid total_amount total_sessions validity_days valid_until plan_id payment_id expires_at plan_therapist_types',
  'assessment_sessions', 'id assessment_id assessment_slug client_id psychologist_id payment_id session_number amount currency scheduled_date scheduled_time status created_at updated_at reschedule_count assessment_title completion_date',
  'refund_requests', 'id session_id payment_id client_id psychologist_id razorpay_payment_id currency amount_paid amount_suggested amount_refunded source requested_by_type status razorpay_refund_id razorpay_status decided_by decided_at refunded_at created_at updated_at package_rule refund_key slot_taken',
  'receipts', 'id session_id payment_id receipt_number short_receipt_number transaction_id created_at updated_at file_size receipt_number_long client_id amount currency issued_at | receipt_details',
  'commission_history', 'id session_id psychologist_id payment_id session_amount commission_amount company_revenue net_company_revenue payment_status session_date created_at updated_at amount commission_rate status | notes',
  'coupon_redemptions', 'id coupon_id client_id session_id payment_id order_id original_amount discount_amount final_amount redeemed_at',
  'booking_attribution', 'payment_id client_id psychologist_id environment first_channel first_source first_medium first_campaign last_channel last_source last_medium last_campaign utm_content utm_term landing_group landing_topic consent_analytics consent_advertising consent_version created_at',
  'wix_bookings', 'id wix_booking_id wix_session_id schedule_id service_id status therapist_name start_time end_time price currency synced_at created_at updated_at session_type session_count locally_modified package_group_id package_session_number wix_order_id wix_order_number package_parent_booking_id session_index wix_staff_id wix_order_enriched_at | payload'
) $$;

create or replace function public.client_erased_guard() returns trigger
language plpgsql
set search_path = public
as $$
declare
  v_new    jsonb;
  v_client uuid;
  v_gone   boolean;
begin
  if tg_table_name = 'clients' then
    if new.erased_at is null and (tg_op = 'INSERT' or old.erased_at is null) then return new; end if;
    if tg_op = 'UPDATE' then new.erased_at := coalesce(old.erased_at, new.erased_at); end if;
    return jsonb_populate_record(new, public.client_row_stripped('clients', to_jsonb(new)));
  end if;

  v_new := to_jsonb(new);
  v_client := (v_new ->> 'client_id')::uuid;
  if v_client is null and v_new ->> 'session_id' is not null then
    select client_id into v_client from public.sessions where id = (v_new ->> 'session_id')::uuid;
  end if;
  if v_client is null and v_new ->> 'payment_id' is not null then
    select client_id into v_client from public.payments where id = (v_new ->> 'payment_id')::uuid;
  end if;
  if v_client is null then return new; end if;

  if tg_op = 'INSERT' or (to_jsonb(old) ->> 'client_id') is distinct from (v_new ->> 'client_id') then
    -- Waits for a deletion that is running, and then sees it.
    select erased_at is not null into v_gone from public.clients where id = v_client for key share;
  else
    -- The row itself is locked already. Waiting for the clients row here could go round in a circle.
    select erased_at is not null into v_gone from public.clients where id = v_client;
  end if;
  if not coalesce(v_gone, false) then return new; end if;

  if tg_op = 'INSERT' and tg_argv[0] = 'refuse' then
    raise exception 'This client was deleted' using errcode = 'KB080';
  end if;
  if public.client_kept_columns() ? tg_table_name::text then
    new := jsonb_populate_record(new, public.client_row_stripped(tg_table_name::text, v_new));
    -- The deletion itself is no change of the row: finance reads updated_at.
    if tg_op = 'UPDATE' and v_new ? 'updated_at' and current_setting('koott.erasing', true) = v_client::text then new.updated_at := old.updated_at; end if;
    -- What an assessment session has outside the database, as erase_client writes it down for a session.
    if tg_op = 'UPDATE' and tg_table_name = 'assessment_sessions' and current_setting('koott.erasing', true) = v_client::text then
      insert into public.client_erasure_work (client_id, kind, what)
      select v_client, 'calendar', jsonb_build_object('event', trim(e), 'psychologist_id', v_new ->> 'psychologist_id')
        from regexp_split_to_table(to_jsonb(old) ->> 'google_calendar_event_id', ',') e where trim(e) <> ''
      on conflict do nothing;
      insert into public.client_erasure_work (client_id, kind, what)
      select distinct v_client, 'file', jsonb_build_object('bucket', m[1], 'key', m[2])
        from regexp_matches(concat_ws(' ', to_jsonb(old) ->> 'report', to_jsonb(old) ->> 'session_notes'), '(?:/api/(?:images|files)|/storage/v1/object/(?:public|sign|authenticated))/(session-attachments)/([^?#"\s\\)<>]+)', 'g') m
       where not exists (select 1 from public.sessions s where s.client_id is distinct from v_client and position(m[2] in concat_ws(' ', s.report, s.session_notes)) > 0)
         and not exists (select 1 from public.assessment_sessions s where s.client_id is distinct from v_client and position(m[2] in concat_ws(' ', s.report, s.session_notes)) > 0)
      on conflict do nothing;
    end if;
  end if;
  return new;
end;
$$;

-- ── The rates ────────────────────────────────────────────────────────────────────────────────

create or replace function public.save_therapist_rates(
  p_therapist uuid,
  p_from      date,
  p_today     date,
  p_rates     jsonb,
  p_by        uuid
) returns jsonb
language plpgsql
set search_path = public
set timezone = 'UTC'
set lock_timeout = '5s'
as $$
declare
  v_id  uuid;
  v_out jsonb;
begin
  perform pg_advisory_xact_lock(hashtextextended('therapist-rates:' || p_therapist::text, 0));

  select id into v_id from public.doctor_commissions
   where psychologist_id = p_therapist and effective_from::date = p_from
   order by is_active desc, created_at desc, id limit 1;
  if v_id is null then
    insert into public.doctor_commissions (psychologist_id, effective_from, commission_percentage, commission_amounts, doctor_commission_packages, created_by)
    values (p_therapist, p_from, 0, '{}'::jsonb, '{}'::jsonb, p_by)
    returning id into v_id;
  end if;

  update public.doctor_commissions d set
    commission_amounts                      = coalesce(p_rates -> 'commission_amounts', d.commission_amounts),
    commission_amount_individual            = coalesce((p_rates ->> 'commission_amount_individual')::numeric, d.commission_amount_individual),
    commission_amount_package               = coalesce((p_rates ->> 'commission_amount_package')::numeric, d.commission_amount_package),
    doctor_commission_first_session         = coalesce((p_rates ->> 'doctor_commission_first_session')::numeric, d.doctor_commission_first_session),
    doctor_commission_followup              = coalesce((p_rates ->> 'doctor_commission_followup')::numeric, d.doctor_commission_followup),
    doctor_commission_individual            = coalesce((p_rates ->> 'doctor_commission_individual')::numeric, d.doctor_commission_individual),
    doctor_commission_first_session_package = coalesce((p_rates ->> 'doctor_commission_first_session_package')::numeric, d.doctor_commission_first_session_package),
    doctor_commission_followup_package      = coalesce((p_rates ->> 'doctor_commission_followup_package')::numeric, d.doctor_commission_followup_package),
    doctor_commission_packages              = coalesce(p_rates -> 'doctor_commission_packages', d.doctor_commission_packages),
    notes                                   = case when p_rates ? 'notes' then p_rates ->> 'notes' else d.notes end,
    is_active = true, effective_to = null, updated_at = now()
   where d.id = v_id
  returning to_jsonb(d) into v_out;

  update public.doctor_commissions set is_active = false, effective_to = p_today
   where psychologist_id = p_therapist and is_active and id <> v_id;
  return v_out;
end;
$$;

revoke execute on function public.save_therapist_rates(uuid, date, date, jsonb, uuid) from public, anon, authenticated;
grant execute on function public.save_therapist_rates(uuid, date, date, jsonb, uuid) to service_role;

notify pgrst, 'reload schema';

-- Rollback (koott-b before this file works with all of it, and does not call the new function; the
-- columns can stay, and the two functions of 0080 as well):
--   drop function if exists public.save_therapist_rates(uuid, date, date, jsonb, uuid);
