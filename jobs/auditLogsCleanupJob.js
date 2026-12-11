/**
 * Audit Logs Cleanup Job (story 13.4b; AD-20; port of koott-backend 1b0351b)
 *
 * Deletes general audit entries older than AUDIT_LOG_RETENTION_DAYS (default 30) and
 * protected ones (utils/auditActions.js: booking and session changes, role and access,
 * clinical reads, money, sign-in, settings) older than AUDIT_LOG_PROTECTED_RETENTION_DAYS
 * (default 365). Nothing else.
 *
 * Runs weekly: `audit-logs-cleanup` in jobs/registry.js, Sunday 03:00 IST, in
 * `node worker.js`; never at boot. No other code path deletes audit rows (a test checks).
 */

const env = require('../config/env');
const { supabaseAdmin } = require('../config/supabase');
const { PROTECTED_ACTIONS } = require('../utils/auditActions');

const DAY_MS = 24 * 60 * 60 * 1000;
const BATCH_SIZE = 1000;

/**
 * The one PostgREST `or` filter both the count and the delete use, so they cannot disagree
 * about what is eligible: general entries past the general cutoff, protected entries past the
 * protected cutoff. Action names are double-quoted (two contain dots).
 */
function retentionFilter(now = new Date()) {
  const generalCutoff = new Date(now.getTime() - env.AUDIT_LOG_RETENTION_DAYS * DAY_MS).toISOString();
  const protectedCutoff = new Date(now.getTime() - env.AUDIT_LOG_PROTECTED_RETENTION_DAYS * DAY_MS).toISOString();
  const list = `(${PROTECTED_ACTIONS.map((a) => `"${a}"`).join(',')})`;
  return `and(timestamp.lt.${generalCutoff},action.not.in.${list}),and(timestamp.lt.${protectedCutoff},action.in.${list})`;
}

/**
 * Run cleanup job
 *
 * @param {{ now?: Date }} [opts] the instant retention is counted from (tests)
 * @returns {Promise<Object>} { success: boolean, deleted: number, error?: string }
 */
const runAuditLogsCleanup = async ({ now = new Date() } = {}) => {
  try {
    console.log('🧹 Starting audit logs cleanup job...');
    const startTime = Date.now();
    const filter = retentionFilter(now);
    console.log(`🧹 Audit retention: ${env.AUDIT_LOG_RETENTION_DAYS} days general, ${env.AUDIT_LOG_PROTECTED_RETENTION_DAYS} days for ${PROTECTED_ACTIONS.length} protected actions`);

    // First, count how many logs will be deleted
    const { count, error: countError } = await supabaseAdmin
      .from('audit_logs')
      .select('*', { count: 'exact', head: true })
      .or(filter);

    if (countError) {
      console.error('❌ Error counting audit logs:', countError);
      return {
        success: false,
        deleted: 0,
        error: countError.message
      };
    }

    const logsToDelete = count || 0;

    if (logsToDelete === 0) {
      console.log('✅ No audit logs to clean up (all within retention)');
      return {
        success: true,
        deleted: 0
      };
    }

    console.log(`📋 Found ${logsToDelete} audit log(s) past retention`);

    // Batched deletion to avoid long transactions/timeouts
    let totalDeleted = 0;
    let hasMore = true;

    while (hasMore) {
      const { data: deletedRows, error: deleteError } = await supabaseAdmin
        .from('audit_logs')
        .delete()
        .or(filter)
        .limit(BATCH_SIZE)
        .select('id');

      if (deleteError) {
        console.error('❌ Error deleting audit logs:', deleteError);
        return {
          success: false,
          deleted: totalDeleted,
          error: deleteError.message
        };
      }

      const deletedCount = deletedRows?.length || 0;
      totalDeleted += deletedCount;
      hasMore = deletedCount === BATCH_SIZE; // If we got a full batch, there might be more
    }

    const duration = Date.now() - startTime;
    console.log(`✅ Audit logs cleanup completed: Deleted ${totalDeleted} log(s) (${duration}ms)`);

    return {
      success: true,
      deleted: totalDeleted,
      duration
    };
  } catch (error) {
    console.error('❌ Exception in audit logs cleanup job:', error);
    return {
      success: false,
      deleted: 0,
      error: error.message
    };
  }
};

module.exports = {
  runAuditLogsCleanup,
  retentionFilter
};
