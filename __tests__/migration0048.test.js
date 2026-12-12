/**
 * Story 3.13, requirements 1, 3 and 6 (R3; P5, P7, F1, H3; Q5 2026-12-13): migration 0048 adds
 * `psychologists.voice_intro_url` / `concern_lines`, `tag_options.conditions`, the Expertise rows
 * mapped onto conditions (12 new conditions), and `curated_reviews` (RLS on, service role only)
 * seeded with Home's two quotes cut to initials. The local database check (applied through the
 * runner, a re-run in a rolled-back transaction changing nothing, RLS, grants, every mapping
 * naming a real condition) is in the story's Status; this pins the file.
 */
const fs = require('fs');
const path = require('path');

const DIR = path.join(__dirname, '..', 'supabase', 'migrations');
const file = fs.readdirSync(DIR).find((f) => /^0048_/.test(f));
const raw = () => fs.readFileSync(path.join(DIR, file), 'utf8');
const sql = () => raw().replace(/--[^\n]*/g, ' ').toLowerCase().replace(/\s+/g, ' ');
const migration0020 = () => fs.readFileSync(path.join(DIR, '0020_therapist_tags.sql'), 'utf8');

// The story's seed table (Notes): Figma label → condition values, in Figma's order.
const SEED = [
  ['Anxiety disorders', ['anxiety', 'social-anxiety', 'panic-attacks']],
  ['Depressive disorders', ['depression']],
  ['Relationship skills', ['relationships', 'couples']],
  ['Stress management', ['stress']],
  ['Addiction', ['addiction']],
  ['Anger management', ['anger']],
  ['Grief & loss', ['grief']],
  ['Loneliness', ['loneliness']],
  ['Lack of Motivation', ['motivation']],
  ['Negative thinking', ['negative-thinking']],
  ['Overthinking', ['overthinking']],
  ['Self improvement', ['self-esteem']],
  ['Sleep disorders', ['sleep']],
  ['Bipolar disorder', ['bipolar']],
  ['OCD', ['ocd']],
  ['Schizophrenia', ['schizophrenia']],
  ['Sexual Dysfunctions', ['sexual-dysfunction']],
  ['General well being', ['wellbeing']],
  ['LGBTQIA+ Concerns', ['lgbtqia']],
  ['Adult ADHD', ['adhd']],
  ['Personality disorders', ['personality-disorders']],
  ['Trauma', ['trauma']],
  ['Eating disorders', ['eating']],
  ['Trauma related disorders', ['trauma']],
  ['Adult Autism', ['autism']],
  ['Geriatric mental health', ['geriatric']],
  ['Fertility & Pregnancy concerns', ['fertility-pregnancy', 'postpartum']],
  ['Work related concerns', ['burnout']],
  ['Parenting concerns', ['parenting']],
  ['Life transitions', ['life-transitions']],
  ['Academic concerns', ['exam-stress']],
  ['Communication skills', ['communication']],
];
const NEW_CONDITIONS = {
  motivation: 'Lack of Motivation',
  'negative-thinking': 'Negative thinking',
  overthinking: 'Overthinking',
  schizophrenia: 'Schizophrenia',
  'sexual-dysfunction': 'Sexual Dysfunctions',
  wellbeing: 'General well being',
  lgbtqia: 'LGBTQIA+ Concerns',
  'personality-disorders': 'Personality disorders',
  autism: 'Adult Autism',
  geriatric: 'Geriatric mental health',
  'fertility-pregnancy': 'Fertility & Pregnancy concerns',
  communication: 'Communication skills',
};

const rowsOf = (text, kind) => [...text.matchAll(new RegExp(`\\('${kind}',\\s*'([^']+)',\\s*'((?:[^']|'')+)',\\s*(\\d+)(?:,\\s*array\\[([^\\]]*)\\])?\\)`, 'g'))]
  .map((m) => ({ value: m[1], label: m[2].replace(/''/g, "'"), sort: Number(m[3]), conditions: m[4] ? m[4].split(',').map((s) => s.trim().replace(/^'|'$/g, '')) : null }));

test('the next free number after 0047', () => {
  expect(file).toBe('0048_therapist_voice_expertise_reviews.sql');
});

