-- Run as a single transaction, first in isolated QA, then only on verified Wedding.
-- Requires three active non-admin profiles. Their IDs are transient FK references only.
-- No existing event, profile, auth user, role, or subscription is edited.
-- No emails, messages, tokens, profile IDs or guest details in the result.
begin;
set local lock_timeout = '1s';
set local statement_timeout = '10s';

do $test$
declare
  actors uuid[];
  eid uuid := gen_random_uuid();
  fixture text := 'qa-wedding-130-' || eid;
  collaborator uuid;
  gid uuid;
  guest_member uuid;
  floor_id uuid := gen_random_uuid();
  alternate uuid := gen_random_uuid();
  first_table uuid := gen_random_uuid();
  second_table uuid := gen_random_uuid();
  journey uuid := gen_random_uuid();
  entry jsonb;
  response record;
  expected_at timestamptz;
  transport jsonb;
  original jsonb;
  revised jsonb;
  remaining jsonb;
  saved_version bigint;
begin
  select array(select p.id from public.profiles p where p.is_active
    and not exists (select from public.user_roles r where r.user_id=p.id and r.role='admin')
    order by p.id limit 3) into actors;
  if cardinality(actors) <> 3 then raise exception 'Three non-admin test actors required'; end if;

  -- Roll back this block even if a client fails to include the outer rollback.
  begin
    insert into public.events(id, owner_id, event_name) values(eid, actors[1], fixture);
    insert into public.guest_settings(event_id) values(eid);
    insert into public.subscriptions(event_id) values(eid);
    insert into public.event_members(event_id, user_id, role, invited_by)
      values(eid, actors[2], 'guest_manager', actors[1]) returning id into collaborator;

    -- Import only the selected entry. Replayed requests and duplicate numbers stay distinct.
    set local role authenticated;
    perform set_config('request.jwt.claim.sub',actors[1]::text,true);
    if current_user <> 'authenticated' or auth.uid() is distinct from actors[1]
      then raise exception 'Missing owner'; end if;
    insert into public.guest_categories (event_id,name,color,sort_order)
      values(eid,'משפחה','#2563eb',0);
    entry := jsonb_build_object('_event_id',eid,'_request_id',gen_random_uuid(),
      '_full_name',fixture,'_first_name','דנה','_phone','+12025550107',
      '_group_size',4,'_group_category','משפחה','_side','כלה');
    select * into strict response from public.import_workspace_contacts(eid,jsonb_build_array(entry));
    gid := response.imported_guest_id;
    if response.outcome is distinct from 'created' or gid is null then raise exception 'Import failed'; end if;
    select * into strict response from public.import_workspace_contacts(eid,jsonb_build_array(entry));
    if response.outcome is distinct from 'replayed' or response.imported_guest_id is distinct from gid
      then raise exception 'Retry mismatch'; end if;
    select * into strict response from public.import_workspace_contacts(eid,jsonb_build_array(
      entry || jsonb_build_object('_request_id',gen_random_uuid(),'_first_name','שירה')));
    if response.outcome is distinct from 'duplicate'
       or (select count(*) from public.list_workspace_guests(eid)) <> 1
       or (select first_name from public.list_workspace_guest_recipient_names(eid) where guest_id=gid)
          is distinct from 'דנה' then raise exception 'Duplicate changed the invitation'; end if;
    if exists(select from public.list_workspace_rsvps(eid) where status <> 'not_sent' or link_active
        or confirmed_count is not null) then raise exception 'Import triggered an invitation'; end if;
    select * into strict response from public.update_workspace_guest_details(
      _guest_id=>gid, _phone=>'+12025550107', _side=>'כלה', _group_category=>'משפחה',
      _needs_transport=>true, _pickup_location=>'איסוף בדיקה');
    if response.group_size is distinct from 4 or response.side is distinct from 'כלה'
       or response.group_category is distinct from 'משפחה' then raise exception 'Group details changed'; end if;
    insert into public.guest_members (guest_id,full_name) values(gid,'דנה') returning id into guest_member;
    perform public.set_guest_rsvp_state(_guest_id=>gid,_status=>'partially_confirmed',_confirmed_count=>2);

    transport := jsonb_build_object(
      'vehicles',jsonb_build_array(jsonb_build_object('id',journey,'label','QA','capacity',4)),
      'routes',jsonb_build_array(jsonb_build_object('id','pickup:qa','label','QA',
        'pickupLocation','איסוף בדיקה','vehicleId',journey)),
      'assignments',jsonb_build_array(jsonb_build_object('guestId',gid,'routeId','pickup:qa')));
    perform public.save_workspace_transport_plan(eid,null,transport);
    if (select plan->'assignments' from public.get_workspace_transport_plan(eid))
       is distinct from transport->'assignments' then raise exception 'Transport not linked'; end if;

    -- Seating planning is available before Premium. Keep one named seat and a separate alternative.
    original := jsonb_build_object(
      'tables',jsonb_build_array(
        jsonb_build_object('id',first_table,'number',1,'name','QA','shape','round',
          'x',250,'y',200,'capacity',1,'rotation',0),
        jsonb_build_object('id',second_table,'number',2,'name','QA','shape','square',
          'x',600,'y',250,'capacity',5,'rotation',0)),
      'objects','[]'::jsonb,
      'assignments',jsonb_build_array(jsonb_build_object('id',gen_random_uuid(),'guestId',gid,
         'tableId',first_table,'memberId',guest_member,'count',1,'seatNumber',1)));
    -- The first ordinary save establishes the active plan. Later ordinary creates do not replace it.
    perform public.save_seating_layout(eid,floor_id,null,fixture,original,false);
    perform public.save_seating_layout(eid,alternate,null,'QA alternative',original,false);
    perform set_config('request.jwt.claim.sub',actors[2]::text,true);
    select l.plan,l.version into strict original,saved_version from public.list_seating_layouts(eid) l
      where l.is_active and l.id=floor_id;
    if saved_version <> 1 then raise exception 'Ordinary alternative changed initial revision'; end if;
    remaining := jsonb_build_object('id',gen_random_uuid(),'guestId',gid,
      'tableId',second_table,'memberId',null,'count',3,'seatNumber',null);
    begin
      perform public.save_seating_layout(eid,floor_id,saved_version,fixture,
        jsonb_insert(original,'{assignments,-1}',remaining||jsonb_build_object('tableId',first_table),true),false);
      raise exception 'Exceeded table capacity';
    exception when invalid_parameter_value then
      if sqlerrm <> 'SEATING_TABLE_OVER_CAPACITY' then raise; end if;
    end;
    begin
      perform public.save_seating_layout(eid,floor_id,saved_version,fixture,
        jsonb_insert(original,'{assignments,-1}',remaining||'{"count":4}'::jsonb,true),false);
      raise exception 'Exceeded invitation size';
    exception when invalid_parameter_value then
      if sqlerrm <> 'SEATING_GROUP_OVER_ASSIGNED' then raise; end if;
    end;
    revised := jsonb_insert(original,'{assignments,-1}',remaining,true);
    select * into strict response from public.save_seating_layout(eid,floor_id,saved_version,fixture,revised,false);
    if response.version is distinct from saved_version+1 then raise exception 'Missing version change'; end if;
    begin
      perform public.save_seating_layout(eid,floor_id,saved_version,fixture,original,false);
      raise exception 'Accepted obsolete plan';
    exception when sqlstate 'PT409' then
      if sqlerrm <> 'SEATING_VERSION_CONFLICT' then raise; end if;
    end;
    if not exists(select from public.list_seating_layouts(eid) l where l.id=floor_id and l.is_active
        and l.plan @> revised and revised @> l.plan)
       or not exists(select from public.list_seating_layouts(eid) l where l.id=alternate and not l.is_active
        and l.plan=original and l.version=1)
      then raise exception 'Missing seat or changed alternative'; end if;
    -- Check-in is separate from planning. Verify the same guest is still tied to the same seats.
    reset role;
    update public.subscriptions set plan='premium',premium_started_at=now(),
      premium_expires_at=now()+interval '1 month' where event_id=eid;
    set local role authenticated;
    perform set_config('request.jwt.claim.sub',actors[2]::text,true);
    select updated_at into strict expected_at from public.list_workspace_guests(eid) where id=gid;
    begin
      perform public.set_workspace_guest_reception(eid,gid,expected_at-interval '1 second',1);
      raise exception 'Obsolete check-in accepted';
    exception when sqlstate 'PT409' then
      if sqlerrm <> 'GUEST_RECEPTION_CONFLICT' then raise; end if;
    end;
    select * into strict response from public.set_workspace_guest_reception(eid,gid,expected_at,1);
    if response.arrived_count is distinct from 1
       or (select confirmed_count from public.list_workspace_rsvps(eid) where guest_id=gid) is distinct from 2
       or not exists(select from public.list_seating_layouts(eid) l
         where l.id=floor_id and l.plan @> revised and revised @> l.plan)
      then raise exception 'Attendance changed RSVP or placements'; end if;

    -- Switching A to B and back must invalidate the first station's old version even
    -- though A is active again. Neither switch may alter seats or check-in counts.
    perform set_config('request.jwt.claim.sub',actors[1]::text,true);
    if public.activate_seating_layout(alternate,1) is distinct from true
      then raise exception 'Could not activate second plan'; end if;
    perform set_config('request.jwt.claim.sub',actors[2]::text,true);
    if not exists(select from public.list_seating_layouts(eid) l
      where l.id=alternate and l.version=2 and l.is_active and l.plan=original)
      or not exists(select from public.list_seating_layouts(eid) l
        where l.id=floor_id and l.version=saved_version+2 and not l.is_active
          and l.plan @> revised and revised @> l.plan)
      then raise exception 'Wrong reception map or changed placements after activation'; end if;
    begin
      perform public.activate_seating_layout(floor_id,saved_version+1);
      raise exception 'Stale activation succeeded';
    exception when sqlstate 'PT409' then
      if sqlerrm <> 'SEATING_VERSION_CONFLICT' then raise; end if;
    end;
    if public.activate_seating_layout(floor_id,saved_version+2) is distinct from true
      then raise exception 'Could not restore first plan'; end if;
    begin
      perform public.save_seating_layout(eid,floor_id,saved_version+1,fixture,original,false);
      raise exception 'Pre-switch assignment replaced current seats';
    exception when sqlstate 'PT409' then
      if sqlerrm <> 'SEATING_VERSION_CONFLICT' then raise; end if;
    end;
    if (select count(*) from public.list_seating_layouts(eid) l where l.is_active) <> 1
      or not exists(select from public.list_seating_layouts(eid) l
        where l.id=floor_id and l.is_active and l.version=saved_version+3
          and l.plan @> revised and revised @> l.plan)
      or not exists(select from public.list_seating_layouts(eid) l
        where l.id=alternate and not l.is_active and l.version=3 and l.plan=original)
      or (select arrived_count from public.list_workspace_guests(eid) where id=gid) is distinct from 1
      or (select confirmed_count from public.list_workspace_rsvps(eid) where guest_id=gid) is distinct from 2
      then raise exception 'Switching layouts changed active plan, RSVP or arrival'; end if;
    perform set_config('request.jwt.claim.sub',actors[1]::text,true);
    if public.update_event_member_role(collaborator,'viewer') is distinct from true then
      raise exception 'Unable to switch to viewer'; end if;
    perform set_config('request.jwt.claim.sub',actors[2]::text,true);
    if (select count(*) from public.list_seating_layouts(eid)) <> 2 then
      raise exception 'Viewer could not read plans'; end if;
    begin
      perform public.activate_seating_layout(alternate,3);
      raise exception 'Viewer switched reception layout';
    exception when insufficient_privilege then null;
    end;
    begin
      perform public.save_seating_layout(eid,floor_id,saved_version+3,fixture,original,false);
      raise exception 'Viewer edited reception plan';
    exception when insufficient_privilege then null;
    end;
    perform set_config('request.jwt.claim.sub',actors[3]::text,true);
    begin
      perform public.list_seating_layouts(eid);
      raise exception 'Nonmember read layout';
    exception when insufficient_privilege then null;
    end;

    reset role;
    update public.subscriptions set premium_started_at=now()-interval '3 days',
      premium_expires_at=now()-interval '1 day' where event_id=eid;
    set local role authenticated;
    perform set_config('request.jwt.claim.sub',actors[1]::text,true);
    if (select count(*) from public.list_seating_layouts(eid)) <> 2 then
      raise exception 'Expired owner cannot view history'; end if;
    begin
      perform public.activate_seating_layout(alternate,3);
      raise exception 'Expired owner switched reception layout';
    exception when insufficient_privilege then null;
    end;
    begin
      perform public.save_seating_layout(eid,floor_id,saved_version+3,fixture,original,false);
      raise exception 'Expired owner changed seats';
    exception when insufficient_privilege then null;
    end;
    reset role;

    raise exception 'Discard all QA changes' using errcode='Z0130';
  exception when sqlstate 'Z0130' then
    if sqlerrm <> 'Discard all QA changes' then raise; end if;
  end;
  if exists(select from public.events where id=eid)
     or exists(select from public.guests where event_id=eid)
     or exists(select from public.guest_import_requests where event_id=eid)
     or exists(select from public.seating_layouts where event_id=eid)
     or exists(select from public.seating_assignments where event_id=eid)
     or exists(select from public.transport_plans where event_id=eid)
     or exists(select from public.guest_recipient_names where event_id=eid)
    then raise exception 'Unexpected rows after subtransaction'; end if;
  perform set_config('qa.reception_result','verified',true);
end
$test$;

select current_setting('qa.reception_result') as reception_qa;
rollback;
