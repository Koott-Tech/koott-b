/**
 * Story 5.8: 0063, by its text. What its functions do when two ask at once is proved on Postgres 17
 * and on Supabase's image by deploy/local-aws/guardsProof.js.
 */
const fs = require('fs');
const path = require('path');

const sql = fs.readFileSync(path.join(__dirname, '..', 'supabase', 'migrations', '0063_refund_and_booking_guards.sql'), 'utf8')
  .replace(/--[^\n]*/g, ' ').replace(/\s+/g, ' ');
const body = (name) => sql.split(`create or replace function public.${name}(`)[1].split('$$;')[0];

it('only adds: six empty columns, two indexes, nine functions', () => {
  expect([...sql.matchAll(/add column if not exists (\w+) (\w+)([^,;]*)/g)].map((m) => [m[1], m[2], m[3].trim()])).toEqual([
    ['package_rule', 'text', ''], ['refund_key', 'text', ''], ['slot_taken', 'boolean', ''], ['package_cancel_rule', 'text', ''], ['duration_minutes', 'integer', ''], ['session_minutes', 'integer', ''],
  ]);
  expect(sql).not.toMatch(/\bdrop\b|truncate|create trigger|create extension|create (table|policy)|set not null|auth\./i);
  // One delete: the session staff ask to delete, once the guard allows it (change_session).
  expect(sql.match(/delete from [\w.]+ where [^;]+/gi)).toEqual(['delete from public.sessions where id = p_id']);
  expect(sql.match(/create or replace function public\.\w+/g)).toHaveLength(9);
  // The unique rule of 0003 on a therapist's times stays (criterion 10).
  expect(sql).not.toContain('sessions_no_double_booking');
});

it('each function reads only after it holds the lock', () => {
  const inOrder = (text, ...parts) => { const at = parts.map((p) => text.indexOf(p)); expect(at.every((x) => x >= 0)).toBe(true); expect(at).toEqual([...at].sort((a, b) => a - b)); };
  // Everywhere in this order: therapist, purchase, session, payment, refund request.
  inOrder(body('claim_refund'), 'from public.sessions', 'from public.payments where id = v_key.payment_id for no key update', 'where id = p_request_id for update', 'update public.refund_requests');
  inOrder(body('change_session'), "pg_advisory_xact_lock(hashtextextended('package:'", 'from public.sessions where id = p_id for update', "'session_changed'", 'session_refund_state(p_id, true)', 'delete from public.sessions');
  inOrder(body('cancel_package_session'), "pg_advisory_xact_lock(hashtextextended('package:'", 'from public.refund_requests', 'package_places_used', 'update public.sessions');
  inOrder(body('claim_therapist_time'), "pg_advisory_xact_lock(hashtextextended('therapist:'", 'from public.sessions', 'from public.assessment_sessions', 'from public.slot_locks', "pg_advisory_xact_lock(hashtextextended('package:'", 'package_places_used', 'insert into public.');
  // One payment, one session (or one package booked up front): asked under the payment's own lock.
  inOrder(body('claim_therapist_time'), "from public.payments where id = (v_row ->> 'payment_id')::uuid for no key update", "'payment_refunding'", "s.package_group_id is null or s.package_group_id is distinct from", "'payment_used'", 'insert into public.');
});

it('only the API’s own role may call them', () => {
  ['package_places_used', 'claim_refund', 'cancel_package_session', 'claim_therapist_time', 'session_refund_state', 'settle_refund', 'open_payment_refund', 'change_session', 'purchase_refunded'].forEach((f) => {
    expect(sql).toMatch(new RegExp(`revoke execute on function public\\.${f}\\([^)]*\\) from public, anon, authenticated;`));
    expect(sql).toMatch(new RegExp(`grant execute on function public\\.${f}\\([^)]*\\) to service_role;`));
  });
  expect(sql).not.toMatch(/security definer/i);
});

it('only one function writes the mark that lets a job or a notice send a refund', () => {
  expect(sql.match(/insert into public\.refund_requests \([^)]*slot_taken[^)]*\)/g)).toHaveLength(1);
  expect(body('open_payment_refund')).toContain('requested_by_type, slot_taken)');
  expect(sql).not.toMatch(/set [^;]*slot_taken\s*=/);
  expect(body('claim_refund')).toMatch(/p_decided_by is null and v_row\.slot_taken is not true and \(v_row\.package_rule = 'staff' or v_row\.session_id is null\)/);
});
