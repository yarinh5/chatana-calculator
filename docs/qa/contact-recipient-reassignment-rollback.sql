-- QA 303. Run as one transaction on the isolated stack first, then verified Wedding only.
-- Two active non-admin profile IDs are FK/role references only. No existing events are edited.
-- Only synthetic destinations from the 202-555-01xx range. Never issue links or send messages.
begin;
set local lock_timeout = '1s';
set local statement_timeout = '10s';

do $qa$
declare
  eid uuid := gen_random_uuid();
  actors uuid[];
  original uuid;
  unaffected uuid;
  replacement uuid;
  first_batch jsonb;
  second_batch jsonb;
  skipped jsonb;
  saved jsonb;
  selected jsonb;
  template text := 'היי $שם_פרטי, נשמח לראותך! $קישור';
  revision bigint;
  previous_time timestamptz;
  recipient record;
begin
  select array(select p.id from public.profiles p where p.is_active
    and not exists (select from public.user_roles r where r.user_id=p.id and r.role='admin')
    order by p.id limit 2) into actors;
  if cardinality(actors) <> 2 then raise exception 'Missing QA role references'; end if;
  begin
    insert into public.events(id,owner_id,event_name) values(eid,actors[1],'qa-wedding-303-'||eid);
    insert into public.guest_settings(event_id,rsvp_collect_dietary) values(eid,false);
    insert into public.subscriptions(event_id) values(eid);
    insert into public.event_members(event_id,user_id,role,invited_by)
      values(eid,actors[2],'guest_manager',actors[1]);

    set local role authenticated;
    perform set_config('request.jwt.claim.sub',actors[1]::text,true);
    if current_user <> 'authenticated' or auth.uid() is distinct from actors[1]
      then raise exception 'Missing owner'; end if;

    -- Actual contactImportPayload fields after selecting the mobile and reviewing its greeting.
    first_batch := jsonb_build_array(
      '{"_full_name":"ליאת פרי","_group_size":1,"_phone":"+12025550106","_side":"משותף","_first_name":"ליאת"}'::jsonb
        || jsonb_build_object('_event_id',eid,'_request_id',gen_random_uuid()),
      '{"_full_name":"אורי חן","_group_size":2,"_phone":"+12025550107","_side":"משותף","_first_name":"אורי"}'::jsonb
        || jsonb_build_object('_event_id',eid,'_request_id',gen_random_uuid()));
    select r.imported_guest_id into strict original from public.import_workspace_contacts(eid,first_batch) r
      where r.input_index=0 and r.outcome='created';
    select g.id into strict unaffected from public.list_workspace_guests(eid) g
      where g.phone='+12025550107' and g.group_size=2;
    selected := jsonb_build_array(original,unaffected);
    select version into strict revision from public.save_workspace_rsvp_campaign_draft(eid,null,
      jsonb_build_object('selectionKind','manual','manualGuestIds',selected,'side','משותף',
        'senderSource','central','template',template));

    perform set_config('request.jwt.claim.sub',actors[2]::text,true);
    if auth.uid() is distinct from actors[2] then raise exception 'Missing guest manager'; end if;
    select draft into strict saved from public.get_workspace_rsvp_campaign_draft(eid) where version=1;
    if revision is distinct from 1 or saved->'manualGuestIds' is distinct from selected
       or saved->>'senderSource' is distinct from 'central' or saved->>'template' is distinct from template
       or not exists(select from public.list_workspace_guest_recipient_names(eid)
         where guest_id=original and first_name='ליאת' and phone_snapshot='+12025550106')
      then raise exception 'Reviewed selection not visible to partner'; end if;

    -- A different actor must not overwrite a name, even if the number later becomes available.
    skipped := jsonb_build_array((first_batch->0) || jsonb_build_object(
      '_request_id',gen_random_uuid(),'_full_name','מיכל גל','_first_name','מיכל'));
    select * into strict recipient from public.import_workspace_contacts(eid,skipped);
    if recipient.outcome is distinct from 'duplicate' or recipient.imported_guest_id is not null
      then raise exception 'Partner duplicate claimed original number'; end if;

    select g.updated_at into strict previous_time from public.list_workspace_guests(eid) g where g.id=original;
    perform public.save_workspace_guest_details(eid,original,previous_time,'ליאת פרי',1,'+12025550108');
    select * into strict recipient from public.import_workspace_contacts(eid,skipped);
    if recipient.outcome is distinct from 'unavailable' or recipient.imported_guest_id is not null
      then raise exception 'Old skipped request imported a newly available number'; end if;
    second_batch := jsonb_build_array((skipped->0) || jsonb_build_object('_request_id',gen_random_uuid()));
    select imported_guest_id into strict replacement from public.import_workspace_contacts(eid,second_batch)
      where outcome='created';

    -- Retrying the owner's original request must never transfer its selection to the new group.
    perform set_config('request.jwt.claim.sub',actors[1]::text,true);
    if (select count(*) from public.import_workspace_contacts(eid,first_batch) r
        where r.outcome='replayed' and r.imported_guest_id=case r.input_index
          when 0 then original when 1 then unaffected end) <> 2
      then raise exception 'Replay changed group identity'; end if;
    if (select count(*) from public.list_workspace_guests(eid)) <> 3
       or not exists(select from public.list_workspace_rsvps(eid)
         where guest_id=original and guest_phone='+12025550108')
       or (select count(*) from public.list_workspace_guest_recipient_names(eid)) <> 2
       or not exists(select from public.list_workspace_guest_recipient_names(eid)
         where guest_id=replacement and first_name='מיכל' and phone_snapshot='+12025550106')
       or not exists(select from public.list_workspace_guest_recipient_names(eid)
         where guest_id=unaffected and first_name='אורי' and phone_snapshot='+12025550107')
      then raise exception 'A greeting followed the previous number'; end if;
    select draft into strict saved from public.get_workspace_rsvp_campaign_draft(eid) where version=1;
    if saved->'manualGuestIds' is distinct from selected or saved->>'template' is distinct from template
       or (select count(*) from public.list_workspace_rsvps(eid) where not link_active
            and status='not_sent' and last_contact_at is null and last_reminder_at is null) <> 3
      then raise exception 'Reassignment changed stored audience or invitation state'; end if;

    reset role;
    if exists(select from public.guest_rsvp_links where guest_id in (original,unaffected,replacement))
       or exists(select from public.guest_recipient_names n where n.event_id=eid and n.guest_id=original)
      then raise exception 'Unexpected link or hidden old name'; end if;
    raise exception 'Discard synthetic event' using errcode='Z0303';
  exception when sqlstate 'Z0303' then
    if sqlerrm <> 'Discard synthetic event' then raise; end if;
  end;
  if exists(select from public.events where id=eid)
     or exists(select from public.subscriptions where event_id=eid)
     or exists(select from public.event_members where event_id=eid)
     or exists(select from public.guest_settings where event_id=eid)
     or exists(select from public.guests where event_id=eid)
     or exists(select from public.guest_import_requests where event_id=eid)
     or exists(select from public.guest_recipient_names where event_id=eid)
     or exists(select from public.guest_rsvps where guest_id in (original,unaffected,replacement))
     or exists(select from public.guest_rsvp_events where event_id=eid)
     or exists(select from public.rsvp_campaign_drafts where event_id=eid)
    then raise exception 'Fixture cleanup failed'; end if;
  perform set_config('qa.contact_handoff','verified',true);
end
$qa$;
select current_setting('qa.contact_handoff') as contact_reassignment;
rollback;
