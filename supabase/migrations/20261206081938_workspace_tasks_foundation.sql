-- Persist the existing WeddingTask contract without changing subscriptions.
-- The task table is RPC-only because link identifiers must be masked by capability.

insert into private.workspace_role_capabilities (role, capability)
values
  ('editor', 'tasks_view'), ('editor', 'tasks_edit'),
  ('viewer', 'tasks_view'),
  ('event_manager', 'tasks_view'), ('event_manager', 'tasks_edit')
on conflict do nothing;

create table public.workspace_tasks (
  id uuid primary key,
  event_id uuid not null references public.events (id) on delete cascade,
  template_key text,
  title text not null,
  due_date date,
  priority text not null default 'medium',
  status text not null default 'todo',
  category text not null default 'כללי',
  assignee_user_id uuid references public.profiles (id) on delete set null,
  vendor_id uuid references public.vendors (id) on delete set null,
  payment_id uuid references public.expense_payments (id) on delete set null,
  version bigint not null default 1,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint workspace_tasks_title_length check (char_length(btrim(title)) between 1 and 200),
  constraint workspace_tasks_category_length check (char_length(btrim(category)) between 1 and 80),
  constraint workspace_tasks_template_key_length check (
    template_key is null or char_length(btrim(template_key)) between 1 and 80
  ),
  constraint workspace_tasks_priority_check check (priority in ('low', 'medium', 'high')),
  constraint workspace_tasks_status_check check (status in ('todo', 'in_progress', 'done')),
  constraint workspace_tasks_version_check check (version > 0)
);

create index workspace_tasks_event_id_id_idx on public.workspace_tasks (event_id, id);
create index workspace_tasks_assignee_idx on public.workspace_tasks (assignee_user_id);
create index workspace_tasks_vendor_idx on public.workspace_tasks (vendor_id);
create index workspace_tasks_payment_idx on public.workspace_tasks (payment_id);
create unique index workspace_tasks_template_key_uq
  on public.workspace_tasks (event_id, template_key) where template_key is not null;
-- Match the current draft's duplicate-title/date rule, including two undated tasks.
create unique index workspace_tasks_title_due_uq on public.workspace_tasks (
  event_id,
  lower(regexp_replace(btrim(title), '[[:space:]]+', ' ', 'g')),
  due_date
) nulls not distinct;

create or replace function private.enforce_workspace_task_links()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
begin
  if tg_op = 'UPDATE' then
    if new.id is distinct from old.id or new.event_id is distinct from old.event_id then
      raise exception 'TASK_ID_OR_EVENT_IMMUTABLE' using errcode = '22023';
    end if;
    if new.template_key is distinct from old.template_key then
      raise exception 'TASK_TEMPLATE_KEY_IMMUTABLE' using errcode = '22023';
    end if;
    new.version := old.version + 1;
  end if;

  if new.assignee_user_id is not null
     and (tg_op = 'INSERT' or new.assignee_user_id is distinct from old.assignee_user_id) then
    -- Lock the profile and membership until commit so a concurrent suspension
    -- or removal cannot race past the cleanup triggers below.
    perform 1 from public.profiles p
    where p.id = new.assignee_user_id and p.is_active
    for share;
    if not found then
      raise exception 'TASK_ASSIGNEE_OUTSIDE_WORKSPACE' using errcode = '22023';
    end if;
    perform 1 from public.events e
    where e.id = new.event_id and e.owner_id = new.assignee_user_id;
    if not found then
      perform 1 from public.event_members em
      where em.event_id = new.event_id and em.user_id = new.assignee_user_id
      for key share;
      if not found then
        raise exception 'TASK_ASSIGNEE_OUTSIDE_WORKSPACE' using errcode = '22023';
      end if;
    end if;
  end if;

  if new.vendor_id is not null
     and (tg_op = 'INSERT' or new.vendor_id is distinct from old.vendor_id)
     and not exists (
       select 1 from public.vendors v
       where v.id = new.vendor_id and v.event_id = new.event_id
     ) then
    raise exception 'TASK_VENDOR_OUTSIDE_WORKSPACE' using errcode = '22023';
  end if;

  if new.payment_id is not null
     and (tg_op = 'INSERT' or new.payment_id is distinct from old.payment_id)
     and not exists (
       select 1 from public.expense_payments ep
       join public.expenses ex on ex.id = ep.expense_id
       where ep.id = new.payment_id and ex.event_id = new.event_id
     ) then
    raise exception 'TASK_PAYMENT_OUTSIDE_WORKSPACE' using errcode = '22023';
  end if;

  new.updated_at := now();
  return new;
end;
$$;

