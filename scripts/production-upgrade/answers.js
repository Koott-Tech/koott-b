/**
 * The answer to every difference between production's structure and the new one (story 2.4,
 * criterion 4). check.js fails when a difference is not here, when one here is no difference any
 * more, and when the upgraded database is not what the answer says.
 *
 * A difference is written `what: in production -> in the new structure`. `here` says what the
 * upgraded database has: production's, the new one's, `off` (a rule left off) or the value itself.
 *
 * The answers:
 *   same meaning                    another name or form for the same thing
 *   accepted as it arrives          a copied value goes in, and stays what it was
 *   converted                       goes in in another form with the same meaning
 *   kept but not used               goes in and stays; koott-b does nothing with it
 *   not copied                      a whole table only (NOT_COPIED)
 *   rule left off until the switch  rules.js counts the rows that break it and switches it on
 *
 * Amounts are not here: a number column both sides have must be exactly production's type (0066),
 * and check.js takes no answer for it. Nor is the sort order, for the same reason.
 */
const GROUPS = [
  {
    answer: 'not copied',
    here: 'production',
    why: 'Held for minutes by a running job of the old system. The table stays and stays empty; koott-b has job locks of its own.',
    differences: [
      'table job_locks: row security on -> none',
    ],
  },
  {
    answer: 'kept but not used',
    here: 'production',
    why: 'Copied as they are, so nothing is lost while Supabase is still open. No page or job of koott-b uses them; only the deletion of a client (0080) empties what wix_bookings and user_interaction_logs hold of that person.',
    differences: [
      'table income: row security on -> none',
      'table user_interaction_logs: row security on -> none',
      'table wix_bookings: row security on -> none',
    ],
  },
  {
    answer: 'converted',
    here: 'new',
    why: 'Production keeps the time as text. 10:30 becomes 10:30:00, the same time; on the way back it is 10:30:00. The old code shows and sorts that the same, but it compares the text itself in places: its warning of a double manual booking looks for 10:30 and does not find 10:30:00 (koott-backend, adminController.js:1006), so after a way back staff look at the calendar before they enter one by hand. Postgres also takes 10:30-11:20, 10:30 IST or now without an error and loses a part, so times.js looks for any other form in production before the copy and again at the switch, and the copy waits until there is none.',
    differences: [
      'type assessment_sessions.scheduled_time: text -> time without time zone',
      'type free_assessments.scheduled_time: text -> time without time zone',
      'type psychologist_recurring_blocks.start_time: text -> time without time zone',
      'type psychologist_recurring_blocks.end_time: text -> time without time zone',
      'type sessions.scheduled_time: text -> time without time zone',
      'type sessions.original_scheduled_time: text -> time without time zone',
    ],
  },
  {
    answer: 'accepted as it arrives',
    here: 'production',
    why: 'Text, as production stores it, until the way back is closed. koott-b reads it as a list, split at commas (utils/expertiseText.js), and what it saves is stored as that text by a trigger of 0067. It becomes a list after the 14 days.',
    differences: [
      'type psychologists.area_of_expertise: text -> text[]',
      'default psychologists.area_of_expertise: none -> \'{}\'::text[]',
    ],
  },
  {
    answer: 'accepted as it arrives',
    here: 'production',
    why: 'A date stays a date, so it is the same day in India on both sides. koott-b writes India\'s day (utils/istDate.js istNow, todayIst).',
    differences: [
      'type sessions.completion_date: date -> timestamp with time zone',
      'type doctor_commissions.effective_from: date -> timestamp with time zone',
      'type doctor_commissions.effective_to: date -> timestamp with time zone',
    ],
  },
  {
    answer: 'accepted as it arrives',
    here: 'production',
    why: 'The code of both sides always writes the date a rate starts on; the default is for a hand-made row. A date column takes the current date, as production does.',
    differences: [
      'default doctor_commissions.effective_from: CURRENT_DATE -> now()',
    ],
  },
  {
    answer: 'accepted as it arrives',
    here: 'production',
    why: 'The admin pages of both systems know pending and attended; neither reads registered. The old code leaves the column out and gets pending. koott-b\'s registrations leave it out too, so production\'s default makes the two the same.',
    differences: [
      'default event_registrations.attendance_status: \'pending\'::text -> \'registered\'::text',
    ],
  },
  {
    answer: 'accepted as it arrives',
    here: 'production',
    why: 'The code of both sides always writes a status (SLOT_HELD, PAYMENT_PENDING and so on) and reads neither locked nor held. Production\'s default is kept, so a row without one is the same on both sides.',
    differences: [
      'default slot_locks.status: \'locked\'::text -> \'held\'::text',
    ],
  },
  {
    answer: 'accepted as it arrives',
    here: 'production',
    why: 'Only production has this default. It is kept, so a row that leaves the column out is the same on both sides. koott-b reads each of them as it reads an empty one (0 as no amount set, pending as not paid, regular as an individual session).',
    differences: [
      'default client_packages.remaining_sessions: 0 -> none',
      'default commission_history.payment_status: \'pending\'::text -> none',
      'default doctor_commissions.commission_percentage: 0 -> none',
      'default doctor_commissions.commission_amounts: \'{}\'::jsonb -> none',
      'default doctor_commissions.doctor_commission_packages: \'{}\'::jsonb -> none',
      'default expenses.expense_type: \'additional\'::text -> none',
      'default expenses.total_amount: 0 -> none',
      'default payouts.payout_date: CURRENT_DATE -> none',
      'default payouts.total_commission: 0 -> none',
      'default payouts.tds_amount: 0 -> none',
      'default payouts.tds_percentage: 0 -> none',
      'default payouts.net_payout: 0 -> none',
      'default sessions.session_type: \'regular\'::text -> none',
      'default sessions.therapist_commission: 0 -> none',
      'default sessions.is_first_session: false -> none',
    ],
  },
  {
    answer: 'accepted as it arrives',
    here: 'new',
    why: 'Only the new structure has this default, and koott-b counts on it when it leaves the column out. A copied row brings its own value, and an empty one stays empty.',
    differences: [
      'default client_packages.status: none -> \'active\'::text',
      'default expenses.date: none -> CURRENT_DATE',
      'default free_assessment_date_configs.time_slots: none -> \'[]\'::jsonb',
      'default income_entries.date: none -> CURRENT_DATE',
      'default packages.session_count: none -> 1',
      'default payments.amount: none -> 0',
      'default payments.status: none -> \'pending\'::text',
      'default psychologists.experience_years: none -> 0',
      'default sessions.price: none -> 0',
      'default sessions.session_count: none -> 1',
      'default users.role: none -> \'client\'::text',
    ],
  },
  {
    answer: 'accepted as it arrives',
    here: 'production',
    why: 'Production lets this be empty, so it may be empty here, and a copied row never stops at it. koott-b always fills it.',
    differences: [
      'required availability.date: no -> yes',
      'required availability.is_available: no -> yes',
      'required availability.time_slots: no -> yes',
      'required email_verifications.email: no -> yes',
      'required email_verifications.attempts: no -> yes',
      'required event_pages.slug: no -> yes',
      'required event_pages.is_published: no -> yes',
      'required event_registrations.event_slug: no -> yes',
      'required expenses.date: no -> yes',
      'required free_assessment_date_configs.date: no -> yes',
      'required free_assessment_date_configs.time_slots: no -> yes',
      'required income_entries.date: no -> yes',
      'required messages.is_read: no -> yes',
      'required notifications.is_read: no -> yes',
      'required packages.session_count: no -> yes',
      'required packages.is_active: no -> yes',
      'required payments.amount: no -> yes',
      'required payments.currency: no -> yes',
      'required payments.status: no -> yes',
      'required psychologist_recurring_blocks.day_of_week: no -> yes',
      'required revoked_tokens.token_hash: no -> yes',
      'required revoked_users.user_id: no -> yes',
      'required security_logs.timestamp: no -> yes',
      'required sessions.status: no -> yes',
      'required slot_locks.status: no -> yes',
      'required user_sessions.token_hash: no -> yes',
    ],
  },
  {
    answer: 'accepted as it arrives',
    here: 'no',
    why: 'Production\'s slot hold has date and time_slot in place of these two. A hold that arrives leaves them empty; koott-b always fills them. Holds are not copied.',
    differences: [
      'required slot_locks.scheduled_date: none -> yes',
      'required slot_locks.scheduled_time: none -> yes',
    ],
  },
  {
    answer: 'accepted as it arrives',
    here: 'production',
    why: 'Production requires this, so it is required here: what koott-b writes can then always go back. Where koott-b leaves it out, production\'s default fills it.',
    differences: [
      'required doctor_commissions.commission_percentage: yes -> no',
      'required doctor_commissions.commission_amounts: yes -> no',
      'required doctor_commissions.doctor_commission_packages: yes -> no',
      'required expenses.expense_type: yes -> no',
      'required expenses.status: yes -> no',
      'required expenses.total_amount: yes -> no',
      'required expenses.is_recurring: yes -> no',
      'required finance_salary_employees.employee_id: yes -> no',
      'required finance_salary_employees.name: yes -> no',
      'required income_entries.income_source: yes -> no',
      'required monthly_finance_dashboard.total_sessions: yes -> no',
      'required monthly_finance_dashboard.pending_sessions: yes -> no',
      'required monthly_finance_dashboard.completed_sessions: yes -> no',
      'required monthly_finance_dashboard.rescheduled_sessions: yes -> no',
      'required monthly_finance_dashboard.reschedule_requested_sessions: yes -> no',
      'required monthly_finance_dashboard.no_show_sessions: yes -> no',
      'required monthly_finance_dashboard.upcoming_sessions: yes -> no',
      'required monthly_finance_dashboard.total_revenue: yes -> no',
      'required monthly_finance_dashboard.total_company_commission: yes -> no',
      'required monthly_finance_dashboard.total_doctor_wallet: yes -> no',
      'required monthly_finance_dashboard.pending_payout: yes -> no',
      'required monthly_finance_dashboard.payout_received: yes -> no',
      'required monthly_finance_dashboard.total_expenses: yes -> no',
      'required monthly_finance_dashboard.net_profit: yes -> no',
      'required monthly_finance_dashboard.active_doctors: yes -> no',
      'required monthly_finance_dashboard.last_updated_at: yes -> no',
      'required payouts.psychologist_id: yes -> no',
      'required payouts.payout_date: yes -> no',
      'required payouts.total_commission: yes -> no',
      'required payouts.tds_amount: yes -> no',
      'required payouts.tds_percentage: yes -> no',
      'required payouts.net_payout: yes -> no',
      'required payouts.status: yes -> no',
      'required sessions.reminder_sent: yes -> no',
      'required sessions.notification_alert_sent: yes -> no',
    ],
  },
  {
    answer: 'same meaning',
    here: 'production',
    why: 'Kept as it arrives. koott-b reads and writes the new system\'s column for it (SAME_VALUE below). Filling that column for copied rows is story 2.1\'s.',
    differences: [
      'column account_lockouts.ip: text -> none',
      'column account_lockouts.last_failed_at: timestamp with time zone -> none',
      'column audit_logs.ip: text -> none',
      'column expenses.title: text -> none',
      'column expenses.expense_date: date -> none',
      'column messages.sender_role: text -> none',
      'column payments.provider_order_id: text -> none',
      'column receipts.pdf_url: text -> none',
      'column security_logs.level: text -> none',
      'column security_logs.event: text -> none',
      'column security_logs.ip: text -> none',
      'column slot_locks.date: date -> none',
      'column slot_locks.time_slot: text -> none',
      'column slot_locks.expires_at: timestamp with time zone -> none',
      'column user_sessions.ip: text -> none',
      'column user_sessions.last_seen_at: timestamp with time zone -> none',
    ],
  },
  {
    answer: 'kept but not used',
    here: 'production',
    why: 'Copied and kept. koott-b reads one of them: three short texts in sessions.wix_payload say whether an old Wix booking was for a couple (utils/sessionCommission.js), and the deletion of a client (0080) leaves only those three. No koott-b code uses the others.',
    differences: [
      'column account_lockouts.created_at: timestamp with time zone not null default now() -> none',
      'column account_lockouts.updated_at: timestamp with time zone not null default now() -> none',
      'column assessment_sessions.assessment_title: text -> none',
      'column assessment_sessions.notes: text -> none',
      'column audit_logs.created_at: timestamp with time zone not null default now() -> none',
      'column availability.time_slot: text -> none',
      'column availability.source: text -> none',
      'column commission_history.amount: numeric -> none',
      'column commission_history.commission_rate: numeric -> none',
      'column commission_history.status: text -> none',
      'column doctor_commissions.period_start: date -> none',
      'column doctor_commissions.period_end: date -> none',
      'column doctor_commissions.gross_amount: numeric -> none',
      'column doctor_commissions.commission_amount: numeric -> none',
      'column doctor_commissions.net_amount: numeric -> none',
      'column doctor_commissions.status: text -> none',
      'column email_verifications.user_id: uuid -> none',
      'column email_verifications.otp: text -> none',
      'column email_verifications.updated_at: timestamp with time zone not null default now() -> none',
      'column expense_categories.parent_category_id: uuid -> none',
      'column free_assessment_date_configs.is_enabled: boolean default true -> none',
      'column free_assessment_date_configs.max_slots: integer -> none',
      'column free_assessment_date_configs.notes: text -> none',
      'column free_assessment_date_configs.updated_at: timestamp with time zone not null default now() -> none',
      'column free_assessment_date_configs.is_active: boolean default true -> none',
      'column free_assessments.notes: text -> none',
      'column messages.updated_at: timestamp with time zone not null default now() -> none',
      'column monthly_finance_dashboard.updated_at: timestamp with time zone not null default now() -> none',
      'column psychologist_recurring_blocks.is_active: boolean default true -> none',
      'column psychologists.child_specialist_enabled: boolean default false -> none',
      'column psychologists.wix_staff_id: text -> none',
      'column receipts.client_id: uuid -> none',
      'column receipts.amount: numeric -> none',
      'column receipts.currency: text default \'INR\'::text -> none',
      'column receipts.issued_at: timestamp with time zone default now() -> none',
      'column revoked_users.revoked_at: timestamp with time zone not null default now() -> none',
      'column security_logs.created_at: timestamp with time zone not null default now() -> none',
      'column sessions.wix_booking_id: text -> none',
      'column sessions.wix_payload: jsonb -> none',
      'column sessions.wix_order_number: text -> none',
      'column sessions.operation_update: text -> none',
      'column sessions.client_response: text -> none',
      'column sessions.whatsapp_retry_count: integer not null default 0 -> none',
      'column slot_locks.lock_key: text -> none',
      'column user_sessions.is_active: boolean default true -> none',
      'column user_sessions.updated_at: timestamp with time zone not null default now() -> none',
    ],
  },
  {
    answer: 'same meaning',
    here: 'new',
    why: 'The same link under the new structure\'s name, which the API\'s requests use.',
    differences: [
      'link assessment_sessions (client_id): fk_assessment_sessions_client_id REFERENCES clients(id) ON DELETE SET NULL -> assessment_sessions_client_id_fkey REFERENCES clients(id) ON DELETE SET NULL',
      'link sessions (payment_id): fk_sessions_payment_id REFERENCES payments(id) ON DELETE SET NULL -> sessions_payment_id_fkey REFERENCES payments(id) ON DELETE SET NULL',
    ],
  },
  {
    answer: 'accepted as it arrives',
    here: 'new',
    why: 'What happens when the record it points at is deleted here: as on every database the migrations made. Both sides empty the link or delete the row, and the change itself is what is copied. A therapist who has payouts cannot be deleted, because the payout requires one.',
    differences: [
      'link clients (user_id): clients_user_id_fkey REFERENCES users(id) ON DELETE SET NULL -> clients_user_id_fkey REFERENCES users(id) ON DELETE CASCADE',
      'link payouts (psychologist_id): payouts_psychologist_id_fkey REFERENCES psychologists(id) ON DELETE CASCADE -> payouts_psychologist_id_fkey REFERENCES psychologists(id) ON DELETE SET NULL',
      'link sessions (original_psychologist_id): sessions_original_psychologist_id_fkey REFERENCES psychologists(id) -> sessions_original_psychologist_id_fkey REFERENCES psychologists(id) ON DELETE SET NULL',
    ],
  },
  {
    answer: 'accepted as it arrives',
    here: 'new',
    why: 'Only the new structure has this link. It does not look at copied rows, so one that points at a deleted record goes in as it is, and rules.js counts them for staff. New rows are checked.',
    differences: [
      'link assessment_sessions (psychologist_id): none -> assessment_sessions_psychologist_id_fkey REFERENCES psychologists(id) ON DELETE SET NULL',
      'link availability (psychologist_id): none -> availability_psychologist_id_fkey REFERENCES psychologists(id) ON DELETE CASCADE',
      'link client_packages (client_id): none -> client_packages_client_id_fkey REFERENCES clients(id) ON DELETE CASCADE',
      'link client_packages (package_id): none -> client_packages_package_id_fkey REFERENCES packages(id) ON DELETE SET NULL',
      'link commission_history (payment_id): none -> commission_history_payment_id_fkey REFERENCES payments(id) ON DELETE SET NULL',
      'link commission_history (psychologist_id): none -> commission_history_psychologist_id_fkey REFERENCES psychologists(id) ON DELETE SET NULL',
      'link commission_history (session_id): none -> commission_history_session_id_fkey REFERENCES sessions(id) ON DELETE CASCADE',
      'link conversations (client_id): none -> conversations_client_id_fkey REFERENCES clients(id) ON DELETE CASCADE',
      'link conversations (psychologist_id): none -> conversations_psychologist_id_fkey REFERENCES psychologists(id) ON DELETE CASCADE',
      'link conversations (session_id): none -> conversations_session_id_fkey REFERENCES sessions(id) ON DELETE SET NULL',
      'link doctor_commissions (psychologist_id): none -> doctor_commissions_psychologist_id_fkey REFERENCES psychologists(id) ON DELETE CASCADE',
      'link free_assessments (client_id): none -> free_assessments_client_id_fkey REFERENCES clients(id) ON DELETE SET NULL',
      'link free_assessments (psychologist_id): none -> free_assessments_psychologist_id_fkey REFERENCES psychologists(id) ON DELETE SET NULL',
      'link messages (conversation_id): none -> messages_conversation_id_fkey REFERENCES conversations(id) ON DELETE CASCADE',
      'link notifications (user_id): none -> notifications_user_id_fkey REFERENCES users(id) ON DELETE CASCADE',
      'link packages (psychologist_id): none -> packages_psychologist_id_fkey REFERENCES psychologists(id) ON DELETE CASCADE',
      'link payments (client_id): none -> payments_client_id_fkey REFERENCES clients(id) ON DELETE SET NULL',
      'link payments (session_id): none -> payments_session_id_fkey REFERENCES sessions(id) ON DELETE SET NULL',
      'link psychologist_recurring_blocks (psychologist_id): none -> psychologist_recurring_blocks_psychologist_id_fkey REFERENCES psychologists(id) ON DELETE CASCADE',
      'link receipts (payment_id): none -> receipts_payment_id_fkey REFERENCES payments(id) ON DELETE SET NULL',
      'link receipts (session_id): none -> receipts_session_id_fkey REFERENCES sessions(id) ON DELETE SET NULL',
      'link sessions (package_id): none -> sessions_package_id_fkey REFERENCES packages(id) ON DELETE SET NULL',
      'link slot_locks (psychologist_id): none -> slot_locks_psychologist_id_fkey REFERENCES psychologists(id) ON DELETE CASCADE',
      'link user_sessions (user_id): none -> user_sessions_user_id_fkey REFERENCES users(id) ON DELETE CASCADE',
    ],
  },
  {
    answer: 'kept but not used',
    here: 'production',
    why: 'Production\'s own link, kept with its column.',
    differences: [
      'link expense_categories (parent_category_id): expense_categories_parent_category_id_fkey REFERENCES expense_categories(id) ON DELETE SET NULL -> none',
      'link sessions (wix_booking_id): sessions_wix_booking_id_fkey REFERENCES wix_bookings(wix_booking_id) ON DELETE SET NULL -> none',
    ],
  },
  {
    answer: 'accepted as it arrives',
    here: 'new',
    why: 'Production knows six roles. The new dashboards also have operations, hr, marketing and staff, so the rule is not kept here. Such an account must be kept from the old system on the way back (story 2.3).',
    differences: [
      'check users ((role = ANY (ARRAY[\'superadmin\'::text, \'admin\'::text, \'finance\'::text, \'psychologist\'::text, \'client\'::text, \'event_organizer\'::text]))): yes -> none',
    ],
  },
  {
    answer: 'accepted as it arrives',
    here: 'production',
    why: 'Production\'s rule, kept: koott-b never breaks it, and what it writes can go back.',
    differences: [
      'check monthly_finance_dashboard (((month >= 1) AND (month <= 12))): yes -> none',
      'check sessions (((therapist_session_sequence IS NULL) OR (therapist_session_sequence = ANY (ARRAY[\'first\'::text, \'followup\'::text])))): yes -> none',
    ],
  },
  {
    answer: 'accepted as it arrives',
    here: 'new',
    why: 'koott-b counts failed sign-ins per email and saves by that rule. The table is not copied, so no row of production\'s meets it.',
    differences: [
      'unique account_lockouts (email): none -> yes',
    ],
  },
  {
    answer: 'accepted as it arrives',
    here: 'new',
    why: 'One Google id opens one account (0074). Production holds none, and scripts/google-accounts-count.sql shows that again before the copy.',
    differences: [
      'unique clients (google_id) WHERE (google_id <> \'\'::text): none -> yes',
      'unique users (google_id) WHERE (google_id <> \'\'::text): none -> yes',
    ],
  },
  {
    answer: 'rule left off until the switch',
    here: 'off',
    why: 'Only the new system has it, and a row of production\'s may break it: 16 past slots do for sessions. rules.js names the rows and switches it on.',
    differences: [
      'unique availability (psychologist_id, date): none -> yes',
      'unique commission_history (session_id): none -> yes',
      'unique psychologist_recurring_blocks (psychologist_id, day_of_week): none -> yes',
      'unique receipts (receipt_number): none -> yes',
      'unique sessions (psychologist_id, scheduled_date, scheduled_time) WHERE (status = ANY (ARRAY[\'booked\'::text, \'scheduled\'::text, \'confirmed\'::text, \'rescheduled\'::text])): none -> yes',
    ],
  },
  {
    answer: 'accepted as it arrives',
    here: 'production',
    why: 'Production\'s rule, kept: copied rows already obey it, and what koott-b writes can go back.',
    differences: [
      'unique account_lockouts (email, ip): yes -> none',
      'unique sessions (wix_booking_id) WHERE (wix_booking_id IS NOT NULL): yes -> none',
      'unique psychologists (email): yes -> none',
      'unique revoked_tokens (token_hash): yes -> none',
      'unique revoked_users (user_id): yes -> none',
      'unique sessions (wix_booking_id): yes -> none',
      'unique slot_locks (lock_key): yes -> none',
      'unique clients (user_id): yes -> none',
      'unique doctor_commissions (psychologist_id, effective_from): yes -> none',
    ],
  },
];

