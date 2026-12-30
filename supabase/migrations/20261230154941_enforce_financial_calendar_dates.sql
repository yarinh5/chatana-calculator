-- The UI sorts YYYY-MM-DD values and compares them to the Israeli calendar day.
-- PostgreSQL dates outside this range cannot round-trip through that contract.
-- Nullable deadlines and optional gift dates remain nullable.
set local lock_timeout = '1s';
set local statement_timeout = '10s';

alter table public.expenses
  add constraint expenses_calendar_dates check (
    (deposit_date is null or deposit_date between date '0001-01-01' and date '9999-12-31')
    and (balance_date is null or balance_date between date '0001-01-01' and date '9999-12-31')
  );

alter table public.expense_payments
  add constraint expense_payments_calendar_date check (
    payment_date between date '0001-01-01' and date '9999-12-31'
  );

-- Replace the finite-only check atomically. The bounds also exclude both infinities.
alter table public.guest_gifts
  drop constraint guest_gifts_finite_dates,
  add constraint guest_gifts_finite_dates check (
    (received_on is null or received_on between date '0001-01-01' and date '9999-12-31')
    and (check_due_on is null or check_due_on between date '0001-01-01' and date '9999-12-31')
    and (deposited_on is null or deposited_on between date '0001-01-01' and date '9999-12-31')
  );
