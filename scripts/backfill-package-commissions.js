/**
 * Backfill commission_history for completed package sessions.
 *
 * What it does:
 *   1. Finds all completed sessions that belong to a package or were booked with a plan.
 *   2. Leaves alone every session that has a commission_history row, paid or not: what is
 *      recorded never changes.
 *   3. Records for the others what a payout pays for them (commissionCalculationService).
 *
 * Run:
 *   node scripts/backfill-package-commissions.js [--dry-run]
 *
 * --dry-run  Print what would be processed without writing anything.
 */

const { supabaseAdmin } = require('../config/supabase');
const { fetchAll, fetchAllByIds } = require('../utils/fetchAll');
const { calculateAndRecordCommission } = require('../services/commissionCalculationService');

const DRY_RUN = process.argv.includes('--dry-run');

async function main() {
  console.log(`\n=== Package Commission Backfill ${DRY_RUN ? '[DRY RUN]' : ''} ===\n`);

  // 1. Fetch all completed package sessions
  // Page by page: the database gives at most 1,000 rows at once, and does not say that there are more
  const sessions = await fetchAll(() => supabaseAdmin
    .from('sessions')
    .select('id, package_id, scheduled_date')
    .not('package_id', 'is', null)
    .eq('status', 'completed')
    .order('id'));
  console.log(`Found ${sessions.length} completed package sessions.`);

  // 2. Fetch existing commission_history rows for these sessions
  const sessionIds = sessions.map(s => s.id);
  const histories = await fetchAllByIds(sessionIds, (part) => supabaseAdmin
    .from('commission_history')
    .select('id, session_id')
    .in('session_id', part)
    .order('id'));

  const recorded = new Set(histories.map(h => h.session_id));
  const toSkip = sessions.filter(s => recorded.has(s.id));
  const toProcess = sessions.filter(s => !recorded.has(s.id));

  console.log(`  Already recorded (skipping): ${toSkip.length}`);
  console.log(`  To backfill:                 ${toProcess.length}\n`);

  if (DRY_RUN) {
    toProcess.forEach(s => console.log(`  [dry] Would backfill session ${s.id} (package ${s.package_id})`));
    console.log('\nDry run complete — nothing written.');
    return;
  }

  // 3. Record the commission of each session
  let success = 0;
  let skipped = 0;
  let failed = 0;

  for (const s of toProcess) {
    try {
      if (!(await calculateAndRecordCommission(s.id))) { // it logged why
        skipped++;
        continue;
      }
      console.log(`  ✅ ${s.id}  package=${s.package_id}  date=${s.scheduled_date}`);
      success++;
    } catch (err) {
      console.error(`  ❌ ${s.id}  ${err.message}`);
      failed++;
    }
  }

  console.log(`\n=== Done: ${success} recorded, ${skipped} not recorded, ${failed} failed ===\n`);
}

main().catch(err => {
  console.error('Fatal:', err);
  process.exit(1);
});
