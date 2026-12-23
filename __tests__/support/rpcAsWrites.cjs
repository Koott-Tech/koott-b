/**
 * For tests that record each query (`chain(table)`): the guard's database functions (0063) as the
 * one update they make, so a test reads what was written as it reads any other update.
 */
module.exports = (chain) => async (fn, args) => {
  const w = fn === 'change_session' ? { table: 'sessions', id: args.p_id, row: args.p_patch, was: args.p_was } : args.p_write;
  const q = chain(w.table).update(w.row).eq('id', w.id);
  if (w.was?.status) q.eq('status', w.was.status);
  const { data, error } = await q.select('*');
  if (error) return { data: null, error };
  const row = Array.isArray(data) ? data[0] : data;
  return { data: row ? { ok: true, row } : { ok: false, reason: 'session_changed' }, error: null };
};
