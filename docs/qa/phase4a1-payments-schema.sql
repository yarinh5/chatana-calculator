-- Phase 4A.1 / DB-01. Read-only schema inventory for Wedding Production.
-- First verify the Supabase connector project ref is exactly ehafotldengktjwzjkch.
-- Do not run against another project. Keep the unredacted result in the private handoff.
-- This file makes no schema or data changes. Run it before the companion data profile.

BEGIN TRANSACTION READ ONLY;
SET LOCAL statement_timeout = '15s';

-- Presence and relation kind: a view or foreign table is not an ordinary table.
SELECT n.nspname AS schema_name, c.relname AS object_name, c.relkind,
       c.relrowsecurity AS rls_enabled, c.relforcerowsecurity AS force_rls,
       c.relreplident AS replica_identity
FROM pg_catalog.pg_class c
JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public'
  AND c.relname IN ('expenses', 'expense_payments', 'subscriptions')
ORDER BY c.relname;

-- All columns, not just those declared in the repository migration.
SELECT table_name, ordinal_position, column_name, data_type, udt_name,
       is_nullable, column_default, is_identity, is_generated
FROM information_schema.columns
WHERE table_schema = 'public'
  AND table_name IN ('expenses', 'expense_payments', 'subscriptions')
ORDER BY table_name, ordinal_position;

-- Includes FK actions, CHECK expressions, validation state, and unexpected constraints.
SELECT c.conrelid::regclass::text AS table_name, c.conname AS constraint_name,
       c.contype AS constraint_type, c.convalidated AS validated,
       pg_catalog.pg_get_constraintdef(c.oid) AS definition
FROM pg_catalog.pg_constraint c
WHERE c.conrelid IN (
  to_regclass('public.expenses'),
  to_regclass('public.expense_payments'),
  to_regclass('public.subscriptions')
)
ORDER BY table_name, constraint_name;

SELECT schemaname, tablename, indexname, indexdef
FROM pg_catalog.pg_indexes
WHERE schemaname = 'public'
  AND tablename IN ('expenses', 'expense_payments', 'subscriptions')
ORDER BY tablename, indexname;

-- Include disabled and internal triggers; inspect trigger function definitions below.
SELECT t.tgrelid::regclass::text AS table_name, t.tgname AS trigger_name,
       t.tgenabled AS enabled_mode, t.tgisinternal AS internal,
       pg_catalog.pg_get_triggerdef(t.oid) AS definition
FROM pg_catalog.pg_trigger t
WHERE t.tgrelid IN (
  to_regclass('public.expenses'),
  to_regclass('public.expense_payments')
)
ORDER BY table_name, trigger_name;

-- All policies matter: an unexpected permissive policy can widen access.
SELECT schemaname, tablename, policyname, permissive, roles, cmd,
       qual AS using_expression, with_check
FROM pg_catalog.pg_policies
WHERE schemaname = 'public'
  AND tablename IN ('expenses', 'expense_payments', 'subscriptions')
ORDER BY tablename, policyname;

-- Explicit table and column ACLs, including PUBLIC grants (grantee 0).
SELECT c.oid::regclass::text AS table_name, g.grantor::regrole::text AS grantor,
       CASE WHEN g.grantee = 0 THEN 'PUBLIC' ELSE g.grantee::regrole::text END AS grantee,
       g.privilege_type, g.is_grantable
FROM pg_catalog.pg_class c
CROSS JOIN LATERAL pg_catalog.aclexplode(
  COALESCE(c.relacl, pg_catalog.acldefault('r', c.relowner))
) g
WHERE c.oid IN (
  to_regclass('public.expenses'),
  to_regclass('public.expense_payments'),
  to_regclass('public.subscriptions')
)
ORDER BY table_name, grantee, privilege_type;

SELECT a.attrelid::regclass::text AS table_name, a.attname AS column_name,
       CASE WHEN g.grantee = 0 THEN 'PUBLIC' ELSE g.grantee::regrole::text END AS grantee,
       g.privilege_type, g.is_grantable
FROM pg_catalog.pg_attribute a
CROSS JOIN LATERAL pg_catalog.aclexplode(a.attacl) g
WHERE a.attrelid IN (
  to_regclass('public.expenses'),
  to_regclass('public.expense_payments'),
  to_regclass('public.subscriptions')
)
  AND a.attnum > 0 AND NOT a.attisdropped
ORDER BY table_name, column_name, grantee, privilege_type;

-- Effective table privileges for API roles; NULL means the table is absent.
SELECT r.role_name, t.table_name,
       CASE WHEN to_regclass(t.table_name) IS NULL THEN NULL
            ELSE has_table_privilege(r.role_name, to_regclass(t.table_name), 'SELECT') END AS can_select,
       CASE WHEN to_regclass(t.table_name) IS NULL THEN NULL
            ELSE has_table_privilege(r.role_name, to_regclass(t.table_name), 'INSERT') END AS can_insert,
       CASE WHEN to_regclass(t.table_name) IS NULL THEN NULL
            ELSE has_table_privilege(r.role_name, to_regclass(t.table_name), 'UPDATE') END AS can_update,
       CASE WHEN to_regclass(t.table_name) IS NULL THEN NULL
            ELSE has_table_privilege(r.role_name, to_regclass(t.table_name), 'DELETE') END AS can_delete
FROM (VALUES ('anon'), ('authenticated'), ('service_role')) AS r(role_name)
CROSS JOIN (VALUES ('public.expenses'), ('public.expense_payments'),
                   ('public.subscriptions')) AS t(table_name)
ORDER BY t.table_name, r.role_name;

-- Definitions and execution context of the guards and authorization helpers.
SELECT n.nspname AS function_schema, p.proname AS function_name,
       pg_catalog.pg_get_function_identity_arguments(p.oid) AS arguments,
       p.prosecdef AS security_definer, p.proconfig AS config,
       pg_catalog.pg_get_functiondef(p.oid) AS definition
FROM pg_catalog.pg_proc p
JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
WHERE n.nspname IN ('public', 'private')
  AND p.proname IN (
    'enforce_premium_deposit_metadata', 'enforce_premium_payment',
    'owns_event', 'can_edit_event', 'is_premium_event',
    'has_event_capability', 'subscription_status'
  )
ORDER BY n.nspname, p.proname, arguments;

SELECT p.schemaname, p.tablename
FROM pg_catalog.pg_publication_tables p
WHERE p.pubname = 'supabase_realtime'
  AND p.schemaname = 'public'
  AND p.tablename IN ('expenses', 'expense_payments')
ORDER BY p.tablename;

SELECT to_regclass('supabase_migrations.schema_migrations') AS migration_history_table;
-- Compare remote migration versions with the repository via the Supabase
-- migration-list tool. This query alone does not establish migration parity.

COMMIT;
