/**
 * Parallel AWS story 3.1: the text rules of migration 0072. What it does is proved on both databases by
 * deploy/local-aws/prove.js and filesFlow.js.
 */
const fs = require('fs');
const path = require('path');

const sql = fs.readFileSync(path.join(__dirname, '..', 'supabase', 'migrations', '0072_file_repairs.sql'), 'utf8').replace(/--[^\n]*/g, ' ').replace(/\s+/g, ' ');
const FUNCTIONS = ['file_change_begin(text, text, jsonb, integer, boolean)', 'file_change_finish(text, text, uuid, text, jsonb)', 'file_repair_claim(integer, text, text)'];

it('only adds, and can run twice', () => {
  expect(sql).toMatch(/create table if not exists public\.file_repairs/);
  expect(sql).toMatch(/create index if not exists/);
  expect(sql).not.toMatch(/\bdrop\b|\balter table (?!public\.file_repairs enable row level security)/i);
  expect([...sql.matchAll(/create or replace function/g)]).toHaveLength(3);
});

it('has a primary key and row security, and is closed to everyone but koott-b', () => {
  expect(sql).toMatch(/primary key \(bucket, key\)/);
  expect(sql).toContain('alter table public.file_repairs enable row level security;');
  expect(sql).toContain('revoke all on table public.file_repairs from public, anon, authenticated;');
  FUNCTIONS.forEach((f) => expect(sql).toContain(`'${f}'`));
  expect(sql).toContain("execute format('revoke all on function public.%s from public, anon, authenticated', f);");
  expect(sql).not.toMatch(/security definer|create policy|storage\.|auth\./i);
});

it('takes one file per call, and never one that is held or may still get a late write', () => {
  expect(sql).toMatch(/with due as materialized \(.*limit 1 for update skip locked\)/);
  ['held_until', 's3_late_until', 'supabase_late_until'].forEach((c) => expect(sql).toContain(`(f.${c} is null or f.${c} <= clock_timestamp())`));
});
