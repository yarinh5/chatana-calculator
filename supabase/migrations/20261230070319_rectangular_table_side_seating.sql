-- The four local sides are ordered clockwise before rotating the table.
-- A NULL distribution keeps the original perimeter-based numbering.
set local lock_timeout = '1s';
set local statement_timeout = '10s';

create function private.valid_seat_distribution(_sides jsonb, _capacity integer)
returns boolean
language sql immutable strict security invoker set search_path = pg_catalog
as $$
  select case when jsonb_typeof(_sides) <> 'object' then false else (
    select count(*) = 4
       and bool_and(side in ('top','right','bottom','left'))
       and count(places) = 4
       and bool_and(places >= 0 and places = trunc(places))
       and sum(places) = _capacity
    from (
      select key as side,
             case when jsonb_typeof(value) = 'number' then value::numeric end as places
      from jsonb_each(_sides)
    ) counts
  ) end;
$$;
revoke all on function private.valid_seat_distribution(jsonb,integer) from public,anon,authenticated;
grant execute on function private.valid_seat_distribution(jsonb,integer) to service_role;

alter table public.seating_tables
  add column seats_by_side jsonb,
  add constraint seating_table_side_counts check (
    seats_by_side is null or
    (shape = 'rectangle' and private.valid_seat_distribution(seats_by_side, capacity) is true)
  );

-- Keep both capability checks, the event lock, version checks and background handling.
-- Abort if the existing functions no longer have the expected insertion points.
do $migration$
declare
  writer text := replace(pg_get_functiondef(
    'public.save_seating_layout(uuid,uuid,bigint,text,jsonb,boolean)'::regprocedure), chr(13), '');
  reader text := pg_get_functiondef('public.list_seating_layouts(uuid)'::regprocedure);
  read_anchor text := $read$'zone', t.zone, 'notes', t.notes$read$;
  before_delete text := '    delete from public.seating_tables t where t.layout_id = v_layout_id;';
  insertion text := $old$    width_m, depth_m, zone, notes
  )
  select v_layout_id, t.id, t."number", coalesce(t.name, ''), t.shape,
    t.capacity, t.x, t.y, t.rotation, coalesce(t.locked, false),
    t."widthMeters", t."depthMeters", t.zone, t.notes
  from jsonb_to_recordset(_plan -> 'tables')
    as t(id uuid, "number" integer, name text, shape text, capacity integer,
      x numeric, y numeric, rotation numeric, locked boolean,
      "widthMeters" numeric, "depthMeters" numeric, zone text, notes text);$old$;
begin
  insertion := replace(insertion, chr(13), '');
  if length(writer) - length(replace(writer, before_delete, '')) <> length(before_delete)
     or length(writer) - length(replace(writer, insertion, '')) <> length(insertion)
     or length(reader) - length(replace(reader, read_anchor, '')) <> length(read_anchor)
     or position('SEATING_VERSION_CONFLICT' in writer) = 0
     or position('SEATING_EDIT_FORBIDDEN' in writer) = 0
     or position('private.save_seating_background' in writer) = 0
     or position('SEATING_VIEW_FORBIDDEN' in reader) = 0 then
    raise exception 'SEATING_SIDE_DEFINITION_DRIFT';
  end if;

  writer := replace(writer, before_delete, $legacy$
    -- Preserve a previous layout's custom distribution only for that same table.
    -- Omission means an old client. Explicit JSON null restores automatic placement.
    -- A conflicting legacy resize will fail the constraint rather than lose the layout.
    if exists (select 1 from public.seating_tables st
               where st.layout_id = v_layout_id and st.seats_by_side is not null) then
      _plan := jsonb_set(_plan, '{tables}', coalesce((
        select jsonb_agg(case when item ? 'seatsBySide' or st.seats_by_side is null then item
                    else item || jsonb_build_object('seatsBySide', st.seats_by_side) end order by ord)
        from jsonb_array_elements(_plan -> 'tables') with ordinality as incoming(item, ord)
        left join public.seating_tables st on st.layout_id = v_layout_id
          and st.id = (item ->> 'id')::uuid
      ), '[]'::jsonb));
    end if;
$legacy$ || before_delete);
  writer := replace(writer, insertion, $new$    width_m, depth_m, zone, notes, seats_by_side
  )
  select v_layout_id, t.id, t."number", coalesce(t.name, ''), t.shape,
    t.capacity, t.x, t.y, t.rotation, coalesce(t.locked, false),
    t."widthMeters", t."depthMeters", t.zone, t.notes, t."seatsBySide"
  from jsonb_to_recordset(_plan -> 'tables')
    as t(id uuid, "number" integer, name text, shape text, capacity integer,
      x numeric, y numeric, rotation numeric, locked boolean,
      "widthMeters" numeric, "depthMeters" numeric, zone text, notes text, "seatsBySide" jsonb);$new$);
  execute writer;
  execute replace(reader, read_anchor, read_anchor || $read$, 'seatsBySide', t.seats_by_side$read$);
end;
$migration$;
