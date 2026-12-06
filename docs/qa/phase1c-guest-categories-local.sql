-- Local Supabase QA only. No fixtures survive the final ROLLBACK.
\set ON_ERROR_STOP on
BEGIN;

INSERT INTO auth.users (instance_id, id, aud, role, email, encrypted_password, email_confirmed_at, created_at, updated_at)
VALUES
  ('00000000-0000-0000-0000-000000000000', '51111111-1111-4111-8111-111111111111', 'authenticated', 'authenticated', 'qa-category-owner@example.test', '', now(), now(), now()),
  ('00000000-0000-0000-0000-000000000000', '52222222-2222-4222-8222-222222222222', 'authenticated', 'authenticated', 'qa-category-viewer@example.test', '', now(), now(), now()),
  ('00000000-0000-0000-0000-000000000000', '53333333-3333-4333-8333-333333333333', 'authenticated', 'authenticated', 'qa-category-manager@example.test', '', now(), now(), now()),
  ('00000000-0000-0000-0000-000000000000', '54444444-4444-4444-8444-444444444444', 'authenticated', 'authenticated', 'qa-category-outsider@example.test', '', now(), now(), now());

INSERT INTO public.event_members (event_id, user_id, role)
SELECT e.id, '52222222-2222-4222-8222-222222222222', 'viewer'
FROM public.events e WHERE e.owner_id = '51111111-1111-4111-8111-111111111111';
INSERT INTO public.event_members (event_id, user_id, role)
SELECT e.id, '53333333-3333-4333-8333-333333333333', 'guest_manager'
FROM public.events e WHERE e.owner_id = '51111111-1111-4111-8111-111111111111';

SET LOCAL ROLE authenticated;
SET LOCAL request.jwt.claim.sub = '51111111-1111-4111-8111-111111111111';
INSERT INTO public.guest_categories (event_id, name, color, sort_order)
SELECT e.id, 'משפחה', '#e11d48', 0 FROM public.events e WHERE e.owner_id = auth.uid();
INSERT INTO public.guests (event_id, full_name, group_size, group_category)
SELECT e.id, 'QA Category Guest', 1, 'משפחה' FROM public.events e WHERE e.owner_id = auth.uid();

DO $qa$
DECLARE category_id uuid; changed integer; blocked boolean;
BEGIN
  SELECT id INTO category_id FROM public.guest_categories WHERE name = 'משפחה';
  UPDATE public.guest_categories SET color = '#2563eb', sort_order = 2 WHERE id = category_id;
  IF (SELECT count(*) FROM public.guest_categories WHERE id = category_id AND color = '#2563eb' AND sort_order = 2) <> 1 THEN
    RAISE EXCEPTION 'owner metadata update failed';
  END IF;
  blocked := false;
  BEGIN
    UPDATE public.guest_categories SET name = 'אסור' WHERE id = category_id;
  EXCEPTION WHEN insufficient_privilege THEN blocked := true;
  END;
  IF NOT blocked THEN RAISE EXCEPTION 'direct rename was allowed'; END IF;
  PERFORM public.rename_guest_category(category_id, 'חברים');
  IF (SELECT count(*) FROM public.guests WHERE group_category = 'חברים') <> 1 THEN
    RAISE EXCEPTION 'rename did not update guest label';
  END IF;
  blocked := false;
  BEGIN
    INSERT INTO public.guest_categories (event_id, name)
    SELECT event_id, 'חברים' FROM public.guest_categories WHERE id = category_id;
  EXCEPTION WHEN unique_violation THEN blocked := true;
  END;
  IF NOT blocked THEN RAISE EXCEPTION 'duplicate name was allowed'; END IF;
END;
$qa$;

SET LOCAL request.jwt.claim.sub = '52222222-2222-4222-8222-222222222222';
DO $qa$
DECLARE changed integer;
BEGIN
  IF (SELECT count(*) FROM public.guest_categories) <> 1 THEN RAISE EXCEPTION 'viewer cannot read category'; END IF;
  UPDATE public.guest_categories SET color = '#059669';
  GET DIAGNOSTICS changed = ROW_COUNT;
  IF changed <> 0 THEN RAISE EXCEPTION 'viewer updated category'; END IF;
END;
$qa$;

