/**
 * Parallel AWS story 4.2: 0074, by its text, and the count staff run by hand. What the functions do,
 * also when two ask at once, is proved on Postgres 17 and on Supabase's image by
 * deploy/local-aws/googleFlow.js.
 */
const fs = require('fs');
const path = require('path');

const read = (...at) => fs.readFileSync(path.join(__dirname, '..', ...at), 'utf8').replace(/--[^\n]*/g, ' ').replace(/\s+/g, ' ');
const sql = read('supabase', 'migrations', '0074_everyone_keeps_their_account.sql');
const count = read('scripts', 'google-accounts-count.sql');
const body = (name) => sql.split(`create or replace function public.${name}(`)[1].split('$$;')[0];
const LOCK = "pg_advisory_xact_lock(hashtextextended('koott: account password', 0))";
const FUNCTIONS = ['google_mailbox', 'google_address_held', 'google_id_stored', 'google_new_client', 'google_connect', 'change_account_email'];

it('only adds: six functions and six indexes, and it can run twice', () => {
  expect([...sql.matchAll(/create or replace function public\.(\w+)/g)].map((m) => m[1])).toEqual(FUNCTIONS);
  expect(sql.match(/create (unique )?index if not exists/g)).toHaveLength(6);
  expect(sql.match(/create (unique )?index/g)).toHaveLength(6);
  expect(sql).not.toMatch(/\bdrop\b|truncate|delete from|create (table|policy|trigger|extension)|alter table|security definer|auth\./i);
});

it('one Google id stands on one row of a table; empty ones do not count', () => {
  ['users', 'clients', 'psychologists'].forEach((t) => expect(sql).toContain(`create unique index if not exists ${t}_google_id_key on public.${t} (google_id) where google_id <> '';`));
});

it('only the API’s own role may call them', () => {
  expect(sql.match(/foreach f in array array\[([^\]]+\]?[^\]]*)\] loop/)[1].match(/'(\w+)\(/g).map((x) => x.slice(1, -1))).toEqual(FUNCTIONS);
  expect(sql).toContain("execute format('revoke all on function public.%s from public, anon, authenticated', f); execute format('grant execute on function public.%s to service_role', f);");
});

it('a new email looks at the old one under the lock, and only a client row with that one follows', () => {
  const at = [LOCK, 'into v_old', 'public.set_account_email('].map((x) => body('change_account_email').indexOf(x));
  expect(at[0]).toBeGreaterThan(0);
  expect(at).toEqual([...at].sort((a, b) => a - b));
  expect(body('change_account_email')).toContain("public.google_mailbox(c.email) <> '' and public.google_mailbox(c.email) = v_old and");
});

it('an address is compared as a whole, never as a pattern', () => {
  expect(sql).not.toMatch(/\b(i?like|similar to)\b/i);
});

it('nothing is written before the lock that every new login, password and email change takes', () => {
  expect(read('supabase', 'migrations', '0065_known_passwords_and_sign_in_limits.sql')).toContain(LOCK);
  for (const [name, write] of [['google_new_client', 'insert into public.users'], ['google_connect', 'update public.users']]) {
    expect(body(name).indexOf(LOCK)).toBeGreaterThan(0);
    expect(body(name).indexOf(write)).toBeGreaterThan(body(name).indexOf(LOCK));
  }
  expect(body('google_connect').indexOf('from public.users where id = p_user')).toBeGreaterThan(body('google_connect').indexOf(LOCK));
});

it('the count reads only, and asks for no function and no table that production does not have', () => {
  expect(count.trim()).toMatch(/^with /);
  expect(count).not.toMatch(/\b(insert|update|delete|create|alter|drop|grant|truncate|set)\b (into|table|from|on|\w+ set)/i);
  expect(count).not.toMatch(/public\.google_|is_active/);
  expect([...new Set(count.match(/public\.\w+/g))].sort()).toEqual(['public.clients', 'public.psychologists', 'public.users']);
  expect(count).toMatch(/select what, how_many, first_google_sign_in from counts order by place;\s*$/);
});
