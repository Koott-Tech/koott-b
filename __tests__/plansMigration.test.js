/**
 * Story 8.1, requirement 1 (R8; OQ-1; AD-14, AD-16): migration 0047 creates `plans` and seeds
 * today's six Pricing plans exactly as koott-f's PRICING_PLANS has them (copied below), with
 * the session counts Koott has not given left empty. The local database check (columns, RLS,
 * grants, the seed read back, a second run in a rolled-back transaction changing nothing, the
 * checks refusing bad rows) is in the story's Status; this pins the file.
 */
const fs = require('fs');
const path = require('path');

const DIR = path.join(__dirname, '..', 'supabase', 'migrations');
const file = fs.readdirSync(DIR).find((f) => /^\d{4}_plans\.sql$/.test(f));
const raw = () => fs.readFileSync(path.join(DIR, file), 'utf8');
const sql = () => raw().replace(/--[^\n]*/g, ' ').toLowerCase().replace(/\s+/g, ' ');

// koott-f src/data/pricingPlans.js PRICING_PLANS at f0d9d31 (story 8.1 removes it there).
const PRICING_PLANS = [
  { id: 'single-session', name: 'Single Session', price: 749, unit: 'per session', note: '50 minute session', features: ['Counselling or Psychotherapy', 'One 50-minute session', 'Choose your own therapist'], highlight: false },
  { id: 'three-session-pack', name: '3 Session Pack', price: null, unit: '', note: 'Three sessions', features: ['Three counselling sessions', 'Use them at your own pace'], highlight: false },
  { id: 'well-being', name: 'Well being', price: 4999, unit: '', note: 'Valid for 45 days', features: ['With a junior psychologist', 'Valid for 45 days', 'Koottukaari'], highlight: false },
  { id: 'well-being-plus', name: 'Well Being +', price: 7499, unit: '', note: 'Valid for 90 days', features: ['Valid for 90 days', 'Koottukaari'], highlight: false },
  { id: 'wellbeing', name: 'Wellbeing', price: 6999, unit: '', note: 'Valid for 45 days', features: ['With a junior psychologist', 'Valid for 45 days', 'Koottukaari +'], highlight: true },
  { id: 'wellbeing-plus', name: 'Wellbeing +', price: 9999, unit: '', note: 'Valid for 90 days', features: ['With a senior psychologist', 'Valid for 90 days', 'Koottukaari +'], highlight: false },
];
// What the ticket adds per plan: kind, sessions, validity (therapist types empty, all on sale).
const EXTRA = {
  'single-session': { kind: 'per_session', sessions: null, validity: null },
  'three-session-pack': { kind: 'package', sessions: 3, validity: null },
  'well-being': { kind: 'package', sessions: null, validity: 45 },
  'well-being-plus': { kind: 'package', sessions: null, validity: 90 },
  wellbeing: { kind: 'package', sessions: null, validity: 45 },
  'wellbeing-plus': { kind: 'package', sessions: null, validity: 90 },
};

const lit = (v) => (v === null ? 'null' : typeof v === 'string' ? `'${v.replace(/'/g, "''")}'` : String(v));
const seedLine = (p, i) => {
  const x = EXTRA[p.id];
  return `(${[lit(p.id), lit(p.name), lit(x.kind), lit(p.price), lit(p.unit), lit(p.note)].join(', ')}, `
    + `array[${p.features.map(lit).join(', ')}], ${p.highlight}, ${lit(x.sessions)}, ${lit(x.validity)}, '{}', 'on_sale', ${(i + 1) * 10})`;
};

test('the next free number after 0046, named NNNN_plans.sql', () => {
  expect(file).toBe('0047_plans.sql');
});

test('the table has every column of requirement 1, with its checks', () => {
  const s = sql();
  expect(s).toMatch(/create table if not exists public\.plans \(/);
  [
    /id uuid primary key default gen_random_uuid\(\)/,
    /slug text not null unique check \(slug ~ '\^\[a-z0-9\]\+\(-\[a-z0-9\]\+\)\*\$'\)/,
    /name text not null check \(length\(btrim\(name\)\) > 0\)/,
    /kind text not null check \(kind in \('per_session', 'package'\)\)/,
    /price numeric\(10, 2\) check \(price is null or price >= 0\)/,
    /unit text not null default ''/,
    /note text not null default ''/,
    /features text\[\] not null default '\{\}'/,
    /highlight boolean not null default false/,
    /session_count integer check \(session_count is null or session_count >= 1\)/,
    /validity_days integer check \(validity_days is null or validity_days >= 1\)/,
    /therapist_types text\[\] not null default '\{\}'/,
    /status text not null default 'draft' check \(status in \('draft', 'on_sale', 'retired'\)\)/,
    /sort_order integer not null default 0/,
    /created_at timestamptz not null default now\(\)/,
    /updated_at timestamptz not null default now\(\)/,
    /updated_by uuid/,
  ].forEach((re) => expect(s).toMatch(re));
});

test('RLS on, no policies, nothing for anon or authenticated; service role only', () => {
  const s = sql();
  expect(s).toMatch(/alter table public\.plans enable row level security/);
  expect(s).toMatch(/revoke all on table public\.plans from anon, authenticated/);
  expect(s).toMatch(/grant select, insert, update, delete on table public\.plans to service_role/);
  expect(s).not.toMatch(/create policy/);
  expect(s).not.toMatch(/grant [^;]* to (anon|authenticated)/);
});

test('seeds today\'s six plans exactly, on sale, in today\'s order', () => {
  const text = raw();
  const lines = PRICING_PLANS.map(seedLine);
  lines.forEach((line) => expect(text).toContain(line));
  // In this order, and no seventh row.
  const at = lines.map((line) => text.indexOf(line));
  expect([...at].sort((a, b) => a - b)).toEqual(at);
  const values = text.slice(text.indexOf('values'), text.indexOf('on conflict'));
  expect((values.match(/^\s*\('/gm) || []).length).toBe(6);
});

test('a second run changes nothing (if not exists; insert only where the slug is missing)', () => {
  const s = sql();
  expect(s).toMatch(/create index if not exists plans_status_sort_idx on public\.plans \(status, sort_order\)/);
  expect(s).toMatch(/on conflict \(slug\) do nothing;\s*$/);
  expect(s).not.toMatch(/\bupdate (public\.)?plans\b|\bdelete from\b|\bdrop\b|\btruncate\b|do update/);
});

test('only stock Postgres (AD-16): no extension, trigger, pg_net or Supabase-only role', () => {
  const s = sql();
  expect(s).not.toMatch(/create extension|create trigger|pg_net|net\.http|supabase_admin|auth\.uid|storage\./);
});

test('PRICING_PLANS\' header notes moved here (story 8.1, requirement 6)', () => {
  const text = raw();
  expect(text).toMatch(/placeholder bullets/);
  expect(text).toMatch(/₹280/);
});
