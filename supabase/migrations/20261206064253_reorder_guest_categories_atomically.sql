-- A category order is one workspace decision, not a series of partial writes.
create function public.reorder_guest_categories(_event_id uuid, _ordered_ids uuid[])
returns integer
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  category_count integer;
begin
  if not private.owns_event(_event_id) or not private.can_edit_event(_event_id) then
    raise exception 'ACCESS_DENIED';
  end if;

  -- This lock also serializes with category creation's event FK check.
  perform 1 from public.events e where e.id = _event_id for update;
  if not found then raise exception 'EVENT_NOT_FOUND'; end if;

  select count(*) into category_count
  from public.guest_categories c where c.event_id = _event_id;

  if _ordered_ids is null
     or cardinality(_ordered_ids) <> category_count
     or (select count(distinct entry.id) from unnest(_ordered_ids) entry(id)) <> category_count
     or (select count(*) from unnest(_ordered_ids) entry(id)
         join public.guest_categories c on c.id = entry.id and c.event_id = _event_id) <> category_count
  then
    raise exception 'CATEGORY_ORDER_MISMATCH';
  end if;

  update public.guest_categories c
  set sort_order = ordered.ordinality - 1
  from unnest(_ordered_ids) with ordinality as ordered(id, ordinality)
  where c.event_id = _event_id and c.id = ordered.id;

  return category_count;
end;
$$;

revoke all on function public.reorder_guest_categories(uuid, uuid[]) from public, anon;
grant execute on function public.reorder_guest_categories(uuid, uuid[]) to authenticated, service_role;
