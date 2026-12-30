-- Disposable local Supabase only. Start at migration 20261230035618.
-- Run in a fresh psql -X session as postgres
-- with -v local_campaign_qa=true after injecting the candidate function DDL
-- at the marker below. Do not inject transaction control or psql commands.
\set ON_ERROR_STOP on
\set VERBOSITY terse
\if :{?local_campaign_qa}
\else
  \set local_campaign_qa false
\endif
\if :local_campaign_qa
\else
  do $$ begin raise exception 'Requires explicit local_campaign_qa=true'; end $$;
\endif

begin;
set local track_functions = 'all';
set local statement_timeout = '60s';

create temp table qa_actors (
  actor text primary key,
  uid uuid not null default gen_random_uuid()
) on commit drop;
insert into qa_actors (actor) values ('owner'), ('guest_manager'), ('outsider');
-- Exercise the real signup trigger, including profile, event and subscription.
insert into auth.users (id, email, aud, role, raw_user_meta_data, email_confirmed_at, created_at, updated_at)
select uid, 'qa-guest-read-' || uid || '@example.test', 'authenticated', 'authenticated',
       '{"full_name":"Guest read QA"}'::jsonb, now(), now(), now()
from qa_actors;

do $fixture$
declare
  owner_uid uuid;
  target_event uuid;
begin
  select uid into strict owner_uid from qa_actors where actor = 'owner';
  select id into strict target_event from public.events where owner_id = owner_uid;
  perform set_config('request.jwt.claim.sub', owner_uid::text, true);
  update public.subscriptions
     set plan = 'premium', premium_started_at = now(), premium_expires_at = now() + interval '1 day'
   where event_id = target_event;
  insert into public.event_members(event_id, user_id, role)
  select target_event, uid, 'guest_manager' from qa_actors where actor = 'guest_manager';
  -- Non-null inputs make accidental masking and accidental disclosure detectable.
  insert into public.guests(event_id, full_name, group_size, arrived, arrived_count, gift_amount, payment_method)
  select target_event, 'QA ' || lpad(n::text, 4, '0'), 2, true, 1, 123.45, 'מזומן'
  from generate_series(1001, 1, -1) n;
end
$fixture$;

create temp table qa_guest_results (
  phase text, actor text, calls bigint not null, elapsed_ms numeric not null,
  snapshot jsonb not null, primary key (phase, actor)
) on commit drop;

-- No shared statistics reset. Count only this transaction's helper calls
-- between the two reads, excluding the fixture and permission assertions.
create function pg_temp.measure_guest_list(phase_name text) returns void
language plpgsql security invoker as $probe$
declare
  helper constant oid := 'private.has_event_capability(uuid,public.workspace_capability)'::regprocedure;
  target_event uuid;
  caller record;
  before_calls bigint;
  started timestamptz;
  elapsed numeric;
  captured jsonb;
begin
  select e.id into strict target_event from public.events e
  join qa_actors a on e.owner_id = a.uid where a.actor = 'owner';
  for caller in select actor, uid from qa_actors order by actor loop
    perform set_config('request.jwt.claim.sub', caller.uid::text, true);
    select coalesce(max(calls), 0) into before_calls
    from pg_stat_xact_user_functions where funcid = helper;
    set local role authenticated;
    started := clock_timestamp();
    select coalesce(jsonb_agg(to_jsonb(g) order by g.ordinality), '[]'::jsonb)
      into captured
    from public.list_workspace_guests(target_event) with ordinality as g;
    elapsed := round(extract(epoch from clock_timestamp() - started) * 1000, 2);
    reset role;
    insert into qa_guest_results
    select phase_name, caller.actor, coalesce(max(calls), 0) - before_calls, elapsed, captured
    from pg_stat_xact_user_functions where funcid = helper;
  end loop;
end
$probe$;

select pg_temp.measure_guest_list('baseline');

do $baseline$
begin
  if not exists (select from qa_guest_results where actor = 'owner' and calls > 3) then
    raise exception 'Expected original function, before the permissions optimization';
  end if;
