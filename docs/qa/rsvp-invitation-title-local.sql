-- Isolated wedding-os-qa only. Never run the fixture against a linked project.
-- Run on a freshly migrated local database with psql -X -v ON_ERROR_STOP=1 -f.
begin;
set local statement_timeout = '10s';
set local lock_timeout = '1s';

-- Registration can produce a legacy-style name. No external delivery or real identity.
do $checks$
declare
  actor uuid := gen_random_uuid();
  outsider uuid := gen_random_uuid();
  eid uuid;
  gid uuid;
  second_gid uuid;
  link text;
  second_link text;
  reissued text;
  stored text;
  candidate text;
  result record;
begin
  insert into auth.users (id, email, raw_user_meta_data)
    values (actor, actor::text || '@example.test', '{"full_name":"QA /rsvp/legacy"}'::jsonb),
           (outsider, outsider::text || '@example.test', '{"full_name":"QA outsider"}'::jsonb);
  select id into strict eid from public.events where owner_id = actor;
  perform set_config('request.jwt.claim.sub', actor::text, true);
  set local role authenticated;
  select id into strict gid from public.create_workspace_guest(
    _event_id => eid, _full_name => 'QA guest', _group_size => 2);
  select token into strict link from public.issue_guest_rsvp_link(_guest_id => gid);
  select id into strict second_gid from public.create_workspace_guest(
    _event_id => eid, _full_name => 'QA family', _group_size => 3);
  select token into strict second_link from public.issue_guest_rsvp_link(_guest_id => second_gid);
  perform set_config('request.jwt.claim.sub', outsider::text, true);
  update public.events set event_name = 'Not my event' where id = eid;
  if found then raise exception 'Cross-event title change allowed'; end if;
  reset role;
  if has_function_privilege('anon','private.guard_event_invitation_title()', 'EXECUTE')
     or has_function_privilege('authenticated','private.guard_event_invitation_title()', 'EXECUTE')
     or not has_function_privilege('anon','public.get_public_rsvp(text)', 'EXECUTE')
     or not has_function_privilege('authenticated','public.get_public_rsvp(text)', 'EXECUTE')
     or not has_function_privilege('service_role','public.get_public_rsvp(text)', 'EXECUTE')
  then raise exception 'Unexpected function privileges'; end if;

  perform set_config('request.jwt.claim.sub', '', true);
  set local role anon;
  if current_user <> 'anon' or auth.uid() is not null then raise exception 'Anonymous identity expected'; end if;
  select * into strict result from public.get_public_rsvp(link);
  if result.event_name is distinct from 'החתונה שלנו' or result.guest_name <> 'QA guest'
    or result.group_size <> 2 or result.dietary_notes is not null
  then raise exception 'Legacy public title was not safely masked'; end if;
  if exists (select from public.get_public_rsvp('invalid')) then raise exception 'Invalid link exposed'; end if;

  perform set_config('request.jwt.claim.sub', actor::text, true);
  set local role authenticated;
  if actor is null or auth.uid() is distinct from actor then raise exception 'Owner identity expected'; end if;
  update public.events set wedding_date = date '2030-06-18' where id = eid returning event_name into strict stored;
  if stored is distinct from 'האירוע של QA /rsvp/legacy' then raise exception 'Stored title unexpectedly changed'; end if;
  foreach candidate in array array['QA /rsvp/' || second_link, 'QA %2Frsvp%2Fprivate', 'QA ' || second_link] loop
    begin
      update public.events set event_name = candidate where id = eid;
      raise exception 'Unsafe event title accepted';
    exception when check_violation then
      if sqlerrm <> 'PRIVATE_RSVP_LINK_IN_EVENT_TITLE' then raise; end if;
    end;
  end loop;
  update public.events set event_name = 'נועה ועמית' where id = eid;
  if not found then raise exception 'Owner could not correct legacy title'; end if;
  select token into strict reissued from public.issue_guest_rsvp_link(_guest_id => gid);
  perform set_config('request.jwt.claim.sub', '', true);
  set local role anon;
  if current_user <> 'anon' or auth.uid() is not null then raise exception 'Anonymous identity expected'; end if;
  if exists (select from public.get_public_rsvp(link)) then raise exception 'Old link still valid'; end if;
  select * into strict result from public.get_public_rsvp(reissued);
  if result.event_name is distinct from 'נועה ועמית' or result.wedding_date is distinct from date '2030-06-18'
    or result.guest_name is distinct from 'QA guest'
    then raise exception 'Valid title or date lost'; end if;
  set local role authenticated;
  perform set_config('request.jwt.claim.sub', actor::text, true);
  if public.revoke_guest_rsvp_link(gid) is distinct from true then raise exception 'Revoke failed'; end if;
  perform set_config('request.jwt.claim.sub', '', true);
  set local role anon;
  if current_user <> 'anon' or auth.uid() is not null then raise exception 'Anonymous identity expected'; end if;
  if exists (select from public.get_public_rsvp(reissued)) then raise exception 'Revoked link visible'; end if;
  select * into strict result from public.get_public_rsvp(second_link);
  if result.event_name is distinct from 'נועה ועמית' or result.guest_name is distinct from 'QA family'
    or result.group_size is distinct from 3 then raise exception 'Other invitation changed'; end if;
  reset role;
end;
$checks$;

select 'RSVP_TITLE_OK' as result;
rollback;
