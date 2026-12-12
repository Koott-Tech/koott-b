/**
 * Story 3.14, requirement 1 (R3; A3, B2, B4): migration 0049 adds pack validity
 * (`packages.validity_days`, `client_packages.validity_days` / `valid_until`), the GST columns
 * on `payments` (`tax_amount` not null default 0, `tax_rate`, `tax_mode`) and `booking_for`
 * (jsonb) on `payments` and `sessions`. Every column nullable or defaulted, each added only if
 * missing; no table, so no RLS change. The local database check (applied through the runner, a
 * second run changing nothing) is in the story's Status; this pins the file and the two settings.
 */
const fs = require('fs');
const path = require('path');

const DIR = path.join(__dirname, '..', 'supabase', 'migrations');
const file = fs.readdirSync(DIR).find((f) => /^0049_/.test(f));
const sql = () => fs.readFileSync(path.join(DIR, file), 'utf8').replace(/--[^\n]*/g, ' ').toLowerCase().replace(/\s+/g, ' ');

describe('migration 0049', () => {
  it('is the one file numbered 0049, named in snake case', () => {
    expect(fs.readdirSync(DIR).filter((f) => /^0049_/.test(f))).toEqual(['0049_pack_validity_gst_booking_for.sql']);
  });

  it.each([
    ['packages', 'validity_days integer'],
    ['client_packages', 'validity_days integer'],
    ['client_packages', 'valid_until timestamptz'],
    ['payments', 'tax_amount numeric(10, 2) not null default 0'],
    ['payments', 'tax_rate numeric(5, 2)'],
    ['payments', 'tax_mode text'],
    ['payments', 'booking_for jsonb'],
    ['sessions', 'booking_for jsonb'],
  ])('adds %s.%s only if missing', (table, column) => {
    expect(sql()).toContain(`alter table public.${table} add column if not exists ${column}`);
  });

  it('keeps every new column nullable or defaulted, so it runs on tables with rows', () => {
    const adds = sql().match(/add column if not exists [^;]*/g);
    expect(adds).toHaveLength(8);
    adds.filter((a) => / not null/.test(a)).forEach((a) => expect(a).toMatch(/default /));
  });

  it('changes no existing row and creates no table', () => {
    expect(sql()).not.toMatch(/\bupdate\b|\bdelete\b|\binsert\b|\bdrop\b|create table|\btruncate\b/);
  });

  it('bounds validity to 1–730 days and the rate to 0–28 percent', () => {
    expect(sql()).toContain('validity_days >= 1 and validity_days <= 730');
    expect(sql()).toContain('tax_rate >= 0 and tax_rate <= 28');
    expect(sql()).toContain("tax_mode in ('off', 'included', 'added')");
  });

  it('reloads the PostgREST schema cache', () => {
    expect(sql().trim().endsWith("notify pgrst, 'reload schema';")).toBe(true);
  });
});

describe('GST settings (config/env.js)', () => {
  const env = require('../config/env');
  const saved = { mode: process.env.GST_MODE, rate: process.env.GST_RATE_PERCENT };
  afterEach(() => {
    ['GST_MODE', 'GST_RATE_PERCENT'].forEach((k, i) => {
      const v = i === 0 ? saved.mode : saved.rate;
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    });
  });

  it('defaults to GST off at 18 percent', () => {
    delete process.env.GST_MODE;
    delete process.env.GST_RATE_PERCENT;
    expect(env.GST_MODE).toBe('off');
    expect(env.GST_RATE_PERCENT).toBe(18);
  });

  it('reads off, included and added; anything else stops the boot', () => {
    ['off', 'included', 'added'].forEach((m) => { process.env.GST_MODE = m; expect(env.GST_MODE).toBe(m); });
    process.env.GST_MODE = 'on';
    expect(env.check().map((p) => p.name)).toContain('GST_MODE');
    expect(env.GST_MODE).toBe('off');
  });

  it('takes a rate from 0 to 28; anything else stops the boot', () => {
    process.env.GST_RATE_PERCENT = '12.5';
    expect(env.GST_RATE_PERCENT).toBe(12.5);
    ['29', '-1', 'eighteen'].forEach((v) => {
      process.env.GST_RATE_PERCENT = v;
      expect(env.check().map((p) => p.name)).toContain('GST_RATE_PERCENT');
    });
  });

  it('lists both in the env template', () => {
    expect(env.template()).toMatch(/\nGST_MODE=off\n/);
    expect(env.template()).toMatch(/\nGST_RATE_PERCENT=18\n/);
  });
});
