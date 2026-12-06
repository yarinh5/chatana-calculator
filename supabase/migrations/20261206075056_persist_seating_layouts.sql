-- Seating is a workspace-scoped plan, separate from RSVP and guest attendance.
-- All browser access goes through capability-checked RPCs; no direct table grants.

create unique index seating_guests_event_id_id_uq on public.guests (event_id, id);
create unique index seating_guest_members_guest_id_id_uq on public.guest_members (guest_id, id);

create table public.seating_layouts (
  id uuid primary key default gen_random_uuid(),
  event_id uuid not null references public.events (id) on delete cascade,
  name text not null check (length(btrim(name)) > 0),
  hall_width_m numeric not null default 20 check (hall_width_m between 1 and 200),
  hall_length_m numeric not null default 13 check (hall_length_m between 1 and 200),
  hall_unit text not null default 'm' check (hall_unit in ('m', 'ft')),
  hall_shape text not null default 'rectangle' check (hall_shape in ('rectangle', 'oval')),
  is_active boolean not null default false,
  version bigint not null default 1 check (version > 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (event_id, id)
);

create unique index seating_layouts_one_active_per_event_idx
  on public.seating_layouts (event_id) where is_active;

create trigger seating_layouts_updated_at
before update on public.seating_layouts
for each row execute function public.update_updated_at_column();

create table public.seating_tables (
  layout_id uuid not null references public.seating_layouts (id) on delete cascade,
  id uuid not null,
  table_number integer not null check (table_number > 0),
  name text not null default '',
  shape text not null check (shape in ('round', 'square', 'rectangle')),
  capacity integer not null check (capacity > 0),
  x numeric not null check (x between -1000000 and 1000000),
  y numeric not null check (y between -1000000 and 1000000),
  rotation numeric not null check (rotation between -1000000 and 1000000),
  locked boolean not null default false,
  width_m numeric check (width_m is null or (width_m > 0 and width_m::text not in ('NaN', 'Infinity', '-Infinity'))),
  depth_m numeric check (depth_m is null or (depth_m > 0 and depth_m::text not in ('NaN', 'Infinity', '-Infinity'))),
  zone text,
  notes text,
  primary key (layout_id, id),
  unique (layout_id, table_number)
);

create table public.seating_objects (
  layout_id uuid not null references public.seating_layouts (id) on delete cascade,
  id uuid not null,
  kind text not null check (kind in (
    'dance_floor', 'canopy', 'stage', 'dj', 'bar', 'entrance', 'exit',
    'reception', 'gift_station', 'buffet', 'wall', 'zone', 'custom'
  )),
  label text not null default '',
  x numeric not null check (x between -1000000 and 1000000),
  y numeric not null check (y between -1000000 and 1000000),
  width numeric not null check (width > 0 and width::text not in ('NaN', 'Infinity', '-Infinity')),
  height numeric not null check (height > 0 and height::text not in ('NaN', 'Infinity', '-Infinity')),
  rotation numeric not null check (rotation between -1000000 and 1000000),
  locked boolean not null default false,
  primary key (layout_id, id)
);

create table public.seating_assignments (
  layout_id uuid not null,
  id uuid not null,
  event_id uuid not null,
  table_id uuid not null,
  guest_id uuid not null,
  member_id uuid,
  guest_count integer not null check (guest_count > 0),
  seat_number integer check (seat_number is null or seat_number > 0),
  primary key (layout_id, id),
  constraint seating_assignment_named_member_one_place
    check (member_id is null or guest_count = 1),
  constraint seating_assignment_seat_one_place
    check (seat_number is null or guest_count = 1),
  constraint seating_assignment_layout_event_fk
    foreign key (event_id, layout_id)
    references public.seating_layouts (event_id, id) on delete cascade,
  constraint seating_assignment_table_fk
    foreign key (layout_id, table_id)
    references public.seating_tables (layout_id, id) on delete cascade,
  constraint seating_assignment_guest_fk
    foreign key (event_id, guest_id)
    references public.guests (event_id, id) on delete cascade,
  constraint seating_assignment_member_fk
    foreign key (guest_id, member_id)
    references public.guest_members (guest_id, id) on delete cascade
);

create unique index seating_assignments_member_once_idx
  on public.seating_assignments (layout_id, member_id) where member_id is not null;
create unique index seating_assignments_one_per_seat_idx
  on public.seating_assignments (layout_id, table_id, seat_number)
  where seat_number is not null;
create index seating_assignments_event_layout_idx
  on public.seating_assignments (event_id, layout_id);
create index seating_assignments_event_guest_idx
  on public.seating_assignments (event_id, guest_id);
create index seating_assignments_guest_member_idx
  on public.seating_assignments (guest_id, member_id);
create index seating_assignments_table_idx on public.seating_assignments (layout_id, table_id);

alter table public.seating_layouts enable row level security;
alter table public.seating_tables enable row level security;
alter table public.seating_objects enable row level security;
alter table public.seating_assignments enable row level security;

revoke all on public.seating_layouts, public.seating_tables,
  public.seating_objects, public.seating_assignments
  from public, anon, authenticated;
grant select, insert, update, delete on public.seating_layouts, public.seating_tables,
  public.seating_objects, public.seating_assignments to service_role;

-- The returned JSON keeps the existing SeatingPlan field names. Sensitive guest
-- details are not included here: assignments contain only UUID references.
create or replace function public.list_seating_layouts(_event_id uuid)
returns table (
  id uuid,
  event_id uuid,
  name text,
  is_active boolean,
  version bigint,
  plan jsonb,
  updated_at timestamptz
)
language plpgsql
stable
security definer
set search_path = pg_catalog, public
as $$
begin
  if (select auth.uid()) is null
     or not private.has_event_capability(_event_id, 'seating_view') then
    raise exception 'SEATING_VIEW_FORBIDDEN' using errcode = '42501';
  end if;

  return query
  select l.id, l.event_id, l.name, l.is_active, l.version,
    jsonb_build_object(
      'hall', jsonb_build_object(
        'widthMeters', l.hall_width_m,
        'lengthMeters', l.hall_length_m,
        'unit', l.hall_unit,
        'shape', l.hall_shape
      ),
      'tables', coalesce((
        select jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
          'id', t.id, 'number', t.table_number, 'name', t.name,
          'shape', t.shape, 'capacity', t.capacity,
          'x', t.x, 'y', t.y, 'rotation', t.rotation, 'locked', t.locked,
          'widthMeters', t.width_m, 'depthMeters', t.depth_m,
          'zone', t.zone, 'notes', t.notes
        )) order by t.table_number, t.id)
        from public.seating_tables t where t.layout_id = l.id
      ), '[]'::jsonb),
      'objects', coalesce((
        select jsonb_agg(jsonb_build_object(
          'id', o.id, 'kind', o.kind, 'label', o.label,
          'x', o.x, 'y', o.y, 'width', o.width, 'height', o.height,
          'rotation', o.rotation, 'locked', o.locked
        ) order by o.id)
        from public.seating_objects o where o.layout_id = l.id
      ), '[]'::jsonb),
      'assignments', coalesce((
        select jsonb_agg(jsonb_build_object(
          'id', a.id, 'tableId', a.table_id, 'guestId', a.guest_id,
          'memberId', a.member_id, 'count', a.guest_count,
          'seatNumber', a.seat_number
        ) order by a.id)
        from public.seating_assignments a where a.layout_id = l.id
      ), '[]'::jsonb)
    ) as plan,
    l.updated_at
  from public.seating_layouts l
  where l.event_id = _event_id
  order by l.is_active desc, l.created_at, l.id;
