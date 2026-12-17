/**
 * Story 8.2, requirement 5 (R8; AD-15, AD-16; INV-6): migration 0053 links a plan purchase to its
 * plan and its payment.
 *
 *   payments.plan_id                   the plan a plan order is for (references plans)
 *   client_packages.plan_id            the plan a purchase was bought from (references plans)
 *   client_packages.payment_id         the payment that bought it; unique, so a second success of
 *                                      the same payment (webhook and browser confirm, or a replay)
 *                                      cannot add a second purchase
 *   client_packages.expires_at         the purchase's end: payment time + the plan's validity_days
 *   client_packages.plan_therapist_types  the plan's therapist types when it was bought (empty = any)
 *
 * Nullable columns only, no table created, no existing row changed, RLS untouched, re-runnable.
 * The local database check (applied through the runner twice, the unique link proved in a
 * rolled-back transaction) is in the story's Status.
 */
const fs = require('fs');
const path = require('path');

const DIR = path.join(__dirname, '..', 'supabase', 'migrations');
const file = fs.readdirSync(DIR).find((f) => /^0053_/.test(f));
const sql = () => fs.readFileSync(path.join(DIR, file), 'utf8').replace(/--[^\n]*/g, ' ').toLowerCase().replace(/\s+/g, ' ');

describe('migration 0053', () => {
  it('is the one file numbered 0053, named plan_purchases', () => {
    expect(fs.readdirSync(DIR).filter((f) => /^0053_/.test(f))).toEqual(['0053_plan_purchases.sql']);
  });

  it('adds payments.plan_id and client_packages.plan_id, both referencing plans, only if missing', () => {
    expect(sql()).toContain('alter table public.payments add column if not exists plan_id uuid references public.plans(id) on delete restrict;');
    expect(sql()).toContain('alter table public.client_packages add column if not exists plan_id uuid references public.plans(id) on delete restrict;');
  });

  it('adds the purchase\'s payment link, its end and its therapist types, only if missing', () => {
    expect(sql()).toContain('alter table public.client_packages add column if not exists payment_id uuid references public.payments(id) on delete set null;');
    expect(sql()).toContain('alter table public.client_packages add column if not exists expires_at timestamptz;');
    expect(sql()).toContain('alter table public.client_packages add column if not exists plan_therapist_types text[];');
  });

  it('makes the link from a purchase to its payment unique', () => {
    expect(sql()).toContain('create unique index if not exists client_packages_payment_id_key on public.client_packages (payment_id) where payment_id is not null;');
  });

  it('adds nullable columns with no default, so no existing row changes, and creates no table', () => {
    const adds = sql().match(/add column if not exists [^;]*;/g) || [];
    expect(adds).toHaveLength(5);
    adds.forEach((a) => {
      expect(a).not.toMatch(/not null|default/);
    });
    expect(sql()).not.toMatch(/\bcreate table\b|\bupdate\b|(?<!on )\bdelete\b(?! set null| restrict)|\binsert\b|\bdrop\b|\btruncate\b|disable row level security|\bgrant\b/);
  });

  it('touches only payments and client_packages', () => {
    const altered = [...sql().matchAll(/alter table public\.(\w+)/g)].map((m) => m[1]);
    expect([...new Set(altered)].sort()).toEqual(['client_packages', 'payments']);
  });

  it('asks PostgREST to reload its schema', () => {
    expect(sql()).toContain("notify pgrst, 'reload schema';");
  });
});