/**
 * Only an upgraded database has or lacks these: therapists' expertise as text (0067).
 * `definitions` are what they do, as structure.js reads it; the migrations' database has none to compare with.
 */
const ONLY_WHEN_UPGRADED = {
  'trigger psychologists: psychologists_expertise_text': {
    here: 'yes', why: 'stores the list koott-b saves as the text production has',
    definitions: { 'trigger psychologists: psychologists_expertise_text': 'CREATE TRIGGER psychologists_expertise_text BEFORE INSERT OR UPDATE OF area_of_expertise ON public.psychologists FOR EACH ROW EXECUTE FUNCTION expertise_as_production_stores_it()' },
  },
  'function expertise_as_production_stores_it()': {
    here: 'yes', why: 'that trigger\'s',
    definitions: {
      'function expertise_as_production_stores_it()': 'a5e9af9eb90472199c2b5ab391c98f72', // of the whole definition in 0067; a migration that changes it changes this
      'rights function expertise_as_production_stores_it()': 'the database\'s owner: owner=EXECUTE service_role=EXECUTE',
    },
  },
  'index psychologists gin (area_of_expertise)': { here: undefined, why: 'for searching a list; the column is text here' },
};

/** Tables whose rows stay behind (assumption in the story, to be reviewed). All others are copied. */
const NOT_COPIED = {
  slot_locks: 'a hold on a time slot lasts minutes',
  job_locks: 'held for minutes by a job of the old system',
  user_sessions: 'everyone signs in again after the switch',
  account_lockouts: 'a count of failed sign-ins, over within the hour',
};