test('adds the two therapist columns and tag_options.conditions, each only if missing', () => {
  const s = sql();
  expect(s).toMatch(/alter table public\.psychologists add column if not exists voice_intro_url text;/);
  expect(s).toMatch(/alter table public\.psychologists add column if not exists concern_lines text;/);
  expect(s).toMatch(/alter table public\.tag_options add column if not exists conditions text\[\] not null default '\{\}';/);
});

test('seeds the Expertise rows exactly as the story\'s table, in Figma\'s order, each mapped to at least one condition', () => {
  const rows = rowsOf(raw(), 'expertise');
  expect(rows.map((r) => [r.label, r.conditions])).toEqual(SEED);
  const sorts = rows.map((r) => r.sort);
  expect([...sorts].sort((a, b) => a - b)).toEqual(sorts);
  expect(new Set(rows.map((r) => r.value)).size).toBe(rows.length);
  rows.forEach((r) => expect(r.value).toMatch(/^[a-z0-9]+(-[a-z0-9]+)*$/));
  expect(rows.find((r) => /child/i.test(r.label))).toBeUndefined(); // "Child Specialist" is a specialist_category
});

test('adds the 12 missing conditions with Figma\'s labels; every mapped value is a condition (0020 or new)', () => {
  const added = rowsOf(raw(), 'condition');
  expect(Object.fromEntries(added.map((r) => [r.value, r.label]))).toEqual(NEW_CONDITIONS);
  const existing = rowsOf(migration0020(), 'condition').map((r) => r.value);
  expect(existing).toHaveLength(31);
  added.forEach((r) => expect(existing).not.toContain(r.value)); // no existing condition changes
  const known = new Set([...existing, ...added.map((r) => r.value)]);
  expect(known.size).toBe(43);
  SEED.flatMap(([, c]) => c).forEach((v) => expect(known.has(v)).toBe(true));
});

test('every seed insert leaves existing rows alone (a second run changes nothing; no therapist tag rewritten)', () => {
  const s = sql();
  expect((s.match(/insert into public\.tag_options/g) || []).length).toBe(2);
  expect((s.match(/on conflict \(kind, value\) do nothing/g) || []).length).toBe(2);
  expect(s).toMatch(/on conflict \(id\) do nothing/);
  expect(s).not.toMatch(/update public\.(tag_options|psychologists)/);
  expect(s).not.toMatch(/area_of_expertise/);
});

test('curated_reviews: the columns of requirement 6, initials-only, RLS on, service role only', () => {
  const s = sql();
  [
    /create table if not exists public\.curated_reviews \(/,
    /id uuid primary key default gen_random_uuid\(\)/,
    /quote text not null/,
    /initials text not null check \(initials ~ '\^\[a-z\]\\\.\?\( \?\[a-z\]\\\.\?\)\?\$'\)/,
    /rating integer not null check \(rating between 1 and 5\)/,
    /concern text/,
    /sessions integer/,
    /reviewed_on date/,
    /sort_order integer not null default 0/,
    /is_active boolean not null default true/,
    /created_at timestamptz not null default now\(\)/,
    /updated_at timestamptz not null default now\(\)/,
    /updated_by uuid/,
    /alter table public\.curated_reviews enable row level security/,
    /revoke all on table public\.curated_reviews from anon, authenticated/,
    /grant select, insert, update, delete on table public\.curated_reviews to service_role/,
  ].forEach((re) => expect(s).toMatch(re));
  expect(s).not.toMatch(/create policy/);
  expect(s).not.toMatch(/grant [^;]* to (anon|authenticated)/);
  expect(s).not.toMatch(/client_id|session_id|photo|first_name|last_name/);
});

test('seeds Home\'s two quotes with the names cut to initials, rating 5, other fields empty', () => {
  const text = raw();
  expect(text).toContain("'Saying it in Malayalam made all the difference. I felt understood from the first session.', 'A.', 5, 10)");
  expect(text).toContain("'Booked at night and talked the same evening. Simple and private.', 'R.', 5, 20)");
  expect(text).not.toMatch(/Anjali|Rahul|Dubai|Kochi/);
});
