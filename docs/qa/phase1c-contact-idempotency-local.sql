-- Local Supabase only. All QA users, guests and requests roll back.
\set ON_ERROR_STOP on
begin;

insert into auth.users (
  instance_id, id, aud, role, email, encrypted_password,
  email_confirmed_at, created_at, updated_at
) values
  ('00000000-0000-0000-0000-000000000000', '11111111-1111-4111-8111-111111111111', 'authenticated', 'authenticated', 'qa-contact-owner@example.test', '', now(), now(), now()),
  ('00000000-0000-0000-0000-000000000000', '22222222-2222-4222-8222-222222222222', 'authenticated', 'authenticated', 'qa-contact-collaborator@example.test', '', now(), now(), now()),
  ('00000000-0000-0000-0000-000000000000', '33333333-3333-4333-8333-333333333333', 'authenticated', 'authenticated', 'qa-contact-outsider@example.test', '', now(), now(), now()),
  ('00000000-0000-0000-0000-000000000000', '44444444-4444-4444-8444-444444444444', 'authenticated', 'authenticated', 'qa-contact-deleted-owner@example.test', '', now(), now(), now());

insert into public.event_members(event_id, user_id, role)
select e.id, '22222222-2222-4222-8222-222222222222', 'guest_manager'
from public.events e
where e.owner_id = '11111111-1111-4111-8111-111111111111';

do $qa$
begin
  if has_function_privilege(
    'anon',
    'public.create_workspace_guest_from_contact(uuid,uuid,text,integer,text,text,text)',
    'EXECUTE'
  ) or has_table_privilege('authenticated', 'public.guest_import_requests', 'SELECT')
     or has_table_privilege('anon', 'public.guest_import_requests', 'SELECT') then
    raise exception 'contact request grants are too broad';
  end if;
  if (select count(*) from cron.job
      where jobname = 'wedding-guest-import-hash-scrub' and active) <> 1 then
    raise exception 'hash retention job not active';
  end if;
end;
$qa$;

set local role authenticated;
set local request.jwt.claim.sub = '11111111-1111-4111-8111-111111111111';

do $qa$
declare
  owner_event uuid;
  first_guest uuid;
  retry_guest uuid;
  legacy_guest uuid;
  blocked boolean;
begin
  select id into owner_event from public.events
  where owner_id = auth.uid() limit 1;
  if owner_event is null then raise exception 'owner event missing'; end if;

  select id into first_guest from public.create_workspace_guest_from_contact(
    _event_id => owner_event,
    _request_id => 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    _full_name => '  QA Contact  ',
    _phone => '+972501234567'
  );
  select id into retry_guest from public.create_workspace_guest_from_contact(
    owner_event, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    'QA Contact', 1, '+972501234567', null, 'משותף'
  );
  if first_guest is null or first_guest <> retry_guest then
    raise exception 'identical request did not return the same guest';
  end if;
  if (select count(*) from public.list_workspace_guests(owner_event)
      where full_name = 'QA Contact') <> 1 then
    raise exception 'retry created a duplicate guest';
  end if;

  blocked := false;
  begin
    perform id from public.create_workspace_guest_from_contact(
      owner_event, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      'Different Contact', 1, '+972501234567', null, 'משותף'
    );
  exception when others then
    blocked := sqlerrm = 'IMPORT_REQUEST_PAYLOAD_MISMATCH';
  end;
  if not blocked then raise exception 'reused key with different payload accepted'; end if;

  select id into legacy_guest from public.create_workspace_guest(
    owner_event, 'QA Legacy', 1, '+972502222222'
  );
  if legacy_guest is null then raise exception 'legacy guest RPC changed'; end if;

  blocked := false;
  begin
    perform 1 from public.guest_import_requests;
  exception when insufficient_privilege then blocked := true;
  end;
  if not blocked then raise exception 'request ledger directly readable'; end if;
end;
$qa$;

