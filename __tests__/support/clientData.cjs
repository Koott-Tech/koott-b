/**
 * Where a client's data stands, and what the deletion of the client does with it (story 5.8, migration
 * 0080): every table and every column of the database, also those that only production has.
 *
 *   KEPT        the row stays, without the person: `keep` as it is, `empty` emptied, `part` cut down
 *   DELETED     the row goes
 *   MIXED       staff's own rows: some go, in others the person is taken out of the columns of `change`
 *   NOT_CLIENT  no client's data
 *
 * __tests__/clientDataList.test.js compares this with the migrations, with production's structure and
 * with the rules in the database. A new column fails there until it is in this list. In the four parts:
 * a column of a KEPT table that is not in the database's own list is emptied, so a forgotten one is
 * lost, never left.
 */

const KEPT = {
  clients: {
    keep: 'id created_at updated_at erased_at',
    empty: 'user_id email phone_number child_name child_age client_message google_id terms_accepted therapy_agreement_accepted time_zone phone_verified_at age emergency_contact gender year_of_birth preferred_language sex pronouns age_group location partner_age_group partner_sex partner_location',
    part: {
      first_name: '\'Deleted\'',
      last_name: '\'client\'',
      reminder_whatsapp: 'false',
      reminder_email: 'false',
    },
    find: 'the client',
    why: 'Commissions, first-session rates and packages go by the client\'s id. The row stays only while a kept row names it.',
  },
  payments: {
    keep: 'id client_id psychologist_id package_id session_id assessment_session_id amount currency status payment_status payment_method provider provider_payment_id order_id razorpay_order_id razorpay_payment_id receipt session_type session_count package_type package_group_id remaining_sessions scheduled_date scheduled_time admin_created record_only payment_screenshot_uploaded payment_received_date created_by paid_at completed_at failed_at created_at updated_at coupon_id coupon_code discount_amount original_amount payment_channel gateway_fee tax_amount tax_rate tax_mode plan_id provider_order_id',
    empty: 'receipt_url booking_for',
    part: {
      razorpay_params: 'order, amount, currency, receipt, and of the notes only what the booking was (no person)',
      razorpay_response: 'method, fee, tax, amounts, ids',
      notes: 'the words that mark a no-show fee',
      reference_number: 'a bank reference; not an address or the phone',
      transaction_id: 'a reference; not an address or the phone',
    },
    find: 'client_id, or the client\'s sessions',
    why: 'Money: amount, date, method, GST and Razorpay\'s numbers stay.',
  },
  sessions: {
    keep: 'id client_id psychologist_id original_psychologist_id package_id payment_id package_group_id package_session_number session_count session_type status source price amount therapist_commission scheduled_date scheduled_time original_scheduled_date original_scheduled_time booking_created_at completion_date is_first_session reschedule_count notified_at reminder_sent notification_alert_sent email_sent_at whatsapp_sent_at payment_verified payment_verified_at locally_modified created_at updated_at coupon_code discount_amount no_show_by package_cancel_rule duration_minutes booked_by sheet_synced_at wix_booking_id wix_order_number whatsapp_retry_count',
    empty: 'rating feedback client_feedback notes summary summary_notes session_summary session_notes report google_calendar_event_id google_calendar_id google_calendar_link google_meet_link google_meet_join_url google_meet_start_url email_error whatsapp_error description session_mode session_place feedback_tags client_note booking_for client_status condition concern_duration therapy_trigger therapy_awareness tried_therapy_before therapy_hesitation client_opening_statement to_operation therapist_session_sequence emergency_contact operation_update client_response',
    part: {
      wix_payload: 'the three words that say which type it was',
    },
    find: 'client_id',
    why: 'What a payout, the first-session rule and finance\'s counts read. The marks of what was sent stay, so that no job sends it again.',
  },
  client_packages: {
    keep: 'id client_id psychologist_id package_id first_session_id package_type session_count remaining_sessions price status purchased_at created_at updated_at amount_paid total_amount total_sessions validity_days valid_until plan_id payment_id expires_at plan_therapist_types',
    empty: '',
    find: 'client_id',
    why: 'The purchase: size, price, dates. It holds no text about the person.',
  },
  assessment_sessions: {
    keep: 'id assessment_id assessment_slug client_id psychologist_id payment_id session_number amount currency scheduled_date scheduled_time status created_at updated_at reschedule_count assessment_title completion_date',
    empty: 'user_id first_name last_name email phone phone_number child_name child_age google_calendar_event_id google_calendar_link google_meet_link google_meet_method notes report session_summary session_notes',
    find: 'client_id or user_id',
    why: 'What was sold, for the payment and the receipt.',
  },
  refund_requests: {
    keep: 'id session_id payment_id client_id psychologist_id razorpay_payment_id currency amount_paid amount_suggested amount_refunded source requested_by_type status razorpay_refund_id razorpay_status decided_by decided_at refunded_at created_at updated_at package_rule refund_key slot_taken',
    empty: 'reason decision_note failure_reason requested_by_id taken_email_staff taken_email_client',
    find: 'client_id, or the client\'s sessions and payments',
    why: 'Money that went back.',
  },
  receipts: {
    keep: 'id session_id payment_id receipt_number short_receipt_number transaction_id created_at updated_at file_size receipt_number_long client_id amount currency issued_at',
    empty: 'file_url file_path receipt_url pdf_url',
    part: {
      receipt_details: 'without client_name, client_email, client_phone and any key koott-b does not know',
    },
    find: 'the client\'s sessions and payments',
    why: 'Receipt number, date, amounts, GST. The PDF is made anew from this, without a name.',
  },
  commission_history: {
    keep: 'id session_id psychologist_id payment_id session_amount commission_amount company_revenue net_company_revenue payment_status session_date created_at updated_at amount commission_rate status',
    empty: '',
    part: {
      notes: 'only the marks koott-b sets (typed by hand, first or follow-up)',
    },
    find: 'the client\'s sessions',
    why: 'The therapists\' shares.',
  },
  coupon_redemptions: {
    keep: 'id coupon_id client_id session_id payment_id order_id original_amount discount_amount final_amount redeemed_at',
    empty: '',
    find: 'client_id',
    why: 'What a coupon took off.',
  },
  booking_attribution: {
    keep: 'payment_id client_id psychologist_id environment first_channel first_source first_medium first_campaign last_channel last_source last_medium last_campaign utm_content utm_term landing_group landing_topic consent_analytics consent_advertising consent_version created_at',
    empty: 'anonymous_id analytics_session_id device_class region fbclid fbc fbp gclid gbraid wbraid ga_client_id ga_session_id client_ip client_user_agent',
    find: 'the client\'s payments',
    why: 'Which channel a payment came from, for marketing\'s income per channel. No ids of the browser, no address.',
  },
  wix_bookings: {
    keep: 'id wix_booking_id wix_session_id schedule_id service_id status therapist_name start_time end_time price currency synced_at created_at updated_at session_type session_count locally_modified package_group_id package_session_number wix_order_id wix_order_number package_parent_booking_id session_index wix_staff_id wix_order_enriched_at',
    empty: 'contact_id client_first_name client_last_name client_full_name client_email client_phone location tags title',
    part: {
      payload: 'emptied to {}',
    },
    find: 'the client\'s sessions, or email or phone',
    why: 'Only in production\'s old database: what Wix sold. Finance reads its prices.',
  },
};

