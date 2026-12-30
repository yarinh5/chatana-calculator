-- One local call first, then only verified Wedding after checking trigger effects.
-- The profile is a foreign-key reference only. Never return any token or ID.
begin;
set local lock_timeout = '1s';
set local statement_timeout = '10s';

do $test$
declare
  actor uuid;
  eid uuid := gen_random_uuid();
  gid uuid := gen_random_uuid();
  label text := 'qa-rsvp-access-266-' || eid;
  link text := private.generate_rsvp_token();
  baseline jsonb := '{"group_size":4,"status":null,"confirmed_count":null,
    "note":null,"dietary_notes":null,"rsvp_collect_dietary":true}';
  visible record;
begin
  select p.id into actor from public.profiles p where p.is_active
    and not exists(select from public.user_roles r where r.user_id=p.id and r.role='admin')
    order by p.id limit 1;
  if actor is null then raise exception 'Missing fixture FK'; end if;

  begin
    insert into public.events(id,owner_id,event_name) values(eid,actor,label);
    insert into public.guest_settings(event_id,rsvp_collect_dietary) values(eid,true);
    insert into public.subscriptions(event_id,plan,trial_started_at,trial_expires_at)
      values(eid,'trial',now()-interval '10 days',now()+interval '11 days');
    insert into public.guests(id,event_id,full_name,group_size) values(gid,eid,label,4);
    insert into public.guest_rsvp_links(guest_id,token_hash,expires_at)
      values(gid,private.hash_rsvp_token(link),now()+interval '5 minutes');

    perform set_config('request.jwt.claim.sub','',true);
    set local role anon;
    if current_user <> 'anon' or auth.uid() is not null then raise exception 'Not anonymous'; end if;
    select * into strict visible from public.get_public_rsvp(link);
    if visible.can_submit is not true or visible.link_status is distinct from 'active'
      then raise exception 'Active invitation missing'; end if;
    reset role;

    update public.subscriptions set trial_expires_at=now()-interval '1 day' where event_id=eid;
    set local role anon;
    select * into strict visible from public.get_public_rsvp(link);
    if visible.can_submit is not false or visible.link_status is distinct from 'subscription_expired'
      then raise exception 'Expired trial did not become read only'; end if;
    begin
      perform public.submit_public_rsvp_if_current(link,baseline,2,'QA','QA');
      raise exception 'Expired trial accepted an update';
    exception when raise_exception then
      if sqlerrm <> 'RSVP_SUBSCRIPTION_EXPIRED' then raise; end if;
    end;
    reset role;
    if exists(select from public.guest_rsvps where guest_id=gid)
       or exists(select from public.guest_rsvp_events where event_id=eid)
      then raise exception 'Rejected submission changed the answer or audit'; end if;

    update public.subscriptions set trial_expires_at=now()+interval '11 days' where event_id=eid;
    set local role anon;
    select * into strict visible from public.get_public_rsvp(link);
    if visible.can_submit is not true or visible.confirmed_count is not null
      then raise exception 'Restored access changed the answer'; end if;
    perform public.submit_public_rsvp_if_current(link,baseline,2,'QA','QA');
    reset role;

    -- An invalid link must be rejected even if the client also has an obsolete answer.
    update public.guest_rsvp_links set revoked_at=now() where guest_id=gid;
    set local role anon;
    if exists(select from public.get_public_rsvp(link)) then raise exception 'Revoked read'; end if;
    begin
      perform public.submit_public_rsvp_if_current(link,baseline,3);
      raise exception 'Revoked submission accepted';
    exception when raise_exception then
      if sqlerrm <> 'RSVP_LINK_INVALID' then raise; end if;
    end;
    reset role;

    link := private.generate_rsvp_token();
    insert into public.guest_rsvp_links(guest_id,token_hash,created_at,expires_at)
      values(gid,private.hash_rsvp_token(link),now()-interval '1 day',now()-interval '1 second');
    set local role anon;
    if exists(select from public.get_public_rsvp(link)) then raise exception 'Expired link visible'; end if;
    begin
      perform public.submit_public_rsvp_if_current(link,baseline,4);
      raise exception 'Expired link accepted';
    exception when raise_exception then
      if sqlerrm <> 'RSVP_LINK_INVALID' then raise; end if;
    end;
    reset role;
    if (select confirmed_count from public.guest_rsvps where guest_id=gid) is distinct from 2
       or (select count(*) from public.guest_rsvp_events where event_id=eid) <> 1
       or not exists(select from public.guest_rsvp_events where event_id=eid and action='response_submitted')
      then raise exception 'Unexpected RSVP or audit after rejection'; end if;
    raise exception 'Discard QA fixture' using errcode='Z0266';
  exception when sqlstate 'Z0266' then
    if sqlerrm <> 'Discard QA fixture' then raise; end if;
  end;

  if exists(select from public.events where id=eid)
     or exists(select from public.subscriptions where event_id=eid)
     or exists(select from public.guest_settings where event_id=eid)
     or exists(select from public.guests where event_id=eid)
     or exists(select from public.guest_rsvp_links where guest_id=gid)
     or exists(select from public.guest_rsvps where guest_id=gid)
     or exists(select from public.guest_rsvp_events where event_id=eid)
    then raise exception 'Public access fixture cleanup failed'; end if;
  perform set_config('qa.rsvp_public_access','verified',true);
end
$test$;

select current_setting('qa.rsvp_public_access') as rsvp_public_access;
rollback;