reset role;
do $qa$
begin
  if (select count(*) from public.guest_import_requests) <> 1
     or (select count(*) from public.guests
         where full_name = 'QA Contact') <> 1 then
    raise exception 'owner idempotency ledger incorrect';
  end if;
end;
$qa$;

-- Pass the fixture event UUID through a transaction-local setting. The
-- outsider cannot SELECT the event, but can still attempt the RPC by ID.
select set_config('qa.owner_event', e.id::text, true)
from public.events e
where e.owner_id = '11111111-1111-4111-8111-111111111111';
set local role authenticated;
set local request.jwt.claim.sub = '33333333-3333-4333-8333-333333333333';
do $qa$
declare blocked boolean := false;
begin
  begin
    perform id from public.create_workspace_guest_from_contact(
      current_setting('qa.owner_event')::uuid,
      'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      'QA Contact', 1, '+972501234567'
    );
  exception when others then blocked := sqlerrm = 'PERMISSION_DENIED';
  end;
  if not blocked then raise exception 'outsider replay succeeded'; end if;
end;
$qa$;

reset role;
-- Exercise the RPC's masked projection when an editor has guests_edit but
-- neither gifts_view nor wedding_day_view. This matrix edit rolls back.
delete from private.workspace_role_capabilities
where role = 'guest_manager' and capability = 'wedding_day_view';
set local role authenticated;
set local request.jwt.claim.sub = '22222222-2222-4222-8222-222222222222';
do $qa$
declare manager_guest record;
begin
  select * into manager_guest from public.create_workspace_guest_from_contact(
    current_setting('qa.owner_event')::uuid,
    'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    'QA Manager Contact', 2, '+972503333333', 'חברים', 'כלה'
  );
  if manager_guest.id is null then raise exception 'guest manager could not create'; end if;
  if manager_guest.can_view_gifts or manager_guest.can_view_attendance
     or manager_guest.gift_amount is not null
     or manager_guest.payment_method is not null
     or manager_guest.arrived is not null
     or manager_guest.arrived_count is not null then
    raise exception 'import RPC leaked masked guest fields';
  end if;
end;
$qa$;

reset role;
do $qa$
begin
  if (select count(*) from public.guest_import_requests) <> 2 then
    raise exception 'actor-scoped request keys collided';
  end if;
end;
$qa$;

update public.subscriptions s
set plan = 'trial', trial_expires_at = now() - interval '1 day',
    premium_expires_at = null
where s.event_id = current_setting('qa.owner_event')::uuid;
set local role authenticated;
set local request.jwt.claim.sub = '11111111-1111-4111-8111-111111111111';
do $qa$
declare blocked boolean := false;
begin
  begin
    perform id from public.create_workspace_guest_from_contact(
      current_setting('qa.owner_event')::uuid,
      'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      'QA Contact', 1, '+972501234567'
    );
  exception when others then blocked := sqlerrm = 'PERMISSION_DENIED';
  end;
  if not blocked then raise exception 'expired owner replay succeeded'; end if;
end;
$qa$;

reset role;
update public.subscriptions s
set trial_expires_at = now() + interval '21 days'
where s.event_id = current_setting('qa.owner_event')::uuid;

delete from public.guests g
where g.event_id = current_setting('qa.owner_event')::uuid
  and g.full_name = 'QA Contact';
do $qa$
begin
  if (select count(*) from public.guest_import_requests
      where guest_id is null) <> 1 then
    raise exception 'deleted guest did not leave request tombstone';
  end if;
end;
$qa$;

set local role authenticated;
set local request.jwt.claim.sub = '11111111-1111-4111-8111-111111111111';
do $qa$
declare blocked boolean := false;
begin
  begin
    perform id from public.create_workspace_guest_from_contact(
      current_setting('qa.owner_event')::uuid,
      'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      'QA Contact', 1, '+972501234567'
    );
  exception when others then blocked := sqlerrm = 'IMPORT_GUEST_DELETED';
  end;
  if not blocked then raise exception 'deleted guest recreated on replay'; end if;
