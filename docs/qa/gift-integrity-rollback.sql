-- One synthetic event, no writes to existing events or profiles. Never return identifiers.
begin;
set local lock_timeout = '1s';
set local statement_timeout = '10s';

do $qa$
declare
  eid uuid := gen_random_uuid();
  gid uuid;
  fid uuid := gen_random_uuid();
  actor uuid;
  problem text;
  balance record;
begin
  select p.id into strict actor from public.profiles p where p.is_active
    and not exists(select from public.user_roles r where r.user_id=p.id and r.role='admin')
    order by p.id limit 1;
  if has_table_privilege('authenticated','public.guest_gifts','INSERT,UPDATE,DELETE')
     or has_function_privilege('anon',
       'public.save_guest_gift(uuid,uuid,uuid,bigint,uuid,numeric,text,date,date,text,date,text)',
       'execute')
    then raise exception 'Unexpected guest gift privileges'; end if;

  begin
    insert into public.events(id,owner_id,event_name) values(eid,actor,'qa-gift-integrity-'||eid);
    insert into public.guest_settings(event_id) values(eid);
    insert into public.subscriptions(event_id) values(eid);
    set local role authenticated;
    perform set_config('request.jwt.claim.sub',actor::text,true);
    select g.id into strict gid from public.create_workspace_guest(eid,'QA gift integrity') g;

    begin
      perform public.save_guest_gift(eid,fid,gid,null,null,375.45,null,null,null,'pending',null,null);
      raise exception 'Accepted pending gift without a check method';
    exception when check_violation then
      get stacked diagnostics problem = constraint_name;
      if problem is distinct from 'guest_gifts_check_method_required' then raise; end if;
    end;

    perform public.save_guest_gift(eid,fid,gid,null,null,375.45,null,null,null,'not_applicable',null,null);
    begin
      perform public.save_guest_gift(eid,fid,gid,1,null,375.45,null,'infinity',null,'not_applicable',null,null);
      raise exception 'Accepted an unbounded gift date';
    exception when check_violation then
      get stacked diagnostics problem = constraint_name;
      if problem is distinct from 'guest_gifts_finite_dates' then raise; end if;
    end;
    select * into strict balance from public.get_event_gift_balance(eid);
    if (balance.received_agorot,balance.undated_agorot,balance.pending_checks_agorot)
       is distinct from (37545::bigint,37545::bigint,0::bigint)
      then raise exception 'Unclassified gift changed'; end if;

    perform public.save_guest_gift(eid,fid,gid,1,null,375.45,'צ''ק',null,null,'pending',null,null);
    select * into strict balance from public.get_event_gift_balance(eid);
    if (balance.recorded_agorot,balance.received_agorot,balance.pending_checks_agorot)
       is distinct from (37545::bigint,0::bigint,37545::bigint)
      then raise exception 'Pending check counted as received'; end if;
    reset role;
    raise exception 'Discard gift QA' using errcode='Z0257';
  exception when sqlstate 'Z0257' then
    if sqlerrm <> 'Discard gift QA' then raise; end if;
  end;
  if exists(select from public.events where id=eid)
    or exists(select from public.guests where event_id=eid)
    or exists(select from public.guest_gifts where event_id=eid)
    then raise exception 'Gift QA cleanup failed'; end if;
  perform set_config('qa.gift_integrity','verified',true);
end
$qa$;
select current_setting('qa.gift_integrity') as gift_integrity;
rollback;