end;
$$;

create or replace function public.save_seating_layout(
  _event_id uuid,
  _layout_id uuid,
  _expected_version bigint,
  _name text,
  _plan jsonb,
  _activate boolean default false
)
returns table (id uuid, version bigint)
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_layout_id uuid;
  v_existing_version bigint;
  v_hall jsonb;
  v_width numeric;
  v_length numeric;
  v_unit text;
  v_shape text;
  v_group record;
  v_table record;
  v_seat record;
  v_old jsonb;
  v_new jsonb;
begin
  if (select auth.uid()) is null
     or not private.has_event_capability(_event_id, 'seating_edit')
     or not private.can_edit_event(_event_id) then
    raise exception 'SEATING_EDIT_FORBIDDEN' using errcode = '42501';
  end if;
  if _event_id is null or _name is null or length(btrim(_name)) = 0 then
    raise exception 'SEATING_INVALID_NAME' using errcode = '22023';
  end if;
  if _layout_id is null then
    raise exception 'SEATING_LAYOUT_ID_REQUIRED' using errcode = '22023';
  end if;
  if _plan is null or jsonb_typeof(_plan) <> 'object'
     or jsonb_typeof(_plan -> 'tables') <> 'array'
     or jsonb_typeof(_plan -> 'objects') <> 'array'
     or jsonb_typeof(_plan -> 'assignments') <> 'array' then
    raise exception 'SEATING_INVALID_PLAN' using errcode = '22023';
  end if;

  v_hall := coalesce(_plan -> 'hall', '{"widthMeters":20,"lengthMeters":13,"unit":"m","shape":"rectangle"}'::jsonb);
  if jsonb_typeof(v_hall) <> 'object' then
    raise exception 'SEATING_INVALID_HALL' using errcode = '22023';
  end if;
  v_width := (v_hall ->> 'widthMeters')::numeric;
  v_length := (v_hall ->> 'lengthMeters')::numeric;
  v_unit := v_hall ->> 'unit';
  v_shape := v_hall ->> 'shape';
  if v_width is null or v_length is null
     or v_width not between 1 and 200 or v_length not between 1 and 200
     or v_unit not in ('m', 'ft') or v_shape not in ('rectangle', 'oval') then
    raise exception 'SEATING_INVALID_HALL' using errcode = '22023';
  end if;

  -- Serialize all layout and guest assignment writes for this event. An owner
  -- may still delete a guest; that explicit deletion cascades its assignments.
  perform 1 from public.events e where e.id = _event_id for update;
  if not found then raise exception 'SEATING_EVENT_NOT_FOUND' using errcode = '22023'; end if;

  v_layout_id := _layout_id;
  if _expected_version is null then
    if exists (select 1 from public.seating_layouts l where l.id = v_layout_id) then
      raise exception 'SEATING_LAYOUT_ALREADY_EXISTS' using errcode = '23505';
    end if;
  else
    select l.version into v_existing_version
    from public.seating_layouts l
    where l.id = v_layout_id and l.event_id = _event_id
    for update;
    if not found then
      raise exception 'SEATING_LAYOUT_NOT_FOUND' using errcode = '22023';
    end if;
    if _expected_version is distinct from v_existing_version then
      raise exception 'SEATING_VERSION_CONFLICT' using errcode = '40001';
    end if;
  end if;

  if exists (
    select 1
    from jsonb_to_recordset(_plan -> 'assignments') as a("guestId" uuid)
    left join public.guests g on g.id = a."guestId" and g.event_id = _event_id
    where g.id is null
  ) then
    raise exception 'SEATING_GUEST_OUTSIDE_EVENT' using errcode = '22023';
  end if;

  -- Lock group sizes used by this snapshot until all validations and writes
  -- finish, preventing concurrent group-size updates from invalidating checks.
  perform 1
  from public.guests g
  where g.event_id = _event_id
    and g.id in (
      select distinct a."guestId"
      from jsonb_to_recordset(_plan -> 'assignments') as a("guestId" uuid)
    )
  order by g.id
  for share;

  for v_group in
    select a."guestId" as guest_id, sum(a."count") as assigned, g.group_size
    from jsonb_to_recordset(_plan -> 'assignments')
      as a("guestId" uuid, "count" integer)
    join public.guests g on g.id = a."guestId" and g.event_id = _event_id
    group by a."guestId", g.group_size
    having sum(a."count") > g.group_size
  loop
    select coalesce(jsonb_agg(jsonb_build_array(a.id, a.table_id, a.guest_id,
      a.member_id, a.guest_count, a.seat_number) order by a.id), '[]'::jsonb)
    into v_old
    from public.seating_assignments a
    where a.layout_id = v_layout_id and a.guest_id = v_group.guest_id;
    select coalesce(jsonb_agg(jsonb_build_array(a.id, a."tableId", a."guestId",
      a."memberId", a."count", a."seatNumber") order by a.id), '[]'::jsonb)
    into v_new
    from jsonb_to_recordset(_plan -> 'assignments')
      as a(id uuid, "tableId" uuid, "guestId" uuid, "memberId" uuid,
           "count" integer, "seatNumber" integer)
    where a."guestId" = v_group.guest_id;
    if v_new is distinct from v_old then
      raise exception 'SEATING_GROUP_OVER_ASSIGNED' using errcode = '22023';
    end if;
  end loop;

  for v_table in
    select t.id, t.capacity, coalesce(sum(a."count"), 0) as occupied
    from jsonb_to_recordset(_plan -> 'tables')
      as t(id uuid, capacity integer)
    left join jsonb_to_recordset(_plan -> 'assignments')
      as a("tableId" uuid, "count" integer) on a."tableId" = t.id
    group by t.id, t.capacity
    having coalesce(sum(a."count"), 0) > t.capacity
  loop
    select coalesce(jsonb_agg(jsonb_build_array(a.id, a.table_id, a.guest_id,
      a.member_id, a.guest_count, a.seat_number) order by a.id), '[]'::jsonb)
    into v_old
    from public.seating_assignments a
    where a.layout_id = v_layout_id and a.table_id = v_table.id;
    select coalesce(jsonb_agg(jsonb_build_array(a.id, a."tableId", a."guestId",
      a."memberId", a."count", a."seatNumber") order by a.id), '[]'::jsonb)
    into v_new
    from jsonb_to_recordset(_plan -> 'assignments')
      as a(id uuid, "tableId" uuid, "guestId" uuid, "memberId" uuid,
           "count" integer, "seatNumber" integer)
    where a."tableId" = v_table.id;
    if v_new is distinct from v_old then
      raise exception 'SEATING_TABLE_OVER_CAPACITY' using errcode = '22023';
    end if;
  end loop;

  for v_seat in
    select a.id, a."tableId" as table_id, a."guestId" as guest_id,
      a."memberId" as member_id, a."count" as guest_count,
      a."seatNumber" as seat_number
    from jsonb_to_recordset(_plan -> 'assignments')
      as a(id uuid, "tableId" uuid, "guestId" uuid, "memberId" uuid,
           "count" integer, "seatNumber" integer)
    join jsonb_to_recordset(_plan -> 'tables') as t(id uuid, capacity integer)
      on t.id = a."tableId"
    where a."seatNumber" > t.capacity
  loop
    if not exists (
      select 1 from public.seating_assignments a
      where a.layout_id = v_layout_id and a.id = v_seat.id
        and a.table_id = v_seat.table_id
        and a.guest_id = v_seat.guest_id
        and a.member_id is not distinct from v_seat.member_id
        and a.guest_count = v_seat.guest_count
        and a.seat_number = v_seat.seat_number
    ) then
      raise exception 'SEATING_SEAT_OUTSIDE_CAPACITY' using errcode = '22023';
    end if;
  end loop;

  if _expected_version is null then
    if coalesce(_activate, false)
       or not exists (select 1 from public.seating_layouts l where l.event_id = _event_id and l.is_active) then
      update public.seating_layouts l
      set is_active = false, version = l.version + 1
      where l.event_id = _event_id and l.is_active;
      _activate := true;
    end if;
    insert into public.seating_layouts (
      id, event_id, name, hall_width_m, hall_length_m, hall_unit, hall_shape,
      is_active
    ) values (
      v_layout_id, _event_id, btrim(_name), v_width, v_length, v_unit, v_shape,
      coalesce(_activate, false)
    );
  else
    if coalesce(_activate, false) then
      update public.seating_layouts l
      set is_active = false, version = l.version + 1
      where l.event_id = _event_id and l.is_active and l.id <> v_layout_id;
    end if;
    update public.seating_layouts l
    set name = btrim(_name), hall_width_m = v_width, hall_length_m = v_length,
      hall_unit = v_unit, hall_shape = v_shape,
      is_active = l.is_active or coalesce(_activate, false),
      version = l.version + 1
    where l.id = v_layout_id;
    delete from public.seating_assignments a where a.layout_id = v_layout_id;
    delete from public.seating_tables t where t.layout_id = v_layout_id;
    delete from public.seating_objects o where o.layout_id = v_layout_id;
  end if;

  insert into public.seating_tables (
    layout_id, id, table_number, name, shape, capacity, x, y, rotation, locked,
    width_m, depth_m, zone, notes
  )
  select v_layout_id, t.id, t."number", coalesce(t.name, ''), t.shape,
    t.capacity, t.x, t.y, t.rotation, coalesce(t.locked, false),
    t."widthMeters", t."depthMeters", t.zone, t.notes
  from jsonb_to_recordset(_plan -> 'tables')
    as t(id uuid, "number" integer, name text, shape text, capacity integer,
      x numeric, y numeric, rotation numeric, locked boolean,
      "widthMeters" numeric, "depthMeters" numeric, zone text, notes text);

  insert into public.seating_objects (
    layout_id, id, kind, label, x, y, width, height, rotation, locked
  )
  select v_layout_id, o.id, o.kind, coalesce(o.label, ''), o.x, o.y,
    o.width, o.height, o.rotation, coalesce(o.locked, false)
  from jsonb_to_recordset(_plan -> 'objects')
    as o(id uuid, kind text, label text, x numeric, y numeric, width numeric,
      height numeric, rotation numeric, locked boolean);

  insert into public.seating_assignments (
    layout_id, id, event_id, table_id, guest_id, member_id, guest_count, seat_number
  )
  select v_layout_id, a.id, _event_id, a."tableId", a."guestId", a."memberId",
    a."count", a."seatNumber"
  from jsonb_to_recordset(_plan -> 'assignments')
    as a(id uuid, "tableId" uuid, "guestId" uuid, "memberId" uuid,
      "count" integer, "seatNumber" integer);

  return query select l.id, l.version
  from public.seating_layouts l where l.id = v_layout_id;
