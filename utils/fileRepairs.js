/**
 * The table file_repairs (migration 0072): the files koott-b is changing now, and those one of the two
 * stores still misses (parallel AWS story 3.1; STORAGE_MODE=both). utils/filesInBoth.js decides what
 * is written here; this file only asks the database. Each call throws when the database does not
 * answer: no change to a file starts without its row.
 *
 *   begin(bucket, key, change, { force })     → { ok, change_id, before, s3_late, supabase_late } | { reason }
 *   finish(bucket, key, changeId, outcome, result)  → false when the file is no longer ours
 *   claim(bucket, key)                        → the next file to repair (or the named one), or null
 *   rowOf(bucket, key) / rowsOf(bucket)       what is known about one file, or a folder's files
 *   waiting()                                 every waiting file, for the copy of story 3.2
 *   counts()                                  { waiting, needsPerson }
 */
const { supabaseAdmin } = require('../config/supabase');
const { fetchAll } = require('./fetchAll');

/** How long one change or repair may hold a file: longer than its slowest write (utils/filesInBoth.js). */
const HOLD_SECONDS = 180;
const TABLE = 'file_repairs';

const answered = ({ data, error }) => { if (error) throw error; return data; };

const begin = async (bucket, key, change, { force = false } = {}) => answered(await supabaseAdmin
  .rpc('file_change_begin', { p_bucket: bucket, p_key: key, p_change: change, p_hold_seconds: HOLD_SECONDS, p_force: force }));
const finish = async (bucket, key, changeId, outcome, result = {}) => answered(await supabaseAdmin
  .rpc('file_change_finish', { p_bucket: bucket, p_key: key, p_change_id: changeId, p_outcome: outcome, p_result: result })) === true;
const claim = async (bucket = null, key = null) => (answered(await supabaseAdmin
  .rpc('file_repair_claim', { p_hold_seconds: HOLD_SECONDS, p_bucket: bucket, p_key: key })) || [])[0] || null;

async function rowOf(bucket, key) {
  const { data, error } = await supabaseAdmin.from(TABLE).select('*').eq('bucket', bucket).eq('key', key).maybeSingle();
  if (error) throw error;
  return data;
}
const rowsOf = (bucket) => fetchAll(() => supabaseAdmin.from(TABLE).select('*').eq('bucket', bucket).order('key'), { key: 'key' });
const waiting = () => fetchAll(() => supabaseAdmin.from(TABLE)
  .select('bucket, key, action, s3, supabase, undo, failures, needs_person, reason, next_try_at, created_at').order('bucket').order('key'), { key: ['bucket', 'key'] });

async function counts() {
  const rows = await waiting();
  return { waiting: rows.length, needsPerson: rows.filter((r) => r.needs_person).length };
}

module.exports = { HOLD_SECONDS, begin, finish, claim, rowOf, rowsOf, waiting, counts };
