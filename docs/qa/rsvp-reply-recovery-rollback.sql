-- Run as one transaction in isolated QA first, then only on verified Wedding.
-- One active non-admin is the owner/actor for a new event only. No messages.
-- Ignore the write responses as if lost in transit. Verify via each form's reader.
begin;
set local lock_timeout = '1s';
set local statement_timeout = '10s';
do $qa$
declare
  actor uuid;
  eid uuid := gen_random_uuid();
  gid uuid := gen_random_uuid();
  link text := private.generate_rsvp_token();
  unanswered jsonb := '{"group_size":4,"status":null,"confirmed_count":null,
    "note":null,"dietary_notes":null,"rsvp_collect_dietary":true}';
  first_reply jsonb := unanswered || '{"status":"partially_confirmed",
    "confirmed_count":2,"note":"  QA arrival  "}';
  host_reply jsonb := first_reply || '{"note":null}';
  last_reply jsonb := host_reply || '{"dietary_notes":"  QA meal  "}';
  actual jsonb;
begin
  select p.id into actor from public.profiles p where p.is_active
    and not exists(select from public.user_roles r where r.user_id=p.id and r.role='admin')
    order by p.id limit 1;
  if actor is null then raise exception 'Active non-admin profile required'; end if;

  begin
    insert into public.events(id,owner_id,event_name) values(eid,actor,'qa-recovery-230-'||eid);
    insert into public.subscriptions(event_id) values(eid);
    insert into public.guest_settings(event_id,rsvp_collect_dietary) values(eid,true);
    insert into public.guests(id,event_id,full_name,group_size) values(gid,eid,'QA recovery',4);
    insert into public.guest_rsvp_links(guest_id,token_hash,expires_at)
      values(gid,private.hash_rsvp_token(link),now()+interval '5 minutes');

    perform set_config('request.jwt.claim.sub','',true);
    set local role anon;
    if current_user <> 'anon' or auth.uid() is not null then raise exception 'Missing guest context'; end if;
    perform public.submit_public_rsvp_if_current(link,unanswered,2,'  QA arrival  ','   ');
    select to_jsonb(r) into strict actual from public.get_public_rsvp(link) r;
    if (actual @> first_reply) is not true then raise exception 'Public readback mismatch'; end if;
    reset role;
    if (select count(*) from public.guest_rsvp_events where event_id=eid) <> 1
      then raise exception 'Unexpected first reply audit count'; end if;

    -- Same count and dietary notes, only the host's note changes. Spaces clear it.
    perform set_config('request.jwt.claim.sub',actor::text,true);
    set local role authenticated;
    if current_user <> 'authenticated' or auth.uid() is distinct from actor
      then raise exception 'Missing owner context'; end if;
    perform public.set_guest_rsvp_state_if_current(gid,first_reply,'partially_confirmed',2,'   ','');
    select to_jsonb(r)||jsonb_build_object('rsvp_collect_dietary',s.rsvp_collect_dietary) into strict actual
      from public.list_workspace_rsvps_with_link_id(eid) r
      cross join public.get_workspace_rsvp_settings(eid) s where r.guest_id=gid;
    if (actual @> host_reply) is not true then raise exception 'Owner readback mismatch'; end if;
    reset role;

    perform set_config('request.jwt.claim.sub','',true);
    set local role anon;
    begin
      perform public.submit_public_rsvp_if_current(link,first_reply,2,'Stale guest','');
      raise exception 'Stale guest overwrote changed note';
    exception when sqlstate 'PT409' then
      if sqlerrm <> 'RSVP_REPLY_CHANGED' then raise; end if;
    end;
    select to_jsonb(r) into strict actual from public.get_public_rsvp(link) r;
    if (actual @> host_reply) is not true then raise exception 'Guest missed changed note'; end if;
    -- Only dietary notes change. Preserve the padding around nonblank text.
    perform public.submit_public_rsvp_if_current(link,host_reply,2,'','  QA meal  ');
    select to_jsonb(r) into strict actual from public.get_public_rsvp(link) r;
    if (actual @> last_reply) is not true then raise exception 'Dietary readback mismatch'; end if;
    reset role;

    perform set_config('request.jwt.claim.sub',actor::text,true);
    set local role authenticated;
    begin
      perform public.set_guest_rsvp_state_if_current(gid,host_reply,'partially_confirmed',2,'','Stale owner');
      raise exception 'Stale owner overwrote changed dietary notes';
    exception when sqlstate 'PT409' then
      if sqlerrm <> 'RSVP_REPLY_CHANGED' then raise; end if;
    end;
    select to_jsonb(r)||jsonb_build_object('rsvp_collect_dietary',s.rsvp_collect_dietary) into strict actual
      from public.list_workspace_rsvps_with_link_id(eid) r
      cross join public.get_workspace_rsvp_settings(eid) s where r.guest_id=gid;
    if (actual @> last_reply) is not true then raise exception 'Owner missed dietary change'; end if;
    perform public.set_workspace_rsvp_settings(eid,false);
    reset role;

    perform set_config('request.jwt.claim.sub','',true);
    set local role anon;
    select to_jsonb(r) into strict actual from public.get_public_rsvp(link) r;
    if (actual @> (host_reply || '{"rsvp_collect_dietary":false}')) is not true
      then raise exception 'Public read failed to mask dietary notes'; end if;
    reset role;
    if (select dietary_notes from public.guest_rsvps where guest_id=gid) is distinct from '  QA meal  '
      then raise exception 'Masking changed stored dietary notes'; end if;
    if (select count(*) from public.guest_rsvp_events where event_id=eid) <> 3
       or (select count(*) from public.guest_rsvp_events where guest_id=gid and action='response_submitted') <> 2
       or (select count(*) from public.guest_rsvp_events where guest_id=gid and action='manual_override') <> 1
      then raise exception 'Unexpected RSVP audit for recovery or stale writes'; end if;

    raise exception 'Discard QA fixture' using errcode='Z0230';
  exception when sqlstate 'Z0230' then
    if sqlerrm <> 'Discard QA fixture' then raise; end if;
  end;
  if exists(select from public.events where id=eid)
     or exists(select from public.subscriptions where event_id=eid)
     or exists(select from public.guest_settings where event_id=eid)
     or exists(select from public.guests where event_id=eid)
     or exists(select from public.guest_rsvp_links where guest_id=gid)
     or exists(select from public.guest_rsvps where guest_id=gid)
     or exists(select from public.guest_rsvp_events where event_id=eid)
    then raise exception 'RSVP recovery cleanup failed'; end if;
  perform set_config('qa.rsvp_reply_recovery','verified',true);
end
$qa$;
select current_setting('qa.rsvp_reply_recovery') as rsvp_reply_recovery;
rollback;
