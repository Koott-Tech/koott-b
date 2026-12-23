/**
 * utils/fileRepairs.js without a database: what the three functions of migration 0072 do, on a Map.
 * Every call works on copies and has no wait inside, as the row lock guarantees in Postgres. The SQL
 * itself is proved on real databases by deploy/local-aws/filesFlow.js, with the same steps.
 *
 *   rows.state.dead = true          the database does not answer (or a function: (name) => boolean)
 *   rows.clock.skip(seconds)        time passes
 */
const crypto = require('crypto');

const copy = (v) => (v == null ? null : JSON.parse(JSON.stringify(v)));

function createFakeRepairs() {
  const table = new Map();
  const state = { dead: false, calls: [] };
  let ahead = 0;
  const now = () => Date.now() + ahead;
  const HOLD_SECONDS = 180;
  const id = (bucket, key) => `${bucket}\n${key}`;
  const later = (a, b) => (Math.max(a || 0, b || 0) || null);
  const answer = (name, fn) => async (...args) => {
    state.calls.push([name, ...args]);
    if (typeof state.dead === 'function' ? state.dead(name) : state.dead) throw Object.assign(new Error('fetch failed'), { code: 'DEAD' });
    return copy(fn(...args));
  };

  const begin = (bucket, key, change, { force = false } = {}) => {
    const old = table.get(id(bucket, key)) || null;
    if (old) {
      if (old.held_until > now()) return { ok: false, reason: 'busy' };
      if (change.action === 'copy') return { ok: false, reason: 'waiting' };
      if (!force && old.s3 === 'waiting' && old.supabase === 'waiting' && (old.action === 'save' || (old.action === 'delete' && old.undo))) return { ok: false, reason: 'unsettled' };
    }
    const row = {
      bucket, key, change_id: crypto.randomUUID(), action: change.action, s3: 'waiting', supabase: 'waiting', undo: false, existed: null, replace: Boolean(change.replace),
      sha256: change.sha256 || null, size: change.size ?? null, content_type: change.content_type || null, cache_control: change.cache_control || null,
      before: copy(old), held_until: now() + HOLD_SECONDS * 1000, s3_late_until: old?.s3_late_until || null, supabase_late_until: old?.supabase_late_until || null,
      failures: 0, needs_person: false, reason: null, next_try_at: now(), created_at: old?.created_at || now(),
    };
    table.set(id(bucket, key), row);
    return { ok: true, change_id: row.change_id, before: old, s3_late: (old?.s3_late_until || 0) > now(), supabase_late: (old?.supabase_late_until || 0) > now() };
  };

  const finish = (bucket, key, changeId, outcome, r = {}) => {
    const row = table.get(id(bucket, key));
    if (!row || row.change_id !== changeId) return false;
    if (outcome === 'clear' || (outcome === 'restore' && !row.before)) { table.delete(id(bucket, key)); return true; }
    if (outcome === 'restore') { table.set(id(bucket, key), { ...row.before, change_id: crypto.randomUUID(), held_until: null }); return true; }
    ['s3', 'supabase', 'undo', 'existed', 'replace'].forEach((f) => { if (r[f] != null) row[f] = r[f]; });
    if (row.s3 === 'done' || row.supabase === 'done') row.before = null;
    row.s3_late_until = later(row.s3_late_until, r.s3_late && now() + r.s3_late * 1000);
    row.supabase_late_until = later(row.supabase_late_until, r.supabase_late && now() + r.supabase_late * 1000);
    row.failures = outcome === 'fail' ? row.failures + 1 : 0;
    row.needs_person = Boolean(r.needs_person) || (r.max_failures != null && row.failures >= r.max_failures);
    Object.assign(row, { change_id: crypto.randomUUID(), held_until: null, reason: r.reason || null });
    row.next_try_at = Math.max(now() + (r.pause || 0) * 1000, row.s3_late_until || 0, row.supabase_late_until || 0);
    return true;
  };

  const claim = (bucket = null, key = null) => {
    const free = [...table.values()].filter((r) => !(r.held_until > now()) && !(r.s3_late_until > now()) && !(r.supabase_late_until > now())
      && (key ? r.bucket === bucket && r.key === key : !r.needs_person && r.next_try_at <= now()));
    const row = free.sort((a, b) => a.next_try_at - b.next_try_at)[0];
    if (!row) return null;
    Object.assign(row, { change_id: crypto.randomUUID(), held_until: now() + HOLD_SECONDS * 1000 });
    return row;
  };

  const all = () => [...table.values()];
  return {
    HOLD_SECONDS,
    begin: answer('begin', begin),
    finish: answer('finish', finish),
    claim: answer('claim', claim),
    rowOf: answer('rowOf', (bucket, key) => table.get(id(bucket, key)) || null),
    rowsOf: answer('rowsOf', (bucket) => all().filter((r) => r.bucket === bucket)),
    waiting: answer('waiting', all),
    counts: answer('counts', () => ({ waiting: table.size, needsPerson: all().filter((r) => r.needs_person).length })),
    state,
    all: () => copy(all()),
    clock: { skip: (seconds) => { ahead += seconds * 1000; } },
  };
}

module.exports = { createFakeRepairs };