const DELETED = {
  users: {
    columns: 'id email password_hash name role phone_number profile_picture_url google_id is_active created_at updated_at last_active_at',
    find: 'the client\'s login',
    why: 'Nobody can sign in as the person, and the email is free again.',
  },
  user_sessions: {
    columns: 'id user_id token_hash ip_address user_agent last_activity expires_at created_at ip last_seen_at is_active updated_at',
    find: 'with the login',
    why: 'Signed in on.',
  },
  revoked_tokens: {
    columns: 'id user_id token_hash reason expires_at created_at',
    find: 'user_id',
    why: 'Signed out tokens of the login.',
  },
  conversations: {
    columns: 'id client_id psychologist_id session_id is_active last_message_at created_at updated_at',
    find: 'client_id',
    why: 'Chat.',
  },
  messages: {
    columns: 'id conversation_id sender_id sender_type message_type content is_read created_at sender_role updated_at',
    find: 'the client\'s conversations',
    why: 'Chat.',
  },
  free_assessments: {
    columns: 'id client_id psychologist_id user_id session_id assessment_number scheduled_date scheduled_time status created_at updated_at notes',
    find: 'client_id or user_id',
    why: 'No money.',
  },
  slot_locks: {
    columns: 'id client_id psychologist_id scheduled_date scheduled_time order_id status slot_expires_at recovery_attempts created_at updated_at payment_id signature session_minutes date time_slot lock_key expires_at',
    find: 'client_id',
    why: 'A held time; one still running refuses the deletion.',
  },
  leads: {
    columns: 'id source source_ref source_detail name phone email stage owner_type owner_id notes next_follow_up_at lost_reason client_id psychologist_id contacted_at converted_at stage_changed_at meta created_at updated_at',
    find: 'client_id, or email or phone',
    why: 'Name, contact and notes.',
  },
  booking_leads: {
    columns: 'id phone name email age emergency_contact psychologist_id client_id status existing_account verified_at created_at updated_at',
    find: 'client_id, or email or phone',
    why: 'Name, contact and an emergency contact.',
  },
  lead_attribution: {
    columns: 'phone anonymous_id environment first_channel last_channel last_source last_medium last_campaign landing_group device_class region created_at',
    find: 'phone',
    why: 'Keyed by the phone number.',
  },
  safety_alerts: {
    columns: 'id raised_by_type raised_by_id client_id client_ref summary contact_now status acknowledged_by acknowledged_at closed_note created_at updated_at',
    find: 'client_id',
    why: 'What the person said in a crisis.',
  },
  assessment_submissions: {
    columns: 'id test_slug test_name condition_slug name email phone dob sex assessment_date answers scores consent emailed_at created_at assessment partner couple_code address request_key email_due_at email_attempts email_error email_sent_to',
    find: 'email or phone',
    why: 'Answers and scores.',
  },
  event_registrations: {
    columns: 'id event_slug name email phone attendance_status metadata created_at updated_at country_code event_title full_name session_join_url status whatsapp_e164 user_id cancelled_at',
    find: 'user_id, or email or phone',
    why: 'Name and contact.',
  },
  newsletter_subscribers: {
    columns: 'id email source consent_at created_at updated_at',
    find: 'email',
    why: 'The address itself.',
  },
  email_verifications: {
    columns: 'id email user_role verification_type otp_hash is_verified verified_at expires_at created_at attempts user_id otp updated_at',
    find: 'email',
    why: 'The address itself.',
  },
  phone_verifications: {
    columns: 'id phone code_hash attempts expires_at verified_at created_at',
    find: 'phone',
    why: 'The number itself.',
  },
  account_lockouts: {
    columns: 'id email failed_attempts last_attempt_at last_attempt_ip locked_until ip last_failed_at created_at updated_at',
    find: 'email',
    why: 'The address itself.',
  },
  password_help_sent: {
    columns: 'account sent_at',
    find: 'the client\'s account',
    why: 'Names the login.',
  },
  password_reset_sent: {
    columns: 'id account sent_at',
    find: 'the client\'s account',
    why: 'Names the login.',
  },
  password_links: {
    columns: 'token_hash account_table account_id expires_at created_at',
    find: 'the client\'s account',
    why: 'Opens the login.',
  },
  analytics_identities: {
    columns: 'anonymous_id user_id linked_at',
    find: 'user_id',
    why: 'Ties a browser to the person.',
  },
  visitor_attribution: {
    columns: 'anonymous_id user_id environment first_channel first_source first_medium first_campaign first_landing_group first_referrer_host last_channel last_source last_medium last_campaign fbclid gclid gbraid wbraid first_seen_at last_seen_at',
    find: 'user_id',
    why: 'Ties a browser to the person.',
  },
  consent_records: {
    columns: 'id anonymous_id user_id environment analytics advertising version source recorded_at',
    find: 'user_id',
    why: 'Ties a browser to the person.',
  },
  analytics_outbox: {
    columns: 'id event_id event_name provider payment_id payload status attempt_count next_retry_at locked_until last_http_status last_error created_at processed_at',
    find: 'the client\'s payments',
    why: 'What is sent to Google and Meta, with hashed contacts.',
  },
  whatsapp_messages: {
    columns: 'id event message_type subject recipient starts_at therapist_id sender state reason message_id asker tries delivery delivery_at created_at last_try_at finished_at',
    find: 'subject names a session or assessment of the client',
    why: 'Record of messages.',
  },
  manual_booking_requests: {
    columns: 'request_key session_id created_by created_at completed_at kind answer work_by work_until steps finished_at',
    find: 'session_id',
    why: 'The stored answer names the client.',
  },
};

