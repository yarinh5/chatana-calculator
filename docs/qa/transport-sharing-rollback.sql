-- Run as a single transaction in isolated QA first, then only on verified Wedding.
-- Existing active non-admin IDs serve only as actor references for a new event.
begin;
set local lock_timeout = '1s';
set local statement_timeout = '10s';
do $qa$
declare
  actors uuid[];
  eid uuid := gen_random_uuid();
  vehicle uuid := gen_random_uuid();
  member_id uuid;
  passenger record;
  initial_plan jsonb;
  shared_plan jsonb;
  revised_plan jsonb;
  saved_version bigint;
  loaded record;
begin
  select array(select p.id from public.profiles p where p.is_active
    and not exists(select from public.user_roles r where r.user_id=p.id and r.role='admin')
    order by p.id limit 2) into actors;
  if cardinality(actors) <> 2 then raise exception 'Two active non-admin actors required'; end if;

  begin
    insert into public.events(id,owner_id,event_name) values(eid,actors[1],'qa-transport-306-'||eid);
    insert into public.subscriptions(event_id) values(eid);
    insert into public.event_members(event_id,user_id,role,invited_by)
      values(eid,actors[2],'guest_manager',actors[1]) returning id into member_id;

    set local role authenticated;
    perform set_config('request.jwt.claim.sub',actors[1]::text,true);
    if current_user <> 'authenticated' or auth.uid() is distinct from actors[1] then
      raise exception 'Missing owner context';
    end if;
    select * into strict passenger from public.create_workspace_guest(
      eid,'QA transport group',3,_needs_transport => true,_pickup_location => 'תל אביב');
    initial_plan := jsonb_build_object(
      'vehicles',jsonb_build_array(jsonb_build_object(
        'id',vehicle,'label','QA bus','capacity',3)),
      'routes',jsonb_build_array(jsonb_build_object(
        'id','pickup:qa','label','QA route','pickupLocation','תל אביב','vehicleId',vehicle)),
      'assignments',jsonb_build_array(jsonb_build_object(
        'guestId',passenger.id,'routeId','pickup:qa'))
    );
    select version into strict saved_version from public.save_workspace_transport_plan(eid,null,initial_plan);
    if saved_version is distinct from 1 then raise exception 'Initial version mismatch'; end if;

    perform set_config('request.jwt.claim.sub',actors[2]::text,true);
    if auth.uid() is distinct from actors[2] then raise exception 'Missing guest manager context'; end if;
    select * into strict loaded from public.get_workspace_transport_plan(eid);
    if loaded.version is distinct from 1 or loaded.plan is distinct from initial_plan then
      raise exception 'Guest manager did not receive the owner plan';
    end if;
    shared_plan := jsonb_set(initial_plan,'{vehicles,0,capacity}','4'::jsonb);
    select version into strict saved_version from public.save_workspace_transport_plan(eid,1,shared_plan);
    if saved_version is distinct from 2 then raise exception 'Guest manager save failed'; end if;

    -- The owner still holds version 1. Even an otherwise valid edit must fail.
    perform set_config('request.jwt.claim.sub',actors[1]::text,true);
    begin
      perform public.save_workspace_transport_plan(eid,1,initial_plan);
      raise exception 'Stale owner update succeeded';
    exception when sqlstate 'PT409' then
      if sqlerrm <> 'TRANSPORT_VERSION_CONFLICT' then raise; end if;
    end;
    begin
      perform public.save_workspace_transport_plan(eid,2,
        jsonb_set(shared_plan,'{vehicles,0,capacity}','2'::jsonb));
      raise exception 'Over-capacity assignment succeeded';
    exception when sqlstate '22023' then
      if sqlerrm <> 'TRANSPORT_CAPACITY_EXCEEDED' then raise; end if;
    end;
    select * into strict loaded from public.get_workspace_transport_plan(eid);
    if loaded.version is distinct from 2 or loaded.plan is distinct from shared_plan then
      raise exception 'Rejected update changed the shared plan';
    end if;

    -- A guest edit changes the source of truth independently of the plan version.
    perform public.save_workspace_guest_details(eid,passenger.id,passenger.updated_at,
      passenger.full_name,3,_needs_transport => true,_pickup_location => 'חיפה');
    perform set_config('request.jwt.claim.sub',actors[2]::text,true);
    begin
      perform public.save_workspace_transport_plan(eid,2,shared_plan);
      raise exception 'Outdated pickup accepted';
    exception when sqlstate '22023' then
      if sqlerrm <> 'TRANSPORT_GUEST_MISMATCH' then raise; end if;
    end;
    select * into strict loaded from public.get_workspace_transport_plan(eid);
    if loaded.version is distinct from 2 or loaded.plan is distinct from shared_plan then
      raise exception 'Pickup mismatch changed the shared plan';
    end if;
    revised_plan := jsonb_set(shared_plan,'{routes,0,pickupLocation}',to_jsonb('חיפה'::text));
    select version into strict saved_version from public.save_workspace_transport_plan(eid,2,revised_plan);
    if saved_version is distinct from 3 then raise exception 'Corrected pickup save failed'; end if;

    perform set_config('request.jwt.claim.sub',actors[1]::text,true);
    if public.update_event_member_role(member_id,'viewer') is distinct from true then
      raise exception 'Viewer setup failed';
    end if;
    perform set_config('request.jwt.claim.sub',actors[2]::text,true);
    select * into strict loaded from public.get_workspace_transport_plan(eid);
    if loaded.version is distinct from 3 or loaded.plan is distinct from revised_plan then
      raise exception 'Viewer lost access to current plan';
    end if;
    begin
      perform public.save_workspace_transport_plan(eid,3,revised_plan);
      raise exception 'Viewer saved transport plan';
    exception when insufficient_privilege then
      if sqlerrm <> 'TRANSPORT_EDIT_FORBIDDEN' then raise; end if;
    end;

    perform set_config('request.jwt.claim.sub',actors[1]::text,true);
    if public.remove_event_member(member_id) is distinct from true then
      raise exception 'Member removal failed';
    end if;
    perform set_config('request.jwt.claim.sub',actors[2]::text,true);
    begin
      perform public.get_workspace_transport_plan(eid);
      raise exception 'Removed member read transport plan';
    exception when insufficient_privilege then
      if sqlerrm <> 'TRANSPORT_VIEW_FORBIDDEN' then raise; end if;
    end;
    begin
      perform public.save_workspace_transport_plan(eid,3,revised_plan);
      raise exception 'Removed member saved transport plan';
    exception when insufficient_privilege then
      if sqlerrm <> 'TRANSPORT_EDIT_FORBIDDEN' then raise; end if;
    end;

    reset role;
    update public.subscriptions set trial_started_at=now()-interval '22 days',
      trial_expires_at=now()-interval '1 day' where event_id=eid;
    if not found then raise exception 'Trial expiry setup failed'; end if;
    set local role authenticated;
    perform set_config('request.jwt.claim.sub',actors[1]::text,true);
    begin
      perform public.save_workspace_transport_plan(eid,3,revised_plan);
      raise exception 'Expired owner saved transport plan';
    exception when insufficient_privilege then
      if sqlerrm <> 'TRANSPORT_EDIT_FORBIDDEN' then raise; end if;
    end;
    select * into strict loaded from public.get_workspace_transport_plan(eid);
    if loaded.version is distinct from 3 or loaded.plan is distinct from revised_plan then
      raise exception 'Expired owner did not see the unchanged plan';
    end if;
    reset role;
    raise exception 'Discard transport fixture' using errcode='Z0306';
  exception when sqlstate 'Z0306' then
    if sqlerrm <> 'Discard transport fixture' then raise; end if;
  end;
  if exists(select from public.events where id=eid)
     or exists(select from public.subscriptions where event_id=eid)
     or exists(select from public.subscription_events where event_id=eid)
     or exists(select from public.event_members where event_id=eid)
     or exists(select from public.workspace_permission_events where event_id=eid)
     or exists(select from public.guests where event_id=eid)
     or exists(select from public.transport_plans where event_id=eid)
     or exists(select from public.transport_vehicles where event_id=eid)
     or exists(select from public.transport_routes where event_id=eid)
     or exists(select from public.transport_assignments where event_id=eid) then
    raise exception 'Unexpected transport fixture after rollback';
  end if;
  perform set_config('qa.transport_sharing','verified',true);
end
$qa$;
select current_setting('qa.transport_sharing') as transport_sharing;
rollback;
