-- Local Supabase only. All QA data rolls back.
\set ON_ERROR_STOP on
begin;

insert into auth.users (
  instance_id, id, aud, role, email, encrypted_password,
  email_confirmed_at, created_at, updated_at
) values
  ('00000000-0000-0000-0000-000000000000', 'c3c3c3c3-3333-4333-8333-333333333333', 'authenticated', 'authenticated', 'qa-campaign-owner@example.test', '', now(), now(), now()),
  ('00000000-0000-0000-0000-000000000000', 'd4d4d4d4-4444-4444-8444-444444444444', 'authenticated', 'authenticated', 'qa-campaign-outsider@example.test', '', now(), now(), now());

do $qa$
begin
  if has_table_privilege('authenticated', 'public.rsvp_campaign_drafts', 'SELECT')
     or has_table_privilege('anon', 'public.rsvp_campaign_drafts', 'SELECT')
     or has_function_privilege('anon', 'public.get_workspace_rsvp_campaign_draft(uuid)', 'EXECUTE')
     or has_function_privilege('anon', 'public.save_workspace_rsvp_campaign_draft(uuid,bigint,jsonb)', 'EXECUTE') then
    raise exception 'campaign draft grants too broad';
  end if;
end;
$qa$;

set local role authenticated;
set local request.jwt.claim.sub = 'c3c3c3c3-3333-4333-8333-333333333333';
do $qa$
declare
  eid uuid;
  gid uuid;
  payload jsonb;
  saved_version bigint;
  field_name text;
  unsafe_value text;
  original jsonb;
  loaded jsonb;
  blocked boolean;
begin
  select id into eid from public.events where owner_id = auth.uid();
  if eid is null then raise exception 'owner event missing'; end if;
  perform set_config('qa.campaign_event', eid::text, true);
  if (select count(*) from public.get_workspace_rsvp_campaign_draft(eid)) <> 0 then
    raise exception 'new workspace has an unexpected draft';
  end if;
  select id into gid from public.create_workspace_guest(
    _event_id => eid, _full_name => 'QA Campaign Family', _group_size => 2,
    _phone => '+972501234567'
  );
  payload := jsonb_build_object(
    'selectionKind', 'manual', 'category', '', 'side', 'משותף',
    'manualGuestIds', jsonb_build_array(gid),
    'template', 'שלום $שם_פרטי, אשרו כאן: $קישור',
    'senderSource', 'couple', 'coupleNames', 'QA Couple',
    'venueName', 'QA Venue', 'weddingDate', '2027-01-01',
    'token', 'must-not-persist', 'link', 'must-not-persist'
  );
  perform set_config('qa.campaign_payload', payload::text, true);
  select version into saved_version
    from public.save_workspace_rsvp_campaign_draft(eid, null, payload);
  if saved_version <> 1 then raise exception 'initial save failed'; end if;
  select draft into loaded from public.get_workspace_rsvp_campaign_draft(eid);
  if loaded ->> 'senderSource' <> 'couple'
     or loaded -> 'manualGuestIds' <> jsonb_build_array(gid)
     or loaded ? 'token' or loaded ? 'link' then
    raise exception 'safe draft did not round trip';
  end if;
  blocked := false;
  begin
    perform 1 from public.save_workspace_rsvp_campaign_draft(eid, null, payload);
  exception when sqlstate 'PT409' then blocked := true;
  end;
  if not blocked then raise exception 'duplicate create succeeded'; end if;

  payload := jsonb_set(payload, '{template}', to_jsonb('https://x/rsvp/raw-token $קישור'::text));
  blocked := false;
  begin
    perform 1 from public.save_workspace_rsvp_campaign_draft(eid, 1, payload);
  exception when sqlstate '22023' then blocked := true;
  end;
  if not blocked then raise exception 'raw RSVP link in template succeeded'; end if;

  original := current_setting('qa.campaign_payload')::jsonb;
  foreach field_name in array array['venueName','coupleNames','category','template'] loop
    foreach unsafe_value in array array['https://qa.test/RSVP/test', '%2Frsvp%2Fcode', repeat('a',43)] loop
      payload := jsonb_set(original, array[field_name], to_jsonb(unsafe_value || ' $קישור'));
      begin
        perform 1 from public.save_workspace_rsvp_campaign_draft(eid, 1, payload);
        raise exception 'personal link accepted in %', field_name;
      exception when sqlstate '22023' then null;
      end;
    end loop;
  end loop;
  if (select version from public.get_workspace_rsvp_campaign_draft(eid)) is distinct from 1 then
    raise exception 'rejected draft changed the saved version';
  end if;
  payload := original;
  begin
    perform 1 from public.save_workspace_rsvp_campaign_draft(eid, 1,
      payload || '{"selectionKind":"category","category":"missing-group"}');
    raise exception 'unavailable category succeeded';
  exception when sqlstate '22023' then null;
  end;
  foreach unsafe_value in array array['2027-03-26T02:15','2027-10-31T01:15','2027-01-01T25:00'] loop
    begin
      perform 1 from public.save_workspace_rsvp_campaign_draft(eid, 1,
        payload || jsonb_build_object('plannedSendLocal', unsafe_value));
      raise exception 'invalid or ambiguous local time accepted %', unsafe_value;
    exception when sqlstate '22023' then null;
    end;
  end loop;

  payload := payload || '{"template":"https://qa.test/map Updated $קישור","plannedSendLocal":"2027-01-01T10:30"}';
  select version into saved_version
    from public.save_workspace_rsvp_campaign_draft(eid, 1, payload);
  if saved_version <> 2 then raise exception 'version update failed'; end if;
  select draft into loaded from public.get_workspace_rsvp_campaign_draft(eid);
  if loaded ->> 'plannedSendLocal' is distinct from '2027-01-01T10:30' then
    raise exception 'planned date did not round trip';
  end if;
  blocked := false;
  begin
    perform 1 from public.save_workspace_rsvp_campaign_draft(eid, 1, payload);
  exception when sqlstate 'PT409' then blocked := true;
  end;
  if not blocked then raise exception 'stale update succeeded'; end if;
