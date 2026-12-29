-- Preserve stored amounts exactly. A missing per-guest price means fixed cost,
-- while an explicit zero per guest remains a valid variable rate.
-- Bound integer agorot as in the existing plan and expense budget targets.
set local lock_timeout = '1s';
alter table public.expenses
  add constraint expenses_fixed_price_valid check (
    price >= 0 and price <= 90071992547409.91 and price = trunc(price, 2)
  ),
  add constraint expenses_per_guest_price_valid check (
    meal_price is null or (
      meal_price >= 0 and meal_price <= 90071992547409.91 and meal_price = trunc(meal_price, 2)
    )
  );
