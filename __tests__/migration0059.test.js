/**
 * Story 1.2, requirement 2 (R2; AD-14, AD-16): migration 0059 replaces 0037 where pg_net is not
 * available and adds to it where it is. The text rules here; the behaviour on both databases is
 * proved by deploy/local-aws/prove.js.
 */
const fs = require('fs');
const path = require('path');

const DIR = path.join(__dirname, '..', 'supabase', 'migrations');
const read = (n) => fs.readFileSync(path.join(DIR, fs.readdirSync(DIR).find((f) => f.startsWith(`${n}_`))), 'utf8');
const plain = (sql) => sql.replace(/--[^\n]*/g, ' ').replace(/\s+/g, ' ');
const sql = plain(read('0059'));

it('needs no extension and touches no Supabase schema', () => {
  expect(sql).not.toMatch(/create extension/i);
  expect(sql).not.toMatch(/\b(auth|storage|vault|cron)\./);
});

it('names net only inside text, so the function works where that schema does not exist', () => {
  expect(sql.replace(/'(?:[^']|'')*'/g, "''")).not.toMatch(/\bnet\./);
  expect(sql).toContain("to_regprocedure('net.http_post(text, jsonb, jsonb, jsonb, integer)') is not null");
});

it('adds a row per change and never updates a shared one', () => {
  expect(sql).toContain('insert into public.listing_changes (table_name, op) values (tg_table_name, tg_op);');
  expect(sql).not.toMatch(/update public\.listing_changes|on conflict/i);
});

it('closes both tables to the API roles, row level security on', () => {
  ['internal_webhooks', 'listing_changes'].forEach((t) => {
    expect(sql).toContain(`alter table public.${t} enable row level security;`);
    expect(sql).toContain(`revoke all on table public.${t} from anon, authenticated;`);
  });
  expect(sql).toContain('revoke all on sequence public.listing_changes_id_seq from anon, authenticated;');
  expect(sql).not.toMatch(/create policy/i);
});

it('keeps 0037\'s quiet columns and its rule that nothing here fails the write', () => {
  const quiet = (s) => /quiet text\[\] := array\[([^\]]+)\]/.exec(s)[1].replace(/\s/g, '');
  expect(quiet(sql)).toBe(quiet(plain(read('0037'))));
  expect(sql).toMatch(/exception when others then raise warning/);
  expect(sql).toContain("set lock_timeout = '500ms'");
});
