-- A missing target row means "not planned"; amount = 0 is an explicit plan.
-- Keep event financial data out of public.events, which is visible to event_view roles.
CREATE TABLE public.event_budget_plans (
  event_id uuid PRIMARY KEY REFERENCES public.events(id) ON DELETE CASCADE,
  amount numeric NOT NULL,
  version bigint NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT event_budget_plans_amount_valid CHECK (
    amount >= 0
    AND amount * 100 = trunc(amount * 100)
    AND amount * 100 <= 9007199254740991
  )
);

CREATE TABLE public.expense_budget_targets (
  expense_id uuid PRIMARY KEY REFERENCES public.expenses(id) ON DELETE CASCADE,
  amount numeric NOT NULL,
  version bigint NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT expense_budget_targets_amount_valid CHECK (
    amount >= 0
    AND amount * 100 = trunc(amount * 100)
    AND amount * 100 <= 9007199254740991
  )
);

CREATE FUNCTION private.touch_financial_plan_target()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  NEW.version := OLD.version + 1;
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION private.touch_financial_plan_target() FROM PUBLIC, anon, authenticated;

CREATE TRIGGER trg_event_budget_plans_version
BEFORE UPDATE ON public.event_budget_plans
FOR EACH ROW EXECUTE FUNCTION private.touch_financial_plan_target();

CREATE TRIGGER trg_expense_budget_targets_version
BEFORE UPDATE ON public.expense_budget_targets
FOR EACH ROW EXECUTE FUNCTION private.touch_financial_plan_target();

ALTER TABLE public.event_budget_plans ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.expense_budget_targets ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.event_budget_plans, public.expense_budget_targets FROM PUBLIC, anon, authenticated;
GRANT SELECT, DELETE ON public.event_budget_plans, public.expense_budget_targets TO authenticated;
GRANT INSERT (event_id, amount), UPDATE (amount) ON public.event_budget_plans TO authenticated;
GRANT INSERT (expense_id, amount), UPDATE (amount) ON public.expense_budget_targets TO authenticated;
GRANT ALL ON public.event_budget_plans, public.expense_budget_targets TO service_role;

CREATE POLICY event_budget_plans_select ON public.event_budget_plans
FOR SELECT TO authenticated
USING (private.has_event_capability(event_id, 'budget_view'));

CREATE POLICY event_budget_plans_insert ON public.event_budget_plans
FOR INSERT TO authenticated
WITH CHECK (
  private.has_event_capability(event_id, 'budget_edit')
  AND private.can_edit_event(event_id)
);

CREATE POLICY event_budget_plans_update ON public.event_budget_plans
FOR UPDATE TO authenticated
USING (
  private.has_event_capability(event_id, 'budget_edit')
  AND private.can_edit_event(event_id)
)
WITH CHECK (
  private.has_event_capability(event_id, 'budget_edit')
  AND private.can_edit_event(event_id)
);

CREATE POLICY event_budget_plans_delete ON public.event_budget_plans
FOR DELETE TO authenticated
USING (
  private.has_event_capability(event_id, 'budget_edit')
  AND private.can_edit_event(event_id)
);

CREATE POLICY expense_budget_targets_select ON public.expense_budget_targets
FOR SELECT TO authenticated
USING (
  EXISTS (
    SELECT 1 FROM public.expenses x
    WHERE x.id = expense_id
      AND private.has_event_capability(x.event_id, 'budget_view')
      AND private.has_event_capability(x.event_id, 'expenses_view')
  )
);

CREATE POLICY expense_budget_targets_insert ON public.expense_budget_targets
FOR INSERT TO authenticated
WITH CHECK (
  EXISTS (
    SELECT 1 FROM public.expenses x
    WHERE x.id = expense_id
      AND private.has_event_capability(x.event_id, 'budget_edit')
      AND private.has_event_capability(x.event_id, 'expenses_view')
      AND private.can_edit_event(x.event_id)
  )
);

CREATE POLICY expense_budget_targets_update ON public.expense_budget_targets
FOR UPDATE TO authenticated
USING (
  EXISTS (
    SELECT 1 FROM public.expenses x
    WHERE x.id = expense_id
      AND private.has_event_capability(x.event_id, 'budget_edit')
      AND private.has_event_capability(x.event_id, 'expenses_view')
      AND private.can_edit_event(x.event_id)
  )
)
WITH CHECK (
  EXISTS (
    SELECT 1 FROM public.expenses x
    WHERE x.id = expense_id
      AND private.has_event_capability(x.event_id, 'budget_edit')
      AND private.has_event_capability(x.event_id, 'expenses_view')
      AND private.can_edit_event(x.event_id)
  )
);

CREATE POLICY expense_budget_targets_delete ON public.expense_budget_targets
FOR DELETE TO authenticated
USING (
  EXISTS (
    SELECT 1 FROM public.expenses x
    WHERE x.id = expense_id
      AND private.has_event_capability(x.event_id, 'budget_edit')
      AND private.has_event_capability(x.event_id, 'expenses_view')
      AND private.can_edit_event(x.event_id)
  )
);
