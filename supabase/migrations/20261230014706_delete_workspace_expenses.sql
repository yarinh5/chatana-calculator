set local lock_timeout = '1s';
set local statement_timeout = '10s';

-- One confirmation covers exactly the displayed rows, never a later addition.
-- This RPC uses the caller's existing grants and policies throughout.
create function public.delete_workspace_expenses(
  _event_id uuid,
  _expenses jsonb,
  _payments jsonb
) returns integer
language plpgsql
security invoker
set search_path = pg_catalog, pg_temp
as $$
declare
  ids uuid[];
  expected integer;
  affected integer;
begin
  if auth.uid() is null or not coalesce(
    private.can_edit_event(_event_id)
    and private.has_event_capability(_event_id, 'expenses_edit')
    and private.has_event_capability(_event_id, 'expenses_view')
    and private.has_event_capability(_event_id, 'payments_view')
    and private.has_event_capability(_event_id, 'budget_view'), false
  ) then
    raise exception 'EXPENSE_DELETE_DENIED' using errcode = '42501';
  end if;

  if jsonb_typeof(_expenses) is distinct from 'array'
     or jsonb_typeof(_payments) is distinct from 'array' then
    raise exception 'INVALID_EXPENSE_SNAPSHOT' using errcode = '22023';
  end if;
  expected := jsonb_array_length(_expenses);
  select array_agg(distinct x.id) into ids
    from jsonb_to_recordset(_expenses) as x(id uuid) where x.id is not null;
  if expected = 0 or cardinality(ids) is distinct from expected then
    raise exception 'INVALID_EXPENSE_SNAPSHOT' using errcode = '22023';
  end if;

  -- Parent locks serialize competing deletes and FK inserts. Read dependent
  -- rows in subsequent statements so a committed insert is included.
  perform e.id from public.expenses e
    where e.event_id = _event_id and e.id = any(ids)
    order by e.id for update;
  get diagnostics affected = row_count;
  if affected <> expected then
    raise exception 'EXPENSE_LIST_CHANGED' using errcode = 'PT409';
  end if;

  if exists (select 1 from public.expense_payments p where p.expense_id = any(ids))
     and not coalesce(private.has_event_capability(_event_id, 'payments_edit')
                      and private.is_premium_event(_event_id), false) then
    raise exception 'EXPENSE_DELETE_DENIED' using errcode = '42501';
  end if;
  if exists (select 1 from public.expense_budget_targets t where t.expense_id = any(ids))
     and not coalesce(private.has_event_capability(_event_id, 'budget_edit'), false) then
    raise exception 'EXPENSE_DELETE_DENIED' using errcode = '42501';
  end if;

  perform t.expense_id from public.expense_budget_targets t
    where t.expense_id = any(ids) order by t.expense_id for update;
  perform p.id from public.expense_payments p
    where p.expense_id = any(ids) order by p.id for update;

  if exists (
    select 1 from jsonb_to_recordset(_expenses)
      as x(id uuid, updated_at timestamptz, target_version bigint, target_updated_at timestamptz)
      join public.expenses e on e.id = x.id
      left join public.expense_budget_targets t on t.expense_id = e.id
    where e.updated_at is distinct from x.updated_at
       or t.version is distinct from x.target_version
       or t.updated_at is distinct from x.target_updated_at
  ) then
    raise exception 'EXPENSE_LIST_CHANGED' using errcode = 'PT409';
  end if;

  -- Match both ways. A duplicate, omitted or extra payment must fail closed.
  if exists (
    (select p.id, p.expense_id, p.updated_at from public.expense_payments p
      where p.expense_id = any(ids))
    except all
    (select x.id, x.expense_id, x.updated_at from jsonb_to_recordset(_payments)
      as x(id uuid, expense_id uuid, updated_at timestamptz))
  ) or jsonb_array_length(_payments) <> (
    select count(*) from public.expense_payments p where p.expense_id = any(ids)
  ) then
    raise exception 'EXPENSE_LIST_CHANGED' using errcode = 'PT409';
  end if;

  delete from public.expenses e where e.event_id = _event_id and e.id = any(ids);
  get diagnostics affected = row_count;
  if affected <> expected then
    raise exception 'EXPENSE_LIST_CHANGED' using errcode = 'PT409';
  end if;
  return affected;
end;
$$;

revoke all on function public.delete_workspace_expenses(uuid,jsonb,jsonb)
  from public, anon, authenticated;
grant execute on function public.delete_workspace_expenses(uuid,jsonb,jsonb)
  to authenticated;

-- Older app versions can still issue DELETE directly. Do not allow the
-- foreign key cascade to remove a payment that the actor cannot delete.
create function private.guard_paid_expense_removal()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog
as $$
begin
  if exists (select 1 from public.expense_payments p where p.expense_id = old.id)
     and exists (select 1 from public.events e where e.id = old.event_id)
     and not (
       auth.uid() is null and
       coalesce(nullif(current_setting('role', true), 'none'), session_user::text)
         in ('service_role', 'postgres', 'supabase_admin')
     ) and (
       auth.uid() is null
       or private.has_event_capability(old.event_id, 'payments_edit') is not true
       or private.can_edit_event(old.event_id) is not true
       or private.is_premium_event(old.event_id) is not true
     ) then
    raise exception 'EXPENSE_DELETE_DENIED' using errcode = '42501';
  end if;
  return old;
end;
$$;

revoke all on function private.guard_paid_expense_removal()
  from public, anon, authenticated, service_role;

create trigger guard_paid_expense_removal
before delete on public.expenses
for each row execute function private.guard_paid_expense_removal();
