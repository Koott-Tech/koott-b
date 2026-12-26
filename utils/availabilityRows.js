/**
 * Saving availability rows: one (psychologist_id, date) row each, set to the given time slots
 * (story 13.4c, CH-18). Was one select and one update or insert per row.
 *
 *   await saveAvailabilityRows([{ psychologist_id, date, time_slots }, ...])
 *
 * One upsert on the table's unique (psychologist_id, date): an existing row gets the new
 * time_slots and updated_at (nothing else changes, as the update did), a missing one is
 * inserted. A date listed twice keeps the later slots, as the second update did. If the one
 * upsert fails, the rows are saved one by one as before, so one bad row does not stop the
 * rest. Errors are not thrown: the answer is { failed, of }, how many days were not saved and of how many.
 */
const { supabaseAdmin } = require('../config/supabase');

async function saveOneByOne(rows, stamp) {
  const failed = new Set();
  for (const record of rows) {
    const { data: existing } = await supabaseAdmin
      .from('availability')
      .select('id')
      .eq('psychologist_id', record.psychologist_id)
      .eq('date', record.date)
      .single();
    const { error } = existing
      ? await supabaseAdmin.from('availability').update({ time_slots: record.time_slots, updated_at: stamp }).eq('id', existing.id)
      : await supabaseAdmin.from('availability').insert(record);
    if (error) {
      console.error('❌ Working hours of a day not saved:', error.code || 'no answer');
      failed.add(record.date);
    } else failed.delete(record.date);
  }
  return failed.size;
}

async function saveAvailabilityRows(records) {
  if (!records || !records.length) return { failed: 0, of: 0 };
  const stamp = new Date().toISOString();
  const latest = new Map();
  records.forEach((r) => latest.set(`${r.psychologist_id}|${r.date}`, r));
  const rows = [...latest.values()].map((r) => ({
    psychologist_id: r.psychologist_id,
    date: r.date,
    time_slots: r.time_slots,
    updated_at: stamp,
  }));
  const { error } = await supabaseAdmin.from('availability').upsert(rows, { onConflict: 'psychologist_id,date' });
  return { failed: error ? await saveOneByOne(records, stamp) : 0, of: rows.length };
}

module.exports = { saveAvailabilityRows };
