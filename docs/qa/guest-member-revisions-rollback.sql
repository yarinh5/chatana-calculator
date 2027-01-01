-- Run as a single transaction in isolated QA first, then only on verified Wedding.
-- Profile IDs are used only as FK references and simulated identities.
begin;
set local lock_timeout = '1s';
set local statement_timeout = '10s';

do $qa$
declare
  actors uuid[];
  eid uuid := gen_random_uuid();
  gid uuid;
  mid uuid := gen_random_uuid();
  label text := 'qa-member-revision-' || eid;
  original timestamptz;
  revised timestamptz;
begin
  select array(select p.id from public.profiles p where p.is_active
    and not exists(select from public.user_roles r where r.user_id=p.id and r.role='admin')
    order by p.id limit 2) into actors;
  if cardinality(actors) <> 2 then raise exception 'Two active non-admin actors required'; end if;

  begin
    insert into public.events(id,owner_id,event_name) values(eid,actors[1],label);
    insert into public.subscriptions(event_id,trial_started_at,trial_expires_at)
      values(eid,now(),now()+interval '21 days');
    insert into public.event_members(event_id,user_id,role,invited_by)
      values(eid,actors[2],'editor',actors[1]);

    set local role authenticated;
    perform set_config('request.jwt.claim.sub',actors[1]::text,true);
    if current_user <> 'authenticated' or auth.uid() is distinct from actors[1]
       or public.subscription_status(eid) is distinct from 'trial_active' then
      raise exception 'Trial owner context missing';
    end if;
    select id into strict gid from public.create_workspace_guest(eid,label,3);
    -- The update trigger uses transaction time. Model a row created one minute earlier.
    insert into public.guest_members(id,guest_id,full_name,position,created_at,updated_at)
      values(mid,gid,label,1,now()-interval '1 minute',now()-interval '1 minute');
    select m.updated_at into strict original from public.list_workspace_guest_members(eid) m
      where m.id=mid and m.guest_id=gid;
    begin
      insert into public.guest_members(id,guest_id,full_name,position) values(mid,gid,label,1);
      raise exception 'Repeated ID accepted';
    exception when unique_violation then null;
    end;

    perform set_config('request.jwt.claim.sub',actors[2]::text,true);
    if auth.uid() is distinct from actors[2] then raise exception 'Missing editor'; end if;
    update public.guest_members set dietary_notes='test only'
      where id=mid and guest_id=gid and updated_at=original
      returning updated_at into strict revised;
    if revised is not distinct from original then raise exception 'Revision unchanged'; end if;

    perform set_config('request.jwt.claim.sub',actors[1]::text,true);
    update public.guest_members set dietary_notes=null where id=mid and guest_id=gid and updated_at=original;
    if found then raise exception 'Stale update accepted'; end if;
    delete from public.guest_members where id=mid and guest_id=gid and updated_at=original;
    if found then raise exception 'Stale delete accepted'; end if;
    if not exists(select from public.list_workspace_guest_members(eid) m
      where m.id=mid and m.guest_id=gid and m.updated_at=revised and m.dietary_notes='test only')
      then raise exception 'Editor change missing from list'; end if;
    update public.guest_members set full_name=label||'-edited'
      where id=mid and guest_id=gid and updated_at=revised
      returning updated_at into strict revised;
    delete from public.guest_members where id=mid and guest_id=gid and updated_at=revised
      and full_name=label||'-edited' and dietary_notes='test only';
    if not found then raise exception 'Reviewed deletion did not remove the expected row'; end if;
    reset role;
    raise exception 'Discard member QA' using errcode='Z0329';
  exception when sqlstate 'Z0329' then
    if sqlerrm <> 'Discard member QA' then raise; end if;
  end;
  if exists(select from public.events where id=eid)
    or exists(select from public.subscriptions where event_id=eid)
    or exists(select from public.event_members where event_id=eid)
    or exists(select from public.guests where event_id=eid or id=gid)
    or exists(select from public.guest_members where guest_id=gid or id=mid)
    then raise exception 'Member QA rows remain'; end if;
  perform set_config('qa.member_revision','verified',true);
end
$qa$;

select current_setting('qa.member_revision') as member_revision;
rollback;
