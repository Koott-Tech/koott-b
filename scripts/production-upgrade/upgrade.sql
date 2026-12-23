-- Production's structure (rebuild.js) made into the one supabase/migrations/ expects: the state
-- 0001 and 0002 leave behind, so that every later file runs on it (story 2.4).
--
-- Run by upgrade.js only, on an empty database, inside one transaction. Not a migration: no
-- database that came from the migrations ever runs it.
--
-- What holds for a column both structures have:
--   type       production's, so a copied value is never rounded or cut, apart from times (part 2)
--   required   what production requires. What only the migrations require may stay empty here
--   default    production's where it has one, otherwise the migrations'
-- Why each one differs from a database the migrations made is in answers.js.

-- 1. Columns the migrations have and production does not. A copied row leaves them empty or takes
--    the default. slot_locks.scheduled_date and scheduled_time are required on other databases.
alter table public.account_lockouts
  add column last_attempt_at timestamptz,
  add column last_attempt_ip text;
alter table public.assessment_sessions
  add column assessment_id uuid, -- linked in 0067: 0001 makes the table assessments
  add column assessment_slug text,
  add column user_id uuid references public.users(id) on delete set null,
  add column payment_id uuid references public.payments(id) on delete set null,
  add column session_number integer,
  add column first_name text,
  add column last_name text,
  add column email text,
  add column phone text,
  add column phone_number text,
  add column child_name text,
  add column child_age integer,
  add column currency text default 'INR',
  add column google_calendar_event_id uuid,
  add column google_calendar_link text,
  add column google_meet_link text,
  add column google_meet_method text,
  add column reschedule_count integer;
alter table public.client_packages
  add column psychologist_id uuid references public.psychologists(id) on delete set null,
  add column first_session_id uuid references public.sessions(id) on delete set null,
  add column package_type text,
  add column session_count integer,
  add column price numeric(10,2),
  add column purchased_at timestamptz default now(),
  add column amount_paid numeric(10,2),
  add column total_amount numeric(10,2),
  add column total_sessions integer;
alter table public.commission_history
  add column company_revenue numeric(10,2),
  add column net_company_revenue numeric(10,2),
  add column session_date date;
alter table public.conversations
  add column is_active boolean not null default true,
  add column last_message_at timestamptz;
alter table public.email_verifications
  add column user_role text,
  add column verification_type text,
  add column otp_hash text,
  add column is_verified boolean not null default false;
alter table public.event_pages
  add column cms_data jsonb,
  add column seo_title text,
  add column seo_description text,
  add column canonical_url text;
alter table public.event_registrations
  add column country_code text,
  add column event_title text,
  add column full_name text,
  add column session_join_url text,
  add column whatsapp_e164 text;
alter table public.finance_salary_employees
  add column salary numeric(10,2);
alter table public.free_assessments
  add column user_id uuid references public.users(id) on delete set null,
  add column session_id uuid references public.sessions(id) on delete set null,
  add column assessment_number text;
alter table public.income_entries
  add column source text;
alter table public.messages
  add column sender_type text,
  add column message_type text default 'text';
alter table public.monthly_finance_dashboard
  add column snapshot jsonb,
  add column refund_total numeric(12,2) default 0;
alter table public.notifications
  add column user_role text,
  add column related_id uuid,
  add column related_type text,
  add column assessment_id uuid,
  add column assessment_session_id uuid,
  add column new_date date,
  add column new_time time,
  add column original_date date,
  add column original_time time,
  add column reason text,
  add column request_type text,
  add column session_id uuid,
  add column session_number integer;
alter table public.payments
  add column assessment_session_id uuid,
  add column payment_status text,
  add column transaction_id text,
  add column order_id text,
  add column razorpay_payment_id text,
  add column razorpay_response jsonb,
  add column receipt text,
  add column session_type text,
  add column session_count integer,
  add column package_type text,
  add column package_group_id uuid,
  add column remaining_sessions integer,
  add column scheduled_date date,
  add column scheduled_time time,
  add column admin_created boolean default false,
  add column record_only boolean default false,
  add column payment_screenshot_uploaded boolean default false,
  add column payment_received_date timestamptz,
  add column created_by uuid,
  add column failed_at timestamptz,
  add column reference_number text;
alter table public.payouts
  add column amount numeric(10,2),
  add column payout_amount numeric(10,2);
alter table public.psychologist_recurring_blocks
  add column google_calendar_event_id text;
