-- Run intact, first in isolated QA, then only on verified Wedding.
-- Three active non-admin profiles supply temporary references and local role contexts.
-- Exercises RPCs and Storage policy predicates, not file transfer. No Auth or Storage writes.
begin;
set local lock_timeout = '1s';
set local statement_timeout = '10s';

do $qa$
declare
  actors uuid[];
  eid uuid := gen_random_uuid();
  membership uuid;
  main_id uuid := gen_random_uuid();
  copy_id uuid := gen_random_uuid();
  owner_id_pending uuid := gen_random_uuid();
  editor_id_pending uuid := gen_random_uuid();
  shared_image uuid := gen_random_uuid();
  prefix text := eid::text || '/seating/';
  owner_path text := prefix || owner_id_pending;
  editor_path text := prefix || editor_id_pending;
  shared_path text := prefix || shared_image;
  blank jsonb := '{"tables":[],"objects":[],"assignments":[]}';
  detach jsonb := blank || '{"background":null}'::jsonb;
begin
  select array(select p.id from public.profiles p where p.is_active
    and not exists(select from public.user_roles r where r.user_id=p.id and r.role='admin')
    order by p.id limit 3) into actors;
  if cardinality(actors) <> 3 then raise exception 'Missing non-admin references'; end if;
  if has_function_privilege('anon','public.begin_seating_background_upload(uuid,uuid)','execute')
     or has_function_privilege('anon','private.seating_background_access(text,boolean)','execute')
     or has_function_privilege('authenticated','private.save_seating_background(uuid,uuid,jsonb)','execute')
     or has_table_privilege('authenticated','private.seating_background_files','SELECT,INSERT,UPDATE,DELETE')
     or has_table_privilege('authenticated','private.seating_background_links','SELECT,INSERT,UPDATE,DELETE')
    then raise exception 'Unexpected background grants'; end if;
  if exists(select from storage.objects where bucket_id='wedding-documents'
      and name in (owner_path,editor_path,shared_path))
    then raise exception 'Fixture requires unused paths'; end if;

  begin
    insert into public.events(id,owner_id,event_name) values(eid,actors[1],'qa-background-324-'||eid);
    insert into public.subscriptions(event_id) values(eid);
    insert into public.event_members(event_id,user_id,role,invited_by)
      values(eid,actors[2],'guest_manager',actors[1]) returning id into membership;
    set local role authenticated;
    perform set_config('request.jwt.claim.sub',actors[1]::text,true);
    if current_user <> 'authenticated' or auth.uid() is distinct from actors[1]
       or private.subscription_status(eid) is distinct from 'trial_active'
       or private.seating_background_access(owner_path,true) is distinct from false
      then raise exception 'Unexpected owner context or unreserved upload allowed'; end if;

    perform public.save_seating_layout(eid,main_id,null,'Main',blank,false);
    perform public.save_seating_layout(eid,copy_id,null,'Copy',blank,false);
    -- A retry must find the same pending slot without reporting a stored object.
    for attempt in 1..2 loop
      if public.begin_seating_background_upload(eid,owner_id_pending) is distinct from false
        then raise exception 'Unexpected reservation result'; end if;
    end loop;
    if private.seating_background_access(owner_path,true) is distinct from true
       or private.seating_background_access(owner_path,false) is distinct from false
      then raise exception 'Unexpected owner access to pending image'; end if;
    begin
      perform public.save_seating_layout(eid,copy_id,1,'Invalid',blank || jsonb_build_object(
        'background',jsonb_build_object('id',owner_id_pending,'fit','contain','scale',1,'opacity',1)),true);
      raise exception 'Attached missing object';
    exception when invalid_parameter_value then
      if sqlerrm <> 'SEATING_BACKGROUND_UNAVAILABLE' then raise; end if;
    end;
    if (select count(*) from public.list_seating_layouts(eid) l
        where l.version=1 and not (l.plan ? 'background') and
          ((l.id=main_id and l.name='Main' and l.is_active)
           or (l.id=copy_id and l.name='Copy' and not l.is_active))) <> 2
      then raise exception 'Rejected attachment changed a layout or activation'; end if;

    perform set_config('request.jwt.claim.sub',actors[2]::text,true);
    if private.seating_background_access(owner_path,true) is distinct from false
      then raise exception 'Other editor could upload to owner reservation'; end if;
    begin
      perform public.begin_seating_background_upload(eid,owner_id_pending);
      raise exception 'Other editor took over reservation';
    exception when sqlstate 'PT409' then
      if sqlerrm <> 'SEATING_UPLOAD_CONFLICT' then raise; end if;
    end;
    if public.begin_seating_background_upload(eid,editor_id_pending) is distinct from false
      then raise exception 'Unexpected editor reservation result'; end if;
    if private.seating_background_access(editor_path,true) is distinct from true
      then raise exception 'Editor cannot upload to own reservation'; end if;
    reset role;

    -- Simulate a previously published background in metadata only. Never create a blob.
    insert into private.seating_background_files(event_id,image_id,object_path,created_by,published,unlinked_at)
      values(eid,shared_image,shared_path,actors[1],true,null);
    insert into private.seating_background_links(event_id,layout_id,image_id,fit,scale,opacity)
      values(eid,main_id,shared_image,'contain',1,1),(eid,copy_id,shared_image,'cover',1,0.5);
    set local role authenticated;
    perform set_config('request.jwt.claim.sub',actors[1]::text,true);
    if private.seating_background_access(shared_path,true) is distinct from false
       or public.update_event_member_role(membership,'viewer') is distinct from true
      then raise exception 'Published object mutable or role change failed'; end if;
    for i in 2..3 loop
      perform set_config('request.jwt.claim.sub',actors[i]::text,true);
      if auth.uid() is distinct from actors[i]
         or private.seating_background_access(shared_path,false) is distinct from (i=2)
         or private.seating_background_access(editor_path,true) is distinct from false
         or private.seating_background_access(editor_path,false) is distinct from false
        then raise exception 'Unexpected viewer or outsider access'; end if;
      begin
        perform public.begin_seating_background_upload(eid,editor_id_pending);
        raise exception 'Viewer or outsider could reserve';
      exception when insufficient_privilege then
        if sqlerrm <> 'SEATING_EDIT_FORBIDDEN' then raise; end if;
      end;
    end loop;

    perform set_config('request.jwt.claim.sub',actors[1]::text,true);
    perform public.save_seating_layout(eid,main_id,1,'Main',detach,false);
    perform set_config('request.jwt.claim.sub',actors[2]::text,true);
    if private.seating_background_access(shared_path,false) is distinct from true
       or not exists(select from public.list_seating_layouts(eid) l
        where l.id=copy_id and l.plan->'background'->>'id'=shared_image::text)
      then raise exception 'Lost access while another layout still uses the image'; end if;
    reset role;

    update public.subscriptions set trial_started_at=now()-interval '22 days',
      trial_expires_at=now()-interval '1 day' where event_id=eid;
    set local role authenticated;
    perform set_config('request.jwt.claim.sub',actors[1]::text,true);
    if private.subscription_status(eid) is distinct from 'trial_expired'
       or private.seating_background_access(shared_path,false) is distinct from true
       or private.seating_background_access(owner_path,true) is distinct from false
      then raise exception 'Expired subscription did not become read-only'; end if;
    begin
      perform public.save_seating_layout(eid,copy_id,1,'Copy',detach,false);
      raise exception 'Expired owner detached background';
    exception when insufficient_privilege then
      if sqlerrm <> 'SEATING_EDIT_FORBIDDEN' then raise; end if;
    end;
    reset role;
    update public.subscriptions set trial_started_at=now(),trial_expires_at=now()+interval '21 days'
      where event_id=eid;
    set local role authenticated;
    perform set_config('request.jwt.claim.sub',actors[1]::text,true);
    perform public.save_seating_layout(eid,copy_id,1,'Copy',detach,false);
    if private.seating_background_access(shared_path,false) is distinct from false
      then raise exception 'Read access survived last unlink'; end if;
    reset role;
    if not exists(select from private.seating_background_files
        where event_id=eid and image_id=shared_image and unlinked_at is not null)
       or exists(select from private.seating_background_links where event_id=eid)
      then raise exception 'Last unlink did not start retention'; end if;

    raise exception 'Discard QA fixture' using errcode='Z0324';
  exception when sqlstate 'Z0324' then
    if sqlerrm <> 'Discard QA fixture' then raise; end if;
  end;
  if exists(select from public.events where id=eid)
     or exists(select from public.subscriptions where event_id=eid)
     or exists(select from public.event_members where event_id=eid)
     or exists(select from public.workspace_permission_events where event_id=eid)
     or exists(select from public.seating_layouts where event_id=eid)
     or exists(select from private.seating_background_files where event_id=eid)
     or exists(select from private.seating_background_links where event_id=eid)
     or exists(select from private.document_cleanup_jobs where object_path in (owner_path,editor_path,shared_path))
     or exists(select from private.document_path_registry where object_path_hash in
       (extensions.digest(owner_path,'sha256'),extensions.digest(editor_path,'sha256')))
    then raise exception 'Background fixture cleanup failed'; end if;
  perform set_config('qa.seating_background','verified',true);
end
$qa$;
select current_setting('qa.seating_background') as seating_background;
rollback;