end;
$$;

create or replace function public.activate_seating_layout(
  _layout_id uuid,
  _expected_version bigint
)
returns boolean
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_event_id uuid;
  v_version bigint;
  v_active boolean;
begin
  select l.event_id into v_event_id from public.seating_layouts l where l.id = _layout_id;
  if v_event_id is null then
    raise exception 'SEATING_EDIT_FORBIDDEN' using errcode = '42501';
  end if;
  if (select auth.uid()) is null
     or not private.has_event_capability(v_event_id, 'seating_edit')
     or not private.can_edit_event(v_event_id) then
    raise exception 'SEATING_EDIT_FORBIDDEN' using errcode = '42501';
  end if;
  perform 1 from public.events e where e.id = v_event_id for update;
  select l.version, l.is_active into v_version, v_active
  from public.seating_layouts l where l.id = _layout_id for update;
  if not found then return false; end if;
  if _expected_version is distinct from v_version then
    raise exception 'SEATING_VERSION_CONFLICT' using errcode = '40001';
  end if;
  if v_active then
    return true;
  end if;
  update public.seating_layouts l
  set is_active = false, version = l.version + 1
  where l.event_id = v_event_id and l.is_active;
  update public.seating_layouts l
  set is_active = true, version = l.version + 1
  where l.id = _layout_id;
  return true;
