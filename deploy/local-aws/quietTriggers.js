/**
 * Every trigger the migrations put on a table the database copy fills, by name, with the proof in
 * proveCopy.js that a copied row does not set it off (story 2.1, criterion 4).
 *
 * A new trigger must be added here WITH a proof there. Until then two things fail:
 * __tests__/databaseCopy.test.js, which reads the migrations, and proveCopy.js, which asks the
 * database for every trigger the copied tables have.
 *
 * Postgres leaves an ordinary trigger out for a row that arrives by its own copy. One made with
 * `enable always` or `enable replica` runs; proveCopy.js refuses those on a copied table.
 */
const QUIET = Object.freeze({
  trg_updated_at: 'keeps the old side\'s "last changed"', // trg_<table>_updated_at (0001)
  payments_analytics_enqueue: 'queues no conversion', // 0011
  psychologists_listing_changed: 'asks for no refresh of the therapist list', // 0037, 0059
  psychologists_listing_added: 'asks for no refresh of the therapist list', // 0059
  psychologists_listing_removed: 'asks for no refresh of the therapist list', // 0059
  psychologists_expertise_text: 'leaves the text as it arrives', // 0067
  session_sheet_changed: 'marks no session as to be written to a Google Sheet again', // 0070
  sessions_became_couple_package: 'drops no amount of the old system', // 0071
  zz_client_erased_guard: 'refuses and empties no copied row', // 0080
  copy_refuses_writes: 'lets the copy through', // 0077
});
/** Triggers on tables the copy never fills. */
const ELSEWHERE = Object.freeze(['coupons_set_updated_at', 'client_erasures_work']); // 0003, 0085; and trg_<table>_updated_at on the Wix backup (0042)

/** trg_clients_updated_at → trg_updated_at. */
const kindOf = (name) => name.replace(/^trg_.+_updated_at$/, 'trg_updated_at');

module.exports = { QUIET, ELSEWHERE, kindOf };