end;
$qa$;

reset role;
update public.guest_import_requests
set payload_expires_at = now() - interval '1 day';
do $qa$
declare scrubbed integer;
begin
  scrubbed := private.scrub_expired_guest_import_hashes();
  if scrubbed <> 2 then
    raise exception 'unexpected hash scrub count: %', scrubbed;
  end if;
  if exists (select 1 from public.guest_import_requests where payload_hash is not null) then
    raise exception 'expired payload hash was retained';
  end if;
end;
$qa$;

set local role authenticated;
set local request.jwt.claim.sub = '22222222-2222-4222-8222-222222222222';
do $qa$
declare blocked boolean := false;
begin
  begin
    perform id from public.create_workspace_guest_from_contact(
      current_setting('qa.owner_event')::uuid,
      'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      'QA Manager Contact', 2, '+972503333333', 'חברים', 'כלה'
    );
  exception when others then blocked := sqlerrm = 'IMPORT_REQUEST_EXPIRED';
  end;
  if not blocked then raise exception 'expired hash replay succeeded'; end if;
end;
$qa$;

reset role;
-- Event deletion must cascade its request and guest without writing an audit
-- row against an event that is already gone.
set local role authenticated;
set local request.jwt.claim.sub = '33333333-3333-4333-8333-333333333333';
do $qa$
declare source_event uuid; imported_guest uuid;
begin
  select id into source_event from public.events where owner_id = auth.uid() limit 1;
  select id into imported_guest from public.create_workspace_guest_from_contact(
    source_event, 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
    'QA Event Cascade', 1, '+972505555555'
  );
  if imported_guest is null then raise exception 'event-delete fixture missing'; end if;
end;
$qa$;
reset role;
delete from public.events where owner_id = '33333333-3333-4333-8333-333333333333';
do $qa$
begin
  if exists (select 1 from public.guests where full_name = 'QA Event Cascade')
     or exists (select 1 from public.guest_import_requests
       where actor_id = '33333333-3333-4333-8333-333333333333') then
    raise exception 'event deletion left a guest or request';
  end if;
end;
$qa$;

-- Owner deletion has a separate auth.users cascade path. This owner has no
-- collaborators, so the existing owner-transfer guard must allow deletion.
set local role authenticated;
set local request.jwt.claim.sub = '44444444-4444-4444-8444-444444444444';
do $qa$
declare source_event uuid; imported_guest uuid;
begin
  select id into source_event from public.events where owner_id = auth.uid() limit 1;
  select id into imported_guest from public.create_workspace_guest_from_contact(
    source_event, 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
    'QA Owner Cascade', 1, '+972506666666'
  );
  if imported_guest is null then raise exception 'owner-delete fixture missing'; end if;
end;
$qa$;
reset role;
delete from auth.users where id = '44444444-4444-4444-8444-444444444444';
do $qa$
begin
  if exists (select 1 from auth.users
       where id = '44444444-4444-4444-8444-444444444444')
     or exists (select 1 from public.events
       where owner_id = '44444444-4444-4444-8444-444444444444')
     or exists (select 1 from public.guests where full_name = 'QA Owner Cascade')
     or exists (select 1 from public.guest_import_requests
       where actor_id = '44444444-4444-4444-8444-444444444444') then
    raise exception 'owner deletion left a guest or request';
  end if;
  if exists (
    select 1 from public.guest_import_requests r
    left join public.events e on e.id = r.event_id
    left join auth.users a on a.id = r.actor_id
    left join public.guests g on g.id = r.guest_id
    where e.id is null or a.id is null or (r.guest_id is not null and g.id is null)
  ) then
    raise exception 'orphan guest import request after cascade';
  end if;
end;
$qa$;

select 'PASS' as result,
       (select count(*) from public.guest_import_requests) as request_rows_before_rollback;
rollback;
