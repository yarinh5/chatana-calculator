-- Only synthetic events. Reuse two active non-admin IDs for transaction-local
-- role checks. Never return a token, profile, message or link from this test.
begin;
set local lock_timeout = '1s';
set local statement_timeout = '10s';
do $qa$
declare
  eid uuid := gen_random_uuid();
  gid uuid;
  actors uuid[];
  payload jsonb := jsonb_build_object('selectionKind','all','side','משותף',
    'manualGuestIds','[]'::jsonb,'senderSource','central',
    'template','ניפגש ב־$תאריך_החתונה $קישור');
  snapshot jsonb := jsonb_build_object('guest_name','QA date','guest_phone',null,'active_link_id',null);
  observed jsonb;
  issued record;
  fresh record;
  invalid text;
  expected_version bigint;
begin
  select array(select p.id from public.profiles p where p.is_active
    and not exists(select from public.user_roles r where r.user_id=p.id and r.role='admin')
    order by p.id limit 2) into actors;
  if cardinality(actors) <> 2 then raise exception 'Missing non-admin references'; end if;
  if has_function_privilege('anon','public.save_workspace_rsvp_campaign_draft(uuid,bigint,jsonb)','execute')
     or has_function_privilege('anon','private.change_guest_rsvp_link_if_current(uuid,jsonb,text)','execute')
     or has_table_privilege('authenticated','public.rsvp_campaign_drafts','INSERT,UPDATE')
    then raise exception 'Unexpected campaign grants'; end if;

  begin
    insert into public.events(id,owner_id,event_name,wedding_date)
      values(eid,actors[1],'qa-campaign-date-'||eid,null);
    insert into public.guest_settings(event_id) values(eid);
    insert into public.subscriptions(event_id) values(eid);
    set local role authenticated;
    perform set_config('request.jwt.claim.sub',actors[1]::text,true);
    select g.id into strict gid from public.create_workspace_guest(eid,'QA date') g;

    -- Insert and update use the same calendar contract. No version is spent on failure.
    foreach expected_version in array array[null::bigint,1] loop
      foreach invalid in array array['2027-02-29','1900-02-29','0000-01-01','2028-02-30',
        '2027-04-31','2027-00-01','2027-13-01','2027-03-00','2027-2-01','tomorrow'] loop
        begin
          perform public.save_workspace_rsvp_campaign_draft(eid,expected_version,
            payload || jsonb_build_object('weddingDate',invalid));
          raise exception 'Accepted invalid date %',invalid;
        exception when sqlstate '22023' then
          if sqlerrm <> 'INVALID_RSVP_CAMPAIGN_DRAFT' then raise; end if;
        end;
      end loop;
      if expected_version is null then
        perform public.save_workspace_rsvp_campaign_draft(eid,null,payload);
      end if;
    end loop;
    if (select version from public.get_workspace_rsvp_campaign_draft(eid)) is distinct from 1
      then raise exception 'Invalid date changed version'; end if;
    perform public.save_workspace_rsvp_campaign_draft(eid,1,payload || '{"weddingDate":"2028-02-29"}');
    if (select draft->>'weddingDate' from public.get_workspace_rsvp_campaign_draft(eid))
        is distinct from '2028-02-29' then raise exception 'Leap day not saved'; end if;
    perform public.save_workspace_rsvp_campaign_draft(eid,2,payload || '{"weddingDate":""}');

    -- An explicitly reviewed empty date differs from an older client omitting the key.
    select * into strict issued from public.change_guest_rsvp_link_if_current(
      gid,snapshot || '{"event_wedding_date":null}','issue');
    snapshot := snapshot || jsonb_build_object('active_link_id',issued.active_link_id);
    update public.events set wedding_date='2028-03-01' where id=eid;
    foreach observed in array array['{"event_wedding_date":null}'::jsonb,
                                     '{"event_wedding_date":"2028-02-29"}'::jsonb] loop
      begin
        perform public.change_guest_rsvp_link_if_current(gid,snapshot || observed,'issue');
        raise exception 'Stale date replaced a live link';
      exception when sqlstate 'PT409' then
        if sqlerrm <> 'RSVP_CAMPAIGN_DATE_CHANGED' then raise; end if;
      end;
    end loop;
    if not exists(select from public.get_public_rsvp(issued.token))
      then raise exception 'Original link invalidated'; end if;
    observed := '{"event_wedding_date":"2028-03-01"}'::jsonb;
    perform set_config('request.jwt.claim.sub',actors[2]::text,true);
    begin
      perform public.change_guest_rsvp_link_if_current(gid,snapshot || observed,'issue');
      raise exception 'Unrelated actor replaced a link';
    exception when raise_exception then
      if sqlerrm <> 'ACCESS_DENIED' then raise; end if;
    end;
    perform set_config('request.jwt.claim.sub',actors[1]::text,true);
    select * into strict fresh from public.change_guest_rsvp_link_if_current(gid,snapshot || observed,'issue');
    if fresh.active_link_id is not distinct from issued.active_link_id
      or exists(select from public.get_public_rsvp(issued.token))
      or not exists(select from public.get_public_rsvp(fresh.token))
      then raise exception 'Replacement after date review failed'; end if;
    snapshot := snapshot || jsonb_build_object('active_link_id',fresh.active_link_id);
    perform public.change_guest_rsvp_link_if_current(gid,snapshot,'revoke');
    reset role;
    raise exception 'Discard date QA' using errcode='Z0253';
  exception when sqlstate 'Z0253' then
    if sqlerrm <> 'Discard date QA' then raise; end if;
  end;
  if exists(select from public.events where id=eid)
    or exists(select from public.rsvp_campaign_drafts where event_id=eid)
    or exists(select from public.guest_rsvp_links where guest_id=gid)
    or exists(select from public.guest_rsvp_events where event_id=eid)
    then raise exception 'Date QA cleanup failed'; end if;
  perform set_config('qa.campaign_date','verified',true);
end
$qa$;
select current_setting('qa.campaign_date') as campaign_date;
rollback;
