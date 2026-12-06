-- Transport plans belong to a Wedding Workspace. Guest groups remain the source
-- of truth for passenger counts and pickup points. No direct browser table access.
create table public.transport_plans (
  event_id uuid primary key references public.events (id) on delete cascade,
  version bigint not null default 1 check (version > 0),
  updated_at timestamptz not null default now()
);

create table public.transport_vehicles (
  event_id uuid not null references public.transport_plans (event_id) on delete cascade,
  id uuid not null,
  label text not null check (length(btrim(label)) > 0),
  capacity integer not null check (capacity > 0),
  primary key (event_id, id)
);

create table public.transport_routes (
  event_id uuid not null references public.transport_plans (event_id) on delete cascade,
  id text not null check (length(btrim(id)) > 0),
  label text not null check (length(btrim(label)) > 0),
  pickup_location text not null check (length(btrim(pickup_location)) > 0),
  vehicle_id uuid,
  primary key (event_id, id),
  constraint transport_routes_vehicle_fk foreign key (event_id, vehicle_id)
    references public.transport_vehicles (event_id, id) on delete cascade
);
create unique index transport_routes_vehicle_once_idx
  on public.transport_routes (event_id, vehicle_id) where vehicle_id is not null;

create table public.transport_assignments (
  event_id uuid not null,
  guest_id uuid not null,
  route_id text not null,
  primary key (event_id, guest_id),
  constraint transport_assignments_route_fk foreign key (event_id, route_id)
    references public.transport_routes (event_id, id) on delete cascade,
  constraint transport_assignments_guest_fk foreign key (event_id, guest_id)
    references public.guests (event_id, id) on delete cascade
);
create index transport_assignments_route_idx
  on public.transport_assignments (event_id, route_id);

alter table public.transport_plans enable row level security;
alter table public.transport_vehicles enable row level security;
alter table public.transport_routes enable row level security;
alter table public.transport_assignments enable row level security;
revoke all on public.transport_plans, public.transport_vehicles,
  public.transport_routes, public.transport_assignments
  from public, anon, authenticated;
grant select, insert, update, delete on public.transport_plans,
  public.transport_vehicles, public.transport_routes,
  public.transport_assignments to service_role;

create function public.get_workspace_transport_plan(_event_id uuid)
returns table (version bigint, plan jsonb, updated_at timestamptz)
language plpgsql stable security definer
set search_path = pg_catalog, public
as $$
begin
  if (select auth.uid()) is null
     or not private.has_event_capability(_event_id, 'guests_view') then
    raise exception 'TRANSPORT_VIEW_FORBIDDEN' using errcode = '42501';
  end if;

  return query
    select p.version,
      jsonb_build_object(
        'vehicles', coalesce((
          select jsonb_agg(jsonb_build_object(
            'id', v.id, 'label', v.label, 'capacity', v.capacity
          ) order by v.id)
          from public.transport_vehicles v where v.event_id = _event_id
        ), '[]'::jsonb),
        'routes', coalesce((
          select jsonb_agg(jsonb_build_object(
            'id', r.id, 'label', r.label, 'pickupLocation', r.pickup_location,
            'vehicleId', r.vehicle_id
          ) order by r.id)
          from public.transport_routes r where r.event_id = _event_id
        ), '[]'::jsonb),
        'assignments', coalesce((
          select jsonb_agg(jsonb_build_object(
            'guestId', a.guest_id, 'routeId', a.route_id
          ) order by a.guest_id)
          from public.transport_assignments a where a.event_id = _event_id
        ), '[]'::jsonb)
      ), p.updated_at
    from public.transport_plans p where p.event_id = _event_id;
end;
$$;
revoke all on function public.get_workspace_transport_plan(uuid) from public, anon;
grant execute on function public.get_workspace_transport_plan(uuid)
  to authenticated, service_role;

create function public.save_workspace_transport_plan(
  _event_id uuid, _expected_version bigint, _plan jsonb
)
returns table (version bigint, updated_at timestamptz)
language plpgsql security definer
set search_path = pg_catalog, public
as $$
declare
  next_version bigint;
  next_updated_at timestamptz;