end;
$$;

create or replace function public.delete_seating_layout(
  _layout_id uuid,
  _expected_version bigint
)
returns boolean
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_event_id uuid;
  v_active boolean;
  v_version bigint;
  v_successor uuid;
begin
  select l.event_id into v_event_id from public.seating_layouts l where l.id = _layout_id;
  if v_event_id is null then
    raise exception 'SEATING_EDIT_FORBIDDEN' using errcode = '42501';
  end if;
  if (select auth.uid()) is null
     or not private.has_event_capability(v_event_id, 'seating_edit')
     or not private.can_edit_event(v_event_id) then
    raise exception 'SEATING_EDIT_FORBIDDEN' using errcode = '42501';
  end if;
  perform 1 from public.events e where e.id = v_event_id for update;
  select l.is_active, l.version into v_active, v_version
  from public.seating_layouts l where l.id = _layout_id for update;
  if not found then return false; end if;
  if _expected_version is distinct from v_version then
    raise exception 'SEATING_VERSION_CONFLICT' using errcode = '40001';
  end if;
  select l.id into v_successor
  from public.seating_layouts l
  where l.event_id = v_event_id and l.id <> _layout_id
  order by l.created_at, l.id limit 1;
  if v_successor is null then
    raise exception 'SEATING_LAST_LAYOUT_REQUIRED' using errcode = '22023';
  end if;
  if v_active then
    update public.seating_layouts l set is_active = false
    where l.id = _layout_id;
    update public.seating_layouts l
    set is_active = true, version = l.version + 1
    where l.id = v_successor;
  end if;
  delete from public.seating_layouts l where l.id = _layout_id;
  return true;
end;
$$;

revoke all on function public.list_seating_layouts(uuid) from public, anon, authenticated;
revoke all on function public.save_seating_layout(uuid, uuid, bigint, text, jsonb, boolean)
  from public, anon, authenticated;
revoke all on function public.activate_seating_layout(uuid, bigint) from public, anon, authenticated;
revoke all on function public.delete_seating_layout(uuid, bigint) from public, anon, authenticated;
grant execute on function public.list_seating_layouts(uuid) to authenticated, service_role;
grant execute on function public.save_seating_layout(uuid, uuid, bigint, text, jsonb, boolean)
  to authenticated, service_role;
grant execute on function public.activate_seating_layout(uuid, bigint) to authenticated, service_role;
grant execute on function public.delete_seating_layout(uuid, bigint) to authenticated, service_role;
