-- Deleting a client keeps the money and forgets the person (story 5.8).
--
--   erase_client(p_user, p_client, p_by, p_nothing_due)
--     everything in one step, or nothing. → { ok: true, … } or { ok: false, reasons: [{ code, count }] }
--
-- What stays: payments, sessions, purchases, assessments, refunds, receipts, therapist shares and
-- coupons, each without the person (client_kept_columns: every column that is not named there is
-- emptied, also one that a later migration or production's own database has). The clients row stays
-- under the same id, as "Deleted client", because shares and first-session rates go by that id. When
-- nothing of all this is there, the clients row goes too.
--
-- From then on the database itself keeps the person out: a late notice from Razorpay that writes the
-- email back into a payment loses it on the way in, and nothing new can be booked for such a client.
-- An insert waits for a deletion that is running (for key share on the clients row).
--
-- Files, calendar entries and rows in Google Sheets are outside the database. They are written down in
-- client_erasure_work in the same step, and the job `client-erasure` works them off.
--
-- Tables (service role only):
--   client_erasures        who was deleted when and by whom: ids only. Kept: after a copy from the old
--                          database the same clients have to be deleted again (story 2.3)
--   client_erasure_work    what is still to be removed outside the database
--
-- Additions only: no existing row changes. Safe to run again. Plain Postgres. Order: this file first,
-- then koott-b. Triggers do not run for rows that a copy from another database writes.

alter table public.clients add column if not exists erased_at timestamptz;

create table if not exists public.client_erasures (
  client_id   uuid primary key,
  user_id     uuid,
  erased_by   uuid,
  erased_at   timestamptz not null default now(),
  finished_at timestamptz
);

create table if not exists public.client_erasure_work (
  id           bigint generated always as identity primary key,
  client_id    uuid not null,
  kind         text not null check (kind in ('file', 'folder', 'calendar', 'sheet')),
  what         jsonb not null,
  tries        integer not null default 0,
  next_try_at  timestamptz not null default now(),
  needs_person boolean not null default false,
  reason       text,
  created_at   timestamptz not null default now(),
  unique (kind, what)
);
create index if not exists client_erasure_work_due_idx on public.client_erasure_work (next_try_at);
create index if not exists client_erasure_work_client_idx on public.client_erasure_work (client_id);

alter table public.client_erasures enable row level security;
alter table public.client_erasure_work enable row level security;
revoke all on table public.client_erasures, public.client_erasure_work from public, anon, authenticated;
grant select, insert, update, delete on table public.client_erasures, public.client_erasure_work to service_role;

-- The columns that stay as they are, or (after the bar) cut down by client_row_stripped. All others of
-- these tables are emptied. __tests__/support/clientData.cjs says why, and is compared with this.
create or replace function public.client_kept_columns() returns jsonb
language sql immutable
as $$ select jsonb_build_object(
  'clients', 'id created_at updated_at erased_at | first_name last_name reminder_whatsapp reminder_email',
  'payments', 'id client_id psychologist_id package_id session_id assessment_session_id amount currency status payment_status payment_method provider provider_payment_id order_id razorpay_order_id razorpay_payment_id receipt session_type session_count package_type package_group_id remaining_sessions scheduled_date scheduled_time admin_created record_only payment_screenshot_uploaded payment_received_date created_by paid_at completed_at failed_at created_at updated_at coupon_id coupon_code discount_amount original_amount payment_channel gateway_fee tax_amount tax_rate tax_mode plan_id provider_order_id | razorpay_params razorpay_response notes reference_number transaction_id',
  'sessions', 'id client_id psychologist_id original_psychologist_id package_id payment_id package_group_id package_session_number session_count session_type status source price amount therapist_commission scheduled_date scheduled_time original_scheduled_date original_scheduled_time booking_created_at completion_date is_first_session reschedule_count notified_at reminder_sent notification_alert_sent email_sent_at whatsapp_sent_at payment_verified payment_verified_at locally_modified created_at updated_at coupon_code discount_amount no_show_by package_cancel_rule duration_minutes booked_by sheet_synced_at wix_booking_id wix_order_number whatsapp_retry_count | wix_payload',
  'client_packages', 'id client_id psychologist_id package_id first_session_id package_type session_count remaining_sessions price status purchased_at created_at updated_at amount_paid total_amount total_sessions validity_days valid_until plan_id payment_id expires_at plan_therapist_types',
  'assessment_sessions', 'id assessment_id assessment_slug client_id psychologist_id payment_id session_number amount currency scheduled_date scheduled_time status created_at updated_at reschedule_count assessment_title',
  'refund_requests', 'id session_id payment_id client_id psychologist_id razorpay_payment_id currency amount_paid amount_suggested amount_refunded source requested_by_type status razorpay_refund_id razorpay_status decided_by decided_at refunded_at created_at updated_at package_rule refund_key slot_taken',
  'receipts', 'id session_id payment_id receipt_number short_receipt_number transaction_id created_at updated_at file_size receipt_number_long client_id amount currency issued_at | receipt_details',
  'commission_history', 'id session_id psychologist_id payment_id session_amount commission_amount company_revenue net_company_revenue payment_status session_date created_at updated_at amount commission_rate status | notes',
  'coupon_redemptions', 'id coupon_id client_id session_id payment_id order_id original_amount discount_amount final_amount redeemed_at',
  'booking_attribution', 'payment_id client_id psychologist_id environment first_channel first_source first_medium first_campaign last_channel last_source last_medium last_campaign utm_content utm_term landing_group landing_topic consent_analytics consent_advertising consent_version created_at',
  'wix_bookings', 'id wix_booking_id wix_session_id schedule_id service_id status therapist_name start_time end_time price currency synced_at created_at updated_at session_type session_count locally_modified package_group_id package_session_number wix_order_id wix_order_number package_parent_booking_id session_index wix_staff_id wix_order_enriched_at | payload'
) $$;

-- A bank's or Razorpay's number stays. An address, a phone number and free text do not.
create or replace function public.client_reference_only(p_text text) returns text
language sql immutable
as $$
  select case when p_text ~ '^[A-Za-z0-9][A-Za-z0-9._/:#-]{2,79}$' and p_text ~ '[0-9]' and p_text !~ '^(\+?91|0)?[6-9][0-9]{9}$' then p_text end
$$;

-- What of a JSON object stays: these keys, and only plain values without an "@".
create or replace function public.client_json_only(p_json jsonb, p_keys text[]) returns jsonb
language sql immutable
as $$
  select case when jsonb_typeof(p_json) = 'object' then coalesce((
    select jsonb_object_agg(e.key, e.value) from jsonb_each(p_json) e
     where e.key = any(p_keys) and jsonb_typeof(e.value) in ('string', 'number', 'boolean', 'null')
       and (jsonb_typeof(e.value) <> 'string' or (length(e.value #>> '{}') <= 250 and e.value #>> '{}' not like '%@%'))
  ), '{}'::jsonb) end
$$;

-- A stored value that is JSON written as a text (older rows) is read as JSON.
create or replace function public.client_json_of(p_json jsonb) returns jsonb
language plpgsql immutable
as $$
begin
  if jsonb_typeof(p_json) = 'string' then return (p_json #>> '{}')::jsonb; end if;
  return p_json;
exception when others then return null;
end;
$$;

-- One row of one of the tables above, without the person.
create or replace function public.client_row_stripped(p_table text, p_row jsonb) returns jsonb
language plpgsql immutable
set search_path = public
as $$
declare
  v_spec text := public.client_kept_columns() ->> p_table;
  v_keep text[] := regexp_split_to_array(trim(split_part(v_spec, '|', 1)), '\s+');
  v_cut  text[] := regexp_split_to_array(trim(split_part(v_spec, '|', 2)), '\s+');
  v_out  jsonb;
  v_json jsonb;
  v_part jsonb;
  c_paid constant text[] := array['id', 'entity', 'amount', 'currency', 'status', 'order_id', 'method', 'fee', 'tax', 'amount_refunded',
                                  'refund_status', 'captured', 'created_at', 'razorpay_payment_id', 'razorpay_order_id', 'payment_method', 'bank', 'wallet', 'international'];
begin
  if v_spec is null then raise exception 'client_row_stripped does not know %', p_table; end if;
  select jsonb_object_agg(e.key, case when e.key = any(v_keep || v_cut) then e.value else 'null'::jsonb end) into v_out from jsonb_each(p_row) e;

  if p_table = 'clients' then
    v_out := v_out || '{"first_name": "Deleted", "last_name": "client", "reminder_whatsapp": false, "reminder_email": false}';
  elsif p_table = 'payments' then
    v_json := public.client_json_of(p_row -> 'razorpay_params');
    v_part := public.client_json_only(v_json, array['orderId', 'amount', 'currency', 'receipt']);
    if v_part is not null and jsonb_typeof(v_json -> 'notes') = 'object' then
      v_part := v_part || jsonb_build_object('notes', public.client_json_only(v_json -> 'notes', array[
        'scheduledDate', 'scheduledTime', 'psychologistId', 'clientId', 'packageId', 'assessmentSessionId', 'assessmentType', 'sessionType', 'couponCode',
        'sessionMode', 'sessionPlace', 'kind', 'planId', 'planSlug', 'planSessions', 'planValidityDays', 'planTherapistTypes', 'admin_created', 'record_only', 'manual']));
    end if;
    -- Finance shows a payment with a proof as staff's: that stays known when the proof goes.
    if nullif(p_row ->> 'receipt_url', '') is not null then
      v_part := coalesce(v_part, '{}'::jsonb) || jsonb_build_object('notes', coalesce(v_part -> 'notes', '{}'::jsonb) || '{"manual": true}');
    end if;
    v_out := v_out || jsonb_build_object('razorpay_params', v_part);

    v_json := public.client_json_of(p_row -> 'razorpay_response');
    v_part := public.client_json_only(v_json, c_paid);
    if v_part is not null and jsonb_typeof(v_json #> '{payment,entity}') = 'object' then
      v_part := v_part || jsonb_build_object('payment', jsonb_build_object('entity', public.client_json_only(v_json #> '{payment,entity}', c_paid)));
    elsif v_part is not null and jsonb_typeof(v_json -> 'entity') = 'object' then
      v_part := v_part || jsonb_build_object('entity', public.client_json_only(v_json -> 'entity', c_paid));
    end if;
    v_out := v_out || jsonb_build_object(
      'razorpay_response', v_part,
      -- The fee for a no-show is known by these words (utils/noShowRescheduleFee.js, session_refund_state).
      'notes', case when p_row ->> 'notes' like 'No-show reschedule fee%' then 'No-show reschedule fee' end,
      'reference_number', public.client_reference_only(p_row ->> 'reference_number'),
      'transaction_id', public.client_reference_only(p_row ->> 'transaction_id'));
  elsif p_table = 'sessions' and p_row ? 'wix_payload' then
    v_out := v_out || jsonb_build_object('wix_payload', public.client_json_only(public.client_json_of(p_row -> 'wix_payload'), array['bookingType', 'booking_type', 'session_type']));
  elsif p_table = 'receipts' then
    v_out := v_out || jsonb_build_object('receipt_details', public.client_json_only(public.client_json_of(p_row -> 'receipt_details'), array[
      'receipt_number', 'receipt_number_long', 'session_date', 'session_time', 'session_status', 'psychologist_name', 'transaction_id', 'amount', 'payment_date',
      'payment_method', 'currency', 'item_description', 'quantity', 'is_package', 'package_id', 'plan_id', 'package_type', 'package_session_label',
      'session_duration_label', 'duration_minutes', 'session_number_in_package', 'total_sessions_in_package', 'unit_price', 'unit_price_display',
      'line_total_amount', 'valid_until', 'tax_amount', 'tax_rate', 'tax_mode', 'taxable_amount', 'original_amount', 'discount_amount', 'coupon_code']));
  elsif p_table = 'commission_history' then
    v_out := v_out || jsonb_build_object('notes', case when p_row ->> 'notes' like '%MANUAL_COMMISSION_EDIT%' then 'MANUAL_COMMISSION_EDIT' else '' end
      || coalesce(substring(p_row ->> 'notes' from '\|SEQ:(?:first|followup)'), ''));
    if v_out ->> 'notes' = '' then v_out := v_out || '{"notes": null}'; end if;
  elsif p_table = 'wix_bookings' then
    v_out := v_out || '{"payload": {}}';
  end if;
  return v_out;
end;
$$;

-- ── The database keeps the person out ─────────────────────────────────────────────────────────

-- TG_ARGV[0]: `refuse` a new row of a deleted client, or `strip` it (a refund, a share or a receipt
-- that comes later is still money). A changed row is stripped in both.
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
  end if;
  return new;
end;
$$;

-- "zz_": after the triggers that set updated_at.
do $$
declare v record;
begin
  for v in select * from (values
    ('clients', 'strip', 'insert or update'),
    ('payments', 'refuse', 'insert or update'), ('sessions', 'refuse', 'insert or update'), ('client_packages', 'refuse', 'insert or update'),
    ('assessment_sessions', 'refuse', 'insert or update'), ('coupon_redemptions', 'strip', 'insert or update'),
    ('refund_requests', 'strip', 'insert or update'), ('receipts', 'strip', 'insert or update'),
    ('commission_history', 'strip', 'insert or update'), ('booking_attribution', 'strip', 'insert or update'),
    ('slot_locks', 'refuse', 'insert'), ('free_assessments', 'refuse', 'insert'), ('conversations', 'refuse', 'insert'),
    ('leads', 'refuse', 'insert or update of client_id'), ('booking_leads', 'refuse', 'insert or update of client_id'), ('safety_alerts', 'refuse', 'insert')
  ) as t(name, how, events) loop
    execute format('drop trigger if exists zz_client_erased_guard on public.%I', v.name);
    execute format('create trigger zz_client_erased_guard before %s on public.%I for each row execute function public.client_erased_guard(%L)', v.events, v.name, v.how);
  end loop;
end;
$$;

-- ── The person in staff's own texts ───────────────────────────────────────────────────────────

-- What a word is made of, for a bracket expression: letters and digits, and what [[:alnum:]] leaves out, the
-- vowel signs and other marks of the scripts of India, Arabic marks, accents and the two invisible joiners.
create or replace function public.word_marks() returns text
language sql immutable
as $$ select '[:alnum:]_\u00c0-\u00d6\u00d8-\u00f6\u00f8-\u024f\u0300-\u036f\u064b-\u065f\u0670\u0900-\u0963\u0966-\u0dff\u200c\u200d' $$;

-- A name to compare: small letters, one space between the words, nothing else.
create or replace function public.name_key(p_name text) returns text
language sql immutable
as $$ select trim(lower(regexp_replace(p_name, '[^' || public.word_marks() || ']+', ' ', 'g'))) $$;

-- One pattern for these emails, phone numbers (ten digits, however they are spaced) and names. A name stands
-- alone, not inside a longer word. Its dots, brackets and hyphens may be missing: "Leena J." is "Leena J" too.
create or replace function public.person_pattern(p_emails text[], p_phones text[], p_names text[]) returns text
language sql immutable
as $$
  select nullif(array_to_string(array(
    select '(?<![A-Za-z0-9._%+-])' || regexp_replace(e, '([^[:alnum:]])', '\\\1', 'g') || '(?![A-Za-z0-9-])' from unnest(p_emails) e
    union all
    select '(?<![0-9])(?:\+?91[ .-]?|0)?' || array_to_string(regexp_split_to_array(ph, ''), '[ .()-]*') || '(?![0-9])' from unnest(p_phones) ph
    union all
    select '(?<![' || public.word_marks() || '])(?:' || string_agg(regexp_replace(regexp_replace(regexp_replace(regexp_replace(trim(n), '^[^' || public.word_marks() || ']+', ''),
        '([^' || public.word_marks() || '[:space:]])\s*', '\\\1?\\s*', 'g'), '(\\s\*)+$', ''), '\s+', '\\s+', 'g'), '|')
        || ')(?![' || public.word_marks() || '])'
      from unnest(p_names) n where public.name_key(n) <> '' having count(*) > 0
  ), '|'), '')
$$;

-- p_text without what p_pattern finds. The names p_others (single spaces) stay whole: where both begin at
-- the same place the longer one counts ("Maria Jose" is deleted, "Maria Jose Thomas" is somebody else).
-- Only those that stand in this text go into the pattern: thousands can share a first name.
create or replace function public.text_without_person(p_text text, p_pattern text, p_others text[]) returns text
language plpgsql immutable
set search_path = public
as $$
declare
  v_flat text := public.name_key(p_text);
  v_both text;
  v_rest text;
  v_out  text := '';
  v_at   integer := 1;
  v_from integer;
  v_to   integer;
  v_part text;
begin
  if p_text is null or p_pattern is null then return p_text; end if;
  v_rest := public.person_pattern('{}', '{}', array(select n from unnest(p_others) n where position(public.name_key(n) in v_flat) > 0));
  if v_rest is null then return regexp_replace(p_text, p_pattern, '[deleted client]', 'gi'); end if;
  v_both := '(?:' || p_pattern || '|' || v_rest || ')';
  loop
    v_from := regexp_instr(p_text, v_both, v_at, 1, 0, 'i');
    exit when v_from = 0;
    v_to := regexp_instr(p_text, v_both, v_at, 1, 1, 'i');
    v_part := substr(p_text, v_from, v_to - v_from);
    v_out := v_out || substr(p_text, v_at, v_from - v_at) || case when v_part ~* ('^(?:' || p_pattern || ')$') or v_part !~* ('^(?:' || v_rest || ')$') then '[deleted client]' else v_part end;
    v_at := v_to;
  end loop;
  return v_out || substr(p_text, v_at);
end;
$$;

create or replace function public.json_without_person(p_json jsonb, p_pattern text, p_others text[] default null) returns jsonb
language plpgsql immutable
set search_path = public
as $$
begin
  case jsonb_typeof(p_json)
    when 'object' then
      return coalesce((select jsonb_object_agg(e.key, public.json_without_person(e.value, p_pattern, p_others)) from jsonb_each(p_json) e), '{}'::jsonb);
    when 'array' then
      return coalesce((select jsonb_agg(public.json_without_person(e.value, p_pattern, p_others) order by e.ordinality) from jsonb_array_elements(p_json) with ordinality e), '[]'::jsonb);
    when 'string' then return to_jsonb(public.text_without_person(p_json #>> '{}', p_pattern, p_others));
    when 'number' then return case when p_json #>> '{}' ~* p_pattern then 'null'::jsonb else p_json end;
    else return p_json;
  end case;
end;
$$;

-- Staff's texts that can name a client. Tables or columns that are not there are passed over. In
-- vendor_supplier only the email and the phone are looked for: a supplier named like the person has no
-- account that would protect the name.
create or replace function public.client_text_columns() returns jsonb
language sql immutable
as $$ select '{
  "tasks": "title details checklist link_label link_url",
  "task_comments": "body",
  "task_events": "from_value to_value",
  "task_notifications": "message",
  "notifications": "title message metadata reason",
  "admin_saved_views": "name filters",
  "audit_logs": "details endpoint",
  "security_logs": "details event_data reason url",
  "user_interaction_logs": "details error_message",
  "expenses": "title description vendor_supplier reference_number notes",
  "income_entries": "description notes reference_number",
  "income": "title description",
  "payouts": "notes",
  "psychologist_date_blocks": "reason",
  "psychologist_recurring_blocks": "reason",
  "monthly_finance_dashboard": "snapshot"
}'::jsonb $$;

-- ── May this client be deleted? ───────────────────────────────────────────────────────────────

-- Sessions left in packages and plans that were paid for. The rest of a package counts as settled when
-- the money for it went back. A plan that ended has nothing left. A single session is no package: when
-- it was cancelled there is a refund request, or Koott keeps the money, and nothing is left of it.
create or replace function public.client_sessions_left(p_client uuid) returns integer
language sql stable
set search_path = public
as $$
  with own as (
    select s.*, coalesce(s.status, '') not in ('cancelled', 'canceled', 'no_show', 'noshow')
             or exists (select 1 from public.refund_requests r where r.session_id = s.id and r.status <> 'rejected')
             or (s.package_cancel_rule in ('staff', 'share') and not exists (select 1 from public.refund_requests r where r.session_id = s.id)) as uses_place
      from public.sessions s where s.client_id = p_client and s.session_type is distinct from 'free_assessment'
  ), sold as (
    select c.id, c.package_id, c.payment_id, c.first_session_id, coalesce(c.amount_paid, c.total_amount, c.price, 0) as price,
           coalesce(c.total_sessions, c.session_count, k.session_count, 1) as total
      from public.client_packages c left join public.packages k on k.id = c.package_id
     where c.client_id = p_client and lower(coalesce(c.status, '')) not in ('cancelled', 'canceled', 'refunded')
       and (c.plan_id is null or c.expires_at > now())
  ), loose as ( -- older sessions of a package that no purchase holds yet: the first ones by date
    select o.id, o.package_id, row_number() over (partition by o.package_id order by o.scheduled_date, o.scheduled_time, o.id) as n
      from own o where o.package_group_id is null and o.package_id is not null
  ), member as (
    select b.id as purchase, o.id as session from sold b join own o on o.package_group_id = b.id or o.id = b.first_session_id
    union
    select b.id, l.id from sold b join loose l on l.package_id = b.package_id
     where l.n <= b.total and not exists (select 1 from own o where o.package_group_id = b.id)
    union -- sold by staff without a purchase row: known by the group, or the session itself
    select coalesce(o.package_group_id, o.id), o.id from own o
     where not exists (select 1 from public.client_packages c where c.id = coalesce(o.package_group_id, o.id) or c.first_session_id = o.id)
       and (o.package_id is null or not exists (select 1 from public.client_packages c where c.client_id = p_client and c.package_id = o.package_id))
  ), purchase as (
    select id, total, price, payment_id, true as bought from sold
    union all
    select m.purchase, max(coalesce(o.session_count, k.session_count, 1)), sum(coalesce(o.price, 0)), null::uuid, false
      from member m join own o on o.id = m.session left join public.packages k on k.id = o.package_id
     where m.purchase not in (select id from sold) group by m.purchase having max(coalesce(o.session_count, k.session_count, 1)) > 1
  ), counted as (
    select p.id, p.total, p.price, p.payment_id, p.bought,
           (select count(*) from member m join own o on o.id = m.session where m.purchase = p.id and o.uses_place) as used,
           (select count(*) from member m join own o on o.id = m.session where m.purchase = p.id and o.status in ('completed', 'no_show', 'noshow')) as held
      from purchase p
  ), money as (
    select c.*, coalesce(sum(p.amount), 0) as paid, count(p.id) as payments,
           coalesce(sum(case when p.status = 'refunded' then p.amount else
             (select coalesce(sum(r.amount_refunded), 0) from public.refund_requests r where r.payment_id = p.id and r.status = 'refunded') end), 0) as back
      from counted c
      left join public.payments p on lower(p.status) in ('success', 'completed', 'captured', 'paid', 'refunded')
       and coalesce(p.notes, '') not like 'No-show reschedule fee%'
       and (p.id = c.payment_id or exists (select 1 from member m join own o on o.id = m.session where m.purchase = c.id and (o.payment_id = p.id or p.session_id = o.id)))
     where c.total > c.used
     group by c.id, c.total, c.price, c.payment_id, c.bought, c.used, c.held
  )
  select coalesce(sum(total - used), 0)::integer from money
   where case when payments > 0 then paid > 0 and paid - back > paid * held / total + 0.01 * total else price > 0 and (bought or held > 0) end
$$;

-- Why this client may not be deleted now: [{ code, count }], empty when nothing stands against it.
-- p_nothing_due: held sessions whose therapist gets nothing (services/financeMoney.js works that out).
create or replace function public.client_erasure_reasons(p_client uuid, p_nothing_due uuid[]) returns jsonb
language sql stable
set search_path = public
as $$
  with s as (select *, (scheduled_date + coalesce(scheduled_time, '00:00')) at time zone 'Asia/Kolkata' as starts from public.sessions where client_id = p_client),
  p as (select * from public.payments where client_id = p_client or session_id in (select id from s)),
  why(n, code, count) as (
    -- Every open request, whoever opened it and whatever the client sees of it (utils/refunds.js, OPEN).
    select 1, 'REFUND_OPEN', (select count(*) from public.refund_requests r where r.status in ('pending', 'failed', 'processing')
        and (r.client_id = p_client or r.session_id in (select id from s) or r.payment_id in (select id from p)))
      -- Cancelled by the client and paid, without a request: autoTasksService opens it, for three days.
      + (select count(*) from s where s.status = 'canceled' and s.price > 0 and s.package_cancel_rule is null and s.updated_at > now() - interval '3 days'
          and not exists (select 1 from public.refund_requests r where r.session_id = s.id)
          and exists (select 1 from p where (p.id = s.payment_id or p.session_id = s.id) and p.amount > 0 and p.plan_id is null and p.status in ('success', 'completed', 'captured', 'paid')))
    union all
    select 2, 'PAYMENT_IN_PROGRESS', greatest(
      (select count(*) from public.slot_locks l where l.client_id = p_client
        and ((l.status in ('SLOT_HELD', 'PAYMENT_PENDING') and l.slot_expires_at > now()) or (l.status = 'PAYMENT_SUCCESS' and l.updated_at > now() - interval '1 day'))),
      (select count(*) from p where p.status = 'pending' and p.razorpay_order_id is not null and p.created_at > now() - interval '1 hour'))
    union all
    -- Paid, and nothing was booked for it: Finance decides first. Without a task yet, the job makes one.
    select 3, 'PAYMENT_UNDECIDED', (select count(*) from p where
        exists (select 1 from public.tasks t where t.auto_key = 'paid-nothing:' || p.id and t.status not in ('done', 'cancelled'))
        or (p.razorpay_order_id is not null and p.status in ('success', 'completed', 'captured', 'paid') and p.created_at > now() - interval '3 days'
            and p.session_id is null and p.assessment_session_id is null
            and not exists (select 1 from s where s.payment_id = p.id)
            and not exists (select 1 from public.client_packages c where c.payment_id = p.id)
            and not exists (select 1 from public.assessment_sessions a where a.payment_id = p.id)
            and not exists (select 1 from public.tasks t where t.auto_key = 'paid-nothing:' || p.id)))
    union all
    select 4, 'SESSION_TO_COME', (select count(*) from s where lower(coalesce(s.status, 'booked')) not in ('completed', 'no_show', 'noshow', 'cancelled', 'canceled', 'refunded', 'refund_request', 'deleted')
        and (s.starts is null or s.starts > now()))
      + (select count(*) from public.assessment_sessions a where a.client_id = p_client
          and lower(coalesce(a.status, 'booked')) in ('booked', 'pending', 'rescheduled', 'reschedule_requested', 'reserved')
          and (a.status is distinct from 'reserved' or a.updated_at > now() - interval '1 hour')
          and (a.scheduled_date is null or (a.scheduled_date + coalesce(a.scheduled_time, '00:00')) at time zone 'Asia/Kolkata' > now()))
      + (select count(*) from public.free_assessments f where f.client_id = p_client and lower(coalesce(f.status, 'booked')) in ('booked', 'pending', 'rescheduled')
          and (f.scheduled_date + coalesce(f.scheduled_time, '00:00')) at time zone 'Asia/Kolkata' > now()
          and (f.session_id is null or f.session_id not in (select id from s)))
    union all
    -- Its time is over, and nobody said how it went: that decides whether the therapist is paid.
    select 5, 'SESSION_NOT_CLOSED', (select count(*) from s where lower(coalesce(s.status, 'booked')) not in ('completed', 'no_show', 'noshow', 'cancelled', 'canceled', 'refunded', 'refund_request', 'deleted')
        and s.starts <= now())
    union all
    select 6, 'SESSIONS_LEFT', public.client_sessions_left(p_client)
    union all
    select 7, 'THERAPIST_NOT_PAID', (select count(*) from s where lower(s.status) in ('completed', 'no_show', 'noshow') and s.psychologist_id is not null
        and s.session_type is distinct from 'free_assessment' and not (s.id = any(coalesce(p_nothing_due, '{}')))
        and not exists (select 1 from public.commission_history h where h.session_id = s.id and lower(h.payment_status) = 'paid'))
  )
  select coalesce(jsonb_agg(jsonb_build_object('code', code, 'count', count) order by n), '[]'::jsonb) from why where count > 0
$$;

-- ── The deletion ──────────────────────────────────────────────────────────────────────────────

create or replace function public.erase_client(p_user uuid, p_client uuid, p_by uuid, p_nothing_due uuid[]) returns jsonb
language plpgsql
set search_path = public
as $$
declare
  v_client   uuid := coalesce(p_client, p_user); -- rows of the old system stand under the login's own id
  v_login    public.users;
  v_row      public.clients;
  v_reasons  jsonb;
  v_sessions uuid[];
  v_payments uuid[];
  v_assess   uuid[];
  v_leads    uuid[];
  v_ids      uuid[];  -- every id that means this client
  v_id_texts text[];
  v_emails   text[];
  v_phones   text[];
  v_names    text[];  -- full names, looked for in every text
  v_short    text[];  -- full names too short or too plain for that ("Fathima", "May I"): only counted
  v_words    text[];
  v_shared   text[];  -- full names of this person that stand in somebody else's name
  v_others   text[];  -- longer names of others with a word of this person's name in them
  v_longer   text[];  -- of those, the ones with a full name of this person in them
  v_contacts text;
  v_left     text;
  v_names_left integer := 0;
  v_n        integer;
  v_find     text;
  v_own_emails text[];
  v_own_phones text[];
  v_links    text[];  -- what a task about this client can point at
  v_pattern  text;
  v_own      text;    -- for texts that are surely about this client: a first name counts as well
  v_visits   uuid[];
  v_task     uuid;
  v_texts    text;
  v_table    text;
  v_column   text;
  v_type     text;
  v_text     text;
  v_kept     boolean;
  v_foreign  boolean;
  v_now      timestamptz := clock_timestamp();
begin
  -- One deletion of a client at a time; bookings for the client wait here (client_erased_guard).
  select * into v_login from public.users where id = p_user for update;
  if not found then return jsonb_build_object('ok', false, 'reasons', '[{"code": "GONE", "count": 1}]'::jsonb); end if;
  if v_login.role is distinct from 'client' then return jsonb_build_object('ok', false, 'reasons', '[{"code": "NOT_A_CLIENT", "count": 1}]'::jsonb); end if;
  -- No record of their own, and the login's id is another person's record: that one is not touched.
  v_foreign := p_client is null and exists (select 1 from public.clients where id = p_user and user_id <> p_user);
  if v_foreign then v_client := gen_random_uuid(); end if;
  perform 1 from public.clients where user_id = p_user or id = v_client order by id for update;
  if exists (select 1 from public.clients where (user_id = p_user and id <> v_client) or (id = v_client and user_id <> p_user)) then
    return jsonb_build_object('ok', false, 'reasons', '[{"code": "RECORD_CHANGED", "count": 1}]'::jsonb);
  end if;
  select * into v_row from public.clients where id = v_client;
  perform 1 from public.sessions where client_id = v_client order by id for update;
  perform 1 from public.payments where client_id = v_client order by id for update;

  v_reasons := public.client_erasure_reasons(v_client, p_nothing_due);
  if v_reasons <> '[]'::jsonb then return jsonb_build_object('ok', false, 'reasons', v_reasons); end if;

  -- Who this is.
  v_emails := array(select distinct lower(trim(e)) from unnest(array[v_login.email, v_row.email]) e where e like '%_@_%');
  v_phones := array(select distinct right(regexp_replace(f, '\D', '', 'g'), 10) from unnest(array[v_login.phone_number, v_row.phone_number]) f
                     where length(regexp_replace(f, '\D', '', 'g')) >= 10);
  v_own_emails := v_emails;
  v_own_phones := v_phones;
  -- An address or a number that somebody else has too (a family with one phone) says nothing about this person.
  v_emails := array(select e from unnest(v_emails) e
    where not exists (select 1 from public.clients c where c.id <> v_client and lower(trim(c.email)) = e)
      and not exists (select 1 from public.users u where u.id <> p_user and lower(trim(u.email)) = e)
      and not exists (select 1 from public.psychologists t where lower(trim(t.email)) = e));
  v_phones := array(select f from unnest(v_phones) f
    where not exists (select 1 from public.clients c where c.id <> v_client and right(regexp_replace(c.phone_number, '\D', '', 'g'), 10) = f)
      and not exists (select 1 from public.users u where u.id <> p_user and right(regexp_replace(u.phone_number, '\D', '', 'g'), 10) = f)
      and not exists (select 1 from public.psychologists t where right(regexp_replace(t.phone, '\D', '', 'g'), 10) = f));
  v_words := array(select distinct trim(n) from unnest(array[concat_ws(' ', v_row.first_name, v_row.last_name), v_login.name, v_row.child_name]) n where length(public.name_key(n)) >= 2);
  v_names := array(select n from unnest(v_words) n, public.name_key(n) k where k like '% %' and length(replace(k, ' ', '')) >= 4
    and (length(replace(k, ' ', '')) >= 6 or k !~ '(^| )[ai]( |$)'));
  v_short := array(select n from unnest(v_words) n where n <> all(v_names));
  v_words := array(select distinct trim(n) from unnest(v_words || array[v_row.first_name, v_row.last_name]) n where length(replace(public.name_key(n), ' ', '')) >= 3);
  v_own := public.person_pattern('{}', '{}', v_words || v_short);
  -- Names of everybody else (a child of two parents with an account each stands in both) that contain one of these.
  with other(name) as (
    select concat_ws(' ', trim(first_name), trim(last_name)) from public.clients where id <> v_client and user_id is distinct from p_user
    union select child_name from public.clients where id <> v_client and user_id is distinct from p_user
    union select name from public.users where id <> p_user
    union select concat_ws(' ', trim(first_name), trim(last_name)) from public.psychologists
  ), near as (select distinct regexp_replace(trim(name), '\s+', ' ', 'g') as name from other where name ~* v_own
  ), more as (select name from near where not exists (select 1 from unnest(v_words) w where public.name_key(w) = public.name_key(near.name)))
  select array(select n from unnest(v_names) n where exists (select 1 from near where near.name ~* public.person_pattern('{}', '{}', array[n]))),
         array(select name from more),
         array(select name from more where exists (select 1 from unnest(v_names || v_short) n where more.name ~* public.person_pattern('{}', '{}', array[n])))
    into v_shared, v_others, v_longer;
  -- Malayalam and its neighbours write an ending onto the name. That can be a longer name too, so it is only counted.
  v_left := nullif(concat_ws('|', public.person_pattern('{}', '{}', v_shared || v_short),
    replace(public.person_pattern('{}', '{}', array(select n from unnest(v_names || v_short) n where n ~ '[\u0900-\u0dff]')), ')(?![' || public.word_marks() || '])', ')(?=[\u0900-\u0dff])')), '');
  -- In the client's own rows all of it goes, but for the names of others. In any other row only a name
  -- that can mean nobody else.
  v_own := public.person_pattern(v_own_emails, v_own_phones, v_words);
  v_contacts := public.person_pattern(v_emails, v_phones, '{}');
  v_pattern := public.person_pattern(v_emails, v_phones, array(select n from unnest(v_names) n where n <> all(v_shared)));

  v_sessions := array(select id from public.sessions where client_id = v_client);
  v_payments := array(select id from public.payments where client_id = v_client or session_id = any(v_sessions));
  v_assess := array(select id from public.assessment_sessions where client_id = v_client or user_id = p_user);
  v_leads := array(select id from public.leads where client_id = v_client or lower(trim(email)) = any(v_emails) or right(regexp_replace(phone, '\D', '', 'g'), 10) = any(v_phones));
  v_ids := case when v_foreign then array[v_client] else array[v_client, p_user] end || v_sessions || v_assess || v_leads || array(select id from public.free_assessments where client_id = v_client or user_id = p_user)
    || array(select id from public.conversations where client_id = v_client);
  v_id_texts := v_ids::text[];
  v_links := v_id_texts || v_payments::text[]
    || array(select id::text from public.refund_requests where client_id = v_client or session_id = any(v_sessions) or payment_id = any(v_payments));

  -- 1. What is outside the database, written down first. Only from the places where koott-b or staff
  -- put a file: the therapist's report and staff's attachments (sessions.report, session_notes), a proof of
  -- payment, a receipt, the profile picture. Nobody can upload in a chat or in a client's own texts, so
  -- a link there is a link to somebody else's file. And never one that another client's record names too.
  select string_agg(t, ' ') into v_texts from (
    select concat_ws(' ', report, session_notes) from public.sessions where client_id = v_client
    union all select receipt_url from public.payments where id = any(v_payments)
    union all select concat_ws(' ', file_url, receipt_url, to_jsonb(x) ->> 'pdf_url') from public.receipts x where session_id = any(v_sessions) or payment_id = any(v_payments)
    union all select v_login.profile_picture_url
  ) as x(t);
  insert into public.client_erasure_work (client_id, kind, what)
  select distinct v_client, 'file', jsonb_build_object('bucket', m[1], 'key', m[2])
    from regexp_matches(coalesce(v_texts, ''), '(?:/api/(?:images|files)|/storage/v1/object/(?:public|sign|authenticated))/(session-attachments|manual-bookings|receipts|profile-pictures)/([^?#"\s\\)<>]+)', 'g') m
   where (m[1] <> 'profile-pictures' or position(m[2] in coalesce(v_login.profile_picture_url, '')) > 0)
     and not exists (select 1 from public.sessions s where s.client_id is distinct from v_client and position(m[2] in concat_ws(' ', s.report, s.session_notes)) > 0)
     and not exists (select 1 from public.payments p where p.id <> all(v_payments) and position(m[2] in p.receipt_url) > 0)
     and not exists (select 1 from public.receipts x where coalesce(x.session_id = any(v_sessions), false) is false and coalesce(x.payment_id = any(v_payments), false) is false and position(m[2] in concat_ws(' ', x.file_url, x.receipt_url)) > 0)
     and (m[1] <> 'profile-pictures' or not (exists (select 1 from public.users u where u.id <> p_user and position(m[2] in u.profile_picture_url) > 0)
       or exists (select 1 from public.psychologists t where position(m[2] in to_jsonb(t)::text) > 0)))
  on conflict do nothing;
  insert into public.client_erasure_work (client_id, kind, what)
  select v_client, 'file', jsonb_build_object('bucket', 'receipts', 'key', r.file_path) from public.receipts r
   where (r.session_id = any(v_sessions) or r.payment_id = any(v_payments)) and nullif(trim(r.file_path), '') is not null
  on conflict do nothing;
  insert into public.client_erasure_work (client_id, kind, what)
  select distinct v_client, 'folder', jsonb_build_object('bucket', 'task-files', 'key', t.id) from public.tasks t
   where t.link_id = any(v_links) or substring(t.auto_key from '[0-9a-f]{8}-[0-9a-f-]{27}') = any(v_links)
  on conflict do nothing;
  insert into public.client_erasure_work (client_id, kind, what)
  select distinct v_client, 'calendar', jsonb_build_object('event', trim(e), 'psychologist_id', s.psychologist_id)
    from public.sessions s, regexp_split_to_table(s.google_calendar_event_id, ',') e where s.client_id = v_client and trim(e) <> ''
  on conflict do nothing;
  -- Its row in the therapist's sheet is written again, from what is left.
  insert into public.session_sheet_rows as r (session_id, spreadsheet_id, waiting, changed_at)
  select s.id, t.spreadsheet_id, true, v_now from public.sessions s
    left join public.therapist_sheets t on t.psychologist_id = s.psychologist_id
   where s.client_id = v_client and (s.sheet_synced_at is not null or exists (select 1 from public.session_sheet_rows x where x.session_id = s.id and x.spreadsheet_id is not null))
  on conflict (session_id) do update set spreadsheet_id = coalesce(r.spreadsheet_id, excluded.spreadsheet_id), waiting = true, changed_at = excluded.changed_at;
  insert into public.client_erasure_work (client_id, kind, what)
  select v_client, 'sheet', jsonb_build_object('session_id', r.session_id) from public.session_sheet_rows r where r.session_id = any(v_sessions) and r.waiting
  on conflict do nothing;

  -- 2. Money stays, without the person. The guard strips each row as it is written.
  v_kept := cardinality(v_sessions) + cardinality(v_payments) + cardinality(v_assess) > 0
    or exists (select 1 from public.client_packages where client_id = v_client) or exists (select 1 from public.refund_requests where client_id = v_client)
    or exists (select 1 from public.coupon_redemptions where client_id = v_client);
  if v_kept then
    perform set_config('koott.erasing', v_client::text, true);
    insert into public.clients (id, first_name, last_name, erased_at) values (v_client, 'Deleted', 'client', v_now)
    on conflict (id) do update set erased_at = excluded.erased_at;
    update public.payments set client_id = v_client where id = any(v_payments);
    update public.payments set reference_number = null where id = any(v_payments) and reference_number ~* v_own;
    update public.payments set transaction_id = null where id = any(v_payments) and transaction_id ~* v_own;
    update public.sessions set client_id = v_client where client_id = v_client;
    update public.client_packages set client_id = v_client where client_id = v_client;
    update public.assessment_sessions set client_id = v_client where id = any(v_assess);
    update public.refund_requests set client_id = v_client where client_id = v_client or session_id = any(v_sessions) or payment_id = any(v_payments);
    update public.receipts set payment_id = payment_id where session_id = any(v_sessions) or payment_id = any(v_payments);
    update public.commission_history set session_id = session_id where session_id = any(v_sessions);
    update public.booking_attribution set client_id = v_client where payment_id = any(v_payments);
    perform set_config('koott.erasing', '', true);
  end if;
  if to_regclass('public.wix_bookings') is not null then
    execute $wix$
      update public.wix_bookings w set contact_id = null, client_first_name = null, client_last_name = null, client_full_name = null,
             client_email = null, client_phone = null, location = null, tags = null, title = null, payload = '{}'::jsonb
       where lower(trim(w.client_email)) = any($1) or right(regexp_replace(w.client_phone, '\D', '', 'g'), 10) = any($2)
          or w.wix_booking_id in (select to_jsonb(s) ->> 'wix_booking_id' from public.sessions s where s.id = any($3)) $wix$ using v_emails, v_phones, v_sessions;
  end if;

  -- 3. The rest goes.
  delete from public.conversations where client_id = v_client; -- with its messages
  delete from public.messages where conversation_id = any(v_ids);
  delete from public.free_assessments where client_id = v_client or user_id = p_user;
  delete from public.slot_locks where client_id = v_client;
  delete from public.safety_alerts where client_id = v_client;
  delete from public.leads where id = any(v_leads);
  delete from public.booking_leads where client_id = v_client or lower(trim(email)) = any(v_emails) or right(regexp_replace(phone, '\D', '', 'g'), 10) = any(v_phones);
  delete from public.lead_attribution where right(regexp_replace(phone, '\D', '', 'g'), 10) = any(v_phones);
  delete from public.assessment_submissions where lower(trim(email)) = any(v_emails) or right(regexp_replace(phone, '\D', '', 'g'), 10) = any(v_phones);
  delete from public.event_registrations where user_id = p_user or lower(trim(email)) = any(v_emails)
    or right(regexp_replace(coalesce(whatsapp_e164, phone), '\D', '', 'g'), 10) = any(v_phones);
  delete from public.newsletter_subscribers where lower(trim(email)) = any(v_emails);
  delete from public.email_verifications where lower(trim(email)) = any(v_emails);
  delete from public.phone_verifications where right(regexp_replace(phone, '\D', '', 'g'), 10) = any(v_phones);
  delete from public.account_lockouts where lower(trim(email)) = any(v_emails);
  delete from public.password_help_sent where split_part(account, ':', 2) = any(v_id_texts);
  delete from public.password_reset_sent where split_part(account, ':', 2) = any(v_id_texts);
  delete from public.password_links where account_id in (p_user, v_client);
  delete from public.revoked_tokens where user_id in (p_user, v_client);
  delete from public.manual_booking_requests where session_id = any(v_sessions);
  delete from public.whatsapp_messages where substring(subject from '[0-9a-f]{8}-[0-9a-f-]{27}') = any(v_id_texts);
  delete from public.analytics_outbox where payment_id = any(v_payments);
  delete from public.admin_inbox_seen where substring(item_key from '[0-9a-f]{8}-[0-9a-f-]{27}') = any(v_id_texts || v_payments::text[]);
  delete from public.notifications where user_id in (p_user, v_client) or client_id = v_client or session_id = any(v_sessions)
    or assessment_session_id = any(v_assess) or related_id = any(v_ids || v_payments);
  update public.slot_events set actor_id = null where actor_id in (p_user, v_client);

  -- Visits stay counted, under a number that no browser has.
  v_visits := array(select i.anonymous_id from public.analytics_identities i where i.user_id = p_user
    and not exists (select 1 from public.analytics_identities o where o.anonymous_id = i.anonymous_id and o.user_id <> p_user));
  update public.analytics_events e set anonymous_id = n.fresh, user_id = null, props = '{}'::jsonb
    from (select a as old, gen_random_uuid() as fresh from (
            select unnest(v_visits) as a union select anonymous_id from public.analytics_events where user_id = p_user) x) n
   where e.anonymous_id = n.old and (e.user_id = p_user or n.old = any(v_visits));
  update public.analytics_events set user_id = null, props = '{}'::jsonb where user_id = p_user;
  delete from public.consent_records where user_id = p_user or (user_id is null and anonymous_id = any(v_visits));
  delete from public.visitor_attribution where user_id = p_user or (user_id is null and anonymous_id = any(v_visits));
  delete from public.analytics_identities where user_id = p_user;

  -- 4. Tasks about the client go. Those about money stay (they stop a payment from being asked about
  -- again), and lose the person.
  delete from public.tasks t where (t.link_id = any(v_id_texts) or substring(t.auto_key from '[0-9a-f]{8}-[0-9a-f-]{27}') = any(v_id_texts || v_payments::text[]))
    and coalesce(t.auto_key, '') !~ '^(paid-nothing|refund-)';
  if v_own is not null then
    for v_task in select id from public.tasks t where t.link_id = any(v_links) or substring(t.auto_key from '[0-9a-f]{8}-[0-9a-f-]{27}') = any(v_links) loop
      update public.tasks set title = public.text_without_person(title, v_own, v_others), details = public.text_without_person(details, v_own, v_others),
             checklist = public.json_without_person(checklist, v_own, v_others), link_label = null,
             link_url = case when link_url ~* v_own then null else link_url end where id = v_task;
      update public.task_comments set body = public.text_without_person(body, v_own, v_others) where task_id = v_task;
      update public.task_events set from_value = public.json_without_person(from_value, v_own, v_others), to_value = public.json_without_person(to_value, v_own, v_others) where task_id = v_task;
      update public.task_notifications set message = public.text_without_person(message, v_own, v_others) where task_id = v_task;
    end loop;
  end if;

  -- 5. Logs: what the client did goes. What staff did about the client stays, without its content.
  delete from public.audit_logs where user_id in (p_user, v_client) or lower(trim(user_email)) = any(v_emails);
  update public.audit_logs set details = jsonb_strip_nulls(jsonb_build_object('field', details -> 'field', 'fields', details -> 'fields', 'via', details -> 'via'))
   where resource_id = any(v_id_texts) and jsonb_typeof(details) = 'object';
  delete from public.security_logs where user_id in (p_user, v_client) or lower(trim(email)) = any(v_emails);
  if to_regclass('public.user_interaction_logs') is not null then
    execute 'delete from public.user_interaction_logs where user_id = any($1)' using v_id_texts;
  end if;

  -- 6. The person in staff's other texts.
  if v_pattern is not null or v_left is not null then
    for v_table, v_column in select t.key, c from jsonb_each_text(public.client_text_columns()) t, regexp_split_to_table(t.value, ' ') c loop
      select data_type into v_type from information_schema.columns where table_schema = 'public' and table_name = v_table and column_name = v_column;
      if v_type is null then continue; end if;
      -- In JSON a new line is written as \n, and that n is no letter of the word after it.
      v_text := case when v_type = 'jsonb' then format($j$regexp_replace(%I::text, '\\[nrt]', ' ', 'g')$j$, v_column) else format('%I::text', v_column) end;
      v_find := case when v_column = 'vendor_supplier' then v_contacts else v_pattern end;
      if v_find is null then null;
      elsif v_type = 'jsonb' then
        execute format('update public.%1$I set %2$I = public.json_without_person(%2$I, $1) where %3$s ~* $1', v_table, v_column, v_text) using v_find;
      elsif v_type in ('text', 'character varying') then
        execute format('update public.%1$I set %2$I = regexp_replace(%2$I, $1, ''[deleted client]'', ''gi'') where %2$I ~* $1', v_table, v_column) using v_find;
      end if;
      -- Texts that keep the name because it can mean somebody else as well, or is a common word, for staff to look at. Not those
      -- where it stands only in a longer name of that other person, and not the logs, which nobody edits.
      if v_left is not null and v_column <> 'vendor_supplier' and v_table not in ('audit_logs', 'security_logs', 'user_interaction_logs') then
        execute format('select count(*) from public.%1$I where %2$s ~* $1 and public.text_without_person(%2$s, $1, $2) is distinct from %2$s', v_table, v_text)
          into v_n using v_left, v_longer;
        v_names_left := v_names_left + v_n;
      end if;
    end loop;
  end if;

  -- 7. The login, and what may point at it. Sessions that are signed in stop at once.
  delete from public.team_members where person_type = 'user' and person_id = p_user;
  delete from public.staff_profiles where person_type = 'user' and person_id = p_user;
  delete from public.task_notifications where recipient_type = 'user' and recipient_id = p_user;
  delete from public.revoked_users where user_id in (p_user, v_client);
  insert into public.revoked_users (user_id, reason, expires_at, created_at)
  select distinct u, 'deleted', v_now + interval '30 days', v_now from unnest(array[p_user, v_client]) u;
  if not v_kept then delete from public.clients where id = v_client; end if;
  delete from public.users where id = p_user;

  insert into public.client_erasures as e (client_id, user_id, erased_by, erased_at, finished_at)
  values (v_client, p_user, p_by, v_now, case when not exists (select 1 from public.client_erasure_work w where w.client_id = v_client) then v_now end)
  on conflict (client_id) do update set user_id = excluded.user_id, erased_by = excluded.erased_by, erased_at = excluded.erased_at, finished_at = excluded.finished_at;

  return jsonb_build_object('ok', true, 'client_id', v_client, 'record_kept', v_kept, 'sessions', cardinality(v_sessions), 'payments', cardinality(v_payments),
    'names_left', v_names_left, 'outside', (select count(*) from public.client_erasure_work w where w.client_id = v_client));
end;
$$;

do $$
declare f text;
begin
  foreach f in array array['client_kept_columns()', 'client_text_columns()', 'client_reference_only(text)', 'client_json_only(jsonb, text[])', 'client_json_of(jsonb)',
    'client_row_stripped(text, jsonb)', 'client_erased_guard()', 'word_marks()', 'name_key(text)', 'person_pattern(text[], text[], text[])', 'json_without_person(jsonb, text, text[])', 'text_without_person(text, text, text[])',
    'client_sessions_left(uuid)', 'client_erasure_reasons(uuid, uuid[])', 'erase_client(uuid, uuid, uuid, uuid[])'] loop
    execute format('revoke all on function public.%s from public, anon, authenticated', f);
    execute format('grant execute on function public.%s to service_role', f);
  end loop;
end;
$$;

comment on column public.clients.erased_at is 'The person was deleted then. The row stays for the money that goes by its id (0080).';

notify pgrst, 'reload schema';

-- Rollback (koott-b before this file does not use any of it; a deleted person does not come back):
--   for each table with it: drop trigger if exists zz_client_erased_guard on public.<table>;
--   drop function if exists public.erase_client(uuid, uuid, uuid, uuid[]), public.client_erasure_reasons(uuid, uuid[]), public.client_sessions_left(uuid),
--     public.client_erased_guard(), public.client_row_stripped(text, jsonb), public.json_without_person(jsonb, text, text[]), public.text_without_person(text, text, text[]), public.person_pattern(text[], text[], text[]), public.name_key(text), public.word_marks(),
--     public.client_json_of(jsonb), public.client_json_only(jsonb, text[]), public.client_reference_only(text), public.client_text_columns(), public.client_kept_columns();
--   Keep client_erasures, client_erasure_work and clients.erased_at: they say who must stay deleted.
