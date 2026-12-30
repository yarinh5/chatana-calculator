set local lock_timeout = '1s';
set local statement_timeout = '10s';

-- The reception RPC checks the upper bound when recording an arrival.
-- Enforce it in the opposite direction too, including legacy and direct writes.
-- Preserve legacy NULL counts. Do not return row details (e.g. a masked gift).
create function private.guard_guest_arrival_count()
returns trigger
language plpgsql
security invoker
set search_path = pg_catalog
as $$
begin
  if new.arrived_count < 0 or new.arrived_count > new.group_size then
    raise exception 'GUEST_GROUP_SIZE_CONFLICT' using errcode = 'PT409';
  end if;
  return new;
end;
$$;

revoke all on function private.guard_guest_arrival_count()
  from public, anon, authenticated, service_role;

create trigger guard_guest_arrival_count
before insert or update of group_size, arrived_count on public.guests
for each row execute function private.guard_guest_arrival_count();

-- Editors with masked financial fields cannot lock guests through direct RLS.
-- Hold this row until the existing authorized, masked update has finished.
create function private.lock_guest_details(
  _event_id uuid, _guest_id uuid, _expected_updated_at timestamptz
)
returns void
language plpgsql
security definer
set search_path = pg_catalog
as $$
declare
  row_version timestamptz;
begin
  if auth.uid() is null
     or private.has_event_capability(_event_id, 'guests_view') is not true
     or private.has_event_capability(_event_id, 'guests_edit') is not true
     or private.can_edit_event(_event_id) is not true then
    raise exception 'ACCESS_DENIED' using errcode = '42501';
  end if;
  select g.updated_at into row_version from public.guests g
    where g.event_id = _event_id and g.id = _guest_id
    for update;
  if not found then
    raise exception 'ACCESS_DENIED' using errcode = '42501';
  end if;
  if _expected_updated_at is null or row_version is distinct from _expected_updated_at then
    raise exception 'GUEST_DETAILS_CONFLICT' using errcode = 'PT409';
  end if;
end;
$$;

revoke all on function private.lock_guest_details(uuid, uuid, timestamptz)
  from public, anon, authenticated, service_role;
grant execute on function private.lock_guest_details(uuid, uuid, timestamptz)
  to authenticated;

-- Keep the original signature available to earlier clients during rollout.
create function public.save_workspace_guest_details(
  _event_id uuid,
  _guest_id uuid,
  _expected_updated_at timestamptz,
  _full_name text,
  _group_size integer,
  _phone text default null,
  _email text default null,
  _notes text default null,
  _side text default null,
  _group_category text default null,
  _relationship text default null,
  _needs_transport boolean default null,
  _pickup_location text default null
)
returns table (
  id uuid, event_id uuid, full_name text, group_size integer,
  phone text, email text, notes text, side text,
  arrived boolean, arrived_count integer, gift_amount numeric, payment_method text,
  created_at timestamptz, updated_at timestamptz, group_category text, relationship text,
  needs_transport boolean, pickup_location text, can_view_gifts boolean, can_view_attendance boolean
)
language plpgsql
security invoker
set search_path = pg_catalog
as $$
begin
  perform private.lock_guest_details(_event_id, _guest_id, _expected_updated_at);
  return query
    select * from public.update_workspace_guest_details(
      _guest_id, _full_name, _group_size, _phone, _email, _notes, _side,
      _group_category, _relationship, _needs_transport, _pickup_location
    );
  if not found then
    raise exception 'ACCESS_DENIED' using errcode = '42501';
  end if;
end;
$$;

revoke all on function public.save_workspace_guest_details(uuid, uuid, timestamptz, text, integer, text, text, text, text, text, text, boolean, text)
  from public, anon, authenticated, service_role;
grant execute on function public.save_workspace_guest_details(uuid, uuid, timestamptz, text, integer, text, text, text, text, text, text, boolean, text)
  to authenticated;