SET LOCAL request.jwt.claim.sub = '53333333-3333-4333-8333-333333333333';
DO $qa$
DECLARE changed integer; blocked boolean;
BEGIN
  IF (SELECT count(*) FROM public.guest_categories) <> 1 THEN RAISE EXCEPTION 'guest manager cannot read category'; END IF;
  UPDATE public.guest_categories SET color = '#059669';
  GET DIAGNOSTICS changed = ROW_COUNT;
  IF changed <> 0 THEN RAISE EXCEPTION 'guest manager updated category'; END IF;
  blocked := false;
  BEGIN
    PERFORM public.delete_guest_category((SELECT id FROM public.guest_categories LIMIT 1));
  EXCEPTION WHEN raise_exception THEN blocked := true;
  END;
  IF NOT blocked THEN RAISE EXCEPTION 'guest manager deleted category'; END IF;
END;
$qa$;

SET LOCAL request.jwt.claim.sub = '54444444-4444-4444-8444-444444444444';
DO $qa$
BEGIN
  IF EXISTS (SELECT 1 FROM public.guest_categories) THEN RAISE EXCEPTION 'outsider read category'; END IF;
END;
$qa$;

SET LOCAL request.jwt.claim.sub = '51111111-1111-4111-8111-111111111111';
DO $qa$
DECLARE category_id uuid; unassigned integer;
BEGIN
  SELECT id INTO category_id FROM public.guest_categories WHERE name = 'חברים';
  unassigned := public.delete_guest_category(category_id);
  IF unassigned <> 1 OR EXISTS (SELECT 1 FROM public.guests WHERE group_category IS NOT NULL) THEN
    RAISE EXCEPTION 'delete did not safely unassign guest';
  END IF;
END;
$qa$;

INSERT INTO public.guest_categories (event_id, name, sort_order)
SELECT e.id, names.name, names.sort_order
FROM public.events e CROSS JOIN (VALUES ('סדר א', 0), ('סדר ב', 1)) names(name, sort_order)
WHERE e.owner_id = auth.uid();
DO $qa$
DECLARE first_id uuid; second_id uuid; blocked boolean;
BEGIN
  SELECT id INTO first_id FROM public.guest_categories WHERE name = 'סדר א';
  SELECT id INTO second_id FROM public.guest_categories WHERE name = 'סדר ב';
  IF public.reorder_guest_categories(
    (SELECT event_id FROM public.guest_categories WHERE id = first_id),
    ARRAY[second_id, first_id]
  ) <> 2 THEN RAISE EXCEPTION 'reorder count mismatch'; END IF;
  IF (SELECT sort_order FROM public.guest_categories WHERE id = first_id) <> 1
     OR (SELECT sort_order FROM public.guest_categories WHERE id = second_id) <> 0 THEN
    RAISE EXCEPTION 'atomic reorder did not persist';
  END IF;
  blocked := false;
  BEGIN
    PERFORM public.reorder_guest_categories(
      (SELECT event_id FROM public.guest_categories WHERE id = first_id),
      ARRAY[first_id, first_id]
    );
  EXCEPTION WHEN raise_exception THEN blocked := true;
  END;
  IF NOT blocked THEN RAISE EXCEPTION 'duplicate order IDs accepted'; END IF;
END;
$qa$;

RESET ROLE;
UPDATE public.subscriptions SET trial_expires_at = now() - interval '1 day', premium_expires_at = NULL, plan = 'trial'
WHERE event_id IN (SELECT id FROM public.events WHERE owner_id = '51111111-1111-4111-8111-111111111111');
SET LOCAL ROLE authenticated;
SET LOCAL request.jwt.claim.sub = '51111111-1111-4111-8111-111111111111';
DO $qa$
DECLARE blocked boolean;
BEGIN
  blocked := false;
  BEGIN
    INSERT INTO public.guest_categories (event_id, name)
    SELECT e.id, 'אחרי פקיעה' FROM public.events e WHERE e.owner_id = auth.uid();
  EXCEPTION WHEN insufficient_privilege THEN blocked := true;
  END;
  IF NOT blocked AND EXISTS (SELECT 1 FROM public.guest_categories WHERE name = 'אחרי פקיעה') THEN
    RAISE EXCEPTION 'expired owner created category';
  END IF;
END;
$qa$;

SELECT 'PASS' AS result;
ROLLBACK;
