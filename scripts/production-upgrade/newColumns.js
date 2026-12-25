/**
 * Every column only the new structure has, on every table the database copy fills, and what a row
 * from the old system has in it (story 2.1, criterion 5). check.js fails on a column without an
 * answer, on an answer without a column, and on one that is not true of the column's default;
 * scripts/database-copy/fillIn.js fills those that say `filled`.
 *
 *   filled        worked out from the old row by copy.js fill-in. The column has no default, or one
 *                 that means "empty" ('{}', false for a mark), or none for a copied row (0078)
 *   default fits  the column's default is true of an old row
 *   empty         left empty on purpose, and the column has no default, or none for a copied row (0078)
 *
 * A default is what hurts in silence: the copy gives it to every row, and afterwards nobody can
 * see that it is not a real value. So a default needs one of the first two answers, never `empty`.
 */
const E = 'empty';
const F = 'filled';
const D = 'default fits';

/** [table, answer, columns, why] */
const ANSWERED = [
  ['assessment_sessions', E, 'assessment_id assessment_slug user_id payment_id session_number first_name last_name email phone phone_number child_name child_age google_calendar_event_id google_calendar_link google_meet_link google_meet_method reschedule_count', 'the old system does not hold it; the table has no rows there'],
  ['assessment_sessions', E, 'completion_date report session_summary session_notes', '0082: no old row has them. The old system could not complete one either'],
  ['assessment_sessions', D, 'currency', 'INR: the old system takes nothing else'],
  ['assessment_submissions', E, 'test_slug test_name condition_slug request_key', '0060: nothing reads the first three any more, and a request key belongs to the new page\'s attempts'],
  ['assessment_submissions', E, 'emailed_at email_due_at email_error', '0060: without a due time the worker never sends an old report a second time'],
  ['assessment_submissions', D, 'email_attempts email_sent_to', 'none by the new system'],
  ['client_packages', F, 'psychologist_id package_type session_count total_sessions', 'from its package. Not the sessions when the purchase\'s own sessions name another number: a refund is a share of it'],
  ['client_packages', F, 'purchased_at', 'the row\'s created_at. The default is now(), so 0078 gives a copied row none'],
  ['client_packages', E, 'price total_amount amount_paid', 'what was paid is on the payment. The package\'s price of today may be another, and nothing reads these for an old purchase'],
  ['client_packages', E, 'first_session_id', 'a refund looks through all the purchase\'s sessions without it'],
  ['client_packages', E, 'validity_days valid_until', 'old packages have no end date (3.14)'],
  ['client_packages', E, 'plan_id payment_id expires_at plan_therapist_types', 'plans are the new system\'s only'],
  ['clients', F, 'gender', 'from sex, when it is one of the words the profile offers'],
  ['clients', E, 'time_zone phone_verified_at emergency_contact year_of_birth preferred_language', 'never asked there. An age is no year of birth'],
  ['clients', E, 'erased_at', '0080: nobody of the old system was deleted here. A date would empty the client'],
  ['clients', D, 'reminder_whatsapp reminder_email', 'yes: the old system reminds everybody'],
  ['commission_history', E, 'company_revenue net_company_revenue', 'money: not held there. koott-b shows Koott\'s share from commission_amount and session_amount of the same row'],
  ['commission_history', E, 'session_date', 'read from the session'],
  ['conversations', D, 'is_active', 'yes: the old system closes none'],
  ['conversations', F, 'last_message_at', 'its newest message\'s time, once the old system has stopped (--last). Without it the list shows old ones first'],
  ['email_verifications', E, 'user_role verification_type otp_hash', 'a code lives for minutes; an old one is not taken'],
  ['email_verifications', D, 'is_verified', 'no: the safe side. An address confirmed there is asked again'],
  ['event_pages', E, 'cms_data seo_title seo_description canonical_url starts_at ends_at source_url cancelled_at', 'the content job of the switch brings the pages (0042); staff enter the rest'],
  ['event_registrations', E, 'country_code whatsapp_e164 event_title full_name session_join_url user_id cancelled_at', 'koott-b shows name and event_slug when these are empty'],
  ['expense_categories', E, 'pl_group', 'koott-b takes the group from the name until staff choose one'],
  ['expenses', E, 'settlement_gross settlement_received', 'only for Razorpay\'s payouts, which the new system enters'],
  ['finance_salary_employees', E, 'salary', 'not held there, so nothing can be worked out: finance types every monthly salary in'],
  ['free_assessments', E, 'user_id session_id assessment_number', 'not held there; the table has no rows'],
  ['income_entries', E, 'source', 'income_source holds it, and is what koott-b reads'],
  ['messages', F, 'sender_type', 'the same value as sender_role'],
  ['messages', D, 'message_type', 'text: the old system sends nothing else'],
  ['monthly_finance_dashboard', E, 'snapshot', 'the new system\'s own'],
  ['monthly_finance_dashboard', E, 'refund_total', 'not held there, and never 0 (0078). koott-b works such a month out, locked or not, as the live site does'],
  ['sessions', E, 'booked_by', '0071: koott-b reads who booked from the payment, and shows nobody when that does not say'],
  ['notifications', E, 'user_role related_id related_type assessment_id assessment_session_id new_date new_time original_date original_time reason request_type session_id session_number', 'an old notice is shown by its title and message'],
  ['packages', E, 'validity_days', 'no end date (3.14)'],
  ['payments', F, 'razorpay_payment_id', 'provider_payment_id, when it is Razorpay\'s. A refund needs it'],
  ['payments', F, 'payment_channel gateway_fee', '0026: razorpay or direct, and no fee for direct'],
  ['payments', E, 'assessment_session_id payment_status transaction_id order_id razorpay_response receipt session_type session_count package_type package_group_id remaining_sessions scheduled_date scheduled_time payment_received_date created_by failed_at reference_number', 'the old system does not hold it on the payment; koott-b reads status, completed_at and the session'],
  ['payments', D, 'admin_created record_only payment_screenshot_uploaded', 'read nowhere: koott-b reads those marks in razorpay_params, which is copied'],
  ['payments', E, 'coupon_id coupon_code original_amount tax_rate tax_mode booking_for plan_id', 'coupons, tax lines and plans are the new system\'s only'],
  ['payments', D, 'discount_amount tax_amount', '0: there are no coupons and no tax lines there'],
  ['payouts', E, 'amount payout_amount', 'net_payout holds it, and is what koott-b reads'],
  ['psychologist_recurring_blocks', E, 'google_calendar_event_id time_slots blocked_until', 'not held there; the table has no rows'],
  ['psychologist_recurring_blocks', D, 'block_entire_day', 'yes: the safe side. A row with times would block its whole day, so nobody is booked into it; fill-in lists such rows for staff'],
  ['psychologists', F, 'specialist_category session_modes', '0020'],
  ['psychologists', F, 'qualifications', '0054'],
  ['psychologists', F, 'slug seo_title seo_description', 'from the live pages (0041)'],
  ['psychologists', F, 'shown_on_site', '0068: those with a live page. The default is no'],
  ['psychologists', D, 'is_active', 'yes: the old system has no such mark, and everybody there may sign in. The public site goes by shown_on_site'],
  ['psychologists', D, 'languages', 'empty: 0020 gave everybody Malayalam and English, which clients see. fill-in lists who has none'],
  ['psychologists', D, 'therapy_methods concerns therapy_kinds card_tags', 'empty: staff choose them'],
  ['psychologists', E, 'individual_session_price psychiatrist_15min_price psychiatrist_30min_price better_parent_pricing', 'prices: scripts/list-missing-prices.js lists who has none'],
  ['psychologists', E, 'user_id google_id display_order listing_priority therapist_group_id employment_type registration_number', 'not held there; staff enter it'],
  ['psychologists', E, 'ug_college pg_college mphil_college phd_college card_intro working_hours intro_video_url intro_video_thumb approaches profile_videos profile_media office_address office_maps_url voice_intro_url concern_lines faq_question_1 faq_answer_1 faq_question_2 faq_answer_2 faq_question_3 faq_answer_3 demo_reviews', 'the profile\'s own words; staff or scripts/live-therapists/load.js enter them'],
  ['receipts', F, 'file_url', 'pdf_url, when it is a web address'],
  ['receipts', E, 'short_receipt_number transaction_id receipt_details file_path file_size receipt_url receipt_number_long', 'koott-b takes them from the payment and the session, and numbers its own receipts'],
  ['revoked_tokens', E, 'user_id', 'the token itself is what is refused'],
  ['security_logs', F, 'event_type severity ip_address', 'the same values as event, level and ip'],
  ['security_logs', E, 'event_data memory_usage_mb method reason url', 'details holds what the old system wrote down'],
  ['sessions', D, 'reschedule_count', 'none: the old system does not count them, so the first move here is the first'],
  ['sessions', E, 'description coupon_code no_show_by session_mode session_place feedback_tags client_note booking_for', 'not asked there; koott-b takes an empty mode as online'],
  ['sessions', D, 'discount_amount', '0: there are no coupons there'],
  ['sessions', E, 'package_cancel_rule duration_minutes', '0063: the first is written when the new system cancels one; an empty length is the package\'s'],
  ['users', E, 'name phone_number last_active_at', 'names and phones are on the client; nobody was active here yet'],
];

