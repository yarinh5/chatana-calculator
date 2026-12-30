-- A response can be lost after accept_event_invitation commits. Read the
-- caller's receipt without consuming the token again or restoring a former role.
create function private.my_invitation_acceptance(_token text)
returns table (event_id uuid)
language sql stable security definer
set search_path = pg_catalog
as $$
  select i.event_id
  from public.event_invitations i
  join public.event_members m on m.event_id = i.event_id and m.user_id = i.accepted_by
  join public.events e on e.id = i.event_id
  join public.profiles owner_profile on owner_profile.id = e.owner_id
  where (select auth.uid()) is not null
    and i.accepted_by = (select auth.uid())
    and private.current_user_is_active()
    and owner_profile.is_active
    and i.token_hash = private.hash_invitation_token(_token)
    and i.status = 'accepted'
    and i.expires_at > now()
    and i.revoked_at is null
    -- A later re-invitation after removal is a different membership.
    and m.created_at <= i.accepted_at
$$;

revoke all on function private.my_invitation_acceptance(text)
  from public, anon, authenticated, service_role;
grant execute on function private.my_invitation_acceptance(text) to authenticated;

create function public.get_my_invitation_acceptance(_token text)
returns table (event_id uuid)
language sql stable security invoker
set search_path = pg_catalog
as $$
  select receipt.event_id from private.my_invitation_acceptance(_token) receipt
$$;

revoke all on function public.get_my_invitation_acceptance(text)
  from public, anon, authenticated, service_role;
grant execute on function public.get_my_invitation_acceptance(text) to authenticated;
