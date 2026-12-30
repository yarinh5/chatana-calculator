-- A submitted public reply proves a group already had its invitation.
-- Link creation, opening the form and a host recording an answer do not.
-- Keep the per-link timestamps and manual delivery records independent.
create function private.workspace_rsvp_link_reply_ids(_event_id uuid)
returns uuid[] language plpgsql stable security definer set search_path = pg_catalog
as $$
begin
  if auth.uid() is null or private.current_user_is_active() is not true
     or private.has_event_capability(_event_id, 'rsvp_view') is not true then
    raise exception 'FORBIDDEN_RSVP_VIEW' using errcode = '42501';
  end if;

  -- Include retired links. Return only IDs of groups that still belong to the event.
  return array(
    select g.id from public.guests g
    where g.event_id = _event_id and exists (
      select 1 from public.guest_rsvp_links l
      where l.guest_id = g.id and l.last_used_at is not null
    )
    order by g.id
  );
end;
$$;

create function public.list_workspace_rsvp_link_reply_ids(_event_id uuid)
returns uuid[] language sql stable security invoker set search_path = pg_catalog
as $$
  select private.workspace_rsvp_link_reply_ids(_event_id)
$$;

revoke all on function private.workspace_rsvp_link_reply_ids(uuid),
  public.list_workspace_rsvp_link_reply_ids(uuid)
  from public, anon, authenticated, service_role;
grant execute on function private.workspace_rsvp_link_reply_ids(uuid),
  public.list_workspace_rsvp_link_reply_ids(uuid)
  to authenticated, service_role;
