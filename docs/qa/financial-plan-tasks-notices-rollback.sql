-- Run as one transaction, first locally and then only on verified Wedding.
-- The three active, non-admin profile IDs are for workspace FK references and
-- SET LOCAL sub only. Never edit existing events, profiles, roles or auth rows.
begin;
set local lock_timeout = '1s';
set local statement_timeout = '10s';

do $test$
declare
  actors uuid[];
  eid uuid := gen_random_uuid();
  label text := 'qa-wedding-163-' || eid;
  manager uuid;
  supplier uuid;
  cost uuid;
  payment uuid;
  task uuid := gen_random_uuid();
  gid uuid;
  today date := (statement_timestamp() at time zone 'Asia/Jerusalem')::date;
  item record;
begin
  select array(select p.id from public.profiles p where p.is_active
    and not exists(select from public.user_roles r where r.user_id=p.id and r.role='admin')
    order by p.id limit 3) into actors;
  if cardinality(actors) <> 3 then raise exception 'Three non-admin test actors required'; end if;

  -- Undo the fixture inside the DO block as well as rolling back the outer transaction.
  begin
    insert into public.events(id, owner_id, event_name) values(eid, actors[1], label);
    insert into public.subscriptions(event_id) values(eid);
    insert into public.event_members(event_id, user_id, role, invited_by)
      values(eid, actors[2], 'event_manager', actors[1]) returning id into manager;
    insert into public.event_members(event_id, user_id, role, invited_by)
      values(eid, actors[3], 'viewer', actors[1]);

    set local role authenticated;
    perform set_config('request.jwt.claim.sub', actors[1]::text, true);
    if current_user <> 'authenticated' or auth.uid() is distinct from actors[1] then
      raise exception 'Owner context missing';
    end if;

    -- An explicit zero is a plan. A stale update must leave both targets and actual cost intact.
    insert into public.vendors(event_id, business_name, category) values(eid, label, 'QA')
      returning id into supplier;
    insert into public.expenses(event_id, name, category, price, vendor_id)
      values(eid, label, 'QA', 1200.25, supplier) returning id into cost;
    insert into public.event_budget_plans(event_id, amount) values(eid, 0);
    insert into public.expense_budget_targets(expense_id, amount) values(cost, 950.25);
    update public.event_budget_plans set amount=1500 where event_id=eid and version=1 and amount=0;
    if not found then raise exception 'Missing zero event plan'; end if;
    update public.expense_budget_targets set amount=1100.50 where expense_id=cost and version=1;
    if not found then raise exception 'Expense target edit failed'; end if;
    update public.event_budget_plans set amount=1 where event_id=eid and version=1;
    if found then raise exception 'Stale plan changed'; end if;
    update public.expense_budget_targets set amount=1 where expense_id=cost and version=1;
    if found then raise exception 'Stale target changed'; end if;
    begin
      update public.expense_budget_targets set amount=1.001 where expense_id=cost;
      raise exception 'Fractional agora allowed';
    exception when check_violation then null;
    end;

    -- Gifts are available on Trial. Neither pending nor future amounts are cash today.
    select id into strict gid from public.create_workspace_guest(
      _event_id => eid, _full_name => label, _group_size => 3);
    perform public.save_guest_gift(eid, null, gid, null, null, 500.05, 'מזומן',
      today, null, 'not_applicable', null, null);
    perform public.save_guest_gift(eid, null, gid, null, null, 200.10, 'צ''ק',
      today, today+1, 'pending', null, null);
    perform public.save_guest_gift(eid, null, gid, null, null, 100, 'העברה',
      today+1, null, 'not_applicable', null, null);
    select * into strict item from public.get_event_gift_balance(eid);
    if item.recorded_agorot is distinct from 80015 or item.received_agorot is distinct from 50005
       or item.pending_checks_agorot is distinct from 20010 or item.future_gifts_agorot is distinct from 10000
       or item.paid_agorot is not null or item.future_payments_agorot is not null then
      raise exception 'Trial gift balance or payment visibility incorrect';
    end if;

    reset role;
    update public.subscriptions set plan='premium', premium_started_at=now(),
      premium_expires_at=now()+interval '1 month' where event_id=eid;
    set local role authenticated;
    perform set_config('request.jwt.claim.sub', actors[1]::text, true);
    insert into public.expense_payments(expense_id, amount, payment_date)
      values(cost, 300.15, today) returning id into payment;
    insert into public.expense_payments(expense_id, amount, payment_date)
      values(cost, 200, today+1);
    select * into strict item from public.save_workspace_task(eid, task, null,
      label, today, 'high', 'todo', 'QA', null, actors[2], supplier, payment);
    if item.version is distinct from 1 then raise exception 'Task creation failed'; end if;
    insert into public.notification_preferences(event_id, user_id, category, enabled)
      values(eid, actors[1], 'budget', false);
    insert into public.notification_read_state(event_id, user_id, notice_id)
      values(eid, actors[1], 'task:' || task);

    -- Manager may edit a task with a hidden payment, without exposing or unlinking it.
    perform set_config('request.jwt.claim.sub', actors[2]::text, true);
    select * into strict item from public.list_workspace_tasks(eid) where id=task;
    if item.assignee_user_id is distinct from actors[2] or item.vendor_id is distinct from supplier
       or item.payment_id is not null
       or exists(select from public.event_budget_plans where event_id=eid)
       or exists(select from public.expense_budget_targets where expense_id=cost)
       or exists(select from public.expense_payments where id=payment)
       or exists(select from public.notification_preferences where event_id=eid)
       or exists(select from public.notification_read_state where event_id=eid) then
      raise exception 'Incorrect manager access';
    end if;
    begin
      perform public.get_event_gift_balance(eid);
      raise exception 'Manager read gift balance';
    exception when insufficient_privilege then
      if sqlerrm <> 'GIFT_VIEW_FORBIDDEN' then raise; end if;
    end;
    begin
      perform public.save_workspace_task(eid, task, 1, label, today, 'high',
        'done', 'QA', null, actors[2], supplier, payment);
      raise exception 'Manager assigned a payment';
    exception when insufficient_privilege then
      if sqlerrm <> 'TASK_PAYMENT_LINK_FORBIDDEN' then raise; end if;
    end;
    select * into strict item from public.save_workspace_task(eid, task, 1,
      label, today, 'high', 'in_progress', 'QA', null, actors[2], supplier, null);
    if item.version is distinct from 2 then raise exception 'Masked edit failed'; end if;
    insert into public.notification_preferences(event_id, user_id, category, enabled)
      values(eid, actors[2], 'task', true);
    insert into public.notification_read_state(event_id, user_id, notice_id)
      values(eid, actors[2], 'task:' || task);
    begin
      insert into public.notification_read_state(event_id, user_id, notice_id)
        values(eid, actors[1], 'budget:other');
      raise exception 'Manager changed owner read state';
    exception when insufficient_privilege then null;
    end;

    -- Viewer sees real targets and cash flow, but cannot change tasks or financial targets.
    perform set_config('request.jwt.claim.sub', actors[3]::text, true);
    select * into strict item from public.list_workspace_tasks(eid) where id=task;
    if item.payment_id is distinct from payment or item.status is distinct from 'in_progress'
       or not exists(select from public.event_budget_plans where event_id=eid and amount=1500 and version=2)
       or not exists(select from public.expense_budget_targets where expense_id=cost and amount=1100.50 and version=2)
       or (select price from public.expenses where id=cost) is distinct from 1200.25 then
      raise exception 'Masked edit lost link or plan changed actuals';
    end if;
    select * into strict item from public.get_event_gift_balance(eid);
    if item.paid_agorot is distinct from 30015 or item.future_payments_agorot is distinct from 20000
       or item.received_agorot-item.paid_agorot is distinct from 19990 then
      raise exception 'Incorrect Premium cash flow';
    end if;
    update public.event_budget_plans set amount=0 where event_id=eid;
    if found then raise exception 'Viewer changed plan'; end if;
    delete from public.expense_budget_targets where expense_id=cost;
    if found then raise exception 'Viewer removed expense target'; end if;
    begin
      perform public.set_workspace_task_status(eid, task, 2, 'done');
      raise exception 'Viewer edited task';
    exception when insufficient_privilege then
      if sqlerrm <> 'TASK_EDIT_FORBIDDEN' then raise; end if;
    end;

    -- A stale owner cannot undo the manager's edit. Removing a member clears only their state.
    perform set_config('request.jwt.claim.sub', actors[1]::text, true);
    begin
      perform public.set_workspace_task_status(eid, task, 1, 'done');
      raise exception 'Stale task accepted';
    exception when sqlstate 'PT409' then
      if sqlerrm <> 'TASK_VERSION_CONFLICT' then raise; end if;
    end;
    -- A title-only edit started while the payment was hidden must survive role changes.
    if public.update_event_member_role(manager, 'editor') is distinct from true then
      raise exception 'Promotion failed';
    end if;
    perform set_config('request.jwt.claim.sub', actors[2]::text, true);
    select * into strict item from public.edit_workspace_task(eid, task, 2, label || ' edit',
      today, 'high', 'in_progress', 'QA', actors[2], false, null, false, null);
    if item.version is distinct from 3 then raise exception 'Role change edit failed'; end if;
    select * into strict item from public.list_workspace_tasks(eid) where id=task;
    if item.payment_id is distinct from payment or item.vendor_id is distinct from supplier then
      raise exception 'Untouched links changed on promotion';
    end if;
    begin
      perform public.edit_workspace_task(eid, task, 2, label, today, 'high',
        'done', 'QA', actors[2], true, null, true, null);
      raise exception 'Stale explicit link removal accepted';
    exception when sqlstate 'PT409' then
      if sqlerrm <> 'TASK_VERSION_CONFLICT' then raise; end if;
    end;
    perform set_config('request.jwt.claim.sub', actors[1]::text, true);
    if public.update_event_member_role(manager, 'event_manager') is distinct from true then
      raise exception 'Demotion failed';
    end if;
    perform set_config('request.jwt.claim.sub', actors[2]::text, true);
    begin
      perform public.edit_workspace_task(eid, task, 3, label, today, 'high',
        'done', 'QA', actors[2], false, null, true, null);
      raise exception 'Manager cleared hidden payment';
    exception when insufficient_privilege then
      if sqlerrm <> 'TASK_PAYMENT_LINK_FORBIDDEN' then raise; end if;
    end;
    perform set_config('request.jwt.claim.sub', actors[1]::text, true);
    if public.remove_event_member(manager) is distinct from true then raise exception 'Removal failed'; end if;
    select * into strict item from public.list_workspace_tasks(eid) where id=task;
    if item.assignee_user_id is not null or item.payment_id is distinct from payment
       or item.version is distinct from 4 or item.status is distinct from 'in_progress' then
      raise exception 'Removal affected task incorrectly';
    end if;
    perform set_config('request.jwt.claim.sub', actors[2]::text, true);
    begin
      perform public.list_workspace_tasks(eid);
      raise exception 'Former member retained task access';
    exception when insufficient_privilege then
      if sqlerrm <> 'TASK_VIEW_FORBIDDEN' then raise; end if;
    end;
    reset role;
    if exists(select from public.notification_preferences where event_id=eid and user_id=actors[2])
       or exists(select from public.notification_read_state where event_id=eid and user_id=actors[2])
       then raise exception 'Orphaned notification state'; end if;

    -- Expired Premium keeps financial history while writes are blocked.
    update public.subscriptions set premium_started_at=now()-interval '2 months',
      premium_expires_at=now()-interval '1 day' where event_id=eid;
    set local role authenticated;
    perform set_config('request.jwt.claim.sub', actors[1]::text, true);
    select * into strict item from public.get_event_gift_balance(eid);
    if item.paid_agorot is distinct from 30015 or item.received_agorot is distinct from 50005
       or not exists(select from public.event_budget_plans where event_id=eid and amount=1500)
       or not exists(select from public.notification_preferences where event_id=eid and not enabled)
       or not exists(select from public.notification_read_state where event_id=eid and notice_id='task:' || task)
       then raise exception 'Expired history unavailable'; end if;
    update public.expense_budget_targets set amount=0 where expense_id=cost;
    if found then raise exception 'Expired owner changed target'; end if;
    update public.notification_preferences set enabled=true where event_id=eid;
    if found then raise exception 'Expired owner changed preferences'; end if;
    delete from public.notification_read_state where event_id=eid;
    if found then raise exception 'Expired owner removed read state'; end if;
    begin
      perform public.delete_workspace_task(eid, task, 4);
      raise exception 'Expired owner deleted task';
    exception when insufficient_privilege then
      if sqlerrm <> 'TASK_EDIT_FORBIDDEN' then raise; end if;
    end;
    begin
      perform public.edit_workspace_task(eid, task, 4, label, today, 'high',
        'done', 'QA', null, false, null, false, null);
      raise exception 'Expired owner edited task';
    exception when insufficient_privilege then
      if sqlerrm <> 'TASK_EDIT_FORBIDDEN' then raise; end if;
    end;
    reset role;

    raise exception 'Discard all QA changes' using errcode='Z0163';
  exception when sqlstate 'Z0163' then
    if sqlerrm <> 'Discard all QA changes' then raise; end if;
  end;
  if exists(select from public.events where id=eid)
     or exists(select from public.workspace_tasks where event_id=eid)
     or exists(select from public.notification_preferences where event_id=eid)
     or exists(select from public.notification_read_state where event_id=eid)
     or exists(select from public.expense_budget_targets where expense_id=cost)
     or exists(select from public.event_budget_plans where event_id=eid)
     or exists(select from public.expense_payments where expense_id=cost)
     or exists(select from public.guests where event_id=eid)
    then raise exception 'Unexpected rows after subtransaction'; end if;
  perform set_config('qa.financial_result','verified',true);
end
$test$;

select current_setting('qa.financial_result') as financial_qa;
rollback;