/**
 * The trigger of 0077 on every copied table: off as the migration leaves it. While the copy runs
 * all of them are on, and check.js reads that as the same (gateAsLeft).
 */
const GATE = 'copy_refuses_writes';
const { tables: PRODUCTION_TABLES } = require('./production.json');
for (const { name } of PRODUCTION_TABLES.filter((t) => !(t.name in NOT_COPIED))) {
  ONLY_WHEN_UPGRADED[`trigger ${name}: ${GATE} enabled=D`] = {
    here: 'yes', why: 'refuses every write but the copy\'s while the old system leads (story 2.1)',
    definitions: { [`trigger ${name}: ${GATE}`]: `CREATE TRIGGER ${GATE} BEFORE INSERT OR DELETE OR UPDATE OR TRUNCATE ON public.${name} FOR EACH STATEMENT EXECUTE FUNCTION ${GATE}() enabled=D` },
  };
}
ONLY_WHEN_UPGRADED[`function ${GATE}()`] = {
  here: 'yes', why: 'those triggers\'',
  definitions: {
    [`function ${GATE}()`]: '4bbf5ca91095aa4649c9dae29aadd738', // of the whole definition in 0077
    [`rights function ${GATE}()`]: 'the database\'s owner: owner=EXECUTE service_role=EXECUTE',
  },
};

