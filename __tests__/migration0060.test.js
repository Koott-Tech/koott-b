/**
 * Story 5.1, criterion 5 (AD-14, AD-16): 0060 gives assessment_submissions one shape. The text rules
 * here; both roads, a second run and logical replication were run on Postgres 17 and Supabase's image.
 */
const fs = require('fs');
const path = require('path');

const sql = fs.readFileSync(path.join(__dirname, '..', 'supabase', 'migrations', '0060_assessment_submissions_one_shape.sql'), 'utf8')
  .replace(/--[^\n]*/g, ' ').replace(/\s+/g, ' ');

it('adds every column of both shapes, each allowed to be missing from a copied row', () => {
  const added = [...sql.matchAll(/add column if not exists (\w+) ([^,;]+)[,;]/g)].map(([, n, t]) => [n, t.trim()]);
  expect(added.map(([n]) => n)).toEqual([
    'assessment', 'partner', 'couple_code', 'address', 'test_slug', 'test_name', 'condition_slug', 'emailed_at',
    'request_key', 'email_due_at', 'email_attempts', 'email_error', 'email_sent_to',
  ]);
  added.filter(([, t]) => /not null/.test(t)).forEach(([, t]) => expect(t).toMatch(/default/));
  // Production has `assessment` as not null, so this refuses none of its rows.
  expect(sql.match(/set not null/g)).toHaveLength(1);
  expect(sql).toContain('alter column assessment set not null');
});

it('removes no row or column, and has nothing that could refuse a copied row', () => {
  expect(sql).not.toMatch(/drop column|drop table|truncate|delete from|\bcheck\b|create trigger|foreign key|references/i);
  expect(sql).toMatch(/update public\.assessment_submissions set assessment = .* where assessment is null;/);
});

it('keeps one row per request key, and lets a copied row have no test_slug', () => {
  expect(sql).toContain('create unique index if not exists assessment_submissions_request_key_key on public.assessment_submissions (request_key);');
  expect(sql).toMatch(/alter column test_slug drop not null/);
});

it('is closed to the API roles, with no policy', () => {
  expect(sql).toContain('alter table public.assessment_submissions enable row level security;');
  expect(sql).toContain('revoke all on table public.assessment_submissions from public, anon, authenticated;');
  expect(sql).not.toMatch(/create policy|create extension/i);
});
