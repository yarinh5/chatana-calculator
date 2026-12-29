-- Local Supabase CLI bootstrap, before the first application migration.
-- Match Wedding's opt-in grants for objects created by postgres in public.
-- Keep grants on existing objects intact. Do not push roles to the hosted project.
alter default privileges for role postgres in schema public
  revoke select, insert, update, delete on tables from anon, authenticated, service_role;
alter default privileges for role postgres in schema public
  revoke all on sequences from anon, authenticated, service_role;
alter default privileges for role postgres in schema public
  revoke execute on functions from anon, authenticated, service_role;