end;
$qa$;

set local request.jwt.claim.sub = 'd4d4d4d4-4444-4444-8444-444444444444';
do $qa$
declare
  blocked boolean := false;
  outsider_event uuid;
  outsider_guest uuid;
begin
  begin
    perform 1 from public.get_workspace_rsvp_campaign_draft(current_setting('qa.campaign_event')::uuid);
  exception when insufficient_privilege then blocked := true;
  end;
  if not blocked then raise exception 'outsider read draft'; end if;
  blocked := false;
  begin
    perform 1 from public.save_workspace_rsvp_campaign_draft(
      current_setting('qa.campaign_event')::uuid, 2,
      current_setting('qa.campaign_payload')::jsonb);
  exception when insufficient_privilege then blocked := true;
  end;
  if not blocked then raise exception 'outsider edited draft'; end if;
  select id into outsider_event from public.events where owner_id = auth.uid();
  select id into outsider_guest from public.create_workspace_guest(
    _event_id => outsider_event, _full_name => 'QA Other Family', _group_size => 1
  );
  perform set_config('qa.outsider_guest', outsider_guest::text, true);
end;
$qa$;

set local request.jwt.claim.sub = 'c3c3c3c3-3333-4333-8333-333333333333';
do $qa$
declare
  payload jsonb := current_setting('qa.campaign_payload')::jsonb;
  blocked boolean := false;
begin
  payload := jsonb_set(payload, '{manualGuestIds}',
    jsonb_build_array(current_setting('qa.outsider_guest')));
  begin
    perform 1 from public.save_workspace_rsvp_campaign_draft(
      current_setting('qa.campaign_event')::uuid, 2, payload);
  exception when sqlstate '22023' then blocked := true;
  end;
  if not blocked then raise exception 'cross-event guest selection succeeded'; end if;
  payload := current_setting('qa.campaign_payload')::jsonb
    || '{"selectionKind":"awaiting_only","manualGuestIds":[]}'::jsonb;
  perform public.save_workspace_rsvp_campaign_draft(
    current_setting('qa.campaign_event')::uuid, 2, payload);
  if (select draft->>'selectionKind' from public.get_workspace_rsvp_campaign_draft(
      current_setting('qa.campaign_event')::uuid)) is distinct from 'awaiting_only' then
    raise exception 'strict RSVP audience not preserved';
  end if;
  begin
    perform public.save_workspace_rsvp_campaign_draft(
      current_setting('qa.campaign_event')::uuid, 3, payload || '{"selectionKind":"unknown"}');
    raise exception 'unknown audience allowed';
  exception when sqlstate '22023' then null;
  end;
end;
$qa$;

reset role;
update public.subscriptions set trial_expires_at = now() - interval '1 day',
  premium_expires_at = null
  where event_id = current_setting('qa.campaign_event')::uuid;
set local role authenticated;
set local request.jwt.claim.sub = 'c3c3c3c3-3333-4333-8333-333333333333';
do $qa$
declare
  blocked boolean := false;
begin
  if (select count(*) from public.get_workspace_rsvp_campaign_draft(
    current_setting('qa.campaign_event')::uuid)) <> 1 then
    raise exception 'expired owner lost read access';
  end if;
  begin
    perform 1 from public.save_workspace_rsvp_campaign_draft(
      current_setting('qa.campaign_event')::uuid, 3,
      current_setting('qa.campaign_payload')::jsonb);
  exception when insufficient_privilege then blocked := true;
  end;
  if not blocked then raise exception 'expired owner edited draft'; end if;
end;
$qa$;

rollback;
select 'PASS phase2c campaign draft local QA' as result;
