-- Isolated local Supabase only. Use an empty catalog. All fixture rows roll back.
-- Sequence values may advance, so every revision is read from the RPC result.
\set ON_ERROR_STOP on
begin;

do $qa$
declare
  client text;
begin
  if exists (select 1 from private.market_catalog_revisions) then
    raise exception 'Run against the isolated empty QA catalog';
  end if;
  if not (select relrowsecurity from pg_class where oid = 'private.market_catalog_revisions'::regclass) then
    raise exception 'catalog RLS disabled';
  end if;
  foreach client in array array['anon', 'authenticated'] loop
    if has_table_privilege(client, 'private.market_catalog_revisions',
        'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
       or has_sequence_privilege(client,
         pg_get_serial_sequence('private.market_catalog_revisions', 'revision'), 'SELECT,UPDATE,USAGE') then
      raise exception 'direct catalog grants to %', client;
    end if;
  end loop;
  if has_function_privilege('anon', 'public.get_market_catalog(uuid,bigint)', 'EXECUTE')
     or has_function_privilege('anon', 'public.admin_publish_market_catalog(bigint,jsonb)', 'EXECUTE')
     or has_function_privilege('anon', 'public.admin_market_catalog_history()', 'EXECUTE')
     or has_function_privilege('anon', 'private.current_market_catalog(uuid,bigint)', 'EXECUTE')
     or has_function_privilege('anon', 'private.publish_market_catalog(bigint,jsonb)', 'EXECUTE')
     or has_function_privilege('anon', 'private.market_catalog_history()', 'EXECUTE') then
    raise exception 'anonymous catalog RPC grants';
  end if;
end;
$qa$;

insert into auth.users (instance_id, id, aud, role, email, encrypted_password, email_confirmed_at, created_at, updated_at)
select '00000000-0000-0000-0000-000000000000', uid, 'authenticated', 'authenticated',
       'qa-market-' || label || '@example.test', '', now(), now(), now()
from (values
  ('12121212-0001-4000-8000-000000000001'::uuid, 'admin'),
  ('12121212-0002-4000-8000-000000000002'::uuid, 'owner'),
  ('12121212-0003-4000-8000-000000000003'::uuid, 'viewer'),
  ('12121212-0004-4000-8000-000000000004'::uuid, 'guest-manager')
) as fixtures(uid, label);

insert into public.user_roles (user_id, role)
values ('12121212-0001-4000-8000-000000000001', 'admin');

do $qa$
declare
  eid uuid;
  other_eid uuid;
begin
  select id into strict eid from public.events where owner_id = '12121212-0002-4000-8000-000000000002';
  select id into strict other_eid from public.events where owner_id = '12121212-0003-4000-8000-000000000003';
  perform set_config('qa.market_event', eid::text, true);
  perform set_config('qa.market_other', other_eid::text, true);
  insert into public.event_members (event_id, user_id, role) values
    (eid, '12121212-0003-4000-8000-000000000003', 'viewer'),
    (eid, '12121212-0004-4000-8000-000000000004', 'guest_manager');
end;
$qa$;

set local role authenticated;
set local request.jwt.claim.sub = '12121212-0001-4000-8000-000000000001';
do $qa$
declare
  today date := (now() at time zone 'Asia/Jerusalem')::date;
  payload jsonb;
  first_item jsonb;
  new_payload jsonb;
  invalid record;
  first_rev bigint;
  second_rev bigint;
  saved record;
begin
  if exists (select 1 from public.get_market_catalog(null))
     or exists (select 1 from public.admin_market_catalog_history()) then
    raise exception 'expected empty catalog before publication';
  end if;
  begin
    insert into private.market_catalog_revisions default values;
    raise exception 'admin client inserted directly into private catalog';
  exception when insufficient_privilege then null;
  end;

  -- Synthetic cents exercise all pricing models and both supported legacyUnit representations.
  select jsonb_build_object(
    'format', 'range-v2', 'version', 'qa-1', 'source', 'QA fixture',
    'effectiveDate', today, 'currency', 'ILS',
    'items', jsonb_agg(jsonb_build_object(
      'id', 'qa-' || model, 'name', 'QA ' || model, 'category', 'music',
      'pricingModel', model, 'region', 'מרכז', 'source', 'QA synthetic',
      'updatedAt', today, 'min', 0.01, 'typical', 0.02, 'max', 0.03
    ) || case when idx = 1 then '{}'::jsonb else '{"legacyUnit":null}'::jsonb end order by idx)
  ) into payload
  from unnest(array['event','guest','meal','table','hour','package']) with ordinality as models(model, idx);
  first_item := payload #> '{items,0}';
  for invalid in
    select * from (values
      ('missing payload', null::jsonb),
      ('legacy point catalog', payload || '{"format":"legacy-point-v1"}'),
      ('currency', payload || '{"currency":"USD"}'),
      ('missing version', payload - 'version'),
      ('blank source', payload || '{"source":"   "}'),
      ('unknown root key', payload || '{"internal":"must not persist"}'),
      ('nonexistent date', payload || '{"effectiveDate":"2025-02-29"}'),
      ('future catalog', payload || jsonb_build_object('effectiveDate', today + 1)),
      ('empty', payload || '{"items":[]}'),
      ('duplicate id', jsonb_set(payload, '{items,1,id}', first_item -> 'id')),
      ('invalid id', jsonb_set(payload, '{items,0,id}', '"qa id"')),
      ('missing model', payload #- '{items,0,pricingModel}'),
      ('unknown model', jsonb_set(payload, '{items,0,pricingModel}', '"week"')),
      ('legacy unit', jsonb_set(payload, '{items,0,legacyUnit}', '"item"')),
      ('category', jsonb_set(payload, '{items,0,category}', '"unlisted"')),
      ('unknown item key', jsonb_set(payload, '{items,0,privateNote}', '"must not persist"')),
      ('missing region', payload #- '{items,0,region}'),
      ('missing item source', payload #- '{items,5,source}'),
      ('future item', jsonb_set(payload, '{items,2,updatedAt}', to_jsonb(today + 1))),
      ('price as text', jsonb_set(payload, '{items,0,min}', '"0.01"')),
      ('null price', jsonb_set(payload, '{items,0,max}', 'null')),
      ('zero', jsonb_set(payload, '{items,0,min}', '0')),
      ('below min', jsonb_set(payload, '{items,0,min}', '0.03')),
      ('above max', jsonb_set(payload, '{items,0,max}', '0.01')),
      ('fractional agorot', jsonb_set(payload, '{items,0,typical}', '0.021')),
      ('excessive price', jsonb_set(payload, '{items,0,max}', '1000000000.01')),
      ('too many items', jsonb_set(payload, '{items}', (
        select jsonb_agg(first_item || jsonb_build_object('id', 'item-' || i))
        from generate_series(1, 501) as series(i)
      )))
    ) as cases(label, body)
  loop
    begin
      perform public.admin_publish_market_catalog(0, invalid.body);
      raise exception 'accepted invalid catalog case %', invalid.label;
    exception when sqlstate '22023' then null;
    end;
  end loop;

  first_rev := public.admin_publish_market_catalog(0, payload);
  if first_rev is null or first_rev <= 0 then raise exception 'missing first revision'; end if;
  new_payload := jsonb_set(payload || '{"version":"qa-2"}', '{items,0,typical}', '0.03');
  begin
    perform public.admin_publish_market_catalog(0, new_payload);
    raise exception 'stale first publication succeeded';
  exception when sqlstate 'PT409' then null;
  end;
  second_rev := public.admin_publish_market_catalog(first_rev, new_payload);
  if second_rev is null or second_rev <= first_rev then raise exception 'revision did not advance'; end if;
  begin
    perform public.admin_publish_market_catalog(second_rev, payload);
    raise exception 'reused old version';
  exception when sqlstate 'PT409' then null;
  end;
  begin
    perform public.admin_publish_market_catalog(first_rev, payload || '{"version":"qa-stale"}');
    raise exception 'stale publication overwrote current catalog';
  exception when sqlstate 'PT409' then null;
  end;

  select * into strict saved from public.get_market_catalog(null, first_rev);
  if saved.revision is distinct from first_rev or saved.published_at is null
     or (saved.catalog - 'items') is distinct from (payload - 'items')
     or (select jsonb_agg(item - 'legacyUnit' order by idx)
         from jsonb_array_elements(saved.catalog -> 'items') with ordinality as items(item, idx))
        is distinct from (select jsonb_agg(item - 'legacyUnit' order by idx)
         from jsonb_array_elements(payload -> 'items') with ordinality as items(item, idx)) then
    raise exception 'historical snapshot changed or per-item provenance lost';
  end if;
  if (select count(*) from public.admin_market_catalog_history()) <> 2
     or not exists (select 1 from public.admin_market_catalog_history()
                    where revision = second_rev and version = 'qa-2') then
    raise exception 'published history does not match successful writes';
  end if;
  perform set_config('qa.market_first', first_rev::text, true);
  perform set_config('qa.market_latest', second_rev::text, true);
  perform set_config('qa.market_next', (payload || '{"version":"qa-next"}')::text, true);
end;
$qa$;

set local request.jwt.claim.sub = '12121212-0002-4000-8000-000000000002';
do $qa$
declare
  eid uuid := current_setting('qa.market_event')::uuid;
  saved record;
begin
  select * into strict saved from public.get_market_catalog(eid);
  if saved.revision is distinct from current_setting('qa.market_latest')::bigint
     or saved.catalog ->> 'version' is distinct from 'qa-2'
     or saved.catalog #> '{items,0,typical}' is distinct from '0.03'::jsonb then
    raise exception 'owner did not receive latest prices';
  end if;
  begin
    perform 1 from private.market_catalog_revisions;
    raise exception 'owner read private table directly';
  exception when insufficient_privilege then null;
  end;
  begin
    perform public.admin_publish_market_catalog(saved.revision, current_setting('qa.market_next')::jsonb);
    raise exception 'active non-admin workspace owner published a catalog';
  exception when insufficient_privilege then null;
  end;
  begin
    perform 1 from public.get_market_catalog(current_setting('qa.market_other')::uuid);
    raise exception 'owner read through someone else''s event';
  exception when insufficient_privilege then null;
  end;
  begin
    perform 1 from public.get_market_catalog(eid, current_setting('qa.market_first')::bigint);
    raise exception 'owner read historical catalog';
  exception when insufficient_privilege then null;
  end;
end;
$qa$;

set local request.jwt.claim.sub = '12121212-0003-4000-8000-000000000003';
do $qa$
begin
  if (select revision from public.get_market_catalog(current_setting('qa.market_event')::uuid))
     is distinct from current_setting('qa.market_latest')::bigint then
    raise exception 'budget viewer lost latest catalog';
  end if;
end;
$qa$;

set local request.jwt.claim.sub = '12121212-0004-4000-8000-000000000004';
do $qa$
begin
  begin
    perform 1 from public.get_market_catalog(current_setting('qa.market_event')::uuid);
    raise exception 'guest manager without budget access saw catalog';
  exception when insufficient_privilege then null;
  end;
end;
$qa$;

reset role;
update public.profiles set is_active = false where id = '12121212-0001-4000-8000-000000000001';
update public.subscriptions set trial_started_at = now() - interval '30 days',
  trial_expires_at = now() - interval '9 days', premium_expires_at = null
where event_id = current_setting('qa.market_event')::uuid;
set local role authenticated;
do $qa$
declare
  actor text;
  eid uuid := current_setting('qa.market_event')::uuid;
begin
  foreach actor in array array['12121212-0002-4000-8000-000000000002','12121212-0001-4000-8000-000000000001'] loop
    perform set_config('request.jwt.claim.sub', actor, true);
    if actor = '12121212-0002-4000-8000-000000000002' then
      if (select revision from public.get_market_catalog(eid)) is distinct from current_setting('qa.market_latest')::bigint then
        raise exception 'expired workspace lost read access';
      end if;
    else
      begin
        perform 1 from public.get_market_catalog(eid);
        raise exception 'suspended admin still has event access';
      exception when insufficient_privilege then null;
      end;
    end if;
    begin
      perform 1 from public.get_market_catalog(null);
      raise exception 'unauthorized admin catalog read for %', actor;
    exception when insufficient_privilege then null;
    end;
    begin
      perform 1 from public.admin_market_catalog_history();
      raise exception 'unauthorized admin history read for %', actor;
    exception when insufficient_privilege then null;
    end;
    begin
      perform public.admin_publish_market_catalog(current_setting('qa.market_latest')::bigint,
        current_setting('qa.market_next')::jsonb);
      raise exception 'unauthorized publication for %', actor;
    exception when insufficient_privilege then null;
    end;
  end loop;
end;
$qa$;

reset role;
update public.profiles set is_active = true where id = '12121212-0001-4000-8000-000000000001';
set local role authenticated;
set local request.jwt.claim.sub = '12121212-0001-4000-8000-000000000001';
do $qa$
declare
  expected bigint := current_setting('qa.market_latest')::bigint;
begin
  for idx in 3..21 loop
    expected := public.admin_publish_market_catalog(expected,
      current_setting('qa.market_next')::jsonb || jsonb_build_object('version', 'qa-' || idx));
  end loop;
  if (select count(*) from public.admin_market_catalog_history()) <> 20
     or exists (select 1 from public.admin_market_catalog_history() where version = 'qa-1')
     or not exists (select 1 from public.admin_market_catalog_history() where version = 'qa-21' and revision = expected)
     or (select revision from public.get_market_catalog(null)) is distinct from expected then
    raise exception 'history must contain the 20 most recent versions';
  end if;
end;
$qa$;

rollback;
select 'PASS phase12 market catalog local QA' as result;
