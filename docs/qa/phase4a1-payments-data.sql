-- Phase 4A.1 / DB-01. Aggregate-only Production data profile.
-- First verify the connector ref is ehafotldengktjwzjkch and run
-- phase4a1-payments-schema.sql. Run this file ONLY if public.expense_payments
-- exists with the referenced column names and compatible numeric/date types.
-- No sample notes, guest names, phone numbers, or row identifiers are returned.
-- Do not change or normalize legacy rows based on these aggregates alone.

BEGIN TRANSACTION READ ONLY;
SET LOCAL statement_timeout = '15s';

SELECT count(*) AS payment_rows,
       count(*) FILTER (WHERE id IS NULL) AS null_ids,
       count(*) - count(DISTINCT id) AS duplicate_or_null_ids,
       count(*) FILTER (WHERE expense_id IS NULL) AS null_expense_ids,
       count(*) FILTER (WHERE amount IS NULL) AS null_amounts,
       count(*) FILTER (WHERE amount::text IN ('NaN', 'Infinity', '-Infinity')) AS nonfinite_amounts,
       count(*) FILTER (WHERE amount <= 0) AS nonpositive_amounts,
       count(*) FILTER (WHERE amount * 100 <> trunc(amount * 100)) AS sub_agora_amounts,
       count(*) FILTER (WHERE payment_date IS NULL) AS null_payment_dates,
       count(*) FILTER (WHERE payment_type IS NULL OR btrim(payment_type) = '') AS blank_types,
       count(*) FILTER (WHERE payment_method IS NULL OR btrim(payment_method) = '') AS blank_methods,
       count(*) FILTER (WHERE created_at IS NULL OR updated_at IS NULL) AS null_timestamps
FROM public.expense_payments;

SELECT p.payment_type, count(*) AS rows
FROM public.expense_payments p
GROUP BY p.payment_type
ORDER BY rows DESC, p.payment_type;

SELECT p.payment_method, count(*) AS rows
FROM public.expense_payments p
GROUP BY p.payment_method
ORDER BY rows DESC, p.payment_method;

SELECT count(*) AS orphan_payment_rows
FROM public.expense_payments p
LEFT JOIN public.expenses e ON e.id = p.expense_id
WHERE p.expense_id IS NOT NULL AND e.id IS NULL;

SELECT count(*) AS expense_rows,
       count(*) FILTER (
         WHERE meal_price IS NULL AND (price IS NULL OR price < 0)
       ) AS invalid_fixed_prices,
       count(*) FILTER (
         WHERE meal_price IS NULL AND price * 100 <> trunc(price * 100)
       ) AS sub_agora_fixed_prices,
       count(*) FILTER (WHERE meal_price IS NOT NULL) AS meal_priced_expenses,
       count(*) FILTER (
         WHERE meal_price IS NOT NULL
           AND meal_price * 100 <> trunc(meal_price * 100)
       ) AS sub_agora_meal_prices,
       count(*) FILTER (WHERE deposit_percent IS NULL) AS null_deposit_percent,
       count(*) FILTER (WHERE deposit_percent NOT BETWEEN 0 AND 100) AS percent_out_of_range,
       count(*) FILTER (WHERE requires_deposit IS NULL) AS null_requires_deposit,
       count(*) FILTER (
         WHERE requires_deposit = false
           AND (deposit_date IS NOT NULL OR balance_date IS NOT NULL)
       ) AS dates_without_deposit_flag,
       count(*) FILTER (
         WHERE deposit_date IS NOT NULL AND balance_date IS NOT NULL
           AND balance_date < deposit_date
       ) AS balance_before_deposit
FROM public.expenses;

-- A candidate overpayment only for fixed-price expenses. meal_price uses
-- guest count in the app, so comparing its payments with expenses.price is invalid.
WITH payment_totals AS (
  SELECT expense_id, sum(amount) AS total_paid
  FROM public.expense_payments
  GROUP BY expense_id
)
SELECT count(*) AS expenses_with_payments,
       count(*) FILTER (WHERE e.meal_price IS NOT NULL) AS meal_priced_needing_manual_review,
       count(*) FILTER (
         WHERE e.meal_price IS NULL AND e.price IS NOT NULL
           AND p.total_paid > e.price
       ) AS fixed_price_candidate_overpayments,
       count(*) FILTER (
         WHERE e.meal_price IS NULL AND e.price IS NOT NULL
           AND p.total_paid = e.price
       ) AS fixed_price_exactly_paid
FROM payment_totals p
JOIN public.expenses e ON e.id = p.expense_id;

COMMIT;