begin
  if (select auth.uid()) is null
     or not private.has_event_capability(_event_id, 'guests_edit')
     or not private.can_edit_event(_event_id) then
    raise exception 'TRANSPORT_EDIT_FORBIDDEN' using errcode = '42501';
  end if;
  if jsonb_typeof(_plan) is distinct from 'object'
     or jsonb_typeof(_plan -> 'vehicles') is distinct from 'array'
     or jsonb_typeof(_plan -> 'routes') is distinct from 'array'
     or jsonb_typeof(_plan -> 'assignments') is distinct from 'array' then
    raise exception 'INVALID_TRANSPORT_PLAN' using errcode = '22023';
  end if;

  if _expected_version is null then
    insert into public.transport_plans (event_id)
    values (_event_id) on conflict do nothing
    returning transport_plans.version, transport_plans.updated_at
      into next_version, next_updated_at;
  else
    update public.transport_plans p
    set version = p.version + 1, updated_at = now()
    where p.event_id = _event_id and p.version = _expected_version
    returning p.version, p.updated_at into next_version, next_updated_at;
  end if;
  if next_version is null then
    raise exception 'TRANSPORT_VERSION_CONFLICT' using errcode = 'PT409';
  end if;

  delete from public.transport_assignments where event_id = _event_id;
  delete from public.transport_routes where event_id = _event_id;
  delete from public.transport_vehicles where event_id = _event_id;

  insert into public.transport_vehicles (event_id, id, label, capacity)
    select _event_id, x.id, x.label, x.capacity
    from jsonb_to_recordset(_plan -> 'vehicles')
      as x(id uuid, label text, capacity integer);
  insert into public.transport_routes
    (event_id, id, label, pickup_location, vehicle_id)
    select _event_id, x.id, x.label, x."pickupLocation", x."vehicleId"
    from jsonb_to_recordset(_plan -> 'routes')
      as x(id text, label text, "pickupLocation" text, "vehicleId" uuid);
  insert into public.transport_assignments (event_id, guest_id, route_id)
    select _event_id, x."guestId", x."routeId"
    from jsonb_to_recordset(_plan -> 'assignments')
      as x("guestId" uuid, "routeId" text);

  -- Keep guest updates from racing this validation. Later guest changes remain
  -- possible and are shown as stale assignments rather than silently deleted.
  perform 1 from public.guests g
    join public.transport_assignments a
      on a.event_id = g.event_id and a.guest_id = g.id
    where a.event_id = _event_id for share of g;
  if exists (
    select 1 from public.transport_assignments a
    join public.guests g on g.event_id = a.event_id and g.id = a.guest_id
    join public.transport_routes r on r.event_id = a.event_id and r.id = a.route_id
    where a.event_id = _event_id and (
      not g.needs_transport or r.vehicle_id is null
      or lower(regexp_replace(btrim(coalesce(g.pickup_location, '')),
        '[[:space:]]+', ' ', 'g'))
        <> lower(regexp_replace(btrim(r.pickup_location), '[[:space:]]+', ' ', 'g'))
    )
  ) then
    raise exception 'TRANSPORT_GUEST_MISMATCH' using errcode = '22023';
  end if;
  if exists (
    select 1 from public.transport_routes r
    join public.transport_vehicles v
      on v.event_id = r.event_id and v.id = r.vehicle_id
    join public.transport_assignments a
      on a.event_id = r.event_id and a.route_id = r.id
    join public.guests g on g.event_id = a.event_id and g.id = a.guest_id
    where r.event_id = _event_id
    group by r.id, r.event_id, v.capacity
    having sum(g.group_size) > v.capacity
  ) then
    raise exception 'TRANSPORT_CAPACITY_EXCEEDED' using errcode = '22023';
  end if;

  return query select next_version, next_updated_at;
end;
$$;
revoke all on function public.save_workspace_transport_plan(uuid, bigint, jsonb)
  from public, anon;
grant execute on function public.save_workspace_transport_plan(uuid, bigint, jsonb)
  to authenticated, service_role;
