-- A guest row is an invitation group, not necessarily the owner of its phone.
-- Store only a consciously selected contact's given name, bound to the current
-- guest phone. Do not infer it from guests.full_name or backfill legacy rows.
create table public.guest_recipient_names (
  event_id uuid not null,
  guest_id uuid not null,
  phone_snapshot text not null,
  first_name text not null,
  updated_at timestamptz not null default now(),
  constraint guest_recipient_names_pkey primary key (event_id, guest_id),
  constraint guest_recipient_names_guest_fk foreign key (event_id, guest_id)
    references public.guests (event_id, id) on delete cascade,
  constraint guest_recipient_names_phone_check check (
    char_length(phone_snapshot) between 7 and 32
  ),
  constraint guest_recipient_names_name_check check (
    char_length(first_name) between 1 and 40
    and first_name = btrim(first_name)
    and first_name !~ '[[:cntrl:]]'
  )
);

create index guest_recipient_names_guest_idx
  on public.guest_recipient_names (guest_id);

alter table public.guest_recipient_names enable row level security;
revoke all on public.guest_recipient_names from public, anon, authenticated;
grant all on public.guest_recipient_names to service_role;

create function private.clear_recipient_name_on_phone_change()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
begin
  if old.phone is distinct from new.phone then
    delete from public.guest_recipient_names r
    where r.event_id = old.event_id and r.guest_id = old.id;
  end if;
  return new;
end;
$$;
revoke all on function private.clear_recipient_name_on_phone_change()
  from public, anon, authenticated;
create trigger guest_recipient_name_phone_change
after update of phone on public.guests
for each row execute function private.clear_recipient_name_on_phone_change();

create function public.list_workspace_guest_recipient_names(_event_id uuid)
returns table (guest_id uuid, first_name text, phone_snapshot text)
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
begin
  if (select auth.uid()) is null
     or not private.has_event_capability(_event_id, 'rsvp_view') then
    raise exception 'PERMISSION_DENIED';
  end if;

  return query
    select r.guest_id, r.first_name, r.phone_snapshot
    from public.guest_recipient_names r
    join public.guests g
      on g.event_id = r.event_id and g.id = r.guest_id
    where r.event_id = _event_id
      and g.phone = r.phone_snapshot
    order by r.guest_id;
end;
$$;
revoke all on function public.list_workspace_guest_recipient_names(uuid)
  from public, anon;
grant execute on function public.list_workspace_guest_recipient_names(uuid)
  to authenticated, service_role;

create function public.set_workspace_guest_recipient_name(
  _event_id uuid,
  _guest_id uuid,
  _expected_phone text,
  _first_name text
)
returns table (guest_id uuid, first_name text, phone_snapshot text)
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  current_phone text;
  normalized_name text := nullif(btrim(_first_name), '');
begin
  if (select auth.uid()) is null
     or not (
       private.has_event_capability(_event_id, 'rsvp_edit')
       or private.has_event_capability(_event_id, 'guests_edit')
     )
     or not private.can_edit_event(_event_id) then
    raise exception 'PERMISSION_DENIED';
  end if;
  if _guest_id is null or _expected_phone is null
     or char_length(_expected_phone) not between 7 and 32
     or (_first_name is not null and (
       normalized_name is null
       or char_length(normalized_name) > 40
       or normalized_name ~ '[[:cntrl:]]'
     )) then
    raise exception 'INVALID_RECIPIENT_NAME';
  end if;

  select g.phone into current_phone
  from public.guests g
  where g.event_id = _event_id and g.id = _guest_id
  for update;
  if not found then raise exception 'GUEST_NOT_FOUND'; end if;
  if current_phone is distinct from _expected_phone then
    raise exception 'RECIPIENT_PHONE_CHANGED';
  end if;

  if _first_name is null then
    delete from public.guest_recipient_names r
    where r.event_id = _event_id and r.guest_id = _guest_id;
    return query select _guest_id, null::text, _expected_phone;
  else
    insert into public.guest_recipient_names (
      event_id, guest_id, phone_snapshot, first_name
    ) values (
      _event_id, _guest_id, _expected_phone, normalized_name
    )
    on conflict on constraint guest_recipient_names_pkey do update
    set phone_snapshot = excluded.phone_snapshot,
        first_name = excluded.first_name,
        updated_at = now();
    return query select _guest_id, normalized_name, _expected_phone;
  end if;
end;
$$;
revoke all on function public.set_workspace_guest_recipient_name(uuid, uuid, text, text)
  from public, anon;
grant execute on function public.set_workspace_guest_recipient_name(uuid, uuid, text, text)
  to authenticated, service_role;
