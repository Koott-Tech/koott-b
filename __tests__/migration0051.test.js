/**
 * Story 12.1, requirement 4 (R12; production 9df1da3): migration 0051 creates
 * manual_booking_requests, the claim table behind the manual booking's request_key. RLS on,
 * no policies, revoked from anon and authenticated; request_key unique (the primary key) and
 * checked as services/manualBookingRequests checks it; re-runnable; no existing row changed.
 * The local database check (applied through the runner, a second run changing nothing) is in
 * the story's Status.
 */
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
const fs = require('fs');
const path = require('path');
const { KEY_PATTERN } = require('../services/manualBookingRequests');

const DIR = path.join(__dirname, '..', 'supabase', 'migrations');
const file = fs.readdirSync(DIR).find((f) => /^0051_/.test(f));
const sql = () => fs.readFileSync(path.join(DIR, file), 'utf8').replace(/--[^\n]*/g, ' ').toLowerCase().replace(/\s+/g, ' ');

describe('migration 0051', () => {
  it('is the one file numbered 0051', () => {
    expect(fs.readdirSync(DIR).filter((f) => /^0051_/.test(f))).toEqual(['0051_manual_booking_request_key.sql']);
  });

  it('creates manual_booking_requests only if missing, keyed by a unique request_key', () => {
    expect(sql()).toContain('create table if not exists public.manual_booking_requests (');
    expect(sql()).toContain('request_key text primary key');
    expect(sql()).toContain('session_id uuid references public.sessions(id) on delete set null');
  });

  it('turns RLS on and revokes the table from anon and authenticated', () => {
    expect(sql()).toContain('alter table public.manual_booking_requests enable row level security;');
    expect(sql()).toContain('revoke all on table public.manual_booking_requests from anon, authenticated;');
    expect(sql()).not.toContain('create policy');
  });

  it('checks the key as the code does (8–128 of letters, digits, . _ : -)', () => {
    expect(sql()).toContain("check (request_key ~ '^[a-za-z0-9._:-]{8,128}$')");
    expect(KEY_PATTERN.source).toBe('^[A-Za-z0-9._:-]{8,128}$');
  });

  it('changes no existing table or row', () => {
    expect(sql()).not.toMatch(/\bupdate\b|(?<!on )\bdelete\b|\binsert\b|\bdrop\b|\btruncate\b|alter table public\.(?!manual_booking_requests)/);
  });
});
