-- Local Supabase only. All QA rows and user accounts roll back.
\set ON_ERROR_STOP on
begin;

insert into auth.users (
  instance_id, id, aud, role, email, encrypted_password,
  email_confirmed_at, created_at, updated_at
) values
  ('00000000-0000-0000-0000-000000000000', 'a1a1a1a1-1111-4111-8111-111111111111', 'authenticated', 'authenticated', 'qa-transport-owner@example.test', '', now(), now(), now()),
  ('00000000-0000-0000-0000-000000000000', 'b2b2b2b2-2222-4222-8222-222222222222', 'authenticated', 'authenticated', 'qa-transport-outsider@example.test', '', now(), now(), now());

do $qa$
begin
  if has_table_privilege('authenticated', 'public.transport_plans', 'SELECT')
     or has_table_privilege('anon', 'public.transport_assignments', 'SELECT')
     or has_function_privilege('anon', 'public.get_workspace_transport_plan(uuid)', 'EXECUTE')
     or has_function_privilege('anon', 'public.save_workspace_transport_plan(uuid,bigint,jsonb)', 'EXECUTE') then
    raise exception 'transport grants too broad';
  end if;
end;
$qa$;

set local role authenticated;
set local request.jwt.claim.sub = 'a1a1a1a1-1111-4111-8111-111111111111';

do $qa$
declare
  eid uuid;
  gid uuid;
  payload jsonb;
  saved_version bigint;
  loaded jsonb;
  blocked boolean;