/**
 * One value, two columns: what production writes, and what koott-b reads. For story 2.1's fill-in;
 * both columns stay. A column of the new system that is not here has no value in production.
 */
const SAME_VALUE = [
  { from: 'payments.provider_payment_id', to: 'payments.razorpay_payment_id', note: 'only a value that starts with pay_; a refund needs it. The others are records of staff\'s own' },
  { from: 'payments.provider_order_id', to: 'payments.razorpay_order_id', note: 'only a value that starts with order_, where the second is empty' },
  { from: 'receipts.pdf_url', to: 'receipts.file_url', note: 'an old receipt that is a file' },
  { from: 'clients.sex', to: 'clients.gender', note: 'check the words production uses first: ours are Female, Male and others the profile offers' },
  { from: 'messages.sender_role', to: 'messages.sender_type' },
  { from: 'audit_logs.ip', to: 'audit_logs.ip_address', note: 'where the second is empty' },
  { from: 'security_logs.event', to: 'security_logs.event_type' },
  { from: 'security_logs.level', to: 'security_logs.severity' },
  { from: 'security_logs.ip', to: 'security_logs.ip_address' },
  { from: 'expenses.expense_date', to: 'expenses.date', note: 'where the second is empty' },
  { from: 'expenses.title', to: 'expenses.description', note: 'where the second is empty' },
];

module.exports = { GROUPS, ONLY_WHEN_UPGRADED, NOT_COPIED, SAME_VALUE, GATE };
