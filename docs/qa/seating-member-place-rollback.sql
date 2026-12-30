-- Run as one transaction in isolated QA first, then only on verified Wedding.
-- One active non-admin profile is referenced only as owner and actor of a new event.
-- No messages, public links or changes to existing records.
begin;
set local lock_timeout = '1s';
set local statement_timeout = '10s';

do $qa$
declare
  actor uuid;
  eid uuid := gen_random_uuid();
  lid uuid := gen_random_uuid();
  tid uuid := gen_random_uuid();
  gid uuid;
  first_member uuid;
  late_member uuid;
  base jsonb;
  seat_one jsonb;
  seat_two jsonb;
  allotment jsonb;
  expected jsonb;
  saved jsonb;
  rejected_key text;
begin
  select p.id into actor from public.profiles p where p.is_active
    and not exists(select from public.user_roles r where r.user_id=p.id and r.role='admin')
    order by p.id limit 1;
  if actor is null then raise exception 'Active non-admin profile required'; end if;

  -- Discard the fixture inside the DO block even if the caller omits the final rollback.
  begin
    insert into public.events(id,owner_id,event_name) values(eid,actor,'qa-wedding-229-'||eid);
    insert into public.guest_settings(event_id) values(eid);
    insert into public.subscriptions(event_id) values(eid);
    set local role authenticated;
    perform set_config('request.jwt.claim.sub',actor::text,true);
    if current_user <> 'authenticated' or auth.uid() is distinct from actor
      then raise exception 'Missing owner context'; end if;

    select i.imported_guest_id into strict gid from public.import_workspace_contacts(
      eid, jsonb_build_array(jsonb_build_object('_event_id',eid,'_request_id',gen_random_uuid(),
        '_full_name','QA family','_first_name','Ari','_group_size',3,'_phone','+12025550107'))
    ) i where i.outcome='created';
    perform public.set_guest_rsvp_state(_guest_id=>gid,_status=>'confirmed');
    insert into public.guest_members(guest_id,full_name,position)
      values(gid,'Ari',0) returning id into first_member;
    base := jsonb_build_object('tables',jsonb_build_array(jsonb_build_object(
      'id',tid,'number',7,'shape','round','capacity',3,'x',500,'y',310,'rotation',0)),
      'objects','[]'::jsonb);
    seat_one := jsonb_build_object('id',gen_random_uuid(),'tableId',tid,'guestId',gid,
      'memberId',first_member,'count',1,'seatNumber',1);
    allotment := jsonb_build_object('id',gen_random_uuid(),'tableId',tid,'guestId',gid,
      'memberId',null,'count',2,'seatNumber',null);

    for revision in 1..7 loop
      if revision=1 then
        expected := jsonb_build_array(seat_one,allotment);
      elsif revision=2 then
        -- The second name arrives only after all three places have been reserved.
        insert into public.guest_members(guest_id,full_name,position)
          values(gid,'Tal',1) returning id into late_member;
        allotment := allotment || '{"count":1}'::jsonb;
        seat_two := seat_one || jsonb_build_object('id',gen_random_uuid(),
          'memberId',late_member,'seatNumber',2);
        expected := jsonb_build_array(seat_one,allotment,seat_two);
      elsif revision=3 then
        -- Both failed edits must leave version 2 available for the explicit name removal.
        begin
          perform public.save_seating_layout(eid,lid,2,'QA',base || jsonb_build_object(
            'assignments',jsonb_set(expected,'{2,memberId}',to_jsonb(first_member))),false);
          raise exception 'Duplicate member accepted';
        exception when unique_violation then
          get stacked diagnostics rejected_key = constraint_name;
          if rejected_key is distinct from 'seating_assignments_member_once_idx' then raise; end if;
        end;
        expected := jsonb_set(expected,'{2,memberId}','null'::jsonb);
        begin
          perform public.save_seating_layout(eid,lid,1,'QA',base || jsonb_build_object(
            'assignments',expected),false);
          raise exception 'Stale name removal accepted';
        exception when sqlstate 'PT409' then
          if sqlerrm <> 'SEATING_VERSION_CONFLICT' then raise; end if;
        end;
      elsif revision=4 then
        -- Reuse the same row and seat after clearing only the personal association.
        expected := jsonb_build_array(seat_one,allotment,seat_two);
      elsif revision=5 then
        -- The remaining place has no member. Numbering it still checks occupancy and capacity.
        begin
          perform public.save_seating_layout(eid,lid,4,'QA',base || jsonb_build_object(
            'assignments',jsonb_set(expected,'{1,seatNumber}','2'::jsonb)),false);
          raise exception 'Anonymous place reused an occupied seat';
        exception when unique_violation then
          get stacked diagnostics rejected_key = constraint_name;
          if rejected_key is distinct from 'seating_assignments_one_per_seat_idx' then raise; end if;
        end;
        begin
          perform public.save_seating_layout(eid,lid,4,'QA',base || jsonb_build_object(
            'assignments',jsonb_set(expected,'{1,seatNumber}','4'::jsonb)),false);
          raise exception 'Anonymous place outside capacity accepted';
        exception when sqlstate '22023' then
          if sqlerrm <> 'SEATING_SEAT_OUTSIDE_CAPACITY' then raise; end if;
        end;
        expected := jsonb_set(expected,'{1,seatNumber}','3'::jsonb);
      elsif revision=6 then
        expected := jsonb_set(expected,'{1,seatNumber}','null'::jsonb);
      else
        expected := jsonb_set(expected,'{1,seatNumber}','3'::jsonb);
      end if;

      perform public.save_seating_layout(eid,lid,nullif(revision-1,0),'QA',
        base || jsonb_build_object('assignments',expected),revision=1);
      select l.plan into strict saved from public.list_seating_layouts(eid) l
        where l.id=lid and l.is_active and l.version=revision;
      -- The RPC sorts assignments by UUID; match every field without depending on order.
      if (saved @> base) is not true
         or jsonb_array_length(saved->'assignments') is distinct from jsonb_array_length(expected)
         or ((saved->'assignments') @> expected and expected @> (saved->'assignments')) is not true
         or (select sum((a->>'count')::integer) from jsonb_array_elements(saved->'assignments') a)
            is distinct from 3
         or not exists(select from public.list_workspace_rsvps(eid) r where r.guest_id=gid
           and r.group_size=3 and r.status='confirmed' and r.confirmed_count=3 and not r.link_active)
        then raise exception 'Seat or RSVP mismatch at revision %', revision; end if;
    end loop;
    reset role;
    if (select count(*) from public.guest_members where guest_id=gid) <> 2
      then raise exception 'Seat numbering changed member count'; end if;
    if exists(select from public.guest_rsvp_links where guest_id=gid)
      then raise exception 'Unexpected public invitation'; end if;
    raise exception 'Discard QA fixture' using errcode='Z0229';
  exception when sqlstate 'Z0229' then
    if sqlerrm <> 'Discard QA fixture' then raise; end if;
  end;

  if exists(select from public.events where id=eid)
     or exists(select from public.subscriptions where event_id=eid)
     or exists(select from public.guest_settings where event_id=eid)
     or exists(select from public.guests where event_id=eid)
     or exists(select from public.guest_members where guest_id=gid)
     or exists(select from public.guest_import_requests where event_id=eid)
     or exists(select from public.guest_recipient_names where event_id=eid)
     or exists(select from public.guest_rsvps where guest_id=gid)
     or exists(select from public.guest_rsvp_events where event_id=eid)
     or exists(select from public.seating_layouts where event_id=eid)
     or exists(select from public.seating_tables where layout_id=lid)
     or exists(select from public.seating_assignments where event_id=eid)
    then raise exception 'Member seat QA cleanup failed'; end if;
  perform set_config('qa.seating_member_place','verified',true);
end
$qa$;
select current_setting('qa.seating_member_place') as seating_member_place;
rollback;
