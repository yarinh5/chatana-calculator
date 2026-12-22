-- Run with psql against isolated local Supabase only. Fixtures roll back.
\set ON_ERROR_STOP on
begin;

insert into auth.users (instance_id, id, aud, role, email, encrypted_password,
                        email_confirmed_at, created_at, updated_at)
select '00000000-0000-0000-0000-000000000000', uid, 'authenticated', 'authenticated',
       'qa-notices-' || label || '@example.test', '', now(), now(), now()
from (values
  ('14141414-0001-4000-8000-000000000001'::uuid, 'owner'),
  ('14141414-0002-4000-8000-000000000002'::uuid, 'viewer')
) as fixtures(uid, label);

do $qa$
declare
  eid uuid;
  other_eid uuid;
  viewer_id uuid := '14141414-0002-4000-8000-000000000002';
begin
  if has_table_privilege('anon', 'public.notification_preferences', 'SELECT,INSERT,UPDATE,DELETE')
     or has_table_privilege('anon', 'public.notification_read_state', 'SELECT,INSERT,UPDATE,DELETE')
     or has_table_privilege('authenticated', 'public.notification_read_state', 'UPDATE')
     or has_table_privilege('authenticated', 'public.notification_preferences', 'DELETE') then
    raise exception 'unexpected notification grants';
  end if;
  select id into strict eid from public.events where owner_id = '14141414-0001-4000-8000-000000000001';
  select id into strict other_eid from public.events where owner_id = viewer_id;
  perform set_config('qa.notice_event', eid::text, true);
  perform set_config('qa.other_event', other_eid::text, true);
  -- The viewer can access the first event. The owner cannot access the second.
  insert into public.event_members (event_id, user_id, role) values (eid, viewer_id, 'viewer');
end;
$qa$;

set local role authenticated;
set local request.jwt.claim.sub = '14141414-0001-4000-8000-000000000001';
do $qa$
declare
  eid uuid := current_setting('qa.notice_event')::uuid;
  name text;
  invalid_id text;
  target record;
begin
  foreach name in array array['budget', 'seating', 'document'] loop
    insert into public.notification_preferences (event_id, user_id, category, enabled)
      values (eid, auth.uid(), name, true);
    insert into public.notification_preferences (event_id, user_id, category, enabled)
      values (eid, auth.uid(), name, false)
      on conflict (event_id, user_id, category) do update set enabled = excluded.enabled;
    insert into public.notification_read_state (event_id, user_id, notice_id)
      values (eid, auth.uid(), name || ':qa'), (eid, auth.uid(), name || ':qa')
      on conflict (event_id, user_id, notice_id) do nothing;
  end loop;
  if (select count(*) from public.notification_preferences where event_id = eid and not enabled) <> 3
     or (select count(*) from public.notification_read_state where event_id = eid) <> 3 then
    raise exception 'preferences or deduplicated read marks did not round trip';
  end if;

  -- The existing 256-character limit still applies to both new prefixes.
  insert into public.notification_read_state (event_id, user_id, notice_id)
    values (eid, auth.uid(), 'budget:' || repeat('a', 249));
  delete from public.notification_read_state where event_id = eid and char_length(notice_id) = 256;
  if not found then raise exception 'owner could not mark unread'; end if;
  foreach invalid_id in array array['unknown:qa', 'seatingX:qa', 'budget', 'seating:' || repeat('x', 249)] loop
    begin
      insert into public.notification_read_state (event_id, user_id, notice_id)
        values (eid, auth.uid(), invalid_id);
      raise exception 'invalid notice id accepted';
    exception when check_violation then null;
    end;
  end loop;
  begin
    insert into public.notification_preferences (event_id, user_id, category, enabled)
      values (eid, auth.uid(), 'unknown', true);
    raise exception 'invalid category accepted';
  exception when check_violation then null;
  end;

  for target in select * from (values
    (eid, '14141414-0002-4000-8000-000000000002'::uuid),
    (current_setting('qa.other_event')::uuid, auth.uid())
  ) as blocked(event_id, user_id) loop
    begin
      insert into public.notification_preferences (event_id, user_id, category, enabled)
        values (target.event_id, target.user_id, 'budget', true);
      raise exception 'cross-user or foreign-event preference allowed';
    exception when insufficient_privilege then null;
    end;
    begin
      insert into public.notification_read_state (event_id, user_id, notice_id)
        values (target.event_id, target.user_id, 'seating:qa');
      raise exception 'cross-user or foreign-event read mark allowed';
    exception when insufficient_privilege then null;
    end;
  end loop;
end;
$qa$;

set local request.jwt.claim.sub = '14141414-0002-4000-8000-000000000002';
do $qa$
declare
  eid uuid := current_setting('qa.notice_event')::uuid;
begin
  if not exists (select 1 from public.events where id = eid) then
    raise exception 'fixture cannot view shared event';
  end if;
  if exists (select 1 from public.notification_preferences where event_id = eid)
     or exists (select 1 from public.notification_read_state where event_id = eid) then
    raise exception 'viewer saw owner notification state';
  end if;
end;
$qa$;

reset role;
update public.subscriptions set trial_expires_at = now() - interval '1 day', premium_expires_at = null
  where event_id = current_setting('qa.notice_event')::uuid;
set local role authenticated;
set local request.jwt.claim.sub = '14141414-0001-4000-8000-000000000001';
do $qa$
declare
  eid uuid := current_setting('qa.notice_event')::uuid;
begin
  if (select count(*) from public.notification_preferences where event_id = eid) <> 3
     or (select count(*) from public.notification_read_state where event_id = eid) <> 3 then
    raise exception 'expired owner lost read access';
  end if;
  update public.notification_preferences set enabled = true where event_id = eid;
  if found then raise exception 'expired owner changed preference'; end if;
  delete from public.notification_read_state where event_id = eid;
  if found then raise exception 'expired owner deleted read mark'; end if;
  begin
    insert into public.notification_read_state (event_id, user_id, notice_id)
      values (eid, auth.uid(), 'budget:expired');
    raise exception 'expired owner inserted read mark';
  exception when insufficient_privilege then null;
  end;
  begin
    insert into public.notification_preferences (event_id, user_id, category, enabled)
      values (eid, auth.uid(), 'task', false);
    raise exception 'expired owner inserted preference';
  exception when insufficient_privilege then null;
  end;
end;
$qa$;

rollback;
select 'PASS phase14 notification categories local QA' as result;
