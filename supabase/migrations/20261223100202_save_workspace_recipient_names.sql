-- Apply explicitly reviewed RSVP greetings together. A group's display name
-- is not evidence of the recipient's first name, and no message is sent here.
create function private.save_workspace_recipient_names(_event_id uuid, _changes jsonb)
returns integer
language plpgsql
security definer
set search_path = pg_catalog
as $$
declare
  requested integer;
  locked integer;
  saved integer;
begin
  if auth.uid() is null
     or private.has_event_capability(_event_id, 'rsvp_view') is not true
     or private.has_event_capability(_event_id, 'rsvp_edit') is not true
     or private.can_edit_event(_event_id) is not true then
    raise exception 'ACCESS_DENIED' using errcode = '42501';
  end if;

  if jsonb_typeof(_changes) is distinct from 'array' then
    raise exception 'INVALID_RECIPIENT_CHANGES' using errcode = '22023';
  end if;
  requested := jsonb_array_length(_changes);
  if requested = 0 or exists (
    select 1 from jsonb_array_elements(_changes) as item(value)
    where jsonb_typeof(value) <> 'object'
       or jsonb_typeof(value->'guest_id') is distinct from 'string'
       or (value->>'guest_id') !~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
       or jsonb_typeof(value->'expected_phone') is distinct from 'string'
       or char_length(value->>'expected_phone') not between 7 and 32
       or not (value ? 'expected_name')
       or jsonb_typeof(value->'expected_name') not in ('string', 'null')
       or jsonb_typeof(value->'first_name') is distinct from 'string'
       or char_length(value->>'first_name') not between 1 and 40
       or (value->>'first_name') <> btrim(value->>'first_name')
       or (value->>'first_name') ~ '[[:cntrl:]0-9<>/$]'
  ) then
    raise exception 'INVALID_RECIPIENT_CHANGES' using errcode = '22023';
  end if;
  if (select count(distinct x.guest_id)
      from jsonb_to_recordset(_changes) as x(guest_id uuid)) <> requested then
    raise exception 'DUPLICATE_RECIPIENT' using errcode = '22023';
  end if;

  -- Both the single-contact setter and changes to guests.phone lock this
  -- same parent. Wait in stable order, then read the names in a new statement.
  perform g.id
  from public.guests g
  join jsonb_to_recordset(_changes) as x(guest_id uuid, expected_phone text)
    on x.guest_id = g.id and g.phone = x.expected_phone
  where g.event_id = _event_id
  order by g.id for update of g;
  get diagnostics locked = row_count;
  -- A collaborator can lose access while waiting on another editor.
  if auth.uid() is null
     or private.has_event_capability(_event_id, 'rsvp_view') is not true
     or private.has_event_capability(_event_id, 'rsvp_edit') is not true
     or private.can_edit_event(_event_id) is not true then
    raise exception 'ACCESS_DENIED' using errcode = '42501';
  end if;

  if locked <> requested or exists (
    select 1
    from jsonb_to_recordset(_changes) as x(guest_id uuid, expected_name text)
    left join public.guest_recipient_names r
      on r.event_id = _event_id and r.guest_id = x.guest_id
    where r.first_name is distinct from x.expected_name
  ) then
    raise exception 'RECIPIENT_CHANGED' using errcode = 'PT409';
  end if;

  insert into public.guest_recipient_names (event_id, guest_id, phone_snapshot, first_name)
  select _event_id, x.guest_id, x.expected_phone, x.first_name
  from jsonb_to_recordset(_changes) as x(guest_id uuid, expected_phone text, first_name text)
  on conflict on constraint guest_recipient_names_pkey do update
    set first_name = excluded.first_name, phone_snapshot = excluded.phone_snapshot, updated_at = now();
  get diagnostics saved = row_count;
  if saved <> requested then
    raise exception 'RECIPIENT_CHANGED' using errcode = 'PT409';
  end if;
  return saved;
end;
$$;

create function public.save_workspace_recipient_names(_event_id uuid, _changes jsonb)
returns integer
language sql
security invoker
set search_path = pg_catalog
as $$
  select private.save_workspace_recipient_names(_event_id, _changes);
$$;

revoke all on function private.save_workspace_recipient_names(uuid, jsonb),
  public.save_workspace_recipient_names(uuid, jsonb) from public, anon, authenticated, service_role;
grant execute on function private.save_workspace_recipient_names(uuid, jsonb),
  public.save_workspace_recipient_names(uuid, jsonb) to authenticated;
