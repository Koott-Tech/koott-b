/**
 * Story 12.2, requirement 1 (R12; SB-11; AD-14, AD-16): migration 0052 adds redeem_coupon and
 * release_coupon_redemption, the one-statement limit check and redemption behind create-order.
 * Both are executable by the service role only (revoked from public, anon and authenticated);
 * redeem_coupon locks the coupon row before it counts; re-runnable (create or replace); no
 * table, column or row changes. The local database check (applied through the runner twice,
 * two sessions racing for the last use) is in the story's Status.
 */
const fs = require('fs');
const path = require('path');

const DIR = path.join(__dirname, '..', 'supabase', 'migrations');
const file = fs.readdirSync(DIR).find((f) => /^0052_/.test(f));
const sql = () => fs.readFileSync(path.join(DIR, file), 'utf8').replace(/--[^\n]*/g, ' ').toLowerCase().replace(/\s+/g, ' ');

describe('migration 0052', () => {
  it('is the one file numbered 0052', () => {
    expect(fs.readdirSync(DIR).filter((f) => /^0052_/.test(f))).toEqual(['0052_coupon_redeem_function.sql']);
  });

  it('defines both functions with create or replace', () => {
    expect(sql()).toContain('create or replace function public.redeem_coupon( p_coupon_id uuid, p_client_id uuid, p_original_amount numeric, p_discount_amount numeric, p_final_amount numeric ) returns jsonb');
    expect(sql()).toContain('create or replace function public.release_coupon_redemption(p_redemption_id uuid) returns boolean');
  });

  it('locks the coupon row, then checks both limits, then inserts', () => {
    const body = sql();
    const lock = body.indexOf('from public.coupons where id = p_coupon_id for update');
    const total = body.indexOf('v_coupon.max_redemptions is not null');
    const perUser = body.indexOf('v_coupon.per_user_limit is not null');
    const insert = body.indexOf('insert into public.coupon_redemptions');
    expect(lock).toBeGreaterThan(-1);
    expect(lock).toBeLessThan(total);
    expect(total).toBeLessThan(perUser);
    expect(perUser).toBeLessThan(insert);
    expect(body).toContain("'reason', 'limit_reached'");
    expect(body).toContain("'reason', 'user_limit_reached'");
  });

  it('is executable by the service role only', () => {
    ['public.redeem_coupon(uuid, uuid, numeric, numeric, numeric)', 'public.release_coupon_redemption(uuid)'].forEach((sig) => {
      expect(sql()).toContain(`revoke execute on function ${sig} from public, anon, authenticated;`);
      expect(sql()).toContain(`grant execute on function ${sig} to service_role;`);
    });
    expect(sql()).not.toMatch(/security definer/);
  });

  it('changes no table, column or existing row', () => {
    const outside = sql().replace(/\$\$[\s\S]*?\$\$/g, ' ');
    expect(outside).not.toMatch(/\bcreate table\b|\balter table\b|\bupdate\b|\bdelete\b|\binsert\b|\bdrop\b|\btruncate\b/);
  });
});
