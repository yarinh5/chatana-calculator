-- Verified Wedding or isolated QA only. The existing owner ID is an FK reference only.
-- Never assume an account's identity. Only the new random fixture is written.
-- No tokens, guest data or account identifiers are returned.
begin;
set local statement_timeout = '10s';
set local lock_timeout = '1s';
do $test$
declare
  eid uuid := gen_random_uuid();
  gid uuid := gen_random_uuid();
  second_gid uuid := gen_random_uuid();
  link text := private.generate_rsvp_token();
  second_link text := private.generate_rsvp_token();
  response record;
begin
  begin
    insert into public.events(id, owner_id, event_name)
    select eid, p.id, 'qa-title-190 /rsvp/legacy' from public.profiles p
    where p.is_active and not exists (select from public.user_roles r where r.user_id=p.id and r.role='admin')
    limit 1;
    if not found then raise exception 'No FK reference for temporary event'; end if;
    insert into public.guest_settings(event_id) values (eid);
    insert into public.subscriptions(event_id) values (eid);
    insert into public.guests(id, event_id, full_name, group_size)
      values (gid, eid, 'QA first', 2), (second_gid, eid, 'QA second', 3);
    insert into public.guest_rsvp_links(guest_id, token_hash, expires_at)
      values (gid, private.hash_rsvp_token(link), now() + interval '5 minutes'),
             (second_gid, private.hash_rsvp_token(second_link), now() + interval '5 minutes');
    perform set_config('request.jwt.claim.sub', '', true);
    set local role anon;
    if current_user <> 'anon' or auth.uid() is not null then raise exception 'Anonymous identity required'; end if;
    select * into strict response from public.get_public_rsvp(link);
    if response.event_name is distinct from 'החתונה שלנו' or response.guest_name is distinct from 'QA first'
      or response.group_size is distinct from 2 then raise exception 'Expected safe public title'; end if;
    reset role;

    begin
      update public.events set event_name = 'QA /rsvp/private' where id = eid;
      raise exception 'Private title accepted';
    exception when check_violation then
      if sqlerrm <> 'PRIVATE_RSVP_LINK_IN_EVENT_TITLE' then raise; end if;
    end;
    update public.events set event_name = 'נועה ועמית' where id = eid;
    update public.guest_rsvp_links set revoked_at = now() where guest_id = gid;
    set local role anon;
    if current_user <> 'anon' or auth.uid() is not null then raise exception 'Anonymous identity required'; end if;
    if exists (select from public.get_public_rsvp(link)) then raise exception 'Revoked link exposed'; end if;
    select * into strict response from public.get_public_rsvp(second_link);
    if response.event_name is distinct from 'נועה ועמית' or response.guest_name is distinct from 'QA second'
      or response.group_size is distinct from 3 then raise exception 'Second invitation incorrect'; end if;
    reset role;

    raise exception 'Discard title fixture' using errcode='Z0190';
  exception when sqlstate 'Z0190' then
    if sqlerrm <> 'Discard title fixture' then raise; end if;
  end;
  if exists (select from public.events where id=eid)
    or exists (select from public.guest_settings where event_id=eid)
    or exists (select from public.subscriptions where event_id=eid)
    or exists (select from public.guests where event_id=eid)
    or exists (select from public.guest_rsvp_links where guest_id in (gid,second_gid))
  then raise exception 'Unexpected remaining fixture'; end if;
  perform set_config('qa.title_result', 'verified', true);
end;
$test$;
select current_setting('qa.title_result') as public_title;
rollback;