revoke all on function private.enforce_workspace_task_links() from public, anon, authenticated;
create trigger workspace_tasks_enforce_links
before insert or update on public.workspace_tasks
for each row execute function private.enforce_workspace_task_links();

-- An assignment must not outlive workspace membership or an active profile.
create or replace function private.clear_workspace_task_assignee_on_member_removal()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
begin
  -- The event and its tasks are being cascaded away in this case.
  if exists (select 1 from public.events e where e.id = old.event_id) then
    update public.workspace_tasks t
    set assignee_user_id = null
    where t.event_id = old.event_id and t.assignee_user_id = old.user_id;
  end if;
  return old;
end;
$$;

revoke all on function private.clear_workspace_task_assignee_on_member_removal()
  from public, anon, authenticated;
create trigger workspace_tasks_clear_removed_member
after delete on public.event_members
for each row execute function private.clear_workspace_task_assignee_on_member_removal();

create or replace function private.clear_workspace_task_assignee_on_profile_suspension()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
begin
  if old.is_active and not new.is_active then
    update public.workspace_tasks t
    set assignee_user_id = null
    where t.assignee_user_id = new.id;
  end if;
  return new;
end;
$$;

revoke all on function private.clear_workspace_task_assignee_on_profile_suspension()
  from public, anon, authenticated;
create trigger workspace_tasks_clear_suspended_profile
after update of is_active on public.profiles
for each row execute function private.clear_workspace_task_assignee_on_profile_suspension();

alter table public.workspace_tasks enable row level security;
revoke all on public.workspace_tasks from public, anon, authenticated;
grant select, insert, update, delete on public.workspace_tasks to service_role;

create or replace function public.list_workspace_tasks(_event_id uuid)
returns table (
  id uuid,
  event_id uuid,
  template_key text,
  title text,
  due_date date,
  priority text,
  status text,
  category text,
  assignee_user_id uuid,
  vendor_id uuid,
  payment_id uuid,
  version bigint,
  created_at timestamptz,
  updated_at timestamptz
)
language plpgsql
stable
security definer
set search_path = pg_catalog, public
as $$
declare
  v_vendor_visible boolean;
  v_payment_visible boolean;
begin
  if (select auth.uid()) is null
     or not private.has_event_capability(_event_id, 'tasks_view') then
    raise exception 'TASK_VIEW_FORBIDDEN' using errcode = '42501';
  end if;
  v_vendor_visible := private.has_event_capability(_event_id, 'vendors_view');
  v_payment_visible := private.has_event_capability(_event_id, 'payments_view')
                       and private.is_premium_event(_event_id);

  return query
  select t.id, t.event_id, t.template_key, t.title, t.due_date,
         t.priority, t.status, t.category, t.assignee_user_id,
         case when v_vendor_visible then t.vendor_id else null::uuid end,
         case when v_payment_visible then t.payment_id else null::uuid end,
         t.version, t.created_at, t.updated_at
  from public.workspace_tasks t
  where t.event_id = _event_id
  order by t.id;
end;
$$;

create or replace function public.save_workspace_task(
  _event_id uuid,
  _task_id uuid,
  _expected_version bigint,
  _title text,
  _due_date date,
  _priority text,
  _status text,
  _category text,
  _template_key text,
  _assignee_user_id uuid,
  _vendor_id uuid,
  _payment_id uuid
)
returns table (id uuid, version bigint)
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_current public.workspace_tasks%rowtype;
  v_vendor_visible boolean;
  v_payment_visible boolean;
