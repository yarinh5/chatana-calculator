-- Local Supabase QA only. All fixtures and changes are rolled back.
\set ON_ERROR_STOP on
BEGIN;

INSERT INTO auth.users (instance_id, id, aud, role, email, encrypted_password, email_confirmed_at, created_at, updated_at)
VALUES
  ('00000000-0000-0000-0000-000000000000', '11111111-1111-4111-8111-111111111111', 'authenticated', 'authenticated', 'qa-plan-owner@example.test', '', now(), now(), now()),
  ('00000000-0000-0000-0000-000000000000', '22222222-2222-4222-8222-222222222222', 'authenticated', 'authenticated', 'qa-plan-viewer@example.test', '', now(), now(), now()),
  ('00000000-0000-0000-0000-000000000000', '33333333-3333-4333-8333-333333333333', 'authenticated', 'authenticated', 'qa-plan-manager@example.test', '', now(), now(), now()),
  ('00000000-0000-0000-0000-000000000000', '44444444-4444-4444-8444-444444444444', 'authenticated', 'authenticated', 'qa-plan-outsider@example.test', '', now(), now(), now());

INSERT INTO public.event_members (event_id, user_id, role)
SELECT e.id, '22222222-2222-4222-8222-222222222222', 'viewer'
FROM public.events e WHERE e.owner_id = '11111111-1111-4111-8111-111111111111';

INSERT INTO public.event_members (event_id, user_id, role)
SELECT e.id, '33333333-3333-4333-8333-333333333333', 'guest_manager'
FROM public.events e WHERE e.owner_id = '11111111-1111-4111-8111-111111111111';

INSERT INTO public.expenses (event_id, name, category, price)
SELECT e.id, 'QA planned expense', 'בדיקה', 200
FROM public.events e WHERE e.owner_id = '11111111-1111-4111-8111-111111111111';

SET LOCAL ROLE authenticated;
SET LOCAL request.jwt.claim.sub = '11111111-1111-4111-8111-111111111111';

INSERT INTO public.event_budget_plans (event_id, amount)
SELECT e.id, 0 FROM public.events e WHERE e.owner_id = auth.uid();

INSERT INTO public.expense_budget_targets (expense_id, amount)
SELECT x.id, 250.50 FROM public.expenses x JOIN public.events e ON e.id = x.event_id WHERE e.owner_id = auth.uid();

DO $qa$
BEGIN
  IF (SELECT count(*) FROM public.event_budget_plans WHERE amount = 0 AND version = 1) <> 1 THEN
    RAISE EXCEPTION 'explicit zero event target missing';
  END IF;
  IF (SELECT count(*) FROM public.expense_budget_targets WHERE amount = 250.50 AND version = 1) <> 1 THEN
    RAISE EXCEPTION 'expense target missing';
  END IF;
END;
$qa$;

UPDATE public.event_budget_plans SET amount = 1000 WHERE version = 1;
UPDATE public.expense_budget_targets SET amount = 260 WHERE version = 1;

DO $qa$
DECLARE changed integer; blocked boolean;
BEGIN
  IF (SELECT count(*) FROM public.event_budget_plans WHERE amount = 1000 AND version = 2) <> 1 THEN
    RAISE EXCEPTION 'event target version did not advance';
  END IF;
  UPDATE public.event_budget_plans SET amount = 2000 WHERE version = 1;
  GET DIAGNOSTICS changed = ROW_COUNT;
  IF changed <> 0 THEN RAISE EXCEPTION 'stale event update accepted'; END IF;
  IF (SELECT count(*) FROM public.expense_budget_targets WHERE amount = 260 AND version = 2) <> 1 THEN
    RAISE EXCEPTION 'expense target version did not advance';
  END IF;
  blocked := false;
  BEGIN
    UPDATE public.event_budget_plans SET amount = -1;
  EXCEPTION WHEN check_violation THEN blocked := true;
  END;
  IF NOT blocked THEN RAISE EXCEPTION 'negative event target accepted'; END IF;
  blocked := false;
  BEGIN
    UPDATE public.expense_budget_targets SET amount = 1.001;
  EXCEPTION WHEN check_violation THEN blocked := true;
  END;
  IF NOT blocked THEN RAISE EXCEPTION 'fractional agora accepted'; END IF;
END;
$qa$;

SET LOCAL request.jwt.claim.sub = '22222222-2222-4222-8222-222222222222';
DO $qa$
DECLARE changed integer;
BEGIN
  IF (SELECT count(*) FROM public.event_budget_plans) <> 1 OR (SELECT count(*) FROM public.expense_budget_targets) <> 1 THEN
    RAISE EXCEPTION 'viewer cannot read financial targets';
  END IF;
  UPDATE public.event_budget_plans SET amount = 3000;
  GET DIAGNOSTICS changed = ROW_COUNT;
  IF changed <> 0 THEN RAISE EXCEPTION 'viewer changed event target'; END IF;
  DELETE FROM public.expense_budget_targets;
  GET DIAGNOSTICS changed = ROW_COUNT;
  IF changed <> 0 THEN RAISE EXCEPTION 'viewer deleted expense target'; END IF;
END;
$qa$;

SET LOCAL request.jwt.claim.sub = '33333333-3333-4333-8333-333333333333';
DO $qa$
BEGIN
  IF EXISTS (SELECT 1 FROM public.event_budget_plans) OR EXISTS (SELECT 1 FROM public.expense_budget_targets) THEN
    RAISE EXCEPTION 'guest manager read financial targets';
  END IF;
END;
$qa$;

SET LOCAL request.jwt.claim.sub = '44444444-4444-4444-8444-444444444444';
DO $qa$
BEGIN
  IF EXISTS (SELECT 1 FROM public.event_budget_plans) OR EXISTS (SELECT 1 FROM public.expense_budget_targets) THEN
    RAISE EXCEPTION 'outsider read financial targets';
  END IF;
END;
$qa$;

RESET ROLE;
UPDATE public.subscriptions SET trial_expires_at = now() - interval '1 day', premium_expires_at = NULL, plan = 'trial'
WHERE event_id IN (SELECT id FROM public.events WHERE owner_id = '11111111-1111-4111-8111-111111111111');

SET LOCAL ROLE authenticated;
SET LOCAL request.jwt.claim.sub = '11111111-1111-4111-8111-111111111111';
DO $qa$
DECLARE changed integer;
BEGIN
  IF (SELECT count(*) FROM public.event_budget_plans) <> 1 THEN RAISE EXCEPTION 'expired owner cannot read plan'; END IF;
  UPDATE public.event_budget_plans SET amount = 3000;
  GET DIAGNOSTICS changed = ROW_COUNT;
  IF changed <> 0 THEN RAISE EXCEPTION 'expired owner changed plan'; END IF;
END;
$qa$;

RESET ROLE;
DELETE FROM public.expenses WHERE name = 'QA planned expense';
DO $qa$
BEGIN
  IF EXISTS (SELECT 1 FROM public.expense_budget_targets) THEN RAISE EXCEPTION 'expense target cascade failed'; END IF;
END;
$qa$;

SELECT 'PASS' AS result, (SELECT count(*) FROM public.event_budget_plans) AS event_targets_before_rollback;
ROLLBACK;
