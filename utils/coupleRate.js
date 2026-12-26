/**
 * Whether a couple's single session booked on the site pays the therapist the couple's rate (story 5.8).
 * The site orders it as "Individual Session"; only the plan says that it is a couple's. Koott decided
 * that it pays the couple's rate; Finance and Admin can turn that off, and it then pays one person's
 * rates, as the old system did. Sessions that staff book and couple packages do not follow this.
 *
 * What counts for a session is what was set when it was booked. So the setting is a list of changes
 * that only grows (app_settings, key couple_rate: { changes: [{ on, at, by }] }), and the session's
 * created_at says which one: a move, an edit or a commission worked out again finds the same answer.
 * No change yet: on. A list that was deleted leaves nothing to go by either, so it is on too, and the log says so.
 */
const { supabaseAdmin } = require('../config/supabase');
const { schemaReady } = require('./schemaReady');
const { FINANCE_COUPLE_RATE_CHANGED } = require('./auditActions').A;

const KEY = 'couple_rate';
const TRIES = 5;
const DELETED = 'The setting for the couple\'s rate (app_settings, couple_rate) was changed before and is now gone. It counts as on, also for sessions booked while it was off. Its changes are in the audit log.';

let asked = false; // whether this program looked for a deleted list since it last saw one
async function sayIfDeleted() {
  if (asked) return;
  asked = true;
  const { data, error } = await supabaseAdmin.from('audit_logs').select('id').eq('action', FINANCE_COUPLE_RATE_CHANGED).limit(1);
  if (error) { asked = false; return; } // only a line in the log depends on it: the next read asks again
  if (data?.length) console.error(DELETED);
}

async function read() {
  if (!(await schemaReady('app_settings', 'key', { strict: true }))) return { row: null, changes: [] };
  const { data: row, error } = await supabaseAdmin.from('app_settings').select('value, updated_at').eq('key', KEY).maybeSingle();
  if (error) throw error;
  const changes = row ? row.value?.changes : [];
  // Never guessed: a wrong answer here is a wrong payout.
  if (!Array.isArray(changes) || changes.some((c) => typeof c?.on !== 'boolean' || Number.isNaN(Date.parse(c.at)))) throw new Error('app_settings couple_rate is not a list of changes');
  if (row) asked = false; else await sayIfDeleted();
  return { row, changes };
}

/** Every change, the oldest first. Throws when it cannot be read. */
const coupleRateChanges = async () => (await read()).changes;

/** What was set at that moment. A session without a time of booking has what counted before any change. */
const wasOn = (changes, at) => (at && changes.findLast((c) => Date.parse(c.at) <= Date.parse(at))?.on) !== false;

/**
 * Sets it from now on: { changes, changed }. Two people at once: the second one adds to what the first
 * one saved, so no change is lost; one that was lost would alter sessions already booked. Null when it
 * did not get its turn.
 */
async function setCoupleRate(on, by) {
  for (let i = 0; i < TRIES; i += 1) {
    const { row, changes } = await read();
    const last = changes.at(-1);
    if ((last ? last.on : true) === on) return { changes, changed: false };
    const at = new Date(Math.max(Date.now(), row ? Date.parse(row.updated_at) + 1 : 0, last ? Date.parse(last.at) + 1 : 0)).toISOString();
    const values = { value: { changes: [...changes, { on, at, by }] }, updated_by: by, updated_at: at };
    const table = supabaseAdmin.from('app_settings');
    const { data, error } = await (row
      ? table.update(values).eq('key', KEY).eq('updated_at', row.updated_at)
      : table.insert({ key: KEY, ...values })).select('key');
    if (error && error.code !== '23505') throw error;
    if (!error && data?.length) return { changes: values.value.changes, changed: true };
  }
  return null;
}

module.exports = { KEY, coupleRateChanges, wasOn, setCoupleRate };
