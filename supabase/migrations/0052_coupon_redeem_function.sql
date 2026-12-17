-- 0052 — a coupon's limits hold under parallel orders (story 12.2, requirement 1; R12; SB-11).
--
--   redeem_coupon(p_coupon_id, p_client_id, p_original_amount, p_discount_amount, p_final_amount)
--     One statement for the limit check and the redemption: it locks the coupon row (FOR
--     UPDATE), so two orders using the same coupon at the same moment take turns; counts the
--     coupon's redemptions against max_redemptions and the client's against per_user_limit
--     (null = no limit, as validateCoupon reads them); and only then inserts the redemption and
--     bumps the denormalised redemption_count. The second of two parallel last uses waits for
--     the first to commit, then sees its row and is refused.
--     → jsonb { "ok": true, "redemption_id": uuid }
--       or    { "ok": false, "reason": "not_found" | "limit_reached" | "user_limit_reached" }
--
--   release_coupon_redemption(p_redemption_id)
--     Takes back a redemption whose order was never made (the Razorpay order or the payment row
--     failed after the coupon was claimed): deletes that row and lowers redemption_count, under
--     the same row lock. → boolean (true when a row was deleted).
--
-- create-order (controllers/paymentController.js) claims the coupon through redeem_coupon
-- before it asks Razorpay for an order, as validateCoupon's count check did before, and then
-- writes the order and payment ids onto the redemption row. A coupon still counts as used when
-- the order is created (held question: count it on payment success instead).
--
-- Execute is revoked from public, anon and authenticated and granted to service_role only, as
-- 0046 does for every function: koott-b calls them with the service-role key. security invoker
-- (the default): they run with the caller's rights, and only the service role can call them.
-- No table, column or existing row changes. Safe to re-run (create or replace). Applied to the
-- local database only (scripts/migrate.js, host 127.0.0.1); demo and production are rows in
-- _bmad-output/pending-migrations.md.

create or replace function public.redeem_coupon(
  p_coupon_id        uuid,
  p_client_id        uuid,
  p_original_amount  numeric,
  p_discount_amount  numeric,
  p_final_amount     numeric
) returns jsonb
language plpgsql
set search_path = public
as $$
declare
  v_coupon  record;
  v_used    integer;
  v_id      uuid;
begin
  select id, max_redemptions, per_user_limit
    into v_coupon
    from public.coupons
   where id = p_coupon_id
     for update;

  if not found then
    return jsonb_build_object('ok', false, 'reason', 'not_found');
  end if;

  if v_coupon.max_redemptions is not null then
    select count(*) into v_used from public.coupon_redemptions where coupon_id = p_coupon_id;
    if v_used >= v_coupon.max_redemptions then
      return jsonb_build_object('ok', false, 'reason', 'limit_reached');
    end if;
  end if;

  if p_client_id is not null and v_coupon.per_user_limit is not null then
    select count(*) into v_used
      from public.coupon_redemptions
     where coupon_id = p_coupon_id and client_id = p_client_id;
    if v_used >= v_coupon.per_user_limit then
      return jsonb_build_object('ok', false, 'reason', 'user_limit_reached');
    end if;
  end if;

  insert into public.coupon_redemptions (coupon_id, client_id, original_amount, discount_amount, final_amount)
  values (p_coupon_id, p_client_id, p_original_amount, p_discount_amount, p_final_amount)
  returning id into v_id;

  update public.coupons set redemption_count = redemption_count + 1 where id = p_coupon_id;

  return jsonb_build_object('ok', true, 'redemption_id', v_id);
end;
$$;

create or replace function public.release_coupon_redemption(p_redemption_id uuid)
returns boolean
language plpgsql
set search_path = public
as $$
declare
  v_coupon_id uuid;
begin
  select coupon_id into v_coupon_id from public.coupon_redemptions where id = p_redemption_id;
  if v_coupon_id is null then
    return false;
  end if;

  perform 1 from public.coupons where id = v_coupon_id for update;

  delete from public.coupon_redemptions where id = p_redemption_id;
  if not found then
    return false;
  end if;

  update public.coupons
     set redemption_count = greatest(redemption_count - 1, 0)
   where id = v_coupon_id;
  return true;
end;
$$;

revoke execute on function public.redeem_coupon(uuid, uuid, numeric, numeric, numeric) from public, anon, authenticated;
grant execute on function public.redeem_coupon(uuid, uuid, numeric, numeric, numeric) to service_role;

revoke execute on function public.release_coupon_redemption(uuid) from public, anon, authenticated;
grant execute on function public.release_coupon_redemption(uuid) to service_role;

comment on function public.redeem_coupon(uuid, uuid, numeric, numeric, numeric) is
  'Story 12.2: locks the coupon row, checks max_redemptions and per_user_limit, inserts the redemption. Service role only.';
comment on function public.release_coupon_redemption(uuid) is
  'Story 12.2: takes back a redemption whose order was never made. Service role only.';
