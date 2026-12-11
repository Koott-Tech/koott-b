const defaultAvailabilityService = require('../utils/defaultAvailabilityService');

/**
 * The daily availability job (`daily-availability` in jobs/registry.js; runs at 00:00 IST in
 * `node worker.js`, story 13.4b). Nothing here schedules itself.
 */
class DailyAvailabilityService {
  constructor() {
    this.isRunning = false;
  }

  /**
   * Adds the next day (3 weeks from today) to every default availability, then removes
   * past availability records.
   */
  async runDaily() {
    if (this.isRunning) {
      console.log('⏭️  Daily availability update already running, skipping...');
      return;
    }

    this.isRunning = true;
    console.log('🕛 Running daily availability update (12:00 AM)...');

    try {
      // Step 1: Add next day availability (3 weeks from today)
      const result = await defaultAvailabilityService.addNextDayAvailability();
      if (result.success) {
        console.log(`✅ Daily availability update completed: ${result.message}`);
        console.log(`   - Updated: ${result.updated || 0} psychologists`);
        console.log(`   - Skipped: ${result.skipped || 0} psychologists`);
      } else {
        console.error(`❌ Daily availability update failed: ${result.message}`);
      }

      // Step 2: Clean up past availability records
      console.log('\n🧹 Running daily cleanup of past availability records...');
      const cleanupResult = await defaultAvailabilityService.cleanupPastAvailability();
      if (cleanupResult.success) {
        console.log(`✅ Cleanup completed: ${cleanupResult.message}`);
        console.log(`   - Deleted: ${cleanupResult.deleted || 0} past records`);
      } else {
        console.error(`❌ Cleanup failed: ${cleanupResult.message}`);
      }
    } catch (error) {
      console.error('❌ Error in daily availability update:', error);
    } finally {
      this.isRunning = false;
    }
  }
}

module.exports = new DailyAvailabilityService();
