-- Evaluate the three event permissions once per request. Keep the existing
-- signature, owner and grants. Do not create a function with default grants.
do $check$
begin
  if to_regprocedure('public.list_workspace_guests(uuid)') is null then
    raise exception 'Existing list_workspace_guests(uuid) required';
  end if;
  if has_function_privilege('anon', 'public.list_workspace_guests(uuid)', 'EXECUTE')
     or not has_function_privilege('authenticated', 'public.list_workspace_guests(uuid)', 'EXECUTE')
     or not has_function_privilege('service_role', 'public.list_workspace_guests(uuid)', 'EXECUTE') then
    raise exception 'Unexpected list_workspace_guests permissions';
  end if;
end
$check$;

create or replace function public.list_workspace_guests(_event_id uuid)
returns table (
  id uuid,
  event_id uuid,
  full_name text,
  group_size integer,
  phone text,
  email text,
  notes text,
  side text,
  arrived boolean,
  arrived_count integer,
  gift_amount numeric,
  payment_method text,
  created_at timestamptz,
  updated_at timestamptz,
  group_category text,
  relationship text,
  needs_transport boolean,
  pickup_location text,
  can_view_gifts boolean,
  can_view_attendance boolean
)
language sql
stable
security definer
set search_path = pg_catalog, public
as $$
  -- Capabilities depend on the caller and the event, not on the invitation group.
  with permissions as materialized (
    select
      private.has_event_capability(_event_id, 'guests_view') as guests,
      private.has_event_capability(_event_id, 'gifts_view') as gifts,
      private.has_event_capability(_event_id, 'wedding_day_view') as attendance
  )
  select
    g.id,
    g.event_id,
    g.full_name,
    g.group_size,
    g.phone,
    g.email,
    g.notes,
    g.side,
    case when p.attendance then g.arrived else null end,
    case when p.attendance then g.arrived_count else null end,
    case when p.gifts then g.gift_amount else null end,
    case when p.gifts then g.payment_method else null end,
    g.created_at,
    g.updated_at,
    g.group_category,
    g.relationship,
    g.needs_transport,
    g.pickup_location,
    p.gifts as can_view_gifts,
    p.attendance as can_view_attendance
  from public.guests g
  cross join permissions p
  where g.event_id = _event_id
    and p.guests
  order by g.full_name, g.created_at, g.id
$$;
