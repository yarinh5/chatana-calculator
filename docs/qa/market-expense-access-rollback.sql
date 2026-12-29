-- Run as one transaction locally first, then only on verified Wedding.
-- Read catalog revision numbers only. Never publish or advance the catalog sequence.
-- Three active non-admin profile IDs serve as FK references and SET LOCAL sub only.
begin;
set local lock_timeout = '1s';
set local statement_timeout = '10s';

do $test$
declare
  actors uuid[];
  eid uuid := gen_random_uuid();
  label text := 'qa-wedding-166-' || eid;
  member_id uuid;
  fixed_id uuid := gen_random_uuid();
  meal_id uuid := gen_random_uuid();
  fifth_id uuid := gen_random_uuid();
  sixth_id uuid := gen_random_uuid();
  client text;
  latest bigint;
  visible_revision bigint;
  visible_count bigint;
  hit_constraint text;
  invalid_price numeric;
begin
  select array(select p.id from public.profiles p where p.is_active
    and not exists(select from public.user_roles r where r.user_id=p.id and r.role='admin')
    order by p.id limit 3) into actors;
  if cardinality(actors) <> 3 then raise exception 'Three non-admin test actors required'; end if;

  foreach client in array array['anon', 'authenticated'] loop
    if has_table_privilege(client, 'private.market_catalog_revisions',
        'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
       or has_sequence_privilege(client,
         pg_get_serial_sequence('private.market_catalog_revisions','revision'), 'SELECT,UPDATE,USAGE') then
      raise exception 'Unexpected direct catalog privileges';
    end if;
  end loop;
  if has_function_privilege('anon','public.get_market_catalog(uuid,bigint)','EXECUTE')
     or has_function_privilege('anon','public.admin_market_catalog_history()','EXECUTE')
     or has_function_privilege('anon','public.admin_publish_market_catalog(bigint,jsonb)','EXECUTE')
     or has_function_privilege('anon','private.current_market_catalog(uuid,bigint)','EXECUTE')
     or has_function_privilege('anon','private.market_catalog_history()','EXECUTE')
     or has_function_privilege('anon','private.publish_market_catalog(bigint,jsonb)','EXECUTE') then
    raise exception 'Unexpected anonymous catalog privileges';
  end if;
  select max(revision) into latest from private.market_catalog_revisions;

  begin
    insert into public.events(id, owner_id, event_name) values(eid, actors[1], label);
    insert into public.subscriptions(event_id) values(eid);
    insert into public.event_members(event_id, user_id, role, invited_by)
      values(eid, actors[2], 'viewer', actors[1]) returning id into member_id;
    set local role authenticated;
    perform set_config('request.jwt.claim.sub', actors[1]::text, true);
    if current_user <> 'authenticated' or auth.uid() is distinct from actors[1]
       or private.subscription_status(eid) is distinct from 'trial_active'
       or exists(select from public.expenses where event_id=eid) then
      raise exception 'Expected a new empty Trial workspace';
    end if;

    -- Synthetic values exercise the actual fixed and per-attendee expense payloads.
    insert into public.expenses(id,event_id,name,category,price,meal_price,position) values
      (fixed_id,eid,label||'-fixed','music',34.05,null,0),
      (meal_id,eid,label||'-meal','music',0,0.29,1);
    -- No rounding, clamping or silent conversion to a fixed cost.
    foreach invalid_price in array array[-0.01,0.001,90071992547409.92,'NaN'::numeric,'Infinity'::numeric] loop
      begin
        insert into public.expenses(id,event_id,name,category,price)
          values(fifth_id,eid,label||'-invalid','music',invalid_price);
        raise exception 'Invalid fixed cost was accepted';
      exception when check_violation then
        get stacked diagnostics hit_constraint = constraint_name;
        if hit_constraint is distinct from 'expenses_fixed_price_valid' then raise; end if;
      end;
      begin
        update public.expenses set meal_price=invalid_price where event_id=eid and id=meal_id;
        raise exception 'Invalid unit price was accepted';
      exception when check_violation then
        get stacked diagnostics hit_constraint = constraint_name;
        if hit_constraint is distinct from 'expenses_per_guest_price_valid' then raise; end if;
      end;
    end loop;
    update public.expenses set meal_price=0 where event_id=eid and id=meal_id;
    if not exists(select from public.expenses where event_id=eid and id=meal_id and price=0 and meal_price=0)
      then raise exception 'Explicit zero not preserved'; end if;
    update public.expenses set meal_price=0.29 where event_id=eid and id=meal_id;

    -- Verify a replay while the cap still permits another two rows. A batch with
    -- a fresh first ID must also roll back if the second ID conflicts.
    for i in 1..2 loop
      begin
        insert into public.expenses(id,event_id,name,category,price,meal_price,position) values
          (case when i=1 then fixed_id else fifth_id end,eid,label||'-fixed','music',34.05,null,0),
          (meal_id,eid,label||'-meal','music',0,0.29,1);
        raise exception 'Replayed expense identifiers accepted';
      exception when unique_violation then
        get stacked diagnostics hit_constraint = constraint_name;
        if hit_constraint is distinct from 'expenses_pkey' then raise; end if;
      end;
      if (select count(*) from public.expenses where event_id=eid) <> 2 then
        raise exception 'Replayed batch left partial expenses';
      end if;
    end loop;

    insert into public.expenses(id,event_id,name,category,price,position) values
      (gen_random_uuid(),eid,label||'-third','music',0.01,2),
      (gen_random_uuid(),eid,label||'-fourth','music',0.02,3);
    begin
      insert into public.expenses(id,event_id,name,category,price,position) values
        (fifth_id,eid,label||'-fifth','music',0.03,4),
        (sixth_id,eid,label||'-sixth','music',0.04,5);
      raise exception 'Batch exceeded Trial cap';
    exception when raise_exception then
      if sqlerrm not like 'TRIAL_EXPENSE_LIMIT:%' then raise; end if;
    end;
    if (select count(*) from public.expenses where event_id=eid) <> 4
       or exists(select from public.expenses where event_id=eid and id in (fifth_id,sixth_id)) then
      raise exception 'Over-limit batch left partial expenses';
    end if;
    insert into public.expenses(id,event_id,name,category,price,position)
      values(fifth_id,eid,label||'-fifth','music',0.03,4);
    if (select count(*) from public.expenses where event_id=eid) <> 5 then
      raise exception 'Fifth Trial item missing';
    end if;
    -- Leave a free slot so the cap cannot mask a broken write policy.
    delete from public.expenses where event_id=eid and id=fifth_id;
    if not found then raise exception 'Trial owner could not free a slot'; end if;

    -- Active owner, viewer, then expired owner. Only the first can edit.
    for i in 1..3 loop
      if i=3 then
        reset role;
        update public.subscriptions set trial_started_at=now()-interval '22 days',
          trial_expires_at=now()-interval '1 day' where event_id=eid;
        set local role authenticated;
      end if;
      perform set_config('request.jwt.claim.sub', actors[case when i=2 then 2 else 1 end]::text, true);
      if private.has_event_capability(eid,'budget_view') is distinct from true
         or private.subscription_status(eid) is distinct from
            (case when i=3 then 'trial_expired' else 'trial_active' end) then
        raise exception 'Missing budget access or incorrect subscription state';
      end if;
      select count(*), max(revision) into visible_count, visible_revision
        from public.get_market_catalog(eid);
      if visible_count <> (case when latest is null then 0 else 1 end)
         or visible_revision is distinct from latest then
        raise exception 'Incorrect latest catalog access';
      end if;
      if (select count(*) from public.expenses where event_id=eid) <> 4
         or not exists(select from public.expenses where event_id=eid and id=fixed_id
           and price=34.05 and meal_price is null and position=0)
         or not exists(select from public.expenses where event_id=eid and id=meal_id
           and price=0 and meal_price=0.29 and position=1) then
        raise exception 'Missing or altered expense history';
      end if;
      if i=1 then continue; end if;
      begin
        insert into public.expenses(id,event_id,name,category,price)
          values(fifth_id,eid,label||'-blocked','music',0.01);
        raise exception 'Read-only expense insert allowed';
      exception when insufficient_privilege then null;
      end;
      update public.expenses set price=1 where event_id=eid and id=fixed_id;
      if found then raise exception 'Read-only expense update allowed'; end if;
      delete from public.expenses where event_id=eid and id=meal_id;
      if found then raise exception 'Read-only expense deletion allowed'; end if;

      if i=2 then
        perform set_config('request.jwt.claim.sub', actors[1]::text, true);
        if public.update_event_member_role(member_id,'guest_manager') is distinct from true then
          raise exception 'Fixture member role change failed';
        end if;
        for j in 2..3 loop
          perform set_config('request.jwt.claim.sub', actors[j]::text, true);
          if private.has_event_capability(eid,'budget_view') is true
             or exists(select from public.expenses where event_id=eid) then
            raise exception 'Unexpected financial access';
          end if;
          begin
            perform 1 from public.get_market_catalog(eid);
            raise exception 'Guest manager or outsider could read the catalog';
          exception when insufficient_privilege then
            if sqlerrm <> 'MARKET_ACCESS_DENIED' then raise; end if;
          end;
        end loop;
      end if;
    end loop;
    reset role;
    raise exception 'Discard all QA changes' using errcode='Z0166';
  exception when sqlstate 'Z0166' then
    if sqlerrm <> 'Discard all QA changes' then raise; end if;
  end;
  if exists(select from public.events where id=eid)
     or exists(select from public.event_members where event_id=eid)
     or exists(select from public.workspace_permission_events where event_id=eid)
     or exists(select from public.subscriptions where event_id=eid)
     or exists(select from public.expenses where event_id=eid) then
    raise exception 'Unexpected market fixture rows after subtransaction';
  end if;
  perform set_config('qa.market_expense_result','verified',true);
end
$test$;

select current_setting('qa.market_expense_result') as market_expense_qa;
rollback;
