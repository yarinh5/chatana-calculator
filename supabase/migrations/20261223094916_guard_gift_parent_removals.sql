-- A guest deletion cascades to the ledger. Removing a member also changes it
-- through ON DELETE SET NULL. Guard the actual child mutation under the FK lock,
-- including deletes initiated by the SECURITY DEFINER guest RPC.
create function private.guard_gift_parent_removals()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog
as $$
begin
  if tg_op = 'UPDATE' and old.member_id is not distinct from new.member_id then
    return new;
  end if;

  -- A full event cascade has no remaining workspace to authorize against.
  -- Preserve explicit maintenance sessions, never the function owner's role.
  if exists (select 1 from public.events e where e.id = old.event_id)
     and not (
       auth.uid() is null and
       coalesce(nullif(current_setting('role', true), 'none'), session_user::text)
         in ('service_role', 'postgres', 'supabase_admin')
     ) and (
       auth.uid() is null
       or private.has_event_capability(old.event_id, 'gifts_edit') is not true
       or private.can_edit_event(old.event_id) is not true
     ) then
    raise exception 'ACCESS_DENIED' using errcode = '42501';
  end if;

  if tg_op = 'DELETE' then return old; end if;
  return new;
end;
$$;

revoke all on function private.guard_gift_parent_removals()
  from public, anon, authenticated, service_role;

create trigger guard_gift_parent_removals
before delete or update of member_id on public.guest_gifts
for each row execute function private.guard_gift_parent_removals();
