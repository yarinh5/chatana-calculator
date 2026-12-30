-- Run in one call on isolated QA first, then only on verified Wedding.
-- Requires three active non-admin profile references for valid FKs and role checks.
-- Never signs in or changes any existing profile, membership, event or subscription.
-- Validate the absence of external trigger effects before running. No IDs in the result.
begin;
set local lock_timeout = '1s';
set local statement_timeout = '10s';

do $test$
declare
  actors uuid[];
  eid uuid := gen_random_uuid();
  label text := 'qa-wedding-195-' || eid;
  gid uuid;
  cost uuid;
  second_cost uuid;
  payment uuid;
  submitted timestamptz;
  g record;
  items jsonb;
  payments jsonb;
  manager uuid;
  affected integer;
begin
  select array(select p.id from public.profiles p where p.is_active
    and not exists (select from public.user_roles r where r.user_id=p.id and r.role='admin')
    order by p.id limit 3) into actors;
  if cardinality(actors) <> 3 then raise exception 'Requires three non-admin actors'; end if;
  if has_function_privilege('anon','public.delete_workspace_expenses(uuid,jsonb,jsonb)','execute')
     or has_function_privilege('anon','public.save_workspace_guest_details(uuid,uuid,timestamptz,text,integer,text,text,text,text,text,text,boolean,text)','execute')
     or has_function_privilege('authenticated','private.guard_guest_arrival_count()','execute')
    then raise exception 'Unexpected client permissions'; end if;

  -- All fixtures live inside a subtransaction that always aborts.
  begin
    insert into public.events(id,owner_id,event_name) values(eid,actors[1],label);
    insert into public.guest_settings(event_id) values(eid);
    insert into public.subscriptions(event_id,plan,premium_started_at,premium_expires_at)
      values(eid,'premium',now(),now()+interval '1 day');
    insert into public.event_members(event_id,user_id,role,invited_by)
      values(eid,actors[2],'guest_manager',actors[1]) returning id into manager;

    set local role authenticated;
    perform set_config('request.jwt.claim.sub',actors[1]::text,true);
    if current_user <> 'authenticated' or auth.uid() is distinct from actors[1] then
      raise exception 'Missing owner role'; end if;
    select id into strict gid from public.create_workspace_guest(
      _event_id=>eid, _full_name=>label, _group_size=>4, _phone=>'+12025550107');
    perform public.set_guest_rsvp_state(_guest_id=>gid,_status=>'partially_confirmed',_confirmed_count=>1);
    select * into strict g from public.list_workspace_guests(eid) where id=gid;
    select * into strict g from public.set_workspace_guest_reception(eid,gid,g.updated_at,3);
    select * into strict g from public.set_workspace_guest_reception(eid,gid,g.updated_at,null,318,'מזומן');
    -- now() is fixed in a single transaction. Use an explicitly older revision.
    submitted := g.updated_at - interval '1 microsecond';
    perform public.set_workspace_guest_recipient_name(eid,gid,'+12025550107','דנה');
    begin
      update public.guests set group_size=2 where id=gid and event_id=eid;
      raise exception 'Direct shrink was not blocked';
    exception when sqlstate 'PT409' then
      if sqlerrm <> 'GUEST_GROUP_SIZE_CONFLICT' then raise; end if;
    end;

    insert into public.expenses(event_id,name,category,price) values(eid,label,'QA',1001.35)
      returning id into cost;
    insert into public.expenses(event_id,name,category,price) values(eid,label,'QA',75)
      returning id into second_cost;
    insert into public.expense_budget_targets(expense_id,amount) values(cost,950.25);
    insert into public.expense_payments(expense_id,amount) values(cost,300.41) returning id into payment;
    select jsonb_agg(jsonb_build_object('id',e.id,'updated_at',e.updated_at,
      'target_version',t.version,'target_updated_at',t.updated_at) order by e.id) into items
      from public.expenses e left join public.expense_budget_targets t on t.expense_id=e.id
      where e.event_id=eid and e.id in (cost,second_cost);
    select jsonb_agg(jsonb_build_object('id',p.id,'expense_id',p.expense_id,'updated_at',p.updated_at))
      into payments from public.expense_payments p where p.expense_id=cost and p.id=payment;
    if jsonb_array_length(items) is distinct from 2 or jsonb_array_length(payments) is distinct from 1
      then raise exception 'Incomplete owner snapshot'; end if;

    perform set_config('request.jwt.claim.sub',actors[2]::text,true);
    if auth.uid() is distinct from actors[2] then raise exception 'Missing manager role'; end if;
    begin
      perform public.save_workspace_guest_details(eid,gid,submitted,label,3,'+12025550108');
      raise exception 'Stale phone accepted';
    exception when sqlstate 'PT409' then
      if sqlerrm <> 'GUEST_DETAILS_CONFLICT' then raise; end if;
    end;
    begin
      perform public.save_workspace_guest_details(eid,gid,g.updated_at,label,2,'+12025550107');
      raise exception 'Group smaller than attendance accepted';
    exception when sqlstate 'PT409' then
      if sqlerrm <> 'GUEST_GROUP_SIZE_CONFLICT' then raise; end if;
    end;
    select * into strict g from public.save_workspace_guest_details(
      eid,gid,g.updated_at,label,3,'+12025550107');
    if g.group_size is distinct from 3 or g.arrived_count is distinct from 3
       or g.can_view_gifts is distinct from false or g.gift_amount is not null or g.payment_method is not null
      then raise exception 'Guest manager edit or masking mismatch'; end if;
    begin
      perform public.delete_workspace_expenses(eid,items,payments);
      raise exception 'Guest manager could erase expenses';
    exception when insufficient_privilege then
      if sqlerrm <> 'EXPENSE_DELETE_DENIED' then raise; end if;
    end;

    -- Neither a viewer nor a non-member can save even with exact revision data.
    perform set_config('request.jwt.claim.sub',actors[1]::text,true);
    if public.update_event_member_role(manager,'viewer') is distinct from true
      then raise exception 'Viewer setup failed'; end if;
    for i in 2..3 loop
      perform set_config('request.jwt.claim.sub',actors[i]::text,true);
      if auth.uid() is distinct from actors[i] then raise exception 'Missing restricted role'; end if;
      begin
        perform public.save_workspace_guest_details(eid,gid,g.updated_at,label,4);
        raise exception 'Unauthorized guest edit';
      exception when insufficient_privilege then
        if sqlerrm <> 'ACCESS_DENIED' then raise; end if;
      end;
      begin
        perform public.delete_workspace_expenses(eid,items,payments);
        raise exception 'Unauthorized expense removal';
      exception when insufficient_privilege then
        if sqlerrm <> 'EXPENSE_DELETE_DENIED' then raise; end if;
      end;
    end loop;

    perform set_config('request.jwt.claim.sub',actors[1]::text,true);
    select * into strict g from public.list_workspace_guests(eid) where id=gid;
    if g.group_size is distinct from 3 or g.gift_amount is distinct from 318 or g.phone is distinct from '+12025550107'
       or (select first_name from public.list_workspace_guest_recipient_names(eid) where guest_id=gid) is distinct from 'דנה'
       or (select confirmed_count from public.list_workspace_rsvps(eid) where guest_id=gid) is distinct from 1
      then raise exception 'Group change damaged the invitation or gift'; end if;

    begin
      perform public.delete_workspace_expenses(eid,items,'[]'::jsonb);
      raise exception 'Ignored an omitted payment';
    exception when sqlstate 'PT409' then
      if sqlerrm <> 'EXPENSE_LIST_CHANGED' then raise; end if;
    end;
    begin
      perform public.delete_workspace_expenses(eid,
        jsonb_set(items,'{0,updated_at}',to_jsonb((items->0->>'updated_at')::timestamptz-interval '1 microsecond')), payments);
      raise exception 'Stale expense removed';
    exception when sqlstate 'PT409' then
      if sqlerrm <> 'EXPENSE_LIST_CHANGED' then raise; end if;
    end;
    if (select count(*) from public.expenses where event_id=eid) <> 2
      or (select amount from public.expense_budget_targets where expense_id=cost) is distinct from 950.25
      or (select amount from public.expense_payments where id=payment) is distinct from 300.41
      then raise exception 'Partial expense deletion'; end if;

    reset role;
    update public.subscriptions set plan='trial',premium_started_at=null,premium_expires_at=null,
      trial_started_at=now(),trial_expires_at=now()+interval '21 days' where event_id=eid;
    set local role authenticated;
    select * into strict g from public.save_workspace_guest_details(eid,gid,g.updated_at,label,4,'+12025550107');
    if g.group_size is distinct from 4 or g.arrived_count is distinct from 3 or g.gift_amount is distinct from 318
      then raise exception 'Trial edit lost attendance or gift'; end if;
    begin
      perform public.delete_workspace_expenses(eid,items,payments);
      raise exception 'Trial erased a protected payment';
    exception when insufficient_privilege then
      if sqlerrm <> 'EXPENSE_DELETE_DENIED' then raise; end if;
    end;
    begin
      delete from public.expenses where event_id=eid and id=cost;
      raise exception 'Legacy delete ignored payment protection';
    exception when insufficient_privilege then
      if sqlerrm <> 'EXPENSE_DELETE_DENIED' then raise; end if;
    end;
    reset role;
    update public.subscriptions set trial_started_at=now()-interval '30 days',
      trial_expires_at=now()-interval '1 day' where event_id=eid;
    set local role authenticated;
    begin
      perform public.save_workspace_guest_details(eid,gid,g.updated_at,label,3,'+12025550107');
      raise exception 'Expired workspace edited a guest';
    exception when insufficient_privilege then
      if sqlerrm <> 'ACCESS_DENIED' then raise; end if;
    end;
    begin
      perform public.delete_workspace_expenses(eid,items,payments);
      raise exception 'Expired workspace erased expenses';
    exception when insufficient_privilege then
      if sqlerrm <> 'EXPENSE_DELETE_DENIED' then raise; end if;
    end;
    if (select count(*) from public.expenses where event_id=eid) <> 2
      or (select group_size from public.list_workspace_guests(eid) where id=gid) is distinct from 4
      then raise exception 'Expired read-only mismatch'; end if;
    reset role;
    update public.subscriptions set plan='premium',premium_started_at=now(),
      premium_expires_at=now()+interval '1 day' where event_id=eid;
    set local role authenticated;
    affected := public.delete_workspace_expenses(eid,items,payments);
    if affected is distinct from 2 then raise exception 'Premium deletion failed'; end if;
    reset role;
    if exists(select from public.expenses where event_id=eid)
      or exists(select from public.expense_payments where expense_id=cost)
      or exists(select from public.expense_budget_targets where expense_id=cost)
      then raise exception 'Dependent rows left behind'; end if;

    raise exception 'Discard QA fixture' using errcode='Z0195';
  exception when sqlstate 'Z0195' then
    if sqlerrm <> 'Discard QA fixture' then raise; end if;
  end;
  if exists(select from public.events where id=eid)
    or exists(select from public.event_members where event_id=eid)
    or exists(select from public.subscriptions where event_id=eid)
    or exists(select from public.guests where event_id=eid)
    or exists(select from public.guest_recipient_names where event_id=eid)
    or exists(select from public.guest_rsvps where guest_id=gid)
    or exists(select from public.guest_rsvp_events where event_id=eid)
    or exists(select from public.workspace_permission_events where event_id=eid)
    or exists(select from public.guest_gifts where event_id=eid)
    or exists(select from public.expenses where event_id=eid)
    or exists(select from public.expense_budget_targets where expense_id=cost)
    or exists(select from public.expense_payments where id=payment)
    then raise exception 'Fixture remained after inner rollback'; end if;
  perform set_config('qa.revisions_result','verified',true);
end
$test$;

select current_setting('qa.revisions_result') as revisions_qa;
rollback;
