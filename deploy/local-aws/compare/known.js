/**
 * Differences that are understood, each with its reason (criterion 3: "each difference is fixed or
 * listed with a reason the user can judge"). Anything not listed here fails the run. An entry that
 * no longer happens also fails it, so the list cannot go stale.
 *
 *   { case: /pattern of the case name/, gap: /pattern of the difference/, why: 'reason' }
 *   waits: true   not accepted: koott-b still has to change, and the run fails until it has
 */
module.exports = [
  { case: /^triggers: therapist changes wait in listing_changes$/, gap: /^count 0 \| [1-9]/, why: 'by design (migration 0059): Supabase calls the website at once through pg_net and leaves no row; plain Postgres has no pg_net, so a row waits for the worker job listing-refresh, at most 20 seconds' },
  { case: /^(errors|text search): .*\((23502|23503|23505|23514)\)$/, gap: /^error \{"code":"(\d+)","message":("(?:[^"\\]|\\.)*"),"details":".* \| \{"code":"\1","message":\2,"details":(null|"Key i)/, why: "Postgres leaves the row's own values out of `details` for a role that row level security applies to. service_role has no BYPASSRLS on plain Postgres, as on RDS (scripts/bootstrap-database.js). Status, code and message, which names the rule, are the same; koott-b writes `details` to its log and decides nothing by it" },
];
