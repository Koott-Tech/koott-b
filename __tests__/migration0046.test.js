/**
 * Story 11.2, requirements 1 and 2 (SB-25, SF-05, SB-19; AD-14, AD-16): migration 0046 turns
 * RLS on for every table in public (psychologist_date_blocks had none) and revokes execute on
 * every function in public from public, anon and authenticated, now and for functions added
 * later, keeping the service role's access. The local database check (has_function_privilege,
 * pg_tables.rowsecurity, an anon REST call) is in the story's Status; this pins the file.
 */
const fs = require('fs');
const path = require('path');

const DIR = path.join(__dirname, '..', 'supabase', 'migrations');
const file = fs.readdirSync(DIR).find((f) => f.startsWith('0046_'));
const sql = () => fs.readFileSync(path.join(DIR, file), 'utf8')
  .replace(/--[^\n]*/g, ' ').toLowerCase().replace(/\s+/g, ' ');

test('0046 exists', () => {
  expect(file).toMatch(/^0046_[a-z0-9_]+\.sql$/);
});

test('RLS on psychologist_date_blocks, revoked from anon and authenticated; every other public table too', () => {
  const s = sql();
  expect(s).toMatch(/alter table (public\.)?psychologist_date_blocks enable row level security/);
  expect(s).toMatch(/revoke all on (table )?(public\.)?psychologist_date_blocks from anon, authenticated/);
  expect(s).toMatch(/pg_tables[\s\S]*rowsecurity[\s\S]*enable row level security/);
});

test('execute revoked on every public function, the service role kept, default privileges too', () => {
  const s = sql();
  expect(s).toMatch(/revoke execute on (function|routine) %s from public, anon, authenticated/);
  expect(s).toMatch(/grant execute on (function|routine) %s to service_role/);
  expect(s).toMatch(/alter default privileges in schema public revoke execute on functions from public, anon, authenticated/);
  expect(s).toMatch(/alter default privileges revoke execute on functions from public/);
  expect(s).toMatch(/alter default privileges in schema public grant execute on functions to service_role/);
});

test('only stock Postgres and the three roles (AD-16)', () => {
  const s = sql();
  expect(s).not.toMatch(/supabase_admin|dashboard_user|authenticator|\bfor role\b|create extension|auth\.uid|storage\./);
  const granted = (s.match(/\b(?:grant|revoke) [a-z ]+? on [^;]*? (?:to|from) [a-z_, ]+/g) || [])
    .flatMap((m) => m.replace(/^.* (?:to|from) /, '').split(',').map((r) => r.trim()));
  expect(granted.length).toBeGreaterThan(0);
  granted.forEach((r) => expect(['public', 'anon', 'authenticated', 'service_role']).toContain(r));
});
