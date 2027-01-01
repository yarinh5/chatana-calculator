-- Run as one transaction, first in isolated QA. Test only a new event.
-- Existing non-admin IDs are temporary FK references. Never output IDs or links.
-- No Auth changes, queue, dispatch or external communications.
begin;
set local lock_timeout = '1s';
set local statement_timeout = '10s';

do $qa$
declare
  actors uuid[];
  eid uuid := gen_random_uuid();
  answered uuid := gen_random_uuid();
  opened uuid := gen_random_uuid();
  recorded uuid := gen_random_uuid();
  contacted uuid := gen_random_uuid();
  initial jsonb := '{"guest_name":"QA answer","guest_phone":"+12025550111","active_link_id":null}';
  empty_reply jsonb := '{"group_size":2,"status":null,"confirmed_count":null,
    "note":null,"dietary_notes":null,"rsvp_collect_dietary":false}';
  issued record;
  rotated record;
  preview record;
  previous uuid[];
  remaining uuid[];
  revision bigint;
  actor uuid;
begin
  select array(select p.id from public.profiles p where p.is_active
    and not exists(select from public.user_roles r where r.user_id=p.id and r.role='admin')
    order by p.id limit 3) into actors;
  if cardinality(actors) <> 3 then raise exception 'Missing non-admin references'; end if;
  if has_function_privilege('anon','public.list_workspace_rsvp_link_reply_ids(uuid)','execute')
     or has_function_privilege('anon','private.workspace_rsvp_link_reply_ids(uuid)','execute')
     or has_table_privilege('authenticated','public.guest_rsvp_links','SELECT')
    then raise exception 'Unexpected history permissions'; end if;

  begin
    insert into public.events(id,owner_id,event_name)
      values(eid,actors[1],'qa-first-invite-318-'||eid);
    insert into public.subscriptions(event_id) values(eid);
    insert into public.guest_settings(event_id,rsvp_collect_dietary) values(eid,false);
    insert into public.event_members(event_id,user_id,role,invited_by)
      values(eid,actors[2],'guest_manager',actors[1]);
    insert into public.guests(id,event_id,full_name,phone,group_size) values
      (answered,eid,'QA answer','+12025550111',2),
      (opened,eid,'QA open','+12025550112',2),
      (recorded,eid,'QA manual','+12025550113',2),
      (contacted,eid,'QA contact','+12025550114',2);

    set local role authenticated;
    perform set_config('request.jwt.claim.sub',actors[1]::text,true);
    if current_user <> 'authenticated' or auth.uid() is distinct from actors[1]
      then raise exception 'Owner context missing'; end if;
    select version into strict revision from public.save_workspace_rsvp_campaign_draft(eid,null,
      jsonb_build_object('selectionKind','manual_not_sent','side','משותף','category','',
        'manualGuestIds',jsonb_build_array(answered,opened,recorded,contacted),
        'template','נשמח לראותכם $קישור','senderSource','couple'));
    if revision is distinct from 1 then raise exception 'Unexpected draft revision'; end if;
    select * into strict issued from public.change_guest_rsvp_link_if_current(answered,initial,'issue');
    select * into strict preview from public.change_guest_rsvp_link_if_current(opened,
      '{"guest_name":"QA open","guest_phone":"+12025550112","active_link_id":null}','issue');
    perform public.set_guest_rsvp_state_if_current(recorded,
      empty_reply || '{"status":"not_sent"}'::jsonb,'declined');
    perform public.mark_guest_rsvp_contact(contacted,'contact');
    reset role;

    perform set_config('request.jwt.claim.sub','',true);
    set local role anon;
    if auth.uid() is not null or not exists(
      select from public.get_public_rsvp(preview.token) where guest_name='QA open' and can_submit
    ) then raise exception 'Public preview unavailable'; end if;
    reset role;
    set local role authenticated;
    perform set_config('request.jwt.claim.sub',actors[2]::text,true);
    if public.list_workspace_rsvp_link_reply_ids(eid) is distinct from array[]::uuid[]
      then raise exception 'Opening, issuing or manual entry counted as a public response'; end if;
    reset role;

    perform set_config('request.jwt.claim.sub','',true);
    set local role anon;
    if not exists(select from public.submit_public_rsvp_if_current(issued.token,empty_reply,1)
        where status='partially_confirmed' and confirmed_count=1)
      then raise exception 'Missing public reply'; end if;
    reset role;
    set local role authenticated;
    perform set_config('request.jwt.claim.sub',actors[2]::text,true);
    if public.list_workspace_rsvp_link_reply_ids(eid) is distinct from array[answered]
      then raise exception 'Missing reply before rotation'; end if;
    select * into strict rotated from public.change_guest_rsvp_link_if_current(answered,
      initial || jsonb_build_object('active_link_id',issued.active_link_id),'issue');
    if rotated.active_link_id is null or rotated.active_link_id=issued.active_link_id
      then raise exception 'Replacement not confirmed'; end if;
    reset role;

    perform set_config('request.jwt.claim.sub','',true);
    set local role anon;
    if exists(select from public.get_public_rsvp(issued.token))
       or not exists(select from public.get_public_rsvp(rotated.token)
         where guest_name='QA answer' and confirmed_count=1)
       or not exists(select from public.get_public_rsvp(preview.token)
         where guest_name='QA open' and confirmed_count is null)
      then raise exception 'Link replacement affected the wrong group or answer'; end if;
    begin
      perform public.submit_public_rsvp_if_current(issued.token,empty_reply,2);
      raise exception 'Old link accepted a new reply';
    exception when raise_exception then
      if sqlerrm <> 'RSVP_LINK_INVALID' then raise; end if;
    end;
    reset role;

    set local role authenticated;
    perform set_config('request.jwt.claim.sub',actors[3]::text,true);
    begin
      perform public.list_workspace_rsvp_link_reply_ids(eid);
      raise exception 'Outsider saw history';
    exception when insufficient_privilege then
      if sqlerrm <> 'FORBIDDEN_RSVP_VIEW' then raise; end if;
    end;
    reset role;
    insert into public.event_members(event_id,user_id,role,invited_by)
      values(eid,actors[3],'viewer',actors[1]);
    set local role authenticated;
    foreach actor in array actors loop
      perform set_config('request.jwt.claim.sub',actor::text,true);
      previous := public.list_workspace_rsvp_link_reply_ids(eid);
      if previous is distinct from array[answered]
        then raise exception 'Retired link history missing or duplicated'; end if;
      -- Use both independent inputs to the first-invitation filter.
      select array_agg(r.guest_id) into remaining
        from public.list_workspace_rsvps_with_link_id(eid) r
        where r.sent_at is null and r.guest_id <> all(previous);
      if cardinality(remaining) is distinct from 2 or not (remaining @> array[opened,recorded])
         or not exists(select from public.list_workspace_rsvps_with_link_id(eid) r
            where r.guest_id=answered and r.sent_at is null and r.link_last_used_at is null
            and r.active_link_id=rotated.active_link_id and r.confirmed_count=1)
         or not exists(select from public.list_workspace_rsvps_with_link_id(eid) r
            where r.guest_id=contacted and r.sent_at is not null and r.confirmed_count is null)
         or not exists(select from public.get_workspace_rsvp_campaign_draft(eid) d
            where d.version=1 and d.draft->>'selectionKind'='manual_not_sent'
              and d.draft->>'senderSource'='couple' and jsonb_array_length(d.draft->'manualGuestIds')=4)
        then raise exception 'Unexpected first-invitation inputs or draft change'; end if;
    end loop;
    reset role;
    delete from public.event_members where event_id=eid and user_id=actors[3];
    set local role authenticated;
    perform set_config('request.jwt.claim.sub',actors[3]::text,true);
    begin
      perform public.list_workspace_rsvp_link_reply_ids(eid);
      raise exception 'Removed member saw history';
    exception when insufficient_privilege then
      if sqlerrm <> 'FORBIDDEN_RSVP_VIEW' then raise; end if;
    end;
    reset role;
    if (select count(*) from public.guest_rsvp_events where event_id=eid and action='response_submitted') <> 1
       or (select count(*) from public.guest_rsvp_links where guest_id in (answered,opened)
           and last_used_at is not null and revoked_at is not null) <> 1
      then raise exception 'Unexpected response history'; end if;

    raise exception 'Discard QA fixture' using errcode='Z0318';
  exception when sqlstate 'Z0318' then
    if sqlerrm <> 'Discard QA fixture' then raise; end if;
  end;

  if exists(select from public.events where id=eid)
     or exists(select from public.event_members where event_id=eid)
     or exists(select from public.subscriptions where event_id=eid)
     or exists(select from public.guest_settings where event_id=eid)
     or exists(select from public.guests where event_id=eid)
     or exists(select from public.rsvp_campaign_drafts where event_id=eid)
     or exists(select from public.guest_rsvps where guest_id in (answered,opened,recorded,contacted))
     or exists(select from public.guest_rsvp_links where guest_id in (answered,opened,recorded,contacted))
     or exists(select from public.guest_rsvp_events where event_id=eid)
    then raise exception 'First invitation cleanup failed'; end if;
  perform set_config('qa.first_invitation','verified',true);
end
$qa$;
select current_setting('qa.first_invitation') as first_invitation;
rollback;