alter table public.psychologists
  add column user_id uuid references public.users(id) on delete set null,
  add column google_id text,
  add column specialist_category text,
  add column display_order integer,
  add column is_active boolean not null default true,
  add column individual_session_price numeric(10,2),
  add column better_parent_pricing jsonb,
  add column psychiatrist_15min_price numeric(10,2),
  add column psychiatrist_30min_price numeric(10,2),
  add column ug_college text,
  add column pg_college text,
  add column mphil_college text,
  add column phd_college text;
alter table public.receipts
  add column short_receipt_number text,
  add column transaction_id text,
  add column receipt_details jsonb,
  add column file_url text,
  add column file_path text,
  add column file_size integer,
  add column receipt_url text,
  add column receipt_number_long text;
alter table public.revoked_tokens
  add column user_id uuid;
alter table public.security_logs
  add column event_type text,
  add column severity text,
  add column ip_address text,
  add column event_data jsonb,
  add column memory_usage_mb integer,
  add column method text,
  add column reason text,
  add column url text;
alter table public.sessions
  add column reschedule_count integer default 0,
  add column description text;
alter table public.slot_locks
  add column client_id uuid references public.clients(id) on delete cascade,
  add column scheduled_date date,
  add column scheduled_time time,
  add column recovery_attempts integer default 0;
alter table public.user_sessions
  add column ip_address text,
  add column last_activity timestamptz default now();
alter table public.users
  add column name text,
  add column phone_number text;

-- 2. Times. Production keeps them as text. 10:30 and 10:30:00 stay the same time in a time column.
--    Postgres also takes 10:30-11:20, 10:30 IST, 2026-03-04 10:30, 10:30:60 and now, without an
--    error, and loses a part of each. times.js finds these in production, before the copy and again
--    at the switch; the copy does not start while there is one.
alter table public.sessions
  alter column scheduled_time type time using scheduled_time::time,
  alter column original_scheduled_time type time using original_scheduled_time::time;
alter table public.assessment_sessions alter column scheduled_time type time using scheduled_time::time;
alter table public.free_assessments alter column scheduled_time type time using scheduled_time::time;
alter table public.psychologist_recurring_blocks
  alter column start_time type time using start_time::time,
  alter column end_time type time using end_time::time;

-- 3. A list for as long as the migrations run, because they read it as one. 0067 makes it text again.
alter table public.psychologists
  alter column area_of_expertise type text[] using string_to_array(area_of_expertise, ','),
  alter column area_of_expertise set default '{}';

-- 4. Defaults only the migrations have. A copied row brings its own value, empty ones too.
alter table public.client_packages alter column status set default 'active';
alter table public.expenses alter column date set default CURRENT_DATE;
alter table public.free_assessment_date_configs alter column time_slots set default '[]'::jsonb;
alter table public.income_entries alter column date set default CURRENT_DATE;
alter table public.packages alter column session_count set default 1;
alter table public.payments
  alter column amount set default 0,
  alter column status set default 'pending';
alter table public.psychologists alter column experience_years set default 0;
alter table public.sessions
  alter column session_count set default 1,
  alter column price set default 0;
alter table public.users alter column role set default 'client';

-- 5. Links under the migrations' names, which the API's requests use, with what the migrations do
--    when the record they point at is deleted. Not checked against rows that are already there
--    (not valid): production has rows that point at a deleted record, and they are copied as they are.
alter table public.assessment_sessions drop constraint fk_assessment_sessions_client_id;
alter table public.clients drop constraint clients_user_id_fkey;
alter table public.payments drop constraint payments_package_id_fkey;
alter table public.payments drop constraint payments_psychologist_id_fkey;
alter table public.payouts drop constraint payouts_psychologist_id_fkey;
alter table public.sessions drop constraint sessions_client_id_fkey;
alter table public.sessions drop constraint sessions_original_psychologist_id_fkey;
alter table public.sessions drop constraint fk_sessions_payment_id;
alter table public.sessions drop constraint sessions_psychologist_id_fkey;
alter table public.assessment_sessions add constraint assessment_sessions_client_id_fkey
  foreign key (client_id) references public.clients(id) on delete set null not valid;
alter table public.assessment_sessions add constraint assessment_sessions_psychologist_id_fkey
  foreign key (psychologist_id) references public.psychologists(id) on delete set null not valid;
alter table public.availability add constraint availability_psychologist_id_fkey
  foreign key (psychologist_id) references public.psychologists(id) on delete cascade not valid;
alter table public.client_packages add constraint client_packages_client_id_fkey
  foreign key (client_id) references public.clients(id) on delete cascade not valid;
