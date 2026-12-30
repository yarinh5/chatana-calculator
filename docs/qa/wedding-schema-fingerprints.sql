-- Compare the same sections on Wedding and a fresh local stack with the same PostgreSQL version.
-- Only metadata, permission definitions, capability settings and bucket configuration are read.
-- This is not a comparison of user data, Auth settings or application behavior.
begin read only;
set local search_path = "$user", public, extensions;
with
schemas as (
  select oid, nspname, nspowner
  from pg_namespace where nspname in ('public', 'private')
),
relations as (
  select c.oid, c.relkind, c.relowner, c.relrowsecurity, c.relforcerowsecurity,
         c.relreplident, n.nspname || '.' || c.relname as obj
  from pg_class c join schemas n on n.oid = c.relnamespace
  where c.relkind in ('r','p','v','m','f','S')
),
routines as (
  select p.oid, p.proowner, n.nspname || '.' || p.proname || '(' ||
         pg_get_function_identity_arguments(p.oid) || ')' as obj
  from pg_proc p join schemas n on n.oid = p.pronamespace
  where p.prokind in ('f','p','w')
),
app_roles as (
  select oid, rolname from pg_roles where rolname in ('anon','authenticated','service_role')
),
facts(section, identity, definition) as (
  select 'relations', r.obj,
    jsonb_build_array(r.relkind, pg_get_userbyid(r.relowner), r.relrowsecurity,
      r.relforcerowsecurity, r.relreplident,
      case when r.relkind in ('v','m') then pg_get_viewdef(r.oid) end)
  from relations r
  union all
  select 'columns', r.obj || '.' || a.attname,
    jsonb_build_array(a.attnum, format_type(a.atttypid, a.atttypmod), a.attnotnull,
      a.attidentity, a.attgenerated, pg_get_expr(d.adbin, d.adrelid))
  from relations r join pg_attribute a on a.attrelid = r.oid
  left join pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum
  where a.attnum > 0 and not a.attisdropped
  union all
  select 'constraints', r.obj || '.' || c.conname,
    jsonb_build_array(c.convalidated, pg_get_constraintdef(c.oid))
  from relations r join pg_constraint c on c.conrelid = r.oid
  union all
  select 'indexes', r.obj || '.' || c.relname,
    jsonb_build_array(i.indisvalid, i.indisready, pg_get_indexdef(i.indexrelid))
  from relations r join pg_index i on i.indrelid = r.oid
  join pg_class c on c.oid = i.indexrelid
  union all
  select 'enums', n.nspname || '.' || t.typname, jsonb_agg(e.enumlabel order by e.enumsortorder)
  from schemas n join pg_type t on t.typnamespace = n.oid join pg_enum e on e.enumtypid = t.oid
  group by n.nspname, t.typname
  union all
  select 'triggers', n.nspname || '.' || c.relname || '.' || t.tgname,
    jsonb_build_array(t.tgenabled, pg_get_triggerdef(t.oid))
  from pg_trigger t join pg_class c on c.oid = t.tgrelid
  join pg_namespace n on n.oid = c.relnamespace
  where not t.tgisinternal and (n.nspname in ('public','private') or t.tgrelid = 'auth.users'::regclass)
  union all
  select 'routines', p.obj,
    jsonb_build_array(pg_get_userbyid(p.proowner),
      replace(pg_get_functiondef(p.oid), chr(13) || chr(10), chr(10)))
  from routines p
  union all
  select 'policies', schemaname || '.' || tablename || '.' || policyname,
    jsonb_build_array(permissive, roles, cmd, qual, with_check)
  from pg_policies
  where schemaname in ('public','private') or (schemaname = 'storage' and tablename = 'objects')
  union all
  select 'schema_access', n.nspname || ':' || a.rolname,
    jsonb_build_array(has_schema_privilege(a.oid,n.oid,'USAGE'),
      has_schema_privilege(a.oid,n.oid,'CREATE'))
  from schemas n cross join app_roles a
  union all
  select 'table_access', r.obj || ':' || a.rolname,
    jsonb_agg(priv order by priv collate "C")
  from relations r cross join app_roles a
  cross join unnest(array['SELECT','INSERT','UPDATE','DELETE','REFERENCES','TRIGGER','TRUNCATE','MAINTAIN']) priv
  where r.relkind <> 'S' and has_table_privilege(a.oid,r.oid,priv)
  group by r.obj, a.rolname
  union all
  select 'column_access', r.obj || '.' || col.attname || ':' || a.rolname,
    jsonb_agg(priv order by priv collate "C")
  from relations r join pg_attribute col on col.attrelid = r.oid
  cross join app_roles a cross join unnest(array['SELECT','INSERT','UPDATE','REFERENCES']) priv
  where col.attnum > 0 and not col.attisdropped and r.relkind <> 'S'
    and not has_table_privilege(a.oid,r.oid,priv)
    and has_column_privilege(a.oid,r.oid,col.attnum,priv)
  group by r.obj, col.attname, a.rolname
  union all
  select 'routine_access', p.obj || ':' || a.rolname,
    to_jsonb(has_function_privilege(a.oid,p.oid,'EXECUTE'))
  from routines p cross join app_roles a
  union all
  select 'sequence_access', r.obj || ':' || a.rolname,
    jsonb_build_array(has_sequence_privilege(a.oid,r.oid,'SELECT'),
      has_sequence_privilege(a.oid,r.oid,'USAGE'), has_sequence_privilege(a.oid,r.oid,'UPDATE'))
  from relations r cross join app_roles a where r.relkind = 'S'
  union all
  select 'creation_defaults', coalesce(n.nspname::text, '*') || ':' || d.defaclobjtype::text ||
      ':' || case when a.grantee = 0 then 'PUBLIC' else pg_get_userbyid(a.grantee) end,
    jsonb_agg(jsonb_build_array(a.privilege_type, a.is_grantable) order by a.privilege_type collate "C")
  from pg_default_acl d left join schemas n on d.defaclnamespace = n.oid
  cross join lateral aclexplode(d.defaclacl) a
  where d.defaclrole = 'postgres'::regrole and (d.defaclnamespace = 0 or n.oid is not null)
    and (a.grantee = 0 or a.grantee in (select oid from app_roles))
  group by n.nspname,d.defaclobjtype,a.grantee
  union all
  select 'capabilities', role::text || ':' || capability::text, 'true'::jsonb
  from private.workspace_role_capabilities
  union all
  select 'storage', id, jsonb_build_array(name, public, file_size_limit, allowed_mime_types)
  from storage.buckets where id = 'wedding-documents'
  union all
  -- Table membership alone cannot tell us whether edits and deletes are published.
  select 'realtime', '@publication:' || pubname,
    jsonb_build_array(puballtables, pubinsert, pubupdate, pubdelete, pubtruncate, pubviaroot)
  from pg_publication where pubname = 'supabase_realtime'
  union all
  select 'realtime', schemaname || '.' || tablename, jsonb_build_array(attnames, rowfilter)
  from pg_publication_tables where pubname = 'supabase_realtime' and schemaname in ('public', 'private')
)

select section, count(*) as entries,
  encode(sha256(convert_to(jsonb_agg(jsonb_build_array(identity, definition)
    order by identity collate "C")::text, 'UTF8')), 'hex') as fingerprint
from facts group by section order by section collate "C";
rollback;