/** { 'clients.gender': { answer, why } } */
const NEW_COLUMNS = {};
for (const [table, answer, columns, why] of ANSWERED) {
  for (const column of columns.split(' ')) {
    if (NEW_COLUMNS[`${table}.${column}`]) throw new Error(`newColumns.js: ${table}.${column} is answered twice`);
    NEW_COLUMNS[`${table}.${column}`] = Object.freeze({ answer, why });
  }
}

/** A default that is no value, so fill-in can tell that nobody has set it yet. */
const EMPTY_DEFAULT = /^('\{\}'::text\[\]|false)$/;
/** A default that is a value to the app and nothing to the copy (0078). */
const NOT_FOR_COPIES = /session_replication_role/;
const MOMENT = /now\(\)|current_|_timestamp|random|nextval|localtime/i;

/**
 * What is wrong between the list and a database, in words; [] when nothing is.
 * @param {string[]} columns                  'clients.gender' for each new column of a copied table
 * @param {Object<string, string>} defaults   the same → its default, where it has one
 */
function newColumnProblems(columns, defaults, answers = NEW_COLUMNS) {
  const out = columns.filter((c) => !answers[c]).map((c) => `${c} is only in the new structure and has no answer in newColumns.js: what does a row from the old system have there?`);
  Object.keys(answers).filter((c) => !columns.includes(c)).forEach((c) => out.push(`newColumns.js answers for ${c}, which is no column only the new structure has`));
  for (const c of columns.filter((x) => answers[x])) {
    const { answer } = answers[c];
    const value = defaults[c];
    if (answer === E && value !== undefined && !NOT_FOR_COPIES.test(value)) out.push(`newColumns.js: ${c} is said to stay empty, and every copied row would get ${value}`);
    if (answer === D && value === undefined) out.push(`newColumns.js: ${c} is said to have a default that fits, and has none`);
    if (value !== undefined && MOMENT.test(value) && !NOT_FOR_COPIES.test(value)) out.push(`newColumns.js: ${c} would hold the moment of the copy (${value}). Give a copied row none, as 0078 does`);
    if (answer === F && value !== undefined && !EMPTY_DEFAULT.test(value) && !NOT_FOR_COPIES.test(value)) out.push(`newColumns.js: ${c} is to be filled, but every copied row gets ${value}, which cannot be told from a real value`);
  }
  return out;
}

module.exports = { NEW_COLUMNS, newColumnProblems };
