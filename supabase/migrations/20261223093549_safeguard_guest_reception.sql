-- An old reception screen must not silently replace a newer arrival or gift.
-- The lock lasts until the existing masked write and its ledger triggers finish.
-- Operators with no direct guests grant still need a capability-checked row lock.
create function private.lock_reception_guest(
  _event_id uuid,
  _guest_id uuid,
  _expected_updated_at timestamptz,
  _arrived_count integer
)
returns void
language plpgsql
security definer
set search_path = pg_catalog
as $$
declare
  row_version timestamptz;
  group_limit integer;
begin
  if auth.uid() is null
     or private.has_event_capability(_event_id, 'guests_view') is not true
     or private.can_edit_event(_event_id) is not true then
    raise exception 'ACCESS_DENIED' using errcode = '42501';
  end if;

  if _arrived_count is not null then
    if private.has_event_capability(_event_id, 'wedding_day_view') is not true
       or private.has_event_capability(_event_id, 'wedding_day_edit') is not true
       or private.is_premium_event(_event_id) is not true then
      raise exception 'ACCESS_DENIED' using errcode = '42501';
    end if;
  elsif private.has_event_capability(_event_id, 'gifts_view') is not true
     or private.has_event_capability(_event_id, 'gifts_edit') is not true then
    raise exception 'ACCESS_DENIED' using errcode = '42501';
  end if;

  select g.updated_at, g.group_size into row_version, group_limit
  from public.guests g
  where g.event_id = _event_id and g.id = _guest_id
  for update;

  if not found then
    raise exception 'ACCESS_DENIED' using errcode = '42501';
  end if;
  if _expected_updated_at is null or row_version is distinct from _expected_updated_at then
    raise exception 'GUEST_RECEPTION_CONFLICT' using errcode = 'PT409';
  end if;
  if _arrived_count < 0 or _arrived_count > group_limit then
    raise exception 'INVALID_ARRIVAL_COUNT' using errcode = '22023';
  end if;

  -- A ledger-only change (e.g. a check deposit) need not change guests.updated_at.
  -- Detailed writes take this same guest lock. Never overwrite their extra fields.
  if _arrived_count is null and exists (
    select 1 from public.guest_gifts d
    where d.guest_id = _guest_id and d.event_id = _event_id
      and (not d.legacy_slot or d.received_on is not null or d.check_due_on is not null
        or d.deposited_on is not null or d.deposit_status = 'deposited'
        or d.notes is not null or d.payment_method in ('Bit', 'PayBox'))
  ) then
    raise exception 'GIFT_DETAILS_EXIST' using errcode = 'PT409';
  end if;
end;
$$;

revoke all on function private.lock_reception_guest(uuid, uuid, timestamptz, integer)
  from public, anon, authenticated, service_role;
grant execute on function private.lock_reception_guest(uuid, uuid, timestamptz, integer)
  to authenticated;

-- One operation per request. A count of zero explicitly marks the group absent.
-- Keep full microsecond precision by passing the timestamp as returned by the API.
create function public.set_workspace_guest_reception(
  _event_id uuid,
  _guest_id uuid,
  _expected_updated_at timestamptz,
  _arrived_count integer default null,
  _gift_amount numeric default null,
  _payment_method text default null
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
  if (_arrived_count is null) = (_gift_amount is null)
     or (_arrived_count is not null and _payment_method is not null)
     or _gift_amount < 0 or _gift_amount > 90071992547409.91
     or _gift_amount <> round(_gift_amount, 2) then
    raise exception 'INVALID_RECEPTION_CHANGE' using errcode = '22023';
  end if;

  perform private.lock_reception_guest(_event_id, _guest_id, _expected_updated_at, _arrived_count);
  if _arrived_count is not null then
    return query
      select * from public.update_workspace_guest_attendance(_guest_id, _arrived_count > 0, _arrived_count);
  else
    return query
      select * from public.update_workspace_guest_gift(_guest_id, _gift_amount, _payment_method);
  end if;
  if not found then
    raise exception 'ACCESS_DENIED' using errcode = '42501';
  end if;
end;
$$;

revoke all on function public.set_workspace_guest_reception(uuid, uuid, timestamptz, integer, numeric, text)
  from public, anon, authenticated, service_role;
grant execute on function public.set_workspace_guest_reception(uuid, uuid, timestamptz, integer, numeric, text)
  to authenticated;
