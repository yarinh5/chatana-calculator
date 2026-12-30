-- Run together in isolated QA first, then only on verified Wedding.
-- Two active non-admin IDs are transient references. Only a new event is modified.
begin;
set local lock_timeout = '1s';
set local statement_timeout = '10s';
do $qa$
declare
  actors uuid[];
  eid uuid := gen_random_uuid();
  member_id uuid;
  supplier uuid;
  cost uuid;
  expected record;
  caps public.workspace_capability[];
begin
  select array(select p.id from public.profiles p where p.is_active
    and not exists(select from public.user_roles r where r.user_id=p.id and r.role='admin')
    order by p.id limit 2) into actors;
  if cardinality(actors) <> 2 then raise exception 'Two active non-admin actors required'; end if;

  begin
    insert into public.events(id,owner_id,event_name) values(eid,actors[1],'qa-vendor-232-'||eid);
    insert into public.subscriptions(event_id) values(eid);
    insert into public.event_members(event_id,user_id,role,invited_by)
      values(eid,actors[2],'editor',actors[1]) returning id into member_id;
    set local role authenticated;
    perform set_config('request.jwt.claim.sub',actors[1]::text,true);
    if current_user <> 'authenticated' or auth.uid() is distinct from actors[1] then
      raise exception 'Missing owner context';
    end if;
    insert into public.vendors(event_id,business_name,category)
      values(eid,'QA supplier','QA') returning id into supplier;
    insert into public.expenses(event_id,name,category,price,vendor_id)
      values(eid,'QA cost','QA',1200,supplier) returning id into cost;

    -- Restore editor before removal so a stale permission would expose both rows.
    for expected in
      select * from (values
        (1,'editor'::public.workspace_role,true,true,true),
        (2,'viewer',true,false,true),
        (3,'event_manager',true,true,false),
        (4,'guest_manager',false,false,false),
        (5,'editor',true,true,true),
        (6,null,false,false,false)
      ) as steps(n,member_role,can_view,can_edit,can_view_cost) order by n
    loop
      perform set_config('request.jwt.claim.sub',actors[1]::text,true);
      if expected.member_role is null then
        if public.remove_event_member(member_id) is distinct from true then
          raise exception 'Member removal failed';
        end if;
      elsif expected.n > 1 then
        if public.update_event_member_role(member_id,expected.member_role) is distinct from true then
          raise exception 'Role change failed at step %',expected.n;
        end if;
      end if;

      perform set_config('request.jwt.claim.sub',actors[2]::text,true);
      if auth.uid() is distinct from actors[2] then raise exception 'Missing member context'; end if;
      if expected.member_role is null then
        if exists(select from public.list_my_workspace_access() where event_id=eid)
          then raise exception 'Removed member retained workspace'; end if;
      else
        select effective_capabilities into strict caps from public.list_my_workspace_access()
          where event_id=eid and workspace_role=expected.member_role and not is_owner;
        if ('vendors_view'=any(caps)) is distinct from expected.can_view
           or ('vendors_edit'=any(caps)) is distinct from expected.can_edit
           or ('expenses_view'=any(caps)) is distinct from expected.can_view_cost then
          raise exception 'Workspace capabilities mismatch at step %',expected.n;
        end if;
      end if;
      if exists(select from public.vendors where id=supplier and event_id=eid) <> expected.can_view
         or exists(select from public.expenses where id=cost and event_id=eid) <> expected.can_view_cost then
        raise exception 'Visible rows mismatch at step %',expected.n;
      end if;
      update public.vendors set notes='step '||expected.n where id=supplier and event_id=eid;
      if found <> expected.can_edit then raise exception 'Edit mismatch at step %',expected.n; end if;
      if not expected.can_edit then
        delete from public.vendors where id=supplier and event_id=eid;
        if found then raise exception 'Unauthorized deletion at step %',expected.n; end if;
      end if;
    end loop;

    reset role;
    if not exists(select from public.vendors where id=supplier and event_id=eid and notes='step 5')
       or not exists(select from public.expenses where id=cost and event_id=eid and vendor_id=supplier)
       or (select count(*) from public.vendor_events where event_id=eid and vendor_id=supplier
             and action='vendor_updated' and actor_user_id=actors[2]) <> 3 then
      raise exception 'Vendor, link or audit mismatch';
    end if;
    raise exception 'Discard vendor access fixture' using errcode='Z0232';
  exception when sqlstate 'Z0232' then
    if sqlerrm <> 'Discard vendor access fixture' then raise; end if;
  end;
  if exists(select from public.events where id=eid)
     or exists(select from public.subscriptions where event_id=eid)
     or exists(select from public.event_members where event_id=eid)
     or exists(select from public.workspace_permission_events where event_id=eid)
     or exists(select from public.vendors where event_id=eid)
     or exists(select from public.vendor_events where event_id=eid)
     or exists(select from public.expenses where event_id=eid) then
    raise exception 'Unexpected vendor access fixture after rollback';
  end if;
  perform set_config('qa.vendor_access','verified',true);
end
$qa$;
select current_setting('qa.vendor_access') as vendor_access;
rollback;
