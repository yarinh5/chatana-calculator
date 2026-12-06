-- Preserve the existing guests.group_category text contract for older clients.
-- The registry stores workspace-owned display metadata and is reconciled from
-- existing values before any new constraint is considered.
create table public.guest_categories (
  id uuid primary key default gen_random_uuid(),
  event_id uuid not null references public.events(id) on delete cascade,
  name text not null,
  color text not null default '#e11d48',
  sort_order integer not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint guest_categories_name_valid check (
    name = btrim(name) and char_length(name) between 1 and 60
  ),
  constraint guest_categories_color_valid check (color ~ '^#[0-9a-fA-F]{6}$'),
  constraint guest_categories_position_valid check (sort_order >= 0),
  constraint guest_categories_event_name_key unique (event_id, name)
);

create unique index guest_categories_event_name_ci_idx
  on public.guest_categories (event_id, lower(name));
create index guest_categories_event_order_idx
  on public.guest_categories (event_id, sort_order, id);

insert into public.guest_categories (event_id, name, sort_order)
select event_id, name,
       row_number() over (partition by event_id order by lower(name), name) - 1
from (
  select distinct event_id, btrim(group_category) as name
  from public.guests
  where nullif(btrim(group_category), '') is not null
) existing;

create trigger update_guest_categories_updated_at
before update on public.guest_categories
for each row execute function public.update_updated_at_column();

alter table public.guest_categories enable row level security;

revoke all on table public.guest_categories from public, anon, authenticated;
grant select, insert, update (color, sort_order) on table public.guest_categories to authenticated;
grant all on table public.guest_categories to service_role;

create policy guest_categories_select on public.guest_categories
for select to authenticated
using (private.has_event_capability(event_id, 'guests_view'));

create policy guest_categories_insert on public.guest_categories
for insert to authenticated
with check (private.owns_event(event_id) and private.can_edit_event(event_id));

create policy guest_categories_update on public.guest_categories
for update to authenticated
using (private.owns_event(event_id) and private.can_edit_event(event_id))
with check (private.owns_event(event_id) and private.can_edit_event(event_id));

-- Rename and delete must update legacy guest labels in the same transaction.
create function public.rename_guest_category(_category_id uuid, _name text)
returns table (id uuid, event_id uuid, name text, color text, sort_order integer)
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  target public.guest_categories%rowtype;
  next_name text := btrim(_name);
begin
  select c.* into target from public.guest_categories c
  where c.id = _category_id for update;
  if not found or not private.owns_event(target.event_id)
     or not private.can_edit_event(target.event_id) then
    raise exception 'ACCESS_DENIED';
  end if;
  if next_name is null or char_length(next_name) not between 1 and 60 then
    raise exception 'INVALID_CATEGORY_NAME';
  end if;
  if next_name <> target.name then
    update public.guest_categories c set name = next_name where c.id = target.id;
    update public.guests g set group_category = next_name
    where g.event_id = target.event_id and g.group_category = target.name;
  end if;
  return query
    select c.id, c.event_id, c.name, c.color, c.sort_order
    from public.guest_categories c where c.id = target.id;
end;
$$;

create function public.delete_guest_category(_category_id uuid)
returns integer
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  target public.guest_categories%rowtype;
  unassigned integer;
begin
  select c.* into target from public.guest_categories c
  where c.id = _category_id for update;
  if not found or not private.owns_event(target.event_id)
     or not private.can_edit_event(target.event_id) then
    raise exception 'ACCESS_DENIED';
  end if;
  update public.guests g set group_category = null
  where g.event_id = target.event_id and g.group_category = target.name;
  get diagnostics unassigned = row_count;
  delete from public.guest_categories c where c.id = target.id;
  return unassigned;
end;
$$;

revoke all on function public.rename_guest_category(uuid, text) from public, anon;
revoke all on function public.delete_guest_category(uuid) from public, anon;
grant execute on function public.rename_guest_category(uuid, text) to authenticated, service_role;
grant execute on function public.delete_guest_category(uuid) to authenticated, service_role;
