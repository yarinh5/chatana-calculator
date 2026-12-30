-- Run as one transaction on isolated QA first, then on verified Wedding only.
-- Use existing non-admin IDs only as role and FK references for a temporary event.
begin;
set local lock_timeout = '1s';
set local statement_timeout = '10s';

do $qa$
declare
  actors uuid[];
  eid uuid := gen_random_uuid();
  layout_a uuid := gen_random_uuid();
  layout_b uuid := gen_random_uuid();
  gid uuid;
  sides jsonb := '{"top":4,"right":0,"bottom":4,"left":0}';
  original jsonb;
  saved jsonb;
  legacy jsonb;
  cleared jsonb;
  invalid jsonb;
begin
  select array(select p.id from public.profiles p where p.is_active
    and not exists(select from public.user_roles r where r.user_id=p.id and r.role='admin')
    order by p.id limit 3) into actors;
  if cardinality(actors) <> 3 then raise exception 'Three non-admin profiles required'; end if;
  if has_function_privilege('anon','public.save_seating_layout(uuid,uuid,bigint,text,jsonb,boolean)','execute')
     or has_function_privilege('anon','public.list_seating_layouts(uuid)','execute')
     or has_table_privilege('authenticated','public.seating_tables','SELECT,INSERT,UPDATE,DELETE')
    then raise exception 'Unexpected seating grants'; end if;

  -- Deliberately discard the fixture even before the outer rollback.
  begin
    insert into public.events(id,owner_id,event_name) values(eid,actors[1],'qa-wedding-215-'||eid);
    insert into public.guest_settings(event_id) values(eid);
    insert into public.subscriptions(event_id) values(eid);
    insert into public.event_members(event_id,user_id,role,invited_by)
      values(eid,actors[2],'viewer',actors[1]);
    set local role authenticated;
    perform set_config('request.jwt.claim.sub',actors[1]::text,true);
    if current_user <> 'authenticated' or auth.uid() is distinct from actors[1]
      then raise exception 'Missing owner context'; end if;
    select g.id into strict gid from public.create_workspace_guest(eid,'QA',1) g;
    original := jsonb_build_object(
      'tables',jsonb_build_array(
        jsonb_build_object('id',gen_random_uuid(),'number',1,'shape','rectangle',
          'capacity',8,'x',200,'y',200,'rotation',0,'seatsBySide',sides),
        jsonb_build_object('id',gen_random_uuid(),'number',2,'shape','round',
          'capacity',8,'x',500,'y',200,'rotation',0)),
      'objects','[]'::jsonb);
    original := original || jsonb_build_object('assignments',jsonb_build_array(
      jsonb_build_object('id',gen_random_uuid(),'guestId',gid,'tableId',original#>>'{tables,0,id}',
        'memberId',null,'count',1,'seatNumber',8)));
    perform public.save_seating_layout(eid,layout_a,null,'A',original,false);
    select l.plan into strict saved from public.list_seating_layouts(eid) l
      where l.id=layout_a and l.is_active and l.version=1;
    if saved#>'{tables,0,seatsBySide}' is distinct from sides
       or (saved#>'{tables,1}') ? 'seatsBySide'
       or saved->'assignments' is distinct from original->'assignments'
      then raise exception 'Initial layout did not round-trip'; end if;

    -- Same table IDs in a different layout must not copy A's custom sides.
    saved := jsonb_set(saved,'{tables,0,rotation}','90');
    legacy := saved #- '{tables,0,seatsBySide}';
    cleared := jsonb_set(legacy,'{tables,0,seatsBySide}','null');
    perform public.save_seating_layout(eid,layout_b,null,'B',legacy,false);
    perform public.save_seating_layout(eid,layout_a,1,'A',legacy,false);
    if not exists(select from public.list_seating_layouts(eid) l
      where l.id=layout_a and l.is_active and l.version=2 and l.plan=saved)
      then raise exception 'Legacy edit lost custom sides or seat number'; end if;

    -- Change only the table definition. Bad updates must fail atomically.
    foreach invalid in array array[
      jsonb_set(saved,'{tables,0,seatsBySide,top}','3'),
      jsonb_set(saved,'{tables,0,seatsBySide}','{"top":5,"right":-1,"bottom":4,"left":0}'),
      jsonb_set(saved,'{tables,0,seatsBySide}','{"top":3.5,"right":0.5,"bottom":4,"left":0}'),
      jsonb_set(saved,'{tables,0,seatsBySide,top}','"4"'),
      jsonb_set(saved,'{tables,0,seatsBySide,right}','null'),
      jsonb_set(saved,'{tables,0,seatsBySide,extra}','0'),
      saved #- '{tables,0,seatsBySide,left}',
      jsonb_set(saved,'{tables,1,seatsBySide}',sides),
      jsonb_set(legacy,'{tables,0,shape}','"square"'),
      jsonb_set(legacy,'{tables,0,capacity}','9')
    ] loop
      begin
        perform public.save_seating_layout(eid,layout_a,2,'A',invalid,false);
        raise exception 'Invalid or incompatible distribution accepted';
      exception when check_violation then null;
      end;
    end loop;
    begin
      perform public.save_seating_layout(eid,layout_a,1,'A',cleared,false);
      raise exception 'Stale reset accepted';
    exception when sqlstate 'PT409' then
      if sqlerrm <> 'SEATING_VERSION_CONFLICT' then raise; end if;
    end;

    perform set_config('request.jwt.claim.sub',actors[2]::text,true);
    if not exists(select from public.list_seating_layouts(eid) l
      where l.id=layout_a and l.version=2 and l.plan=saved)
      then raise exception 'Viewer did not see the unchanged plan'; end if;
    begin
      perform public.save_seating_layout(eid,layout_a,2,'A',cleared,false);
      raise exception 'Viewer reset custom sides';
    exception when insufficient_privilege then null;
    end;
    perform set_config('request.jwt.claim.sub',actors[3]::text,true);
    begin
      perform public.list_seating_layouts(eid);
      raise exception 'Nonmember read layout';
    exception when insufficient_privilege then null;
    end;

    perform set_config('request.jwt.claim.sub',actors[1]::text,true);
    perform public.save_seating_layout(eid,layout_a,2,'A',cleared,false);
    if not exists(select from public.list_seating_layouts(eid) l
         where l.id=layout_a and l.is_active and l.version=3 and l.plan=legacy)
       or not exists(select from public.list_seating_layouts(eid) l
         where l.id=layout_b and not l.is_active and l.version=1 and l.plan=legacy)
      then raise exception 'Reset changed assignments or affected another layout'; end if;
    reset role;
    raise exception 'Discard QA fixture' using errcode='Z0215';
  exception when sqlstate 'Z0215' then
    if sqlerrm <> 'Discard QA fixture' then raise; end if;
  end;

  if exists(select from public.events where id=eid)
     or exists(select from public.subscriptions where event_id=eid)
     or exists(select from public.event_members where event_id=eid)
     or exists(select from public.workspace_permission_events where event_id=eid)
     or exists(select from public.guest_settings where event_id=eid)
     or exists(select from public.guests where event_id=eid)
     or exists(select from public.seating_layouts where event_id=eid)
     or exists(select from public.seating_tables where layout_id in (layout_a,layout_b))
     or exists(select from public.seating_assignments where event_id=eid)
    then raise exception 'Seating QA cleanup failed'; end if;
  perform set_config('qa.seating_sides','verified',true);
end
$qa$;
select current_setting('qa.seating_sides') as seating_sides;
rollback;
