-- One transaction, only after checking the target and trigger side effects.
-- References three active non-admin profiles without logging in or changing them.
-- This checks the server contract. Separate two-browser QA exercises network order.
begin;
set local lock_timeout = '1s';
set local statement_timeout = '10s';

do $test$
declare
  actors uuid[];
  eid uuid := gen_random_uuid();
  label text := 'qa-wedding-264-' || eid;
  gid uuid;
  membership uuid;
  before_change timestamptz;
  after_gift timestamptz;
  g record;
begin
  select array(select p.id from public.profiles p where p.is_active
    and not exists (select from public.user_roles r where r.user_id=p.id and r.role='admin')
    order by p.id limit 3) into actors;
  if cardinality(actors) <> 3 then raise exception 'Requires three non-admin actors'; end if;

  begin
    insert into public.events(id,owner_id,event_name) values(eid,actors[1],label);
    insert into public.guest_settings(event_id) values(eid);
    insert into public.subscriptions(event_id,plan,premium_started_at,premium_expires_at)
      values(eid,'premium',now(),now()+interval '1 day');
    insert into public.event_members(event_id,user_id,role,invited_by)
      values(eid,actors[2],'editor',actors[1]) returning id into membership;

    set local role authenticated;
    perform set_config('request.jwt.claim.sub',actors[1]::text,true);
    if current_user <> 'authenticated' or auth.uid() is distinct from actors[1] then
      raise exception 'Wrong role'; end if;
    -- now() stays constant within this transaction. Seed an older initial revision.
    insert into public.guests(event_id,full_name,group_size,created_at,updated_at)
      values(eid,label,4,now()-interval '1 minute',now()-interval '1 minute')
      returning id,updated_at into gid,before_change;
    select * into strict g from public.set_workspace_guest_reception(eid,gid,before_change,1);
    if g.arrived_count is distinct from 1 or g.updated_at is null or g.updated_at=before_change
      then raise exception 'Owner arrival not confirmed'; end if;

    perform set_config('request.jwt.claim.sub',actors[2]::text,true);
    begin
      perform public.set_workspace_guest_reception(eid,gid,before_change,null,460,'מזומן');
      raise exception 'Stale gift accepted';
    exception when sqlstate 'PT409' then
      if sqlerrm <> 'GUEST_RECEPTION_CONFLICT' then raise; end if;
    end;
    begin
      perform public.set_workspace_guest_reception(eid,gid,before_change,3);
      raise exception 'Stale arrival accepted';
    exception when sqlstate 'PT409' then
      if sqlerrm <> 'GUEST_RECEPTION_CONFLICT' then raise; end if;
    end;
    select * into strict g from public.list_workspace_guests(eid) where id=gid;
    if g.arrived_count is distinct from 1 or g.can_view_gifts is not true
      then raise exception 'Editor cannot review arrival'; end if;
    select * into strict g from public.set_workspace_guest_reception(eid,gid,g.updated_at,null,460,'מזומן');
    if g.gift_amount is distinct from 460 or g.arrived_count is distinct from 1
      then raise exception 'Editor write mismatch'; end if;
    after_gift := g.updated_at;

    perform set_config('request.jwt.claim.sub',actors[1]::text,true);
    if public.update_event_member_role(membership,'event_manager') is distinct from true
      then raise exception 'Could not narrow temporary membership'; end if;
    perform set_config('request.jwt.claim.sub',actors[2]::text,true);
    select * into strict g from public.list_workspace_guests(eid) where id=gid;
    if g.updated_at is distinct from after_gift or g.can_view_gifts is not false
      or g.gift_amount is not null or g.payment_method is not null or g.arrived_count is distinct from 1
      or exists(select from public.guests where id=gid)
      then raise exception 'Masked read failed at unchanged revision'; end if;
    begin
      perform public.list_guest_gifts(eid);
      raise exception 'Restricted member saw ledger';
    exception when insufficient_privilege then
      if sqlerrm <> 'GIFT_VIEW_FORBIDDEN' then raise; end if;
    end;
    begin
      perform public.set_workspace_guest_reception(eid,gid,after_gift,null,480,'מזומן');
      raise exception 'Restricted member wrote a gift';
    exception when insufficient_privilege then
      if sqlerrm <> 'ACCESS_DENIED' then raise; end if;
    end;
    select * into strict g from public.set_workspace_guest_reception(eid,gid,after_gift,2);
    if g.arrived_count is distinct from 2 or g.can_view_gifts is not false
      or g.gift_amount is not null or g.payment_method is not null
      then raise exception 'Restricted attendance write returned gift fields'; end if;

    perform set_config('request.jwt.claim.sub',actors[3]::text,true);
    begin
      perform public.set_workspace_guest_reception(eid,gid,g.updated_at,3);
      raise exception 'Non-member wrote arrival';
    exception when insufficient_privilege then
      if sqlerrm <> 'ACCESS_DENIED' then raise; end if;
    end;
    begin
      perform public.set_workspace_guest_reception(eid,gid,g.updated_at,null,480,'מזומן');
      raise exception 'Non-member wrote gift';
    exception when insufficient_privilege then
      if sqlerrm <> 'ACCESS_DENIED' then raise; end if;
    end;
    perform set_config('request.jwt.claim.sub',actors[1]::text,true);
    select * into strict g from public.list_workspace_guests(eid) where id=gid;
    if g.gift_amount is distinct from 460 or g.arrived_count is distinct from 2
      or (select count(*) from public.list_guest_gifts(eid)) <> 1
      or (select amount from public.list_guest_gifts(eid) where guest_id=gid) is distinct from 460
      then raise exception 'Arrival changed the ledger'; end if;

    reset role;
    raise exception 'Discard QA fixture' using errcode='Z0264';
  exception when sqlstate 'Z0264' then
    if sqlerrm <> 'Discard QA fixture' then raise; end if;
  end;
  if exists(select from public.events where id=eid)
    or exists(select from public.event_members where event_id=eid)
    or exists(select from public.subscriptions where event_id=eid)
    or exists(select from public.guest_settings where event_id=eid)
    or exists(select from public.guests where event_id=eid)
    or exists(select from public.guest_recipient_names where event_id=eid)
    or exists(select from public.workspace_permission_events where event_id=eid)
    or exists(select from public.guest_gifts where event_id=eid)
    then raise exception 'Fixture remained after inner rollback'; end if;
  perform set_config('qa.reception_sync_result','verified',true);
end
$test$;

select current_setting('qa.reception_sync_result') as reception_sync;
rollback;
