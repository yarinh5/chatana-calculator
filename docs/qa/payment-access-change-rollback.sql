-- Run first in isolated QA. Only the new event and its children are written.
-- Both profile IDs are transient references, never login credentials.
begin;
set local lock_timeout = '1s';
set local statement_timeout = '10s';
do $qa$
declare
  actors uuid[];
  eid uuid := gen_random_uuid();
  membership uuid;
  cost uuid;
  payment uuid;
  prior_revision timestamptz;
  owner_revision timestamptz;
begin
  select array(select p.id from public.profiles p where p.is_active
    and not exists(select from public.user_roles r where r.user_id=p.id and r.role='admin')
    order by p.id limit 2) into actors;
  if cardinality(actors) <> 2 then raise exception 'Two active non-admin actors required'; end if;
  begin
    insert into public.events(id,owner_id,event_name) values(eid,actors[1],'qa-finance-234-'||eid);
    insert into public.subscriptions(event_id,plan,premium_started_at,premium_expires_at)
      values(eid,'premium',now()-interval '2 days',now()+interval '1 day');
    insert into public.event_members(event_id,user_id,role,invited_by)
      values(eid,actors[2],'editor',actors[1]) returning id into membership;

    set local role authenticated;
    perform set_config('request.jwt.claim.sub',actors[2]::text,true);
    if current_user <> 'authenticated' or auth.uid() is distinct from actors[2] then
      raise exception 'Missing editor context';
    end if;
    insert into public.expenses(event_id,name,category,price,requires_deposit,deposit_percent)
      values(eid,'QA cost','QA',490,true,30) returning id into cost;
    -- now() is fixed in this transaction. Start with a distinct prior revision.
    insert into public.expense_payments(expense_id,amount,updated_at)
      values(cost,100,now()-interval '1 hour') returning id,updated_at into payment,prior_revision;

    perform set_config('request.jwt.claim.sub',actors[1]::text,true);
    if public.update_event_member_role(membership,'viewer') is distinct from true then
      raise exception 'Viewer change failed';
    end if;
    update public.expense_payments set amount=125.75, note='owner'
      where id=payment and expense_id=cost and updated_at=prior_revision
      returning updated_at into owner_revision;
    if owner_revision is null or owner_revision=prior_revision then raise exception 'Revision missing'; end if;

    perform set_config('request.jwt.claim.sub',actors[2]::text,true);
    if (select amount from public.expense_payments where id=payment) is distinct from 125.75
      then raise exception 'Viewer cannot see revised history'; end if;
    update public.expense_payments set amount=333 where id=payment and expense_id=cost and updated_at=owner_revision;
    if found then raise exception 'Viewer wrote with exact revision'; end if;
    update public.expenses set price=700 where id=cost and event_id=eid;
    if found then raise exception 'Viewer changed committed cost'; end if;

    perform set_config('request.jwt.claim.sub',actors[1]::text,true);
    if public.update_event_member_role(membership,'editor') is distinct from true then
      raise exception 'Restoring editor failed';
    end if;
    perform set_config('request.jwt.claim.sub',actors[2]::text,true);
    -- Match the same id, expense and version predicates as useExpensePayments.
    update public.expense_payments set amount=333 where id=payment and expense_id=cost and updated_at=prior_revision;
    if found then raise exception 'Stale update applied'; end if;
    delete from public.expense_payments where id=payment and expense_id=cost and updated_at=prior_revision;
    if found then raise exception 'Stale deletion applied'; end if;
    update public.expense_payments set note='confirmed' where id=payment and expense_id=cost and updated_at=owner_revision;
    if not found then raise exception 'Current editor update missing'; end if;

    reset role;
    update public.subscriptions set premium_expires_at=now()-interval '1 day',
      trial_started_at=now()-interval '22 days',trial_expires_at=now()-interval '1 day' where event_id=eid;
    set local role authenticated;
    perform set_config('request.jwt.claim.sub',actors[2]::text,true);
    if not exists(select from public.expense_payments where id=payment and amount=125.75 and note='confirmed')
      then raise exception 'Missing read-only history'; end if;
    delete from public.expense_payments where id=payment and expense_id=cost;
    if found then raise exception 'Expired editor deleted payment'; end if;
    update public.expenses set price=700 where id=cost and event_id=eid;
    if found then raise exception 'Expired editor changed price'; end if;

    reset role;
    update public.subscriptions set plan='trial',premium_started_at=null,premium_expires_at=null,
      trial_started_at=now(),trial_expires_at=now()+interval '21 days' where event_id=eid;
    set local role authenticated;
    perform set_config('request.jwt.claim.sub',actors[2]::text,true);
    update public.expenses set price=500 where id=cost and event_id=eid;
    if not found then raise exception 'Active Trial editor cannot change price'; end if;
    begin
      update public.expenses set deposit_percent=42 where id=cost and event_id=eid;
      raise exception 'Trial editor changed deposit';
    exception when raise_exception then
      if sqlerrm not like 'PREMIUM_REQUIRED_PAYMENTS%' then raise; end if;
    end;
    update public.expense_payments set amount=333 where id=payment and expense_id=cost;
    if found then raise exception 'Trial editor changed payment'; end if;
    reset role;
    if not exists(select from public.expenses where id=cost and event_id=eid and price=500
      and requires_deposit and deposit_percent=30) or not exists(select from public.expense_payments
      where id=payment and expense_id=cost and amount=125.75 and note='confirmed') then
      raise exception 'Previous payment or deposit changed';
    end if;
    raise exception 'Discard payment access fixture' using errcode='Z0234';
  exception when sqlstate 'Z0234' then
    if sqlerrm <> 'Discard payment access fixture' then raise; end if;
  end;
  if exists(select from public.events where id=eid)
     or exists(select from public.subscriptions where event_id=eid)
     or exists(select from public.event_members where event_id=eid)
     or exists(select from public.workspace_permission_events where event_id=eid)
     or exists(select from public.expenses where id=cost or event_id=eid)
     or exists(select from public.expense_payments where id=payment or expense_id=cost) then
    raise exception 'Unexpected payment access fixture after rollback';
  end if;
  perform set_config('qa.payment_access','verified',true);
end
$qa$;
select current_setting('qa.payment_access') as payment_access;
rollback;
