-- The UUID identifies a link revision. It cannot be used as a public RSVP token.
-- Preserve the original list and mutation contracts for previously deployed clients.
create function private.active_rsvp_link_ids(_event_id uuid)
returns table(guest_id uuid, active_link_id uuid)
language sql stable security definer set search_path = pg_catalog
as $$
  select g.id, l.id
  from public.guests g
  join public.guest_rsvp_links l on l.guest_id = g.id
  where g.event_id = _event_id and l.revoked_at is null and l.expires_at > now()
    and (select auth.uid()) is not null
    and (select private.current_user_is_active())
    and (select private.has_event_capability(_event_id, 'rsvp_view'))
$$;

create function public.list_workspace_rsvps_with_link_id(_event_id uuid)
returns table (
  guest_id uuid, guest_name text, guest_phone text, guest_email text, group_size integer,
  status public.rsvp_status, confirmed_count integer, sent_at timestamptz, responded_at timestamptz,
  last_contact_at timestamptz, last_reminder_at timestamptz, note text, dietary_notes text,
  link_active boolean, link_expires_at timestamptz, link_revoked_at timestamptz,
  link_last_used_at timestamptz, updated_at timestamptz, active_link_id uuid
)
language sql stable security invoker set search_path = pg_catalog
as $$
  select r.*, l.active_link_id
  from public.list_workspace_rsvps(_event_id) r
  left join private.active_rsvp_link_ids(_event_id) l on l.guest_id = r.guest_id
$$;

create function private.change_guest_rsvp_link_if_current(
  _guest_id uuid, _expected jsonb, _action text
)
returns table (guest_id uuid, active_link_id uuid, token text, expires_at timestamptz)
language plpgsql security definer set search_path = pg_catalog
as $$
declare
  current_name text;
  current_phone text;
  current_link uuid;
begin
  if _action is null or _action not in ('issue', 'revoke') then
    raise exception 'RSVP_LINK_INVALID_ACTION';
  end if;
  -- Same authorization and guest lock as the original operations. Check again
  -- after waiting, before comparing the snapshot or exposing any state.
  perform private.assert_guest_rsvp_access(_guest_id, 'rsvp_edit', _action = 'issue');
  select g.full_name, g.phone into strict current_name, current_phone
    from public.guests g where g.id = _guest_id for update;
  perform private.assert_guest_rsvp_access(_guest_id, 'rsvp_edit', _action = 'issue');

  -- Legacy public replies can lock the link before the guest. Never wait in
  -- the opposite order. Issuing also revokes expired, still-unrevoked rows.
  begin
    select case when l.expires_at > clock_timestamp() then l.id end
      into current_link from public.guest_rsvp_links l
      where l.guest_id = _guest_id and l.revoked_at is null
      for update nowait;
  exception when lock_not_available then
    raise exception 'RSVP_LINK_CHANGED' using errcode = 'PT409';
  end;

  if _expected is distinct from jsonb_build_object(
    'active_link_id', current_link, 'guest_name', current_name, 'guest_phone', current_phone
  ) or (_action = 'revoke' and current_link is null) then
    raise exception 'RSVP_LINK_CHANGED' using errcode = 'PT409';
  end if;

  guest_id := _guest_id;
  if _action = 'issue' then
    select issued.token, issued.expires_at into strict token, expires_at
      from public.issue_guest_rsvp_link(_guest_id) issued;
    select l.id into strict active_link_id from public.guest_rsvp_links l
      where l.guest_id = _guest_id and l.revoked_at is null;
  elsif public.revoke_guest_rsvp_link(_guest_id) is not true then
    raise exception 'RSVP_LINK_CHANGED' using errcode = 'PT409';
  end if;
  return next;
end;
$$;

create function public.change_guest_rsvp_link_if_current(
  _guest_id uuid, _expected jsonb, _action text
)
returns table (guest_id uuid, active_link_id uuid, token text, expires_at timestamptz)
language sql security invoker set search_path = pg_catalog
as $$
  select * from private.change_guest_rsvp_link_if_current(_guest_id, _expected, _action)
$$;

revoke all on function
  private.active_rsvp_link_ids(uuid),
  public.list_workspace_rsvps_with_link_id(uuid),
  private.change_guest_rsvp_link_if_current(uuid, jsonb, text),
  public.change_guest_rsvp_link_if_current(uuid, jsonb, text)
  from public, anon, authenticated, service_role;

grant execute on function
  private.active_rsvp_link_ids(uuid),
  public.list_workspace_rsvps_with_link_id(uuid),
  private.change_guest_rsvp_link_if_current(uuid, jsonb, text),
  public.change_guest_rsvp_link_if_current(uuid, jsonb, text)
  to authenticated, service_role;
