-- Legacy public tables inherited whole-table privileges from Supabase defaults.
-- TRUNCATE and REFERENCES bypass RLS; TRIGGER can alter write behavior.
-- Keep SELECT/INSERT/UPDATE/DELETE grants and all service_role grants intact.
revoke truncate, references, trigger on all tables in schema public
  from public, anon, authenticated;

-- Future tables created by the migration owner must not inherit these grants.
alter default privileges for role postgres in schema public
  revoke truncate, references, trigger on tables from public, anon, authenticated;

do $$
begin
  if exists (
    select 1
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public'
      and c.relkind in ('r', 'p')
      and (
        has_table_privilege('anon', c.oid, 'TRUNCATE')
        or has_table_privilege('authenticated', c.oid, 'TRUNCATE')
        or has_table_privilege('anon', c.oid, 'REFERENCES')
        or has_table_privilege('authenticated', c.oid, 'REFERENCES')
        or has_table_privilege('anon', c.oid, 'TRIGGER')
        or has_table_privilege('authenticated', c.oid, 'TRIGGER')
      )
  ) then
    raise exception 'public table privileges still bypass RLS';
  end if;
end;
$$;
