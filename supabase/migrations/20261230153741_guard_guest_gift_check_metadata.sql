-- Complement guest_gifts_deposit_check. With an unspecified method, an
-- equality comparison can be NULL even for a pending or deposited check.
-- Validate both constraints atomically without rewriting existing gifts.
set local lock_timeout = '1s';
set local statement_timeout = '10s';

alter table public.guest_gifts
  add constraint guest_gifts_check_method_required
    check (deposit_status = 'not_applicable' or payment_method is not distinct from 'צ''ק'),
  add constraint guest_gifts_finite_dates
    check (
      (received_on is null or isfinite(received_on))
      and (check_due_on is null or isfinite(check_due_on))
      and (deposited_on is null or isfinite(deposited_on))
    );
