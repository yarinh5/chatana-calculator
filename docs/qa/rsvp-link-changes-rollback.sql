-- Requires two active non-admin profile references. No existing event or
-- account is modified. Never output links, recipients or user identifiers.
begin;
set local lock_timeout = '1s';
set local statement_timeout = '10s';
do $qa$
declare
  eid uuid := gen_random_uuid();
  gid uuid;
  actors uuid[];
  manager uuid;
  initial_state jsonb := jsonb_build_object('guest_name','QA link','guest_phone',null,'active_link_id',null);
  snapshot jsonb;
  issued record;
  replacement record;
  action text;
begin
  select array(select p.id from public.profiles p where p.is_active
    and not exists(select from public.user_roles r where r.user_id=p.id and r.role='admin')
    order by p.id limit 2) into actors;
  if cardinality(actors) <> 2 then raise exception 'Missing non-admin references'; end if;
  if has_function_privilege('anon','public.list_workspace_rsvps_with_link_id(uuid)','execute')
    or has_function_privilege('anon','public.change_guest_rsvp_link_if_current(uuid,jsonb,text)','execute')
    or has_function_privilege('anon','private.active_rsvp_link_ids(uuid)','execute')
    or has_function_privilege('anon','private.change_guest_rsvp_link_if_current(uuid,jsonb,text)','execute')
    or has_table_privilege('authenticated','public.guest_rsvp_links','SELECT,INSERT,UPDATE,DELETE')
    then raise exception 'Unexpected link grants'; end if;

  begin
    insert into public.events(id,owner_id,event_name) values(eid,actors[1],'qa-rsvp-219-'||eid);
    insert into public.guest_settings(event_id) values(eid);
    insert into public.subscriptions(event_id) values(eid);
    set local role authenticated;
    perform set_config('request.jwt.claim.sub',actors[1]::text,true);
    select g.id into strict gid from public.create_workspace_guest(eid,'QA link') g;
    select * into strict issued from public.change_guest_rsvp_link_if_current(gid,initial_state,'issue');
    if issued.active_link_id is null or issued.token is null or issued.guest_id is distinct from gid
      or not exists(select from public.list_workspace_rsvps_with_link_id(eid) r
        where r.guest_id=gid and r.link_active and r.active_link_id=issued.active_link_id)
      then raise exception 'Missing new link'; end if;

    perform set_config('request.jwt.claim.sub',actors[2]::text,true);
    if exists(select from public.list_workspace_rsvps_with_link_id(eid))
      or exists(select from private.active_rsvp_link_ids(eid))
      then raise exception 'Unrelated user read a link'; end if;
    snapshot := initial_state || jsonb_build_object('active_link_id',issued.active_link_id);
    begin
      perform public.change_guest_rsvp_link_if_current(gid,snapshot,'revoke');
      raise exception 'Unrelated user revoked a link';
    exception when raise_exception then
      if sqlerrm <> 'ACCESS_DENIED' then raise; end if;
    end;
    reset role;
    insert into public.event_members(event_id,user_id,role,invited_by)
      values(eid,actors[2],'guest_manager',actors[1]) returning id into manager;
    set local role authenticated;
    select * into strict replacement from public.change_guest_rsvp_link_if_current(gid,snapshot,'issue');
    if replacement.active_link_id is null or replacement.active_link_id = issued.active_link_id
      or exists(select from public.get_public_rsvp(issued.token))
      or not exists(select from public.get_public_rsvp(replacement.token))
      then raise exception 'Replacement failed'; end if;
    -- Both operations use now() in this transaction. The link IDs, not the
    -- matching expiration times, must distinguish the two issues.
    if replacement.expires_at is distinct from issued.expires_at then raise exception 'Clock mismatch'; end if;
    foreach action in array array['issue','revoke'] loop
      begin
        perform public.change_guest_rsvp_link_if_current(gid,snapshot,action);
        raise exception 'Stale action accepted';
      exception when sqlstate 'PT409' then
        if sqlerrm <> 'RSVP_LINK_CHANGED' then raise; end if;
      end;
    end loop;
    snapshot := initial_state || jsonb_build_object('active_link_id',replacement.active_link_id);
    perform set_config('request.jwt.claim.sub',actors[1]::text,true);
    if public.update_event_member_role(manager,'viewer') is distinct from true then
      raise exception 'Cannot switch to viewer'; end if;
    perform set_config('request.jwt.claim.sub',actors[2]::text,true);
    if not exists(select from public.list_workspace_rsvps_with_link_id(eid) r
      where r.guest_id=gid and r.active_link_id=replacement.active_link_id)
      then raise exception 'Missing viewer access'; end if;
    begin
      perform public.change_guest_rsvp_link_if_current(gid,snapshot,'revoke');
      raise exception 'Viewer revoked link';
    exception when raise_exception then
      if sqlerrm <> 'ACCESS_DENIED' then raise; end if;
    end;

    reset role;
    update public.subscriptions set trial_started_at=now()-interval '22 days',
      trial_expires_at=now()-interval '1 day' where event_id=eid;
    set local role authenticated;
    perform set_config('request.jwt.claim.sub',actors[1]::text,true);
    begin
      perform public.change_guest_rsvp_link_if_current(gid,snapshot,'issue');
      raise exception 'Expired issue accepted';
    exception when raise_exception then
      if sqlerrm <> 'RSVP_READ_ONLY' then raise; end if;
    end;
    -- Preserve the existing explicit revocation contract for a lapsed owner.
    perform public.change_guest_rsvp_link_if_current(gid,snapshot,'revoke');
    if exists(select from public.get_public_rsvp(replacement.token)) then raise exception 'Revoke failed'; end if;
    reset role;
    if (select count(*) from public.guest_rsvp_events where event_id=eid) <> 3
      or exists(select from public.guest_rsvps where guest_id=gid)
      then raise exception 'Unexpected audit or reply'; end if;
    raise exception 'Discard QA fixture' using errcode='Z0219';
  exception when sqlstate 'Z0219' then
    if sqlerrm <> 'Discard QA fixture' then raise; end if;
  end;

  if exists(select from public.events where id=eid)
    or exists(select from public.guests where event_id=eid)
    or exists(select from public.guest_rsvp_links where guest_id=gid)
    or exists(select from public.guest_rsvp_events where event_id=eid)
    or exists(select from public.event_members where event_id=eid)
    or exists(select from public.subscriptions where event_id=eid)
    then raise exception 'Temporary rows remain'; end if;
  perform set_config('qa.rsvp_links','verified',true);
end
$qa$;
select current_setting('qa.rsvp_links') as guarded_rsvp_links;
rollback;
