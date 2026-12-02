-- Keep stored payments within the values accepted by the payment form.
-- Existing Production data was inspected before applying this migration.
ALTER TABLE public.expense_payments
  ADD CONSTRAINT expense_payments_positive_whole_agorot
    CHECK (
      amount > 0
      AND amount * 100 = trunc(amount * 100)
      AND amount * 100 <= 9007199254740991
    ),
  ADD CONSTRAINT expense_payments_type_supported
    CHECK (payment_type IN ('מקדמה', 'יתרה', 'תשלום אחר')),
  ADD CONSTRAINT expense_payments_method_supported
    CHECK (payment_method IN ('מזומן', 'העברה בנקאית', 'צ''ק', 'אשראי', 'ביט', 'אחר'));

ALTER TABLE public.expenses
  ADD CONSTRAINT expenses_deposit_percent_range
    CHECK (deposit_percent BETWEEN 0 AND 100);

CREATE FUNCTION private.prevent_expense_payment_reparent()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NEW.expense_id IS DISTINCT FROM OLD.expense_id THEN
    RAISE EXCEPTION 'EXPENSE_PAYMENT_EXPENSE_IMMUTABLE';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION private.prevent_expense_payment_reparent() FROM PUBLIC, anon, authenticated;

CREATE TRIGGER trg_expense_payments_prevent_reparent
BEFORE UPDATE OF expense_id ON public.expense_payments
FOR EACH ROW EXECUTE FUNCTION private.prevent_expense_payment_reparent();
