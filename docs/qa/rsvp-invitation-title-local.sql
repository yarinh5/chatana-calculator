-- Isolated wedding-os-qa only. Never run the fixture against a linked project.
-- Run with psql -X -v ON_ERROR_STOP=1 -f from this checkout, or inline the
-- relative include when piping the file to psql in the local container.
begin;
set local statement_timeout = '10s';
set local lock_timeout = '1s';

-- Seed a title written before the guard existed. No external delivery or real identity.
do $fixture$
declare
  actor uuid := gen_random_uuid();
  eid uuid;
  gid uuid;
  link text;
begin
  insert into auth.users (id, email, raw_user_meta_data)
    values (actor, actor::text || '@example.test', '{"full_name":"QA"}'::jsonb);
  select id into strict eid from public.events where owner_id = actor;
  perform set_config('request.jwt.claim.sub', actor::text, true);
  set local role authenticated;
  select id into strict gid from public.create_workspace_guest(
    _event_id => eid, _full_name => 'QA guest', _group_size => 2);
  select token into strict link from public.issue_guest_rsvp_link(_guest_id => gid);
  update public.events set event_name = 'QA /rsvp/legacy' where id = eid;
  if not found then raise exception 'Fixture title missing'; end if;
  perform set_config('qa.link', link, true);
  perform set_config('qa.event', eid::text, true);
  reset role;
end;
$fixture$;

\ir ../../supabase/pending/rsvp-invitation-title.sql

do $checks$
declare
  eid uuid := current_setting('qa.event')::uuid;
  link text := current_setting('qa.link');
  stored text;
  candidate text;
  result record;
begin
  if has_function_privilege('anon','private.guard_event_invitation_title()', 'EXECUTE')
     or has_function_privilege('authenticated','private.guard_event_invitation_title()', 'EXECUTE')
     or not has_function_privilege('anon','public.get_public_rsvp(text)', 'EXECUTE')
     or not has_function_privilege('authenticated','public.get_public_rsvp(text)', 'EXECUTE')
     or not has_function_privilege('service_role','public.get_public_rsvp(text)', 'EXECUTE')
  then raise exception 'Unexpected function privileges'; end if;

  set local role anon;
  select * into strict result from public.get_public_rsvp(link);
  if result.event_name is distinct from 'החתונה שלנו' or result.guest_name <> 'QA guest'
    or result.group_size <> 2 or result.dietary_notes is not null
  then raise exception 'Legacy public title was not safely masked'; end if;
  if exists (select from public.get_public_rsvp('invalid')) then raise exception 'Invalid link exposed'; end if;

  set local role authenticated;
  update public.events set wedding_date = date '2030-06-18' where id = eid returning event_name into strict stored;
  if stored is distinct from 'QA /rsvp/legacy' then raise exception 'Stored title unexpectedly changed'; end if;
  foreach candidate in array array['QA /rsvp/private', 'QA %2Frsvp%2Fprivate', 'QA ' || repeat('x',43)] loop
    begin
      update public.events set event_name = candidate where id = eid;
      raise exception 'Unsafe event title accepted';
    exception when check_violation then
      if sqlerrm <> 'PRIVATE_RSVP_LINK_IN_EVENT_TITLE' then raise; end if;
    end;
  end loop;
  update public.events set event_name = 'נועה ועמית' where id = eid;
  if not found then raise exception 'Owner could not correct legacy title'; end if;
  set local role anon;
  select * into strict result from public.get_public_rsvp(link);
  if result.event_name is distinct from 'נועה ועמית' or result.wedding_date is distinct from date '2030-06-18'
    then raise exception 'Valid title or date lost'; end if;
  reset role;
end;
$checks$;

select 'RSVP_TITLE_OK' as result;
rollback;