const MIXED = {
  analytics_events: {
    change: 'user_id anonymous_id props',
    rest: 'id event_id event_name occurred_at received_at environment source session_id page_path page_group page_topic landing_group landing_topic channel first_channel utm_source utm_medium utm_campaign utm_content utm_term referrer_host device_class region is_bot payment_id psychologist_id value currency',
    find: 'user_id',
    how: 'The visit is counted as before, under a new random number that no browser has.',
  },
  audit_logs: {
    change: 'user_id user_email details ip_address ip user_agent endpoint',
    rest: 'id user_role action resource resource_id method timestamp created_at',
    find: 'by the client; about the client\'s records; or naming email, phone or name',
    how: 'Entries by the client are deleted. Those by staff stay with who, when and what kind; details keep only the name of the field.',
  },
  security_logs: {
    change: 'user_id email details event_data ip_address ip user_agent reason url',
    rest: 'id event_type severity timestamp memory_usage_mb method level event created_at',
    find: 'user_id or email; others that name the person',
    how: 'Entries of the client are deleted; in others the person is taken out of the text.',
  },
  user_interaction_logs: {
    change: 'user_id details error_message hashed_identifier',
    rest: 'id user_role action status error_code created_at',
    find: 'user_id, or naming email or phone',
    how: 'Only in production\'s old database. Entries of the client are deleted; in others the person is taken out.',
  },
  notifications: {
    change: 'title message metadata reason',
    rest: 'id user_id user_role type related_id related_type is_read created_at updated_at assessment_id assessment_session_id client_id new_date new_time original_date original_time psychologist_id request_type session_id session_number',
    find: 'user_id, client_id, session_id, related_id, assessment_session_id; or naming the person',
    how: 'The client\'s own and those about the client are deleted; in others the person is taken out of the text.',
  },
  tasks: {
    change: 'title details checklist link_label link_url',
    rest: 'id status priority deadline deadline_has_time assignee_type assignee_id claimed_by_type claimed_by_id creator_type creator_id link_type link_id recurrence template_key auto_key completed_at created_at updated_at',
    find: 'linked to the client, a session or a lead of the client; or naming the person',
    how: 'Linked tasks are deleted with their files, except money tasks (refund, paid with nothing booked), whose text is emptied. In others the person is taken out of the text.',
  },
  task_comments: {
    change: 'body',
    rest: 'id task_id author_type author_id mentions created_at',
    find: 'the same tasks; or naming the person',
    how: 'As the task.',
  },
  task_events: {
    change: 'from_value to_value',
    rest: 'id task_id actor_type actor_id action created_at',
    find: 'the same tasks; or naming the person',
    how: 'As the task.',
  },
  task_notifications: {
    change: 'message',
    rest: 'id recipient_type recipient_id task_id kind dedupe_key read_at created_at',
    find: 'the same tasks; or naming the person',
    how: 'As the task.',
  },
  slot_events: {
    change: 'actor_id',
    rest: 'id psychologist_id slot_date slot_time event actor source occurred_at created_at',
    find: 'actor_id',
    how: 'The times a therapist had stay as they were; who did it is emptied.',
  },
  admin_inbox_seen: {
    change: 'item_key',
    rest: 'user_id seen_at',
    find: 'item_key names an id of the client',
    how: 'Deleted.',
  },
  admin_saved_views: {
    change: 'name filters',
    rest: 'id user_id page position created_at',
    find: 'naming the person',
    how: 'The person is taken out of the text.',
  },
  expenses: {
    change: 'title description vendor_supplier reference_number notes',
    rest: 'id category custom_category expense_type amount total_amount date status approval_status approved_by approved_at subscription_id created_by created_at updated_at payment_method receipt_url is_recurring recurring_frequency settlement_gross settlement_received expense_date',
    find: 'naming the person',
    how: 'The person is taken out of the text; no amount changes.',
  },
  income_entries: {
    change: 'description notes reference_number',
    rest: 'id source amount date created_by created_at updated_at income_source payment_method',
    find: 'naming the person',
    how: 'The person is taken out of the text; no amount changes.',
  },
  income: {
    change: 'title description',
    rest: 'id amount source income_date status created_by created_at updated_at',
    find: 'naming the person',
    how: 'Only in production\'s old database. The person is taken out of the text; no amount changes.',
  },
  payouts: {
    change: 'notes',
    rest: 'id psychologist_id amount payout_amount total_commission tds_amount tds_percentage net_payout status payment_method payout_date created_by processed_by processed_at created_at updated_at',
    find: 'naming the person',
    how: 'The person is taken out of the text; no amount changes.',
  },
  psychologist_date_blocks: {
    change: 'reason',
    rest: 'id psychologist_id date block_entire_day time_slots google_calendar_event_id created_at updated_at',
    find: 'naming the person',
    how: 'The person is taken out of the text.',
  },
  psychologist_recurring_blocks: {
    change: 'reason',
    rest: 'id psychologist_id day_of_week start_time end_time google_calendar_event_id created_at block_entire_day time_slots blocked_until updated_at is_active',
    find: 'naming the person',
    how: 'The person is taken out of the text.',
  },
  monthly_finance_dashboard: {
    change: 'snapshot',
    rest: 'id year month snapshot_locked last_updated_at created_at total_revenue total_expenses net_profit pending_payout payout_received total_company_commission total_doctor_wallet refund_total total_sessions pending_sessions completed_sessions rescheduled_sessions reschedule_requested_sessions no_show_sessions upcoming_sessions active_doctors updated_at',
    find: 'naming the person',
    how: 'The person is taken out of the text; the numbers stay.',
  },
  session_sheet_rows: {
    change: '',
    rest: 'session_id spreadsheet_id waiting changed_at',
    find: 'the client\'s sessions',
    how: 'Holds a session\'s number only. A session that stands in a therapist\'s Google Sheet is marked, and its row there is written again without the person.',
  },
  unknown_payments: {
    change: '',
    rest: 'razorpay_payment_id razorpay_order_id amount_paise paid_at is_ours first_seen_at last_seen_at ended_at ended',
    find: 'Razorpay\'s order number, the same as on the client\'s payment',
    how: 'Nothing changes: Razorpay\'s numbers, the amount and the times, which stay in payments too. No name, address, phone or note is ever written there.',
  },
  job_applications: {
    change: '',
    rest: 'id career_id career_title name email phone resume_url linkedin_url cover_note stage notes created_at updated_at interview_at interviewer',
    find: '-',
    how: 'Not a client\'s data: somebody who asked Koott for work. A client who also applied keeps the application.',
  },
};

