-- Run as one transaction, first on isolated QA and then only on verified Wedding.
-- Three active, non-admin profile IDs serve only as transient FK and role references.
-- No login, existing workspace changes, invitations, generated links or external calls.
-- Lock contention is covered separately on the isolated stack only.
begin;
set local lock_timeout = '1s';
set local statement_timeout = '10s';

do $qa$
declare
  eid uuid := gen_random_uuid();
  actors uuid[];
  manager uuid;
  guest_a uuid;
  guest_b uuid;
  batch jsonb;
  edits jsonb;
  draft jsonb;
  original jsonb;
  row_b record;
  revision bigint;
  access_case text;
begin
  select array(select p.id from public.profiles p where p.is_active
    and not exists(select from public.user_roles r where r.user_id=p.id and r.role='admin')
    order by p.id limit 3) into actors;
  if cardinality(actors) <> 3 then raise exception 'Three non-admin profile references required'; end if;
  if has_function_privilege('anon','public.save_workspace_rsvp_campaign_draft(uuid,bigint,jsonb)','execute')
     or has_function_privilege('anon','public.save_workspace_recipient_names(uuid,jsonb)','execute')
     or has_table_privilege('authenticated','public.guest_recipient_names','SELECT,INSERT,UPDATE,DELETE')
     or has_table_privilege('authenticated','public.rsvp_campaign_drafts','SELECT,INSERT,UPDATE,DELETE')
    then raise exception 'Unexpected grants'; end if;

  -- The success path explicitly aborts this subtransaction before checking cleanup.
  begin
    insert into public.events(id,owner_id,event_name) values(eid,actors[1],'qa-wedding-214-'||eid);
    insert into public.guest_settings(event_id,rsvp_collect_dietary) values(eid,false);
    insert into public.subscriptions(event_id) values(eid);
    insert into public.event_members(event_id,user_id,role,invited_by)
      values(eid,actors[2],'guest_manager',actors[1]) returning id into manager;
    set local role authenticated;
    perform set_config('request.jwt.claim.sub',actors[1]::text,true);
    if current_user <> 'authenticated' or auth.uid() is distinct from actors[1]
      then raise exception 'Missing owner context'; end if;

    batch := jsonb_build_array(
      jsonb_build_object('_event_id',eid,'_request_id',gen_random_uuid(),'_full_name','QA A',
        '_phone','+12025550101','_group_size',2,'_first_name','אור'),
      jsonb_build_object('_event_id',eid,'_request_id',gen_random_uuid(),'_full_name','QA B',
        '_phone','+12025550102','_group_size',1,'_first_name','רון'));
    select r.imported_guest_id into strict guest_a from public.import_workspace_contacts(eid,batch) r
      where r.input_index=0 and r.outcome='created';
    select id into strict guest_b from public.list_workspace_guests(eid) where phone='+12025550102';
    if (select count(*) from public.list_workspace_guest_recipient_names(eid)) <> 2
       or (select count(*) from public.list_workspace_rsvps(eid)) <> 2
      then raise exception 'Import did not commit both names and groups'; end if;
    edits := jsonb_build_array(
      jsonb_build_object('guest_id',guest_a,'expected_phone','+12025550101','expected_name','אור','first_name','אורי'),
      jsonb_build_object('guest_id',guest_b,'expected_phone','+12025550102','expected_name','רון','first_name','רוני'));
    perform set_config('request.jwt.claim.sub',actors[2]::text,true);
    if public.save_workspace_recipient_names(eid,edits) is distinct from 2 then
      raise exception 'Manager batch failed'; end if;
    draft := jsonb_build_object('selectionKind','manual_awaiting_only','category','','side','משותף',
      'manualGuestIds',jsonb_build_array(guest_b,guest_a),'senderSource','central',
      'template','היי $שם_פרטי, נשמח לראותך $קישור');
    select version into strict revision from public.save_workspace_rsvp_campaign_draft(eid,null,draft);
    if revision <> 1 then raise exception 'Unexpected initial version'; end if;

    -- An old name in the second entry must not allow a partial update of the first.
    edits := jsonb_set(edits,'{0,expected_name}','"אורי"');
    edits := jsonb_set(edits,'{0,first_name}','"אביב"');
    perform set_config('request.jwt.claim.sub',actors[1]::text,true);
    begin
      perform public.save_workspace_recipient_names(eid,edits);
      raise exception 'Stale name accepted';
    exception when sqlstate 'PT409' then
      if sqlerrm <> 'RECIPIENT_CHANGED' then raise; end if;
    end;
    if (select first_name from public.list_workspace_guest_recipient_names(eid) where guest_id=guest_a)
       is distinct from 'אורי' then raise exception 'Partial name update'; end if;

    select * into strict row_b from public.list_workspace_guests(eid) where id=guest_b;
    perform public.save_workspace_guest_details(eid,guest_b,row_b.updated_at,'QA B',1,'+12025550103');
    -- With the expected name now null, only the stale phone should stop the update.
    edits := jsonb_set(edits,'{1,expected_name}','null');
    begin
      perform public.save_workspace_recipient_names(eid,edits);
      raise exception 'Stale phone accepted';
    exception when sqlstate 'PT409' then
      if sqlerrm <> 'RECIPIENT_CHANGED' then raise; end if;
    end;
    if (select count(*) from public.import_workspace_contacts(eid,batch) r
        where r.outcome='replayed' and r.imported_guest_id in (guest_a,guest_b)) <> 2
       or exists(select from public.list_workspace_guest_recipient_names(eid) where guest_id=guest_b)
       or (select first_name from public.list_workspace_guest_recipient_names(eid) where guest_id=guest_a)
          is distinct from 'אורי'
       or (select guest_phone from public.list_workspace_rsvps(eid) where guest_id=guest_b)
          is distinct from '+12025550103'
      then raise exception 'Replay changed identity'; end if;

    perform public.set_guest_rsvp_state_if_current(guest_a,
      '{"group_size":2,"status":"not_sent","confirmed_count":null,"note":null,
        "rsvp_collect_dietary":false,"dietary_notes":null}'::jsonb,'partially_confirmed',1);
    select version into strict revision from public.save_workspace_rsvp_campaign_draft(
      eid,1,draft||'{"senderSource":"couple","selectionKind":"manual_unanswered"}'::jsonb);
    select d.draft into strict original from public.get_workspace_rsvp_campaign_draft(eid) d;
    if revision <> 2 or original->>'senderSource' is distinct from 'couple'
       or original->>'selectionKind' is distinct from 'manual_unanswered'
       or original->'manualGuestIds' is distinct from draft->'manualGuestIds'
       or original->>'template' is distinct from draft->>'template'
      then raise exception 'Draft contract mismatch'; end if;
    perform set_config('request.jwt.claim.sub',actors[2]::text,true);
    begin
      perform public.save_workspace_rsvp_campaign_draft(eid,1,draft);
      raise exception 'Obsolete draft changed audience';
    exception when sqlstate 'PT409' then
      if sqlerrm <> 'RSVP_CAMPAIGN_VERSION_CONFLICT' then raise; end if;
    end;
    perform set_config('request.jwt.claim.sub',actors[1]::text,true);
    if public.update_event_member_role(manager,'viewer') is distinct from true then
      raise exception 'Failed to switch editor to viewer'; end if;

    -- Viewer, unrelated user and expired owner. Test with otherwise valid edit payloads.
    edits := jsonb_set(edits,'{1,expected_phone}','"+12025550103"');
    foreach access_case in array array['viewer','outsider','expired_owner'] loop
      if access_case='expired_owner' then
        reset role;
        update public.subscriptions set trial_started_at=now()-interval '22 days',
          trial_expires_at=now()-interval '1 day' where event_id=eid;
        set local role authenticated;
      end if;
      perform set_config('request.jwt.claim.sub', (case access_case
        when 'viewer' then actors[2] when 'outsider' then actors[3] else actors[1] end)::text,true);
      if access_case='outsider' then
        if exists(select from public.list_workspace_rsvps(eid)) then raise exception 'Outsider saw RSVP rows'; end if;
        begin
          perform public.list_workspace_guest_recipient_names(eid);
          raise exception 'Outsider saw names';
        exception when raise_exception then
          if sqlerrm <> 'PERMISSION_DENIED' then raise; end if;
        end;
        begin
          perform public.get_workspace_rsvp_campaign_draft(eid);
          raise exception 'Outsider saw draft';
        exception when insufficient_privilege then null;
        end;
      else
        if not exists(select from public.get_workspace_rsvp_campaign_draft(eid) d
                        where d.version=2 and d.draft=original)
           or (select count(*) from public.list_workspace_guest_recipient_names(eid)) <> 1
           or not exists(select from public.list_workspace_rsvps(eid) r where r.guest_id=guest_a
                         and r.status='partially_confirmed' and r.confirmed_count=1)
          then raise exception 'Read-only history changed'; end if;
      end if;
      begin
        perform public.save_workspace_recipient_names(eid,edits);
        raise exception 'Read-only name save allowed';
      exception when insufficient_privilege then null;
      end;
      begin
        perform public.save_workspace_rsvp_campaign_draft(eid,2,draft);
        raise exception 'Read-only draft save allowed';
      exception when insufficient_privilege then null;
      end;
      begin
        perform public.import_workspace_contacts(eid,batch);
        raise exception 'Read-only import allowed';
      exception when insufficient_privilege then null;
      end;
    end loop;
    if exists(select from public.list_workspace_rsvps(eid)
              where link_active or sent_at is not null or last_contact_at is not null or last_reminder_at is not null)
      then raise exception 'Draft changed invitation state'; end if;
    reset role;
    if exists(select from public.guest_rsvp_links where guest_id in (guest_a,guest_b))
      then raise exception 'Unexpected link'; end if;
    raise exception 'Discard QA fixture' using errcode='Z0214';
  exception when sqlstate 'Z0214' then
    if sqlerrm <> 'Discard QA fixture' then raise; end if;
  end;

  if exists(select from public.events where id=eid)
     or exists(select from public.subscriptions where event_id=eid)
     or exists(select from public.event_members where event_id=eid)
     or exists(select from public.workspace_permission_events where event_id=eid)
     or exists(select from public.guests where event_id=eid)
     or exists(select from public.guest_settings where event_id=eid)
     or exists(select from public.guest_import_requests where event_id=eid)
     or exists(select from public.guest_recipient_names where event_id=eid)
     or exists(select from public.guest_rsvps where guest_id in (guest_a,guest_b))
     or exists(select from public.guest_rsvp_events where event_id=eid)
     or exists(select from public.rsvp_campaign_drafts where event_id=eid)
    then raise exception 'QA cleanup failed'; end if;
  perform set_config('qa.campaign_access','verified',true);
end
$qa$;
select current_setting('qa.campaign_access') as imported_campaign_access;
rollback;