begin
  select e.id into eid from public.events e where e.owner_id = auth.uid();
  if eid is null then raise exception 'owner event missing'; end if;
  perform set_config('qa.transport_event', eid::text, true);
  select g.id into gid from public.create_workspace_guest(
    _event_id => eid, _full_name => 'QA Transport Family',
    _group_size => 2, _phone => '+972501234567',
    _needs_transport => true, _pickup_location => 'תל אביב'
  ) g;
  perform set_config('qa.transport_guest', gid::text, true);
  payload := jsonb_build_object(
    'vehicles', jsonb_build_array(jsonb_build_object(
      'id', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      'label', 'רכב QA', 'capacity', 3)),
    'routes', jsonb_build_array(jsonb_build_object(
      'id', 'pickup:qa', 'label', 'איסוף תל אביב',
      'pickupLocation', 'תל אביב',
      'vehicleId', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa')),
    'assignments', jsonb_build_array(jsonb_build_object(
      'guestId', gid, 'routeId', 'pickup:qa'))
  );
  perform set_config('qa.transport_payload', payload::text, true);

  select s.version into saved_version from public.save_workspace_transport_plan(eid, null, payload) s;
  if saved_version <> 1 then raise exception 'initial save did not return version 1'; end if;
  select p.plan into loaded from public.get_workspace_transport_plan(eid) p;
  if loaded -> 'assignments' <> payload -> 'assignments'
     or loaded -> 'vehicles' <> payload -> 'vehicles' then
    raise exception 'saved transport plan did not round trip';
  end if;

  blocked := false;
  begin
    perform 1 from public.save_workspace_transport_plan(eid, null, payload);
  exception when sqlstate 'PT409' then blocked := true;
  end;
  if not blocked then raise exception 'duplicate create was accepted'; end if;

  payload := jsonb_set(payload, '{vehicles,0,capacity}', '1'::jsonb);
  blocked := false;
  begin
    perform 1 from public.save_workspace_transport_plan(eid, 1, payload);
  exception when sqlstate '22023' then blocked := true;
  end;
  if not blocked then raise exception 'overcapacity was accepted'; end if;

  payload := jsonb_set(payload, '{vehicles,0,capacity}', '4'::jsonb);
  select s.version into saved_version from public.save_workspace_transport_plan(eid, 1, payload) s;
  if saved_version <> 2 then raise exception 'valid update did not increment version'; end if;

  blocked := false;
  begin
    perform 1 from public.save_workspace_transport_plan(eid, 1, payload);
  exception when sqlstate 'PT409' then blocked := true;
  end;
  if not blocked then raise exception 'stale version was accepted'; end if;
end;
$qa$;

-- A changed pickup must not silently retain a formerly valid assignment.
reset role;
update public.guests set pickup_location = 'חיפה'
  where id = current_setting('qa.transport_guest')::uuid;
set local role authenticated;
set local request.jwt.claim.sub = 'a1a1a1a1-1111-4111-8111-111111111111';
do $qa$
declare
  blocked boolean := false;
begin
  begin
    perform 1 from public.save_workspace_transport_plan(
      current_setting('qa.transport_event')::uuid, 2,
      current_setting('qa.transport_payload')::jsonb
    );
  exception when sqlstate '22023' then blocked := true;
  end;
  if not blocked then raise exception 'changed pickup was accepted'; end if;
end;
$qa$;
reset role;
update public.guests set pickup_location = 'תל אביב'
  where id = current_setting('qa.transport_guest')::uuid;

-- An unrelated authenticated account cannot read or edit the owner's plan.
set local role authenticated;
set local request.jwt.claim.sub = 'b2b2b2b2-2222-4222-8222-222222222222';
do $qa$
declare
  eid uuid := current_setting('qa.transport_event')::uuid;
  payload jsonb := current_setting('qa.transport_payload')::jsonb;
  outsider_event uuid;
  outsider_guest uuid;
  blocked boolean := false;
begin
  begin
    perform 1 from public.get_workspace_transport_plan(eid);
  exception when insufficient_privilege then blocked := true;
  end;
  if not blocked then raise exception 'outsider read transport plan'; end if;
  blocked := false;
  begin
    perform 1 from public.save_workspace_transport_plan(eid, 2, payload);
  exception when insufficient_privilege then blocked := true;
  end;
  if not blocked then raise exception 'outsider edited transport plan'; end if;

  select e.id into outsider_event from public.events e where e.owner_id = auth.uid();
  select g.id into outsider_guest from public.create_workspace_guest(
    _event_id => outsider_event, _full_name => 'QA Outsider Passenger',
    _group_size => 1, _needs_transport => true, _pickup_location => 'תל אביב'
  ) g;
  perform set_config('qa.outsider_guest', outsider_guest::text, true);
end;
$qa$;

set local request.jwt.claim.sub = 'a1a1a1a1-1111-4111-8111-111111111111';
do $qa$
declare
  payload jsonb := current_setting('qa.transport_payload')::jsonb;
  blocked boolean := false;
begin
  payload := jsonb_set(payload, '{assignments,0,guestId}',
    to_jsonb(current_setting('qa.outsider_guest')));
  begin
    perform 1 from public.save_workspace_transport_plan(
      current_setting('qa.transport_event')::uuid, 2, payload
    );
  exception when foreign_key_violation then blocked := true;
  end;
  if not blocked then raise exception 'cross-event guest assignment was accepted'; end if;
end;
$qa$;

reset role;
update public.subscriptions s
  set trial_expires_at = now() - interval '1 day', premium_expires_at = null
  where s.event_id = current_setting('qa.transport_event')::uuid;
set local role authenticated;
set local request.jwt.claim.sub = 'a1a1a1a1-1111-4111-8111-111111111111';
do $qa$
declare
  eid uuid := current_setting('qa.transport_event')::uuid;
  payload jsonb := current_setting('qa.transport_payload')::jsonb;
  blocked boolean := false;
begin
  if (select count(*) from public.get_workspace_transport_plan(eid)) <> 1 then
    raise exception 'expired owner lost read access';
  end if;
  begin
    perform 1 from public.save_workspace_transport_plan(eid, 2, payload);
  exception when insufficient_privilege then blocked := true;
  end;
  if not blocked then raise exception 'expired owner edited transport plan'; end if;
end;
$qa$;

reset role;
do $qa$
begin
  if (select count(*) from public.transport_plans
      where event_id = current_setting('qa.transport_event')::uuid) <> 1
     or (select count(*) from public.transport_assignments
      where event_id = current_setting('qa.transport_event')::uuid) <> 1 then
    raise exception 'failed writes altered transport plan';
  end if;
end;
$qa$;
rollback;
select 'PASS phase11 transport local QA' as result;