alter table public.client_packages add constraint client_packages_package_id_fkey
  foreign key (package_id) references public.packages(id) on delete set null not valid;
alter table public.clients add constraint clients_user_id_fkey
  foreign key (user_id) references public.users(id) on delete cascade not valid;
alter table public.commission_history add constraint commission_history_payment_id_fkey
  foreign key (payment_id) references public.payments(id) on delete set null not valid;
alter table public.commission_history add constraint commission_history_psychologist_id_fkey
  foreign key (psychologist_id) references public.psychologists(id) on delete set null not valid;
alter table public.commission_history add constraint commission_history_session_id_fkey
  foreign key (session_id) references public.sessions(id) on delete cascade not valid;
alter table public.conversations add constraint conversations_client_id_fkey
  foreign key (client_id) references public.clients(id) on delete cascade not valid;
alter table public.conversations add constraint conversations_psychologist_id_fkey
  foreign key (psychologist_id) references public.psychologists(id) on delete cascade not valid;
alter table public.conversations add constraint conversations_session_id_fkey
  foreign key (session_id) references public.sessions(id) on delete set null not valid;
alter table public.doctor_commissions add constraint doctor_commissions_psychologist_id_fkey
  foreign key (psychologist_id) references public.psychologists(id) on delete cascade not valid;
alter table public.free_assessments add constraint free_assessments_client_id_fkey
  foreign key (client_id) references public.clients(id) on delete set null not valid;
alter table public.free_assessments add constraint free_assessments_psychologist_id_fkey
  foreign key (psychologist_id) references public.psychologists(id) on delete set null not valid;
alter table public.messages add constraint messages_conversation_id_fkey
  foreign key (conversation_id) references public.conversations(id) on delete cascade not valid;
alter table public.notifications add constraint notifications_user_id_fkey
  foreign key (user_id) references public.users(id) on delete cascade not valid;
alter table public.packages add constraint packages_psychologist_id_fkey
  foreign key (psychologist_id) references public.psychologists(id) on delete cascade not valid;
alter table public.payments add constraint payments_client_id_fkey
  foreign key (client_id) references public.clients(id) on delete set null not valid;
alter table public.payments add constraint payments_package_id_fkey
  foreign key (package_id) references public.packages(id) on delete set null not valid;
alter table public.payments add constraint payments_psychologist_id_fkey
  foreign key (psychologist_id) references public.psychologists(id) on delete set null not valid;
alter table public.payments add constraint payments_session_id_fkey
  foreign key (session_id) references public.sessions(id) on delete set null not valid;
alter table public.payouts add constraint payouts_psychologist_id_fkey
  foreign key (psychologist_id) references public.psychologists(id) on delete set null not valid;
alter table public.psychologist_recurring_blocks add constraint psychologist_recurring_blocks_psychologist_id_fkey
  foreign key (psychologist_id) references public.psychologists(id) on delete cascade not valid;
alter table public.receipts add constraint receipts_payment_id_fkey
  foreign key (payment_id) references public.payments(id) on delete set null not valid;
alter table public.receipts add constraint receipts_session_id_fkey
  foreign key (session_id) references public.sessions(id) on delete set null not valid;
alter table public.sessions add constraint sessions_client_id_fkey
  foreign key (client_id) references public.clients(id) on delete set null not valid;
alter table public.sessions add constraint sessions_original_psychologist_id_fkey
  foreign key (original_psychologist_id) references public.psychologists(id) on delete set null not valid;
alter table public.sessions add constraint sessions_package_id_fkey
  foreign key (package_id) references public.packages(id) on delete set null not valid;
alter table public.sessions add constraint sessions_payment_id_fkey
  foreign key (payment_id) references public.payments(id) on delete set null not valid;
alter table public.sessions add constraint sessions_psychologist_id_fkey
  foreign key (psychologist_id) references public.psychologists(id) on delete set null not valid;
alter table public.slot_locks add constraint slot_locks_psychologist_id_fkey
  foreign key (psychologist_id) references public.psychologists(id) on delete cascade not valid;
alter table public.user_sessions add constraint user_sessions_user_id_fkey
  foreign key (user_id) references public.users(id) on delete cascade not valid;

-- 6. Rules. Production lets an account have one of six roles; the new dashboards have more, so the
--    migrations have no such rule. How an account with a new role is kept from the old system is
--    story 2.3's. Lockouts are counted per email here (the table is not copied).
alter table public.users drop constraint users_role_check;
alter table public.account_lockouts add constraint account_lockouts_email_key unique (email);
