-- list_workspace_tasks returns NULL for hidden links. A role can change before
-- the next write, without changing the task version. Only explicit choices
-- replace or clear links. Keep save_workspace_task for creation and old clients.
create function private.edit_workspace_task(
  _event_id uuid, _task_id uuid, _expected_version bigint, _title text, _due_date date,
  _priority text, _status text, _category text, _assignee_user_id uuid,
  _change_vendor boolean, _vendor_id uuid, _change_payment boolean, _payment_id uuid
)
returns table (id uuid, version bigint)
language plpgsql security definer
set search_path = pg_catalog
as $$
begin
  if auth.uid() is null
     or private.has_event_capability(_event_id, 'tasks_edit') is not true
     or private.can_edit_event(_event_id) is not true then
    raise exception 'TASK_EDIT_FORBIDDEN' using errcode = '42501';
  end if;
  if _change_vendor is null or _change_payment is null
     or (not _change_vendor and _vendor_id is not null)
     or (not _change_payment and _payment_id is not null) then
    raise exception 'TASK_LINK_INTENT_REQUIRED' using errcode = '22023';
  end if;
  if _change_vendor and private.has_event_capability(_event_id, 'vendors_view') is not true then
    raise exception 'TASK_VENDOR_LINK_FORBIDDEN' using errcode = '42501';
  end if;
  if _change_payment and (
    private.has_event_capability(_event_id, 'payments_view') is not true
    or private.is_premium_event(_event_id) is not true
  ) then
    raise exception 'TASK_PAYMENT_LINK_FORBIDDEN' using errcode = '42501';
  end if;

  -- The existing task trigger validates workspace membership and FK scope,
  -- advances the version and leaves the template key immutable.
  return query
    update public.workspace_tasks as t
      set title = btrim(_title), due_date = _due_date, priority = _priority,
          status = _status, category = btrim(_category), assignee_user_id = _assignee_user_id,
          vendor_id = case when _change_vendor then _vendor_id else t.vendor_id end,
          payment_id = case when _change_payment then _payment_id else t.payment_id end
    where t.event_id = _event_id and t.id = _task_id and t.version = _expected_version
    returning t.id, t.version;
  if not found then
    raise exception 'TASK_VERSION_CONFLICT' using errcode = 'PT409';
  end if;
end;
$$;

revoke all on function private.edit_workspace_task(uuid, uuid, bigint, text, date, text, text, text, uuid, boolean, uuid, boolean, uuid)
  from public, anon, authenticated, service_role;
grant execute on function private.edit_workspace_task(uuid, uuid, bigint, text, date, text, text, text, uuid, boolean, uuid, boolean, uuid)
  to authenticated;

create function public.edit_workspace_task(
  _event_id uuid, _task_id uuid, _expected_version bigint, _title text, _due_date date,
  _priority text, _status text, _category text, _assignee_user_id uuid,
  _change_vendor boolean, _vendor_id uuid, _change_payment boolean, _payment_id uuid
)
returns table (id uuid, version bigint)
language sql security invoker
set search_path = pg_catalog
as $$
  select * from private.edit_workspace_task(
    _event_id, _task_id, _expected_version, _title, _due_date, _priority, _status,
    _category, _assignee_user_id, _change_vendor, _vendor_id, _change_payment, _payment_id
  );
$$;

revoke all on function public.edit_workspace_task(uuid, uuid, bigint, text, date, text, text, text, uuid, boolean, uuid, boolean, uuid)
  from public, anon, authenticated, service_role;
grant execute on function public.edit_workspace_task(uuid, uuid, bigint, text, date, text, text, text, uuid, boolean, uuid, boolean, uuid)
  to authenticated;
