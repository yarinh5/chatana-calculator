-- PostgreSQL 17 MAINTAIN permits VACUUM, ANALYZE, CLUSTER, REINDEX and LOCK TABLE.
-- It is not needed by application roles and remained in legacy table defaults.
revoke maintain on all tables in schema public from public, anon, authenticated;

alter default privileges for role postgres in schema public
  revoke maintain on tables from public, anon, authenticated;

do $$
begin
  if exists (
    select 1
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public'
      and c.relkind in ('r', 'p')
      and (
        has_table_privilege('anon', c.oid, 'MAINTAIN')
        or has_table_privilege('authenticated', c.oid, 'MAINTAIN')
      )
  ) then
    raise exception 'application roles still have MAINTAIN on public tables';
  end if;
end;
$$;