const NOT_CLIENT = {
  app_settings: 'key value updated_by updated_at',
  assessments: 'id slug status hero_title seo_title seo_description assessment_price content cover_image_url created_at updated_at assigned_doctor_ids benefits benefits_image_url benefits_title canonical_url category faqs hero_cta_text hero_image_url hero_point_1 hero_point_2 hero_point_3 hero_subtext info_cards menu_order mobile_image_url og_description og_image og_title reviews right_image_url robots schema_enabled schema_service_type seo_keywords therapists_heading types types_title updated_by videos',
  availability: 'id psychologist_id date time_slots is_available created_at updated_at time_slot source',
  balance_sheet_items: 'id section name amount as_of notes created_by created_at updated_at',
  better_parenting: 'id slug status hero_title seo_title seo_description menu_order content cover_image_url created_at updated_at',
  blog_authors: 'id slug wix_member_id name title bio avatar_url source_url created_at updated_at',
  blog_categories: 'id slug label description display_position wix_id cover_image_url seo_title seo_description source_url created_at updated_at topic_slug',
  blog_post_categories: 'blog_id category_id position',
  blog_topics: 'id slug label sort_order created_at updated_at',
  blogs: 'id slug title excerpt content structured_content content_images featured_image_url author_id author_name status tags categories read_time_minutes seo_title seo_description focus_keyword meta_keywords canonical_url view_count created_at updated_at published_at author_slug source_url modified_at verified_by_slug is_editors_pick key_points wix_post_id',
  calendar_closed_days: 'psychologist_id closed_date event_code several repeats first_day last_day ends_on quiet closed_at',
  calendar_closed_notices: 'id psychologist_id event_code kind about_day first_day last_day until_day session_ids skipped created_at notice_at task_at claimed_by claimed_at sending_at sent_at failed_at', // ids of sessions, no person
  careers: 'id slug title description location employment_type min_experience_years max_experience_years status content created_at updated_at seo_title seo_description published_at source_url team short_description department experience_level application_email application_url is_remote is_featured responsibilities requirements benefits',
  client_erasure_work: 'id client_id kind what tries next_try_at needs_person reason created_at', // ids and file names, until the work is done
  client_erasures: 'client_id user_id erased_by erased_at finished_at', // ids of deleted clients
  cms: 'key data created_at updated_at draft_data draft_updated_at draft_updated_by published_at published_by',
  counselling_services: 'id slug status hero_title seo_title seo_description menu_order benefits info_cards faqs reviews testimonials types videos content cover_image_url updated_by created_at updated_at category menu_group menu_label hero_subtext hero_image_url hero_cta_text hero_point_1 hero_point_2 hero_point_3 therapists_heading benefits_title benefits_image_url types_title videos_heading videos_subheading videos_featured_index right_image_url left_image_url mobile_image_url blog_teaser_enabled blog_teaser_tag seo_keywords og_title og_description og_image canonical_url robots schema_enabled schema_service_type',
  coupons: 'id code description discount_type discount_value max_discount_amount min_order_amount valid_from expires_at max_redemptions per_user_limit redemption_count is_active created_by created_at updated_at',
  curated_reviews: 'id quote initials rating concern sessions reviewed_on sort_order is_active created_at updated_at updated_by',
  daily_report_sends: 'report_date claimed_by claimed_at sending_at sent_at failed_at',
  doctor_commissions: 'id psychologist_id commission_percentage commission_amount_individual commission_amount_package commission_amounts doctor_commission_individual doctor_commission_first_session doctor_commission_followup doctor_commission_first_session_package doctor_commission_followup_package doctor_commission_packages is_active effective_from effective_to created_at updated_at notes period_start period_end gross_amount commission_amount net_amount status created_by',
  event_pages: 'id slug title is_published content cms_data seo_title seo_description canonical_url created_at updated_at starts_at ends_at source_url cancelled_at',
  expense_categories: 'id name is_active created_at updated_at description pl_group parent_category_id',
  file_repairs: 'bucket key change_id action s3 supabase undo existed replace sha256 size content_type cache_control before held_until s3_late_until supabase_late_until failures needs_person reason next_try_at created_at updated_at',
  finance_salary_employees: 'id employee_id name email designation location salary is_active created_at updated_at',
  finance_targets: 'month amount notes updated_by created_at updated_at',
  fixed_assets: 'id name category purchase_date cost salvage_value useful_life_months vendor invoice_ref expense_id disposed_date disposal_amount notes created_by created_at updated_at',
  free_assessment_date_configs: 'id date time_slots created_at is_enabled max_slots notes updated_at is_active',
  google_oauth_tokens: 'account access_token refresh_token expiry_date scope token_type updated_at',
  income_sources: 'id name is_active is_auto_calculated created_at updated_at description',
  internal_webhooks: 'name url secret updated_at',
  job_locks: 'job_name locked_until locked_by updated_at',
  known_password_progress: 'id rules kind last_id updated_at',
  listing_changes: 'id table_name op changed_at',
  marketing_saved_reports: 'id user_id name config created_at updated_at',
  old_system_handover: 'only_row opened_at razorpay_held razorpay_held_by razorpay_held_at', // one row about the switch, initials of staff
  packages: 'id psychologist_id name description package_type session_count price is_active created_at updated_at validity_days',
  page_meta: 'page_key name path page_type status seo social editable updated_by created_at updated_at',
  page_revisions: 'id page_key kind before after note user_email user_role created_at',
  price_suggestions: 'id psychologist_id kind subject package_id plan old_value new_value status suggested_by suggested_at decided_by decided_at replaces', // a therapist's prices, ids of staff
  profile_changes: 'id psychologist_id field old_value new_value status suggested_at decided_by decided_at note', // a therapist's public profile, ids of staff
  plans: 'id slug name kind price unit note features highlight session_count validity_days therapist_types status sort_order created_at updated_at updated_by',
  psychologists: 'id user_id first_name last_name email phone password_hash google_id designation description experience_years area_of_expertise specialist_category profile_picture_url cover_image_url display_order is_active individual_session_price better_parent_pricing child_specialist_pricing psychiatrist_15min_price psychiatrist_30min_price ug_college pg_college mphil_college phd_college private_note_password_hash google_calendar_credentials created_at updated_at card_intro working_hours therapist_group_id languages therapy_methods session_modes employment_type registration_number intro_video_url intro_video_thumb approaches profile_videos profile_media office_address office_maps_url slug seo_title seo_description voice_intro_url concern_lines qualifications listing_priority concerns therapy_kinds card_tags faq_question_1 faq_answer_1 faq_question_2 faq_answer_2 faq_question_3 faq_answer_3 demo_reviews shown_on_site child_specialist_enabled wix_staff_id',
  redirects: 'id from_path to_path status_code reason is_active hits created_by created_at updated_at',
  revoked_users: 'id user_id reason expires_at created_at revoked_at',
  schema_migrations: 'file_name checksum applied_at baseline replaced_by',
  switch_doors: 'only_row bookings bookings_since jobs jobs_since turn first_job_at first_job', // names of jobs only
  switch_door_programs: 'program turn busy jobs seen_at',
  switch_door_stopped: 'program jobs busy heard_at said_at said_by', // said_by: initials of staff
  session_work: 'id session_id kind name details steps tries work_by work_until tried_at created_at finished_at ended', // ids and how far the work is, no text
  sheet_writer: 'id holder until',
  sign_in_limits: 'key tries until',
  staff_documents: 'id person_type person_id kind title file_path file_name expires_on uploaded_by created_at updated_at',
  staff_profiles: 'id person_type person_id job_title start_date salary_monthly phone notes offboarded_at offboarded_by created_by created_at updated_at',
  tag_options: 'id kind value label sort_order is_active created_at conditions keywords',
  tds_deposits: 'id period_month deposit_date amount section challan_no notes created_by created_at updated_at',
  team_members: 'id team_id person_type person_id created_at',
  teams: 'id name description lead_person_type lead_person_id created_at updated_at',
  therapist_groups: 'id name color description sort_order created_at updated_at',
  therapist_sheets: 'psychologist_id spreadsheet_id created_at updated_at',
  training_courses: 'id title description audience is_published required created_by created_at updated_at',
  training_lessons: 'id course_id position title body video_url resource_url created_at updated_at',
  training_progress: 'id person_type person_id lesson_id completed_at',
};

module.exports = { KEPT, DELETED, MIXED, NOT_CLIENT };
