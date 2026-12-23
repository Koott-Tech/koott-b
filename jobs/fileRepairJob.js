/**
 * file-repair (parallel AWS story 3.1): with STORAGE_MODE=both, makes both stores the same again after
 * one of them missed a save or a delete (table file_repairs, migration 0072). Every minute it takes the
 * files that are due, one at a time; two runs never take the same one. With STORAGE_MODE=s3 it only
 * says so when files still wait; with supabase it looks at nothing.
 *
 * A file that failed ten times, over about four hours (utils/filesInBoth.js), waits for a person: once a
 * day the Operations team gets a task with the number of them, never a file's name. A person mends the
 * cause and then saves the file again, or runs storage.inBoth().repairFile(bucket, key).
 *
 * Resolves { idle: true } | { success: true, repaired } | { success: false, reason }.
 */
const env = require('../config/env');

/** One run ends well before the next begins, and before a stopping worker is cut off. */
const RUN_MS = 15 * 1000;

async function tellStaff(count) {
  const { teamByName } = require('../utils/people');
  const { createTask } = require('../controllers/tasksController');
  const team = await teamByName('Operations');
  if (!team) return;
  const day = new Date(Date.now() + 330 * 60 * 1000).toISOString().slice(0, 10); // India's date
  await createTask({
    title: `${count} uploaded ${count === 1 ? 'file is' : 'files are'} in one file store only and could not be copied. Tell the developer`,
    assignee_type: 'team', assignee_id: team.id, priority: 'high', auto_key: `file_repairs:${day}`,
  }, { type: 'system' });
}

async function runFileRepair() {
  const mode = env.storageMode();
  if (mode === 'supabase') return { idle: true };
  if (mode === 's3') {
    // Nobody repairs these any more: s3 was set too early, and S3 may hold an old version of them.
    const { waiting } = await require('../utils/fileRepairs').counts();
    return waiting ? { success: false, reason: `${waiting} file(s) still wait for repair: set STORAGE_MODE back to both first` } : { idle: true };
  }
  const files = require('../utils/storage').inBoth();
  const { repaired, failed } = await files.repairDue(RUN_MS);
  const { needsPerson } = await files.repairCounts();
  if (needsPerson) await tellStaff(needsPerson);
  if (failed || needsPerson) return { success: false, reason: `${failed} could not be repaired now, ${needsPerson} need a person` };
  return repaired ? { success: true, repaired } : { idle: true };
}

module.exports = { runFileRepair, RUN_MS };