begin
  if (select auth.uid()) is null
     or not private.has_event_capability(_event_id, 'tasks_edit')
     or not private.can_edit_event(_event_id) then
    raise exception 'TASK_EDIT_FORBIDDEN' using errcode = '42501';
  end if;
  if _task_id is null then
    raise exception 'TASK_ID_REQUIRED' using errcode = '22023';
  end if;
  v_vendor_visible := private.has_event_capability(_event_id, 'vendors_view');
  v_payment_visible := private.has_event_capability(_event_id, 'payments_view')
                       and private.is_premium_event(_event_id);

  if _expected_version is null then
    if exists (select 1 from public.workspace_tasks t where t.id = _task_id) then
      raise exception 'TASK_ALREADY_EXISTS' using errcode = '23505';
    end if;
    if _vendor_id is not null and not v_vendor_visible then
      raise exception 'TASK_VENDOR_LINK_FORBIDDEN' using errcode = '42501';
    end if;
    if _payment_id is not null and not v_payment_visible then
      raise exception 'TASK_PAYMENT_LINK_FORBIDDEN' using errcode = '42501';
    end if;
    insert into public.workspace_tasks (
      id, event_id, template_key, title, due_date, priority, status, category,
      assignee_user_id, vendor_id, payment_id
    ) values (
      _task_id, _event_id, nullif(btrim(_template_key), ''), btrim(_title),
      _due_date, _priority, _status, btrim(_category),
      _assignee_user_id, _vendor_id, _payment_id
    );
  else
    select t.* into v_current
    from public.workspace_tasks t
    where t.id = _task_id and t.event_id = _event_id
    for update;
    if not found then
      raise exception 'TASK_NOT_FOUND' using errcode = '22023';
    end if;
    if _expected_version is distinct from v_current.version then
      raise exception 'TASK_VERSION_CONFLICT' using errcode = '40001';
    end if;
    if nullif(btrim(_template_key), '') is distinct from v_current.template_key then
      raise exception 'TASK_TEMPLATE_KEY_IMMUTABLE' using errcode = '22023';
    end if;

    if not v_vendor_visible then
      if _vendor_id is not null then
        raise exception 'TASK_VENDOR_LINK_FORBIDDEN' using errcode = '42501';
      end if;
      _vendor_id := v_current.vendor_id;
    end if;
    if not v_payment_visible then
      if _payment_id is not null then
        raise exception 'TASK_PAYMENT_LINK_FORBIDDEN' using errcode = '42501';
      end if;
      _payment_id := v_current.payment_id;
    end if;

    update public.workspace_tasks t
    set title = btrim(_title), due_date = _due_date, priority = _priority,
        status = _status, category = btrim(_category),
        assignee_user_id = _assignee_user_id,
        vendor_id = _vendor_id, payment_id = _payment_id
    where t.id = _task_id and t.event_id = _event_id;
  end if;

  return query
  select t.id, t.version from public.workspace_tasks t
  where t.id = _task_id and t.event_id = _event_id;
end;
$$;

create or replace function public.set_workspace_task_status(
  _event_id uuid,
  _task_id uuid,
  _expected_version bigint,
  _status text
)
returns table (id uuid, version bigint)
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_version bigint;
begin
  if (select auth.uid()) is null
     or not private.has_event_capability(_event_id, 'tasks_edit')
     or not private.can_edit_event(_event_id) then
    raise exception 'TASK_EDIT_FORBIDDEN' using errcode = '42501';
  end if;
  select t.version into v_version
  from public.workspace_tasks t
  where t.id = _task_id and t.event_id = _event_id
  for update;
  if not found then
    raise exception 'TASK_NOT_FOUND' using errcode = '22023';
  end if;
  if _expected_version is distinct from v_version then
    raise exception 'TASK_VERSION_CONFLICT' using errcode = '40001';
  end if;
  update public.workspace_tasks t
  set status = _status
  where t.id = _task_id and t.event_id = _event_id;
  return query
  select t.id, t.version from public.workspace_tasks t
  where t.id = _task_id and t.event_id = _event_id;
end;
$$;

create or replace function public.delete_workspace_task(
  _event_id uuid,
  _task_id uuid,
  _expected_version bigint
)
returns boolean
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_version bigint;
begin
  if (select auth.uid()) is null
     or not private.has_event_capability(_event_id, 'tasks_edit')
     or not private.can_edit_event(_event_id) then
    raise exception 'TASK_EDIT_FORBIDDEN' using errcode = '42501';
  end if;
  select t.version into v_version
  from public.workspace_tasks t
  where t.id = _task_id and t.event_id = _event_id
  for update;
  if not found then return false; end if;
  if _expected_version is distinct from v_version then
    raise exception 'TASK_VERSION_CONFLICT' using errcode = '40001';
  end if;
  delete from public.workspace_tasks t
  where t.id = _task_id and t.event_id = _event_id;
  return found;
end;
$$;

revoke all on function public.list_workspace_tasks(uuid) from public, anon, authenticated;
revoke all on function public.save_workspace_task(uuid, uuid, bigint, text, date, text, text, text, text, uuid, uuid, uuid)
  from public, anon, authenticated;
revoke all on function public.set_workspace_task_status(uuid, uuid, bigint, text)
  from public, anon, authenticated;
revoke all on function public.delete_workspace_task(uuid, uuid, bigint)
  from public, anon, authenticated;
grant execute on function public.list_workspace_tasks(uuid) to authenticated, service_role;
grant execute on function public.save_workspace_task(uuid, uuid, bigint, text, date, text, text, text, text, uuid, uuid, uuid)
  to authenticated, service_role;
grant execute on function public.set_workspace_task_status(uuid, uuid, bigint, text)
  to authenticated, service_role;
grant execute on function public.delete_workspace_task(uuid, uuid, bigint)
  to authenticated, service_role;