end
$baseline$;

-- CANDIDATE_GOES_HERE

set local statement_timeout = '60s';
select pg_temp.measure_guest_list('candidate');
select phase, actor, jsonb_array_length(snapshot) as rows_returned, calls, elapsed_ms
from qa_guest_results order by phase, actor;

do $checks$
begin
  if (select count(*) from qa_guest_results) <> 6 or exists (
    select 1 from qa_guest_results
    where jsonb_array_length(snapshot) <> case when actor = 'outsider' then 0 else 1001 end
  ) then raise exception 'Unexpected guest visibility or incomplete result'; end if;

  -- All current guest-viewing roles have attendance access. The guest manager
  -- has no gifts_view. Keep the real capability matrix unchanged.
  if exists (
    select 1 from qa_guest_results r
    cross join lateral jsonb_array_elements(r.snapshot) as s(item)
    where not (s.item @> jsonb_build_object(
      'full_name', 'QA ' || lpad(s.item ->> 'ordinality', 4, '0'),
      'can_view_attendance', true, 'arrived', true, 'arrived_count', 1,
      'can_view_gifts', r.actor = 'owner',
      'gift_amount', case when r.actor = 'owner' then 123.45 end,
      'payment_method', case when r.actor = 'owner' then 'מזומן' end
    ))
  ) then raise exception 'Guest order or field masking mismatch'; end if;

  if exists (
    select 1 from qa_guest_results b join qa_guest_results c using (actor)
    where b.phase = 'baseline' and c.phase = 'candidate'
      and b.snapshot is distinct from c.snapshot
  ) then raise exception 'Guest list output changed'; end if;

  if exists (
    select 1 from qa_guest_results
    where calls < 1 or (phase = 'candidate' and calls > 3)
  ) then raise exception 'Function tracking unavailable or excess candidate capability checks'; end if;
end
$checks$;

-- Exercise status transitions as the same signed-in actors. No actor data
-- or role changes survive the transaction.
do $access$
declare
  owner_uid uuid := (select uid from qa_actors where actor = 'owner');
  manager_uid uuid := (select uid from qa_actors where actor = 'guest_manager');
  admin_uid uuid := (select uid from qa_actors where actor = 'outsider');
  target_event uuid := (select id from public.events where owner_id = owner_uid);
  seen integer;
begin
  if has_function_privilege('anon','public.list_workspace_guests(uuid)','EXECUTE') then
    raise exception 'Unexpected anonymous access';
  end if;

  update public.subscriptions
     set trial_started_at = now() - interval '32 days', trial_expires_at = now() - interval '11 days',
         premium_started_at = now() - interval '10 days', premium_expires_at = now() - interval '1 day'
   where event_id = target_event;
  perform set_config('request.jwt.claim.sub', manager_uid::text, true);
  set local role authenticated;
  select count(*) into seen from public.list_workspace_guests(target_event)
   where gift_amount is null and payment_method is null and not can_view_gifts;
  if seen <> 1001 or private.can_edit_event(target_event) then
    raise exception 'Expired workspace must preserve masked read access only';
  end if;
  reset role;

  update public.profiles set is_active = false where id = manager_uid;
  set local role authenticated;
  if exists (select from public.list_workspace_guests(target_event)) then
    raise exception 'Suspended member retained access';
  end if;
  reset role;

  insert into public.user_roles(user_id, role) values (admin_uid, 'admin');
  perform set_config('request.jwt.claim.sub', admin_uid::text, true);
  set local role authenticated;
  select count(*) into seen from public.list_workspace_guests(target_event)
   where gift_amount = 123.45 and payment_method = 'מזומן' and can_view_gifts;
  if seen <> 1001 then raise exception 'Admin read access changed'; end if;
  reset role;
  update public.profiles set is_active = false where id = owner_uid;
  set local role authenticated;
  if exists (select from public.list_workspace_guests(target_event)) then
    raise exception 'Inactive workspace owner did not block access';
  end if;
  reset role;
end
$access$;
rollback;
